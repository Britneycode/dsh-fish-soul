// #147 入站图片：8 秒写死超时对大图/弱网太苛（真机 3.7KB 就 5.2s），放宽到 20s 并按源重试一次；
// 下载失败以前只走不落盘的宿主日志，桌面版查不到 —— 现在落 diag-log（image-skip），
// 分「太大 / 下载失败 / 没交给宿主」三类。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-image-inbound-');
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const { DiagLog } = await import('../lib/diag-log.js');
const { registerRoutes } = await import('../lib/routes.js');
const { ChatGateway } = await import('../lib/gateway.js');

const db = openDatabase();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const mount = (deps) => {
	let handler = null;
	registerRoutes({ effect: (fn) => fn(), webServer: { register: (o) => { handler = o.handler; } } }, deps);
	return async (path, method = 'GET') => {
		let out = null;
		await handler({ method, url: `/api/plugins/fish-soul${path}`, headers: {} }, { writeHead: () => {}, end: (t) => { out = JSON.parse(t); } });
		return out;
	};
};

const gateway = (diag) => Object.assign(Object.create(ChatGateway.prototype), {
	ctx: { get: () => ({ admitPromptContent: async (parts) => parts }) },
	log: () => {},
	diag,
	stickers: null,
	imageDownload: async () => ({ ok: true, bytes: PNG }),
});

test('入站图片下载放宽到 20 秒', async () => {
	const { fetchInboundImage } = await import('../lib/gateway-util.js');
	const calls = [];
	const r = await fetchInboundImage({ url: 'https://i0.hdslb.com/bfs/x.jpg' }, async (url, opts) => { calls.push(opts); return null; });
	assert.equal(r.ok, false);
	assert.equal(calls[0].timeoutMs, 20000, `入站图要放宽到 20s，实际 ${calls[0].timeoutMs}`);
});

test('同一个源失败后再试一次，两个源各试各的', async () => {
	const { fetchInboundImage } = await import('../lib/gateway-util.js');
	const calls = [];
	const download = async (url) => { calls.push(url); return calls.length >= 3 ? PNG : null; };
	const got = await fetchInboundImage({ url: 'https://a.example/1.jpg', file: 'https://b.example/2.jpg' }, download);
	assert.deepEqual(got, { ok: true, bytes: PNG });
	assert.deepEqual(calls, ['https://a.example/1.jpg', 'https://a.example/1.jpg', 'https://b.example/2.jpg']);
});

test('下载失败落 diag（只带主机名），且能在 diag-log 路由读出来', async () => {
	const diag = new DiagLog({ db, log: () => {} });
	const g = gateway(diag);
	g.imageDownload = async () => ({ ok: false, reason: 'download' });
	await g.admitImages('看图', [{ m: { images: [{ url: 'https://i0.hdslb.com/bfs/big.jpg' }], messageId: '1', nickname: 'n' } }], 's1');
	const call = mount({ getConfig: () => ({}), db, diag, worker: { coverageSnapshot: () => null, lastProbeLatencyMs: null }, soul: {} });
	const list = await call('/diag-log');
	const hit = (list.entries ?? list ?? []).filter((e) => e.key === 'image-skip');
	assert.ok(hit.length >= 1, '下载失败要在 diag-log 里查得到（桌面版宿主日志不落盘，只留它根本查不到）');
	assert.equal(hit.at(-1).detail.reason, 'download', JSON.stringify(hit.at(-1)));
	assert.equal(hit.at(-1).detail.host, 'i0.hdslb.com', '带主机名够了，别把完整 URL 落盘');
});

test('inline 图超限也落 diag（too-large）', async () => {
	const diag = new DiagLog({ db, log: () => {} });
	const g = gateway(diag);
	// 这条测的是真实分类（inline 过限判死），下载桩会把大图当成功，必须去掉。
	delete g.imageDownload;
	await g.admitImages('看图', [{ m: { images: [{ file: 'base64://' + 'A'.repeat(1024 * 1024 * 14) }], messageId: '2', nickname: 'n' } }], 's1');
	const hit = diag.entries.filter((e) => e.key === 'image-skip');
	assert.equal(hit.at(-1).detail.reason, 'too-large');
});

const visionReturning = (code) => async (_prompt, _images, { onFailure } = {}) => { onFailure?.(code); return null; };
/** 每个场景各用一份新鲜 DiagLog：同 key 同实体会被窗口合并，复用会互相覆盖。 */
const attempt = async (vision) => {
	const logs = [];
	const diag = new DiagLog({ db, log: (_level, msg) => logs.push(msg) });
	const g = gateway(diag);
	g.vision = vision;
	await g.describeInboundImage({ data: 'AAAA', mediaType: 'image/png' }, false);
	return { diag, logs, e: diag.entries.at(-1) };
};

test('识图失败：只有超时 / 空描述算预期内降级', async () => {
	for (const [code, wantCode] of [['timeout', 'timeout'], ['no_response', 'empty_response']]) {
		const { e, logs } = await attempt(visionReturning(code));
		assert.equal(e.key, 'image-describe-failed');
		assert.equal(e.detail.code, wantCode, `${code} 要归到 ${wantCode}`);
		assert.equal(e.detail.expected, true, '超时 / 空描述是预期内降级');
		assert.equal(e.level, 'info', '预期内降级按 info 显示，不占警告计数');
		assert.equal(logs.length, 0, '预期内降级不该打到宿主终端');
	}
});

test('识图失败：401 / 鉴权 / 模型没配仍按警告提醒', async () => {
	for (const code of ['AUTH_401', 'unauthorized', 'model_unavailable']) {
		const { e, logs } = await attempt(visionReturning(code));
		assert.equal(e.detail.code, code);
		assert.equal(e.detail.expected, undefined, `${code} 不能被标成预期内`);
		assert.equal(e.level, 'warn', `${code} 要按警告显示`);
		assert.equal(logs.length, 1, `${code} 要打到宿主终端`);
	}
});

test('识图抛错：401 是 warn，超时才是 info；文案里的密钥不落日志', async () => {
	const leak = 'sk-live-abcdefgh12345678 | Bearer pl41nbearerTOKEN888 | Authorization: Basic {{SECRET_b4s1c}} | https://api.example.com/v1?key={{SECRET_u4lk3y}}&token={{SECRET_t0k3n}}';
	const thrown = await attempt(() => { throw Object.assign(new Error(leak), { status: 401 }); });
	assert.equal(thrown.e.detail.code, 'http_401', '带状态码的抛错要能看出是 401');
	assert.equal(thrown.e.level, 'warn', '401 仍然要警告');
	const markers = ['musszket96767710', 'pl41nbearerTOKEN888', '{{SECRET_b4s1c}}', '{{SECRET_u4lk3y}}', '{{SECRET_t0k3n}}'];
	for (const marker of markers) {
		assert.ok(!JSON.stringify(thrown.diag.list()).includes(marker), `list() 里还有密钥原文：${marker}`);
		assert.ok(!thrown.logs.join('\n').includes(marker), `终端输出里还有密钥原文：${marker}`);
	}

	const timedOut = await attempt(() => { throw Object.assign(new Error('timeout'), { code: 'timeout' }); });
	assert.equal(timedOut.e.detail.code, 'timeout');
	assert.equal(timedOut.e.level, 'info', '超时抛错也是预期内降级');
});

test('宿主没有 attachments 服务：图丢之前也落 diag（以前只有一行不落盘的 warn）', async () => {
	const diag = new DiagLog({ db, log: () => {} });
	const g = gateway(diag);
	g.ctx = { get: () => null };
	const parts = await g.admitImages('看图', [{ m: { images: [{ url: 'https://i0.hdslb.com/bfs/x.jpg' }], messageId: '3', nickname: 'n' } }], 's1');
	assert.equal(parts.length, 1, '没附件服务还是只转文字');
	assert.equal(diag.entries.at(-1).key, 'image-skip');
	assert.equal(diag.entries.at(-1).detail.reason, 'no-service');
});

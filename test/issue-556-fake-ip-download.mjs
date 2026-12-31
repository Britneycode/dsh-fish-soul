// #556：mihomo/Clash TUN fake-ip（198.18.0.0/15）默认仍拦截；opt-in allowFakeIp 只放行域名解析。
// publicIPv4 对 198.18.0.1 必须仍为 false；IP 字面量永不放行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { tmpHome } from './_tmp.mjs';
import { createSafeDownload, createSafeDownloadStream, publicIPv4, isFakeIpV4 } from '../lib/safe-download.js';
import { fetchInboundImage } from '../lib/gateway-util.js';

process.env.DSH_HOME = tmpHome('dsh-issue-556-');

function fixture({ answers = [{ address: '8.8.8.8', family: 4 }], responses = [{ status: 200, body: ['abcd'] }] } = {}) {
	const seen = [], lookups = [];
	const download = createSafeDownload({
		lookup: async (host) => { lookups.push(host); return typeof answers === 'function' ? answers(host) : answers; },
		request: (url, opts, cb) => {
			seen.push({ url: url.href, opts });
			const req = new EventEmitter();
			req.end = () => queueMicrotask(() => {
				const next = responses.shift();
				if (!next) return req.emit('error', Error('unexpected request'));
				const res = Readable.from((next.body ?? []).map((x) => Buffer.from(x)));
				res.statusCode = next.status;
				res.headers = next.headers ?? {};
				cb(res);
			});
			return req;
		}
	});
	return { download, seen, lookups };
}

test('isFakeIpV4 只认 198.18.0.0/15；publicIPv4 仍把这段当非公网', () => {
	assert.equal(publicIPv4('198.18.0.1'), false);
	assert.equal(publicIPv4('198.19.255.255'), false);
	assert.equal(isFakeIpV4('198.18.0.1'), true);
	assert.equal(isFakeIpV4('198.19.1.2'), true);
	assert.equal(isFakeIpV4('198.17.0.1'), false);
	assert.equal(isFakeIpV4('198.20.0.1'), false);
	assert.equal(isFakeIpV4('198.51.100.2'), false);
	assert.equal(isFakeIpV4('8.8.8.8'), false);
	assert.equal(isFakeIpV4('10.0.0.1'), false);
	assert.equal(isFakeIpV4('::1'), false);
	assert.equal(isFakeIpV4('not-an-ip'), false);
});

test('域名解析到 fake-ip：默认拒绝并回调 fake-ip；allowFakeIp 才连', async () => {
	const blocked = [];
	const deny = fixture({ answers: [{ address: '198.18.0.1', family: 4 }] });
	assert.equal(await deny.download('https://cdn.example/a', { maxBytes: 4, onBlocked: (reason, address) => blocked.push({ reason, address }) }), null);
	assert.equal(deny.seen.length, 0);
	assert.deepEqual(blocked, [{ reason: 'fake-ip', address: '198.18.0.1' }]);

	const allow = fixture({ answers: [{ address: '198.18.0.1', family: 4 }] });
	assert.equal((await allow.download('https://cdn.example/a', { maxBytes: 4, allowFakeIp: true })).toString(), 'abcd');
	assert.equal(allow.seen[0].opts.hostname, '198.18.0.1');
	assert.equal(allow.seen[0].opts.servername, 'cdn.example');
});

test('IP 字面量 198.18.0.1 即使 allowFakeIp 也拒绝', async () => {
	const f = fixture();
	assert.equal(await f.download('http://198.18.0.1/', { maxBytes: 4, allowFakeIp: true }), null);
	assert.equal(f.seen.length, 0);
	assert.equal(f.lookups.length, 0);
});

test('fake-ip 与真内网混在一起时，allowFakeIp 也不放行', async () => {
	const mixed = fixture({ answers: [{ address: '198.18.0.1', family: 4 }, { address: '10.0.0.1', family: 4 }] });
	assert.equal(await mixed.download('https://cdn.example/a', { maxBytes: 4, allowFakeIp: true }), null);
	assert.equal(mixed.seen.length, 0);
	const loop = fixture({ answers: [{ address: '127.0.0.1', family: 4 }] });
	assert.equal(await loop.download('https://cdn.example/a', { maxBytes: 4, allowFakeIp: true }), null);
	const reserved = fixture({ answers: [{ address: '198.51.100.2', family: 4 }] });
	assert.equal(await reserved.download('https://cdn.example/a', { maxBytes: 4, allowFakeIp: true }), null);
});

test('公网 + fake-ip 混答：默认拒绝；allowFakeIp 才放行', async () => {
	const deny = fixture({ answers: [{ address: '8.8.8.8', family: 4 }, { address: '198.18.1.1', family: 4 }] });
	assert.equal(await deny.download('https://cdn.example/a', { maxBytes: 4 }), null);
	const allow = fixture({ answers: [{ address: '8.8.8.8', family: 4 }, { address: '198.18.1.1', family: 4 }] });
	assert.equal((await allow.download('https://cdn.example/a', { maxBytes: 4, allowFakeIp: true })).toString(), 'abcd');
});

test('safeDownloadStream 同样默认拦 fake-ip、opt-in 放行域名', async () => {
	const seen = [];
	const stream = createSafeDownloadStream({
		lookup: async () => [{ address: '198.18.0.9', family: 4 }],
		request: (url, opts, cb) => {
			seen.push(opts);
			const req = new EventEmitter();
			req.end = () => queueMicrotask(() => {
				const res = Readable.from([Buffer.from('ok')]);
				res.statusCode = 200;
				res.headers = {};
				cb(res);
			});
			return req;
		}
	});
	assert.equal(await stream('https://cdn.example/v', { maxBytes: 8 }), null);
	assert.equal(seen.length, 0);
	const dl = await stream('https://cdn.example/v', { maxBytes: 8, allowFakeIp: true });
	assert.ok(dl);
	const chunks = [];
	for await (const c of dl.body) chunks.push(c);
	assert.equal(Buffer.concat(chunks).toString(), 'ok');
	assert.equal(await stream('http://198.18.0.9/v', { maxBytes: 8, allowFakeIp: true }), null);
});

test('fetchInboundImage：fake-ip 拦截回报 fake-ip-blocked，打开开关后能下到', async () => {
	const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
	const deny = fixture({ answers: [{ address: '198.18.0.1', family: 4 }], responses: [{ status: 200, body: [PNG] }, { status: 200, body: [PNG] }] });
	const blocked = await fetchInboundImage({ url: 'https://cdn.example/a.png' }, deny.download);
	assert.deepEqual(blocked, { ok: false, reason: 'fake-ip-blocked' });

	const allow = fixture({ answers: [{ address: '198.18.0.1', family: 4 }], responses: [{ status: 200, body: [PNG] }] });
	const got = await fetchInboundImage({ url: 'https://cdn.example/a.png' }, allow.download, { allowFakeIp: true });
	assert.equal(got.ok, true);
	assert.equal(got.bytes.equals(PNG), true);

	const plain = await fetchInboundImage({ url: 'https://cdn.example/a.png' }, async () => null);
	assert.deepEqual(plain, { ok: false, reason: 'download' });
});

test('入站图片 fake-ip-blocked 落 diag，并提示可打开设置开关', async () => {
	const { openDatabase } = await import('../lib/db.js');
	const { DiagLog } = await import('../lib/diag-log.js');
	const { ChatGateway } = await import('../lib/gateway.js');
	const db = openDatabase();
	const logs = [];
	const diag = new DiagLog({ db, log: () => {} });
	const g = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: { get: () => ({ admitPromptContent: async (parts) => parts }) },
		log: (_level, msg) => logs.push(msg),
		diag,
		stickers: null,
		getConfig: () => ({ tools: { allowFakeIp: false } }),
		imageDownload: async () => ({ ok: false, reason: 'fake-ip-blocked' }),
	});
	await g.admitImages('看图', [{ m: { images: [{ url: 'https://multimedia.nt.qq.com.cn/a.gif' }], messageId: '1', nickname: 'n' } }], 's1');
	const hit = diag.entries.filter((e) => e.key === 'image-skip');
	assert.equal(hit.at(-1).detail.reason, 'fake-ip-blocked');
	assert.equal(hit.at(-1).detail.host, 'multimedia.nt.qq.com.cn');
	assert.ok(logs.some((m) => m.includes('198.18.0.0/15') && m.includes('允许代理 Fake-IP 下载媒体')), logs.join('\n'));
});

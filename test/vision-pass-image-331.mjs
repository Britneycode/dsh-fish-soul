// #331：QQ 收到图片时「配了识图模型就只给描述」的开关，全链路。
//
// 用户反馈：QQ 里发图，她只拿到一段文字描述，看不见原图；DSH 里直接发图她能看清。
// 宿主 listModels 没有能力元数据，插件无法自动判断会话模型能不能看图 ⇒ 加开关
// models.vision.passImage（默认关 = 维持旧行为），打开后描述和原图一起进会话。
//
// 这里钉的是接线：
//   ① POST /models/config 能把 passImage 存进配置（cleanModels 不能把它丢掉）
//   ② GET /models/state 能把 passImage 回显给设置页
//   ③ 默认关（不传 = undefined）；passImage 只认 vision，别的功能不存脏键
//   ④ 设置页 client.models.js 真的有 Switch 入口与「仅当会话模型支持看图时打开」的说明，
//      且开关的 checked / onChange 接在 passImage 与 savePassImage 上
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('vision-pass-image-331-');
const { openDatabase } = await import('../lib/db.js');
const { handleV07Route } = await import('../lib/routes-v07.js');
const { LlmRouter } = await import('../lib/llm.js');

const db = openDatabase();
const cfg = {};
const deps = {
	db,
	getConfig: () => cfg,
	saveConfig: (patch) => Object.assign(cfg, patch),
	llmRouter: new LlmRouter({
		db,
		ctx: { get: (n) => (n === 'llm' ? { listProviders: () => [], listModels: async () => [] } : undefined) },
		getConfig: () => cfg,
	}),
};

const callRoute = async (method, path, body) => {
	let sent = null;
	await handleV07Route({
		method,
		path,
		url: new URL(`http://localhost${path}`),
		req: {},
		res: {},
		send: (status, obj) => { sent = { status, ...obj }; },
		readBody: async () => JSON.stringify(body),
		sameOrigin: () => true,
		deps,
	});
	return sent;
};

// ① 存住 passImage（带 / 不带 maxTokens 两种）
{
	const r = await callRoute('POST', '/models/config', { models: { vision: { provider: 'p', model: 'vl', maxTokens: 900, passImage: true } } });
	assert.equal(r?.ok, true, '保存成功');
	assert.equal(cfg.models?.vision?.passImage, true, 'passImage 要真的存进配置（cleanModels 不能丢）');
	assert.equal(cfg.models?.vision?.maxTokens, 900, '原有 maxTokens 不能跟着丢');
	console.log('ok 1 POST /models/config 存住 passImage');
}

// ② GET /models/state 读得回
{
	const r = await callRoute('GET', '/models/state');
	const f = (r?.features ?? []).find((x) => x.id === 'vision');
	assert.equal(f?.selection?.passImage, true, '/models/state 要把 passImage 回显给设置页（否则开关永远显示关）');
	console.log('ok 2 GET /models/state 回显 passImage');
}

// ③ 默认关；别的功能不存脏键
{
	await callRoute('POST', '/models/config', { models: { vision: { provider: 'p', model: 'vl' }, extract: { provider: 'p', model: 'm', passImage: true } } });
	assert.equal(cfg.models?.vision?.passImage, undefined, '不传 = 关（维持旧行为）');
	assert.equal(cfg.models?.extract?.passImage, undefined, 'passImage 只认 vision，别的功能不该存');
	console.log('ok 3 默认关 + 只认 vision');
}

// ④ 设置页入口：Switch + 文案 + 接线（文案直接告诉用户「仅当会话模型支持看图时打开」）
{
	const src = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');
	assert.match(src, /passImage/, '设置页要引用 passImage');
	assert.match(src, /Switch\(\{ label: "原图也交给会话模型"/, '设置页要有开关控件');
	assert.match(src, /仅当会话模型支持看图时打开/, '开关旁要说清适用条件');
	// 开关渲染出来不等于接线了：checked 必须读配置，onChange 必须落到 savePassImage。
	assert.match(src, /checked: f\.selection\.passImage === true/, '开关的 checked 要接 passImage（否则回显与实际不符）');
	assert.match(src, /onChange: \(v\) => savePassImage\(v\)/, '开关的 onChange 要调 savePassImage（否则拨了存不进去）');
	console.log('ok 4 设置页有 Switch 入口、说明与接线');
}

console.log('\nvision-pass-image-331 ok');
db.close();
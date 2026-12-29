// #535 回归测试（红测先行）：BreezeBlue（Breeze TTS）作为「说」的服务商。
//   端点（docs.breezeblue.ai）：POST {base}/text-to-speech/{voice_id}?output_format=mp3，
//   鉴权头 xi-api-key（brz_ 开头的 API Key），请求体 { text, model_id? }（model_id 可留空），
//   同步响应直接回音频字节。填进「说」却按 OpenAI /audio/speech 调 → 404（issue 现场实测）。
import assert from 'node:assert/strict';
import { VoiceService, TTS_PROVIDERS, isBreezeBlueTts, voiceConfig } from '../lib/voice.js';

const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x21, 0x00]);
const db = { prepare() { return { run() {}, get() { return undefined; }, all() { return []; } }; } };
const svc = (cfg, fetchImpl) => new VoiceService({ db, getConfig: () => ({ ...voiceConfig(cfg), enabled: true }), fetchImpl });

// ── 1. 认服务商：显式选 / 按地址认 / 不误伤别人 ─────────────────────────────
assert.ok(TTS_PROVIDERS.includes('breezeblue'), 'TTS_PROVIDERS 要含 breezeblue');
assert.equal(isBreezeBlueTts('https://api.breeze.blue/v1', '', 'breezeblue'), true, '显式选了就认');
assert.equal(isBreezeBlueTts('https://api.breeze.blue/v1', '', ''), true, '地址认得出');
assert.equal(isBreezeBlueTts('', 'breeze-tts-2', ''), true, '模型名认得出');
assert.equal(isBreezeBlueTts('', 'breeze-tts-2.6', ''), true, 'breeze-tts-2.6 也认');
assert.equal(isBreezeBlueTts('', 'breeze-tts-2-multilingual', ''), true, '多语言版也认');
assert.equal(isBreezeBlueTts('https://api.siliconflow.cn/v1', 'FunAudioLLM/CosyVoice2-0.5B', ''), false, '硅基流动不误伤');
assert.equal(isBreezeBlueTts('https://api.minimax.cn/v1', 'speech-02-hd', 'minimax'), false, '显式选了 minimax 就不走 BreezeBlue');
assert.equal(voiceConfig({ ttsProvider: 'breezeblue' }).ttsProvider, 'breezeblue', '配置里存得住');
assert.equal(voiceConfig({ ttsProvider: '瞎填' }).ttsProvider, '', '不认识的服务商仍忽略');

// ── 2. 合成走原生端点：路径、鉴权头、请求体、model_id 可留空 ─────────────────
{
	let seenUrl = '';
	let seenHeaders = null;
	let seenBody = null;
	const s = svc(
		{ ttsBaseURL: 'https://api.breeze.blue/v1', ttsApiKey: 'brz_testkey', ttsVoice: 'voc_abc123', ttsModel: '' },
		async (url, init) => {
			seenUrl = url;
			seenHeaders = init.headers;
			seenBody = JSON.parse(init.body);
			return { ok: true, status: 200, arrayBuffer: async () => MP3, text: async () => '' };
		}
	);
	const bytes = await s.synthesize('早上好');
	assert.equal(seenUrl, 'https://api.breeze.blue/v1/text-to-speech/voc_abc123?output_format=mp3', `端点要是 /text-to-speech/{voice_id}?output_format=mp3，实际 ${seenUrl}`);
	assert.equal(seenHeaders['xi-api-key'], 'brz_testkey', '鉴权头必须是 xi-api-key，不是 Bearer');
	assert.equal(seenHeaders.authorization, undefined, '不能带 Bearer 头（带了会按 OpenAI 兼容路由）');
	assert.deepEqual(seenBody, { text: '早上好' }, 'model_id 留空时请求体不带 model_id 字段');
	assert.ok(bytes && bytes.length > 0, '同步响应的音频字节要直接返回');
	console.log('ok 535-1 原生端点 + xi-api-key + model_id 可留空');
}

// ── 3. model_id 填了就带上 ─────────────────────────────────────────────────
{
	let seenBody = null;
	const s = svc(
		{ ttsBaseURL: 'https://api.breeze.blue/v1', ttsApiKey: 'brz_k', ttsVoice: 'voc_x', ttsModel: 'breeze-tts-2.6', ttsProvider: 'breezeblue' },
		async (url, init) => {
			seenBody = JSON.parse(init.body);
			return { ok: true, status: 200, arrayBuffer: async () => MP3, text: async () => '' };
		}
	);
	await s.synthesize('hi');
	assert.deepEqual(seenBody, { text: 'hi', model_id: 'breeze-tts-2.6' }, 'model_id 填了要带进请求体');
	console.log('ok 535-2 model_id 填了带上');
}

// ── 4. 错误可见：非 2xx 时错误信息要带状态码，不能静默 ───────────────────────
{
	const s = svc(
		{ ttsBaseURL: 'https://api.breeze.blue/v1', ttsApiKey: 'brz_bad', ttsVoice: 'voc_x' },
		async () => ({ ok: false, status: 404, text: async () => '{"detail":"Not Found"}' })
	);
	const bytes = await s.synthesize('测试');
	assert.equal(bytes, null, '失败返回 null');
	assert.ok(/404/.test(s.lastError), `lastError 要带状态码，实际：${s.lastError}`);
	console.log('ok 535-3 失败可见（404 带状态码）');
}

// ── 5. 回归：老配置不漂移 ───────────────────────────────────────────────────
assert.equal(isBreezeBlueTts('https://api.siliconflow.cn/v1', 'FunAudioLLM/CosyVoice2-0.5B', ''), false, '默认硅基流动配置不走 BreezeBlue');
{
	let seenUrl = '';
	const s = svc(
		{ ttsBaseURL: 'https://api.siliconflow.cn/v1', ttsApiKey: 'k', ttsModel: 'FunAudioLLM/CosyVoice2-0.5B', ttsVoice: 'FunAudioLLM/CosyVoice2-0.5B:anna' },
		async (url) => { seenUrl = url; return { ok: true, status: 200, arrayBuffer: async () => MP3, text: async () => '' }; }
	);
	await s.synthesize('回归');
	assert.ok(seenUrl.endsWith('/audio/speech'), `老配置仍走 OpenAI /audio/speech，实际 ${seenUrl}`);
	console.log('ok 535-4 老配置不漂移');
}

// ── 6. 负向断言：显式 ttsProvider=breezeblue 不得落 openaiSpeech() 路径 ──────
{
	let seenUrl = '';
	const s = svc(
		{ ttsBaseURL: 'https://tts.example.com/v1', ttsApiKey: 'brz_k', ttsVoice: 'voc_explicit', ttsModel: '', ttsProvider: 'breezeblue' },
		async (url) => {
			seenUrl = url;
			return { ok: true, status: 200, arrayBuffer: async () => MP3, text: async () => '' };
		}
	);
	await s.synthesize('负向校验');
	assert.ok(seenUrl.includes('/text-to-speech/'), `显式 breezeblue 必须走 /text-to-speech/，实际 ${seenUrl}`);
	assert.ok(!seenUrl.includes('/audio/speech'), `显式 breezeblue 不得落 /audio/speech，实际 ${seenUrl}`);
	console.log('ok 535-5 显式 breezeblue 不落 openaiSpeech()');
}

// ── 7. 保存路由白名单：/voice/config 接受 breezeblue 并可通过 /voice/state 回读 ─
{
	const { tmpHome } = await import('./_tmp.mjs');
	process.env.DSH_HOME = tmpHome('issue-535-');
	const { handleV07Route } = await import('../lib/routes-v07.js');
	const cfg = { voice: {} };
	const voice = new VoiceService({
		db,
		getConfig: () => ({ ...voiceConfig(cfg.voice), enabled: true }),
		fetchImpl: async () => { throw new Error('不该发请求'); },
	});
	const deps = {
		db,
		voice,
		getConfig: () => cfg,
		saveConfig: (patch) => {
			if (patch?.voice) cfg.voice = { ...(cfg.voice ?? {}), ...patch.voice };
			else Object.assign(cfg, patch);
		},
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
	const saved = await callRoute('POST', '/voice/config', { ttsProvider: 'breezeblue' });
	assert.equal(saved?.ok, true, '保存接口应返回 ok: true');
	assert.equal(cfg.voice?.ttsProvider, 'breezeblue', '保存白名单应接受 breezeblue 并写入配置');
	assert.equal(saved?.ttsProvider, 'breezeblue', '保存响应应回传 breezeblue');
	const state = await callRoute('GET', '/voice/state');
	assert.equal(state?.ok, true, '回读接口应返回 ok: true');
	assert.equal(state?.ttsProvider, 'breezeblue', '/voice/state 应回读出 breezeblue');
	console.log('ok 535-6 保存路由白名单接受 breezeblue 并回读成功');
}

console.log('✓ #535 全部通过');

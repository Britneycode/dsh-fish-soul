/**
 * 思考泄漏出站防线：模型把没标签包裹的推理（分析过程）直接写进正文。
 *
 * 真机现象（一次回复拆成三个气泡）：
 *  1. `4785说"…"，意思是…。他在辩解：…`
 *  2. `我需要理解时间线。…`
 *  3. `我上一轮说"…"是在质疑。现在他澄清：…`
 *
 * 防线分三层，全部走真实出口：
 *  - hasReasoningLeak / detectRewriteReasons（纯函数，保守识别）；
 *  - buildRewritePrompt（命中时加「只提炼结论」指令）；
 *  - gateway-behavior.maybeRewriteOut 接线：命中「思考泄漏」且改写失败 ⇒ 返回 ''（这轮不发），
 *    其他 reason 保持 fail-open。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('reasoning-leak-');
const bh = await import('../lib/behavior.js');
const { ChatGateway } = await import('../lib/gateway.js');

const LEAK_CASES = [
	'4785说"除了后续加的"，意思是图片是按原始要求生成的，除了后来才加的要求（名字）。他在辩解：生成的时候还没加"不能有名字"的要求',
	'我需要理解时间线。面包屑最初说"不能出现任何人物"（m00007）。后来m00012说"名字也不行"，是后加的。所以4785是说，图是按最初的要求生成的，名字要求是后加的',
	'我上一轮说"请柬上俩名字明明白白"是在质疑。现在他澄清：名字是后来才加的要求，生成时还没这规定'
];

// 假阳性红线：宁漏勿滥，这些正常聊天绝不改、绝不拦。
const CLEAN_CASES = [
	'我需要想想明天去哪吃',
	'我想理解你',
	'他说得对',
	'你这话是什么意思',
	'我先去洗个澡',
	'刚刚那句你别看',
	'我上一轮游戏输了',
	'你是说这个吗',
	'我需要确认一下明天几点集合',
	'晚安 明天见',
	// 独立审查造的日常句（修复前被误判成思考泄漏，端到端会整条丢弃）
	'让我想一下周末去哪',
	'我需要先分析一下这个报价',
	'我需要理清这个思路',
	'我得确认他是不是安全到家了',
	'她刚才那话是在开玩笑吧',
	'他说他在解释那件事',
	'他这就是在解释啊',
	'对方是不是在质疑我',
	// 第二轮独立审查：同义句换主语 / 动词后接标点 / 疑问语气
	'我来分析一下这个报价',
	'我来梳理一下这个思路',
	'我来理清一下事情经过',
	'我来分析下这个事',
	'他这算是在质疑，对吧',
	'她刚才那话是在暗示，我有点慌',
	'他刚才是在试探，我差点说漏嘴',
	'用户的意思是退货吗',
	// 第三轮审查：冒号后接的是「人对人说的话」而非元语言说明，不能当思考泄漏
	'他这是在质疑：你凭什么这么说',
	'她刚才是在暗示：让我主动一点',
	'他澄清：我根本没那个意思',
	'用户的意思是什么',
	'这个用户的逻辑是有点绕',
	// 第三轮审查后续：冒号后是日常高频词（消息/对话/要求），但整句是人对人说话，不是元语言分析
	'他在质疑：你这条消息什么意思',
	'她澄清：我们明天的对话还没定呢',
	'她质疑：你这要求是不是有点多'
];

const REAL_CFG = { outFilter: { enabled: true, rewrite: true, split: true, softPunct: true, maxChars: 300, completeQq: false } };
const row = { channel_id: 'group:100023', title: '测试群' };

// 真实 ChatGateway 原型上的方法；只挂 maybeRewriteOut / cleanOut 真正读到的字段。
// 假 LLM 打桩的是 gw.rewriteLlm —— maybeRewriteOut 里 `callLlm: this.rewriteLlm` 使用的就是这个真实字段。
const mkGw = ({ rewriteLlm, outFilter = {} } = {}) => {
	const gw = Object.create(ChatGateway.prototype);
	gw.getConfig = () => ({ behavior: { ...REAL_CFG, outFilter: { ...REAL_CFG.outFilter, ...outFilter } } });
	gw.random = () => 0.99;
	gw.decisions = [];
	gw.note = (kind, payload) => gw.decisions.push({ kind, ...payload });
	gw.soul = { personaName: () => '小鱼', personaAnchor: () => '' };
	gw.rewriteLlm = rewriteLlm;
	return gw;
};

// 与 gateway.js 出站前两行一致：先改写，再走去 AI 味出口。
const runOut = async (gw, text) => {
	const rw = await gw.maybeRewriteOut(text, row);
	return { rw, out: gw.cleanOut(rw.text, row) };
};

test('纯函数：三种真机泄漏形态都命中', () => {
	for (const s of LEAK_CASES) {
		assert.equal(bh.hasReasoningLeak(s), true, s.slice(0, 20));
		assert.deepEqual(bh.detectRewriteReasons(s), ['思考泄漏'], s.slice(0, 20));
	}
});

test('纯函数：正常聊天全部不命中（假阳性红线）', () => {
	for (const s of CLEAN_CASES) {
		assert.equal(bh.hasReasoningLeak(s), false, s);
		assert.deepEqual(bh.detectRewriteReasons(s), [], s);
	}
});

// 只被 SELF_QUOTE_RE 命中的用例：不含「他/她/对方/用户」，没有引号+意思是，
// 也不含本地剧场腔，拆掉 SELF_QUOTE 这一条分支时这里必须红。
test('SELF_QUOTE 独立命中：只有引用自己上一轮才成立的分析句', () => {
	for (const s of ['我刚才说"随便"是指不挑，不是没想法', '我上一轮说"这个方案不行"是在质疑，不是针对你']) {
		assert.equal(bh.hasReasoningLeak(s), true, s);
		assert.deepEqual(bh.detectRewriteReasons(s), ['思考泄漏'], s);
	}
});

test('假阴性补充：我来分析 / 用户的意思是 也命中', () => {
	assert.equal(bh.hasReasoningLeak('我来分析一下这段对话'), true);
	assert.equal(bh.hasReasoningLeak('用户的意思是图片按最初要求生成'), true);
});

test('冒号型真泄漏继续命中（收紧后）', () => {
	for (const s of [
		'他辩解道：因为模型把系统提示也当对话了',
		'他在辩解：生成回复时不该把推理过程暴露出来',
		'现在他澄清：名字这栏其实是空值',
		'用户想表达的是这段对话应当终止'
	]) {
		assert.equal(bh.hasReasoningLeak(s), true, s);
		assert.deepEqual(bh.detectRewriteReasons(s), ['思考泄漏'], s);
	}
});

test('USER_EXPLAIN 只拦陈述语气，疑问放行', () => {
	assert.equal(bh.hasReasoningLeak('用户的意思是退货'), true);
	assert.equal(bh.hasReasoningLeak('用户的意思是退货吗'), false);
	assert.equal(bh.hasReasoningLeak('用户的意思是退货吗？'), false);
});

// 审查消息只给出了上面两条假阴性句，其余 6 条没有随消息提供，无法逐条覆盖。
// 下面这些是刻意放过的「日常分析口头禅」——MISS 可接受，宁可漏掉也不误杀：
test('MISS 可接受：日常分析口头禅刻意不拦', () => {
	for (const s of ['我需要理解他们为什么这么说', '我想先理清一下思路', '让我先确认一下时间']) {
		assert.equal(bh.hasReasoningLeak(s), false, s);
	}
});

test('buildRewritePrompt：只有命中思考泄漏才加「只提炼结论」指令', () => {
	const leakPrompt = bh.buildRewritePrompt({ raw: LEAK_CASES[1], reasons: ['思考泄漏'] });
	assert.ok(leakPrompt.includes('这条草稿是分析过程'), '命中时必须明确要求丢掉分析过程');
	assert.ok(leakPrompt.includes('只提炼出真正要回对方的结论'), '必须要求提炼结论');
	const normalPrompt = bh.buildRewritePrompt({ raw: '睡吧，我守着', reasons: ['剧场腔'] });
	assert.ok(!normalPrompt.includes('这条草稿是分析过程'), '其他 reason 不能带上这条指令');
});

test('接线：改写模型不可用 + 思考泄漏 ⇒ 返回空，这轮不发，并留痕', async () => {
	const gw = mkGw({ rewriteLlm: null });
	const { rw, out } = await runOut(gw, LEAK_CASES[0]);
	assert.equal(rw.text, '', 'maybeRewriteOut 必须把正文清空');
	assert.equal(out, '', 'cleanOut 出口最终为空（走「整段空 = 不发」）');
	const n = gw.decisions.find((d) => d.kind === 'filtered' && /疑似思考泄漏/.test(d.reason));
	assert.ok(n, '必须记一条「疑似思考泄漏」决策');
	assert.match(n.reason, /改写失败/);
});

test('接线：改写抛错 + 思考泄漏 ⇒ 返回空（fail-closed）', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('boom'); } });
	const { out } = await runOut(gw, LEAK_CASES[1]);
	assert.equal(out, '');
	assert.ok(gw.decisions.some((d) => d.kind === 'filtered' && /疑似思考泄漏/.test(d.reason)));
});

test('接线：改写返回空 + 思考泄漏 ⇒ 返回空（fail-closed）', async () => {
	const gw = mkGw({ rewriteLlm: async () => '   ' });
	const { out } = await runOut(gw, LEAK_CASES[2]);
	assert.equal(out, '');
	assert.ok(gw.decisions.some((d) => d.kind === 'filtered' && /疑似思考泄漏/.test(d.reason)));
});

test('接线：改写成功 ⇒ 发改写后的正文，不再发分析过程', async () => {
	const prompts = [];
	const gw = mkGw({ rewriteLlm: async (p) => { prompts.push(p); return '这事我真没印象'; } });
	const { rw, out } = await runOut(gw, LEAK_CASES[1]);
	assert.equal(rw.rewritten, true);
	assert.equal(out, '这事我真没印象', '出口必须是改写后的结论，不是分析');
	assert.equal(prompts.length, 1, '命思考泄漏必须调用一次改写');
	assert.ok(prompts[0].includes('这条草稿是分析过程'), '改写提示里要带上「丢掉分析」指令');
	assert.ok(gw.decisions.some((d) => d.kind === 'filtered' && /去 AI 味改写（思考泄漏）/.test(d.reason)));
});

test('接线：审查的日常句根本不会走到改写，也不会被吞', async () => {
	let calls = 0;
	const gw = mkGw({ rewriteLlm: async () => { calls += 1; return ''; } });
	for (const s of CLEAN_CASES) {
		const { rw, out } = await runOut(gw, s);
		assert.equal(rw.rewritten, false, `${s} 不该被改写`);
		assert.ok(out.trim() !== '', `${s} 不能被当成思考泄漏吞掉`);
	}
	assert.equal(calls, 0, '日常句不应触发任何改写调用');
});

test('接线：其他 reason 改写失败仍 fail-open（原样发出）', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('boom'); } });
	const { rw, out } = await runOut(gw, '睡吧，我守着');
	assert.equal(rw.rewritten, false);
	assert.ok(out.trim() !== '', '剧场腔改写失败时不能把正常回复也拦掉');
	assert.ok(out.includes('我守着'));
	assert.ok(!gw.decisions.some((d) => d.kind === 'filtered' && /疑似思考泄漏/.test(d.reason)));
});

test('已知边界：rewrite 关闭时不拦（连改写都不调用）', async () => {
	let calls = 0;
	const gw = mkGw({ rewriteLlm: async () => { calls += 1; return '不该被调用'; }, outFilter: { rewrite: false } });
	const { rw, out } = await runOut(gw, LEAK_CASES[0]);
	assert.equal(calls, 0, 'rewrite 关闭时维持现状，不触发改写');
	assert.equal(rw.rewritten, false);
	assert.ok(out.trim() !== '', '已知边界：rewrite 关着时不拦');
	assert.ok(!gw.decisions.some((d) => d.kind === 'filtered' && /疑似思考泄漏/.test(d.reason)));
});
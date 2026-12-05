/**
 * cleanOut 采用「段内折叠」结果 + 叠词豁免（issue #306 独立审查后续，两个 P1）。
 *
 * P1 阻塞：Fix 3 在生产路径上是死的。cleanOut 的采用条件只看跨段计数 dropped，
 * 纯段内复读（folded>0, dropped=0）时折叠结果被丢、原文照发。
 * 已改成 dd.dropped > 0 || dd.folded > 0。本文件走真实 ChatGateway.cleanOut
 * 钉住这个采用分支，不再只断言 dedupeParagraphs().text（那是假绿）。
 *
 * P1 建议：collapseInnerRepeat 路径②（无标点 A A 对半折）原来没有长度门槛，
 * 中文正常叠词/重复强调（好好/嗯嗯/我走我走/知道了知道了，半长 1~3）会被折半、
 * 语气全变。已加「归一化后半长 ≥ 8 才折半」：叠词豁免，issue 报的整句复读
 * （来吧…睡吧，半长 10）照折。句级路径①不受影响。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-306-cleanout-');
const { ChatGateway } = await import('../lib/gateway.js');

// 真实配置：outFilter 全开（enabled/split/softPunct），deAi/splitChat/softenPunctuation 全跑。
const REAL_CFG = { enabled: true, maxChars: 300, split: true, extra: [], completeQq: false };

const mkGw = (patch = {}) => {
	const gw = Object.create(ChatGateway.prototype);
	gw.getConfig = () => ({ behavior: { ...REAL_CFG, ...patch } });
	gw.random = () => 0.99;
	gw.decisions = [];
	gw.note = (kind, payload) => gw.decisions.push({ kind, ...payload });
	gw.soul = { personaName: () => '小鱼' };
	gw.moodOf = () => ({ sticker: 1, voice: 1 });
	gw.heatOf = () => ({ factor: 1 });
	return gw;
};
const row = { channel_id: 'dm:100023', title: '测试私信' };

// ── P1 阻塞：cleanOut 真的采用段内折叠结果 ──────────────────

test('cleanOut：纯段内复读（dropped=0）也被采用 —— 修复前原文照发', () => {
	const gw = mkGw();
	const out = gw.cleanOut('来吧，往里挪了地方　睡吧。来吧，往里挪了地方　睡吧。', row);
	assert.equal(out, '来吧，往里挪了地方　睡吧', '采用折叠结果后只有一句（句尾句号由既有逻辑去掉）');
	const n = gw.decisions.find((d) => d.kind === 'filtered' && /复读/.test(d.reason));
	assert.ok(n, '必须产生「复读 filtered」决策（证明走的是采用分支，不是下游碰巧截短）');
	assert.match(n.reason, /折叠了 1 段内整句复读/);
});

test('cleanOut：跨段复读的采用分支不受影响（dropped>0 照常记决策）', () => {
	const gw = mkGw();
	const out = gw.cleanOut('今天真的很开心，谢谢你陪我聊。\n\n今天真的很开心，谢谢你陪我聊。', row);
	assert.equal(out, '今天真的很开心，谢谢你陪我聊');
	const n = gw.decisions.find((d) => d.kind === 'filtered' && /复读/.test(d.reason));
	assert.ok(n && /去掉了重复的 1 段/.test(n.reason), '跨段复读照常记「去掉重复段」决策');
});

test('cleanOut：无复读时不产生复读决策，原文原样出口', () => {
	const gw = mkGw();
	const out = gw.cleanOut('今天天气不错，出去走走吗。', row);
	assert.equal(out, '今天天气不错，出去走走吗');
	assert.equal(gw.decisions.filter((d) => d.kind === 'filtered' && /复读/.test(d.reason)).length, 0);
});

// ── P1 建议：叠词/重复强调豁免，整句复读照折 ────────────────

test('叠词豁免：好好/嗯嗯/我走我走/知道了知道了 原样保留（半长 1~3 不折半）', () => {
	for (const src of ['好好', '嗯嗯', '我走我走', '知道了知道了']) {
		const gw = mkGw();
		const out = gw.cleanOut(src, row);
		assert.equal(out, src, `${src} 是正常叠词/重复强调，不能被折半`);
		assert.equal(gw.decisions.filter((d) => d.kind === 'filtered' && /复读/.test(d.reason)).length, 0,
			`${src} 不得产生复读决策`);
	}
});

test('整句复读（半长 ≥ 8）仍被折：来吧…睡吧 无标点拼接', () => {
	const gw = mkGw();
	// 无句末标点时靠路径②对半折（半长 10 ≥ 8）
	const out = gw.cleanOut('来吧，往里挪了地方　睡吧来吧，往里挪了地方　睡吧', row);
	assert.equal(out, '来吧，往里挪了地方　睡吧', '半长 10 ≥ 8，路径②对半折生效');
	assert.ok(gw.decisions.some((d) => d.kind === 'filtered' && /折叠了 1 段内整句复读/.test(d.reason)));
});

test('整句复读带句末标点仍被折：路径①（切句）不受半长门槛影响', () => {
	const gw = mkGw();
	const out = gw.cleanOut('晚安。晚安。晚安。', row);
	assert.equal(out, '晚安', '相邻整句复读（路径①）折成一句，跟半长门槛无关');
});

console.log('issue-306-cleanout-adopt: all assertions passed');

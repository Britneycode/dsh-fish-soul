// #540 回归测试（红测先行）：合并转发里的图片要跟正文一样进入模型的视觉链路。
//   诉求（issue）：转发文字 #499 已展开，但图段只剩【图片】占位符；图片要像普通入站图那样
//   下载/识图/passImage；视频、语音保持占位符不动。
//   行为链：forwardLines 提取图段 url → expandForwards 并进 m.images →
//   pushBacklog 存图（backlog 路径）→ takeBacklog 能取到（带「合并转发里的图」标注）。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-540-');
process.env.DSH_HOME = home;

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const db = openDatabase();

// 转发内容：甲发了文字+图，乙纯图（mface 表情），丙文字+视频（视频保持占位不进图列表）
const FORWARD_DATA = {
	messages: [
		{ sender: { user_id: '10001', nickname: '甲' }, content: [
			{ type: 'text', data: { text: '看这只猫' } },
			{ type: 'image', data: { url: 'https://multimedia.example/cat.jpg', file: 'cat.jpg' } }
		] },
		{ sender: { user_id: '10002', nickname: '乙' }, content: [
			{ type: 'image', data: { url: 'https://multimedia.example/dog.png' } }
		] },
		{ type: 'node', data: { nickname: '丙', content: [
			{ type: 'text', data: { text: '视频在这' } },
			{ type: 'video', data: { url: 'https://multimedia.example/v.mp4' } }
		] } }
	]
};

function gateway540() {
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		db,
		log: () => {},
		diag: null,
		stickers: null,
		random: () => 0.5,
		backlog: new Map(),
		interjects: new Map(),
		follow: new Map(),
		closedUntil: new Map(),
		heatOf: () => ({ state: 'normal' }),
		interjectChance: () => 0,
		soul: { personaName: () => '肥鱼' },
		ctx: { get: () => null },
		channel: { connected: true, call: async () => FORWARD_DATA },
		getConfig: () => ({
			qq: { groupAllowList: ['9001'], mentionOnly: false, followUpCount: 3, followUpSeconds: 120, replyWindowMinutes: 10, interject: { enabled: false } },
			behavior: { forward: { enabled: true, maxLines: 15 } },
			masterQqUin: '10001'
		}),
		note: () => {}
	});
	return gw;
}

const groupMsg = (over = {}) => ({
	channel: 'qq', chatType: 'group', channelId: 'group:9001', targetId: '9001', groupId: '9001',
	userId: '20002', nickname: '群友', subType: 'normal', messageId: 'm-fwd-1', mentioned: false,
	replyId: null, text: '【合并转发（暂时看不了）】', images: [], links: [], records: [], files: [],
	forwards: [{ id: 'fwd-abc' }], timeMs: Date.now(), ...over
});

// ① 点名轮：expandForwards 后转发图进 m.images，正文占位改成【图N】
{
	const gw = gateway540();
	const m = groupMsg({ mentioned: true });
	await gw.expandForwards(m);
	assert.equal(m.images.length, 2, `转发里两张图要进 m.images（视频不算），实际 ${m.images.length}：${JSON.stringify(m.images)}`);
	assert.equal(m.images[0].url, 'https://multimedia.example/cat.jpg');
	assert.equal(m.images[1].url, 'https://multimedia.example/dog.png');
	assert.ok(m.text.includes('看这只猫'), '文字正文保持展开');
	assert.ok(!m.text.includes('【图片】'), `正文里的【图片】占位应改为编号【图1】：${m.text}`);
	assert.ok(m.text.includes('【图1】'), '甲那行要标【图1】');
	assert.ok(m.text.includes('【图2】'), '乙那行要标【图2】');
	assert.ok(m.text.includes('【视频】'), '视频占位符保持');
	assert.ok(!m.text.includes('【表情图】'), '乙纯图节点不再只剩【表情图】占位');
	console.log('ok 540-1 转发图进 m.images，正文标【图N】，视频保持占位');
}

// ② backlog 路径：没点名的转发消息进 backlog 也带图
{
	const gw = gateway540();
	await gw.decide(groupMsg(), null, gw.qqConfig());
	const r = gw.takeBacklog('group:9001', new Set());
	assert.ok(r.images.length >= 1, `backlog 路径的转发图要能取到，实际 ${r.images.length}`);
	assert.ok(r.images.some((x) => x.img.url === 'https://multimedia.example/cat.jpg'), 'backlog 里的转发图 url 正确');
	assert.ok(r.lines.some((l) => l.includes('看这只猫')), 'backlog 行里文字仍在');
	console.log('ok 540-2 backlog 路径转发图不丢');
}

// ③ 图超过上限不炸：转发里 6 张图，只取前 4 张，正文编号与实际入图一致
{
	const gw = gateway540();
	const six = { messages: Array.from({ length: 6 }, (_, i) => ({
		sender: { nickname: `丁${i}` }, content: [{ type: 'text', data: { text: `第${i}` } }, { type: 'image', data: { url: `https://multimedia.example/x${i}.jpg` } }]
	})) };
	gw.channel.call = async () => six;
	const m = groupMsg({ mentioned: true });
	await gw.expandForwards(m);
	assert.equal(m.images.length, 4, `上限 4 张，实际 ${m.images.length}`);
	assert.equal(m.images[3].url, 'https://multimedia.example/x3.jpg', '取前 4 张');
	assert.ok(m.text.includes('【图4】'), '第 4 张的行有编号');
	assert.ok(!m.text.includes('【图5】'), `超限的图不编号：${m.text}`);
	console.log('ok 540-3 图上限 4 张且编号与入图一致');
}

// ④ 展开失败 / 取不到内容：行为退回旧样子（只剩占位符），不炸不误标
{
	const gw = gateway540();
	gw.channel.call = async () => null;
	const m = groupMsg({ mentioned: true });
	await gw.expandForwards(m);
	assert.equal(m.images.length, 0, '取不到内容不得凭空造图');
	assert.ok(m.text.includes('【合并转发（暂时看不了）】'), '展开失败保持占位符');
	console.log('ok 540-4 展开失败退回占位符');
}

console.log('✓ #540 全部通过');

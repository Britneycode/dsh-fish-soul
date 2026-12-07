// #255：桌面会话（channel=dsh）默认继承主人身份（#57 原行为），但可配置关闭。
// 根因：speakerView 把所有 dsh 会话都当主人 → recall 不传 speaker 就能读出全部私聊记忆
//（recall 只对 qq-group / douyin-group 做 excludePrivate，dsh 不在其中）。
// 修法：加 tools.desktopAsMaster（默认 true 保持现行为），false 时 dsh 会话保持 UNKNOWN_OWNER。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ok = (msg) => console.log('✓', msg);

// 1. config-schema：tools.desktopAsMaster 存在且默认 true（不配置 = 现行为不变）
{
	const { fishSoulConfigSchema } = await import('../lib/config-schema.js');
	const makeNode = (def, shape = null) => new Proxy({ __def: def, __shape: shape }, {
		get(target, prop) {
			if (prop in target) return target[prop];
			if (prop === 'default') return (v) => makeNode(v, target.__shape);
			return () => makeNode(target.__def, target.__shape);
		}
	});
	const fakeZ = {
		object: (shape) => makeNode({}, shape),
		string: () => makeNode(''),
		number: () => makeNode(0),
		boolean: () => makeNode(false),
		array: () => makeNode([]),
		dict: () => makeNode({}),
		record: () => makeNode({}),
		any: () => makeNode(null)
	};
	const schema = fishSoulConfigSchema(fakeZ);
	assert.ok(schema.__shape.tools, 'schema 必须包含 tools');
	assert.ok(schema.__shape.tools.__shape.desktopAsMaster, 'tools 里必须有 desktopAsMaster 字段');
	assert.equal(schema.__shape.tools.__shape.desktopAsMaster.__def, true, 'desktopAsMaster 默认必须是 true（#57 现行为不变）');
	ok('config-schema：tools.desktopAsMaster 存在且默认 true');
}

// 2. 源码级断言：speakerView 的 dsh 认主分支必须读 desktopAsMaster
{
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	const idx = src.indexOf("ch === 'dsh' && ownerId === UNKNOWN_OWNER");
	assert.ok(idx > -1, 'speakerView 里必须有 dsh 认主分支');
	// 该行必须带 desktopAsMaster 条件（#255：可关）
	const lineEnd = src.indexOf('\n', idx);
	const line = src.slice(idx, lineEnd);
	assert.ok(
		line.includes('desktopAsMaster'),
		`dsh 认主分支必须读 tools.desktopAsMaster（#255），实际：${line.trim()}`
	);
	assert.ok(
		line.includes('!== false'),
		'判据必须是「!== false」（未配置 = true = 现行为不变），不能写成 === true'
	);
	ok('speakerView：dsh 认主分支读 desktopAsMaster，未配置 = 认主（现行为）');
}

console.log('\ndsh-desktop-as-master ok');

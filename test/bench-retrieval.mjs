import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
// 用法：node test/bench-retrieval.mjs <源码绝对目录> <条数> [one-owner|multi-owner] [dim=1536]
// 本地合成数据；不包含远程 embedding 网络延迟。默认 1536 维贴近生产 embedding 体积。
const root = process.argv[2], total = Number(process.argv[3]);
const oneOwner = process.argv[4] === 'one-owner';
const dim = process.argv[5] === undefined ? 1536 : Number(process.argv[5]);
if (!root || !Number.isSafeInteger(total) || total < 1) throw Error('传入源码目录和正整数条数');
if (!Number.isSafeInteger(dim) || dim < 1 || dim > 8192) throw Error('dim 必须是 1..8192 的整数');
const home = mkdtempSync(join(tmpdir(), 'fish-bench-')); process.env.DSH_HOME = home;
const imp = (rel) => import(pathToFileURL(join(root, rel)).href);
const { openDatabase } = await imp('lib/db.js');
const { vectorRanks, normalizeToBlob } = await imp('lib/retrieval.js');
const db = openDatabase();
try {
	db.exec('BEGIN');
	const mem = db.prepare("INSERT INTO memory (character_id,owner_id,channel,channel_id,kind,content,keywords,created_at,updated_at,visibility,about) VALUES ('feiyu',?,'qq-private',?,'fact','text','test',1,1,?,?)");
	const vec = db.prepare("INSERT INTO vec(memory_id,model_id,dim,generation_id,blob) VALUES(?,'bench',?,1,?)");
	const qVec = new Array(dim).fill(0);
	qVec[0] = 1;
	const blob = normalizeToBlob(qVec);
	for (let i = 0; i < total; i++) {
		const isTarget = oneOwner || i % 100 === 0;
		const r = mem.run(isTarget ? 'user:target' : `user:${i % 999}`, isTarget ? 'private:10001' : `private:${20000 + (i % 999)}`, i % 3 === 0 ? 'private' : 'normal', i % 1000 === 1 ? 'user:target' : null);
		vec.run(r.lastInsertRowid, dim, blob);
	}
	db.exec('COMMIT');
	db.prepare("INSERT INTO vec_meta(id,model_id,dim,generation_id,built_at,status) VALUES(1,'bench',?,1,1,'ready')").run(dim);
	const args = { db, embedder: { embed: async () => ({ vectors: [qVec] }) }, characterId: 'feiyu', ownerId: 'user:target', channelId: 'private:10001', query: 'test', embeddingCfg: { model: 'bench' } };
	const out = [];
	for (let i = 0; i < 8; i++) {
		const t = performance.now();
		const r = await vectorRanks(args);
		const ms = performance.now() - t;
		if (!r) throw Error('no result');
		if (i > 0) out.push(ms);
	}
	out.sort((a, b) => a - b);
	console.log(JSON.stringify({
		total,
		oneOwner,
		dim,
		blobMB: +((total * dim * 4) / 1e6).toFixed(2),
		candidate: db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id='user:target' OR (about='user:target' AND visibility='normal')").get().n,
		medianMs: +out[Math.floor(out.length / 2)].toFixed(1),
		minMs: +out[0].toFixed(1),
		maxMs: +out.at(-1).toFixed(1),
		sampleCount: out.length
	}));
} finally {
	db.close();
	rmSync(home, { recursive: true, force: true });
}

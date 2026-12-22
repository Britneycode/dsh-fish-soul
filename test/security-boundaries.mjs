import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { 抠正文图 } from '../lib/channels/vendor/qq-bridge.js';
import { tmpHome } from './_tmp.mjs';
import { readResponseBounded } from '../lib/bounded-response.js';
import { fetchInboundImage } from '../lib/gateway-util.js';
import { ChatGateway } from '../lib/gateway.js';
import { registerRoutes } from '../lib/routes.js';
import { openDatabase } from '../lib/db.js';

const home = tmpHome('dsh-security-');
process.env.DSH_HOME = home;

test('下载按实际字节限流：无长度、伪造长度、边界和超限', async () => {
  const response = (parts, length) => new Response(new ReadableStream({
    start(controller) { for (const part of parts) controller.enqueue(Buffer.from(part)); controller.close(); }
  }), { headers: length === undefined ? {} : { 'content-length': String(length) } });
  assert.equal((await readResponseBounded(response(['ab', 'cd']), 4)).toString(), 'abcd');
  assert.equal(await readResponseBounded(response(['ab', 'cde']), 4), null);
  assert.equal(await readResponseBounded(response(['abcde'], 1), 4), null);
  assert.equal(await readResponseBounded(response(['x'], 99), 4), null);
  assert.equal((await readResponseBounded(response([]), 4)).length, 0);
});

test('入站图片的两个远程字段都传递限额，不能读取本地 URL', async () => {
  const calls = [];
  const download = async (url, opts) => { calls.push({ url, ...opts }); return null; };
  assert.equal((await fetchInboundImage({ url: 'https://example.test/image' }, download)).ok, false);
  assert.equal((await fetchInboundImage({ file: 'https://example.test/image' }, download)).ok, false);
  assert.deepEqual([...new Set(calls.map(x => x.maxBytes))], [10 * 1024 * 1024], '所有尝试都带限额（#147：同一源会重试一次，按次断言不可靠）');
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('QQ 和 B站/抖音私信都拒绝越界链接，正常图片继续可发', async () => {
  const ws = join(home, 'ws'); const outside = join(home, 'outside');
  mkdirSync(ws, { recursive: true }); mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, 'ok.png'), PNG); writeFileSync(join(outside, 'secret.png'), PNG);
  const gateway = Object.assign(Object.create(ChatGateway.prototype), { log() {}, canvasConvert: null });
  const resolveImage = (p) => gateway.resolveImageFile(p, ws);
  assert.deepEqual(Buffer.from(resolveImage('ok.png').data.file.slice(9), 'base64'), PNG);
  assert.ok(gateway.localImagePath('ok.png', ws));
  assert.equal(resolveImage(join(outside, 'secret.png')), null);
  assert.equal(gateway.localImagePath(join(outside, 'secret.png'), ws), null);
  const neighbor = join(home, 'ws-neighbor'); mkdirSync(neighbor); writeFileSync(join(neighbor, 'x.png'), PNG);
  assert.equal(gateway.localImagePath(join(neighbor, 'x.png'), ws), null);
  const dataDir = join(home, 'fish-soul'); mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'data.png'), PNG);
  assert.ok(gateway.localImagePath(join(dataDir, 'data.png'), ws));
  assert.ok(resolveImage(join(dataDir, 'data.png')));
  // Unix 普通符号链接 / Windows junction：创建失败就失败，不允许静默跳过。
  symlinkSync(outside, join(ws, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(resolveImage('escape/secret.png'), null);
  assert.equal(gateway.localImagePath('escape/secret.png', ws), null);
  if (process.platform !== 'win32') {
    symlinkSync(join(outside, 'secret.png'), join(ws, 'linked.png'), 'file');
    assert.equal(resolveImage('linked.png'), null);
    assert.equal(gateway.localImagePath('linked.png', ws), null);
  }
  assert.equal(gateway.localImagePath('missing.png', ws), null);
  mkdirSync(join(ws, 'directory.png'));
  assert.equal(gateway.localImagePath('directory.png', ws), null);
  const escaped = 抠正文图('![x](escape/secret.png)').图;
  assert.equal((await gateway.dmImages({ workspace_path: ws }, escaped, { images: [] })).length, 0);
  const allowed = 抠正文图('![x](ok.png)').图;
  const images = await gateway.dmImages({ workspace_path: ws }, allowed, { images: [] });
  assert.equal(images.length, 1);
  assert.deepEqual(images[0].bytes, PNG);
});

test('入站 file:// 无论大小均拒绝，不能读取本地敏感文件', async () => {
  const dir = join(home, 'local'); mkdirSync(dir, { recursive: true });
  const file = join(dir, 'local.png'); writeFileSync(file, PNG);
  assert.equal((await fetchInboundImage({ url: pathToFileURL(file).href })).ok, false);
  assert.equal((await fetchInboundImage({ file: pathToFileURL(file).href })).ok, false);
  assert.equal((await fetchInboundImage({ url: pathToFileURL(dir).href })).ok, false);
});

test('图片允许目录都不可用时拒绝发送并记录警告', () => {
  const prev = process.env.DSH_HOME;
  const isolated = join(home, 'missing-roots-home');
  process.env.DSH_HOME = isolated;
  try {
    const logs = [];
    const gateway = Object.assign(Object.create(ChatGateway.prototype), { log: (...args) => logs.push(args) });
    const missingWorkspace = join(isolated, 'workspace');
    assert.equal(gateway.localImagePath('x.png', missingWorkspace), null);
    assert.equal(gateway.resolveImageFile('x.png', missingWorkspace), null);
    assert.equal(logs.length, 2);
    assert.ok(logs.every(([level, message]) => level === 'warn' && message.includes('图片允许目录不可用')));
  } finally { process.env.DSH_HOME = prev; }
});

// Linux 的无写入端 FIFO 在阻塞 open 时会卡住，使用子进程超时防止回归时挂住整个套件。
if (process.platform === 'linux') test('入站 file:// 的 FIFO 不阻塞且不作为普通图片读取', () => {
  const fifo = join(home, 'image-fifo');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 5000 });
  assert.equal(made.status, 0, `创建 FIFO 失败: ${made.error ?? made.stderr}`);
  const moduleUrl = pathToFileURL(join(process.cwd(), 'lib/gateway-util.js')).href;
  const script = `import { fetchInboundImage } from ${JSON.stringify(moduleUrl)};
const result = await fetchInboundImage({ url: ${JSON.stringify(pathToFileURL(fifo).href)} });
if (result.ok !== false) process.exit(2);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.error, undefined, `FIFO 读取被阻塞: ${child.error}`);
  assert.equal(child.status, 0, `FIFO 应被拒绝: ${child.stderr}`);
});

test('sameOrigin 缺失 sec-fetch-site 时仍校验 Origin/Referer，且 /retrieval/probe 不向异源泄露已存 apiKey', async () => {
  const db = openDatabase();
  const probed = [];
  let config = { embedding: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-stored-secret', model: 'm1' } };
  let handler = null;
  try {
    registerRoutes({}, {
      db, clock: { now: () => 1700000000000 }, worker: {},
      embedder: { probeWith: async (c) => { probed.push(c); return { ok: true, latencyMs: 1, detectedDim: 8 }; } },
      getConfig: () => config, saveConfig: () => {}, log: () => {},
      gate: { ready: (h) => { handler = h; } },
    });
    const call = async (path, body, headers = {}) => {
      let code = 0; let payload = null;
      const req = Readable.from([Buffer.from(JSON.stringify(body))]);
      req.method = 'POST'; req.url = `/api/plugins/fish-soul${path}`; req.headers = headers;
      await handler(req, { writeHead(c) { code = c; }, end(s) { payload = JSON.parse(String(s)); } });
      return { code, payload };
    };

    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { 'sec-fetch-site': 'cross-site' })).code, 403);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { origin: 'https://evil.example', host: '192.168.1.10:3080' })).code, 403);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { origin: 'null', host: '127.0.0.1:3080' })).code, 403);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { referer: 'http://evil.example/p', host: '127.0.0.1:3080' })).code, 403);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { origin: 'http://127.0.0.1:3080' })).code, 403);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { origin: 'http://192.168.1.10:3080', host: '192.168.1.10:3080' })).code, 200);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, { referer: 'http://192.168.1.10:3080/settings', host: '192.168.1.10:3080' })).code, 200);
    assert.equal((await call('/desktop/pet-token', { action: 'revoke' }, {})).code, 200);

    const leak = await call('/retrieval/probe', { baseURL: 'https://evil.example/v1', model: 'm1' });
    assert.equal(leak.code, 200);
    assert.equal(leak.payload.ok, false);
    assert.equal(leak.payload.errorCode, 'NO_KEY_OR_ENDPOINT');
    assert.equal(probed.length, 0, '异源 baseURL 不得携带已存 apiKey 发往外部');

    const sameOriginRes = await call('/retrieval/probe', { baseURL: 'https://api.openai.com/v2', model: 'm1' });
    assert.equal(sameOriginRes.code, 200);
    assert.equal(probed.length, 1);
    assert.equal(probed[0].apiKey, 'sk-stored-secret');

    const omittedRes = await call('/retrieval/probe', { model: 'm2' });
    assert.equal(omittedRes.code, 200);
    assert.equal(probed.length, 2);
    assert.equal(probed[1].baseURL, 'https://api.openai.com/v1');
    assert.equal(probed[1].apiKey, 'sk-stored-secret');

    const explicitKeyRes = await call('/retrieval/probe', { baseURL: 'https://other.example/v1', apiKey: 'sk-new', model: 'm1' });
    assert.equal(explicitKeyRes.code, 200);
    assert.equal(probed.length, 3);
    assert.equal(probed[2].apiKey, 'sk-new');
  } finally { db.close(); }
});

test('isMasterChannel 不放行未配置空主号与未知前缀通道', () => {
  const unconfigured = Object.assign(Object.create(ChatGateway.prototype), {
    getConfig: () => ({ masterQqUin: '', bili: { masterUid: '' }, tools: { sessionAllow: 'master' } }),
  });
  for (const ch of ['dsh', '', undefined, 'private:', 'bili:', 'private:10001', 'bili:999']) {
    assert.equal(unconfigured.isMasterChannel(ch), false, `未配置主号时 ${String(ch)} 不得拥有主人权限`);
  }
  assert.equal(unconfigured.sessionOpenFor('dsh'), false);
  assert.equal(unconfigured.sessionOpenFor('private:'), false);

  const configured = Object.assign(Object.create(ChatGateway.prototype), {
    getConfig: () => ({ masterQqUin: '10001', bili: { masterUid: '999' }, tools: { sessionAllow: 'master' } }),
  });
  assert.equal(configured.isMasterChannel('private:10001'), true);
  assert.equal(configured.isMasterChannel('bili:999'), true);
  for (const ch of ['dsh', 'unknown:10001', 'group:10001', 'douyin:10001', 'private:', 'bili:']) {
    assert.equal(configured.isMasterChannel(ch), false, `已配置主号时 ${String(ch)} 不得匹配`);
  }
});

test('readBodyLogged 透传 maxBytes，大导入路由不被 256KB 默认上限截断', async () => {
  const db = openDatabase();
  const imported = [];
  const logs = [];
  let handler = null;
  try {
    registerRoutes({}, {
      db, clock: { now: () => 1700000000000 }, worker: {},
      worldBooks: {
        import: (text, opts) => { imported.push({ len: text.length, fileName: opts.fileName }); return { id: 'b1', name: opts.fileName, entries: [] }; },
        summary: () => [],
      },
      getConfig: () => ({}), saveConfig: () => {}, log: (_level, msg) => logs.push(String(msg)),
      gate: { ready: (h) => { handler = h; } },
    });
    const call = async (path, body) => {
      let code = 0; let payload = null;
      const req = Readable.from([Buffer.from(JSON.stringify(body))], { autoDestroy: false });
      let destroyCalled = false;
      req.method = 'POST'; req.url = `/api/plugins/fish-soul${path}`; req.headers = {};
      req.destroy = () => { destroyCalled = true; };
      await handler(req, { writeHead(c) { code = c; }, end(s) { payload = JSON.parse(String(s)); } });
      return { code, payload, destroyCalled };
    };

    const bigText = 'x'.repeat(300 * 1024);
    const okRes = await call('/worldinfo/import', { text: bigText, fileName: 'big.json' });
    assert.equal(okRes.code, 200);
    assert.equal(okRes.payload.ok, true);
    assert.equal(okRes.destroyCalled, false);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].len, 300 * 1024);

    const tooBigStandard = await call('/desktop/pet-token', { action: 'revoke', pad: bigText });
    assert.equal(tooBigStandard.destroyCalled, true, '标准 256KB 路由仍必须在超限时断开连接');
    assert.equal(tooBigStandard.code, 400);
    assert.equal(tooBigStandard.payload.ok, false);
    assert.ok(logs.some((m) => m.includes('请求体超过 256KB')));
  } finally { db.close(); }
});

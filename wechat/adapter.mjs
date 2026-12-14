#!/usr/bin/env node
/**
 * OneBot v11 聚合适配器：把 QQ(NapCat) 与 微信(MimicWX) 合并成一个 OneBot 流。
 *
 *   NapCat  (ws://127.0.0.1:3001) ─┐
 *                                  ├─→ 本服务 (ws://127.0.0.1:3002) ─→ fish-soul
 *   MimicWX (ws://127.0.0.1:8898/ws)┘
 *
 * 微信侧用户 ID 映射：wxid → 稳定 9 位数字（哈希），与真实 QQ 号空间区分开。
 * 微信群聊默认忽略（用户明确不需要）。
 */

import { WebSocketServer, WebSocket } from 'ws';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// ── 配置 ────────────────────────────────────────────────────────────
const CFG = {
  listenPort: Number(process.env.ADAPTER_PORT || 3002),
  napcatUrl: process.env.NAPCAT_URL || 'ws://127.0.0.1:3001',
  napcatToken: process.env.NAPCAT_TOKEN || '',
  wxApi: process.env.WX_API || 'http://127.0.0.1:8898',
  wxWs: process.env.WX_WS || 'ws://127.0.0.1:8898/ws',
  wxToken: process.env.WX_TOKEN || '62811901aaAA',
  stateDir: process.env.ADAPTER_STATE || '/home/AIQQ/wx-adapter/state',
  ignoreWxGroups: process.env.WX_IGNORE_GROUPS === '1',
  groupAlwaysReply: process.env.WX_GROUP_ALWAYS_REPLY !== '0',
};

const ts = () => new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
const log = (lvl, msg) => console.log(`[${ts()}] ${lvl} ${msg}`);

// ── wxid → 数字 ID 映射（持久化，稳定）──────────────────────────────
const MAP_FILE = join(CFG.stateDir, 'wxid-map.json');
let wxidMap = {};
let idMap = {};

function loadMap() {
  try { if (existsSync(MAP_FILE)) wxidMap = JSON.parse(readFileSync(MAP_FILE, 'utf8')); } catch (e) { log('WARN', 'map load failed: ' + e.message); }
  idMap = {};
  for (const [wxid, v] of Object.entries(wxidMap)) idMap[v.id] = wxid;
}
function saveMap() {
  try { mkdirSync(dirname(MAP_FILE), { recursive: true }); writeFileSync(MAP_FILE, JSON.stringify(wxidMap, null, 2)); } catch (e) { log('WARN', 'map save failed: ' + e.message); }
}
function wxidToId(wxid, name) {
  if (wxidMap[wxid]) {
    if (name && wxidMap[wxid].name !== name) { wxidMap[wxid].name = name; saveMap(); }
    return wxidMap[wxid].id;
  }
  const h = createHash('sha1').update('wx:' + wxid).digest();
  const n = (h.readUInt32BE(0) % 90000000) + 10000000;
  const id = Number('9' + n);
  wxidMap[wxid] = { id, name: name || '' };
  idMap[id] = wxid;
  saveMap();
  return id;
}
function idToWxid(id) { return idMap[Number(id)] || null; }

// ── NapCat 连接 ─────────────────────────────────────────────────────
class NapCatLink {
  constructor() { this.ws = null; this.selfId = ''; this.pending = new Map(); this.seq = 1; this.ready = false; }
  connect() {
    const url = CFG.napcatToken
      ? `${CFG.napcatUrl}?access_token=${encodeURIComponent(CFG.napcatToken)}`
      : CFG.napcatUrl;
    log('INFO', `NapCat connecting ${url}`);
    this.ws = new WebSocket(url);
    this.ws.on('open', async () => {
      log('INFO', 'NapCat connected');
      this.ready = true;
      try {
        const info = await this.call('get_login_info', {});
        this.selfId = String(info?.user_id ?? '');
        log('INFO', `NapCat login: ${info?.nickname} / ${this.selfId}`);
      } catch (e) { log('WARN', 'get_login_info failed: ' + e.message); }
    });
    this.ws.on('message', (buf) => this.onMessage(buf.toString()));
    this.ws.on('close', () => { this.ready = false; log('WARN', 'NapCat closed, retry in 3s'); setTimeout(() => this.connect(), 3000); });
    this.ws.on('error', (e) => log('WARN', 'NapCat error: ' + e.message));
  }
  onMessage(text) {
    let d; try { d = JSON.parse(text); } catch { return; }
    if (d.echo && this.pending.has(d.echo)) {
      const p = this.pending.get(d.echo);
      this.pending.delete(d.echo);
      clearTimeout(p.timer);
      if (d.status === 'ok' || d.retcode === 0) p.resolve(d.data);
      else p.reject(new Error(d.wording || d.message || 'napcat error'));
      return;
    }
    if (d.post_type) fanout(d);
  }
  call(action, params, timeoutMs) {
    params = params || {};
    timeoutMs = timeoutMs || 15000;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('napcat not connected'));
    const echo = `ad_${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(echo); reject(new Error(action + ' timeout')); }, timeoutMs);
      this.pending.set(echo, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ action, params, echo }));
    });
  }
}

// ── MimicWX 连接（WebSocket 订阅，非轮询）───────────────────────────
class WxLink {
  constructor() { this.ws = null; this.selfId = ''; this.seen = new Set(); this.connected = false; }
  async start() {
    try {
      const st = await this.api('/status');
      if (st && st.status === '已登录') log('INFO', `MimicWX ready, contacts=${st.contacts}`);
      else log('WARN', 'MimicWX not logged in: ' + JSON.stringify(st));
    } catch (e) { log('WARN', 'MimicWX status: ' + e.message); }
    this.connect();
  }
  connect() {
    const url = `${CFG.wxWs}?token=${encodeURIComponent(CFG.wxToken)}`;
    log('INFO', 'MimicWX WS connecting');
    this.ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + CFG.wxToken } });
    this.ws.on('open', () => { this.connected = true; log('INFO', 'MimicWX WS connected'); });
    this.ws.on('message', (buf) => {
      let d; try { d = JSON.parse(buf.toString()); } catch { return; }
      if (d.type === 'db_message') this.handle(d);
    });
    this.ws.on('close', () => { this.connected = false; log('WARN', 'MimicWX WS closed, retry 5s'); setTimeout(() => this.connect(), 5000); });
    this.ws.on('error', (e) => log('WARN', 'MimicWX WS error: ' + e.message));
  }
  stop() { if (this.ws) { try { this.ws.close(); } catch (e) {} } }
  async api(path, opts) {
    opts = opts || {};
    const r = await fetch(CFG.wxApi + path, {
      method: opts.method || 'GET',
      body: opts.body,
      headers: { Authorization: 'Bearer ' + CFG.wxToken, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
    });
    if (!r.ok) throw new Error(`${path} HTTP ${r.status}`);
    return r.json();
  }
  handle(m) {
    const chat = String(m.chat || '');
    if (m.is_self) return;

    const isGroup = chat.indexOf('@chatroom') >= 0;
    if (CFG.ignoreWxGroups && isGroup) return;

    const wxid = String(m.talker || chat || '');
    if (!wxid) return;
    const name = m.talker_display || m.chat_display || wxid;
    const key = `${chat}#${m.local_id}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > 5000) { const it = this.seen.values(); for (let i = 0; i < 1000; i++) this.seen.delete(it.next().value); }

    const text = renderWxText(m);
    if (!text) return;

    if (isGroup) {
      // 微信群：群号用 chatroom id 哈希，发言人用 talker 哈希
      const gid = wxidToId(chat, m.chat_display || chat);
      const uid = wxidToId(wxid, name);
      log('INFO', `WX群 入站 [${m.chat_display || chat}] ${name}: ${text.slice(0, 30)}`);
      // WX_GROUP_ALWAYS_REPLY=1 时伪造 @ 标记，让 fish-soul 认为每条都被点名
      const fakeAt = CFG.groupAlwaysReply;
      const msgText = fakeAt ? '@小九 ' + text : text;
      const segs = fakeAt
        ? [{ type: 'at', data: { qq: String(this.selfId || 9) } }, { type: 'text', data: { text } }]
        : [{ type: 'text', data: { text } }];
      fanout({
        post_type: 'message',
        message_type: 'group',
        sub_type: 'normal',
        time: Math.floor(m.create_time || Date.now() / 1000),
        self_id: Number(this.selfId || 9),
        message_id: Number(m.local_id) || Date.now(),
        group_id: gid,
        user_id: uid,
        raw_message: msgText,
        message: segs,
        sender: { user_id: uid, nickname: name, card: name },
        _wx: { wxid, chat, local_id: m.local_id, group: true },
      });
      return;
    }

    const uid = wxidToId(wxid, name);
    log('INFO', `WX 入站 ${name}: ${text.slice(0, 40)}`);
    fanout({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      time: Math.floor(m.create_time || Date.now() / 1000),
      self_id: Number(this.selfId || 9),
      message_id: Number(m.local_id) || Date.now(),
      user_id: uid,
      raw_message: text,
      message: [{ type: 'text', data: { text } }],
      sender: { user_id: uid, nickname: name, card: '' },
      _wx: { wxid, chat, local_id: m.local_id },
    });
  }
  /**
   * 确保微信当前会话就是目标会话。
   *
   * MimicWX 发送前会检查「是否已在目标聊天」，但它的检测在窗口未选中任何会话
   * （聊天区空白）时会误判为「已在聊天」→ 跳过切换 → 粘贴的文本进不去 → 发送失败。
   * 所以发送前主动切一次会话，避免这个误判。
   */
  async ensureChat(wxid) {
    try {
      const r = await this.api('/chat', { method: 'POST', body: JSON.stringify({ who: wxid }) });
      if (r && r.success === false) log('WARN', `切换会话失败 ${wxid}: ${JSON.stringify(r)}`);
      // 给 UI 一点时间完成切换
      await new Promise((res) => setTimeout(res, 1200));
    } catch (e) {
      log('WARN', `切换会话异常 ${wxid}: ${e.message}`);
    }
  }

  async send(userId, text) {
    const wxid = idToWxid(userId);
    if (!wxid) throw new Error('unknown wx user ' + userId);
    await this.ensureChat(wxid);
    const r = await this.api('/send', { method: 'POST', body: JSON.stringify({ to: wxid, text }) });
    if (!r || !r.sent) throw new Error('wx send failed: ' + JSON.stringify(r));
    log('INFO', `WX 出站 → ${wxid}: ${text.slice(0, 30)}`);
    return { message_id: Date.now() };
  }

  async sendVoice(userId, fileData) {
    const wxid = idToWxid(userId);
    if (!wxid) throw new Error('unknown wx user ' + userId);
    await this.ensureChat(wxid);
    let b64 = String(fileData || '');
    if (b64.startsWith('base64://')) b64 = b64.slice(9);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw new Error('empty voice data');
    const tmpWav = `/tmp/wxvoice_${Date.now()}.wav`;
    writeFileSync(tmpWav, buf);
    log('INFO', `WX 语音出站 → ${wxid} (${buf.length} bytes)`);
    await new Promise((resolve, reject) => {
      execFile('/usr/bin/python3', ['/home/AIQQ/mimicwx/send_voice.py', tmpWav], {
        env: Object.assign({}, process.env, {
          DISPLAY: ':0',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        }),
        timeout: 120000,
      }, (err, stdout, stderr) => {
        if (err) {
          log('WARN', 'send_voice.py failed: ' + err.message + ' / ' + String(stderr).slice(0, 200));
          reject(err);
        } else {
          log('INFO', 'send_voice.py ok: ' + String(stdout).trim().slice(0, 100));
          resolve();
        }
      });
    });
    return { message_id: Date.now() };
  }
}

function renderWxText(m) {
  const p = m.parsed || {};
  const t = p.type || p.Type || '';
  switch (t) {
    case 'Text': return String(p.text != null ? p.text : (p.Text != null ? p.Text : m.content || ''));
    case 'Image': return '【图片】';
    case 'Voice': {
      const ms = p.duration_ms != null ? p.duration_ms : p.durationMs;
      return ms ? `【语音 ${Math.round(ms / 1000)}s】` : '【语音】';
    }
    case 'Video': return '【视频】';
    case 'Emoji': return '【表情】';
    case 'App': return '【链接】' + (p.title || '');
    case 'File': return '【文件】' + (p.file_name || '');
    default: {
      const raw = String(m.content || '');
      return raw.length > 500 ? raw.slice(0, 500) : raw;
    }
  }
}

// ── 下游连接管理 ────────────────────────────────────────────────────
const downstream = new Set();
function fanout(obj) {
  if (obj && obj.post_type === 'message') {
    const kind = obj.message_type === 'group' ? 'QQ群' : (obj._wx ? 'WX' : 'QQ私聊');
    const who = (obj.sender && obj.sender.nickname) || obj.user_id;
    const txt = String(obj.raw_message || '').slice(0, 30);
    log('INFO', `转发 ${kind} [${obj.group_id || obj.user_id}] ${who}: ${txt}`);
  }
  const s = JSON.stringify(obj);
  for (const c of downstream) {
    if (c.readyState === WebSocket.OPEN) { try { c.send(s); } catch (e) {} }
  }
}

const napcat = new NapCatLink();
const wx = new WxLink();

// ── OneBot 服务端 ───────────────────────────────────────────────────
const wss = new WebSocketServer({ port: CFG.listenPort, host: '127.0.0.1' });
wss.on('connection', (ws, req) => {
  log('INFO', `downstream connected from ${req.socket.remoteAddress}`);
  downstream.add(ws);
  ws.on('close', () => { downstream.delete(ws); log('INFO', 'downstream closed'); });
  ws.on('error', () => downstream.delete(ws));
  ws.on('message', async (buf) => {
    let req2; try { req2 = JSON.parse(buf.toString()); } catch { return; }
    const action = req2.action;
    const params = req2.params || {};
    const echo = req2.echo;
    const reply = (data, ok, err) => {
      if (echo === undefined) return;
      const body = ok
        ? { status: 'ok', retcode: 0, data, echo }
        : { status: 'failed', retcode: 1400, wording: err, data: null, echo };
      try { ws.send(JSON.stringify(body)); } catch (e) {}
    };
    try {
      // 微信发送走 UI，实测 16 秒，远超 fish-soul 的 15 秒调用超时。
      // 微信发送本身是异步的（发出去即完成，不需要等确认），
      // 所以立即返回成功，后台异步执行，避免下游误判超时后重复发送。
      if (action === 'send_private_msg' || action === 'send_group_msg') {
        const targetId = Number(params.user_id || params.group_id);
        if (idToWxid(targetId)) {
          const segs = params.message;
          reply({ message_id: Date.now() }, true);
          void (async () => {
            try {
              const recSeg = Array.isArray(segs) ? segs.find((x) => x && x.type === 'record') : null;
              if (recSeg) await wx.sendVoice(targetId, recSeg.data && recSeg.data.file);
              else await wx.send(targetId, segsToText(segs));
            } catch (e) {
              log('WARN', `后台发送失败 ${action} → ${targetId}: ${e.message}`);
            }
          })();
          return;
        }
      }
      const data = await handleAction(action, params);
      reply(data, true);
    } catch (e) {
      log('WARN', `action ${action} failed: ${e.message}`);
      reply(null, false, e.message);
    }
  });
});
log('INFO', `adapter listening ws://127.0.0.1:${CFG.listenPort}`);

async function handleAction(action, p) {
  switch (action) {
    case 'get_login_info': {
      const qq = await napcat.call('get_login_info', {}).catch(() => null);
      return qq ? { user_id: Number(qq.user_id), nickname: qq.nickname } : { user_id: 0, nickname: 'adapter' };
    }
    case 'get_status': return { online: napcat.ready, good: true };
    case 'get_version_info': return { app_name: 'wx-adapter', app_version: '1.0.0', protocol_version: 'v11' };

    case 'get_friend_list': {
      const qqList = await napcat.call('get_friend_list', {}).catch(() => []);
      const wxList = Object.keys(wxidMap).map((wxid) => ({
        user_id: wxidMap[wxid].id, nickname: wxidMap[wxid].name || wxid, remark: '',
      }));
      return (Array.isArray(qqList) ? qqList : []).concat(wxList);
    }
    case 'get_group_list': {
      const qqList = await napcat.call('get_group_list', {}).catch(() => []);
      const wxGroups = Object.keys(wxidMap)
        .filter((k) => k.indexOf('@chatroom') >= 0)
        .map((k) => ({
          group_id: wxidMap[k].id,
          group_name: wxidMap[k].name || k,
          member_count: 0,
        }));
      return (Array.isArray(qqList) ? qqList : []).concat(wxGroups);
    }
    case 'get_group_info': return await napcat.call('get_group_info', { group_id: Number(p.group_id) });
    case 'get_stranger_info': {
      const id = Number(p.user_id);
      const wxid = idToWxid(id);
      if (wxid) return { user_id: id, nickname: wxidMap[wxid].name || wxid };
      return await napcat.call('get_stranger_info', { user_id: id });
    }

    case 'send_private_msg': {
      const uid = Number(p.user_id);
      if (idToWxid(uid)) {
        const recSeg = Array.isArray(p.message)
          ? p.message.find((x) => x && x.type === 'record')
          : null;
        if (recSeg) {
          const r = await wx.sendVoice(uid, recSeg.data && recSeg.data.file);
          return { message_id: r.message_id };
        }
        const text = segsToText(p.message);
        const r = await wx.send(uid, text);
        return { message_id: r.message_id };
      }
      return await napcat.call('send_private_msg', { user_id: uid, message: p.message }, 30000);
    }
    case 'send_group_msg': {
      const gid = Number(p.group_id);
      if (idToWxid(gid)) {
        const text = segsToText(p.message);
        const r = await wx.send(gid, text);
        return { message_id: r.message_id };
      }
      return await napcat.call('send_group_msg', { group_id: gid, message: p.message }, 30000);
    }
    case 'send_msg': {
      if (p.message_type === 'private') return await handleAction('send_private_msg', p);
      return await handleAction('send_group_msg', p);
    }

    case 'get_msg': return await napcat.call('get_msg', { message_id: Number(p.message_id) }).catch(() => null);
    case 'get_friend_msg_history':
    case 'get_group_msg_history': {
      const id = Number(p.user_id || p.group_id);
      if (idToWxid(id)) return { messages: [] };
      return await napcat.call(action, p);
    }

    // 微信不支持的 OneBot 动作：静默成功
    case 'set_input_status':
    case 'set_qq_profile':
    case 'set_qq_avatar':
    case 'delete_msg':
    case 'mark_msg_as_read':
    case 'send_like':
      return null;

    default:
      return await napcat.call(action, p);
  }
}

function segsToText(segs) {
  if (typeof segs === 'string') return segs;
  if (!Array.isArray(segs)) return String(segs == null ? '' : segs);
  return segs.map((s) => {
    if (s.type === 'text') return (s.data && s.data.text) || '';
    if (s.type === 'at') return '@' + ((s.data && s.data.qq) || '') + ' ';
    if (s.type === 'image') return '【图片】';
    return '';
  }).join('').trim();
}

// ── 启动 ────────────────────────────────────────────────────────────
loadMap();
mkdirSync(CFG.stateDir, { recursive: true });
napcat.connect();
wx.start().catch((e) => log('WARN', 'wx start: ' + e.message));

process.on('SIGTERM', () => { log('INFO', 'SIGTERM'); wx.stop(); process.exit(0); });
process.on('SIGINT', () => { log('INFO', 'SIGINT'); wx.stop(); process.exit(0); });

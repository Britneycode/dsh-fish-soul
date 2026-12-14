# WeChat 渠道接入方案（MimicWX → fish-soul）

> 面向 fish-soul 维护者的集成提案。本文档描述如何把**真实微信小号**接入 fish-soul 现有渠道体系，使其与 QQ / B站 / 抖音并列，共享人格、记忆与主动开口能力。
>
> 本目录自包含：微信接入所需的全部代码与文档都在这里，不依赖本仓库之外的 fork。

## 零、目录说明

```
wechat/
├── README.md                        ← 本文档
├── adapter.mjs                      ← OneBot 聚合适配器（QQ + 微信合流）
├── send_voice.py                    ← 微信语音发送脚本（UI 录音 + 虚拟麦克风）
└── patches/
    └── mimicwx-4.1.13.29.patch      ← 上游 MimicWX 的适配补丁
```

**MimicWX 不在本仓库内**，它是独立的上游项目，需要单独获取并打补丁：

- 上游仓库：`https://github.com/ccwawamiya/MimicWX-Linux`（fork 自 `wx-11/MimicWX-Linux`，MIT）
- 适配补丁：`patches/mimicwx-4.1.13.29.patch`，共 3 处改动（见第四节）

打补丁方式：

```bash
git clone https://github.com/ccwawamiya/MimicWX-Linux
cd MimicWX-Linux
git apply /path/to/wechat/patches/mimicwx-4.1.13.29.patch
```

## 一、为什么是这个方案

fish-soul 的渠道体系（`lib/channels/*.js`）已经证明可扩展：QQ 走 OneBot，B站/抖音走轮询。微信的难点在于**个人微信没有官方 API**，任何"接微信"的方案本质都是非官方自动化。

评估过的路线：

| 路线 | 可行性 | 结论 |
|---|---|---|
| iLink Bot（腾讯官方机器人通道） | ✅ 合规 | 但那是"微信里多一个机器人"，不是"像真人操作小号"，不满足需求 |
| 内存 Hook / 协议破解（WeChatFerry 等） | ⚠️ | 微信 4.x 已不支持，且封号风险高 |
| **真实客户端 + 无障碍自动化（MimicWX）** | ✅ | **本方案**：跑真实微信 Linux 客户端，零 Hook、零协议破解 |

MimicWX 的原理：AT-SPI2 读控件树 + X11 XTEST 注入输入 + SQLCipher 解密本地库读消息。对微信而言就是一个普通客户端在被人操作。

## 二、整体架构

```
                    ┌─────────────────────────────────────┐
   QQ (NapCat) ────→│                                     │
   ws://127.0.0.1:3001                                   │
                    │    OneBot 聚合适配器                 │──→ fish-soul
                    │    ws://127.0.0.1:3002              │    (单一下游连接)
   WeChat (MimicWX)→│                                     │
   ws://127.0.0.1:8898/ws                                │
                    └─────────────────────────────────────┘
```

**关键设计决策：适配器独立于 fish-soul 存在。**

- 适配器是一个**独立的 OneBot v11 服务**，站在 fish-soul 外面；
- fish-soul 只是它的一个下游客户端，配置 `qq.wsUrl = ws://127.0.0.1:3002` 即可；
- **fish-soul 升级不会影响适配器**，反之亦然。这是相对"直接改 fish-soul 源码"的核心优势。

## 三、两种集成路径（供维护者选择）

### 路径 A：独立适配器（当前实现，零侵入）

**优点**：fish-soul 一行不改，升级安全；适配器可复用于其他 OneBot 框架（Yunzai、AstrBot）。
**缺点**：多一个常驻进程；微信用户被伪装成 QQ 用户（会话标题显示"QQ·xxx"）。

### 路径 B：原生第五渠道（推荐长期方案）

在 fish-soul 内新增 `lib/channels/wechat.js`，参照 `BiliChannel` 的模式：

```js
export class WeChatChannel {
  constructor({ getConfig, log, onMessage, notify }) { ... }
  start()   // 连接 MimicWX WebSocket
  stop()
  async send(channelId, segments)   // 调 MimicWX /send
  async sendVoice(channelId, wavBuffer)  // UI 录音 + 虚拟麦克风
}
```

配套改动：
1. `gateway-util.js` 的 `platformOf()` 加 `wx:` 前缀分支；
2. `gateway-media.js` 加 `onWeChatMessage()` + `sendWeChat()`（照 `onBiliMessage` 的授权模式：主人/白名单）；
3. `index.js` 实例化并挂进 gateway；
4. `routes.js` 加 `/channels/wechat-config`；
5. `client.js` 加设置页分块。

**工作量估计**：5 个文件、200~300 行。

## 四、MimicWX 侧改动（3 处）

### 4.1 密钥偏移量适配（必需）

MimicWX 用 GDB 在 `setCipherKey` 偏移处下断点提取数据库密钥。原版只支持微信 Linux 4.1.0.16（偏移 `0x6586C90`）。

**新版 4.1.13.29 偏移 = `0x87AC790`**（已通过 28 字节函数签名唯一命中验证，前 16 字节与老版 100% 相同，反汇编逐条对齐）。

```python
# docker/extract_key.py
SETCIPHERKEY_OFFSET = 0x87AC790  # 4.1.13.29 (4.1.0.16 was 0x6586C90)
```

**建议**：做成版本表，按微信版本自动选偏移；或改用「内存扫描 + 数据库 HMAC 校验」的方案，彻底摆脱版本依赖。

### 4.2 API 端口可配置（建议）

原版硬编码 `0.0.0.0:8899`，与常见服务冲突。已改为 `0.0.0.0:8898`。

**建议**：改为从 config.toml 或环境变量读取。

### 4.3 fanotify 权限（部署注意）

WAL 实时监听需要 `CAP_SYS_ADMIN`：

```bash
sudo setcap cap_sys_admin+ep /path/to/mimicwx
```

不加的话会降级为轮询，且 `/messages/new` 游标不推进（实测会丢消息）。

## 五、微信消息接口的实际行为（重要）

### 5.1 `/messages/new` 不能外部轮询

MimicWX 内部有个后台任务（`main.rs:423`）持续调 `get_new_messages()`，**它会把游标推走**。外部调 `/messages/new` 永远拿到空数组。

**必须用 WebSocket**：`ws://127.0.0.1:8898/ws?token=xxx`

推送格式：
```json
{
  "type": "db_message",
  "chat": "wxid_xxx 或 xxx@chatroom",
  "chat_display": "群名/好友名",
  "talker": "发言人 wxid",
  "talker_display": "发言人昵称",
  "content": "原始 XML/文本",
  "parsed": { "type": "Text", "text": "..." },
  "msg_type": 1,
  "create_time": 1797222230,
  "local_id": 12345,
  "is_self": false,
  "is_at_me": false,
  "at_user_list": []
}
```

### 5.2 消息类型映射

| `parsed.type` | 建议处理 |
|---|---|
| `Text` | 直接取 `text` |
| `Image` | `【图片】` |
| `Voice` | `【语音 Ns】`（MimicWX 不导出音频文件，只解析时长） |
| `Video` | `【视频】` |
| `Emoji` | `【表情】` |
| `App` | `【链接】标题` |
| `File` | `【文件】文件名` |

### 5.3 群聊识别

`chat` 字段以 `@chatroom` 结尾即为群聊，`talker` 是具体发言人。

## 六、语音发送方案（已打通）

这是本项目最有价值的部分——**绕过了微信语音无法通过 API 发送的限制**。

### 6.1 原理

```
TTS 音频 (wav)
  → paplay --device=virtmic_sink   (播放到 null-sink)
  → virtmic_sink.monitor           (作为默认输入源 = 虚拟麦克风)
  → 微信 UI 点「发语音」按钮开始录音
  → 录到的就是 TTS 声音
  → 点绿色 ↑ 发送
```

对微信来说，就是"有人在对着麦克风说话"。

### 6.2 虚拟麦克风配置

```bash
# 创建 null-sink
pactl load-module module-null-sink sink_name=virtmic_sink
# 把它的 monitor 设为默认输入
pactl set-default-source virtmic_sink.monitor
```

**注意**：`module-pipe-source`（FIFO 写）在 PipeWire 下会阻塞，**不可用**，必须用 null-sink + monitor。

建议做成 systemd 用户服务固化。

### 6.3 UI 交互细节（踩坑记录）

微信「发语音」的实际交互与直觉不同：

1. 「发语音」按钮 = 输入框右下角、发送按钮**左边**的小喇叭图标；
2. **点一下就进入录音态**（不是按住说话）：输入框变成 `✕ | 波形 | 绿色↑`，显示「N"后将停止录音」倒计时；
3. 录音期间**可以松开鼠标**，微信持续录音，最长 60 秒自动截断；
4. 点绿色 **↑** 结束录音并发送；
5. 点 `✕` 取消。

### 6.4 两个致命坑（务必注意）

**坑 1：桌面锁屏**

锁屏时所有 XTEST/xdotool 注入事件都打在锁屏界面上，微信收不到。诊断特征：
```bash
pgrep -x dde-lock   # 有进程 = 锁屏了
```
解锁：`sudo kill -TERM $(pgrep -x dde-lock)`（`loginctl unlock-session` 对 deepin 无效）。

**坑 2：HiDPI 缩放**

AT-SPI2 报的是**逻辑坐标**，实际屏幕物理坐标需要换算。实测 1.25 倍缩放下：

```
phys = int(logical * 1.25 + 14)
```

例：AT-SPI 报「发语音」`1116,674` → 物理 `1426,874`。
**窗口移动后必须重新取 AT-SPI 坐标再换算**，不能缓存。

### 6.5 时序参数（实测有效）

```python
点发语音按钮 → sleep(2.0)     # 微信启动录音需要时间，0.8s 不够
paplay 播放音频               # 阻塞直到播完
sleep(0.8)                   # 让最后一段音频进入录音缓冲
点发送箭头
```

## 七、已知问题与建议

| 问题 | 影响 | 建议 |
|---|---|---|
| 发送文本偶发超时 | MimicWX `/send` 走 UI 操作，实测 16 秒 | 超时设 45 秒；fish-soul 侧 `CALL_TIMEOUT_MS` 需同步放宽 |
| 含全角符号的消息可能发送失败 | 如 `～` | 建议加重试或字符替换 |
| 微信群聊默认只在被 @ 时回 | fish-soul `gate` 里 `全听: false` 硬编码 | 适配器侧可伪造 @ 标记强制回复；或 fish-soul 加 `groupAllListen` 配置 |
| 微信用户显示为「QQ·xxx」 | 适配器伪装成 QQ 用户的副作用 | 走路径 B（原生渠道）可解决 |
| 语音只支持发送，不支持接收转文字 | MimicWX 不导出音频文件 | 可扩展：从 `xwechat_files` 导出 SILK + Whisper 转写 |

## 八、部署清单

```bash
# 1. 微信客户端（Linux 4.1.13.29）
sudo dpkg -i wechat_4.1.13.29_amd64.deb

# 2. MimicWX（改偏移量 + 端口后编译）
cargo build --release
sudo setcap cap_sys_admin+ep ./mimicwx

# 3. 虚拟麦克风
pactl load-module module-null-sink sink_name=virtmic_sink
pactl set-default-source virtmic_sink.monitor

# 4. 启动顺序
微信登录（扫码）→ GDB 提密钥 → mimicwx 启动 → 适配器启动 → fish-soul 连 ws://127.0.0.1:3002
```

## 九、代码位置

| 组件 | 位置 |
|---|---|
| OneBot 适配器 | `wechat/adapter.mjs`（Node.js，依赖仅 `ws`） |
| 语音发送脚本 | `wechat/send_voice.py`（Python 3，依赖 pyatspi + xdotool + pactl） |
| MimicWX 适配补丁 | `wechat/patches/mimicwx-4.1.13.29.patch` |
| MimicWX 上游 | `https://github.com/ccwawamiya/MimicWX-Linux`（需单独 clone） |
| 密钥偏移 | MimicWX `docker/extract_key.py:30` |
| API 端口 | MimicWX `src/main.rs:317` |

## 十、给维护者的建议

如果要把这套东西正式并入 fish-soul，我建议优先做**路径 B（原生第五渠道）**，理由：

1. 微信用户能正确显示为「微信·xxx」，语义清晰；
2. 可以复用 fish-soul 已有的授权/白名单/暂停机制；
3. 语音发送可以作为 fish-soul 语音管线的一个输出后端（类似现在的 QQ 语音）；
4. 不需要额外的适配器进程。

适配器方案（路径 A）适合快速验证，长期维护建议迁移到路径 B。两者可以共存——适配器可以保留作为"微信 → 任意 OneBot 框架"的通用桥。

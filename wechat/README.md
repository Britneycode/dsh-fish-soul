# WeChat 渠道接入方案（MimicWX → fish-soul）

> 本文档说明如何通过独立 OneBot v11 适配器或原生渠道把真实微信小号接入 fish-soul。
>
> 为避免把约 8,800 行上游停更的 Rust/Docker 源码整包带入本 Node.js 仓库，本目录仅保留适配器、语音脚本和 `patches/mimicwx-4.1.13.29.patch` 差异补丁；上游源码从 GitHub 拉取并应用补丁后即可编译。

## 零、目录说明

```
wechat/
├── README.md                        ← 本文档
├── ws-server.mjs                    ← 零依赖 RFC 6455 WebSocket 服务端（鉴权 + Origin 校验）
├── adapter.mjs                      ← OneBot v11 聚合适配器（QQ + 微信合流）
├── send_voice.py                    ← 微信语音发送脚本（pyatspi + xdotool + 虚拟麦克风）
└── patches/
    └── mimicwx-4.1.13.29.patch      ← 与上游 MimicWX 的差异补丁（已修复端口、sha256、127.0.0.1 绑定与密钥权限）
```

**MimicWX 来源与构建**：

- 上游：`https://github.com/ccwawamiya/MimicWX-Linux`（fork 自 `wx-11/MimicWX-Linux`），MIT
- 上游已停止维护（最后提交 2026-03），本目录通过补丁维持对微信 Linux 4.1.13.29 的适配

```bash
git clone https://github.com/ccwawamiya/MimicWX-Linux
cd MimicWX-Linux
git apply /path/to/dsh-fish-soul/wechat/patches/mimicwx-4.1.13.29.patch
cargo build --release
```

> 注意：`debs/wechat-latest.deb`（200MB+）不入库。使用 Docker 构建前需自行下载微信 Linux 4.1.13.29 安装包放到 MimicWX 目录的 `debs/wechat-latest.deb`。

## 一、为什么选择这条路线

fish-soul 的渠道体系（`lib/channels/*.js`）已经支持 QQ（OneBot）、B站与抖音。个人微信没有官方 API，常见方案对比如下：

| 路线 | 可行性 | 结论 |
|---|---|---|
| iLink Bot（腾讯官方机器人通道） | ✅ 合规 | 形态是微信里多一个机器人，不是像真人操作小号 |
| 内存 Hook / 协议破解（WeChatFerry 等） | ⚠️ | 微信 4.x 已不支持，封号风险高 |
| **真实客户端 + 无障碍自动化（MimicWX）** | ✅ | **本方案**：跑真实微信 Linux 客户端，零 Hook、零协议破解 |

MimicWX 通过 AT-SPI2 读控件树、X11 XTEST 注入输入以及 SQLCipher 解密本地消息库来驱动微信官方客户端。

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

**关键特性（零外部 npm 依赖 + 安全默认）**：

- 适配器只使用 Node 22+ 内置模块（无需额外安装 `ws`），站在 fish-soul 外部。
- 必须设置 `ADAPTER_TOKEN` 才会启动；仅监听 `127.0.0.1`，拒绝任何浏览器 `Origin` 握手（防止跨站 WebSocket 劫持）。
- 微信合成 ID 落在 `800000000000..899999999999` 12 位专属号段（带线性探测防碰撞），不会与 5～11 位 QQ 号/群号撞车。
- 微信群聊**默认关闭**（需显式设置 `WX_ENABLE_GROUPS=1` 才转发），且默认只在真实 `@` 命中 `is_at_me` 时构造 `@` 段。
- 所有微信出站文字和语音通过单条串行队列执行，切窗失败会中止发送并将真实结果回传 fish-soul（不再后台并发导致串会话错发或虚报成功）。

## 三、环境变量与运行

```bash
export ADAPTER_TOKEN="replace-with-strong-random-token"
export WX_TOKEN="replace-with-mimicwx-config-token"
export NAPCAT_TOKEN="replace-with-napcat-token-if-any"

# 可选配置
# export ADAPTER_HOST="127.0.0.1"
# export ADAPTER_PORT="3002"
# export WX_API="http://127.0.0.1:8898"
# export WX_WS="ws://127.0.0.1:8898/ws"
# export ADAPTER_STATE="$HOME/.fish-soul/wx-adapter"
# export WX_ENABLE_GROUPS="1"          # 默认关闭微信群消息
# export WX_GROUP_ALWAYS_REPLY="1"     # 默认关闭，仅建议排障时手动开启

node wechat/adapter.mjs
```

fish-soul 侧将 `qq.wsUrl` 配为 `ws://127.0.0.1:3002`，`qq.accessToken` 填入同一份 `ADAPTER_TOKEN`。

## 四、两种集成路径

### 路径 A：独立适配器（当前目录实现，零侵入）

**优点**：不改动 fish-soul 主源码，升级互不影响；可复用于其他 OneBot 客户端。
**缺点**：多一个常驻进程；微信会话在前端暂复用 QQ 渠道展示。

### 路径 B：原生第五渠道（推荐长期演进）

后续若正式并入主渠道，可在 `lib/channels/wechat.js` 新增原生实现（参照 `BiliChannel` 模式）：

```js
class WeChatChannel {
  constructor({ getConfig, log, onMessage, notify }) { /* ... */ }
  start() {}
  stop() {}
  async send(channelId, segments) {}
  async sendVoice(channelId, audioBuffer) {}
}
```

配套修改约 5 个核心文件：`lib/gateway-util.js`（`platformOf()` 增加 `wx:`）、`lib/gateway-media.js`（`onWeChatMessage()` 与 `sendWeChat()`）、`lib/index.js`、`lib/routes.js` 与设置页组件。

## 五、MimicWX 侧补丁说明（`patches/mimicwx-4.1.13.29.patch`）

1. **`docker/extract_key.py`**：
   - 将 `SETCIPHERKEY_OFFSET` 从 `0x6586C90`（4.1.0.16）更新为 `0x87AC790`（微信 Linux 4.1.13.29）。
   - 使用 `O_NOFOLLOW` + `0o600` 权限落盘 `/tmp/wechat_key.txt`，日志只打印密钥前 4/后 4 位。
2. **`src/main.rs`**：
   - 默认监听从 `0.0.0.0:8899` 改为 `127.0.0.1:8898`（支持通过 `MIMICWX_BIND_ADDR` 覆盖，避开主机上 8899 端口冲突且防止局域网暴露）。
3. **`Dockerfile` 与 `docker-compose.yml`**：
   - 将 `sha256sum -c -` 拆为独立 `RUN` 指令，避免 `|| apt-get install -f -y` 因 shell 运算符优先级吞掉校验失败。
   - 统一容器 `EXPOSE`、端口映射与 `healthcheck` 为 `127.0.0.1:8898`。

## 六、微信消息与语音机制

### 6.1 必须订阅 `/ws`，不要轮询 `/messages/new`

MimicWX 后台任务会持续调用 `get_new_messages()` 并推进游标，外部轮询 `/messages/new` 会拿不到消息或互相抢游标。适配器已直接订阅 `/ws`。

### 6.2 语音发送（虚拟麦克风 + 自动转 WAV）

fish-soul 的 `lib/voice.js` 默认合成 MP3 字节流，而 `paplay` 在多数发行版上只原生识别 PCM WAV。

- `wechat/adapter.mjs` 会按文件头写出 `.mp3` / `.wav` / `.ogg` 到 `0o700` 临时目录，执行完成后在 `finally` 中删除。
- `wechat/send_voice.py` 动态查找微信窗口和 AT-SPI 按钮（无硬编码窗口 ID 与 `/tmp/allbtns.py` 依赖），非 WAV 文件会先调用 `ffmpeg` 转为 48kHz 单声道 WAV，再播放进 `virtmic_sink` 并点击发送；播放或查找失败会尝试取消录音并返回非零状态。

虚拟麦克风初始化：

```bash
pactl load-module module-null-sink sink_name=virtmic_sink
pactl set-default-source virtmic_sink.monitor
```

可选环境变量：
- `WX_WIN_ID`：手动指定 X11 窗口 ID（未设时自动通过 `xdotool search` 查找）。
- `WX_VOICE_SCALE` / `WX_VOICE_OFFSET_X` / `WX_VOICE_OFFSET_Y`：HiDPI 缩放换算参数（默认 `1.0` / `0` / `0`）。
- `WX_SEND_BTN_POS`：仅当录音开始后 AT-SPI 无法匹配发送按钮时的 `"x,y"` 兜底坐标。

## 七、部署与排障清单

1. 微信客户端（Linux 4.1.13.29）需在开启 `QT_ACCESSIBILITY=1` 与 `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1` 的会话中启动。
2. `mimicwx` 必须启用 `fanotify` 权限（`sudo setcap cap_sys_admin+ep /path/to/mimicwx`），并在 `config.toml` 中填入强随机 `[api] token`，`[listen] auto` 建议留空。
3. 桌面锁屏（如 `dde-lock`）会拦截 XTEST 鼠标键盘事件，需保持桌面解锁。
4. 建议把 MimicWX API `token` 同步写进 `WX_TOKEN`，切勿留空后把服务暴露在非本机地址上。

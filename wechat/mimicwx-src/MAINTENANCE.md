# 维护说明（ouqq5288-beep fork）

本 fork 由 ccwawamiya/MimicWX-Linux fork 而来，2026-12-14 在 AIQQ-PC（Deepin 25，物理机部署）上完成适配与真机验证。上游项目已停止维护（最后提交 2026-03），本 fork 记录我们验证过的适配方法与改动，供后续微信版本升级时复用。

## 与上游的差异

1. **docker/extract_key.py — setCipherKey 偏移量更新**
   - 上游：`0x6586C90`（对应微信 Linux 4.1.0.16）
   - 本 fork：`0x87AC790`（对应微信 Linux **4.1.13.29**，官方最新）
   - 验证方法见下文「偏移量适配方法」；真机验证：扫码登录后断点命中（`HIT! page_size=4096, cipher_version=4`），32 字节密钥成功落盘并解密消息库。

2. **src/main.rs — API 端口 8899 → 8898**
   - 本宿主机 8899 被 DSH 插件 dsh-console-hm 占用（其默认端口，可配置）；mimicwx 的 API 地址是编译期常量，故改源码换 8898。

3. **Dockerfile — 微信 deb 改为本地 COPY + sha256 校验**
   - 不再构建时 wget 官方「最新版」链接（上游就因这个下载到未适配的新版）；改为 COPY 已核对 sha256 的 4.1.13.29 deb（`d5b21c6e21186a58b2c2fd41712a4ef90f9452735931a6b8500e85c5b0913b0b`），官方换版会被校验卡住，防止构建出偏移量不适配的镜像。debs/ 目录不入库（200M+），构建前自行下载放入。

## 偏移量适配方法（微信升级时照做）

微信每次更新，`setCipherKey` 偏移都会变。适配步骤（约 30-60 分钟）：

1. 下载新旧两个版本的官方 deb，`dpkg-deb -x` 解包，取主二进制（deb 内路径 `opt/wechat/wechat`）。
2. 用旧版本偏移 + readelf -lW 换算 vaddr→文件偏移（PIE：`file_off = vaddr - seg_vaddr + seg_off`），取函数开头 24~28 字节做签名。
3. 在新二进制里搜签名：28 字节唯一命中即可信；16 字节常有几十个命中，按命中点前后 256 字节相似度排序，断层第一的那个就是。
4. 交叉验证：反汇编新旧两处逐条对齐（push 序列/栈帧/寄存器应一致，imm32 尺寸常量允许变化）；函数边界（上一函数尾跳 + int3 padding）应对齐。
5. 改 `docker/extract_key.py` 的 `SETCIPHERKEY_OFFSET`，真机扫码验证断点命中。

## 物理机部署（本机现状，非容器）

上游只提供 Docker 方案；本机改为直接跑在宿主机（Deepin 25），微信为宿主机官方 deb：

- 依赖：`at-spi2-core`（Deepin 默认没有，需 apt 安装）、rust 工具链、gdb、libxcb*-dev/libdbus-1-dev/libatspi2.0-dev/libglib2.0-dev（编译）、yama ptrace_scope=0（GDB attach 需要）。
- 启动流程：带 `QT_ACCESSIBILITY=1` / `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1` / 正确 `DBUS_SESSION_BUS_ADDRESS` 启动微信 → GDB 断点挂 `setCipherKey` → 用户扫码登录 → 密钥落盘 `/tmp/wechat_key.txt` → 启动 mimicwx（自动发现 AT-SPI2 bus）。
- 桌面快捷方式 `mimicwx-start.desktop` 一键拉起全流程（幂等）。
- 关键坑：微信必须在带无障碍环境变量的会话里启动，否则 AT-SPI2 树里看不到它；微信每次重启 pid 变化，GDB 要重新挂。

## 已知问题（2026-12-14）

- **fanotify WAL 监听初始化失败**：宿主机非 root 无法用 fanotify，mimicwx 退化为轮询收新消息（可用，延迟稍大）。解决：`sudo setcap cap_sys_admin+ep mimicwx`（未做，待验证）。
- **自动监听弹独立窗口失败**：登录后立即弹独立窗口会超时（微信窗口未就绪）；手动 `/listen` 可用。config.toml 的 `auto` 列表建议先留空。
- 上游其它已知限制（出站语音、原生表情包等）沿用上游文档。

## 验证记录

- 2026-12-14：4.1.13.29 偏移量经双版本签名比对定位并真机验证；物理机部署完成；API 8898 /status 返回 `{"status":"已登录","db_available":true,"contacts":10}`。

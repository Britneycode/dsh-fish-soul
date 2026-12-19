# 贴吧私信离线验证样例

**仅用于本地模拟，不是可用的贴吧插件。** 不连接贴吧、不读取或接收账号凭据、不使用 aiotieba、不进入鱼的网关，也不会调用模型、读写记忆或发送真实消息。不会自动启用。

## 测试

需要 Node.js 22+ 和 Python 3。无需额外安装依赖：

```sh
node prototypes/tieba/test.mjs
```

Node 样例启动一个仅支持虚构操作的 Python 假进程，以标准输入输出交换 JSON 行。测试覆盖空白名单、私聊/账号/用户/会话校验、历史消息拒绝、同会话重复消息、不同会话的同 ID、消费者失败后重新投递、目标授权、模拟发送失败与不确定结果，以及进程重启后的状态重置。

## 限制和接入前条件

- 所有数据都是构造的假数据；`live` 只是样例输入字段，**不能证明真实消息是新消息**。需要验证真实平台的消息类型、自身账号、会话、时间和重连游标来源；不允许用猜测的字段决定回复目标。
- 去重与已观察目标只在内存中保存，重启后丢失且有数量上限；断线补偿、持久化去重、启动基线和跨重启防历史重放尚未实现。样例不承诺消息恰好一次送达。
- 假发送成功只代表假进程收到请求；子进程发送后退出时返回“结果未知”，不自动重发。真实平台的交付状态和幂等能力尚未验证。
- 回调失败当前仅允许下次重新投递，尚无可观察错误或排队机制。进程通信的队列上限、关闭时阻塞、异常隔离、凭据传递及安全配置未完成。
- 还没有真实贴吧适配器、插件加载清单、网关身份隔离、市场或设置界面。不能把本样例作为生产功能合并启用。

## 后续验证与参考

1. 按独立进程接口验证 aiotieba 当前版本的私信通知、消息组读取、发送结果及其公开 API 边界；2023 年示例使用内部接口，不能直接假定当前版本兼容。
2. 获得授权后，用测试账号验证实时收发、离线重连、重复通知、失败与限流。不要把账号凭据提交或放进日志。
3. 确认可行后，再单独设计鱼的网关授权、身份与记忆隔离及重启恢复，补充真实接线测试。

参考资料：
- aiotieba 客户端文档：<https://aiotieba.cc/ref/client/>
- aiotieba 历史私信示例：<https://github.com/lumina37/aiotieba/issues/97>
- FluxTie v1.4.0 私信与离线同步说明：<https://github.com/makise2060/FluxTie/releases/tag/v1.4.0>
- BungleCat 的跨语言接口设计思路；不复制其代码：<https://github.com/adk23333/BungleCat>、<https://github.com/adk23333/BungleCat/blob/main/LICENSE>

## aiotieba 4.9.0 离线接口检查

在隔离的 Python 3.13 环境安装 `aiotieba==4.9.0` 后，可运行：

```sh
python prototypes/tieba/check-aiotieba.py
```

该检查禁止 socket 连接，不提供凭据，只检查导入、无账号的初始化与关闭、公开方法是否存在，以及旧示例使用的内部字段是否变化。`send_msg` 和 `get_group_msg` 存在；旧示例使用的 `_ws_core` 已不存在，当前客户端使用 `_ws_cores`。这不等于已找到稳定的公开私信接收接口，也不证明真实收发或断线恢复可用。

安全注意：4.9.0 的私信 WebSocket 源码使用 `ws://`，并非 TLS 传输；不能仅凭这一点断言消息内容明文，但使用真实账号前必须评估传输与凭据风险。不要将测试凭据提供给聊天记录。

版本固定参考：<https://github.com/lumina37/aiotieba/blob/v4.9.0/src/aiotieba/client.py>、<https://github.com/lumina37/aiotieba/blob/v4.9.0/src/aiotieba/core/websocket/core.py>。

## 私信接收与传输调研

- aiotieba 4.9.0 对外提供发送和消息组读取方法；旧版示例依赖内部 `_ws_core.callbacks`，该字段在本版已变化。当前文档未找到稳定的公开私信推送订阅接口，不能据此判定私信接收不可实现。参考：<https://github.com/lumina37/aiotieba/issues/97>、<https://aiotieba.cc/ref/client/>。
- AioTieba4DotNet 提供消息组读取和推送解析接口，但其文档明确说明调用方自行提供推送负载；解析函数不是后台订阅。读取是否覆盖全部离线消息、游标行为和漏消息边界仍需真实测试。参考：<https://docs.tieba.bakasnow.com/how-to/messages.html>。
- 已查看的 BungleCat 推送代码列出 thread、post、comment；这不足以证明它支持私信推送，且其许可证有使用和分发限制。参考：<https://github.com/adk23333/BungleCat/blob/main/reviewer.py>、<https://github.com/adk23333/BungleCat/blob/main/LICENSE>。
- aiotieba 4.9.0 和查看到的 AioTieba4DotNet 源码均使用非 TLS 的 `ws://` 私信连接；未验证服务端是否提供受支持的 TLS 私信接口，不能将它们描述为已验证安全的替代方案。参考：<https://github.com/lumina37/aiotieba/blob/v4.9.0/src/aiotieba/core/websocket/core.py>、<https://github.com/BaWuZhuShou/AioTieba4DotNet/blob/main/AioTieba4DotNet/Transport/WebSockets/TiebaWebSocketOptions.cs>。
- 本次检索未找到百度官方公开的贴吧私信开发文档；不代表该文档不存在。真实账户测试前应确认平台授权、可接受的传输风险、来源稳定性和测试账号范围。

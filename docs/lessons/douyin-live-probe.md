# 抖音真机验证与本地探针坑

## 本地探针脚本与 `.gitignore`

- 新建 `scripts/probe-*.mjs` 等含真实会话 ID / uid 的本地探针时，若未跟踪且未忽略，会被 `test/check-secrets.mjs` 拦截（该检查扫描「即将提交的文件」）。
- 要么将真实 uid 替换为明显假值，要么确认命中 `.gitignore` 通配规则（先例：`probe-*/`、`scripts/probe-*.mjs`）。

## 抖音真机验证三坑（2026-11-18 PR4 验收）

- **验「无会话 ID 不发」必须走 `DouyinChannel.send`，不能直调 driver**：driver 层（`sendDM` / `sendEmoji` / `sendImage`）在 `expectConvId` 为空时只比对昵称，会真发出去；安全闸在通道层（曾误发两条验证消息）。
- **通道层闸门是抛错，不是返回 `ok: false`**：报错文案含「缺少会话 ID，不发，以免发错人」，探针须 `try/catch`，直接 `await` 会触发未处理拒绝退出进程。
- **独立进程探针会因拿不到 convId 被安全闸误伤**：抖音私信列表不按最近排序且选中项无 active class，`currentPeer` 的 `first-item` 兜底可能抓错会话导致拿不到 convId 而拒发。
  - 生产路径能发是隐含依赖「发送前刚轮询过」（CDP 缓冲中有会话响应，`latestConvIdFromCdp` 拿到 convId）。
  - 探针跑不通不一定是生产 bug，但这是个脆弱点：列表顺序或 active 标记变化会让发送静默失效。

# 接线测试：`test/_wire.mjs`

「接线零覆盖」在仓库至少出现过 6 次（PR3 `routeOf` / PR4 `blocker+deliverShare` / #160 语音转发 / #170 `[表情:]` 兜底 / #171 同源等）：被测函数参数是对的，但上游根本没传/没调，单测全绿测的是死代码。

## 用法

```js
import { assertWire, spyOn } from './_wire.mjs';

const { wired, cut } = await assertWire({
  run: () => gateway.sendReply(sessionId, turnState), // 必须从入口进
  target: () => gateway,                               // 必须被经过的依赖
  method: 'listStickers',                              // 目标上的方法名
  pick: (sent) => sent.map((x) => x.segs[0]?.type),    // 从副作用取比较值
  why: '#170 的 [表情:] 兜底必须经过 listStickers'
});
```

- 跑两次：正常一次、把 `method` 剪成返回 `undefined` 一次，断言 `pick()` 结果确实不同；相同则报错。
- 剪断后下游直接抛错也算有差异（返回 Error 且 `crashed: true`）。
- 只需观察调用次数/参数而不用剪断时，用 `spyOn(obj, ['a', 'b'])`，返回 `{ calls, restore() }`。

## 边界

- 只能剪断运行时可替换的依赖（`obj.foo` / 注入 props / 参数）。直接 `import { foo }` 剪不断，须靠源码级变异（改源码 → 跑 → 应红 → 还原）。
- 纵深防御（两层各自拦截，如 #166 群排除）时单剪一层行为不变是正常的，用 `expect` 传自定义判据写明原因。
- `run` 必须从入口进入；直接调内部函数仍测不到接线。

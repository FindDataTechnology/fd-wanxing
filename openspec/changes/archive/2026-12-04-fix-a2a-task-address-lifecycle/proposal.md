# Proposal

## Why

`message/send` 类回包会带一个 `task_id`，代码也自称「ledger 行即地址，调用者不必猜」。但三条常见路径返回的 task 地址是死的（`tasks/get`/`tasks/cancel` 全 `unknown`）：

1. **无 Idempotency-Key 的 send**：`core.js:212` `if (!idemKey) return {...(await exec())}` —— 不建 `wanxing_requests` 行；路由仍用 `withTaskId` 把随机 `t-…` 塞进响应（`a2a.js:26-38,1537`）。`tasks/get` 靠 `requestByTask`（`core.js:642-648`）→ 永远 `state:"unknown"`；长回合无法取消。
2. **`message/stream`（含带 Key）**：流分支不走 `idempotentSend`（`a2a.js:1600-1643`），不转发 `x-task-id`、不建行；runner 自铸 id 放进 `done` 帧，门面查不到 → unknown、不可 cancel。
3. **desktop_seat**：响应 `task_id` 是 mailbox 的 ULID（`mailbox.js:newTaskId`），ledger 存的是门面自铸 `t-…`；`tasks/get` 查 `wanxing_requests` 永远 unknown，而 mailbox 结果只有 console 身份可读——外部 `sk-` 调用者**发出去收不回、也停不了**。

另：**`tasks/cancel` 会把已完成的回合改写成 cancelled。** 门面把 runner 的 `done/error` 映射成 `"not-running"`（`a2a.js:167`），`core.taskCancel` 把 `not-running` 当取消成功（`core.js:665-670`），`store.taskCancel` 改 `state='running'` 行为 `cancelled`（`store.js:561-563`），随后 `requestFinish` 因 `state != 'cancelled'` 守卫不再写回真实结果（`store.js:528-538`）→ `tasks/get` 说 cancelled、原 send 却返回成功并计费，两侧终态不一致。

## What Changes

- **task 行与幂等账本解耦**：按 taskId 建/登记行，Idempotency-Key 只做幂等；无 Key 的 send、stream 也登记 running 并在终态写回。
- **stream 转发 `x-task-id`** 并登记；门面按该 id 可查/可取消。
- **seat 绑定**：把 mailbox ULID 绑进 ledger（`taskBind`），并给 A2A 调用者一个按 caller 作用域的 mailbox 结果读面。
- **cancel 诚实**：`core.taskCancel` 只在 `stopped==="cancelled"` 时落 cancelled；`not-running` 回读 runner 终态并让 flight 自己收尾，不覆盖。
- 最低限度：**不返回自己解析不了的 task_id**。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复 `wanxing-facade` task 生命周期与取消语义，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `fd-wanxing/services/wanxing-facade/a2a.js`、`core.js`、`store.js`、`mailbox.js`。
- 影响人群：API-lane 调用者（拿 task 地址查/停）、座位异步回合。

**Non-goals**：不改幂等指纹绑定；不改 per-agent 准入。

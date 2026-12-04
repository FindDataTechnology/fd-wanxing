# Tasks

## 1. task 行与幂等解耦

- [x] 1.1 `core.js` 的 `idempotentSend`/`exec`：无 `idemKey` 的 send 用 per-call 合成 ledger key（`#task:<taskId>`）也建/登记 `wanxing_requests` 行（taskId 落行），终态写回。验证：无 Key 的 send 返回的 task_id 可被 `tasks/get` 查到（"FIX #2 a no-Key send…"）。
- [x] 1.2 `a2a.js` stream 分支：转发 `x-task-id` 并登记 running 行（`core.taskStart`），stream 结束按真实 outcome 关闭（`core.taskFinish`）。**上游传输异常**（拒连/超时未拿到响应头）也必须在分支内 `settleStream("error")+finish("error")` 再回 502——否则行永远 running、`tasks/get` 永远 working。验证："FIX #2 message/stream forwards x-task-id…" 与 "FIX #2 stream transport failure…"（后者 pre-fix 红：卡 working）。

## 2. seat 绑定

- [x] 2.1 seat 回合：门面先不绑 `t-…`（`taskId: null`），入队拿到 mailbox ULID 后 `core.taskBind` 绑进 ledger，`tasks/get` 以 ULID 命中。验证：seat 返回的 task_id 可查（"FIX #2 a desktop seat's mailbox ULID…"）。
- [x] 2.2 按 caller 作用域的 mailbox 结果读面：`tasks/get` 在 ledger 归属校验通过后 join mailbox 行（`core.taskSeat`），把 `seat.status/result/error` 与标准 `status.state` 回给调用者。验证：外部 sk- 调用者可取回座位结果（同上用例，`seat.result === "巡检完成"`）。

## 3. cancel 诚实

- [x] 3.1 `core.taskCancel`：仅 `stopped === "cancelled"` 落 cancelled；`not-running` 不改写，交由 flight 写真实终态。验证："FIX #2 cancel honesty…"（not-running 后行仍 running，flight 收尾为 done）。runner 侧自身把 `running` 读回映射为 cancelled 的行为在 `paas`（跨仓），未改，仅门面侧诚实化。
- [x] 3.2 最低底线：三种路径返回的 task_id 全部可被 `tasks/get` 解析（1.1/1.2/2.1 用例共同证明）。

## 4. 验收

- [x] 4.1 单测红绿对照：pre-fix 下 "FIX #2" 5 条全红（unknown / 未转发 / ULID 孤儿 / not-running 覆盖 / stream 传输异常卡 working），修后全绿。
- [x] 4.2 沙箱：三种路径（无 Key send / stream / seat）各发一次，`tasks/get` 命中终态；cancel 赛跑（not-running）不产生「已完成却 cancelled」。均由本地 serve 真端点的沙箱用例证明；未上生产真机。

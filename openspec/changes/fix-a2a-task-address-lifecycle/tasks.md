# Tasks

## 1. task 行与幂等解耦

- [ ] 1.1 `core.js` 的 `idempotentSend`/`exec`：无 `idemKey` 的 send 也建/登记 `wanxing_requests` 行（taskId 主键），终态写回。验证：无 Key 的 send 返回的 task_id 可被 `tasks/get` 查到、可 `tasks/cancel`。
- [ ] 1.2 `a2a.js` stream 分支：转发并登记 `x-task-id`；`done` 帧的 id 与 ledger 一致。验证：stream 后 `tasks/get` 命中、可取消。

## 2. seat 绑定

- [ ] 2.1 `mailbox.js`/ledger：座位 mailbox ULID 绑进 `wanxing_requests`（`taskBind`），`tasks/get` 能命中。验证：seat 回合返回的 task_id 可查。
- [ ] 2.2 给 A2A 调用者一个按 caller 作用域的 mailbox 结果读面（非 console 身份也可取回）。验证：外部 sk- 调用者可取回座位结果。

## 3. cancel 诚实

- [ ] 3.1 `core.taskCancel`：仅 `stopped==="cancelled"` 落 cancelled；`not-running` 回读 runner 终态、让 flight 收尾，不覆盖。验证：cancel 与完成赛跑，两侧终态一致、原 send 结果不被吞。
- [ ] 3.2 最低底线：任何返回给客户端的 task_id 都必须能被 `tasks/get` 解析（否则不返回）。验证：三种路径返回的 task_id 全部可查。

## 4. 验收

- [ ] 4.1 单测红绿对照：无 Key send / stream / seat 的 task_id 查不到、cancel 覆盖完成——先红后绿。
- [ ] 4.2 真机/沙箱：三种路径各发一次，`tasks/get` 命中终态；cancel 赛跑不产生「已完成却 cancelled」。

# Tasks

## 1. 匿名配额绑定到不可重置的锚

- [x] 1.1 锚已落在 `vid` 的生成，而非桶键字面：`anonVisitorId` = HMAC(origin|ip|userAgent|上海日)，桶键仍为 `anon:${vid}`，因此 re-mint 复用同一 vid/桶、跨日重置、跨 origin/UA 分离（`services/wanxing-facade/chat.js:86-100`；主体由既有提交 `21f4066` 落地，本 change 的验收把它纳入）。验证：`2.2b anon id` 断言同日相同、次日/异 origin/异 UA 不同。
- [~] 1.2 方案 B 未采用（A 已满足；1.1 + 单测覆盖）。

## 2. 诚实呈现

- [x] 2.1 耗尽消息改为 "the anonymous daily allowance from this network is used up for today"（同源同 IP 共享当日桶，不能再暗示按 agent 重置）；`hint` 保留登录升级。

## 3. 验收

- [x] 3.1 红绿对照：`scripts/test-wanxing-embed.mjs` 的 `2.2b anon`。修前把 `anonVisitorId` 临时改回 `randomBytes` → 两条用例 ✖（pass 0 / fail 2，re-mint 得到新桶、vid 不稳定）；恢复后 ✔（pass 2 / fail 0）。本 change 代码 sha `6847a76`（主体 `21f4066`）。
- [~] 3.2 真机连续 mint + 补贴账本证据未做：本机无生产集群访问且 8GB 禁 build，未跑线上部署。

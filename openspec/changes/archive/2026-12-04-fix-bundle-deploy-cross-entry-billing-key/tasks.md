# Tasks

## 1. 跨条目计费键守卫

- [x] 1.1 `services/wanxing-facade/selfservice.js` 套装部署入口：`billingKey` 显式提供且（条目数 >1 或会部署 agent 总数 >1）时返回 400，提示「留空走自动配置（每 agent 自动一把键），或按 agent 拆条目」；与单 pack 的 `:254` 守卫同口径。验证：套装 2 条目 + 填单键 → 400；留空 → 各 agent 自动铸键成功。
  - 实现在套装入口（`collections/:id/deploy`）`billingKey` 形状校验之后：`billingKey && c.entries.length > 1` → 400 `{ code: "BILLING_KEY_CROSS_ENTRY" }`。条目数 >1 蕴含会部署 agent >1（每条目至少一个 agent），单条目多 agent 仍由原 `:254` 守卫拒绝——两臂合起来即「agent 总数 >1」。
  - 证据：`node --test scripts/test-wanxing-collections.mjs`，新增「one pasted key across entries is refused」与「single-entry bundle still accepts one key」两例，14/14 通过。
- [x] 1.2 `BundleDeployDialog.jsx` 文案与后端一致：manual 单键只允许单 agent 条目。
  - 条目数 >1 时「使用自有键」按钮 `disabled`，文案改为引导自动配置/按 agent 拆分；单条目保持原手动路径。
  - 证据：`wanxing-web/test/views.test.jsx` 加「multi-entry manual disabled / single-entry manual enabled」断言，69/69 通过。

## 2. 验收

- [x] 2.1 红绿对照：套装多 agent + 单键静默绑定 → 修后 400 引导。
  - 红：新测试先于修复运行，旧代码返回 `200`（`Expected 200 !== 400`），facet 收到同一键的两次转发。
  - 绿：修复后 400 + `BILLING_KEY_CROSS_ENTRY`，`facet.seen.length === 0`（无共享键转发）；空键 auto 两 agent 各自上线且 `billingKeys === undefined`。
- [~] 2.2 真机：套装部署留空键走 auto，每 agent 一把键，归因正确。附证据。
  - 未跑真部署（无允许名单部署凭据可用）；stub facet 按真实契约校验（`gateway/packs.js` 一 key 两 agent 即拒），且原「per-entry verdicts」用例改为 auto 路径后仍逐条目验证，auto-mint 由 facet 端保证一 agent 一键。

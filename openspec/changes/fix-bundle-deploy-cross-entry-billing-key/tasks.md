# Tasks

## 1. 跨条目计费键守卫

- [ ] 1.1 `services/wanxing-facade/selfservice.js` 套装部署入口：`billingKey` 显式提供且（条目数 >1 或会部署 agent 总数 >1）时返回 400，提示「留空走自动配置（每 agent 自动一把键），或按 agent 拆条目」；与单 pack 的 `:254` 守卫同口径。验证：套装 2 条目 + 填单键 → 400；留空 → 各 agent 自动铸键成功。
- [ ] 1.2 `BundleDeployDialog.jsx` 文案与后端一致：manual 单键只允许单 agent 条目。

## 2. 验收

- [ ] 2.1 红绿对照：套装多 agent + 单键静默绑定 → 修后 400 引导。
- [ ] 2.2 真机：套装部署留空键走 auto，每 agent 一把键，归因正确。附证据。

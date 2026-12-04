# Tasks

## 1. 允许 auto-mint 路径

- [x] 1.1 `BundleDeployDialog.jsx:62`：提交不再因空 key 禁用；空 key 走 auto/manual 二态（对齐 `DeployWizard.jsx` `billingMode`）。验证：空 key 一键部署多 agent 包成功（后端 auto-mint）。
- [x] 1.2 `selfservice.js`：整包多 agent entry 且用户填了单 key 时，提前判 `serving.length>1` 返回可执行提示（改用 auto / 按 agent 拆条目），不让 facet 400。验证：多 agent + 填 key → 明确提示，非 400。

## 2. 修复固化测试

- [x] 2.1 `scripts/test-wanxing-collections.mjs:219-220`：stub facet 按真实契约校验 duplicate key；断言改为合法的 auto/拆分形状。验证：旧错误形状在测试里判红。

## 3. 验收

- [x] 3.1 红绿对照：多 agent 套装一键部署（空 key）修前失败、修后成功。
- [~] 3.2 真机/沙箱：对 `柏讯·投研三镜头`(3)/`研发评审小队`(8) 走套装部署，auto 路径成功；附证据。
  - 未跑真部署（无允许名单部署凭据可用）；已核实线上两包分别 3/8 个 serving agent，facet `gateway/packs.js:2624` 确拒绝一 key 两 agent，stub facet 按同契约校验，auto 路径以单测覆盖。

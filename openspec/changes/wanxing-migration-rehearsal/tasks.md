# Tasks — wanxing-migration-rehearsal

- [x] 1.1 探针四场景骨架（A1 同源 / A2 云侧在役 / A3 本地真回合 / A4 云侧真回合），无兜底：不可用即红、缺输入即 skip
  - 实测：`node --check scripts/probe-wanxing-migration-rehearsal.mjs` 通过；A1/A2 已对真端点跑过一次，A1 红（两端无同源 pack），A2 当时红（公开面 502）
- [x] 2.1 本地装同源 pack：ERP 账本内核能力包 v10（`0tTprnlfj0d13u9QNgnKOA`）已装到 `~/rehearsal/erp-ledger`，收据入库；A1 本地侧已真（云端侧仍缺部署）
- [ ] 3.1 A2 转绿（前置：万星部署该 pack；当前 `cloud_agents_matched=0`，公开面偶发 502）：云端公开目录能读到目标 pack 实例且状态可读（公开面 502 时不冒充）
- [ ] 4.1 A3/A4 转绿：本地与云端各跑一次真回合，并出证据包 `docs/audit/migration-rehearsal-<date>.md`（产物 hash、差异归因、账 ±10%）

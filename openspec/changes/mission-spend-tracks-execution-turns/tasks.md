# Tasks

> fd-wanxing 仓 + paas 仓（runner 侧）。

## 0. 现状核对

- [ ] 0.1 复核闸读 wanxing_usage：`sed -n '1074,1083p' services/wanxing-facade/store.js`（`SUM(minutes_billed) ... WHERE mission_id = ?`）。
- [ ] 0.2 复核闸拒绝点：`sed -n '168,174p' services/wanxing-facade/missions.js`（`missionSpent >= costCapMinutes`）。
- [ ] 0.3 复核执行回合落 usage_rows：`sed -n '340,365p' services/fleet-observer/observer.js`（`recordUsage`）。
- [ ] 0.4 复核 observer 读 mission_id：`sed -n '676,690p' services/fleet-observer/observer.js`（`e.payload?.mission_id`，缺则 continue）。
- [ ] 0.5 复核 runner turn_ended 不带 mission_id：`cd ../paas; sed -n '1081,1092p;1140,1148p' agent-runner/manager.js`。
- [ ] 0.6 复核 session 名契约：`grep -n "srv-mission" ../paas/agent-runner/manager.js services/wanxing-facade/a2a.js`（`srv-mission-<msn_…>` 是既有编码）。
- [ ] 0.7 **确认 mission_spend 事件路径能否承载执行回合聚合**：`sed -n '685,700p' services/fleet-observer/observer.js`（`kindSince(["mission_spend"])`）。

## 1. runner 传播 mission_id

- [ ] 1.1 `paas/agent-runner/manager.js` 两处 `turn_ended`（成功支 ~1081、失败支 ~1140）加 `mission_id`——从 `session`（`srv-mission-<id>`）派生，或由 dispatcher 注入。
      验证：单测——`srv-mission-msn_x` 回合的 turn_ended 带 `mission_id: "msn_x"`；普通 session 不带。

## 2. observer 归账执行回合

- [ ] 2.1 `observer.js:680` 归账时：`mid = payload.mission_id ?? missionIdFromSession(payload.session)`。
- [ ] 2.2 `missionIdFromSession` 复用 `a2a.js:215` 的同一正则（`/^(?:mission:|srv-mission-)(msn_[A-Za-z0-9]+)$/`），MUST NOT 另写。
      验证：3.1/3.2。

## 3. 闸改读真实花费

- [ ] 3.1 确认 façade 能拿到含执行回合的 mission 花费聚合（`mission_spend` 事件，`observer.js:687`）。
- [ ] 3.2 `missions.js:170` 的闸改用「派发 + 执行回合」合计（或直接用 façade 缓存的 `mission_spend` 聚合）。
- [ ] 3.3 超支读面：若 spend > cap，如实呈现（不夹成 cap）。

## 4. 测试（红绿对照）

- [ ] 4.1 执行回合计入：跑一个 `srv-mission-<id>` 回合 → missionSpent 增。
- [ ] 4.2 session 派生：usage_rows 行带 mission_id。
- [ ] 4.3 闸顶 cap 即拒：执行回合把 spend 顶到 cap → 下次派发 409/refused。
- [ ] 4.4 不误归属：非 mission session 回合不产生 mission_id。
- [ ] 4.5 改前确认 4.1/4.3 红（当前执行回合不入账、闸不触发）。

## 5. 跨仓 delta + 验收

- [ ] 5.1 在 `fd-wanxing/openspec` 为 `mission-definitions` 提 delta（花费含执行回合 + 闸基于真实花费 + 超支可见）；`paas/openspec` 为 runner 侧提 delta（turn_ended 带 mission_id）。
- [ ] 5.2 单测红绿。
- [ ] 5.3 上线验证：造一个低 cap 的 mission（如 cap=2 分钟）→ 派发 → 执行回合跑掉 >2 分钟 → 下一次派发被拒；驾驶舱 spent 显示真实值。
- [ ] 5.4 对照：正常 mission（cap 充裕）派发/执行不受影响。
- [ ] 5.5 时效边界记录：observer 聚合滞后窗口（~10min）内可能短暂超支，记为已知边界。
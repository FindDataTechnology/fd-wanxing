# Tasks

> fd-wanxing 仓（gitee/main 为准）。

## 0. 现状核对

- [ ] 0.1 复核 `--once` 投递失败仍退出 0：`sed -n '84,90p' services/stats-collector/collector.mjs`（`return` 无 exit code）。
- [ ] 0.2 复核零数据不发请求：`sed -n '52,54p' services/stats-collector/collector.mjs`（`if (events.length)`）。
- [ ] 0.3 复核 `/ingest/local` 空批 400 且不记 last_seen：`sed -n '371,412p' services/fleet-observer/observer.js`。
- [ ] 0.4 复核 observer 存活读面只覆盖 runner：`sed -n '250,273p' services/fleet-observer/observer.js`（`runnerLastSeen`）。
- [ ] 0.5 复核 launchd 判据看退出码：`grep -n "exit_code_verdict\|last exit code" fd-infra-deploy/tools/check_launchd_agents.py`。
- [ ] 0.6 **核实采集器默认 interval**：plist 实际用 `--once`（定时）还是 `--interval N`（常驻）——决定阈值与「退出码 vs 心跳」哪条是主判据。plist 含凭据不在仓，找部署记录或问运行态（`launchctl print com.finddata.stats-collector`）。

## 1. 退出码

- [ ] 1.1 `--once` 分支：`if (!out.delivered) process.exit(1)`。
      验证：3.1。

## 2. 心跳

- [ ] 2.1 采集器每轮无条件上报（空 events 也 POST），或打轻量 beat。
- [ ] 2.2 `observer.js` `/ingest/local`：放宽空批（不再 400 空数组），每次记 `recordCollectorSeen(tokenFingerprint, at)`。
- [ ] 2.3 `store.js`：`recordCollectorSeen` + `collectorLastSeen()`（按 token 指纹维度，存哈希前缀不存明文）。
      验证：3.2/3.3。

## 3. 存活读面

- [ ] 3.1 阈值按采集器 interval 注入（不套 runner 的分钟级）。
- [ ] 3.2 三态 ok/stale/lost；stats API 暴露；控制台呈现。
      验证：3.4。

## 4. 测试（红绿对照）

- [ ] 4.1 `--once` 投递失败 → 退出码非 0（fake observer 返 500）。
- [ ] 4.2 无 events → 仍发请求、服务端记 last_seen。
- [ ] 4.3 多采集器各自 last_seen 独立。
- [ ] 4.4 超阈值未上报 → presence=lost；新鲜 → ok。
- [ ] 4.5 改前确认 4.1/4.2 红。

## 5. 跨仓 delta + 验收

- [ ] 5.1 在 `fd-wanxing/openspec` 为 `fleet-observability` 提 delta（采集器投递可判 + 存活三态）。
- [ ] 5.2 单测红绿。
- [ ] 5.3 上线验证：本机让采集器指向一个拒绝的 token → `check_launchd_agents.py` 报 `com.finddata.stats-collector` 红（`--once` 形态）；控制台该采集器显示 lost。
- [ ] 5.4 对照：正常采集器显示 ok；安静机器（无新数据）显示 ok 而用量如实为零。
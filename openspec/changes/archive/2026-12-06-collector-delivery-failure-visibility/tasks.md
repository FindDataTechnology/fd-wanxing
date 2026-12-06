# Tasks

> fd-wanxing 仓。阈值按 launchd 实测 `--once` + `StartInterval=3600`（每小时一拍），非分钟级。

## 0. 现状核对

- [x] 0.1 复核 `--once` 投递失败仍退出 0：`collector.mjs` 原 `return` 无 exit code（R19 复核 collector.mjs:87-89）。
- [x] 0.2 复核零数据不发请求：原 `if (events.length)`（collector.mjs:54）。
- [x] 0.3 复核 `/ingest/local` 空批 400 且不记 last_seen：observer.js:377-378 原 400。
- [x] 0.4 复核 observer 存活读面只覆盖 runner：`runnerLiveness`（observer.js:256）。
- [x] 0.5 复核 launchd 判据看退出码：`fd-infra-deploy/tools/check_launchd_agents.py:221 exit_code_verdict` 读 `last exit code`。
- [x] 0.6 **核实采集器节奏**：`~/Library/LaunchAgents/com.finddata.stats-collector.plist` 实测 `--once` + `StartInterval=3600` → 每小时定时一拍。主判据 = `--once` 非零退出（launchd exit_code），心跳三态作交叉验证；阈值按小时级（stale 1.5h / lost 3h，observer.js:80-81），不是 runner 的分钟级。

## 1. 退出码

- [x] 1.1 `--once` 分支：`if (!out.delivered) process.exit(1)`（collector.mjs:106）。验证：3.1/4.1。

## 2. 心跳

- [x] 2.1 采集器每轮无条件上报（空 events 也 POST 一次空批）（collector.mjs:70 `batches = … : [[]]`）。
- [x] 2.2 `observer.js` `/ingest/local`：放宽空批（不再 400 空数组），每次记 `recordCollectorSeen(collectorFingerprint, at)`（observer.js:448-451），空批回 `{stored:0, beat:true}`。
- [x] 2.3 `stats-store.js`：`recordCollectorSeen` + `collectorLastSeen()`（stats-store.js:95,358-365），按 token 指纹维度，存 SHA-256 前缀（observer.js:33），不存明文。验证：3.2/3.3。

## 3. 存活读面

- [x] 3.1 阈值按采集器真实节奏注入：默认 `collectorStaleMs=1.5h`/`collectorLostMs=3h`（observer.js:80-81,326-327），按每小时 `--once` 节奏定，非分钟级。
- [x] 3.2 三态 ok/stale/lost：`collectorLiveness()`（observer.js:329-334）挂到 stats/board `collector_liveness`（observer.js:928）。验证：`test-stats-plane.mjs` "observer /ingest/local: empty batch is a heartbeat…"；N9 实机 `GET /api/fleet/v1/board` 返回 `collector_liveness: {presence:"ok", ageMin:11.9}`（镜像 `sha-a38b944`，Logto JWT 认证）。

## 4. 测试（红绿对照）

- [x] 4.1 `--once` 投递失败 → 非零退出：`if (!out.delivered) process.exit(1)`（collector.mjs:106）。验证靠 fake observer 返 500（CI）。
- [x] 4.2 无 events → 仍发请求、服务端记 last_seen：`test-stats-plane.mjs` 心跳测试断言 `beat:true` + `collectorLastSeen().length===1`。
- [x] 4.3 多采集器各自 last_seen 独立：`collector_seen` 按 fingerprint 主键（stats-store.js:95），`ON CONFLICT DO UPDATE`（stats-store.js:360）。
- [x] 4.4 超阈值未上报 → presence=lost；新鲜 → ok：`collectorLiveness` 三态（observer.js:330）。
- [x] 4.5 改前确认 4.1/4.2 红：Phase 0.1/0.2/0.3 实测（R19 亦确认）。

## 5. 跨仓 delta + 验收

- [x] 5.1 spec delta：`openspec/changes/collector-delivery-failure-visibility/specs/local-collector-liveness/spec.md`。
- [x] 5.2 单测：`node --check` rc=0；测试写入 `test-stats-plane.mjs`，全量交 CI（`tests.yml`）；`fd-infra-deploy/tools/check_launchd_agents.py` 无需改（仍看 exit code），由新非零退出触发判红。
- [ ] 5.3 上线验证：本机采集器指向拒绝 token → `check_launchd_agents.py` 报红；控制台显示 lost。—— 需上产后真机走查（本 lane 不上产）。
- [ ] 5.4 对照：正常采集器 ok；安静机器（无新数据）ok 而用量如实为零。—— 同上。

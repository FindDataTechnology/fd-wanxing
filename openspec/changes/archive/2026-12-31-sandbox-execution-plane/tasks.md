# Tasks

- [x] sandbox-plane：模板/租约/事件/出口审计四张表 + 幂等 DDL（SQLite 自建、PG 追加 fleet-observer.sql）
- [x] claim 先吃 warm pool 再冷启；租户并发配额 429；tick 控制器（状态抄回/保温/TTL/空闲回收）
- [x] suspend 删 pod 留 PVC、resume 挂回同一 PVC 且 wake_count+1；release 支持 keep_workspace
- [x] pod 模板：gvisor + 不挂 SA token + 每 lease PVC + chown-home init + TCP 就绪探针
- [x] 会话事件 append-only + seq 切片读；egress 审计落库与决策汇总
- [x] sandbox-egress：lease 认证（fail-closed）、profile 白名单（host/port/通配）、明文 HTTP 凭证注入、审计批量回传
- [x] observer HTTP 面：模板/创建/查询/suspend/resume/release/events/egress/egress-audit/稳定入口代理
- [x] 未启用时显式 503；凭证走 env 表（FLEET_INGEST_TOKEN），不新造别名
- [x] 测试 test-sandbox-plane.mjs 8 例（含真连代理的 407/403/200 注入/审计）；全量 705 pass 0 fail
- [x] 镜像构建（images.yml）与 ccr 中继
- [x] infra：sandbox-plane.yaml（SA/Role/ConfigMap/egress-proxy/NetworkPolicy）+ observer 打开沙箱面
- [x] 线上实测：claim 时延、gvisor 生效、egress 拒/放、suspend-resume 工作区留存、release 清理
- [x] 归档 change 并回填「上线复核」

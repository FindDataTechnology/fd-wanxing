# 万星下一步迭代方向（2027-01-01）

> 本期范围：**只做内部证据与运行面**。对外口径、公开进度页、宣传素材**不在本期**——那部分交给专门的对外宣传智能体集团；本仓只保证交出去的是可核对的东西，而不是自评。
>
> 一句话方向：**不再加功能面，把"能上线运行 / 一个平面管住 / 能从本地迁到云端"三件事做成可复现证据。**

## 一、为什么这个阶段必须先做证据，而不是先做功能

产品蓝图 `wanxing.yaml` v43 已经是一个很宽的声明面（4 个 outcome、66 条 story）。但它现在**不能被下游当数据源用**，因为证据链在第一跳就断了。本次审计（`docs/audit/wanxing-evidence-coverage-2027-01-01.md`，脚本 `scripts/audit-wanxing-evidence.py`）的实测结果：

| 事实 | 数字 |
|---|---|
| story 总数 | 66 |
| 声明状态 | 66 条全部 `ready`（`verified` 0 条） |
| 登记承接的 change 引用 | 66 处，**在 fd-wanxing / paas-tide 两仓都解析不到**（66 处悬空） |
| 绑定了可执行探针（`command-succeeds` + `--scenario`）的 story | **0 / 66** |
| TTL 内 PASS 收据（可算 verified） | 0 |
| 万星线 chain probe | 1 条（部署→调用→计量→结算，`electrified`，每天 09:40） |

蓝图 README 本身就规定：`status: draft|ready|verified|blocked  # 声明值；真实状态由聚合器算`。也就是说**"由聚合器算真实状态"是既定设计，只是没实现**——本期补的就是这个缺失的那一半，不是新造口径。

为什么现在必须补：一旦对外宣传侧开始从蓝图取数，66 条 `ready` 会被当成 66 项已交付能力；而同一时刻万星真实在途只有 2 个 change（`sandbox-turn-in-sandbox` 的 A3 仍红、`wanxing-mission-roundtrip` 的 A4 未转绿），全线的端到端证据只有 1 条 chain probe。差距不是文案问题，是**会直接变成对外错误声明**的问题。所以先把"声明 → 承载 → 探针 → 收据"这条路打通，下游谁取数都不会取到假的。

## 二、四条主线

### M-A 真回合与真 mission（先把万星存在的理由证明掉）

- **做什么**：`sandbox-turn-in-sandbox` 的 A3（真 ACP 回合落进 gVisor pod、事件 seq 与新 egress 行可查）转绿；`wanxing-mission-roundtrip` 的 A1–A4 在 fd-prod 真库上转绿（一条真 mission 到 `reported`，结算可回溯到原始回合）。
- **已定位卡点**：fleet-observer 线上镜像仍是 `sha-7f38933`（未含入口 body 转发修复）；沙箱内 runner 默认 `runner-1`，而注册表 59 个 agent 挂在 `runner-c`/`runner-serving`（日志 `0 served agent(s)`）；paas 侧 `wanxing-sandbox` 召唤桥未拆卡。
- **退出判据**：两个探针脚本全绿 + 部署→调用→计量→结算 chain probe 四态到 3。
- **不做什么**：不改 public 契约形状；不动 controller 选主。

### M-B 迁移演练（本地 Mac ↔ 云端万星，同一个 pack）

- **做什么**：同一个 pack，两端各跑一次同一份任务，比对产物 / 状态 / 账。本地一端固定为本机 Mac（facet + 本地 PG）。
- **目标 pack**：柏讯金融 pack（`REHEARSAL_PACK_MATCH=pack-wire`）；ERP 放第二场，并把"ERP 上线"当作 O1「一次声明即上线」的证据。
- **现状（实测，不是推断）**：
  - 本地 `~/.facet/packs` 在册只有 `facet-steward-team` 一个 pack；
  - 云端目录 28 个 agent（含柏讯 4 个：宏观/估值/决策复盘/轮动）；
  - 两端**没有同源 pack** → 探针 A1 现在必红，必须先装同一个 pack；
  - 期间云端公开面出现过 502（nginx），说明"端点稳定"本身也要有探针守着，不能拿一次成功当结论。
- **退出判据**：`probe-wanxing-migration-rehearsal.mjs` 的 A1–A4 全绿 + 证据包（产物 hash、两端对照表、差异归因、账对照 ±10%）。
- **不做什么**：不在万星里造第二套本地运行时；本地一端就用 facet/壹座，万星只负责纳管。

### M-C 共享池隔离与计量（"多用户共用云端 Ability"的取证）

- 租户配额 / 预算 / 总览 / 审计 / 租约回收在 `origin/main` 已有端点与控制台门禁，**不重做**；补的是并发场景下的取证：两租户共享同一 runner 池与沙箱池，数据 / 记忆 / 产物 / 密钥 / 账本五项互不可见，成本可按 `tenant × agent × lease` 拆，单租户打满配额被拒且不饿死另一个。
- 依赖：`execution-lease`、`fleet-capacity-readers` 两个 change 收尾；新增隔离探针。
- 退出判据：五项各一条取证 + 一次双租户并发压测报告。

### M-D 证据机制（内部治理，不对外）

- 落地 `scripts/audit-wanxing-evidence.py` 的派生状态：`verified / probe_bound / declared / dangling / no_change / no_criteria`。
- 每次探针跑完重算，不改蓝图原文；TTL 默认 7 天。
- **边界**：本仓只产出机器可读的事实（JSON + 报告），不产出对外文案；对外呈现由对外宣传侧自行取数。

## 三、排序与纪律

1. **M-A 先于 M-B**：云端真回合不通，迁移演练一定是假的。
2. **M-B 第一件事是装同一个 pack**（本地 `facet install`），否则 A1 永远红。
3. **M-C 可与 M-B 并行**（文件域不相交），但压测要等 `execution-lease` 接线。
4. **M-D 贯穿**：每次交付必须登记探针，否则新 story 一律停在 `declared`。
5. 本期**冻结新增功能面 story**；除 M-A/B/C 的验收需要，不再往蓝图加宽度。

## 四、Change 索引

| Change / 产物 | 仓 | 状态 |
|---|---|---|
| `docs/audit/wanxing-evidence-coverage-2027-01-01.md` + `scripts/audit-wanxing-evidence.py` | fd-wanxing | 已落，可复跑 |
| `wanxing-migration-rehearsal` + `scripts/probe-wanxing-migration-rehearsal.mjs` | fd-wanxing | 已立，A1 现红（两端无同源 pack） |
| `sandbox-turn-in-sandbox` | fd-wanxing | 在途，A3 红 |
| `wanxing-mission-roundtrip` | fd-wanxing | 在途，A4 未转绿 |
| `execution-lease` / `fleet-capacity-readers` | paas / fd-wanxing | 已立未接线 |

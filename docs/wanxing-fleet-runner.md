# 万星 Fleet Runner：在万星托管 FACET Fleet 控制面 / 工作节点

> 定位：万星（Constellation）负责云端部署、进程生命周期、日志与状态可见面；FACET 仍是唯一调度内核（Goal Loop、Work 账本、租约、交付与验证闸门）。
> 代码：`services/fleet-runner/`（进程监管 + 状态 HTTP）、`services/wanxing-facade/fleet-runners.js`（控制台只读状态面）、`wanxing-web` 的「调度器」页签。

## 1. 架构与边界

```
Wanxing Console / K8s probes
        │  GET /api/wanxing/v1/console/fleet-runners
        ▼
wanxing-facade  ──probe /status──▶  wanxing-fleet-runner (cloud/local)
                                         │ spawn + supervise
                                         ├─ facet fleet doctor --role controller
                                         ├─ facet fleet up --config fleet.json
                                         ├─ facet fleet doctor --role node
                                         └─ facet fleet node up --config fleet.json
                                                   │
                                                   ▼
                                      FACET Goal Loop / Work ledger
                                      (single kernel — not reimplemented)
```

- **不复制状态机**：`fleet-runner` 不解析 goal/round/work 状态，不直接读写业务表；调度与状态迁移全部由 FACET CLI 里的 `fleet up` / `fleet node up` 及其背后的 Goal Loop / Work 内核完成。
- **不 import FACET 源码**：遵守万星对兄弟线的借用契约，FACET 以子进程运行（`WANXING_FACET_CLI` 指向打包后的 `facet.js`，或 `WANXING_FACET_BIN` / `facet` 可执行文件）。
- **Wanxing 只做外壳**：读 `facet-fleet/1` 配置确定要跑哪些角色 → 运行 `facet fleet doctor` 预检 → 按角色拉起并监管子进程 → 转发日志 → 暴露 `/healthz`、`/status` → 控制台只读展示。

## 2. 快速开始（单机 / 云 Runner）

前置：Node 22+；可用 `facet` CLI（含 `fleet` 子命令）；已填好的 `facet-fleet/1` 配置（`facet fleet init --file fleet.json` 生成模板）。

```bash
# 1) 配置体检（只跑 doctor，不启动常驻进程；不健康退出码 1）
node services/fleet-runner/index.mjs \
  --config ./fleet.json --role all --check \
  --facet-cli /path/to/facet.js

# 2) 启动：一份配置同时含 controller 与 node 时，默认两个角色都拉起
node services/fleet-runner/index.mjs \
  --config ./fleet.json --role all \
  --facet-cli /path/to/facet.js \
  --status-port 3201 --status-token "$FLEET_RUNNER_STATUS_TOKEN"

# 3) 也可以只跑单个角色（一份配置拆到多台主机）
node services/fleet-runner/index.mjs --config ./controller-fleet.json --role controller --facet-cli /path/to/facet.js
node services/fleet-runner/index.mjs --config ./node-fleet.json --role node --facet-cli /path/to/facet.js
```

参数与环境变量：

| 项 | 说明 |
|---|---|
| `--config <path>` | `facet-fleet/1` 配置；默认回退 `WANXING_FLEET_CONFIG` → `FACET_FLEET_CONFIG` → `~/.facet/fleet.json` |
| `--role controller\|node\|all` | 默认 `all`（按配置里存在的段选择） |
| `--facet-cli <file>` / `WANXING_FACET_CLI` | 运行打包后的 `facet.js`（使用当前 Node）；优先于 `--facet-bin` |
| `--facet-bin <cmd>` / `WANXING_FACET_BIN` | 运行 `facet` 可执行文件；默认 `facet`（PATH） |
| `--skip-doctor` | 跳过启动前 `facet fleet doctor`（不建议，仅排障） |
| `--check` | 只跑 doctor 并输出 `wanxing-fleet-runner-check/1` JSON |
| `--status-host` / `WANXING_FLEET_RUNNER_STATUS_HOST` | 状态服务监听地址，默认 `127.0.0.1`；容器内探针场景设 `0.0.0.0` |
| `--status-port` / `WANXING_FLEET_RUNNER_STATUS_PORT` | 默认 `3201`；`0` 为临时端口；`--no-status` 关闭 |
| `--status-token` / `WANXING_FLEET_RUNNER_STATUS_TOKEN` | `/status` 的 Bearer 凭据；非本机监听时必须设置 |
| `WANXING_NODE_BIN` | 可选，指定运行 `WANXING_FACET_CLI` 的 node 二进制 |
| `WANXING_FLEET_RUNNER_FLEET_STATUS_MS` | 可选，controller 角色轮询 `facet fleet status --json` 的间隔（毫秒，默认 `30000`；`0` 关闭）；node-only 节点不轮询 |

子进程继承启动环境，因此数据库连接串等敏感配置仍可放部署 Secret/环境变量（例如 `FACET_WORK_STORE_URL`、`FACET_GOAL_DATABASE_URL`），不需要写入 `fleet.json`；`runner` 的状态快照和日志不会输出环境变量。

## 3. 生命周期行为

- **启动预检**：默认对每个选中角色执行 `facet fleet doctor --config <file> --role <role>`；任一失败即整体 `failed`，不会拉起任何常驻子进程。
- **角色拉起**：`controller` → `facet fleet up --config <file>`；`node` → `facet fleet node up --config <file>`。
- **重启策略**：子进程意外退出后按指数退避重启（默认 1s 起、上限 30s；连续稳定运行 ≥60s 后失败计数重置）；显式停止（SIGTERM/SIGINT）不重启。
- **优雅停止**：向所有子进程发 SIGTERM，等待 `stopGraceMs`（默认 5s）后 SIGKILL；随后关闭状态 HTTP 服务。
- **日志**：FACET 子进程的 stdout/stderr 原样转发（`fleet_controller_tick` / `tick` JSON 行不改写）；runner 自身生命周期事件为 `wanxing-fleet-runner/1` JSON 行（`runner_starting` / `role_started` / `role_exited` / `runner_stopping` / `runner_stopped` / `runner_failed`）。

## 4. 状态接口与 schema

启动状态服务后：

- `GET /healthz`（无需 token）：所有选中角色均 `running` 且 runner 状态为 `running` 时 200，否则 503。
- `GET /status`（配置了 token 时需 `Authorization: Bearer <token>`）：返回快照 `wanxing-fleet-runner/1`：

```json
{
  "schema": "wanxing-fleet-runner/1",
  "service": "wanxing-fleet-runner",
  "state": "running",
  "configFile": "/etc/wanxing/fleet.json",
  "node": "cloud-runner-1",
  "space": "tide",
  "roles": {
    "controller": {
      "role": "controller", "state": "running", "pid": 123,
      "restarts": 0, "lastTickAt": 1798557000000,
      "lastTick": { "kind": "controller", "cycle": 12, "activeGoals": 2, "driven": 2, "errors": 0 }
    },
    "node": {
      "role": "node", "state": "running", "pid": 124,
      "restarts": 0, "lastTickAt": 1798557001000,
      "lastTick": { "kind": "node", "node": "cloud-runner-1", "ok": true, "trigger": "interval" }
    }
  }
}
```

`state`：`idle` → `starting` → `running` / `degraded` → `stopping` → `stopped`（预检失败为 `failed`）。角色 `state`：`pending` / `doctor` / `starting` / `running` / `backoff` / `stopping` / `stopped` / `failed`。快照只包含配置路径、节点/空间名与进程观测值，不包含连接串、环境变量或状态 token。

controller 角色还会周期性只读调用 `facet fleet status --config <file> --json`（子进程，不 import FACET 源码），把 `fleet-status/1` 投影为受控大小的 `fleetStatus` 摘要写入 `/status`，供控制台展示 Goal / Work 账本与跨机器节点情况（`fleet-status/1` 里最多 50 条的任务样本不会进入 runner 快照）：

```json
"fleetStatus": {
  "schema": "wanxing-fleet-status-summary/1",
  "ok": true,
  "fetchedAt": 1798557000000,
  "space": "tide",
  "goals": { "total": 2, "byStatus": { "active": 1, "completed": 1 } },
  "work": { "count": 458, "states": { "pending": 393, "committed": 38, "predicate_failed": 23 } },
  "nodes": {
    "total": 6, "online": 4, "stale": 2,
    "onlineNodes": [
      { "nodeId": "win-xinru2", "harness": "doubao-cdp", "projects": ["facet"], "capabilities": ["windows", "doubao-cdp"], "lastSeenAgoMs": 1200 }
    ]
  }
}
```

若控制器环境缺少数据库/CLI 配置，摘要为 `{ "schema": "wanxing-fleet-status-summary/1", "ok": false, "error": { "code", "message" } }`，不影响 runner 角色进程本身；摘要只做投影，不参与任何调度决策。

## 5. 接入万星控制台与 facade

facade 通过环境变量发现 Fleet Runner（静态配置，不在 facade 持久化 runner 状态）：

```bash
WANXING_FLEET_RUNNERS='[
  {"id":"cloud-controller-1","label":"云控制面 1","role":"controller","statusUrl":"http://fleet-runner-controller.fd-prod:3201","tokenEnv":"FLEET_RUNNER_STATUS_TOKEN"},
  {"id":"cloud-node-1","label":"云节点 1","role":"node","node":"cloud-node-1","statusUrl":"http://fleet-runner-node-1.fd-prod:3201","tokenEnv":"CLOUD_NODE_1_RUNNER_STATUS_TOKEN"}
]'
# 可选：允许哪些 Logto 控制台邮箱查看该面板；服务凭据（ops token）不受此限制
WANXING_FLEET_RUNNER_ADMINS="ops@example.com"
```

每项可写内联 `token`，或写 `tokenEnv` 指向一个环境变量名（K8s 用 `secretKeyRef` 注入该变量，清单里不出现明文凭据；`tokenEnv` 指向空值时该行记为配置错误而不是静默匿名探测）。

facade 新增只读接口：

- `GET /api/wanxing/v1/console/fleet-runners` — 需服务凭据或允许列表内的 Logto 身份；并发探测每个 runner 的 `/status`，返回 `wanxing-fleet-runners/1`（`runners[]` 包含 `reachable`、`httpStatus`、`status`、`error`、`checkedAt`，不会返回 `token`）。坏配置项写入 `configErrors[]`，不影响其他 runner。
- 控制台「调度器」页签（`#/console/runners`）每 30s 拉取一次该接口，顶部展示来自 controller `fleetStatus` 的「调度账本总览」（活跃目标、在线节点、Work 待处理/已提交与状态分布、在线节点 harness/项目），下方展示 runner/角色状态、pid、重启次数与最近 FACET tick。

## 6. 容器化部署

`Dockerfile` 新增 `SERVICE=fleet-runner`：

```bash
# 如果镜像内已发布带 fleet 的 FACET CLI（>= 0.5.6）：
docker build -f Dockerfile \
  --build-arg SERVICE=fleet-runner \
  --build-arg FACET_CLI_VERSION=0.5.6 \
  -t wanxing-fleet-runner .

# 或把 FACET CLI 作为只读卷挂入，设置 WANXING_FACET_CLI=/opt/facet/cli/dist/facet.js
docker run --rm \
  -v /host/fleet.json:/config/fleet.json:ro \
  -v /host/facet-cli:/opt/facet:ro \
  -e WANXING_FLEET_CONFIG=/config/fleet.json \
  -e WANXING_FACET_CLI=/opt/facet/cli/dist/facet.js \
  -e FACET_WORK_STORE_URL -e FACET_GOAL_DATABASE_URL \
  -e WANXING_FLEET_RUNNER_STATUS_HOST=0.0.0.0 \
  -e WANXING_FLEET_RUNNER_STATUS_TOKEN \
  -p 3201:3201 wanxing-fleet-runner
```

`FACET_CLI_VERSION` 为空（默认）时不安装额外包，不影响原有 facade/observer 镜像构建。CADvisor/K8s 可直接用 `/healthz` 做 liveness/readiness 探针；`/status` 通过 token 供 facade 读取。

### 6.1 CI 镜像构建（复用 fleet-observer 仓 + 前缀 tag）

镜像由 `.github/workflows/images.yml` 的 `fleet-runner` matrix 项构建（`service=fleet-runner`、`context=.`、`facet_cli_version="0.5.6"`），`build-args` 传入 `SERVICE` 与 `FACET_CLI_VERSION`：

```bash
gh workflow run images.yml --repo FindDataTechnology/fd-wanxing --ref main
gh run list --repo FindDataTechnology/fd-wanxing --workflow images.yml --limit 3
```

- 产物走 `hkccr → relay → ccr` 标准线，但复用同族仓库 `yizuo/fleet-observer`，以 `fleet-runner-` tag 前缀与 observer 镜像区分：
  - 滚动：`ccr.ccs.tencentyun.com/yizuo/fleet-observer:fleet-runner-main`
  - 不可变：`ccr.ccs.tencentyun.com/yizuo/fleet-observer:fleet-runner-sha-<commit7>`（内容相对上一版 digest 变化时才铸）
- 复用原因：`hkccr` 个人版仓库数已达上限 100，新仓 `yizuo/wanxing-fleet-runner` 无法创建（push 报 `reached its limit(100)`）；`ccr` 虽然可建仓，但从 GitHub Actions 直推 ccr 跨洋链路极慢/不可用，因此不新增仓库，而是在已登记 relay 的 `yizuo/fleet-observer` 仓内加前缀 tag，observer 自身的 `main` / `sha-*` 不受影响。
- `FACET_CLI_VERSION=0.5.6` 依赖 npm 已发布可见的 `@finddatatechnology/facet@0.5.6`（含 `fleet` 子命令）；改版本时同步更新 matrix 的 `facet_cli_version` 并验证 `facet fleet --help`。

### 6.2 Windows 工作节点（Task Scheduler）

三台 Windows 节点复用同一套 `services/fleet-runner` 源码，以原生进程方式挂在 Windows 计划任务下，不依赖 Docker：

- 远端文件：`C:\facet\fleet-runner\{runner.js,index.mjs}`、`C:\facet\fleet-node.cmd`（wrapper）、配置 `C:\facet\fleet.json`、日志 `C:\facet\logs\fleet-node.log`。
- 计划任务 `FacetWorkNode` 以 Administrator 身份循环执行 wrapper；wrapper 设置 `PATH`（含 `C:\facet\git\cmd`）、`ACP_TURN_STALL_MS=900000`、`WANXING_NODE_BIN=C:\facet\node\node.exe`、`WANXING_FACET_CLI=C:\facet\facet-app\node_modules\@finddatatechnology\facet\dist\facet.js`、状态端口/监听地址与 token 后执行：

```bat
"C:\facet\node\node.exe" C:\facet\fleet-runner\index.mjs --config C:\facet\fleet.json --role node >> C:\facet\logs\fleet-node.log 2>&1
```

- 节点监听：`win-xinru2`、`win-xinru3` 绑定各自 tailnet IP 的 `3201`，防火墙仅允许 `100.64.0.0/10` 入站；`win-chengsi` 未登录 tailnet，绑定 `127.0.0.1:3201`，由 Mac 的 SSH 隧道 `100.64.0.2:3203 → 127.0.0.1:3201` 暴露给集群（`fleet-git/chengsi-tunnel.sh`，launchd `com.finddata.chengsi-facet-tunnel`）。
- 凭据：每节点生成独立 `WANXING_FLEET_RUNNER_STATUS_TOKEN`，只写入节点本地 wrapper（600/受限 ACL）与生产 Secret `fd-prod/wanxing-fleet` 的 `win_xinru2_status_token` / `win_xinru3_status_token` / `win_chengsi_status_token`；facade 清单通过 `secretKeyRef` 注入 `WANXING_FLEET_RUNNER_STATUS_TOKEN_WIN_<NODE>`，再在 `WANXING_FLEET_RUNNERS` profile 的 `tokenEnv` 引用，明文不出现于 GitOps 清单。
- 重启周期：`schtasks.exe /End /TN FacetWorkNode` → 清理 `fleet-node.cmd`、`facet.js fleet node up`、`fleet-runner\index.mjs` 残留进程 → `schtasks.exe /Run /TN FacetWorkNode`。
- Windows 入口守卫使用 `pathToFileURL(path.resolve(process.argv[1])).href`（不能用 `file://${argv[1]}` 比较，Windows 盘符路径永不相等会让计划任务下的 supervisor 静默退出）。

## 7. 验证

```bash
node --test scripts/test-fleet-runner.mjs
```

测试覆盖：配置启动计划/角色选择/CLI 路径解析；doctor 失败即失败且不启动角色；controller+node 同进程监管与参数/环境透传；子进程 stdout tick 捕获；`/healthz`、`/status` 鉴权与健康判定；异常退出指数退避重启；显式停止后不再重启；`fleetStatus` 摘要投影与 controller 定时轮询（node-only 不轮询、停止后不再轮询）；`--check` 命令行；Windows 入口守卫（`pathToFileURL` 路径匹配）；facade 状态探测、坏配置容错、token 不泄漏。

2026-12-30 生产验证记录：

- **npm**：`@finddatatechnology/facet@0.5.6` 已为 `latest` 且 registry 可下载；临时目录 `npm install @finddatatechnology/facet@0.5.6` 后 `node node_modules/@finddatatechnology/facet/dist/facet.js fleet --help` 正常列出 `init/doctor/status/up/node`。
- **镜像**：images workflow run `52571905553`（head `e096b44`）全绿；hkccr `yizuo/fleet-observer:fleet-runner-main` 与 `fleet-runner-sha-e096b44` 经 relay 同步到 ccr 同名标签；cheap9 `docker pull` 后在容器内实测 `node -v` = `v22.24.0`、`facet fleet --help` 与 `node services/fleet-runner/index.mjs --help` 均正常。
- **调度器可见面**：生产 `GET /api/wanxing/v1/console/fleet-runners` 返回 4 个 runner：`mac-fleet-controller`（controller）与 `win-xinru2`、`win-xinru3`、`win-chengsi`（node），全部 `reachable=true`、`httpStatus=200`、`state=running`、`restarts=0`；未鉴权访问返回 401。

2026-12-30 调度账本可见面迭代验证（`fd-wanxing@4202451`、`fd-infra-deploy@daffe24d`）：

- **测试**：`node --test scripts/test-fleet-runner.mjs` 10/10 通过；`wanxing-web` 前端测试 191/191 通过、`vite build` 成功。新增覆盖 `summarizeFleetStatus` 投影边界、controller 定时轮询 `facet fleet status --json`（含停止后不再轮询）、node-only 不轮询。
- **镜像**：images workflow run `52579633596`（head `4202451`）全绿；hkccr 产出 `wanxing-web:sha-4202451`、`wanxing-facade:sha-4202451`、`fleet-observer:sha-4202451` 与 `fleet-observer:fleet-runner-sha-4202451`，relay 已全部同步到 ccr 同名 tag（`fleet-runner-sha-4202451` 迁移 145s）。
- **生产 Web**：ArgoCD `all-services-prod` 将 `fd-prod/wanxing-web` 滚动到 `ccr.ccs.tencentyun.com/yizuo/wanxing-web:sha-4202451`（generation 146，2/2 Ready）；公网站点 `https://wanxing.finddatatech.cloud/assets/ConsoleView-CVqaOWa1.js` 200 且包含「调度账本总览」及 `fleet-overview*` 测试标记。
- **生产调度摘要**：`mac-fleet-controller` 的 `/status.fleetStatus` 为 `wanxing-fleet-status-summary/1`、`ok=true`：goals 9（paused 6 / completed 3）、work 458（pending 393 / committed 38 / predicate_failed 23 / not_executed 2 / abandoned 2）、nodes 6（online 4 / stale 2，在线为 `mac-steward-duty`、`win-xinru2`、`win-xinru3`、`win-chengsi`）；生产 facade 接口 4 个 runner 全部 `reachable=true`、`httpStatus=200`、`state=running`、`restarts=0`。
- **Windows 同步**：三台 Windows 节点的 `C:\facet\fleet-runner\runner.js` / `index.mjs` 已同步到 `4202451` 并重启 `FacetWorkNode`（xinru2 pid 2560、xinru3 pid 14476、chengsi pid 5544）；node-only 角色不轮询 `fleetStatus`（快照为 `null`），各节点 `lastTick.ok=true`、`trigger=interval`。


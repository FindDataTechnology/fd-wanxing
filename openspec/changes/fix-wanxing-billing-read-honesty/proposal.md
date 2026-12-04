# Proposal

## Why

萬星账单读面两处「看到的钱 ≠ 真扣的钱 / 失败伪装成零」：

1. **部署者资源账单滤掉托管工作区存储行。** spec `deployer-resource-bill` 要求存储 SKU 把 agent 行与 `workspace:<id>` 行一并计入部署者账单。observer 已带 `deployer` 字段、扣款路径也正确归因（`routes.js`），但控制台账单只按 agentPath 白名单过滤：`console.js:247` `allowed = Set(该 deployer 的 d.agentPath)`，`:250` `filter(a => !allowed || allowed.has(a.agent))`。工作区行 `agent = "workspace:<id>"` 永不在集合里 → 对已登录部署者不可见，只有 ops（`allowed=null`）能看到。
   - 负例：部署者当月 agent 2GB + 托管工作区盘 5GB → 账单只显示 2GB；只有工作区盘时显示「尚无资源读数」。而 `WANXING_BILL_COLLECT=1` 时扣款按 7GB 计。
2. **调用方对账在计费面查询失败时伪装「无套餐、零用量」。** `console.js:809-812` 把 `findUserByEmail` 的**异常**和「确实无账户」合并成同一 `catch`，返回 `plan:null, usage 全 0`；同文件其它路径（`:783`、`:450`）失败都是 502，`my/earnings` 也显式 502。
   - 负例：有 5000 分钟套餐、已用 1200 的调用方，在 sub2api 抖动时看到「暂无套餐 / 0」，UI 不报错。

## What Changes

- **账单含工作区行**：`console.js:250` 谓词改为 `allowed.has(a.agent) || String(a.deployer||'').toLowerCase() === email`（孤儿 workspace 行仍只给 ops）；补 identity 视角含 workspace 行的断言。
- **失败诚实**：`console.js:809-812` 的 catch 返回 `502 billing plane unreachable`（与 earnings 一致）；仅 `account === null` 才返回 planless 零用量，UI 区分「无账户」与「读取失败」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 `deployer-resource-bill` 与账本诚实要求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/console.js`、`wanxing-web` 账单/对账视图。
- 影响人群：部署者（账单少报）、调用方（假零误导）。

**Non-goals**：不改扣款归因（已正确）；不改 observer 采集。

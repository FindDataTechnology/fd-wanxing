# Design

## 取证

### 投递失败返回 false，但退出码 0

`services/stats-collector/collector.mjs:34-75` `runOnce` 末尾：

```js
  // Only advance offsets when delivery succeeded — a rejected batch re-reads.
  if (!rejected) saveState(state);
  return { found: events.length, stored, skipped: skippedTotal, delivered: !rejected };
}
```

`main()`（`:77-108`）：

```js
  if (args.includes("--once") || args.length === 0) {
    const out = await runOnce({ observerUrl, token });
    console.log(JSON.stringify(out));
    return;                     // ← delivered:false 也只 return，退出码 0
  }
  ...
  for (;;) {
    try { const out = await runOnce(...); console.log(...); }
    catch (e) { console.error("cycle error:", e.message); }   // 继续循环
    await new Promise((r) => setTimeout(r, secs * 1000));
  }
```

`main().catch(e => { console.error(e); process.exit(1); })` 只在**未捕获异常**时非零。投递失败是 `runOnce` 内部 `rejected=true`（正常返回），不是异常——所以 `--once` 退出码 0、常驻不停。

### launchd 判据看退出码，于是判绿

`fd-infra-deploy/tools/check_launchd_agents.py:221-261` `exit_code_verdict`：读 `last exit code` 与 `runs`，非零判 fail，KeepAlive 作业看 `state=running`。投递失败时退出码 0 / state running → 判绿。

### 零数据 = 零请求，服务端无心跳

`collector.mjs:53`：`if (events.length) { … post … }`。采集器不主动发心跳。

`observer.js:371-410` `/ingest/local`：

```js
const events = req.body?.events;
if (!Array.isArray(events) || events.length === 0 || events.length > 5000) {
  return res.status(400).json({ error: "events must be a non-empty array (≤5000)" });
}
… statsStore.recordUsage(rows) …   // 只落 usage 行，不记 collector last_seen
```

空数组被 400 拒 → 采集器「想发空批探活」也不行。handler 没有任何「这次请求来自哪个 collector / 何时」的记录。

### observer 的存活读面只覆盖 runner

`observer.js:250-273` `runnerLiveness` 用 `store.runnerLastSeen(...)`——runner 心跳表。local 采集器不在其列。

## 改法

### 1. `--once` 失败非零退出

```js
if (args.includes("--once") || args.length === 0) {
  const out = await runOnce({ observerUrl, token });
  console.log(JSON.stringify(out));
  if (!out.delivered) process.exit(1);   // ← launchd 的 last exit code 看得见
  return;
}
```

常驻分支：投递失败也让它下次循环重试（已如此），但**额外的可判性来自心跳**（下一节），不靠退出码。

### 2. 心跳：无数据也发一次

两种可选实现，择简：

**A. 放宽 `/ingest/local` 接受空批 + 记 last_seen**

```js
// observer.js
if (!Array.isArray(events) || events.length > 5000) return res.status(400).json({ error: "events must be an array (≤5000)" });
statsStore.recordCollectorSeen(tokenFingerprint(req), Date.now());   // 每次都记活跃
if (events.length === 0) return res.json({ stored: 0, skipped: 0, beat: true });
… recordUsage(rows) …
```

采集器每轮无条件 POST（空 events 也行），服务端每次记 `collector_identity → last_seen`。

**B. 新增轻量 `/beat` 端点**：`POST /ingest/local/beat`，只记 last_seen，body 仅 token。采集器在 `runOnce` 开头（解析前）先打一次 beat。

**倾向 A**（不新增端点、复用现有 token 鉴权）；但 A 需要 `/ingest/local` 的 clients 都能接受空批语义变化——当前只有采集器一个 client，安全。

`tokenFingerprint` = token 的稳定哈希（不存明文 token）。`statsStore.provisionCollectorToken` 已有 token，扩展一个 `recordCollectorSeen(fp, at)` + `collectorLastSeen()`。

### 3. 存活读面（三态，与 runner 同款）

```js
// observer.js，与 runnerLiveness 并列
function collectorLiveness() {
  const t = now();
  return store.collectorLastSeen().map((r) => {
    const ageMs = Math.max(0, t - Number(r.last_seen_at));
    return {
      collector: r.fingerprint_prefix,   // 脱敏前缀
      last_seen_at: r.last_seen_at,
      age_ms: ageMs,
      presence: ageMs <= staleMs ? "ok" : ageMs <= lostMs ? "stale" : "lost",
    };
  });
}
```

阈值与 runner 同源（stale 5min/3、lost 5min 之类，按采集器自己的节奏——采集器默认 3600s 一拍，阈值应比它宽松，别用 runner 的 30s 拍；这点与 runner 不同，要按采集器 interval 注入）。

**关键**：阈值必须由采集器的真实节奏决定，不是猜。采集器默认 `--interval 3600`，所以「lost」应是 > 数小时。tasks 里核。

### 4. 读面聚合

服务端 stats API 增加一段：每个 local 采集器的 presence / last_seen / age。控制台呈现三态。

## 判据（改前必须红）

| 判据 | 反例 |
|---|---|
| `--once` 失败非零 | observer 拒绝（401/500）→ `--once` 退出码非 0 |
| 无数据仍发心跳 | 无新 events → 仍 POST（空批）→ 服务端记 last_seen |
| 服务端记活跃 | POST 后 `collectorLastSeen` 出现该 collector 的 last_seen |
| 三态可判 | last_seen 超阈值 → presence=lost；新鲜 → ok |
| 区分死/静 | 「采集器未运行」→ last_seen 陈旧→lost；「运行但无数据」→ 心跳新鲜、零 usage 行 |
| launchd 判红 | 让采集器投递失败 → `check_launchd_agents.py` 报该 label 红（验收） |

## 风险

- **采集器节奏 vs 阈值**：采集器默认 3600s 一拍，阈值若照抄 runner 的 5min 会一直判 lost。必须按采集器 interval 注入（tasks 0.x 核默认 interval）。
- **多采集器**：同一个 observer 可能收多个用户的 local 采集（各自 token）。last_seen 按 token 指纹维度，不是全局一个数。
- **token 指纹脱敏**：存哈希前缀，不存明文 token（与 `check_launchd_agents` 的「不打印凭据」纪律一致）。
- **空批语义变化**：`/ingest/local` 之前空批 400，放宽后要确保没有别的 client 依赖「空批=错误」。当前唯一 client 是采集器，安全。
- **常驻形态的退出码**：常驻分支不靠退出码（它 loop 不停），可判性来自心跳。所以「--once 非零退出」只对 launchd 定时形态有效；常驻形态靠心跳三态。两种形态都覆盖需**两者都做**。
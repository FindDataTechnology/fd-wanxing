# 回合对账链（turn reconciliation）

一次被计费的回合，在系统里有两份独立记录。本页说明它们如何对上、怎么核、以及哪一环
是已知的上游缺口。

## 两条记录

```
一次被计费回合
   │
   ├─ 门面账本  wanxing_usage（权威计费；id=wu_…）
   │     idem_key / context_id / tokens_in·out·cache_read·cache_write / minutes_billed / outcome
   │
   └─ 观测面    fleet-events.db 的 turn_ended（runner 舰队事件）
         session = srv-wx-… / tokens / outcome
```

## 血缘键

门面把回合的 `context_id` 交给 runner；runner 用它派生会话名：

```
sessionNameFor(contextId) = "srv-" + lower(contextId) 里非 [a-z0-9-] 换 "-" + 去首尾 "-" + 截 48
```

- **新回合**：门面把实际使用的 `context_id` 落 `wanxing_usage.context_id`（可空列），对账精确匹配。
- **历史行**（`context_id` 为 NULL）：退回 `srv-wx-<sha256(idem_key)[:16]>`，按**尾哈希后缀**匹配
  （覆盖 API 车道与「无上下文 chat」）。

> chat 车道带客户端 `context_id`（`conv-…`）时，会话由该 context 派生，不由 idem 派生——
> 这正是必须持久化 `context_id` 的原因，否则 chat 主航道对不上。

## 数字口径（生产实测）

```
观测 turn_ended.tokens  ==  tokens_in + tokens_out + cache_read        （cach_read 是增量，不是子集）
cache_write 是否计入随 provider 而异：不等时再试 in+out+cr，命中记「cache_write 未计入」。
```

## 怎么核

运营取数（ops 凭据）：

```
GET /api/wanxing/v1/ops/turns?since=<ms>&limit=<≤1000>
```

对账探针（四态退出码 0/1/2/3）：

```bash
WANXING_FACADE_URL=http://wanxing-facade.fd-prod:3080 WANXING_OPS_TOKEN=… \
FLEET_OBSERVER_URL=http://fleet-observer.fd-prod:3200 FLEET_OBSERVER_TOKEN=… \
python3 scripts/probe-turn-reconcile.py
python3 scripts/probe-turn-reconcile.py --self-test   # 纯函数口径自测
```

## 已知缺口：sub2api 逐回合精确关联

`sub2api usage_logs.upstream_request_id` 记的是**模型 provider 自己的响应头 id**，不是我方回合
id；也没有我能方写入的相关性列。所以门面 ↔ sub2api 只做**窗口聚合容差带**，探针输出标注
`approximate`，**不产出「逐回合已精确对账」的结论**。要做到逐回合精确，需要 sub2api 接受并
持久化我方相关性头——属兄弟仓借用边界，不在本仓。

## 相关

- 变更：`openspec/changes/reconcile-turn-economics/`；能力 spec `turn-reconciliation`。
- 常链探针（证链通）：`scripts/probe-serving-chain.py`；本条证「数对得上」，二者互补。

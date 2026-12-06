# record-model-on-turn-records

## Why

`usage_rows.model` 列（主键含 `model`）此前恒空：runner 的 `turn_ended` 现在带
`payload.model`（paas `agent-runner/manager.js` 已出），但 observer 双写硬写
`model: ""`，按模型分账整链断在最后一环。

## Change

- `observer.js` `/ingest` 双写改 `model: String(e.payload?.model ?? "")`。
- 测试：同 agent 两模型两行入 `grouped(0, "model")`；无 model payload 落 `""` 桶。

## Out of scope

paas 侧（runner 写入端）已在本 change 前完成；真机 ego 验收由发布侧跑。
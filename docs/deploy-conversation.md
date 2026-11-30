# 部署对话（接入说明）

目标：萬星的部署从纯表单升级为「对话 + 部署草稿」，草稿经人确认后才调用**既有**部署接口。
本文件只定接入契约；表单保留为精细模式，后端语义不变。

## 1. 草稿字段（客户端状态，服务端无会话）

| 字段 | 形状 | 来源 |
|---|---|---|
| `packId` | string | 控制台选中的套装（部署入口已确定，不在对话里改）|
| `agents` | string[] | 该 pack 的 serving agent 子集；默认全选 |
| `models` | `{ [agentId]: string }` | 每个 agent 的初始模型画幅 |
| `budgets` | `{ [agentId]: number }` | 每个 agent 的月度预算 |
| `rhythms` | `{ [agentId]: string }` | 每个 agent 的运行节奏（如 `daily`）|
| `harnesses` | `{ [agentId]: string }` | 可选；只在该 pack 声明过的集合内 |
| `billingKey` | string? | 留空=由 packs 面按其词元账户**自动铸键**；填写必须是 `sk-…` |
| `notifyChannel` | string? | 可选的部署通知频道 |

`models`/`budgets`/`rhythms`/`harnesses` 的形状守卫在 facade（`deployPackCore`），
**语义校验权威是 facet**——facade 只做廉价形状检查并把 facet 的结构化拒绝原样透传。

## 2. 确认后的唯一写入口

```
POST /api/wanxing/v1/console/my/packs/:id/deploy
Content-Type: application/json
```

请求体 = 草稿去掉 `packId`（pack 在路径里）：

```json
{
  "agents": ["agent-a", "agent-b"],
  "models": { "agent-a": "deepseek-v4-pro" },
  "budgets": { "agent-a": 200 },
  "rhythms": { "agent-a": "daily" },
  "billingKey": ""
}
```

响应：`out.status` 原样透传（facet 的结构化拒绝照抄给用户），成功即已部署，
无需第二次调用。

## 3. 多轮构建的边界

- 对话只是**采集/改写草稿**的手：每轮把「当前草稿 + 新指令」交给起草侧，
  服务端仍无会话状态（与壹座 `POST /api/studio/draft` 同一纪律）。
- 人确认是唯一写门：没有「采用」就没有上面的 POST。
- 草稿与已部署事实冲突时（如 agent 已下线），以接口返回为准，草稿不改写线上。
- 部署完成后提供「去对话试用」交接：`Try({kind:"deployment", id})` → 壹座对话页深链。

## 4. 未做（边界）

- 无自动发布、无定时重部署、无跨账户代部署（`/ops/...` 仅测试用）。
- 本仓暂无对话 UI；接入按上面的契约实现，起草桥可复用 facet 的 studio 起草面。

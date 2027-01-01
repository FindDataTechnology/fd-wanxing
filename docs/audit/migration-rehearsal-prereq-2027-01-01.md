# 迁移演练前置实测（2027-01-01）

目标 pack：**ERP 账本内核能力包 v10**（`0tTprnlfj0d13u9QNgnKOA`），本地一端固定本机 Mac。

## 已完成的真事实

| 项 | 结果 | 证据 |
|---|---|---|
| 本地安装 | **通过** | `facet install 0tTprnlfj0d13u9QNgnKOA --base https://facet.finddatatech.cloud --project ~/rehearsal/erp-ledger --json`，写入 `.claude/skills/erp-ledger-discipline/SKILL.md`；收据落在 `docs/audit/rehearsal-install-receipts/erp-ledger-kernel.json`，探针校验 packId 对齐且 written 路径真实存在 |
| 本地 MCP | **缺钥匙** | 同一次安装返回 `fd-erp-ledger-mcp` → `status: needs-key`（`https://mcp.finddatatech.cloud/fd-erp-ledger-mcp/mcp`），真回合前需要发一把 key |
| 云端在役 | **未上线** | 公开目录 19 个 pack 中无 `packs-0ttprnlfj0d13u9qngnkoa-*`；A1 判定 `cloud_agents_matched: 0` |
| 公开面稳定性 | **不稳定** | 本次会话多次 502，仅约 1/3 请求成功；A2 因此直接红，未取快照冒充 |

## 探针结论

- `A1` 红，但归因精确到一句：**本地已装 v10，云端没有该 pack 的实例——需要在万星把该 pack 部署一次**
- `A2` 红：云端目录无该 pack 实例（且公开面 502 时如实报红）
- `A3/A4` 未执行：本地 MCP 缺 key、云端未部署

## 还差两步就能出第一份演练证据

1. **把 ERP 账本内核包在万星部署一次**（deployer 通道；这一动作本身就是 O1「一次声明即上线」的第一份证据）
2. **发一把 `fd-erp-ledger-mcp` 的 key**（本地与云端共用同一把或各一把，收据里记指纹）

## 顺带发现（卡在两端的机制缺口）

- 云端目录 slug 形如 `packs-<packId 小写>-<agentSlug>`，**pack id 的大小写被抹掉**（`0tTprnlfj0d13u9QNgnKOA` → `0ttprnlfj0d13u9qngnkoa`），因此"两端同源"只能靠小写比对，无法反解回注册表规范 id。建议在 `/api/wanxing/v1/agents` 里增加 `packId` 字段（附加字段，不改既有形状），让 A1 可以精确判定而不是前缀猜。

# 万星公开面恢复后重跑迁移演练探针（2027-01-01 15:2x +08）

背景：当天早些时候公开面多次 502（仅约 1/3 请求成功），A2 直接判红。此轮万星
`GET https://wanxing.finddatatech.cloud/api/wanxing/v1/agents` 实测 **200**（返回 19 个 agent），
按 `docs/audit/migration-rehearsal-prereq-2027-01-01.md` 的探针重跑 A1 / A2。

## 重跑结果（原样摘录）

命令（在 fd-wanxing 仓库根）：

```
REHEARSAL_PACK_ID=0tTprnlfj0d13u9QNgnKOA REHEARSAL_RECEIPTS_DIR=docs/audit/rehearsal-install-receipts \
  node scripts/probe-wanxing-migration-rehearsal.mjs --scenario A1
REHEARSAL_PACK_ID=0tTprnlfj0d13u9QNgnKOA \
  node scripts/probe-wanxing-migration-rehearsal.mjs --scenario A2
```

| 场景 | verdict | 关键事实 |
|---|---|---|
| A1 同源 | fail（退出 1） | 本地：收据 `erp-ledger-kernel.json`，packId `0tTprnlfj0d13u9QNgnKOA`，v10，written 路径（`~/rehearsal/erp-ledger/.claude/skills/erp-ledger-discipline/SKILL.md`）真实存在；云端：19 个 cloud pack id 中 `cloud_agents_matched: 0` |
| A2 云侧在役 | fail（退出 1） | `matched: 0`，`agents: []` —— 云端目录没有 `packs-0ttprnlfj0d13u9qngnkoa-*` 的实例 |
| A3 本地真回合 | 未执行 | 需要 `LOCAL_TURN_CMD`（可执行入口）；且本地 MCP `fd-erp-ledger-mcp` 仍 `needs-key`，真回合前需发一把 key |
| A4 云侧真回合 + 账 | 未执行 | 需要 `WANXING_CALLER_KEY`；且依赖云端已部署该 pack |

结论：**502 恢复没有改变 A1/A2 的归因**——红点仍是「这个 pack 还没在万星部署过一次」，
不是公开面不稳定。A2 现在是「稳定地红」：目录可读、里面对不上这个 pack。

## 还差的两步（与前置审计相同，无新增缺口）

1. 在万星把 `0tTprnlfj0d13u9QNgnKOA`（ERP 账本内核能力包 v10）部署一次（deployer 通道；这一动作同时是 O1「一次声明即上线」的第一份证据）；
2. 发一把 `fd-erp-ledger-mcp` 的 key（本地与云端共用或各一把，收据里记指纹）。

两步都要 deployer / 网关的凭据（当前会话环境里没有），因此本轮只完成「恢复后重跑并落账」，不伪造通过。

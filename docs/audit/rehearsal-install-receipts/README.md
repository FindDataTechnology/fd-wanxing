# 演练本地安装收据

每条 = `facet install <packId> --base https://facet.finddatatech.cloud --project <dir> --json` 的原样输出（--json 结果，含 packId/version/written/mcp）。
探针 A1 用它判定"本地是否真有这个 pack"：要求 packId 匹配 **且** `written` 里的路径真实存在——只看收据里的 ok:true 不算。

已收：

- `erp-ledger-kernel.json`：ERP 账本内核能力包 v10（`0tTprnlfj0d13u9QNgnKOA`），装在 `~/rehearsal/erp-ledger`

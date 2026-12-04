# Tasks

## 1. 匿名配额绑定到不可重置的锚

- [x] 1.1 `services/wanxing-facade/chat.js`：匿名补贴桶键从 `anon:${vid}` 改为 `anon:${sha256(origin|ip)}`（同源同 IP 共享每日 3 分钟）。`anonRemainingFor`（`:170-174`）与 `visitorSub`（`:315`）同步改用该锚；`vid` 仍用于 token 签名/会话但不作配额键。验证：同 origin|IP 连续 mint 多次，`anonRemainingFor` 返回同一递减配额，不因新 vid 重置。
- [ ] 1.2 或采用方案 B：同 origin|IP 已有未过期 token 时复用之，不 mint 新 vid。验证：连续调 `/visitor-token` 返回同一 vid 或同一配额桶。（选方案 A，此条不做）

## 2. 诚实呈现

- [x] 2.1 匿名额度耗尽的提示须说明「本网络今日匿名额度已用完，登录可继续」，而非静默失败。验证：耗尽后前端可见该提示。

## 3. 验收

- [x] 3.1 单测红绿对照：先写「同源重复 mint 得到多个独立配额桶」的失败用例，再修到绿（共享同一桶）。
- [ ] 3.2 真机：同来源连调 `/visitor-token` N 次并各跑一轮，平台补贴用量不随 mint 次数线性增长；附证据（补贴账本查询）。（需部署后验证）

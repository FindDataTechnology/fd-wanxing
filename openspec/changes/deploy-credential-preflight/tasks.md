# Tasks

## 1. 预检模块（不接线也能先验收）

- [ ] 1.1 `services/wanxing-facade/` 新增预检模块：输入 `{harness, declaredHarnesses, model, credentialLane}`，输出 `{verdict, checks[], errorCode?, latency_ms}`；不读密钥、不铸键。
- [ ] 1.2 三项检查：声明集合、模型可解析、车道允许协议（ACP→`/v1/messages`，dsh→chat/completions）；车道优先读组元数据，元数据不可读时用服务键做单次有界探针。
- [ ] 1.3 总超时 10s（env 可调）、单次不重试；超时/连接失败 → `PREFLIGHT_UPSTREAM_UNREACHABLE`。
- [ ] 1.4 错误码与响应形状按 design D5；断言响应与事件不含密钥形状。

## 2. 接进部署路径

- [ ] 2.1 `selfservice.js` 的 `deployPackCore`：在 facet 部署调用之前执行预检；失败直接返回结构化错误，不写 bookkeeping、不铸键。
- [ ] 2.2 harness 缺省或 `dsh` 时整体跳过；对默认路径做调用序列对照，证明零新增上游调用。
- [ ] 2.3 `WANXING_DEPLOY_PREFLIGHT=0` 关闭开关；关闭时同样零新增调用。
- [ ] 2.4 通过时把 `preflight` 结论写进部署响应，并投 `deploy_preflight` 事件。

## 3. 测试

- [ ] 3.1 单测四条：车道不匹配、合法通过、超时、上游不可达；另加“默认 dsh 不走预检”。
- [ ] 3.2 断言拒绝时没有部署记录/铸键副作用。
- [ ] 3.3 测试真实跑过并贴输出。

## 4. 验收

- [ ] 4.1 用真实 ACP descriptor + 不允许 `/v1/messages` 的车道，证明部署阶段被拒、运行时不再出现该 403。
- [ ] 4.2 用合法车道部署一次，证明通过且首个回合可服务。
- [ ] 4.3 `openspec validate deploy-credential-preflight --strict` 通过。

## 5. 文档

- [ ] 5.1 部署一页纸补：预检检查项、错误码、关闭开关、证据字段。

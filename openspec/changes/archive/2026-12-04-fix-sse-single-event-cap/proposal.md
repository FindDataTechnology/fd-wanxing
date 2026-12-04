# Proposal

## Why

SSE 转发对**未终止**的累积有 4MiB 上限（`WANXING_SSE_BUFFER_MAX_BYTES`，超限断流并记 `outcome=error`），但**单个已终止事件**（以空行结尾）不受该上限约束：解析循环一见到边界就把整帧交给 `handleEvent`，且 `eventBytes` 随即扣减回 0。上游只要发一个 8MiB 的完整 `event:`，facade 就一次性把整帧留在内存并当作正常事件处理——单帧即可吃爆进程内存，且该回合仍记 `ok`（被计费）。

## What Changes

- 在解析循环里，对每个**已终止**事件单独检查 `Buffer.byteLength(event) > sseBufferMaxBytes`；超限时与未终止溢出同款处置：停止读取、丢弃该帧及后续、`outcome=error`、`reader.cancel()`、不收尾解析。复用同一 env/选项，不加新开关。
- 计费：该回合记 `outcome=error`，不计费（沿用现有 settle 路径）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无（实现细节收紧，spec 语义不变）。`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/a2a.js` SSE 解析循环。
- `scripts/test-wanxing-facade.mjs`：新增单帧超限用例。
- 影响：恶意/失控上游无法再以单帧撑爆 facade 内存；正常小帧行为不变。

**Non-goals**：不改未终止累积上限逻辑；不改前端透传；不引入新环境变量。

# Tasks: board-read-cache-yield

## 1. 实现

- [x] 1.1 `boardCacheMs` 选项（env `WANXING_BOARD_CACHE_MS`，默认 0 关闭）
- [x] 1.2 `computeBoard()` 抽出 + 每段让出事件循环（11 处）
- [x] 1.3 路由 single-flight + 短 TTL 缓存 + 错误处理
- [x] 1.4 新增缓存/single-flight 用例

## 2. 验证（2026-12-31 实测）

- [x] 2.1 test-fleet-observer 40/40 pass
- [x] 2.2 七套回归 60 pass 0 fail

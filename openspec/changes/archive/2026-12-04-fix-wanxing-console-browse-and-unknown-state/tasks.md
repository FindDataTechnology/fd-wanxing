# Tasks

## 1. 浏览面翻页

- [x] 1.1 `services/wanxing-facade/selfservice.js` 三处（`/my/packs`、`/catalog/packs`、`resolveEntries`）改用 `collectPackPages` 逐页读取；并补 `a2a.js` 的 total 缺失场景短页终止（否则无 `total` 的面上限反复读同一页）。验证：红——`scripts/test-wanxing-selfservice.mjs`「my/packs and catalog/packs see packs past the first page」`3 !== 7`、`scripts/test-wanxing-collections.mjs` 分享面 `p7` name `null`；绿——均通过（7/7 且实际请求了第 2+ 页）。
- [x] 1.2 `console.js` 部署列表去掉 `slice(0,200)`；`store.collectionListPublic` 去掉 `LIMIT 50` 静默截断，公开集合全量返回。验证：红——205 行只回 200；绿——`scripts/test-wanxing-console.mjs` 断言 205/205。

## 2. unknown 状态诚实

- [x] 2.1 `console.js` 部署富化：`paused` 初值改 `null`，快照缺行且 registry 不可达时保持 `visibility:null`/`paused:null`，不再默认「公开 + 运行中」。验证：红——205 行测试的 unknown 断言；绿——registry 全 503 时每行两字段皆 `null`。
- [x] 2.2 `FleetView.jsx` 可见性三态（私有/公开/未知）；暂停按钮 `paused==null` 时禁用并显示「未知」，点击不触发。验证：`wanxing-web/test/views.test.jsx`「unknown visibility and unknown pause state say so」先红（`visibilityLabel is not a function`）后绿；web 全量 167 tests 通过。

## 3. 验收

- [x] 3.1 单测：上述四文件红转绿；`test-wanxing-selfservice.mjs` 22、`test-wanxing-collections.mjs` 15、`test-wanxing-console.mjs` 10、web 167 全绿；回归 `test-wanxing-facade.mjs`+`test-wanxing-missions.mjs` 152 通过。
- [~] 3.2 线上集群（155 包 / 模拟 registry 不可达）未验：本轮明确不 build/不出片。进程级真 HTTP face + 真 SQLite 已覆盖；线上 155 场景需上集群后复跑同一 `/my/packs` 与断网探针。

实现提交：`af267b278ad3813e1057199f3d4891f32b238568`（origin/main）。

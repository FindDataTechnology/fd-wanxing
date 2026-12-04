# Tasks

## 1. 浏览面翻页

- [ ] 1.1 `services/wanxing-facade/selfservice.js`：`:383`（`/my/packs`）、`:429`（`/catalog/packs`）、`:337`（`resolveEntries`）改用 `collectPackPages`（复用 a2a 的翻页 helper）。验证：线上 155 个包全部可达；作者第 101+ 位的包在「我的 pack」出现。
- [ ] 1.2 `console.js` 的部署列表 `slice(0,200)` 与 `collectionListPublic(50)`：改为分页返回或去掉静默截断。验证：超过阈值的部署/集合可见或带分页信息。

## 2. unknown 状态诚实

- [ ] 2.1 `console.js:337`：registry 不可达/缺行时输出 `visibility:null`、`paused:null`（或 `enrichment:"unavailable"`），不再默认成公开+运行。验证：故障态下响应保留 unknown。
- [ ] 2.2 `FleetView.jsx:492` 可见性：三态渲染（私有/公开/**未知**）；`:556/560` 暂停按钮按 `paused` 三态：未知时禁用并标「未知」，不反向假定。验证：registry 不可达时卡片显示「未知」、暂停动作禁用。

## 3. 验收

- [ ] 3.1 单测/组件测：`/my/packs` 覆盖全部页；unknown 状态渲染「未知」而非「公开/运行中」。
- [ ] 3.2 真机：`GET /my/packs` 覆盖 155；模拟 registry 不可达时 FleetView 显示「未知」。附证据。

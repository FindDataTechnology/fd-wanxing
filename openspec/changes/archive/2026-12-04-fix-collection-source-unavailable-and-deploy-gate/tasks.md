# Tasks

## 1. 源不可达诚实

- [x] 1.1 `selfservice.js` 的 `resolveEntries`：browse 失败不再吞成空；返回 `groupUnavailable`（或每条 `enrichment:"unavailable"`），`/console/collections/:id` 与公开 `/collections/:id` 区分「源不可达」→ 503。验证：facet 抖动时返回 5xx/明确状态，不渲染「已下架」。
- [x] 1.2 `BundleView.jsx:17`：新增「目录暂不可达，请重试」独立状态，不与「不可见或已下架的 pack」混用。

## 2. 部署门诚实

- [x] 2.1 `BundleView.jsx:87`：token 存在但非 console 身份时，部署弹窗/点击得到可读说明（「此账号未开通部署权限」+ 开通入口），不发裸 401；或支持 chat-gate + creators 开通后放行。
- [x] 2.2 文案与实际部署权限一致（要么明确「需开通部署账号」，要么真支持访客部署）。

## 3. 验收

- [x] 3.1 红绿对照：facet browse 失败 → 修前渲染「已下架」、修后「暂不可达」；非 console token 点击 → 修前裸 401、修后可读说明。
- [~] 3.2 真机/沙箱：模拟 facet 不可达与非 console 账号，验证两类状态诚实。附证据。
  - 未跑真环境注入（不在共用资源上制造 facet 抖动）；已核实线上 console allowlist 仅 `admin@finddatatech.cloud,aloadtree@gmail.com,platform-test@findmail.com` 三个账号，stub facet browse 500 时两条读面均 503 并以单测红绿对照。

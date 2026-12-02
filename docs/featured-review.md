# 精选月度复核

萬星目录的「精选」是策展信号，不是永久头衔。每月复核一次，判据见下。

## 频率

每月一次（建议每月 2 日上午）。没有自动化定时器：长期无人值守的定时写操作
（改 featured）风险高于收益，因此保持人工触发，本页是可执行清单。

## 判据

`GET https://wanxing.finddatatech.cloud/api/wanxing/v1/agents?facets=1`

- `featured` 条目数保持在 **4–6**。
- 至少 3 个 featured 条目 `turns7d > 0` 或 `status == "serving"`。
- 单个 featured pack 的 agent 数不要过多（pack 级 featured 会一次带出它的全部 agent）。

## 操作

1. 取目录：`curl -s "https://wanxing.finddatatech.cloud/api/wanxing/v1/agents?facets=1"`
   （`?limit=100` 可取全量条目）。
2. 找出「零调用且非在役」的 featured 条目，记录其 `slug` 前缀里的 packId。
   私有/不可见的 pack 在 `services/wanxing-facade/curation-overrides.json` 里。
3. 用 admin 身份取消 featured（ego-browser 复用登录态，避免手工取 token）：

   ```js
   await page.evaluate(async (id) => {
     const r = await fetch(`/api/packs/${encodeURIComponent(id)}/curation`, {
       method: "PUT", credentials: "include",
       headers: { "Content-Type": "application/json" },
       body: JSON.stringify({ featured: false }),
     });
     return { status: r.status, body: await r.text() };
   }, packId);
   ```

   加精选同理，body 换成 `{ "featured": true }`；改私有 pack 走
   `curation-overrides.json` 的 `agents` 段（按 slug）。
4. 复核后 60 秒（facade 策展缓存 TTL）再拉一次目录，确认 `facets.featured` 落在
   4–6 且判据满足。

## 记录

把日期、改前/改后 featured 列表、调整理由追加到
`.scratch/overnight-edu-text-video/STATE.md` 的「精选复核」段（跨会话留痕即可）。

// 产出测量台要用的 CSS：从当前源码重新跑一遍 Tailwind，落成固定路径的单文件。
// 为什么不用 dist/：dist 是上次 release 的产物，可能落后于源码，量它会张冠李戴。
import { build } from "vite"
import fs from "node:fs"
import path from "node:path"

const here = path.dirname(new URL(import.meta.url).pathname)
const web = path.resolve(here, "../..")
const outDir = path.join(web, ".dsm/.cache/css")
const cfg = ["vite.config.ts", "vite.config.js", "vite.config.mjs"].map((f) => path.join(web, f)).find((f) => fs.existsSync(f))

await build({
  ...(cfg ? { configFile: cfg } : {}),
  root: web,
  logLevel: "warn",
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: { input: path.join(here, "entry.html") },
    cssMinify: false,
  },
})

// 出口目录结构是仓自己的事（assets/、static/css/、自定义 assetsDir 都见过），
// 所以按内容找而不是按路径约定找：递归收一个 css，多一个少一个都算错。
const found = []
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === ".dsm" || e.name === "node_modules") continue
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name.endsWith(".css")) found.push(p)
  }
}
walk(outDir)
if (found.length !== 1) throw new Error(`期望 1 个 CSS，实际 ${found.length} 个：${found.join(", ")}`)
fs.mkdirSync(path.join(web, ".dsm/.cache"), { recursive: true })
fs.copyFileSync(found[0], path.join(web, ".dsm/.cache/measure.css"))
console.log("measure.css", fs.statSync(path.join(web, ".dsm/.cache/measure.css")).size, "bytes")

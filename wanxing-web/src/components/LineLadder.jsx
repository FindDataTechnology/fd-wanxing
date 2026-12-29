// 寻数平台体系阶梯：三大平台支柱——壹座 Base、千面 FACET、万星 Constellation。
// 双字方章 + 名称；万星行标「当前站点」；每行都是通往该支柱官网产品页的链接。
// 方章是品牌记号，不翻译（站点为纯中文站）。Tide 与领域解决方案是入口，不再占阶梯行。
import { SiteMark } from "./SiteMark.jsx";

const LADDER = [
  { slug: "base", mark: "壹座", name: "壹座 Base" },
  { slug: "facet", mark: "千面", name: "千面 FACET" },
  { slug: "constellation", mark: "万星", name: "万星 Constellation" },
];

export function LineLadder() {
  return (
    <ul className="space-y-2">
      {LADDER.map(({ slug, mark, name }) => {
        const current = slug === "constellation";
        return (
          <li key={slug}>
            <a
              href={`https://www.finddatatech.cloud/zh/products/${slug}/`}
              target="_blank"
              rel="noopener noreferrer"
              className={`flex items-center gap-2.5 text-sm transition-colors ${
                current
                  ? "text-slate-900 dark:text-slate-100"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              }`}
            >
              <SiteMark chars={mark} size="sm" variant={current ? "seal" : "outline"} />
              <span>{name}</span>
              {current && (
                <span className="rounded-full border border-slate-300 px-2 py-px text-[11px] leading-4 text-slate-500 dark:border-slate-700 dark:text-slate-400">
                  当前站点
                </span>
              )}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
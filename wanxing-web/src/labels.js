// 标签人读字典（unify-wanxing-surface-language D6）
//
// 标签源头是 pack manifest（paas 侧），萬星只透传——本模块不改源数据，只在**渲染时**翻译，
// 因为它是「怎么对访客说」而不是「数据是什么」。生产侧改它会污染 registry 契约。
//
// 未命中一律原样返回（fail-open 到原文）：一个新标签不该因为字典没跟上就从页面上消失。

export const LABEL_DICT = {
  // 五条产品线的线标记
  wire: "柏讯",
  lex: "识律",
  facet: "谦面",
  yizuo: "壹座",
  wanxing: "萬星",
  constellation: "萬星",
  finddata: "寻数",
  // 内部治理标记
  "security-pending": "待安全复核",
  M2: "里程碑 2",
  // 已在生产目录里出现的英文标签
  copilot: "副驾",
  cluster: "集群",
  market: "市场",
  briefing: "简报",
  planner: "计划",
  Office: "办公文档",
  // 目录分类（facets 的 category）
  company: "寻数",
  research: "研究",
  daas: "DaaS",
  "doc-studio": "文档工坊",
  docs: "文档",
  legal: "法律",
};

// 目录分类的访客词表（polish-wanxing-first-visit D1）：冗余于 LABEL_DICT 是
// 有意的——tag 词表里 wire=柏讯 指产品线，分类词表里 wire 指这批 agent 的用途。
// 存量 category 值只在显示层映射，不改 facet 数据。未命中时归「其他」，不把
// 原始英文/slug 漏到页面上（spec: 未命中值不得原样露出）。
export const CATEGORY_LABELS = {
  wire: "投研",
  research: "研究",
  company: "企业接待",
  daas: "数据",
  "doc-studio": "文档工坊",
  docs: "文书",
  legal: "法律",
  guide: "导览",
  advisor: "顾问",
  consulting: "顾问",
  planning: "计划",
};

/** 目录分类 -> 人读中文。未知分类不 fail-open 到原文。 */
export function categoryLabel(category) {
  if (category == null || category === "") return "";
  return CATEGORY_LABELS[category] ?? "其他";
}

/** 标签 -> 人读文案。未命中原样返回。 */
export function label(tag) {
  if (tag == null) return "";
  return LABEL_DICT[tag] ?? String(tag);
}

/** 该标签是否被字典翻译过（用于决定要不要把原值挂到 title）。 */
export function isTranslated(tag) {
  return tag != null && Object.prototype.hasOwnProperty.call(LABEL_DICT, tag);
}

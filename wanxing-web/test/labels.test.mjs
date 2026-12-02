// labels 单测：已知枚举译出人读文案，未命中原样通过（D6 的 fail-open 判据）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { label, isTranslated, LABEL_DICT, categoryLabel, CATEGORY_LABELS } from "../src/labels.js";

test("已知内部枚举译成访客可读中文", () => {
  assert.equal(label("wire"), "柏讯");
  assert.equal(label("lex"), "识律");
  assert.equal(label("security-pending"), "待安全复核");
  assert.equal(label("M2"), "里程碑 2");
});

test("未命中原样返回，不吞掉", () => {
  assert.equal(label("some-new-tag"), "some-new-tag");
  assert.equal(label("xyzzy"), "xyzzy");
  assert.equal(label(""), "");
  assert.equal(label(undefined), "");
});

test("isTranslated 区分译过与没译过", () => {
  assert.equal(isTranslated("wire"), true);
  assert.equal(isTranslated("xyzzy"), false);
  assert.equal(isTranslated(undefined), false);
});

test("字典的每个值都不为空——字典里不该有空白条目", () => {
  for (const [k, v] of Object.entries(LABEL_DICT)) {
    assert.ok(typeof v === "string" && v.trim().length > 0, `字典条目 ${k} 的译文为空`);
  }
});

// polish-wanxing-first-visit D1：分类走独立的访客词表，线名不被改写。
test("分类值全部译成用途/领域中文", () => {
  assert.equal(categoryLabel("wire"), "投研");
  assert.equal(categoryLabel("legal"), "法律");
  assert.equal(categoryLabel("doc-studio"), "文档工坊");
  assert.equal(categoryLabel("guide"), "导览");
});

test("分类不 fail-open 到原始英文", () => {
  assert.equal(categoryLabel("brand-new-category"), "其他");
  assert.equal(categoryLabel(""), "");
  assert.equal(categoryLabel(undefined), "");
  for (const [k, v] of Object.entries(CATEGORY_LABELS)) {
    assert.ok(!/[a-z]/i.test(v), `分类 ${k} 的标签仍含英文：${v}`);
  }
});

test("产品线 tag 词表不被分类词表改写", () => {
  assert.equal(label("wire"), "柏讯", "tag 仍是线名");
  assert.equal(label("lex"), "识律");
});

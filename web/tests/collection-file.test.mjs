// P4 (v1.6.0): `.fgcoll` manifest contract — DOM-free node:test suite.
//   node --test web/tests/collection-file.test.mjs
//
// Pins the import strictness that keeps "no template is silently dropped" true
// and the exporter/parser pair that makes the export → import → export
// round-trip equal.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTION_FORMAT,
  COLLECTION_VERSION,
  COLLECTION_NAME_MAX,
  COLLECTION_MAX_BYTES,
  buildCollectionPayload,
  parseCollectionText,
} from "../collection-file.js";

const KNOWN = new Set([
  "classic-watermark-single-row",
  "minimal-frame-01",
  "film-strip-02",
]);
const doc = (patch = {}) => ({
  format: COLLECTION_FORMAT,
  version: COLLECTION_VERSION,
  name: "E2E Picks",
  templates: ["classic-watermark-single-row", "minimal-frame-01"],
  ...patch,
});
const parse = (text, known = KNOWN) => parseCollectionText(text, known);

describe(".fgcoll 导出契约", () => {
  test("导出固定 format/version/name/templates，且保持顺序", () => {
    const payload = buildCollectionPayload("E2E Picks", ["minimal-frame-01", "classic-watermark-single-row"]);
    assert.deepEqual(payload, {
      format: "framegeist-collection",
      version: 1,
      name: "E2E Picks",
      templates: ["minimal-frame-01", "classic-watermark-single-row"],
    });
  });

  test("导出只写 id 引用，不复制模板 JSON；重复 id 折叠且保留首次顺序", () => {
    const payload = buildCollectionPayload("X", ["a-1", "b-2", "a-1", 42, null]);
    assert.deepEqual(payload.templates, ["a-1", "b-2"]);
    assert.equal(payload.name, "X");
    assert.equal(JSON.stringify(payload).includes("meta"), false);
  });

  test("导出名称按集合上限截断，非字符串回退空串", () => {
    assert.equal(buildCollectionPayload("x".repeat(COLLECTION_NAME_MAX + 5), []).name.length, COLLECTION_NAME_MAX);
    assert.equal(buildCollectionPayload(null, []).name, "");
  });

  test("204 套模板的清单远小于导入上限", () => {
    const ids = Array.from({ length: 204 }, (_, i) => `template-${i}`);
    const bytes = Buffer.byteLength(JSON.stringify(buildCollectionPayload("Big", ids)));
    assert.ok(bytes < COLLECTION_MAX_BYTES, `${bytes} < ${COLLECTION_MAX_BYTES}`);
  });
});

describe(".fgcoll 导入：合法文件", () => {
  test("合法文件解析出名称与有序 id，并允许空集合", () => {
    const parsed = parse(JSON.stringify(doc()));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.collection, {
      name: "E2E Picks",
      templates: ["classic-watermark-single-row", "minimal-frame-01"],
    });
    assert.equal(parsed.duplicates, 0);

    const empty = parse(JSON.stringify(doc({ templates: [] })));
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.collection.templates, []);
  });

  test("忽略 BOM 与未知扩展字段（向后兼容）", () => {
    const body = JSON.stringify({ ...doc({ future: { dot: 1 } }), extra: true });
    assert.equal(parse("\uFEFF" + body).ok, true);
  });

  test("重复 id 去重但不改变顺序，并报告 duplicates", () => {
    const parsed = parse(JSON.stringify(doc({
      templates: ["minimal-frame-01", "classic-watermark-single-row", "minimal-frame-01"],
    })));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.collection.templates, ["minimal-frame-01", "classic-watermark-single-row"]);
    assert.equal(parsed.duplicates, 1);
  });

  test("名称两端空白被裁剪", () => {
    const parsed = parse(JSON.stringify(doc({ name: "  Trimmed  " })));
    assert.equal(parsed.collection.name, "Trimmed");
  });

  test("knownIds 也接受数组，且不修改输入顺序", () => {
    const parsed = parseCollectionText(JSON.stringify(doc()), [...KNOWN]);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.collection.templates, ["classic-watermark-single-row", "minimal-frame-01"]);
  });

  test("导出 → 解析 → 再导出完全等价", () => {
    const first = buildCollectionPayload("往返", ["film-strip-02", "classic-watermark-single-row"]);
    const parsed = parse(JSON.stringify(first));
    assert.equal(parsed.ok, true);
    const second = buildCollectionPayload(parsed.collection.name, parsed.collection.templates);
    assert.deepEqual(second, first);
  });
});

describe(".fgcoll 导入：拒绝非法文件", () => {
  test("空文本 / 非法 JSON / 非对象根节点", () => {
    assert.equal(parse("").code, "badJson");
    assert.equal(parse("   \n").code, "badJson");
    assert.equal(parse("{ not json").code, "badJson");
    assert.equal(parse("[]").code, "wrongFormat");
    assert.equal(parse("null").code, "wrongFormat");
    assert.equal(parse("42").code, "wrongFormat");
  });

  test("其它格式（含 .fgt 模板 JSON）被明确拒绝", () => {
    const fgt = { meta: { id: "x-1", name: "X" }, layers: [] };
    const r = parse(JSON.stringify(fgt));
    assert.equal(r.ok, false);
    assert.equal(r.code, "wrongFormat");
    assert.equal(r.format, "");
  });

  test("format 不匹配返回实际值用于报错", () => {
    const r = parse(JSON.stringify(doc({ format: "framegeist-template" })));
    assert.equal(r.code, "wrongFormat");
    assert.equal(r.format, "framegeist-template");
  });

  test("version 必须精确为 1（缺省 / 2 / 字符串均拒绝）", () => {
    for (const version of [undefined, 2, "1", null]) {
      const body = doc();
      if (version === undefined) delete body.version;
      else body.version = version;
      const r = parse(JSON.stringify(body));
      assert.equal(r.code, "unsupportedVersion", String(version));
      assert.equal(r.version, version);
    }
  });

  test("name 缺失 / 空 / 非字符串 / 超长均拒绝", () => {
    for (const name of [undefined, "", "   ", 42, null, "x".repeat(COLLECTION_NAME_MAX + 1)]) {
      const body = doc();
      if (name === undefined) delete body.name;
      else body.name = name;
      assert.equal(parse(JSON.stringify(body)).code, "invalidName", String(name));
    }
  });

  test("templates 不是数组时拒绝", () => {
    for (const templates of [undefined, null, "", {}, "a,b"]) {
      const body = doc();
      if (templates === undefined) delete body.templates;
      else body.templates = templates;
      assert.equal(parse(JSON.stringify(body)).code, "invalidTemplates", String(templates));
    }
  });

  test("非法模板 id（非字符串 / 大写 / 路径 / 空白 / 超长）逐个报错", () => {
    const bad = [42, null, "Upper-Case", "../../etc", "has space", "a".repeat(65), ""];
    for (const id of bad) {
      const r = parse(JSON.stringify(doc({ templates: ["minimal-frame-01", id] })));
      assert.equal(r.ok, false, String(id));
      assert.equal(r.code, "invalidTemplateId");
      assert.equal(r.index, 1);
      assert.equal(r.id, typeof id === "string" ? id : null);
    }
  });

  test("本机不存在的模板 id 整单拒绝，并列出全部缺失项", () => {
    const r = parse(JSON.stringify(doc({
      templates: ["minimal-frame-01", "not-here", "classic-watermark-single-row", "also-missing", "not-here"],
    })));
    assert.equal(r.ok, false);
    assert.equal(r.code, "unknownTemplates");
    assert.deepEqual(r.ids, ["not-here", "also-missing"]);
  });

  test("非法项不会静默丢弃：合法 + 非法混合时整单失败", () => {
    for (const bad of [42, "Bad-Id", "missing-template"]) {
      const r = parse(JSON.stringify(doc({ templates: ["minimal-frame-01", bad] })));
      assert.equal(r.ok, false, String(bad));
    }
    // Nothing was created because the parser returns a failure, not a subset.
    assert.equal("collection" in parse(JSON.stringify(doc({ templates: ["minimal-frame-01", 42] }))), false);
  });
});

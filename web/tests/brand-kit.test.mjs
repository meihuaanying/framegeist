// P5 brand kit: priority matrix + data migration (DOM-free, node:test).
//   node --test web/tests/brand-kit.test.mjs
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  BRAND_KITS_KEY,
  MAX_BRAND_KITS,
  WATERMARK_LAYER_ID,
  migrateKits,
  migrateSettings,
  normalizeKit,
  normalizeTextDefaults,
  buildWatermarkContent,
  watermarkLayer,
  resolveBrandSlot,
  applyBrandKit,
  chooseBrandKit,
  kitLogoStoreKey,
  kitAsset,
} from "../brand-kit.js";

const kit = (patch = {}) => normalizeKit({
  id: "bk-studio",
  name: "Studio",
  ...patch,
});

const template = (layers = [], extra = {}) => ({
  meta: { id: "t", name: "T", version: "1.0.0", minEngineVersion: "1.0.0", author: "a", license: "CC0-1.0", category: "minimal" },
  canvas: { mode: "extend" },
  layers,
  ...extra,
});

const brandLayer = () => ({ type: "image", id: "brandmark", anchor: "bottom-left", asset: "@builtin/brand/{exif.brand_slug}", size: { height: 0.06 }, tint: "auto" });
const watermarkTemplateLayer = () => ({ type: "text", id: "watermark-line", anchor: "bottom-right", z: 3, font: { family: ["Inter"], size: 0.02, color: "#FFFFFF" }, content: [{ expr: "'old'" }] });

/* --------------------------------------------------------------- data model */

describe("品牌包数据模型与旧数据迁移", () => {
  test("normalizeKit 补全缺省字段并把非法值归位", () => {
    const k = normalizeKit({ id: "bk-x", name: "  Studio  ", watermark: { enabled: true, text: "©", position: "left-ish", opacity: 9, color: "red" } });
    assert.equal(k.id, "bk-x");
    assert.equal(k.name, "Studio");
    assert.equal(k.watermark.position, "bottom-right", "非法位置回退默认");
    assert.equal(k.watermark.opacity, 1, "不透明度夹到 [0.2,1]");
    assert.equal(k.watermark.color, "auto", "非 hex/auto 回退 auto");
    assert.equal(k.logo, false);
    assert.deepEqual(k.textDefaults, { fontFamily: "", textColor: "", useColor: false });
  });

  test("normalizeKit 拒绝危险 id，并从模板引用里保留合法 id", () => {
    assert.match(normalizeKit({ id: "../../etc" }).id, /^bk-/);
    assert.equal(normalizeKit({ id: "bad" }, { id: "bk-ok" }).id, "bk-ok");
    assert.equal(kitAsset("bk-studio"), "@user/brand-kit/bk-studio");
    assert.equal(kitLogoStoreKey("bk-studio"), "brandkit:bk-studio");
  });

  test("migrateKits 兼容 null / 数组 / envelope / 旧对象映射并去重", () => {
    assert.deepEqual(migrateKits(null), []);
    assert.equal(migrateKits([{ id: "bk-a", name: "A" }])[0].id, "bk-a");
    assert.equal(migrateKits({ version: 1, kits: [{ id: "bk-b", name: "B" }] })[0].name, "B");
    const legacy = migrateKits({ "bk-old": { name: "Old", watermark: { enabled: true, text: "hi" } } });
    assert.equal(legacy[0].id, "bk-old", "旧对象映射的 key 变成 id");
    assert.equal(legacy[0].watermark.text, "hi");
    const duped = migrateKits([{ id: "bk-a" }, { id: "bk-a" }, { id: "bk-c" }]);
    assert.deepEqual(duped.map((k) => k.id), ["bk-a", "bk-c"]);
    const capped = migrateKits(Array.from({ length: MAX_BRAND_KITS + 5 }, (_, i) => ({ id: `bk-${i}`, name: `K${i}` })));
    assert.equal(capped.length, MAX_BRAND_KITS);
    assert.deepEqual(migrateKits(42), []);
  });

  test("migrateSettings 给旧导出预设补 brandKitId，非法引用清空", () => {
    const s = migrateSettings({ exportPresets: [{ id: "p1", name: "P1" }, { id: "p2", brandKitId: "bk-ok" }, { id: "p3", brandKitId: "../../evil" }] });
    assert.equal(s.activeBrandKit, "");
    assert.equal(s.exportPresets[0].brandKitId, "");
    assert.equal(s.exportPresets[1].brandKitId, "bk-ok");
    assert.equal(s.exportPresets[2].brandKitId, "");
    assert.equal(migrateSettings(null).activeBrandKit, "");
    assert.deepEqual(migrateSettings(null).exportPresets, []);
  });

  test("normalizeTextDefaults：useColor 必须有合法颜色", () => {
    assert.deepEqual(normalizeTextDefaults({ useColor: true }), { fontFamily: "", textColor: "", useColor: false });
    assert.deepEqual(normalizeTextDefaults({ useColor: true, textColor: "#112233" }), { fontFamily: "", textColor: "#112233", useColor: true });
  });

  test("品牌包 key 常量固定（迁移契约）", () => {
    assert.equal(BRAND_KITS_KEY, "fg-brand-kits-v1");
  });
});

/* ---------------------------------------------------------- watermark copy */

describe("水印文案 → 引擎表达式", () => {
  test("纯文本编译成单引号字面量", () => {
    assert.deepEqual(buildWatermarkContent("© Studio"), [{ expr: "'© Studio'", fallback: "© Studio" }]);
  });

  test("{year} 在应用时替换为当前年份", () => {
    const content = buildWatermarkContent("© {year} Studio", { year: 2031 });
    assert.equal(content[0].expr, "'© 2031 Studio'");
  });

  test("白名单占位符 → fmt(…, exif)，未知占位符剔除", () => {
    const content = buildWatermarkContent("{make} {model} {lens} {nonsense}", { year: 2031 });
    assert.equal(content[0].expr, "fmt('{make} {model} {lens} ', exif)");
    assert.equal(content[0].fallback, "", "缺 EXIF 时不把 {model} 原样显示给用户");
  });

  test("引号/反斜杠/换行被安全改写（沙箱拒绝这些字符）", () => {
    const content = buildWatermarkContent("O'Brien\\Studio\n2026");
    assert.equal(content[0].expr.includes("\\"), false);
    assert.equal(content[0].expr.includes("\n"), false);
    assert.equal(content[0].expr.includes("O’Brien/Studio 2026"), true);
  });

  test("空白文案不产生水印层", () => {
    assert.equal(buildWatermarkContent("   "), null);
    assert.equal(watermarkLayer({ watermark: { enabled: true, text: "" } }), null);
    assert.equal(watermarkLayer({ id: "bk-a", watermark: { enabled: false, text: "x" } }), null);
  });

  test("水印层几何：位置决定锚点/对齐/偏移方向，颜色只接受 auto 或 hex", () => {
    const br = watermarkLayer(kit({ watermark: { enabled: true, text: "©", position: "bottom-right", color: "#00FF00", opacity: 0.7 } }), { year: 2031 });
    assert.equal(br.id, WATERMARK_LAYER_ID);
    assert.equal(br.anchor, "bottom-right");
    assert.equal(br.align, "right");
    assert.ok(br.offset.x < 0 && br.offset.y < 0);
    assert.equal(br.font.color, "#00FF00");
    assert.equal(br.opacity, 0.7);
    const tl = watermarkLayer(kit({ watermark: { enabled: true, text: "©", position: "top-left", color: "auto" } }));
    assert.equal(tl.anchor, "top-left");
    assert.equal(tl.align, "left");
    assert.ok(tl.offset.x > 0 && tl.offset.y > 0);
    assert.equal(tl.font.color, "auto", "auto 交给引擎按背景自动取黑白");
  });
});

/* --------------------------------------------------------- priority matrix */

describe("优先级矩阵：Logo", () => {
  test("品牌包 Logo 覆盖模板徽标（showLogo 默认开）", () => {
    const r = resolveBrandSlot({ kit: kit({ logo: true }), template: template([brandLayer()]), settings: { showLogo: true } });
    assert.equal(r.logo.source, "kit");
    assert.equal(r.logo.asset, "@user/brand-kit/bk-studio");
    assert.deepEqual(r.logo.layerIds, ["brandmark"]);
  });

  test("showLogo:false 压过品牌包 Logo（硬开关）", () => {
    const r = resolveBrandSlot({ kit: kit({ logo: true }), template: template([brandLayer()]), settings: { showLogo: false } });
    assert.equal(r.logo.source, "disabled");
    assert.equal(r.logo.asset, "");
    const applied = applyBrandKit(template([brandLayer()]), r);
    assert.equal(applied.layers[0].asset, "@builtin/brand/{exif.brand_slug}", "关闭时不得改动模板 Logo");
  });

  test("品牌包无 Logo 时模板 Logo 原样保留", () => {
    const r = resolveBrandSlot({ kit: kit({ logo: false }), template: template([brandLayer()]), settings: {} });
    assert.equal(r.logo.source, "template");
    assert.deepEqual(r.logo.layerIds, ["brandmark"]);
  });

  test("既无品牌包也无模板徽标 → none", () => {
    const r = resolveBrandSlot({ kit: kit(), template: template([]), settings: {} });
    assert.equal(r.logo.source, "none");
  });
});

describe("优先级矩阵：水印（品牌包覆盖模板）", () => {
  test("品牌包水印启用时覆盖模板水印层", () => {
    const r = resolveBrandSlot({ kit: kit({ watermark: { enabled: true, text: "© Studio", position: "bottom-right" } }), template: template([watermarkTemplateLayer()]), settings: {} });
    assert.equal(r.watermark.source, "kit");
    assert.deepEqual(r.watermark.replaces, ["watermark-line"]);
    assert.equal(r.watermark.layer.id, WATERMARK_LAYER_ID);
  });

  test("品牌包水印关闭/空白时保留模板水印", () => {
    const off = resolveBrandSlot({ kit: kit({ watermark: { enabled: false, text: "x" } }), template: template([watermarkTemplateLayer()]), settings: {} });
    assert.equal(off.watermark.source, "template");
    assert.deepEqual(off.watermark.replaces, []);
    const blank = resolveBrandSlot({ kit: kit({ watermark: { enabled: true, text: "  " } }), template: template([watermarkTemplateLayer()]), settings: {} });
    assert.equal(blank.watermark.source, "template");
  });

  test("品牌包水印与模板水印同时存在时输出只有品牌包那一层", () => {
    const r = resolveBrandSlot({ kit: kit({ watermark: { enabled: true, text: "© Studio" } }), template: template([watermarkTemplateLayer(), brandLayer()]), settings: {} });
    const out = applyBrandKit(template([watermarkTemplateLayer(), brandLayer()]), r);
    const ids = out.layers.map((l) => l.id);
    assert.equal(ids.includes("watermark-line"), false);
    assert.equal(ids.filter((id) => id === WATERMARK_LAYER_ID).length, 1);
    assert.equal(ids.includes("brandmark"), true, "其它图层不受影响");
  });

  test("应用后模板不再携带 brandKit（引擎 deny_unknown_fields）", () => {
    const t = template([], { brandKit: { id: "bk-studio", watermark: { enabled: true, text: "x" } } });
    const out = applyBrandKit(t, resolveBrandSlot({ kit: kit(), template: t, settings: {} }));
    assert.equal("brandKit" in out, false);
  });
});

describe("优先级矩阵：文本默认值与品牌包选择", () => {
  test("textDefaults 规范化后可用于填空（用户显式 tweak 仍在其上层，由 loadOverrides 合并）", () => {
    const r = resolveBrandSlot({ kit: kit({ textDefaults: { fontFamily: "Inter", textColor: "#123456", useColor: true } }), template: template([]), settings: {} });
    assert.deepEqual(r.textDefaults, { fontFamily: "Inter", textColor: "#123456", useColor: true });
  });

  test("chooseBrandKit：显式激活 > 模板引用（本地命中）> 模板内嵌快照 > 无", () => {
    const active = kit({ id: "bk-active" });
    const linked = kit({ id: "bk-linked", name: "Linked" });
    const t = template([], { brandKit: { id: "bk-linked", watermark: { enabled: true, text: "embedded" } } });
    assert.equal(chooseBrandKit({ activeKit: active, template: t, kits: [linked] }).id, "bk-active");
    assert.equal(chooseBrandKit({ activeKit: null, template: t, kits: [linked] }).id, "bk-linked");
    const embedded = chooseBrandKit({ activeKit: null, template: t, kits: [] });
    assert.equal(embedded.id, "bk-linked");
    assert.equal(embedded.logo, false, "内嵌快照不带 Logo 字节");
    assert.equal(embedded.watermark.text, "embedded");
    assert.equal(chooseBrandKit({ activeKit: null, template: template([]), kits: [] }), null);
  });
});

describe("applyBrandKit：渲染前改写", () => {
  test("替换 Logo 资源并去掉徽标 tint，其它图片层不动", () => {
    const other = { type: "image", id: "deco", anchor: "top-left", asset: "assets/pattern.png" };
    const t = template([brandLayer(), other]);
    const r = resolveBrandSlot({ kit: kit({ logo: true }), template: t, settings: {} });
    const out = applyBrandKit(t, r);
    assert.equal(out.layers[0].asset, "@user/brand-kit/bk-studio");
    assert.equal("tint" in out.layers[0], false);
    assert.equal(out.layers[1].asset, "assets/pattern.png");
  });

  test("组内徽标同样被品牌包覆盖", () => {
    const t = template([{ type: "group", id: "g", anchor: "bottom-left", children: [brandLayer()] }]);
    const r = resolveBrandSlot({ kit: kit({ logo: true }), template: t, settings: {} });
    const out = applyBrandKit(t, r);
    assert.equal(out.layers[0].children[0].asset, "@user/brand-kit/bk-studio");
  });

  test("幂等：重复应用不会叠加水印层", () => {
    const build = () => {
      const t = template([watermarkTemplateLayer()]);
      const r = resolveBrandSlot({ kit: kit({ watermark: { enabled: true, text: "©" } }), template: t, settings: {} });
      return applyBrandKit(t, r);
    };
    const once = build();
    const twice = applyBrandKit(once, resolveBrandSlot({ kit: kit({ watermark: { enabled: true, text: "©" } }), template: once, settings: {} }));
    assert.equal(twice.layers.filter((l) => l.id === WATERMARK_LAYER_ID).length, 1);
  });
});

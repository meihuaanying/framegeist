// P2 (night8b): contract tests for the four web-side behaviours the import
// limit / dual-write / export-cancel / path-validation fixes stand on. Runs
// with the same suite as night7:  node --test "web/tests/*.test.mjs"
//   - import limits  → web/batch-core.js  validateImport (boundary pins)
//   - localStorage   → web/editor.js is DOM-bound (top-level window/document
//     listeners, editor.js:89-90), so its cache+throttle pipeline is replayed
//     here against the same createThrottledWrite primitive editor.js uses
//   - export cancel  → web/app.js exportBatch wiring is DOM-bound; the
//     cancellation semantics are pinned on batch-core.js runBatch (what the
//     button's batchAbort flag drives)
//   - path check     → tools/serve.mjs safeJoin (separator-aware containment,
//     the old `startsWith(ROOT)` sibling-prefix bug)
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve as resolveSafe } from "node:path";
import { safeJoin } from "../../tools/serve.mjs";
import {
  IMPORT_LIMITS,
  validateImport,
  runBatch,
  createThrottledWrite,
} from "../batch-core.js";

const MB = 1024 * 1024;
const f = (size, name = "p.jpg") => ({ name, size });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------- FG-⑨ import preflight: boundary pins */

describe("导入上限：边界与脏 existing（night8b 补充）", () => {
  test("恰好 64 张（=maxFiles）通过，且字节汇总正确", () => {
    const files = Array.from({ length: IMPORT_LIMITS.maxFiles }, (_, i) => f(i + 1));
    const v = validateImport(files);
    assert.equal(v.ok, true, "64 张恰好到达上限，必须放行");
    assert.equal(v.count, 64);
    assert.equal(v.bytes, (1 + 64) * 64 / 2);
  });

  test("字节恰好到达 maxTotalBytes 放行；+1 字节即 tooLarge 且 max 透传", () => {
    const cap = IMPORT_LIMITS.maxTotalBytes;
    assert.equal(validateImport([f(cap)]).ok, true, "512MB 整必须放行");
    const v = validateImport([f(cap + 1)]);
    assert.equal(v.ok, false);
    assert.equal(v.code, "tooLarge");
    assert.equal(v.max, cap);
  });

  test("append 模式求和边界：62 已有 + 2 新 = 64 放行，+1 张即 tooMany", () => {
    const existing = { count: 62, bytes: 10 };
    const two = validateImport([f(1), f(2)], IMPORT_LIMITS, existing);
    assert.equal(two.ok, true, "62+2 恰好 64，必须放行");
    const three = validateImport([f(1), f(2), f(3)], IMPORT_LIMITS, existing);
    assert.equal(three.ok, false);
    assert.equal(three.code, "tooMany");
    assert.equal(three.count, 65);
  });

  test("脏 existing 计数（null/NaN/负数）按 0 处理，不虚报超限", () => {
    for (const bad of [null, { count: NaN, bytes: NaN }, { count: -9, bytes: -9 }]) {
      const v = validateImport([f(1)], IMPORT_LIMITS, bad);
      assert.equal(v.ok, true, `existing=${JSON.stringify(bad)} 不得误判超限`);
      assert.equal(v.count, 1);
    }
  });
});

/* ------------------ FG-⑦ dual-write: editor.js cache+throttle pipeline */
/* editor.js wiring under test (replayed because editor.js is DOM-bound):
   const persistEdits = createThrottledWrite(
     (store) => localStorage.setItem(LS_TPLEDITS, JSON.stringify(store)), 200);
   const saveEdits = (store) => { editStoreCache = store; persistEdits(store); } */

describe("localStorage 双写：内存缓存立即可见 + 200ms 尾沿物理写", () => {
  // Mirrors editor.js:68-87 (loadEdits cache + persistEdits throttle).
  function makeEditorPipeline(waitMs) {
    const writes = [];
    const persist = createThrottledWrite(
      (s) => writes.push(JSON.parse(JSON.stringify(s))),
      waitMs,
    );
    let cache = null;
    const loadEdits = () => cache ?? (cache = {});
    const saveEdits = (s) => { cache = s; persist(s); };
    return { writes, loadEdits, saveEdits, persist };
  }

  test("拖拽式高频 save：缓存每步立即最新，物理写恰 1 次且为终态", async () => {
    const pipe = makeEditorPipeline(200);
    for (let i = 0; i < 30; i++) {
      pipe.saveEdits({ move: i });
      assert.deepEqual(pipe.loadEdits(), { move: i },
        `第 ${i} 步内存缓存必须立即可见（不等物理写）`);
    }
    assert.equal(pipe.writes.length, 0, "窗口内不得有任何物理写（60-120Hz → 0 次）");
    await sleep(260);
    assert.equal(pipe.writes.length, 1, "30 次 save 合并为 1 次物理写");
    assert.deepEqual(pipe.writes[0], { move: 29 }, "物理写的是终态，不是中间帧");
  });

  test("EDIT_PERSIST_MS=200：物理写速率 ≤5 次/秒（night7 量级契约，按实际墙钟断言）", async () => {
    let writes = 0;
    const persist = createThrottledWrite(() => writes++, 200);
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) { persist({ i }); await sleep(20); }
    await sleep(80);
    const elapsed = performance.now() - t0;
    // 尾沿节流：每 200ms 窗口至多 1 次写 + 收尾的那一次。sleep 抖动会拉长
    // 墙钟时长（并行夜班的机器负载下 20ms 可能飘到 40ms），所以按实际
    // elapsed 折算上限，而不是写死理想时长。
    assert.ok(writes <= Math.floor(elapsed / 200) + 1,
      `写速率超契约：${writes} 次 / ${Math.round(elapsed)}ms（上限 ${Math.floor(elapsed / 200) + 1}）`);
    assert.ok(writes >= 1, "突发期间至少落盘过一次");
  });

  test("pagehide 连续 flush 幂等：第二次 flush 不再产生写", () => {
    const pipe = makeEditorPipeline(5000);
    pipe.saveEdits({ drag: "end" });
    assert.equal(pipe.persist.flush(), true);
    assert.equal(pipe.persist.flush(), false, "无 pending 时 flush 是空操作");
    assert.equal(pipe.writes.length, 1);
  });

  test("cancel 丢弃 pending 后管线复活：再次 save 照常节流写入", async () => {
    const pipe = makeEditorPipeline(40);
    pipe.saveEdits({ v: "dropped" });
    pipe.persist.cancel();
    await sleep(80);
    assert.equal(pipe.writes.length, 0, "被丢弃的 payload 永不落盘");
    pipe.saveEdits({ v: "revived" });
    await sleep(80);
    assert.deepEqual(pipe.writes, [{ v: "revived" }], "取消后新 save 恢复正常写入");
  });
});

/* --------------------------- FG-⑥ export cancel: runBatch stop semantics */

describe("导出取消：runBatch 的 batchAbort 接线语义", () => {
  test("取消标志在首张前已置位：runOne 零调用，done=0 且 cancelled=true", async () => {
    let ran = 0;
    const res = await runBatch([1, 2, 3], async () => { ran++; return true; }, {
      shouldStop: () => true,
      yieldFn: async () => {},
    });
    assert.equal(ran, 0, "取消按钮先行：一张也不渲染");
    assert.equal(res.cancelled, true);
    assert.equal(res.done, 0);
    assert.equal(res.ok, 0);
  });

  test("取消发生在张间让出窗口：已完成张保留，剩余张不渲染", async () => {
    const ran = [];
    let abort = false;
    const res = await runBatch([1, 2, 3, 4], async (n) => { ran.push(n); return true; }, {
      yieldFn: async () => { abort = true; }, // 模拟 180ms 让出期内点击取消按钮
      shouldStop: () => abort,
    });
    assert.deepEqual(ran, [1], "只完成点击前已渲染的那一张");
    assert.equal(res.cancelled, true);
    assert.equal(res.done, 1);
    assert.equal(res.ok, 1);
    assert.equal(res.total, 4, "total 恒为原始批量大小");
  });

  test("单张失败后取消：错误照记，下一张前中止，cancelled 不被错误吞掉", async () => {
    let abort = false;
    const res = await runBatch([1, 2, 3], async (n) => {
      if (n === 1) throw new Error("wasm boom");
      return true;
    }, {
      yieldFn: async () => { abort = true; }, // 用户看到逐张 toast 后点击取消
      shouldStop: () => abort,
    });
    assert.equal(res.errors.length, 1);
    assert.equal(res.cancelled, true);
    assert.equal(res.done, 1);
    assert.equal(res.ok, 0);
  });

  test("取消路径无计数污染：skipped=0、errors=[]（finishBatchProgress 只认 cancelled/ok）", async () => {
    let n = 0;
    const res = await runBatch([1, 2, 3, 4], async () => true, {
      shouldStop: () => ++n > 2,
      yieldFn: async () => {},
    });
    assert.equal(res.cancelled, true);
    assert.equal(res.skipped, 0, "取消不得伪造 skip 计数");
    assert.deepEqual(res.errors, []);
    assert.equal(res.ok, 2);
  });
});

/* --------------------- FG-⑧ path check: separator-aware safeJoin pins */

describe("路径校验：safeJoin 分隔符感知（startsWith 无分隔符缺陷的补充钉）", () => {
  const root = process.platform === "win32" ? "D:\\fg-night8b-root\\web" : "/tmp/fg-night8b-root/web";

  test("双层逃逸与裸父目录（当前平台分隔符形态）一律拒绝", () => {
    const up = process.platform === "win32" ? "\\" : "/";
    assert.equal(safeJoin(root, `..${up}..${up}outside.txt`), null, "双层逃逸必须拒绝");
    assert.equal(safeJoin(root, `..${up}`), null, "裸父目录必须拒绝");
  });

  test("嵌套子目录下的兄弟前缀逃逸：a/b/../../../sib-evil/x.txt → null", () => {
    assert.equal(safeJoin(root, "a/b/../../../sib-evil/x.txt"), null,
      "从二级子目录连续回退同样不能逃出 root");
  });

  test("反斜杠相对路径（仅 win32）：..\\sib-evil\\x.txt → null",
    { skip: process.platform !== "win32" },
    () => {
      assert.equal(safeJoin(root, "..\\sib-evil\\x.txt"), null,
        "resolve 把反斜杠当分隔符，逃逸必须被 ..${sep} 分支拦下");
    });

  test("分隔符感知不误杀合法 ..foo 名；root 自身放行（文件层负责 404）", () => {
    assert.equal(safeJoin(root, "..foo/bar.txt"), resolveSafe(root, "..foo/bar.txt"),
      "..foo 是合法文件名，不得被 .. 前缀误杀");
    assert.equal(safeJoin(root, ""), resolveSafe(root, ""), "空 rel 落在 root 本身：路径层放行");
    assert.equal(safeJoin(root, "."), resolveSafe(root, "."));
  });
});

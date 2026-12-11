// P2 (night7): minimal node --test suite for the pure batch/import helpers in
// web/batch-core.js (no DOM, no localStorage, no wasm needed).
//   node --test web/tests/
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { IMPORT_LIMITS, validateImport, runBatch, createThrottledWrite } from "../batch-core.js";

const MB = 1024 * 1024;
const f = (size, name = "p.jpg") => ({ name, size });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------- FG-⑨ import preflight */

describe("validateImport (导入前置校验)", () => {
  test("上限内：返回 ok 且汇总张数/字节", () => {
    const v = validateImport([f(10), f(20), f(70)]);
    assert.equal(v.ok, true);
    assert.equal(v.count, 3);
    assert.equal(v.bytes, 100);
  });

  test("张数超限：立即拒绝 tooMany（不读任何字节）", () => {
    const files = Array.from({ length: IMPORT_LIMITS.maxFiles + 1 }, () => f(1));
    const v = validateImport(files);
    assert.equal(v.ok, false);
    assert.equal(v.code, "tooMany");
    assert.equal(v.max, 64);
    assert.equal(v.count, 65);
  });

  test("总字节超限：立即拒绝 tooLarge（50×30MB 场景）", () => {
    const files = Array.from({ length: 50 }, () => f(30 * MB));
    const v = validateImport(files);
    assert.equal(v.ok, false);
    assert.equal(v.code, "tooLarge");
    assert.equal(v.bytes, 1500 * MB);
    assert.equal(v.max, IMPORT_LIMITS.maxTotalBytes);
  });

  test("append 模式：已有照片的张数与字节一并计入上限", () => {
    const files = [f(1), f(1), f(1)];
    const okV = validateImport(files, IMPORT_LIMITS, { count: 61, bytes: 100 });
    assert.equal(okV.ok, true);
    assert.equal(okV.count, 64);
    const badV = validateImport(files, IMPORT_LIMITS, { count: 62, bytes: 100 });
    assert.equal(badV.ok, false);
    assert.equal(badV.code, "tooMany");
    const bigV = validateImport([f(20 * MB)], IMPORT_LIMITS, { count: 1, bytes: 500 * MB });
    assert.equal(bigV.ok, false);
    assert.equal(bigV.code, "tooLarge");
  });

  test("自定义上限可配置（可配置常量契约）", () => {
    const v = validateImport([f(100), f(100)], { maxFiles: 2, maxTotalBytes: 150 });
    assert.equal(v.ok, false);
    assert.equal(v.code, "tooLarge");
    assert.equal(validateImport([f(100), f(100)], { maxFiles: 2, maxTotalBytes: 200 }).ok, true);
  });

  test("脏输入不抛错：非数组 / 缺 size / 负数", () => {
    assert.equal(validateImport(null).ok, true);
    assert.equal(validateImport(undefined).count, 0);
    const v = validateImport([f(-5), { name: "x" }, null]);
    assert.equal(v.ok, true);
    assert.equal(v.bytes, 0);
  });

  test("IMPORT_LIMITS 冻结，防止运行时被改写", () => {
    assert.equal(Object.isFrozen(IMPORT_LIMITS), true);
    assert.throws(() => { "use strict"; IMPORT_LIMITS.maxFiles = 9999; }, TypeError);
  });
});

/* ---------------------------------------------- FG-⑦ throttled persist */

describe("createThrottledWrite (节流写入)", () => {
  test("窗口内 N 次调用只落盘 1 次，且是最后一次的 payload", async () => {
    let writes = [];
    const w = createThrottledWrite((payload) => writes.push(payload), 60);
    for (let i = 0; i < 10; i++) w({ v: i });
    assert.equal(writes.length, 0, "窗口内不应有物理写入");
    await sleep(120);
    assert.equal(writes.length, 1, "10 次调用合并为 1 次写入");
    assert.deepEqual(writes[0], { v: 9 }, "写入的是最新状态");
  });

  test("flush() 立即落盘最新 payload 并返回 true；空 flush 返回 false", () => {
    let writes = [];
    const w = createThrottledWrite((payload) => writes.push(payload), 5000);
    w({ v: "a" });
    assert.equal(w.pending(), true);
    assert.equal(w.flush(), true);
    assert.deepEqual(writes, [{ v: "a" }]);
    assert.equal(w.flush(), false, "无 pending 时 flush 不触发写入");
    assert.equal(writes.length, 1);
  });

  test("cancel() 丢弃 pending，物理写入永不发生", async () => {
    let writes = 0;
    const w = createThrottledWrite(() => { writes++; }, 40);
    w("x");
    w.cancel();
    await sleep(80);
    assert.equal(writes, 0);
    assert.equal(w.pending(), false);
  });

  test("速率量级：一次 200 调用的突发只产生 ≤2 次物理写入（拖拽 200ms 节流契约）", async () => {
    let writes = 0;
    const w = createThrottledWrite(() => { writes++; }, 60);
    for (let i = 0; i < 200; i++) w({ i });
    await sleep(90);
    assert.ok(writes <= 2, `期望 ≤2 次写入，实际 ${writes}`);
  });

  test("跨窗口的调用会再次写入（每窗口至多 1 次）", async () => {
    let writes = [];
    const w = createThrottledWrite((v) => writes.push(v), 50);
    w("first");
    await sleep(80);
    w("second");
    await sleep(80);
    assert.deepEqual(writes, ["first", "second"]);
  });
});

/* ---------------------------------------------- FG-⑥ batch scheduler */

describe("runBatch (批量分片调度器)", () => {
  test("顺序处理全部条目，yield 恰好发生在每张之间（n-1 次）", async () => {
    const order = [];
    const yields = [];
    const res = await runBatch(["a", "b", "c"], async (item, i) => {
      order.push(`${i}:${item}`);
      return true;
    }, {
      yieldFn: async (i) => { yields.push(i); },
      onProgress: () => {},
    });
    assert.deepEqual(order, ["0:a", "1:b", "2:c"]);
    assert.deepEqual(yields, [0, 1], "每张之间让出一次，最后一张后不让出");
    assert.equal(res.cancelled, false);
    assert.equal(res.done, 3);
    assert.equal(res.ok, 3);
    assert.equal(res.total, 3);
    assert.equal(res.skipped, 0);
    assert.deepEqual(res.errors, []);
  });

  test("默认 yieldFn 是真实宏任务：处理间隙外部宏任务得以运行", async () => {
    let interleave = 0;
    setTimeout(() => { interleave++; }, 0);
    const res = await runBatch([1, 2, 3], async (n) => n, { yieldMs: 0 });
    assert.equal(res.done, 3);
    assert.equal(interleave, 1, "runBatch 期间外部 setTimeout 宏任务被执行过");
  });

  test("shouldStop 置真：立即中止且 cancelled=true，剩余项不渲染", async () => {
    const ran = [];
    let calls = 0;
    const res = await runBatch([1, 2, 3, 4, 5], async (n) => { ran.push(n); calls++; return true; }, {
      shouldStop: () => calls >= 2,
      yieldFn: async () => {},
    });
    assert.equal(res.cancelled, true);
    assert.deepEqual(ran, [1, 2], "中止发生在两张之间，不丢弃已完成张");
    assert.equal(res.done, 2);
    assert.equal(res.ok, 2);
  });

  test("单张抛错不断批：记录 errors + 触发 onError，其余张继续", async () => {
    const toasted = [];
    const res = await runBatch([1, 2, 3], async (n) => {
      if (n === 2) throw new Error("wasm boom");
      return true;
    }, {
      yieldFn: async () => {},
      onError: (e, item) => toasted.push(`${item}:${e.message}`),
    });
    assert.equal(res.done, 3, "失败张之后批次继续");
    assert.equal(res.ok, 2);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].index, 1);
    assert.match(String(res.errors[0].error), /wasm boom/);
    assert.deepEqual(toasted, ["2:wasm boom"]);
  });

  test("runOne 返回 falsey 计为 skip（命名冲突跳过不虚报成功数）", async () => {
    const res = await runBatch([1, 2, 3], async (n) => (n === 2 ? null : true), { yieldFn: async () => {} });
    assert.equal(res.ok, 2);
    assert.equal(res.skipped, 1);
  });

  test("进度回调在每张后触发一次：(done,total,item)", async () => {
    const seen = [];
    await runBatch(["x", "y"], async () => true, {
      yieldFn: async () => {},
      onProgress: (done, total, item) => seen.push([done, total, item]),
    });
    assert.deepEqual(seen, [[1, 2, "x"], [2, 2, "y"]]);
  });
});

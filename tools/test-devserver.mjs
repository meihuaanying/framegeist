// FG-⑩ (night7 P3): regression tests for the dev-server & network robustness
// fixes. Run with: node --test tools/test-devserver.mjs   (from the repo root)
//
// Covers three contracts:
//   1. tools/serve.mjs  — path containment rejects sibling-prefix/parent
//      traversal (the old `startsWith(ROOT)` bug), still serves legit files.
//   2. web/net.js       — deadline-bounded fetch: times out and rejects, and
//      callers can degrade via their existing catch path.
//   3. web/util.js      — exportMultiFlow always schedules the UI reset
//      (try/finally) even when a render/save call throws mid-loop.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http, { createServer as mkHttpServer } from "node:http";
import { createServer as mkNetServer } from "node:net";import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { safeJoin } from "./serve.mjs";
import { fetchJsonWithDeadline, FETCH_DEADLINE_MS } from "../web/net.js";
import { exportMultiFlow } from "../web/util.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(HERE, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------- 1. serve.mjs safeJoin */
test("safeJoin rejects sibling-prefix traversal (the /foo vs /foobar bug)", () => {
  const root = resolve(ROOT, "web");
  // "web" vs a sibling "web-evil": the old startsWith() check accepted this.
  assert.equal(safeJoin(root, "../web-evil/secret.txt"), null, "sibling dir sharing the name prefix must be rejected");
  assert.equal(safeJoin(root, ".."), null, "bare parent must be rejected");
  assert.equal(safeJoin(root, "../elsewhere/x.txt"), null, "plain parent escape must be rejected");
  assert.equal(safeJoin(root, "assets/../../elsewhere/x.txt"), null, "chained escape must be rejected");
});

test("safeJoin rejects absolute paths pointing outside root", () => {
  const root = resolve(ROOT, "web");
  const outside = process.platform === "win32" ? "C:\\Windows\\notepad.exe" : "/etc/passwd";
  assert.equal(safeJoin(root, outside), null, "absolute path outside root must be rejected");
  if (process.platform === "win32") {
    assert.equal(safeJoin(root, "C:/Windows/notepad.exe"), null, "drive-absolute path must be rejected");
  }
});

test("safeJoin still resolves legit in-root paths (incl. ..foo names)", () => {
  const root = resolve(ROOT, "web");
  assert.equal(safeJoin(root, "index.html"), resolve(root, "index.html"), "regular file stays resolvable");
  assert.equal(safeJoin(root, "brand/x/../y.json"), resolve(root, "brand", "y.json"), "in-root dot segments normalize");
  // A file literally called "..foo" is legal; only the real ".." escape form
  // (with separator) may be rejected.
  assert.equal(safeJoin(root, "..foo/bar.txt"), resolve(root, "..foo", "bar.txt"), "legal '..foo' name must not be confused with an escape");
});

test("old startsWith(ROOT) containment accepted the sibling-prefix escape (regression pin)", () => {
  // Directly reproduces the OLD check (tools/serve.mjs before FG-⑩):
  //   const file = join(ROOT, path); if (!file.startsWith(ROOT)) throw ...
  // A sibling directory whose absolute path merely shares ROOT's text prefix
  // ("…/X" vs "…/X-secret") passed the old check; safeJoin must reject it.
  const root = resolve(ROOT, "web");
  const oldJoin = (r, rel) => join(r, rel);
  const oldCheck = (r, rel) => oldJoin(r, rel).startsWith(r);
  assert.equal(oldCheck(root, "../web-evil/secret.txt"), true, "old check accepted the escape (proof the defect was real)");
  assert.equal(safeJoin(root, "../web-evil/secret.txt"), null, "new safeJoin rejects what the old check accepted");
});

/* ------------------------------- 2a. serve.mjs end-to-end via real server */
let e2eDir = null;       // server root (cwd of the spawned dev server)
let secretDir = null;    // true SIBLING dir whose name shares the root prefix
let child = null;

function freePort() {
  return new Promise((res, rej) => {
    const srv = mkNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

function statusOf(port, urlPath) {
  return new Promise((res, rej) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (r) => {
      r.resume();
      r.on("end", () => res(r.statusCode));
    });
    req.on("error", rej);
    req.end();
  });
}

test("dev server e2e: legit file 200, sibling-prefix traversal 404", async () => {
  const port = await freePort();
  child = spawn(process.execPath, [join(ROOT, "tools", "serve.mjs"), String(port)], { cwd: e2eDir });
  child.stderr.on("data", (d) => process.stderr.write(`[serve] ${d}`));
  // Wait for the "serving" banner (or 5s).
  await new Promise((res, rej) => {
    const t0 = setTimeout(() => rej(new Error("dev server did not start in 5s")), 5000);
    child.stdout.on("data", (d) => {
      if (String(d).includes("serving")) { clearTimeout(t0); res(); }
    });
  });
  const rootName = e2eDir.split(/[\\/]/).pop();
  // Vector note (measured, not assumed): the WHATWG URL parser resolves plain
  // AND %2e%2e dot segments before the handler sees them, and normalize() on
  // rooted paths ("/../x") clamps the ".." — so through the full HTTP
  // pipeline even the OLD server returned 404 here. The containment check is
  // defense-in-depth (one refactor away from being load-bearing); the unit
  // tests above pin safeJoin's actual containment contract.
  // These e2e pins assert the observable contract: traversal-shaped requests
  // are rejected and legit files still serve.

  // 1) Sibling-shaped traversal (decode → "/../<root>-secret/secret.txt"):
  assert.equal(
    await statusOf(port, `/..%2F${rootName}-secret%2Fsecret.txt`),
    404,
    "sibling-prefix traversal must be rejected",
  );
  // 2) Escape straight to the parent of the root: must be 404.
  assert.equal(await statusOf(port, `/..%2F..%2Fsecret.txt`), 404, "parent escape must be rejected");
  // 3) Legit files still serve.
  assert.equal(await statusOf(port, "/web/index.html"), 200, "legit file must still be served");
  assert.equal(await statusOf(port, "/"), 200, "root alias (web/index.html) must still be served");
});

before(async () => {
  e2eDir = await mkdtemp(join(tmpdir(), "fg-dev-"));
  // True sibling of the server root: "<root>-secret" shares the root's path
  // text prefix, which is exactly the startsWith(ROOT) bug shape.
  secretDir = `${e2eDir}-secret`;
  await mkdir(secretDir, { recursive: true });
  await mkdir(join(e2eDir, "web"), { recursive: true });
  await writeFile(join(e2eDir, "web", "index.html"), "<!doctype html><title>ok</title>");
  await writeFile(join(secretDir, "secret.txt"), "TOP SECRET");
});

after(async () => {
  if (child) {
    child.kill();
    // Windows needs the exit to land before the dirs can be removed.
    await new Promise((res) => {
      if (child.exitCode !== null) return res();
      child.on("exit", res);
      setTimeout(res, 2000);
    });
  }
  for (const dir of [e2eDir, secretDir].filter(Boolean)) {
    for (let i = 0; i < 3; i++) {
      try { await rm(dir, { recursive: true, force: true }); break; }
      catch (e) { if (i === 2) process.stderr.write(`[cleanup] ${dir}: ${e.message}\n`); await sleep(150); }
    }
  }
});

/* ------------------------------------------ 3. web/net.js deadline fetch */
test("fetchJsonWithDeadline: happy path parses JSON within the deadline", async () => {
  const srv = mkHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ tag_name: "v9.9.9", ok: true }));
  });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/releases.json`;
    const data = await fetchJsonWithDeadline(url);
    assert.deepEqual(data, { tag_name: "v9.9.9", ok: true }, "happy path must return parsed JSON");
    assert.equal(FETCH_DEADLINE_MS, 8000, "shared deadline must stay 8s");
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

test("fetchJsonWithDeadline: stalled server triggers the timeout (AbortError, bounded wait)", async () => {
  const srv = mkHttpServer(() => { /* accept the socket, never respond */ });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/stall`;
    const t0 = Date.now();
    await assert.rejects(
      () => fetchJsonWithDeadline(url, { timeoutMs: 300 }),
      (e) => e.name === "AbortError" || /abort/i.test(String(e?.message || e)),
      "stalled fetch must reject with an abort/timeout error",
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, `must fail fast at the deadline, took ${elapsed}ms (not hang forever)`);
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

test("deadline timeout degrades through the caller's existing catch path", async () => {
  // Mirrors checkUpdates()/boot(): try { await fetchJsonWithDeadline(...) }
  // catch { <existing fallback> } — the timeout rejection must reach the
  // caller's catch so the UI can degrade (update.fail / error status).
  const srv = mkHttpServer(() => { /* never respond */ });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/stall`;
    let degraded = "checking";
    try {
      await fetchJsonWithDeadline(url, { timeoutMs: 200 });
      degraded = "ok";
    } catch {
      degraded = "update.fail"; // the existing degradation branch
    }
    assert.equal(degraded, "update.fail", "timeout must land in the caller's catch, enabling degradation");
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

test("HTTP error responses degrade too (res.ok gate)", async () => {
  const srv = mkHttpServer((req, res) => { res.writeHead(500); res.end("boom"); });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/boom.json`;
    let degraded = null;
    try {
      await fetchJsonWithDeadline(url, { timeoutMs: 1000 });
    } catch (e) {
      degraded = e;
    }
    assert.ok(degraded && /HTTP 500/.test(degraded.message), `HTTP error must surface as a catchable rejection, got ${degraded}`);
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

/* --------------------------------- 4. web/util.js exportMultiFlow reset */
const immediateTimer = (fn) => { fn(); return 0; };

test("exportMultiFlow: success path counts saves, reports progress, then resets", async () => {
  const seen = { caps: [], names: [], progress: [], resets: 0, done: null, order: [] };
  const okCount = await exportMultiFlow({
    sizes: ["2048", "0"],
    renderOne: (cap) => { seen.caps.push(cap); seen.order.push("render"); return `bytes-${cap}`; },
    nameFor: (cap, sizeStr) => { seen.names.push(`${cap ? sizeStr : "orig"}`); return `photo-${cap ? sizeStr : "orig"}.png`; },
    saveOne: async (out, name) => { seen.order.push("save"); return name.endsWith(".png"); },
    onProgress: (pct) => { seen.progress.push(pct); seen.order.push("progress"); },
    onDone: (n) => { seen.done = n; seen.order.push("done"); },
    onReset: () => { seen.resets++; seen.order.push("reset"); },
    resetDelayMs: 1000,
    setTimeoutFn: immediateTimer,
  });
  assert.equal(okCount, 2, "both saves reported success");
  assert.deepEqual(seen.caps, [2048, 0], "renderOne must receive numeric caps (2048, then 0=original)");
  assert.deepEqual(seen.progress, [50, 100], "progress must advance per size");
  assert.equal(seen.done, 2, "onDone must report the success count");
  assert.equal(seen.resets, 1, "UI reset must fire exactly once");
  assert.ok(seen.order.indexOf("done") < seen.order.indexOf("reset"), "reset is scheduled after completion");
});

test("exportMultiFlow: exception mid-loop still schedules the UI reset (no stuck progress)", async () => {
  const seen = { progress: [], resets: 0, done: null, saves: 0 };
  await assert.rejects(
    () => exportMultiFlow({
      sizes: ["2048", "0"],
      renderOne: (cap) => { if (cap === 0) throw new Error("engine exploded on original size"); return `bytes-${cap}`; },
      nameFor: (cap, sizeStr) => `photo-${cap ? sizeStr : "orig"}.png`,
      saveOne: async () => { seen.saves++; return true; },
      onProgress: (pct) => seen.progress.push(pct),
      onDone: (n) => { seen.done = n; },
      onReset: () => { seen.resets++; },
      resetDelayMs: 1000,
      setTimeoutFn: immediateTimer,
    }),
    /engine exploded/,
    "the render exception must propagate to the caller (app.js catch → error status)",
  );
  assert.deepEqual(seen.progress, [50], "progress stops where the exception hit");
  assert.equal(seen.saves, 1, "only the first size was saved");
  assert.equal(seen.done, null, "onDone must NOT fire on failure");
  assert.equal(seen.resets, 1, "finally must still schedule the UI reset (progress cleared, button usable)");
});

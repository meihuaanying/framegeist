// P2 (night7): pure logic for the web batch-export / import-limit fixes
// (FG-⑥ scheduler + cancel, FG-⑦ throttled persist, FG-⑨ import preflight).
// Kept free of DOM and localStorage references on purpose so the minimal
// node --test suite can exercise it without a browser.

/* ------------------------------------------------- FG-⑨ import preflight */

/// Configurable import limits. maxFiles mirrors the engine's free-collage
/// item cap (crates/framegeist-core/src/free_collage.rs, "at most 64 items")
/// so an oversized import fails up front instead of mid-render; maxTotalBytes
/// keeps ~50 × 30 MB drops from decoding 1.5 GB into the WebView heap.
export const IMPORT_LIMITS = Object.freeze({
  maxFiles: 64,
  maxTotalBytes: 512 * 1024 * 1024,
});

/// Pre-check a list of {name,size} entries before any byte is read into
/// memory. `existing` counts photos already held (append mode), so both caps
/// see the whole future footprint, not just the new drop. Returns
/// `{ ok: true, count, bytes }` or `{ ok: false, code, ...detail }`.
export function validateImport(entries, limits = IMPORT_LIMITS, existing = null) {
  const list = Array.isArray(entries) ? entries : [];
  const cap = { ...IMPORT_LIMITS, ...limits };
  const prevCount = Math.max(0, Number(existing?.count) || 0);
  const prevBytes = Math.max(0, Number(existing?.bytes) || 0);
  const count = prevCount + list.length;
  const bytes = prevBytes + list.reduce((sum, f) => sum + Math.max(0, Number(f?.size) || 0), 0);
  if (count > cap.maxFiles) {
    return { ok: false, code: "tooMany", count, max: cap.maxFiles };
  }
  if (bytes > cap.maxTotalBytes) {
    return { ok: false, code: "tooLarge", bytes, max: cap.maxTotalBytes };
  }
  return { ok: true, count, bytes };
}

/* ------------------------------------------------- FG-⑥ batch scheduler */

/// Drive a list of units with a real event-loop yield between them. `runOne`
/// returns truthy to count towards `ok` (a saved export) or falsey for a
/// skipped unit (name-conflict skip). Options:
///   shouldStop() — polled before every unit; true aborts the rest.
///   onProgress(done, total, item) — called after each unit.
///   onError(error, item, index) — a thrown unit is recorded and the batch
///     continues; defaults to collecting into the result's `errors` array.
///   yieldMs — trailing pause between units (macrotask, so the page paints).
export async function runBatch(items, runOne, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const shouldStop = opts.shouldStop ?? (() => false);
  const onProgress = opts.onProgress ?? (() => {});
  const onError = opts.onError ?? null;
  const yieldMs = Math.max(0, Number(opts.yieldMs) || 0);
  const yieldFn = opts.yieldFn ??
    (() => new Promise((resolve) => setTimeout(resolve, yieldMs)));
  let done = 0;
  let ok = 0;
  let skipped = 0;
  let cancelled = false;
  const errors = [];
  for (let i = 0; i < list.length; i++) {
    if (shouldStop()) { cancelled = true; break; }
    try {
      if (await runOne(list[i], i)) ok++;
      else skipped++;
    } catch (e) {
      errors.push({ index: i, item: list[i], error: e });
      if (onError) onError(e, list[i], i);
    }
    done++;
    onProgress(done, list.length, list[i]);
    if (i < list.length - 1) await yieldFn(i, list[i]);
  }
  return { cancelled, done, ok, skipped, total: list.length, errors };
}

/* ------------------------------------------------- FG-⑦ throttled persist */

/// Trailing-edge throttle for bulk writes (localStorage, IndexedDB...). Every
/// call updates the pending payload; only the latest one is written, at most
/// once per `waitMs`. `.flush()` writes immediately (drag end / page hide)
/// and reports whether anything was pending; `.cancel()` drops it.
export function createThrottledWrite(fn, waitMs) {
  let timer = null;
  let pendingArgs = null;
  let pending = false;
  const invoke = () => {
    timer = null;
    if (!pending) return;
    pending = false;
    const args = pendingArgs;
    pendingArgs = null;
    fn(...args);
  };
  const throttled = (...args) => {
    pendingArgs = args;
    pending = true;
    if (timer === null) timer = setTimeout(invoke, Math.max(0, waitMs));
  };
  throttled.flush = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (!pending) return false;
    invoke();
    return true;
  };
  throttled.cancel = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    pending = false;
    pendingArgs = null;
  };
  throttled.pending = () => pending;
  return throttled;
}

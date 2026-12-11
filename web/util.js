export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/// FG-⑩ (night7 P3): multi-size export flow with a guaranteed UI reset.
/// The try/finally lives here (pure, DOM-free, callbacks injected) so the
/// "progress always advances, reset always fires" contract is testable with
/// node --test. app.js supplies the real render/save/UI callbacks; `onReset`
/// re-hides the progress overlay and re-enables the export button even when a
/// render/save call throws mid-loop. `setTimeoutFn` is injectable so tests can
/// fire the delayed reset synchronously.
export async function exportMultiFlow({
  sizes,
  renderOne,
  nameFor,
  saveOne,
  onProgress,
  onDone,
  onReset,
  resetDelayMs = 1000,
  setTimeoutFn = setTimeout,
}) {
  let ok = 0;
  try {
    for (let i = 0; i < sizes.length; i++) {
      const cap = Number(sizes[i]) || 0;
      const out = renderOne(cap);
      if (await saveOne(out, nameFor(cap, sizes[i]))) ok++;
      onProgress(Math.round(((i + 1) / sizes.length) * 100));
    }
    onDone?.(ok);
  } finally {
    setTimeoutFn(onReset, resetDelayMs);
  }
  return ok;
}

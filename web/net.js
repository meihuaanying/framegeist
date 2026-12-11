/* FG-⑩ (night7 P3): deadline-bounded fetch helpers.
   A stalled socket must never hang the UI forever: every remote fetch gets an
   AbortController deadline, so callers fall through to their existing
   degradation path (catch → status/toast) instead of waiting indefinitely.
   Pure logic lives here so node --test can exercise it without a browser. */

/// Shared deadline for remote metadata fetches (update check, boot manifests).
export const FETCH_DEADLINE_MS = 8000;

/// fetch() with an AbortController hard deadline. The timer is cleared as soon
/// as the fetch settles, so short responses don't keep a pending timer around.
export function fetchWithDeadline(url, {
  timeoutMs = FETCH_DEADLINE_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const ctrl = new AbortController();
  const timer = setTimeoutFn(() => ctrl.abort(), timeoutMs);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeoutFn(timer));
}

/// fetch + parse JSON with a deadline. Rejects on timeout / network / HTTP
/// error / bad JSON, so callers keep their existing failure handling
/// (checkUpdates' catch shows "update.fail"; boot's caller catch sets the
/// error status) — but now those paths actually fire instead of hanging.
export async function fetchJsonWithDeadline(url, opts = {}) {
  const res = await fetchWithDeadline(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

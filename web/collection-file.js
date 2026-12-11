// P4 (v1.6.0): `.fgcoll` collection manifest — pure parser/exporter.
//
// A collection is an ordered list of template *references*: the file carries
// ids only, never template JSON. Keeping this module DOM-free lets node:test
// pin the on-disk contract and lets the app share exactly one exporter and one
// parser, so "export → import → export" is byte-for-byte equivalent.
//
// Validation is deliberately strict and transactional:
//   - the `.fgcoll` extension is checked by the caller (web/app.js);
//   - `format` and `version` must match exactly;
//   - `name` is required (1–60 chars) and `templates` must be an array;
//   - every entry must be a canonical template id (`[a-z0-9-]{1,64}`) and,
//     when a library is supplied, must already exist locally.
// A bad entry rejects the whole file. Import never drops a template silently,
// and it never reads a template document, so this path cannot forge a `.fgt`.

export const COLLECTION_FORMAT = "framegeist-collection";
export const COLLECTION_VERSION = 1;
export const COLLECTION_NAME_MAX = 60;
// A 204-template manifest is ~5 KB; 256 KB leaves room for huge libraries
// while preventing a multi-megabyte JSON from being parsed on the UI thread.
export const COLLECTION_MAX_BYTES = 256 * 1024;
export const COLLECTION_ID_RE = /^[a-z0-9-]{1,64}$/;

const fail = (code, detail = {}) => ({ ok: false, code, ...detail });

/// Canonical export document. Duplicate ids collapse (the on-disk collection
/// model is a set with an order); the exporter is the only writer of `.fgcoll`.
export function buildCollectionPayload(name, templates) {
  const seen = new Set();
  const ids = [];
  for (const raw of Array.isArray(templates) ? templates : []) {
    if (typeof raw !== "string" || seen.has(raw)) continue;
    seen.add(raw);
    ids.push(raw);
  }
  return {
    format: COLLECTION_FORMAT,
    version: COLLECTION_VERSION,
    name: typeof name === "string" ? name.slice(0, COLLECTION_NAME_MAX) : "",
    templates: ids,
  };
}

/// Parse a `.fgcoll` document. `knownIds` (Set or iterable) enables the
/// library membership check; pass `null` only for shape-only tests.
///
/// Success: `{ ok: true, collection: { name, templates }, duplicates }`.
/// Failure: `{ ok: false, code, ...detail }` with one of
///   badJson | wrongFormat | unsupportedVersion | invalidName |
///   invalidTemplates | invalidTemplateId | unknownTemplates
export function parseCollectionText(text, knownIds = null) {
  if (typeof text !== "string") return fail("badJson");
  const raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!raw.trim()) return fail("badJson");

  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return fail("badJson");
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return fail("wrongFormat", { format: "" });
  }
  if (obj.format !== COLLECTION_FORMAT) {
    return fail("wrongFormat", { format: typeof obj.format === "string" ? obj.format : "" });
  }
  if (obj.version !== COLLECTION_VERSION) {
    return fail("unsupportedVersion", { version: obj.version });
  }
  if (typeof obj.name !== "string") return fail("invalidName");
  const name = obj.name.trim();
  if (!name || name.length > COLLECTION_NAME_MAX) return fail("invalidName");
  if (!Array.isArray(obj.templates)) return fail("invalidTemplates");

  const seen = new Set();
  const templates = [];
  for (let i = 0; i < obj.templates.length; i++) {
    const id = obj.templates[i];
    if (typeof id !== "string" || !COLLECTION_ID_RE.test(id)) {
      return fail("invalidTemplateId", {
        index: i,
        id: typeof id === "string" ? id : null,
      });
    }
    if (seen.has(id)) continue;
    seen.add(id);
    templates.push(id);
  }

  if (knownIds) {
    const known = knownIds instanceof Set ? knownIds : new Set(knownIds);
    const unknown = templates.filter((id) => !known.has(id));
    if (unknown.length) return fail("unknownTemplates", { ids: unknown });
  }

  return {
    ok: true,
    collection: { name, templates },
    duplicates: obj.templates.length - templates.length,
  };
}

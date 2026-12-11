// Minimal zero-dependency static file server for local development.
// Usage: node tools/serve.mjs [port=8000]
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, normalize, relative, resolve, isAbsolute, sep } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const PORT = Number(process.argv[2] ?? 8000);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".heic": "image/heic",
};

/// FG-⑩ (night7 P3): path-containment check for dev-server requests.
/// The old `file.startsWith(ROOT)` was a prefix match without a separator, so
/// a sibling directory sharing ROOT's text prefix passed the check
/// ("D:/FrameGeist" vs "D:/FrameGeist-evil/x"). path.relative() cannot be
/// fooled by name prefixes: a path inside root never starts with the ".."
/// escape form, and comparing against ".." + sep keeps legal "…/..foo" file
/// names working. Exported so tools tests can pin the behavior.
export function safeJoin(root, rel) {
  const abs = resolve(root, rel);
  const inside = relative(root, abs);
  if (isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) return null;
  return abs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      let path = normalize(decodeURIComponent(url.pathname)).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
      if (path === "" || path === "." || path === "web") path = "web/index.html";
      if (path === "site") path = "site/index.html";
      // Dev aliases: site pages reference ./web and ./samples which only exist
      // merged at the Pages root; map them for local preview.
      if (path.startsWith("site/web/")) path = path.slice("site/".length);
      if (path.startsWith("site/samples/")) path = "templates/samples/" + path.slice("site/samples/".length);
      const file = safeJoin(ROOT, path);
      if (!file) throw new Error("path traversal");
      const body = await readFile(file);
      res.writeHead(200, {
        "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  }).listen(PORT, () => console.log(`serving ${ROOT} at http://localhost:${PORT}/web/`));
}

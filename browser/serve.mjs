import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../build/browser/blood/", import.meta.url));
const types = { ".wasm": "application/wasm", ".mjs": "text/javascript", ".css": "text/css", ".html": "text/html" };
const port = Number(process.env.PORT ?? 4179);
createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = resolve(root, "." + (path === "/" ? "/index.html" : path));
    const type = file.startsWith(root + "notices" + sep) ? "text/plain" : types[extname(file)];
    if (!type || !file.startsWith(root) || path.includes(sep + ".") || !["GET","HEAD"].includes(req.method)) throw Error();
    const bytes = await readFile(file);
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(bytes);
  } catch {
    res.writeHead(404).end();
  }
}).listen(port, "127.0.0.1", () => console.log("Linux console at http://127.0.0.1:" + port));

import { createServer } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { imagePath, verifiedImages } from "./distros.mjs";

const root = fileURLToPath(new URL("../build/browser/blood/", import.meta.url));
const standalone = fileURLToPath(new URL("../build/browser/board/", import.meta.url));
const multi = fileURLToPath(new URL("../build/multicore/runtime/", import.meta.url));
const boardFiles = new Map(["board.wasm", "Image", "board.dtb", "initramfs.cpio", "host.mjs"].map(name => [
  "/fullsystem/" + name, fileURLToPath(new URL(name === "host.mjs" ? "../fullsystem/" + name : "../build/fullsystem/" + name, import.meta.url))
]));
for (const name of ["COPYING", "GPL-2.0", "Linux-syscall-note", "busybox-copyright"]) {
  boardFiles.set("/fullsystem/notices/" + name, fileURLToPath(new URL("../build/fullsystem/notices/" + name, import.meta.url)));
}
const types = { ".wasm": "application/wasm", ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css", ".html": "text/html" };
const mirrors = new Map([["dl-cdn.alpinelinux.org", "/alpine/"], ["deb.debian.org", "/debian/"], ["security.debian.org", "/debian-security/"]]);

// Only serve verified, immutable images. The SDK reads these by HTTP range.
async function disk(req, res, name, { size, sha256 }) {
  const etag = '"' + sha256 + '"';
  const range = req.headers.range;
  const m = /^bytes=(\d+)-(\d*)$/.exec(range);
  const start = Number(m?.[1] ?? 0);
  const end = m?.[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if ((range && !m) || start > end) {
    return res.writeHead(416, { "Content-Range": "bytes */" + size }).end();
  }
  if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.writeHead(range ? 206 : 200, {
    "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1, ETag: etag
  });
  if (req.method === "HEAD") return res.end();
  await pipeline(createReadStream(imagePath(name), { start, end }), res);
}

// Never pass host credentials, cookies, custom destinations or redirects.
// Guest HTTP uses a restricted HTTPS transport for the public package mirrors.
async function mirror(req, res, host, path) {
  const prefix = mirrors.get(host);
  if (!prefix || !path.startsWith(prefix) || /[\\%]/.test(path)) return res.writeHead(403).end();
  const url = new URL("https://" + host + path);
  if (url.hostname !== host || !url.pathname.startsWith(prefix)) return res.writeHead(403).end();
  const upstream = await fetch(url, {
    method: req.method, redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { "Accept-Encoding": "identity" }
  });
  res.writeHead(upstream.status, { "Content-Type": "application/octet-stream" });
  if (!upstream.body) return res.end();
  await pipeline(Readable.fromWeb(upstream.body), res);
}

export async function makeServer() {
  const distros = await verifiedImages();
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? "") ||
          !["GET","HEAD"].includes(req.method)) return res.writeHead(403).end();
      const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      if (path === "/machines.json") {
        const smp = existsSync(multi + "client.mjs");
        const board = [...boardFiles.values()].every(file => existsSync(file));
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ distros, smp, board }));
      }
      if (boardFiles.has(path)) {
        const bytes = await readFile(boardFiles.get(path));
        res.writeHead(200, { "Content-Type": types[extname(path)] ?? "application/octet-stream" });
        return res.end(bytes);
      }
      const image = /^\/images\/(alpine|debian)\.erofs$/.exec(path)?.[1];
      if (image && distros[image]) return await disk(req, res, image, distros[image]);
      const proxy = /^\/mirror\/([^/]+)(\/.*)$/.exec(path);
      if (proxy) {
        if (req.headers["sec-fetch-site"] === "cross-site") return res.writeHead(403).end();
        try { return await mirror(req, res, proxy[1], proxy[2]); }
        catch { if (!res.headersSent) res.writeHead(502); return res.end(); }
      }
      const prefix = ["/multicore/", "/board/"].find(prefix => path.startsWith(prefix));
      const base = prefix === "/multicore/" ? multi : prefix === "/board/" ? standalone : root;
      const name = path.slice(prefix?.length ?? 1) || "index.html";
      const file = resolve(base, name);
      let type = file.startsWith(base + "notices" + sep) ? "text/plain" : types[extname(file)];
      if (base === standalone) {
        if (name === "machines.json") type = "application/json";
        if (["fullsystem/Image", "fullsystem/board.dtb", "fullsystem/initramfs.cpio"].includes(name)) type = "application/octet-stream";
      }
      if (!type || !file.startsWith(base) || path.includes(sep + ".")) throw Error();
      const bytes = await readFile(file);
      res.writeHead(200, { "Content-Type": type });
      res.end(bytes);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4179);
  (await makeServer()).listen(port, "127.0.0.1", () => console.log("Linux console at http://127.0.0.1:" + port));
}

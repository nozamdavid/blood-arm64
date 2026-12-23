// Optional Node side of the standalone board network. No generic CONNECT,
// user-selected IP, DNS relay, proxy environment or inherited credentials.
import { BlockList, connect, createServer, isIPv4 } from "node:net";
import { resolve4 } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { get } from "node:https";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { mirrors } from "./backend.mjs";

const sessions = new Map();
const reserved = new BlockList();
for (const subnet of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [addr, prefix] = subnet.split("/");
  reserved.addSubnet(addr, Number(prefix));
}

export function publicIPv4(address) {
  if (!isIPv4(address) || reserved.check(address)) return false;
  const local = new BlockList();
  for (const n of Object.values(networkInterfaces()).flat()) {
    if (n.family !== "IPv4") continue;
    if (n.cidr) local.addSubnet(n.address, Number(n.cidr.split("/")[1]));
    else local.addAddress(n.address);
  }
  return !local.check(address);
}

async function addressFor(host) {
  const address = (await resolve4(host)).find(publicIPv4);
  if (!address) throw Error("No public mirror address");
  return address;
}

// Require one complete TLS ClientHello with a single matching SNI name.
// The guest handles certificates and the entire encrypted conversation.
function clientHello(b, host) {
  if (b.length < 45) return false;
  const end = b.readUInt16BE(3) + 5;
  if (b[0] !== 22 || b[1] !== 3 || end > b.length || b[5] !== 1 || b.readUIntBE(6, 3) + 9 !== end) return false;
  let p = 43;
  p += 1 + b[p]; // legacy session ID
  p += 2 + b.readUInt16BE(p); // cipher suites
  p += 1 + b[p]; // compression methods
  if (p + 2 + b.readUInt16BE(p) !== end) return false;
  p += 2;
  let match = false;
  while (p < end) {
    const type = b.readUInt16BE(p),
      size = b.readUInt16BE(p + 2);
    p += 4;
    if (p + size > end) return false;
    if (type === 0) {
      if (
        match ||
        size !== host.length + 5 ||
        b.readUInt16BE(p) !== size - 2 ||
        b[p + 2] !== 0 ||
        b.readUInt16BE(p + 3) !== host.length ||
        !b.subarray(p + 5, p + size).equals(Buffer.from(host))
      )
        return false;
      match = true;
    }
    p += size;
  }
  return match && p === end;
}

async function download(host, body, res) {
  const [method, path] = JSON.parse(body);
  const prefixes = mirrors.get(host);
  if (
    !["GET", "HEAD"].includes(method) ||
    typeof path !== "string" ||
    !prefixes.some((prefix) => path.startsWith(prefix)) ||
    !/^\/[a-zA-Z0-9._~+:/@%-]+$/.test(path) ||
    /%(?!2b|3a|7e|40)/i.test(path) ||
    path.split("/").includes("..")
  ) {
    return res.writeHead(403).end();
  }
  const address = await addressFor(host);
  if (res.destroyed) return;
  const req = get({
    host: address,
    servername: host,
    port: 443,
    method,
    path,
    agent: false,
    headers: { Host: host, "Accept-Encoding": "identity" },
    timeout: 90000,
  });
  req.on("timeout", () => req.destroy(Error("Mirror timeout")));
  res.on("close", () => req.destroy());
  const [upstream] = await once(req, "response");
  req.on("error", err => upstream.destroy(err));
  // No redirects, cookies or executable content types delivered to the browser.
  res.setHeader("X-Upstream-Status", upstream.statusCode);
  const size = upstream.headers["content-length"];
  if (size) res.setHeader("X-Upstream-Length", size);
  await pipeline(upstream, res);
}

async function tunnel(host, id, body, res) {
  let valid = false;
  try {
    valid = clientHello(body, host);
  } catch {
    /* truncated length field */
  }
  if (sessions.has(id) || !valid) return res.writeHead(403).end();
  const address = await addressFor(host);
  if (res.destroyed || sessions.has(id)) return res.end();
  const socket = connect({ host: address, port: 443 });
  sessions.set(id, socket);
  const close = () => {
    if (sessions.get(id) === socket) sessions.delete(id);
    socket.destroy();
  };
  res.on("close", close);
  socket.setTimeout(90000, close);
  try {
    // Install pipeline error handling while the connection is still pending.
    res.flushHeaders();
    socket.write(body);
    await pipeline(socket, res);
  } finally {
    close();
  }
}

let active = 0;
export async function serveNetwork(req, res, enabled = process.env.BLOOD_NETWORK === "1") {
  if (!req.url.startsWith("/_blood/net/")) return false;
  const host = req.headers.host;
  const local = req.socket.remoteAddress;
  const port = req.socket.localPort;
  const suffix = port === 80 ? "" : ":" + port;
  if (
    enabled !== true ||
    req.method !== "POST" ||
    !["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(local) ||
    !["127.0.0.1" + suffix, "localhost" + suffix].includes(host) ||
    req.headers.origin !== "http://" + host ||
    req.headers["x-blood-network"] !== "1"
  ) {
    res.writeHead(403).end();
    return true;
  }
  const len = Number(req.headers["content-length"]);
  if (!Number.isInteger(len) || len <= 0 || len > 32768 || active >= 32) {
    res.writeHead(400).end();
    return true;
  }
  active++;
  try {
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    req.setTimeout(30000, () => req.destroy());
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    req.setTimeout(0);
    const body = Buffer.concat(chunks);
    const route = req.url.slice("/_blood/net/".length);
    const write = /^write\/([0-9a-f-]{36})$/.exec(route);
    const tls = /^tls\/([^/]+)\/([0-9a-f-]{36})$/.exec(route);
    const http = /^http\/([^/]+)$/.exec(route);
    if (write && sessions.has(write[1])) {
      const socket = sessions.get(write[1]);
      if (socket.writableLength > 262144) throw Error("Backpressure");
      await new Promise((resolve, reject) => socket.write(body, (err) => (err ? reject(err) : resolve())));
      res.writeHead(204).end();
    } else if (tls && mirrors.has(tls[1])) {
      await tunnel(tls[1], tls[2], body, res);
    } else if (http && mirrors.has(http[1])) {
      await download(http[1], body, res);
    } else res.writeHead(403).end();
  } catch {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  } finally {
    active--;
  }
  return true;
}

// The embedding Node process opts into this separately from egress. There
// is no HTTP endpoint for creating a listener or changing its destination.
export async function forwardSSH(network, port = 2222) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw RangeError("Invalid SSH port");
  const server = createServer((socket) => network.acceptSSH(socket));
  server.maxConnections = 8;
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { createNetwork } from "./backend.mjs";
import { publicIPv4, serveNetwork, forwardSSH } from "./server.mjs";

const hex = (s) => Buffer.from(s, "hex");
const arp = hex("ffffffffffff020000000002080600010800060400010200000000020a00020f0000000000000a000202");

test("ARP is local, synchronous, bounded and closed on teardown", () => {
  let wakes = 0;
  const net = createNetwork({ wake: () => wakes++ });
  for (let i = 0; i < arp.length; i++) net.send(arp.subarray(0, i));
  net.send(Buffer.concat([arp.subarray(0, 41), Buffer.of(42)]));
  assert.equal(net.receive(), undefined);
  for (let i = 0; i < 300; i++) net.send(arp);
  assert.equal(wakes, 1);
  for (let i = 0; i < 256; i++) {
    assert.deepEqual(
      Buffer.from(net.receive()),
      hex("020000000002020000000001080600010800060400020200000000010a0002020200000000020a00020f"),
    );
  }
  assert.equal(net.receive(), undefined);
  net.send(arp);
  assert.equal(wakes, 2);
  net.close();
  net.send(arp);
  assert.equal(net.receive(), undefined);
});

test("ICMP echo preserves the identifier, sequence and odd-length payload", () => {
  const net = createNetwork();
  const ping = hex("02000000000102000000000208004500002100010000400162cb0a00020f0a00020208006fc71122334468656c6c6f");
  net.send(ping);
  assert.deepEqual(
    Buffer.from(net.receive()),
    hex("02000000000202000000000108004500002100010000400162cb0a0002020a00020f000077c71122334468656c6c6f"),
  );
  ping[ping.length - 1] ^= 1;
  net.send(ping);
  assert.equal(net.receive(), undefined);
  net.close();
});

function query(name, type = 1) {
  const b = Buffer.concat([
    hex("02000000000102000000000208004500000000004000401100000a00020f0a000203"),
    hex("c000003500000000123401000001000000000000"),
    ...name.split(".").map((s) => Buffer.from(String.fromCharCode(s.length) + s)),
    Buffer.of(0, 0, type, 0, 1),
  ]);
  b.writeUInt16BE(b.length - 14, 16);
  b.writeUInt16BE(b.length - 34, 38);
  let sum = 0;
  for (let i = 14; i < 34; i += 2) sum += b.readUInt16BE(i);
  b.writeUInt16BE(65535 - (sum % 65535), 24);
  return b;
}

test("DNS defaults to local records only and rejects malformed packets", () => {
  for (const [origin, enabled] of [
    [undefined, false],
    ["http://example.org", false],
    ["http://127.0.0.1:4179", true],
  ]) {
    const net = createNetwork({ origin });
    const dns = (...args) => {
      net.send(query(...args));
      return Buffer.from(net.receive()).subarray(42);
    };
    assert.deepEqual(dns("Vm.LOCAL").subarray(-4), Buffer.of(10, 0, 2, 2));
    assert.equal(dns("vm.local", 28).readUInt16BE(6), 0);
    for (const h of ["localhost", "evil.org", "metadata.google.internal"]) assert.equal(dns(h)[3] & 15, 3);
    const mirror = dns("deb.debian.org");
    assert.equal(mirror[3] & 15, enabled ? 0 : 3);
    if (enabled) assert.deepEqual(mirror.subarray(-4), Buffer.of(10, 0, 2, 17));
    const b = query("vm.local");
    b[54] = 192; // compressed/malformed question
    net.send(b);
    b[54] = 2;
    b[24] ^= 1; // invalid IP checksum
    net.send(b);
    assert.equal(net.receive(), undefined);
    net.close();
  }
});

test("special-use and private destinations cannot be selected as mirror addresses", () => {
  for (const addr of [
    "0.0.0.0",
    "10.0.0.1",
    "127.0.0.1",
    "172.31.0.1",
    "192.168.0.1",
    "169.254.169.254",
    "100.120.0.1",
    "198.18.0.1",
    "192.0.2.1",
    "224.1.1.1",
    "255.255.255.255",
  ]) {
    assert.equal(publicIPv4(addr), false, addr);
  }
  assert.equal(publicIPv4("151.101.2.132"), true);
});

test("relay refuses disabled, cross-origin, unknown target and invalid protocol requests before dialing", async (t) => {
  const prev = process.env.BLOOD_NETWORK;
  delete process.env.BLOOD_NETWORK;
  const server = createServer(async (req, res) => {
    if (!(await serveNetwork(req, res))) res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    if (prev === undefined) delete process.env.BLOOD_NETWORK;
    else process.env.BLOOD_NETWORK = prev;
  });
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const route = "http/deb.debian.org";
  const request = async (target = route, body = '["GET","/debian/README"]', src = origin) =>
    (
      await fetch(origin + "/_blood/net/" + target, {
        method: "POST",
        body,
        headers: { "X-Blood-Network": "1", Origin: src },
      })
    ).status;
  assert.equal(await request(), 403);
  process.env.BLOOD_NETWORK = "1";
  assert.equal(await request(route, undefined, "http://example.org"), 403);
  assert.equal(await request("http/127.0.0.1"), 403);
  assert.equal(await request("http/deb.debian.org.example.com"), 403);
  assert.equal(await request(route, '["POST","/debian/file"]'), 403);
  for (const path of ["/", "/debian/../admin", "/debian/%2e%2e", "/debian/?x", "/debian/\r\nX: y"]) {
    assert.equal(await request(route, JSON.stringify(["GET", path])), 403);
  }
  assert.equal(await request(route, "a".repeat(32769)), 400);
  const id = crypto.randomUUID();
  assert.equal(await request("write/" + id), 403);
  const endpoint = "tls/deb.debian.org/" + id;
  assert.equal(await request(endpoint), 403);
  // A complete first record for a different hostname must stay local.
  const other = Buffer.from("example.org");
  const hello = Buffer.concat([
    hex("16030100430100003f0303"),
    Buffer.alloc(32),
    hex("00000213010100001400000010000e00000b"),
    other,
  ]);
  assert.equal(await request(endpoint, hello), 403);
});

test("SSH listener binds loopback and emits a SYN exclusively to guest port 22", async (t) => {
  const net = createNetwork();
  const server = await forwardSSH(net, 0);
  assert.equal(server.address().address, "127.0.0.1");
  const socket = connect(server.address().port, "127.0.0.1");
  t.after(() => {
    socket.destroy();
    net.close();
    server.close();
  });
  await once(socket, "connect");
  const syn = Buffer.from(net.receive());
  assert.deepEqual(syn.subarray(26, 34), hex("0a0002020a00020f"));
  assert.equal(syn.readUInt16BE(36), 22);
  assert.equal(syn[47], 2);
});

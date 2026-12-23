import assert from "node:assert/strict";
import { createDevices } from "./virtio.mjs";

const base = 0x40000000n;
const disk = new Uint8Array(1024);
const dirty = [], sent = [], incoming = [];
const devices = createDevices({
  disk, onDirty: (...range) => dirty.push(range),
  network: { send: frame => sent.push(frame), receive: () => incoming.shift() },
});

function queue(device = 768, index = 0, cursor = 0) {
  const s = new BigUint64Array(1024);
  // A nonzero byteOffset catches DMA into the beginning of Wasm memory.
  const ram = new Uint8Array(new ArrayBuffer(8192), 128, 4096);
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  devices.attach(s, ram);
  const q = device + 16 + index * 8;
  s[device + 2] = 15n;
  s.set([8n, 1n, base, base + 128n, base + 160n, BigInt(cursor)], q);
  view.setUint16(130, (cursor + 1) & 65535, true);
  view.setUint16(162, cursor, true);
  function desc(id, offset, length, flags, next = 0) {
    view.setBigUint64(id * 16, base + BigInt(offset), true);
    view.setUint32(id * 16 + 8, length, true);
    view.setUint16(id * 16 + 12, flags, true);
    view.setUint16(id * 16 + 14, next, true);
  }
  function run() {
    s[175] = 1n;
    devices.service(s, ram);
    assert.equal(s[175], 0n);
    return view.getUint16(162, true);
  }
  return { s, q, ram, view, desc, run };
}

function writeRequest() {
  const test = queue();
  const { ram, view, desc } = test;
  desc(0, 256, 8, 1, 1);
  desc(1, 264, 108, 1, 2);
  desc(2, 1024, 412, 1, 3);
  desc(3, 1536, 1, 2);
  view.setUint32(256, 1, true);
  view.setBigUint64(264, 1n, true);
  ram.fill(42, 272, 372);
  ram.fill(93, 1024, 1436);
  ram[1536] = 255;
  return test;
}

assert.throws(() => createDevices({ disk: new Uint8Array(513) }), TypeError);
assert.throws(() => createDevices({ network: {} }), TypeError);

for (const corrupt of [
  ({ s, q }) => s[q] = 3n,
  ({ s, q }) => s[q + 3]++,
  ({ s, q }) => s[q + 4] = base + 4092n,
  ({ s, q }) => s[q + 4] = base,
  ({ view }) => view.setUint16(130, 9, true),
  ({ view }) => view.setUint16(132, 8, true),
  ({ view }) => view.setBigUint64(48, 0xffffffffffffffffn, true),
  ({ desc }) => desc(3, -1, 1, 2),
  ({ desc }) => desc(3, 128, 1, 2),
  ({ desc }) => desc(3, 256, 1, 2),
  ({ desc }) => desc(3, 4095, 2, 2),
  ({ desc }) => desc(3, 1536, 1, 3, 0),
  ({ desc }) => desc(3, 1536, 1, 3, 8),
  ({ desc }) => desc(3, 1536, 1, 6),
  ({ desc }) => desc(1, 264, 108, 3, 2),
]) {
  const test = writeRequest();
  corrupt(test);
  assert.equal(test.run(), 0);
  assert.equal(test.s[770], 79n);
  assert.equal(test.s[771], 2n);
  assert.equal(test.s[176], 1n << 34n);
  assert.ok(disk.every(byte => !byte));
}

for (const sector of [2n, 0xffffffffffffffffn]) {
  const { view, ram, run } = writeRequest();
  view.setBigUint64(264, sector, true);
  assert.equal(run(), 1);
  assert.equal(ram[1536], 1);
  assert.ok(disk.every(byte => !byte));
}
for (const [type, status] of [[4, 0], [8, 0], [99, 2]]) {
  const { desc, view, ram, run } = queue();
  const length = type === 8 ? 21 : 1;
  desc(0, 256, 16, 1, 1);
  desc(1, 512, length, 2);
  ram[511 + length] = 255;
  view.setUint32(256, type, true);
  assert.equal(run(), 1);
  assert.equal(ram[511 + length], status);
  if (type === 8) assert.equal(new TextDecoder().decode(ram.slice(512, 523)), "blood-arm64");
}
assert.deepEqual(dirty, []);

{
  const { s, view, ram, run } = writeRequest();
  assert.equal(run(), 1);
  assert.equal(s[176], 1n << 34n);
  assert.equal(ram[1536], 0);
  assert.equal(view.getUint32(168, true), 1);
  assert.ok(disk.subarray(512, 612).every(byte => byte === 42));
  assert.ok(disk.subarray(612).every(byte => byte === 93));
  assert.equal(run(), 1);
  assert.deepEqual(dirty, [[512, 512]]);
}

{
  const { s, desc, view, ram, run } = queue(768, 0, 65535);
  view.setUint16(128, 1, true); // NO_INTERRUPT
  view.setUint16(132 + 7 * 2, 3, true);
  desc(3, 256, 16, 1, 5);
  view.setBigUint64(264, 1n, true);
  desc(5, 512, 200, 3, 7);
  desc(7, 1024, 313, 2);
  ram[1336] = 255;
  assert.equal(run(), 0);
  assert.equal(view.getUint32(164 + 7 * 8, true), 3);
  assert.equal(view.getUint32(168 + 7 * 8, true), 513);
  assert.deepEqual(ram.slice(512, 712), disk.slice(512, 712));
  assert.deepEqual(ram.slice(1024, 1336), disk.slice(712));
  assert.equal(ram[1336], 0);
  assert.equal(s[176], 0n);
}

const frame = Uint8Array.from({ length: 60 }, (_, i) => i + 1);
{
  const { s, desc, ram, run } = queue(896, 1);
  desc(0, 256, 1, 1, 1);
  desc(1, 512, 71, 0);
  ram[512] = 1; // Unnegotiated GSO.
  assert.equal(run(), 0);
  assert.equal(s[898], 79n);
  assert.deepEqual(sent, []);
}
{
  const { desc, ram, run } = queue(896, 1);
  desc(0, 256, 7, 1, 1);
  desc(1, 512, 65, 0);
  ram.set(frame, 517);
  assert.equal(run(), 1);
  ram.fill(0);
  assert.deepEqual(sent, [frame]);
}
{
  const { s, desc, ram, view, run } = queue(896);
  desc(0, 256, 20, 3, 1);
  desc(1, 512, 1024, 2);
  ram.fill(255, 256, 276);
  assert.equal(run(), 0);
  incoming.push(frame);
  assert.equal(run(), 1);
  assert.equal(view.getUint32(168, true), 72);
  assert.deepEqual(ram.slice(256, 268), new Uint8Array(12));
  assert.deepEqual(ram.slice(268, 276), frame.slice(0, 8));
  assert.deepEqual(ram.slice(512, 564), frame.slice(8));
  assert.equal(s[176], 1n << 35n);
}

// ext4 can reuse the same source page for adjacent ranges of a write.
{
  const { desc, view, ram, run } = queue();
  desc(0, 256, 16, 1, 1);
  desc(1, 512, 512, 1, 2);
  desc(2, 512, 512, 1, 3);
  desc(3, 1536, 1, 2);
  view.setUint32(256, 1, true);
  ram.fill(117, 512, 1024);
  assert.equal(run(), 1);
  assert.ok(disk.every(byte => byte === 117));
}

console.log("Virtio split queue checks passed");
if (process.argv.includes("--boot")) await import("./virtio-boot.mjs");

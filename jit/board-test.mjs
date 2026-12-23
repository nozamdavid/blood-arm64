import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createRunner } from "./board.mjs";

const wasm = readFileSync(new URL("../build/jit-board/board.wasm", import.meta.url));
const { instance: { exports: e } } = await WebAssembly.instantiate(wasm, {});
e.__wasm_call_ctors();
const stats = {};
const run = createRunner(e, { stats, threshold: 0, minWords: 1 });
const slots = 1024, size = 128 << 20;
const state = e.blood_alloc(slots * 8, 16), ram = e.blood_alloc(size, 16);
const s = new BigUint64Array(e.memory.buffer, state, slots);
const bytes = new Uint8Array(e.memory.buffer, ram, 0x10000);
const mem = new DataView(bytes.buffer, ram, bytes.length);
const base = 0x40000000n, pc = base + 0x4000n;
let comparisons = 0;
function compare(words, budget, init = () => {}, expected) {
  s.fill(0n);
  bytes.fill(0);
  s[32] = pc;
  words.forEach((w, i) => mem.setUint32(0x4000 + i * 4, w, true));
  init();
  const saved = s.slice(), input = bytes.slice();
  const status = e.board_run(state, slots, ram, size, budget);
  const reference = s.slice(), output = bytes.slice();
  s.set(saved);
  bytes.set(input);
  const before = stats.translated;
  assert.equal(run(state, slots, ram, size, budget), status);
  const context = words.map(w => (w >>> 0).toString(16)).join(" ");
  assert.deepEqual(s, reference, context);
  assert.deepEqual(bytes, output, context);
  assert.equal(stats.disabled, 0);
  if (expected !== undefined) assert.equal(stats.translated - before, expected, context);
  comparisons++;
}

// Random mixed-width straight lines and operand aliases. Also use XZR and SP.
let seed = 0x12345678;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed;
}
for (let i = 0; i < 256; i++) {
  const values = Array.from({ length: 32 }, () => (BigInt(random()) << 32n) | BigInt(random()));
  const words = Array.from({ length: 16 }, () => {
    const w = random(), wide = w & 0x80000000, reg = w & 0x1f03ff;
    const shift = (random() % (wide ? 64 : 32)) << 10;
    const kind = random();
    switch ((kind >>> 8) % 7) {
      case 0: return 0x11000000 | (w & 0xe07fffff);
      case 1: return 0x0b000000 | (w & 0xe0000000) | reg | shift | ((kind % 3) << 22);
      case 2: return 0x0a000000 | (w & 0xe0e00000) | reg | shift;
      case 3: return 0x12800000 | wide | (w & (wide ? 0x7fffff : 0x3fffff)) | ([0, 2, 3][kind % 3] << 29);
      case 4: return 0x1b000000 | wide | (w & 0x1fffff);
      case 5: return 0x53000000 | wide | (wide ? 0x400000 : 0) | (w & (wide ? 0x3fffff : 0x1f7fff));
      default: return 0x13800000 | wide | (wide ? 0x400000 : 0) | (w & 0x3ff) | ((w & 0x3e0) << 11) | shift;
    }
  });
  compare(words, 16, () => s.set(values), 16);
}
for (let flags = 0n; flags < 16n; flags++) {
  for (let cond = 0; cond < 16; cond++) {
    compare([0x54000040 | cond], 1, () => { s[33] = flags << 28n; }, 1);
  }
}
for (const w of [0x94000003, 0x17ffffff, 0x34000062, 0xb5000062, 0x36f80062, 0xb7f80062]) {
  for (const value of [0n, 1n, 1n << 31n, 1n << 63n]) compare([w], 1, () => { s[2] = value; }, 1);
}

const add = 0x91000400, sub = 0xf1000421, again = 0x54ffffc1;
const loop = [add, sub, again];
for (let n = 1; n <= 76; n++) compare(loop, n, () => { s[1] = 100n; }, n - n % 3);
// Timer IRQ vectors at EL1. Preserve exact ELR, NZCV, cycle counts and timer status.
for (let deadline = 0; deadline < 20; deadline++) {
  compare(loop, deadline + 1, () => {
    s[1] = 100n;
    s[118] = base + 0x8000n;
    mem.setUint32(0x8480, add, true);
    s[139] = 1n;
    s[140] = BigInt(deadline);
    s[180] = s[181] = 1n;
    s[182] = 255n;
    s[183] = 1n << 27n;
  });
  assert.equal(s[155], 1n);
  assert.equal(s[156], BigInt(deadline));
}
compare(loop, 6, () => { s[157] = pc + 4n; }, 0);
compare(loop, 6, () => { s[110] = 5n; }, 0);
for (const stop of [0xd4000001, 0xd4200000, 0x0bc00000, 0x52c00000, 0xffffffff]) {
  compare([add, stop], 2, undefined, 1);
}
// All four widths, scaled and post-index. Then test a page split and MMIO.
for (let size = 0; size < 4; size++) {
  const bits = size << 30;
  compare([bits | 0x39000420, bits | 0x39400422, bits | 0x38408423], 3, () => {
    s[0] = 0x1234fedcba987654n;
    s[1] = base + 0x6001n;
  }, 3);
}
compare([add, 0xf9400022], 2, () => { s[1] = base + 0x6ffdn; }, 1);
compare([add, 0xb9000020], 2, () => { s[1] = 0x09000000n; }, 1);

// Four-level EL0 mappings. VA 0 and 4096 alias the same physical code.
// A store to the second mapping must leave the trace before modifying it.
function tables(leaf = base + 0x4443n) {
  s[32] = 0n;
  s[113] = 1n;
  s[114] = 16n;
  s[115] = base;
  for (let i = 0; i < 3; i++) mem.setBigUint64(i * 4096, base + BigInt((i + 1) * 4096 + 3), true);
  mem.setBigUint64(0x3000, leaf, true);
  mem.setBigUint64(0x3008, base + 0x4443n, true);
}
compare([add, 0xb9000022, add], 3, () => {
  tables();
  s[1] = 4104n;
  s[2] = 0x91001400n;
}, 1);
assert.equal(s[0], 6n);
compare([add, 0xf9400022], 2, () => { tables(); s[1] = 8192n; }, 1);
assert.equal(s[122], 8192n);
assert.equal(s[119], 4n);
compare([add], 1, () => tables(), 1);
compare([add], 1, () => tables((base + 0x4443n) | (1n << 54n)), 0);
assert.equal(s[154], 1n);
compare([add], 1, () => {
  tables(base + 0x5443n);
  mem.setUint32(0x5000, 0x91001400, true);
}, 1);
assert.equal(s[0], 5n);

// Validate a noncontiguous trace including its far end after a host edit.
compare([add, 0x54000061, 0, 0, add, add], 4, undefined, 4);
const old = stats.invalidated;
compare([add, 0x54000061, 0, 0, add, 0x91001400], 4, undefined, 4);
assert.equal(stats.invalidated, old + 1);
compare([add, 0x54000061, add, add, add, add], 4, () => { s[33] = 1n << 30n; });
compare(Array(128).fill(add), 128, undefined, 128);
compare([add], 1, () => { s[32] = pc + 4092n; mem.setUint32(0x4ffc, add, true); }, 1);
// A virtqueue notification must return status 9 before the following ADD.
compare([add, 0xb9000022, add], 3, () => {
  s[1] = 0x0a000050n;
  s[768] = 2n;
  s[770] = 15n;
  s[785] = 1n;
}, 1);
assert.equal(s[175], 1n);
assert.equal(s[32], pc + 8n);
compare(Array(128).fill(0xf9400022), 128, () => { s[1] = base + 0x6000n; }, 128);

// If the host refuses dynamic compilation, finish this slice through the
// interpreter and keep the translator disabled on the next entry.
const OriginalModule = WebAssembly.Module;
try {
  WebAssembly.Module = class { constructor() { throw new WebAssembly.CompileError("disabled"); } };
  s.fill(0n);
  s[32] = pc;
  s[1] = 100n;
  loop.forEach((w, i) => mem.setUint32(0x4000 + 4 * i, w, true));
  assert.equal(run(state, slots, ram, size, 90), 0);
  assert.equal(run(state, slots, ram, size, 90), 0);
  assert.equal(s[0], 60n);
  assert.equal(s[1], 40n);
  assert.equal(stats.disabled, 1);
} finally {
  WebAssembly.Module = OriginalModule;
}
console.log({ comparisons, ...stats, simulatedCompileErrors: 1 });

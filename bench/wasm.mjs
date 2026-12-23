// One WebAssembly sample for bench.py. Runs a guest in budget slices, as a
// host with timer interrupts would, so that V8 can tier up the engine's loop
// between calls. Prints the same JSON as the native samples.
//   node wasm.mjs KIND MODULE GUEST DATA ITERATIONS [JIT_HOST]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [kind, modulePath, imagePath, dataPath, iterations, jitHostPath] = process.argv.slice(2);
const BASE = 0x10000n, CODE = 0x10000, DATA = 0x100000, SLOTS = 110;
const SLICE = 2_000_000;

const code = new Uint8Array(CODE);
code.set(readFileSync(imagePath));
const data = new Uint8Array(DATA);
data.set(readFileSync(dataPath));
const initial = new BigUint64Array(SLOTS);
initial[0] = BigInt(iterations);
initial[1] = BASE + BigInt(CODE);
initial[31] = BASE + BigInt(CODE + DATA - 64);
initial[32] = BASE;
initial[101] = 0xffn;

let jit;
const imports = {};
// linuxcpu reaches guest RAM through imports. Page 0 holds its cpu block and
// registers, pages 1..4 one Sv48 table per level, then code and data.
const PAGE = 4096;
const ram = Buffer.alloc(kind === "linuxcpu" ? 5 * PAGE + CODE + DATA : 0);
if (kind === "linuxcpu") {
  imports.env = {
    ram_read32: p => ram.readUInt32LE(p >>> 0),
    ram_write32: (p, v) => ram.writeUInt32LE(v >>> 0, p >>> 0),
    ram_read8: p => ram[p >>> 0],
    ram_write8: (p, v) => { ram[p >>> 0] = v; },
  };
}
if (kind === "kwemu-jit") {
  const { createJitHost } = await import(pathToFileURL(jitHostPath));
  jit = createJitHost();
  imports.unkernel = jit.imports;
}
const { instance } = await WebAssembly.instantiate(readFileSync(modulePath), imports);
const e = instance.exports;
e.__wasm_call_ctors?.();
jit?.attach(e);

const view = (ptr, length) => new Uint8Array(e.memory.buffer, ptr, length);
let elapsed, retired, frame, memory;

if (kind === "linuxcpu") {
  const cpu = 0, regs = 512;
  const set = (at, v) => ram.writeBigUInt64LE(BigInt.asUintN(64, v), at);
  const pte = (address, bits) => (BigInt(address) >> 2n) | BigInt(bits);
  const table = level => (level + 1) * PAGE;
  set(cpu + 8, BigInt(PAGE)); // page directory
  for (let level = 0; level < 3; level++) set(table(level), pte(table(level + 1), 1));
  for (let at = 0; at < CODE + DATA; at += PAGE) {
    const index = Number((BASE + BigInt(at)) >> 12n);
    set(table(3) + index * 8, pte(5 * PAGE + at, at < CODE ? 0x5b : 0xd7));
  }
  ram.set(code, 5 * PAGE);
  ram.set(data, 5 * PAGE + CODE);
  for (let i = 0; i < 33; i++) set(regs + 8 * i, initial[i]);
  let event = 0;
  const start = process.hrtime.bigint();
  while (event === 0) {
    set(cpu + 24, BigInt(SLICE));
    event = e.blood_run(cpu, regs, ram.length);
  }
  elapsed = process.hrtime.bigint() - start;
  if (event !== 1) throw new Error(`linuxcpu stopped with event ${event}`);
  retired = Number(ram.readBigUInt64LE(cpu + 32));
  // Reorder struct kw_regs into the frame's slots.
  const u32 = at => BigInt(ram.readUInt32LE(regs + at));
  const u64 = at => ram.readBigUInt64LE(regs + at);
  frame = new BigUint64Array(SLOTS);
  for (let i = 0; i < 33; i++) frame[i] = u64(8 * i);
  frame[33] = u32(264);
  for (let i = 0; i < 64; i++) frame[34 + i] = u64(288 + 8 * i);
  frame[98] = u32(268);
  frame[99] = u32(272);
  frame[100] = u64(280);
  memory = ram.subarray(5 * PAGE + CODE);
} else if (kind === "blood") {
  const alloc = n => e.blood_alloc(n, 16) >>> 0;
  const slots = alloc(SLOTS * 8), ram = alloc(CODE + DATA), perms = alloc(CODE + DATA);
  view(slots, SLOTS * 8).set(new Uint8Array(initial.buffer));
  view(ram, CODE).set(code);
  view(ram + CODE, DATA).set(data);
  view(perms, CODE).fill(5);
  view(perms + CODE, DATA).fill(3);
  let status = 0n, total = 0n;
  const start = process.hrtime.bigint();
  while (status === 0n) {
    const out = BigInt.asUintN(64, e.arm64_run_full(slots, SLOTS, ram, CODE + DATA, perms, CODE + DATA, BASE, SLICE));
    status = out >> 32n;
    total += out & 0xffffffffn;
  }
  elapsed = process.hrtime.bigint() - start;
  if (status !== 6n) throw new Error(`Blood stopped with status ${status}`);
  retired = Number(total);
  frame = new BigUint64Array(e.memory.buffer.slice(slots, slots + SLOTS * 8));
  memory = view(ram + CODE, DATA);
} else {
  const alloc = n => e.kwb_alloc(BigInt(n));
  const slots = alloc(SLOTS * 8), codeAt = alloc(CODE), dataAt = alloc(DATA);
  view(Number(slots), SLOTS * 8).set(new Uint8Array(initial.buffer));
  view(Number(codeAt), CODE).set(code);
  view(Number(dataAt), DATA).set(data);
  if (!e.kwb_setup(BASE, codeAt, BigInt(CODE), dataAt, BigInt(DATA), slots)) throw new Error("kwemu setup failed");
  let event = 0;
  const reference = kind === "kwemu-ref" ? 1 : 0;
  const start = process.hrtime.bigint();
  while (event === 0) event = e.kwb_run(BigInt(SLICE), reference);
  elapsed = process.hrtime.bigint() - start;
  if (event !== 1) throw new Error(`kwemu stopped with event ${event}`);
  e.kwb_finish(BASE, BigInt(CODE), dataAt, BigInt(DATA), slots);
  frame = new BigUint64Array(e.memory.buffer.slice(Number(slots), Number(slots) + SLOTS * 8));
  retired = Number(frame[106]);
  memory = view(Number(dataAt), DATA);
  if (jit && (jit.stats.compiles === 0 || jit.stats.errors.length))
    throw new Error(`JIT not used cleanly: ${jit.stats.compiles} modules, ${jit.stats.errors}`);
}

const state = createHash("sha256").update(new Uint8Array(frame.buffer, 0, 101 * 8)).update(memory).digest("hex");
// x0 exceeds 2**53: emit it as a bare integer literal for Python.
console.log(`{"ns": ${elapsed}, "retired": ${retired}, "x0": ${frame[0]}, "state": "${state}"}`);

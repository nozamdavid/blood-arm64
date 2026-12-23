// A separate RAM buffer, with an intentionally negative phys_base and nonconsecutive pages.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const module = await WebAssembly.compile(readFileSync(new URL("../build/linuxcpu.wasm", import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(module).map(i => i.module + "." + i.name).sort(),
  ["env.ram_read32", "env.ram_read8", "env.ram_write32", "env.ram_write8"]);
const page = 4096, cpu = 128, regs = 512, irq = 1920;
const code = 5 * page, first = 9 * page, second = 6 * page;
const base = 0xfedcba123000n, data = base + 4096n, phys = 0x180000000n;
const ram = Buffer.alloc(12 * page);
const get = p => ram.readBigUInt64LE(p);
const set = (p, value) => ram.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), p);
const put = (p, word) => ram.writeUInt32LE(word >>> 0, p);
const reg = i => get(regs + 8 * i);
const init = (i, v) => set(regs + 8 * i, v);
const leaf = level => (level + 1) * page + 8 * Number((base >> BigInt(39 - 9 * level)) & 511n);
const pte = (address, bits) => ((phys + BigInt(address)) >> 2n) | BigInt(bits);
const map = (i, address, bits) => set(leaf(3) + i * 8, pte(address, bits));
const pc = () => reg(32);
let polls, interruptAt, calls = 0;
const { exports: blood } = await WebAssembly.instantiate(module, {env: {
  ram_read32(p) {
    if (p === irq && ++polls === interruptAt) put(irq, 1);
    return ram.readUInt32LE(p);
  },
  ram_write32: put,
  ram_read8: p => ram.readUInt8(p),
  ram_write8: (p, v) => ram.writeUInt8(v, p),
}});
blood.__wasm_call_ctors?.();

const add = 0x91000400, svc = 0xd4000541, brk = 0xd4200540;
const str = 0xf9000040, ldr = 0xf9400040, stp = 0xa8810440, ldp = 0xa8c10440;
const ldxr = 0xc85f7c40, stxr = 0xc8037c41, ldadd = 0xf8210040, ldapr = 0xf8bfc040;
const budget = 0, syscall = 1, fault = 2, illegal = 3, breakpoint = 4, alignment = 5, interrupt = 6;
const rx = 0x5b, rw = 0xd7;
function reset(...words) {
  polls = interruptAt = 0;
  ram.fill(0);
  set(cpu, -phys);
  set(cpu + 8, phys + BigInt(page));
  set(cpu + 16, irq);
  ram.fill(0xa5, cpu + 40, cpu + 72);
  put(regs + 276, 0xfeedface);
  init(32, base);
  init(2, data);
  for (let l = 0; l < 3; l++) set(leaf(l), pte((l + 2) * page, 1));
  map(0, code, rx);
  map(1, first, rw);
  map(2, second, rw);
  words.forEach((w, i) => put(code + i * 4, w));
}

// Every call must fill the entire event, charge exactly the retired prefix,
// preserve padding, and leave all four page tables and private CPU bytes intact.
function run(limit, retired, kind, address = 0n, access = 0, word = 0) {
  const count = get(cpu + 32);
  set(cpu + 24, limit);
  const tables = Buffer.from(ram.subarray(page, code));
  assert.equal(blood.blood_run(cpu, regs, ram.length), kind);
  assert.equal(get(cpu + 24), BigInt(limit) - BigInt(retired));
  assert.equal(get(cpu + 32), BigInt.asUintN(64, count + BigInt(retired)));
  assert.equal(ram.readUInt32LE(cpu + 40), kind);
  assert.equal(ram.readUInt32LE(cpu + 44), access);
  assert.equal(get(cpu + 48), address);
  assert.equal(get(cpu + 56), BigInt(word));
  assert.equal(get(cpu + 64), 0xa5a5a5a5a5a5a5a5n);
  assert.equal(ram.readUInt32LE(regs + 276), 0xfeedface);
  assert.ok(tables.equals(ram.subarray(page, code)));
  calls++;
}

reset(add, 0xd53be040, svc, brk, 0xffffffff);
set(cpu + 32, -2n);
init(32, base | 0xab00000000000000n);
for (let i = 0; i < 64; i++) set(regs + 288 + 8 * i, -100n + BigInt(i));
const vectors = Buffer.from(ram.subarray(regs + 288, regs + 800));
run(0, 0, budget);
assert.equal(pc(), base);
run(1, 1, budget);
assert.equal(reg(0), 1n);
run(0x100000005n, 2, syscall);
assert.equal(reg(0), 0xffffffffffffffffn);
assert.equal(pc(), base + 12n);
run(1, 0, breakpoint, pc(), 0, brk);
init(32, base + 16n);
run(1, 0, illegal, pc(), 0, 0xffffffff);
assert.ok(vectors.equals(ram.subarray(regs + 288, regs + 800)));

reset(add);
init(32, base + 1n);
run(1, 0, alignment, pc());
for (const va of [1n << 48n, 0xff80000000000000n | base]) {
  init(32, va);
  run(1, 0, fault, va, 2);
}
// Invalid intermediate tables, an early leaf, and a leaf outside RAM.
for (let l = 0; l < 4; l++) {
  for (const entry of [0n, pte(ram.length, l === 3 ? rx : 1), pte(code, l === 3 ? 1 : rx)]) {
    reset(add);
    set(leaf(l), entry);
    run(1, 0, fault, base, 2);
  }
}

// Exhaust the low PTE bits independently for fetch, load and store.
for (const [access, word] of [ldr, str, add].entries()) {
  for (let bits = 0; bits < 1024; bits++) {
    reset(word);
    const [valid, read, write, exec, user, , accessed, dirty] =
      Array.from({length: 8}, (_, bit) => bits & (1 << bit));
    const ok = valid && user && accessed && (!write || read) && [read, write && dirty, exec][access];
    if (access === 2) map(0, code, bits);
    else map(1, first, bits);
    if (ok) run(1, 1, budget);
    else run(1, 0, fault, access === 2 ? base : data, access);
  }
}

// Permission denial in either element of a pair and in an unaligned scalar.
// Retry in a new call after fixing the second page, without changing the PC.
for (const [word, width, store] of [[str, 8, true], [ldr, 8, false], [stp, 16, true], [ldp, 16, false]]) {
  for (let split = 1; split < width; split++) {
    reset(word);
    const start = data + BigInt(page - split);
    init(2, start);
    const bytes = Buffer.from("0123456789abcdeffedcba9876543210", "hex").subarray(0, width);
    if (store) ram.set(bytes, regs);
    else {
      ram.set(bytes.subarray(0, split), first + page - split);
      ram.set(bytes.subarray(split), second);
    }
    const before = Buffer.from(ram.subarray(regs, regs + 800));
    map(2, second, store ? rw & ~128 : rw & ~64);
    run(7, 0, fault, data + 4096n, Number(store));
    assert.ok(before.equals(ram.subarray(regs, regs + 800)));
    if (store) assert.ok(ram.subarray(first, first + page).every(x => !x));
    map(2, second, rw);
    run(1, 1, budget);
    const result = store ? Buffer.concat([ram.subarray(first + page - split, first + page),
      ram.subarray(second, second + width - split)]) : ram.subarray(regs, regs + width);
    assert.deepEqual(result, bytes);
    assert.equal(reg(2), start + (width === 16 ? 16n : 0n));
  }
}

reset(0x4c002040); // ST1 {V0.16B-V3.16B}, [X2] across two frames
init(2, data + 4096n - 19n);
ram.fill(0x37, regs + 288, regs + 352);
map(2, second, 0);
run(1, 0, fault, data + 4096n, 1);
assert.ok(ram.subarray(first, first + page).every(x => !x));
map(2, second, rw);
run(1, 1, budget);
assert.ok(ram.subarray(first + page - 19, first + page).every(x => x === 0x37));
assert.ok(ram.subarray(second, second + 45).every(x => x === 0x37));
assert.equal(ram[second + 45], 0);

reset(0xd50b7422); // DC ZVA, X2
init(2, data + 127n);
ram.fill(0xff, first, first + 129);
run(1, 1, budget);
assert.ok(ram.subarray(first + 64, first + 128).every(x => !x));
assert.equal(ram[first + 63], 255);
assert.equal(ram[first + 128], 255);

reset(ldxr, stxr, ldadd, ldapr);
init(1, 23);
set(first, 9);
run(3, 3, budget);
assert.equal(reg(3), 0n);
assert.equal(reg(0), 23n);
assert.equal(get(first), 46n);
run(1, 1, budget);
assert.equal(reg(0), 46n);
reset(ldxr, stxr);
init(1, 23);
run(1, 1, budget);
run(1, 1, budget); // trap return discards the reservation
assert.equal(reg(3), 1n);
assert.equal(get(first), 0n);
reset(ldxr, stxr);
map(1, first, rw & ~128);
run(2, 1, fault, data, 1);
assert.equal(pc(), base + 4n);
map(1, first, rw);
run(1, 1, budget);
assert.equal(reg(3), 1n);
for (const word of [ldxr, stxr, ldadd, ldapr]) {
  reset(word);
  init(2, data + 3n);
  run(1, 0, alignment, data + 3n);
}
reset(ldr);
init(2, data | 0xab00000000000000n);
run(1, 0, fault, reg(2));

// Store through an alias of the cached executable page. The very next fetch
// must see the replacement instruction. Remapping code between calls must work.
reset(0xb9000040, brk, brk);
map(1, code, rw);
init(2, data + 4n);
init(0, svc);
run(2, 2, syscall);
map(0, second, rx);
put(second + 8, add);
run(1, 1, budget);
assert.equal(reg(0), BigInt(svc) + 1n);
reset();
init(32, base + 4092n);
put(code + 4092, add);
run(2, 1, fault, data, 2);
map(1, first, rx);
put(first, svc);
run(1, 1, syscall);

// Entry poll, a straight-line block, and a taken branch back to itself.
reset();
interruptAt = 1;
run(0, 0, interrupt);
reset(...Array(65).fill(add));
interruptAt = 2;
run(65, 64, interrupt);
assert.equal(reg(0), 64n);
assert.equal(pc(), base + 256n);
reset(0x14000000);
interruptAt = 2;
run(20, 1, interrupt);
assert.equal(pc(), base);
reset(svc);
set(cpu + 16, 0);
put(irq, 1);
run(1, 1, syscall);
assert.equal(polls, 0);
console.log(`${calls} linuxcpu Wasm ABI calls passed, including all 3,072 leaf permission cases`);

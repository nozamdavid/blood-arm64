import assert from "node:assert/strict";
import { readFileSync, readSync } from "node:fs";

const [wasmPath = new URL("../build/arm64.wasm", import.meta.url), mode] = process.argv.slice(2);
const wasm = readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(wasm, {});
const e = instance.exports;
e.__wasm_call_ctors?.();
const slotCount = 110;
const frameSize = slotCount * 8;

function withBuffers(size, test) {
  const pointers = [];
  function allocate(length) {
    const ptr = e.blood_alloc(length, 16) >>> 0;
    assert.ok(ptr);
    pointers.push([ptr, length]);
    return ptr;
  }
  try {
    const frame = allocate(frameSize);
    const data = allocate(size);
    const perms = allocate(size);
    const slots = () => new BigUint64Array(e.memory.buffer, frame, slotCount);
    const frameBytes = () => Buffer.from(e.memory.buffer, frame, frameSize);
    const ram = () => Buffer.from(e.memory.buffer, data, size);
    const flags = () => Buffer.from(e.memory.buffer, perms, size);
    test({ frame, data, perms, slots, frameBytes, ram, flags });
  } finally {
    for (const [ptr, length] of pointers.reverse()) e.blood_free(ptr, length);
  }
}

function sameBytes(actual, expected, label) {
  if (!actual.equals(expected)) {
    const i = actual.findIndex((byte, offset) => byte !== expected[offset]);
    assert.fail(`${label} byte +0x${i.toString(16)}: Wasm=${actual[i]} expected=${expected[i]}`);
  }
}

function smoke() {
  const base = 0x100001000n;
  const size = 128;
  const add = 0x91000400; // add x0, x0, #1
  const str = 0xf9000020; // str x0, [x1]
  const svc = 0xd4000541; // svc #42
  const brk = 0xd4200540; // brk #42
  const simd = 0x4e228420; // add v0.16b, v1.16b, v2.16b
  const fp = 0x1e622820; // fadd d0, d1, d2
  const mrs = 0xd53bd040; // mrs x0, tpidr_el0
  const ldxr = 0xc85f7c20; // ldxr x0, [x1]
  const crc = 0x1ac24020; // crc32b w0, w1, w2
  let calls = 0;

  withBuffers(size, ({ frame, data, perms, slots, ram, flags }) => {
    const step = (word, count = slotCount) => e.arm64_step_full(frame, count, word);
    const tick = (permSize = size) => e.arm64_tick_full(frame, slotCount, data, size, perms, permSize, base);
    const legacyTick = () => e.arm64_tick(frame, 34, data, size, perms, size, base);
    const run = (budget) => e.arm64_run_full(frame, slotCount, data, size, perms, size, base, budget);
    const result = (status, retired) => (BigInt(status) << 32n) | BigInt(retired);

    function check(label, call, status, changes = {}, store) {
      const expected = slots().slice();
      const memory = Buffer.from(ram());
      const permissions = Buffer.from(flags());
      for (const [slot, value] of Object.entries(changes)) expected[Number(slot)] = value;
      if (store) memory.writeBigUInt64LE(store.value, store.offset);
      assert.equal(call(), status, label);
      assert.deepEqual(slots(), expected, label);
      sameBytes(ram(), memory, `${label} memory`);
      sameBytes(flags(), permissions, `${label} permissions`);
      calls++;
    }

    function reset(...words) {
      slots().fill(0n);
      slots()[0] = 41n;
      slots()[1] = base + 64n;
      slots()[31] = base + 128n;
      slots()[32] = base;
      slots()[106] = 9n;
      ram().fill(0);
      flags().fill(5, 0, 64);
      flags().fill(3, 64);
      words.forEach((word, i) => ram().writeUInt32LE(word, i * 4));
    }

    reset();
    slots()[36] = 0x0101010101010101n;
    slots()[37] = 0x0303030303030303n;
    slots()[38] = 0x0202020202020202n;
    slots()[39] = 0x0404040404040404n;
    slots()[100] = 0xfedcba9876543210n;
    for (const [label, word] of [["SIMD", simd], ["FP", fp], ["system", mrs]]) {
      check(`legacy ${label} refusal`, () => e.arm64_step(frame, 34, word), 1);
    }
    check("full-frame SIMD low and high halves", () => step(simd), 0, {
      32: base + 4n, 34: 0x0303030303030303n, 35: 0x0707070707070707n, 106: 10n,
    });
    slots()[36] = 0x3ff8000000000000n; // 1.5
    slots()[38] = 0x4000000000000000n; // 2.0
    slots()[98] = 0x00400000n;
    slots()[99] = 0x10n;
    check("full-frame scalar FP and sticky FPSR", () => step(fp), 0, {
      32: base + 8n, 34: 0x400c000000000000n, 35: 0n, 106: 11n,
    });
    check("full-frame TLS read", () => step(mrs), 0, {
      0: 0xfedcba9876543210n, 32: base + 12n, 106: 12n,
    });
    check("full-frame syscall", () => step(svc), 6, { 32: base + 16n, 106: 13n });
    check("full-frame breakpoint", () => step(brk), 7);

    reset(ldxr);
    ram().writeBigUInt64LE(0x8877665544332211n, 64);
    check("legacy exclusive load refusal", legacyTick, 1);
    check("full-frame exclusive load and reservation", tick, 0, {
      0: 0x8877665544332211n, 32: base + 4n, 102: 8n, 103: base + 64n,
      104: 0x8877665544332211n, 106: 10n,
    });
    check("full-frame CLREX", () => step(0xd5033f5f), 0, {
      32: base + 8n, 102: 0n, 103: 0n, 104: 0n, 106: 11n,
    });

    reset();
    slots()[1] = 0n;
    check("baseline mask refuses CRC32", () => step(crc), 1);
    slots()[101] = 0x20n;
    check("unrelated mask refuses CRC32", () => step(crc), 1);
    slots()[101] = 0x10n;
    check("CRC32 mask enables CRC32", () => step(crc), 0, { 0: 0n, 32: base + 4n, 106: 10n });

    const tag = 0xab00000000000000n;
    reset();
    slots()[1] |= tag;
    check("old BR preserves tag", () => step(0xd61f0020), 0, {32: slots()[1], 106: 10n});
    slots()[107] = 1n;
    check("new BLR clears tag at entry and target", () => step(0xd63f0020), 0, {
      30: base + 68n, 32: base + 64n, 106: 11n,
    });
    for (let size = 0; size < 4; size++) {
      reset(0x38bfc020 + size * 0x40000000); // LDAPR{B,H} W0/X0, [X1]
      const value = 0x8877665544332211n;
      ram().writeBigUInt64LE(value, 64);
      check("old LDAPR refusal", tick, 1);
      slots()[107] = 1n;
      slots()[1] |= tag;
      check("new profile preserves data tag", tick, 4);
      slots()[107] = 3n;
      check("LDAPR with data TBI0 and LSE off", tick, 0, {
        0: BigInt.asUintN(8 << size, value), 32: base + 4n, 106: 10n,
      });
    }

    reset();
    check("wrong frame length", () => step(add, 109), 2);
    for (const [slot, value] of [[33, 1n], [98, 1n << 32n], [99, 1n << 32n], [101, 1024n], [102, 3n], [107, 4n]]) {
      slots()[slot] = value;
      check(`invalid frame slot ${slot}`, () => step(add), 2);
      slots()[slot] = 0n;
    }

    reset(add, str, svc, brk);
    check("zero budget", () => run(0), result(0, 0));
    check("batch budget", () => run(2), result(0, 2), {
      0: 42n, 32: base + 8n, 106: 11n,
    }, { value: 42n, offset: 64 });
    check("batch stops and retires on SVC", () => run(5), result(6, 1), { 32: base + 12n, 106: 12n });
    check("batch stops at unretired BRK", () => run(5), result(7, 0));

    reset(add, str);
    flags()[71] = 1;
    check("batch commits prefix before a store permission fault", () => run(2), result(5, 1), {
      0: 42n, 32: base + 4n, 106: 10n,
    });
    check("tick repeats the precise store fault", tick, 5);
    slots()[32] = base + 2n;
    check("unaligned fetch", tick, 3);
    slots()[32] = base + BigInt(size);
    check("out-of-bounds fetch", tick, 4);
    check("invalid map", () => tick(size - 1), 2);
  });
  console.log(`${calls} independent Wasm ABI smoke calls passed`);
}

function readExact(buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(0, buffer, offset, buffer.length - offset, null);
    assert.ok(count, "truncated native corpus stream");
    offset += count;
  }
  return buffer;
}

function compareCorpus() {
  const header = readExact(Buffer.alloc(16));
  const size = header.readUInt32LE(0);
  const count = header.readUInt32LE(4);
  const base = header.readBigUInt64LE(8);
  assert.ok(size >= 4 && count > 0);
  const image = readExact(Buffer.alloc(size));
  const permissions = readExact(Buffer.alloc(size));
  const changedImage = Buffer.alloc(size);
  // Word, exit status, memory-changed flag, pre-step and post-step slots.
  const record = Buffer.alloc(12 + 2 * frameSize);
  const before = record.subarray(12, 12 + frameSize);
  const expected = record.subarray(12 + frameSize);
  let retired = 0;

  withBuffers(size, ({ frame, data, perms, frameBytes, ram, flags }) => {
    flags().set(permissions);
    for (let i = 0; i < count; i++) {
      readExact(record);
      const word = record.readUInt32LE(0);
      const status = record.readUInt32LE(4);
      const changed = record.readUInt32LE(8);
      const label = `case ${i + 1} word=0x${word.toString(16).padStart(8, "0")}`;
      image.writeUInt32LE(word, 0);
      const memory = changed ? readExact(changedImage) : image;
      frameBytes().set(before);
      ram().set(image);

      const actual = e.arm64_tick_full(frame, slotCount, data, size, perms, size, base);
      assert.equal(actual, status, `${label} status`);
      const out = frameBytes();
      if (!out.equals(expected)) {
        const index = out.findIndex((byte, offset) => byte !== expected[offset]) >> 3;
        assert.equal(
          out.readBigUInt64LE(index * 8), expected.readBigUInt64LE(index * 8), `${label} slot ${index}`,
        );
      }
      sameBytes(ram(), memory, `${label} memory`);
      sameBytes(flags(), permissions, `${label} permissions`);
      if (actual === 0 || actual === 6) retired++;
    }
  });
  assert.equal(readSync(0, record, 0, 1, null), 0, "unexpected trailing corpus data");
  console.log(`${count.toLocaleString("en-US")} Wasm ticks matched native across ${slotCount} slots, exits, and ${size.toLocaleString("en-US")} memory bytes per case (${retired.toLocaleString("en-US")} retired)`);
}

console.log(`Wasm module size is ${wasm.length.toLocaleString("en-US")} bytes`);
smoke();
if (mode === "--corpus") compareCorpus();

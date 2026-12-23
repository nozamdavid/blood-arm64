import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Engine } from "./engine.mjs";

const { instance } = await WebAssembly.instantiate(
  await readFile(new URL("../build/arm64.wasm", import.meta.url)), {});
const e = instance.exports;
e.__wasm_call_ctors?.();
const entry = 0x10000n, stop = 0xd4000001;
let checks = 0;

function pair(test, base = entry, size = 128) {
  const ref = new Engine(e, base, size, { jit: false });
  const jit = new Engine(e, base, size);
  const batch = new Engine(e, base, size);
  function both(setup) {
    for (const m of [ref, jit, batch]) setup(m);
  }
  function program(words) {
    both(m => {
      const code = new DataView(m.data.buffer, m.data.byteOffset, m.data.byteLength);
      words.forEach((word, i) => code.setUint32(i * 4, word, true));
      m.perms.fill(4, 0, words.length * 4);
      m.slots[32] = base;
    });
  }
  function check(budget, status, steps) {
    const expected = ref.run(budget);
    const actual = jit.run(budget);
    assert.deepEqual(actual, expected);
    assert.deepEqual(batch.runInterpreted(budget), expected);
    assert.deepEqual(batch.slots, ref.slots);
    assert.deepEqual(batch.data, ref.data);
    assert.deepEqual(batch.perms, ref.perms);
    assert.deepEqual(actual, { status, steps });
    assert.deepEqual(jit.slots, ref.slots);
    assert.deepEqual(jit.data, ref.data);
    assert.deepEqual(jit.perms, ref.perms);
    assert.equal(jit.stats.disabled, 0);
    checks++;
  }
  try {
    test({ both, program, check, jit });
  } finally {
    batch.close();
    ref.close();
    jit.close();
  }
}

const guest = await readFile(new URL("../guest/sum.bin", import.meta.url));
for (const count of [0, 5]) {
  pair(({ both, check, jit }) => {
    const retired = 3 + 5 * count;
    for (let budget = 0; budget <= retired + 1; budget++) {
      both(m => {
        m.data.fill(0);
        m.data.set(guest);
        m.perms.fill(4, 0, guest.length);
        m.perms.fill(1, 0x10000, 0x10014);
        m.perms.fill(2, 0x10100);
        const data = new DataView(m.data.buffer, m.data.byteOffset);
        [3, 5, 7, 11, 13].forEach((x, i) => data.setUint32(0x10000 + 4 * i, x, true));
        m.slots.fill(0n);
        m.slots.set([0x20000n, BigInt(count), 0x20100n]);
        m.slots[32] = entry;
      });
      const prior = jit.stats.translated;
      check(budget, budget > retired ? 1 : 0, Math.min(budget, retired));
      if (budget > retired) {
        assert.equal(jit.slots[32], 0x10020n);
        assert.equal(jit.data[0x10100], count ? 39 : 0);
        assert.equal(jit.stats.translated - prior, count ? 22 : 2);
      }
    }
  }, entry, 0x10108);
}

// Every arithmetic mode, maximal legal shifts, aliases and register 31.
// The next word is unsupported so a one-step budget must take the JIT path.
pair(({ program, both, check, jit }) => {
  const values = [0n, 1n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0x100000000n,
    0x7fffffffffffffffn, 0x8000000000000000n, 0xffffffffffffffffn];
  function compare(word) {
    program([word, stop]);
    for (const [i, value] of values.entries()) {
      both(m => {
        m.slots[0] = value;
        m.slots[8] = value;
        m.slots[1] = values[(i + 2) % values.length];
        m.slots[31] = values[(i + 1) % values.length];
        m.slots[32] = entry;
        m.slots[33] = 0x90000000n;
      });
      const before = jit.stats.translated;
      check(1, 0, 1);
      assert.equal(jit.stats.translated, before + 1);
    }
  }
  for (let mode = 0; mode < 8; mode++) {
    for (const tail of [0x400, 0x7fffff])
      compare((mode << 29) | 0x11000000 | tail);
    for (let kind = 0; kind < 3; kind++) {
      for (const amount of [0, mode >= 4 ? 63 : 31]) {
        for (const regs of [0x10000, 0x103ff, 0x1f0001]) {
          compare((mode << 29) | 0x0b000000 | (kind << 22) | (amount << 10) | regs);
        }
      }
    }
  }
  for (const word of [0x52bfffe0, 0xd2ffffe1, 0x5280001f, 0x14000000, 0x15ffffff,
    0x16000000, 0x17ffffff, 0x54000040, 0x54ffffe1, 0x34000080, 0xb5ffffe0,
    0xb400005f, 0x3500005f, 0x3470c13f, 0xb5000048]) compare(word);
});

// Exercise data dependencies within a block and all Rt values on exits.
// Execution ends with the branch, even when it targets an unmapped address.
pair(({ program, both, check, jit }) => {
  let seed = 0x54a64;
  function draw() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  }
  for (let mode = 0; mode < 4; mode++) {
    for (let rt = 0; rt < 32; rt++) {
      const code = [];
      for (let i = 0; i < 31; i++) {
        const word = draw();
        if (word & 1) {
          code.push(0x11000000 | (draw() & 0xe07fffff));
        } else {
          const count = draw() % (word >>> 31 ? 64 : 32);
          code.push(0x0b000000 | (word & 0xe01f03ff) | ((draw() % 3) << 22) | (count << 10));
        }
      }
      code.push(0x34000000 | ((mode & 2) << 30) | ((mode & 1) << 24) | (draw() & 0xffffe0) | rt);
      program(code);
      const regs = Array.from({ length: 32 }, () => (BigInt(draw()) << 32n) | BigInt(draw()));
      both(m => m.slots.set(regs));
      const before = jit.stats.translated;
      check(32, 0, 32);
      assert.equal(jit.stats.translated, before + 32);
    }
  }
});

pair(({ program, check, both, jit }) => {
  // Budget in the middle of a block, then continue over interpreted ORR.
  program([0x91000400, 0x91000400, 0xaa0003e1, 0xd1000421, stop]);
  check(1, 0, 1);
  check(5, 1, 3);
  assert.equal(jit.slots[1], 1n);
  assert.equal(jit.stats.translated, 2);

  for (const reserved of [0x0bc00000, 0x0b008000, 0x52c00000, 0x54000010]) {
    program([0x91000400, reserved]);
    check(2, 1, 1);
  }
  program([0x91000400, 0xb9400001]); // ADD, then LDR W1,[X0]
  for (const [address, status] of [[entry + 1n, 3], [entry - 4n, 4], [entry + 64n, 5]]) {
    both(m => { m.slots[0] = address - 1n; m.slots[32] = entry; });
    check(2, status, 1);
  }
  program([0x91000400, 0xf9000020]); // ADD, then STR X0,[X1] across denied byte
  both(m => {
    m.slots[1] = entry + 64n;
    m.perms.fill(2, 64, 71);
    m.data.fill(0x55, 64, 72);
  });
  check(2, 5, 1);
  assert.ok(jit.data.slice(64, 72).every(x => x === 0x55));

  program([0x91000400, 0x91000400]);
  both(m => { m.slots[32] += 1n; });
  check(2, 3, 0);
  both(m => { m.slots[32] = entry; m.slots[33] = 1n; });
  check(2, 2, 0);
});

// Only an uninterrupted self-loop can reuse validation. A host edit between
// calls must invalidate the block, even when PC still points to its start.
pair(({ program, both, check, jit }) => {
  program([0x91000400, 0x17ffffff]); // add x0,x0,#1; b -4
  check(200, 0, 200);
  assert.equal(jit.slots[0], 100n);
  assert.equal(jit.stats.blocks, 100);
  both(m => { m.data[1] = 8; }); // add x0,x0,#2
  check(5, 0, 5);
  assert.equal(jit.slots[0], 106n);
  assert.equal(jit.stats.invalidated, 1);
  check(1, 0, 1);
  both(m => { m.perms[3] = 0; });
  check(2, 5, 0);
});

// A guest store overwrites the second word of a live cached block.
// Run the rewritten code, revoke one byte of X, and retry after restoring X.
pair(({ program, both, check, jit }) => {
  program([0x91000400, 0x91000400, 0xb9000022, 0x17fffffd]);
  both(m => {
    m.perms.fill(6, 4, 8);
    m.slots[1] = entry + 4n;
    m.slots[2] = 0x91001000n; // ADD X0,X0,#4
  });
  check(6, 0, 6);
  assert.equal(jit.slots[0], 7n);
  assert.equal(jit.stats.invalidated, 1);
  both(m => { m.slots[32] = entry; m.perms[7] = 2; });
  check(2, 5, 1);
  assert.equal(jit.stats.invalidated, 2);
  both(m => { m.perms[7] = 6; });
  check(1, 0, 1);
});

pair(({ program, check, jit }) => {
  program([0x91000400, 0x91000400]);
  check(3, 4, 2);
  assert.equal(jit.slots[32], 0n);
}, 0xfffffffffffffff8n, 8);

pair(({ program, check, jit }) => {
  program(Array(33).fill(0x91000400));
  check(35, 4, 33);
  assert.equal(jit.stats.blocks, 2);
}, entry, 132);

assert.throws(() => new Engine(e, 0xfffffffffffffffen, 3), RangeError);
console.log(`${checks} JIT/interpreter checks passed, including every sum budget and guest code rewrite`);

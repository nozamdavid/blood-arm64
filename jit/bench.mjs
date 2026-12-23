import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Engine } from "./engine.mjs";

const { instance } = await WebAssembly.instantiate(
  await readFile(new URL("../build/arm64.wasm", import.meta.url)), {});
const e = instance.exports;
e.__wasm_call_ctors?.();
const base = 0x10000n;
const samples = 9;
const median = xs => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function measure(label, code, iterations, steps, result) {
  const input = 0x10000;
  const output = input + 4 * iterations;
  const engines = [false, true, false].map(jit => new Engine(e, base, output + 8, { jit }));
  for (const m of engines) {
    m.data.set(code);
    m.perms.fill(4, 0, code.length);
    m.perms.fill(1, input, output);
    m.perms.fill(2, output);
    const mem = new DataView(m.data.buffer, m.data.byteOffset);
    for (let i = input; i < output; i += 4) mem.setUint32(i, 1, true);
  }
  const times = [[], [], []];
  for (let sample = 0; sample < samples + 2; sample++) {
    // Rotate order. Exclude the first two runs, including compilation.
    for (let j = 0; j < engines.length; j++) {
      const i = (sample + j) % engines.length;
      const m = engines[i];
      m.slots.fill(0n);
      m.slots.set([base + BigInt(input), BigInt(iterations), base + BigInt(output)]);
      m.slots[32] = base;
      m.data.fill(0, output);
      const start = performance.now();
      const exit = i === 2 ? m.runInterpreted(steps) : m.run(steps);
      const duration = performance.now() - start;
      if (sample >= 2) times[i].push(duration);
      assert.deepEqual(exit, { status: 0, steps });
      assert.equal(m.slots[3], BigInt(result));
      assert.equal(m.stats.disabled, 0);
    }
    for (const other of engines.slice(1)) {
      assert.deepEqual(engines[0].slots, other.slots);
      assert.deepEqual(engines[0].data, other.data);
    }
  }
  const [ref, jit, batch] = times.map(median);
  console.log(`${label}: ${steps} retired, Blood tick ${ref.toFixed(2)} ms, Blood run ${batch.toFixed(2)} ms, JIT ${jit.toFixed(2)} ms, ` +
    `${(ref / jit).toFixed(2)}x vs tick, ${(batch / jit).toFixed(2)}x vs run, ${engines[1].stats.translated / (samples + 2)} translated/run`);
  for (const m of engines) m.close();
}

console.log(`${process.version} ${process.platform} ${process.arch}, median of ${samples} warm runs`);
// ADD X3,X3,#1 x30, SUBS X1,X1,#1, B.NE back 31 words.
const loop = Buffer.alloc(32 * 4);
for (let i = 0; i < 30; i++) loop.writeUInt32LE(0x91000463, i * 4);
loop.writeUInt32LE(0xf1000421, 120);
loop.writeUInt32LE(0x54fffc21, 124);
measure("32-word loop", loop, 20000, 640000, 600000);
const sum = await readFile(new URL("../guest/sum.bin", import.meta.url));
measure("sum, 100000 ones", sum, 100000, 500003, 100000);

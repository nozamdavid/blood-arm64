// Run via trace_oracle.py. Compare every retirement and inject precise faults.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const vectors = JSON.parse(readFileSync(0, "utf8"));
const bytes = readFileSync(new URL("../build/arm64.wasm", import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;
e.__wasm_call_ctors?.();

const code = Buffer.from(vectors.code, "hex");
const base = BigInt(vectors.base);
const offset = vectors.data - vectors.base;
const size = offset + 4096;
const frameBytes = 34 * 8;
const frame = e.blood_alloc(frameBytes, 16) >>> 0;
const data = e.blood_alloc(size, 16) >>> 0;
const perms = e.blood_alloc(size, 16) >>> 0;
assert.ok(frame && data && perms);
const cpu = () => new BigUint64Array(e.memory.buffer, frame, 34);
const ram = () => Buffer.from(e.memory.buffer, data, size);
const flags = () => Buffer.from(e.memory.buffer, perms, size);
const tick = () => e.arm64_tick(frame, 34, data, size, perms, size, base);
const read = 1, write = 2, execute = 4;
let steps = 0, denials = 0;

function deny(index, bit, label) {
  const saved = flags()[index];
  flags()[index] &= ~bit;
  const before = cpu().slice();
  const memory = Buffer.from(ram());
  assert.equal(tick(), 5, label);
  assert.deepEqual(cpu(), before, label);
  assert.ok(memory.equals(ram()), label);
  flags()[index] = saved;
  denials++;
}

try {
  for (const [first, ...rest] of vectors.runs) {
    const input = Buffer.from(first.data, "hex");
    const end = offset + input.length;
    ram().fill(0);
    ram().set(code);
    ram().set(input, offset);
    flags().fill(0);
    flags().fill(execute, 0, code.length);
    flags().fill(read | write, offset, end);
    cpu().set(first.cpu.map(BigInt));
    for (const [index, next] of rest.entries()) {
      const pc = Number(cpu()[32] - base);
      const label = `words=${input.length / 8} step=${index + 1} pc=+${pc}`;
      deny(pc + (index % 4), execute, label);
      // The load and store each touch eight bytes. Deny one byte, then
      // restore access and retry the same instruction against the oracle.
      if (pc === 0 || pc === 8) {
        const address = Number(cpu()[0] - base);
        deny(address + (Math.floor(index / 6) % 8), pc === 0 ? read : write, label);
      }
      assert.equal(tick(), 0, label);
      assert.deepEqual([...cpu()], next.cpu.map(BigInt), label);
      assert.equal(ram().toString("hex", offset, end), next.data, label);
      steps++;
    }
  }
  console.log(`${steps} Wasm steps matched Unicorn, ${denials} permission faults preserved CPU and memory`);
} finally {
  e.blood_free(perms, size);
  e.blood_free(data, size);
  e.blood_free(frame, frameBytes);
}

// Replay every possible prefix from the same initial state. Reuse the engine
// so a short budget can cut across previously cached multi-instruction blocks.
const { Engine } = await import("../jit/engine.mjs");
const engine = new Engine(e, base, size);
let prefixes = 0;
try {
  for (const trace of vectors.runs) {
    const input = Buffer.from(trace[0].data, "hex");
    const end = offset + input.length;
    engine.data.fill(0);
    engine.data.set(code);
    engine.perms.fill(0);
    engine.perms.fill(execute, 0, code.length);
    engine.perms.fill(read | write, offset, end);
    const initial = trace[0].cpu.map(BigInt);
    for (const [budget, expected] of trace.entries()) {
      for (const method of ["run", "runInterpreted"]) {
        engine.slots.set(initial);
        engine.data.set(input, offset);
        const label = `${method} words=${input.length / 8} budget=${budget}`;
        assert.deepEqual(engine[method](budget), { status: 0, steps: budget }, label);
        assert.deepEqual([...engine.slots], expected.cpu.map(BigInt), label);
        const actual = Buffer.from(engine.data.subarray(offset, end));
        assert.equal(actual.toString("hex"), expected.data, label);
      }
      prefixes++;
    }
  }
  assert.ok(engine.stats.translated > 0 && engine.stats.ticks > 0);
  console.log(`${prefixes} prefixes matched Unicorn in both the JIT and batched interpreter`);
} finally {
  engine.close();
}

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const bytes = await readFile(new URL("../build/arm64.wasm", import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;
e.__wasm_call_ctors?.();
const size = 34 * 8;
const ptr = e.blood_alloc(size, 16) >>> 0;
assert.ok(ptr);
const slots = () => new BigUint64Array(e.memory.buffer, ptr, 34);
try {
  slots().fill(0n);
  slots()[31] = 0x100000000n;
  slots()[32] = 0xfffffffffffffffcn;
  assert.equal(e.arm64_step(ptr, 34, 0xd10007ff), 0); // sub sp, sp, #1
  assert.equal(slots()[31], 0xffffffffn);
  assert.equal(slots()[32], 0n);
  assert.equal(e.arm64_step(ptr, 34, 0x310007e1), 0); // adds w1, wsp, #1
  assert.equal(slots()[1], 0n);
  assert.equal(slots()[32], 4n);
  assert.equal(slots()[33], 0x60000000n);
  const before = slots().slice();
  assert.equal(e.arm64_step(ptr, 34, 0xd4000001), 1); // svc #0
  assert.equal(e.arm64_step(ptr, 33, 0x91000401), 2);
  assert.deepEqual(slots(), before);
  slots()[33] = 1n; // reserved NZCV bits
  const invalid = slots().slice();
  assert.equal(e.arm64_step(ptr, 34, 0x91000401), 2);
  assert.deepEqual(slots(), invalid);
  console.log("Wasm step and rejection checks passed");
} finally {
  e.blood_free(ptr, size);
}

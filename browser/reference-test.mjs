import assert from "node:assert/strict";
import { guestCommands } from "./guest.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { createKernel } from "../build/browser/reference/node.mjs";
import { installDispatch } from "../build/browser/reference/_chunks/core.mjs";
import { codePage, makeDispatch } from "../build/browser/reference/dispatch.mjs";

// A miniature kw_emu.h Sv48 mapping: task page at VA 0x7000, initially RX.
const mem = new DataView(new ArrayBuffer(6 * 4096));
mem.setBigUint64(8, 4096n, true);
for (let table = 1; table < 4; table++) {
  mem.setBigUint64(table * 4096, BigInt((table + 1) * 1024 + 1), true);
}
const leaf = 4 * 4096 + 7 * 8;
for (let bits = 0; bits < 256; bits++) {
  mem.setBigUint64(leaf, BigInt(5 * 1024 + bits), true);
  const executable = (bits & 0x59) === 0x59 && (bits & 6) !== 4;
  assert.equal(codePage(mem, 0, 0x7004n), executable ? 5 * 4096 : null);
}
assert.equal(codePage(mem, 0, 0x7001n), null);
assert.equal(codePage(mem, 0, 1n << 48n), null);
mem.setBigUint64(4096, 9n, true);
assert.equal(codePage(mem, 0, 0x7000n), null);

const bytes = await readFile(new URL("../build/browser/reference/arm64.wasm", import.meta.url));
// A retired ADD followed by a faulting store must retain the unused budget.
// Check IRQ entry, reference rejection, and detection of a bad audit result.
{
  const { dispatch, stats } = await makeDispatch(bytes);
  const regs = 1024, pc = regs + 256, data = 5 * 4096;
  mem.setBigUint64(4096, 2049n, true);
  mem.setBigUint64(leaf, BigInt(5 * 1024 + 0x5b), true);
  mem.setBigUint64(16, 64n, true);
  mem.setBigUint64(24, 5n, true);
  mem.setBigUint64(32, 99n, true);
  mem.setBigUint64(pc, 0x7000n, true);
  mem.setUint32(data, 0x91000400, true);      // ADD X0, X0, #1
  mem.setUint32(data + 4, 0xf9000020, true);  // STR X0, [X1]
  const kernel = { memory: mem, exports: { kw_stock() {
    assert.equal(mem.getBigUint64(24, true), 1n);
    assert.equal(mem.getBigUint64(pc, true), 0x7004n);
    return 2;
  } } };
  const run = fn => fn(kernel, 0n, BigInt(regs));
  assert.equal(run(dispatch), 2);
  assert.equal(stats.blood, 1);
  assert.equal(stats.kwemu, 0);
  assert.equal(stats.faults, 1);
  assert.equal(mem.getBigUint64(regs, true), 1n);
  assert.equal(mem.getBigUint64(24, true), 4n);
  assert.equal(mem.getBigUint64(32, true), 100n);
  mem.setUint32(64, 1, true);
  mem.setBigUint64(pc, 0x7000n, true);
  kernel.exports.kw_stock = () => 6;
  assert.equal(run(dispatch), 6);
  assert.equal(mem.getBigUint64(pc, true), 0x7000n);
  mem.setUint32(64, 0, true);
  mem.setUint32(data, 0x9200fc00, true); // reserved logical immediate
  kernel.exports.kw_stock = () => 3;
  const before = new Uint8Array(mem.buffer).slice();
  assert.equal(run(dispatch), 3);
  assert.equal(stats.unsupported, 1);
  assert.deepEqual(new Uint8Array(mem.buffer), before);
  const audit = await makeDispatch(bytes, { audit: true });
  mem.setUint32(data, 0x91000400, true);
  kernel.exports.kw_stock = () => {
    mem.setBigUint64(24, 0n, true);
    return 0; // deliberately dropped the ADD
  };
  assert.throws(() => run(audit.dispatch), /Divergence at PC 0x7000 word 0x91000400 byte 0/);
}

const script = [...guestCommands, "poweroff", ""].join("\n");
for (const audit of [false, true]) {
  const { dispatch, stats, fallbacks } = await makeDispatch(bytes, { audit });
  installDispatch(dispatch);
  let log = "";
  const decode = new TextDecoder();
  const timeout = setTimeout(() => {
    console.error(log.slice(-1024), stats);
    process.exit(1);
  }, 60000);
  const vm = await createKernel({
    memoryMiB: 256, cpus: 1, jit: false,
    onOutput: chunk => { log += decode.decode(chunk, { stream: true }); },
  });
  vm.write(script);
  const exit = await vm.exited;
  clearTimeout(timeout);
  assert.equal(exit.kind, "halt", exit.error?.stack ?? log.slice(-1024));
  assert.equal(exit.code, 0);
  assert.match(log.replaceAll("\r", ""), /\nLinux aarch64\n42\n/);
  assert.match(log.replaceAll("\r", ""), /\nprofile=42\n/);
  assert.ok(stats.blood && stats.kwemu && stats.faults);
  assert.equal(stats.unsupported, 0, "unexpected fallback on a register instruction");
  assert.equal(stats.compared, audit ? stats.blood : 0);
  console.log(audit ? "Lockstep" : "Hybrid", stats);
  if (audit) {
    const lines = [...fallbacks].sort((a,b) => b[1]-a[1]).map(([word,count]) =>
      word.toString(16).padStart(8, "0") + "\t" + count);
    await writeFile(new URL("../build/browser/fallbacks.tsv", import.meta.url), lines.join("\n")+"\n");
    console.log(fallbacks.size, "distinct words passed to kwemu at least once");
  }
}

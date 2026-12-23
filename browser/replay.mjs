// Feed each 8c60aa6 one-step fixture through the actual Linux CPU, using
// public ABI 7 state, one RX and two RW pages mapped at VA 0x10000.
import { readFileSync } from "node:fs";
import { makeDispatch } from "./site/dispatch.mjs";

export async function linuxReplay() {
  const wasm = name => readFileSync(new URL("../build/browser/blood/" + name, import.meta.url));
  const { dispatch } = await makeDispatch(wasm("arm64.wasm"), wasm("ram.wasm"));
  const kernel = { memory: new WebAssembly.Memory({ initial: 1 }) };
  const ram = Buffer.from(kernel.memory.buffer);
  const regs = 512, page = 4096;
  ram.writeBigUInt64LE(4096n, 8);
  for (let i = 1; i < 4; i++) ram.writeUInt32LE((i+1)*1024 + 1, i*page);
  for (let i = 0; i < 3; i++) ram.writeUInt32LE((i+5)*1024 + (i ? 0xd7 : 0x5b), 4*page + (16+i)*8);
  const initialTables = Buffer.from(ram.subarray(page, 5*page));
  const expected = Buffer.alloc(800);
  function pack(buf, slots) {
    slots.copy(buf, 0, 0, 268);
    slots.copy(buf, 268, 98*8, 98*8+4);
    slots.copy(buf, 272, 99*8, 99*8+4);
    slots.copy(buf, 280, 100*8, 101*8);
    slots.copy(buf, 288, 34*8, 98*8);
  }
  return (before, after) => {
    const task = ram.subarray(regs, regs+800);
    pack(task, before);
    pack(expected, after);
    before.copy(ram, 5*page, 880);
    ram.writeBigUInt64LE(1n, 24);
    ram.writeBigUInt64LE(0n, 32);
    ram.fill(0, 40, 64);
    const event = dispatch(kernel, 0n, BigInt(regs));
    const addr = ram.readBigUInt64LE(48);
    const fault = addr >= 0x10000n && addr < 0x13000n ? 5 : 4;
    const status = [0, 6, fault, 1, 7, 3][event];
    let issue;
    if (!expected.equals(task)) issue = "task byte " + task.findIndex((v,i) => v !== expected[i]);
    else if (!ram.subarray(5*page, 8*page).equals(after.subarray(880))) issue = "guest memory";
    else if (ram.readBigUInt64LE(32) !== after.readBigUInt64LE(106*8)) issue = "retirement";
    else if (!initialTables.equals(ram.subarray(page, 5*page))) issue = "page tables";
    return { status, issue };
  };
}

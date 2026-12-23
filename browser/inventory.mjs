// Replay the Linux or flat-memory ABI. No hybrid dispatch, kernel or fallback.
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { createGunzip } from "node:zlib";
const url = name => new URL("../build/browser/" + name, import.meta.url);
import { linuxReplay } from "./replay.mjs";
const frameBytes = 880, imageBytes = 3 * 4096;
const recordBytes = 8 + 2 * (frameBytes + imageBytes);
const linux = process.argv.includes("--browser");
const replay = linux ? await linuxReplay() : flatReplay();
function flatReplay() {
  const module = new WebAssembly.Module(readFileSync(url("../arm64.wasm")));
  const { exports: b } = new WebAssembly.Instance(module);
  b.__wasm_call_ctors?.();
  const ptr = b.blood_alloc(frameBytes + 2 * imageBytes, 16) >>> 0;
  if (!ptr) throw Error("No execution buffer");
  const data = ptr + frameBytes, perms = data + imageBytes;
  const view = () => Buffer.from(b.memory.buffer, ptr, frameBytes + 2 * imageBytes);
  return (before, after, mask) => {
    view().set(mask, perms - ptr);
    view().set(before);
    const status = b.arm64_tick_full(ptr, 110, data, imageBytes, perms, imageBytes, 0x10000n);
    const got = view().subarray(0, before.length);
    let issue;
    if (!got.equals(after)) issue = "state byte " + got.findIndex((v,i) => v !== after[i]);
    if (!view().subarray(perms - ptr).equals(mask)) issue = "mutated permissions";
    return { status, issue };
  };
}
const groups = { retired: 0, rejected: 0, fault: 0, breakpoint: 0, unsupported: 0, different: 0 };
const issues = [];
function check(record) {
  const word = record.readUInt32LE(0), ref = record.readUInt32LE(4);
  const mid = 8 + frameBytes + imageBytes;
  const before = record.subarray(8, mid);
  if ((before.readBigUInt64LE(107*8) === 1n) !== linux) throw Error("Select the matching --browser profile");
  let { status, issue } = replay(before, record.subarray(mid), mask);
  if (status !== ref) {
    issue = status === 1 ? "unsupported" : "exit";
  }
  if (issue) {
    groups[issue === "unsupported" ? "unsupported" : "different"]++;
    issues.push([word.toString(16).padStart(8, "0"), ref, status, issue].join("\t"));
  } else if (ref === 1) groups.rejected++;
  else if (ref === 7) groups.breakpoint++;
  else if (ref === 0 || ref === 6) groups.retired++;
  else groups.fault++;
}
let offset = 0, mask;
const record = Buffer.alloc(recordBytes);
for await (const chunk of createReadStream(url("inventory.gz")).pipe(createGunzip())) {
  for (let i = 0; i < chunk.length;) {
    const total = mask ? recordBytes : imageBytes;
    const count = Math.min(total - offset, chunk.length - i);
    chunk.copy(record, offset, i, i + count);
    offset += count;
    i += count;
    if (offset !== total) continue;
    if (!mask) {
      mask = Buffer.from(record.subarray(0, imageBytes));
    } else {
      check(record);
    }
    offset = 0;
  }
}
if (offset || !groups.retired) throw Error("Invalid corpus");
writeFileSync(url("inventory-gaps.tsv"), ["word\tkwemu\twasm\tissue", ...issues].join("\n")+"\n");
console.log(groups);
if (issues.length) process.exitCode = 1;

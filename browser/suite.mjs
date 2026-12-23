// Optional acceptance test after standalone/suite.sh. Append only test files
// to the in-memory initrd. The kernel and CPU are the browser artifacts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createKernel } from "../build/browser/blood/node.mjs";
import { installDispatch } from "../build/browser/blood/_chunks/core.mjs";
import { makeDispatch } from "../build/browser/blood/dispatch.mjs";

const guests = ["atomictest", "cryptotest", "inttest", "simdmovetest", "simdfptest", "simdtest", "lsetest", "fptest"];
const load = name => readFileSync(new URL("../build/browser/blood/" + name, import.meta.url));
const kernel = new WebAssembly.Module(load("unkernel.wasm"));
const base = WebAssembly.Module.customSections(kernel, "unkernel.initrd")[0];
const files = guests.flatMap(name => [name + ".elf", name + ".kwemu"]);
const extra = execFileSync("cpio", ["--quiet", "-o", "-H", "newc"], {
  input: files.join("\n") + "\n", maxBuffer: 32 << 20,
  cwd: fileURLToPath(new URL("../build/guests/", import.meta.url))
});
const initrd = Buffer.concat([Buffer.from(base), extra]);
const { dispatch, stats } = await makeDispatch(load("arm64.wasm"), load("ram.wasm"));
installDispatch(dispatch);
let log = "";
const decoder = new TextDecoder();
const vm = await createKernel({
  cpus: 1, memoryMiB: 256, initrd, jit: false,
  onOutput(chunk) {
    const s = decoder.decode(chunk, { stream: true });
    log += s;
    if (log.includes("base shell")) process.stdout.write(s);
  },
});
vm.write([
  "for g in " + guests.join(" ") + "; do",
  "  /$g.elf > /tmp/out && cmp /tmp/out /$g.kwemu && echo PASS-$g || echo FAIL-$g",
  "done", "poweroff", ""
].join("\n"));
const exit = await vm.exited;
console.log(stats);
assert.equal(exit.kind, "halt", exit.error?.stack ?? log.slice(-512));
assert.equal(exit.code, 0);
for (const name of guests) assert.ok(log.replaceAll("\r","").split("\n").includes("PASS-" + name), name);
assert.equal(stats.illegal, 0);

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createKernel } from "../build/browser/blood/node.mjs";
import { installDispatch } from "../build/browser/blood/_chunks/core.mjs";
import { makeDispatch } from "../build/browser/blood/dispatch.mjs";
import { guestCommands } from "./guest.mjs";

const load = name => readFile(new URL("../build/browser/blood/" + name, import.meta.url));
const kernel = new WebAssembly.Module(await load("unkernel.wasm"));
const imports = WebAssembly.Module.imports(kernel);
assert.equal(imports.filter(i => i.name === "blood_dispatch").length, 1);
assert.ok(!imports.some(i => i.name.startsWith("kw_host_jit")));
assert.ok(!WebAssembly.Module.exports(kernel).some(e => /kw_(stock|resume|run)/.test(e.name)));
assert.equal(WebAssembly.Module.customSections(kernel, "unkernel.kernel.smp.kwpatch").length, 0);

// Negative control. With no CPU the VM must trap before the shell starts.
async function boot(dispatch, script) {
  installDispatch(dispatch);
  let log = "";
  const decode = new TextDecoder();
  const timeout = setTimeout(() => {
    console.error(log.slice(-1024));
    process.exit(1);
  }, 60000);
  try {
    const vm = await createKernel({
      memoryMiB: 256, cpus: 1, jit: false,
      onOutput: chunk => { log += decode.decode(chunk, { stream: true }); },
    });
    if (script) vm.write(script);
    const exit = await vm.exited;
    return { exit, log: log.replaceAll("\r", "") };
  } finally {
    clearTimeout(timeout);
  }
}
const negative = await boot(() => { throw Error("CPU deliberately unavailable"); });
assert.equal(negative.exit.kind, "trap");
assert.match(negative.exit.reason, /CPU deliberately unavailable/);
assert.doesNotMatch(negative.log, /base shell/);

const { dispatch, stats } = await makeDispatch(await load("arm64.wasm"), await load("ram.wasm"));
const script = [
  ...guestCommands,
  "/tmp/profile illegal; echo sigill=$?",
  "/tmp/profile break here; echo sigtrap=$?",
  "seq 512 > /tmp/list; gzip -c /tmp/list | gzip -dc | cmp - /tmp/list && echo roundtrip-ok",
  "poweroff", "",
].join("\n");
const { exit, log } = await boot(dispatch, script);
assert.equal(exit.kind, "halt", exit.error?.stack ?? log.slice(-1024));
assert.equal(exit.code, 0);
assert.match(log, /\nLinux aarch64\n42\n/);
for (const line of ["profile=42", "sigill=132", "sigtrap=133", "roundtrip-ok"]) {
  assert.ok(log.split("\n").includes(line), log.slice(-1200));
}
assert.ok(stats.blood && stats.syscalls && stats.faults && stats.budgets);
assert.equal(stats.illegal, 1);
assert.equal(stats.breaks, 1);
assert.equal(stats.misaligned, 0);
console.log("Blood-only Linux, including intentional SIGILL and SIGTRAP", stats);

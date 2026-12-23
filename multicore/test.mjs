import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as sdk from "../build/multicore/runtime/node.mjs";
import { createLocalMachine } from "../build/multicore/runtime/machine.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const load = name => readFileSync("build/multicore/runtime/" + name);
const kernel = new WebAssembly.Module(load("unkernel.wasm"));
const arm64 = load("arm64.wasm");
const imports = WebAssembly.Module.imports(kernel);
assert.ok(imports.some(i => i.name === "blood_dispatch"));
assert.ok(!imports.some(i => i.name.includes("jit")));
assert.ok(!WebAssembly.Module.exports(kernel).some(e => /kw_(stock|run)/.test(e.name)));
assert.equal(WebAssembly.Module.customSections(kernel, "unkernel.kernel.smp.kwpatch").length, 0);
const prefix = "build/multicore/contend";
execFileSync("clang", ["--target=aarch64-linux-gnu", "-march=armv8.1-a", "-c",
  "multicore/contend.S", "-o", prefix + ".o"]);
execFileSync("ld.lld", ["--no-rosegment", "-z", "max-page-size=4096", "-s",
  "-o", prefix, prefix + ".o"], {
  env: {...process.env, PATH: root + ".toolchain/lld/usr/lib/llvm-21/bin:" + process.env.PATH}
});
const elf = readFileSync(prefix, "base64");
let log, vm;
const timeout = setTimeout(() => {
  console.error("SMP test timeout", log.slice(-1500), vm?.stats());
  process.exit(1);
}, 60000);

async function start(restore) {
  log = "";
  const decode = new TextDecoder();
  vm = await createLocalMachine(sdk, arm64, { restore,
    onOutput(bytes) { log += decode.decode(bytes, {stream: true}).replaceAll("\r", ""); }
  });
}
async function waitFor(line) {
  while (!log.split("\n").includes(line)) {
    await Promise.race([
      new Promise(resolve => setTimeout(resolve, 20)),
      vm.exited.then(result => { throw Error(result.reason + "\n" + log.slice(-1600)); })
    ]);
  }
}
function checkCPU() {
  const stats = vm.stats();
  assert.equal(stats.illegal + stats.breaks + stats.misaligned, 0);
  for (const cpu of stats.perCPU) assert.ok(cpu.blood > 0 && cpu.syscalls > 0);
  return stats.perCPU.map(cpu => cpu.blood);
}
try {
  // A deliberately empty CPU Wasm module must trap before the base shell.
  log = "";
  const disabled = await sdk.createKernel({
    memoryMiB: 256, cpus: 2, cmdline: "console=hvc0 rdinit=/init kw.smp=boot",
    jit: false, log() {}, onOutput: chunk => { log += new TextDecoder().decode(chunk); },
    blood: {
      module: new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
      control: new Int32Array(new SharedArrayBuffer(12)),
      counts: new BigUint64Array(new SharedArrayBuffer(128))
    }
  });
  const trap = await disabled.exited;
  assert.equal(trap.kind, "trap");
  assert.match(trap.reason, /blood_run/);
  assert.doesNotMatch(log, /base shell/);

  await start();
  vm.write([
    "cat /sys/devices/system/cpu/online",
    "base64 -d > /tmp/contend <<'END'", ...elf.match(/.{1,76}/g), "END",
    "chmod +x /tmp/contend; /tmp/contend; echo contention=$?",
    "a=before; echo 42 > /tmp/marker; cd /tmp; echo save-$$ > /tmp/pid; echo prepared", ""
  ].join("\n"));
  await waitFor("prepared");
  assert.match(log, /smp: Brought up 1 node, 2 CPUs/);
  assert.match(log, /\n0-1\n/);
  assert.match(log, /\ncontention=0\n/);
  const image = await vm.snapshot();
  vm.write("a=after; rm marker; echo live-$a\n");
  await waitFor("live-after");
  console.log("Boot and contention retired", checkCPU(), "snapshot bytes", image.length);
  await vm.stop();

  image[100] ^= 1;
  await assert.rejects(start(image), /checksum/);
  image[100] ^= 1;
  await assert.rejects(createLocalMachine(sdk, arm64, {cpus: 1, restore: image}), /configuration/);

  await start(image);
  vm.write([
    'test "$(cat pid)" = "save-$$" && echo restored-$a-$(cat marker)',
    "cat /sys/devices/system/cpu/online",
    "./contend; echo contention=$?", "poweroff", ""
  ].join("\n"));
  const result = await vm.exited;
  assert.equal(result.kind, "halt", result.reason);
  assert.equal(result.code, 0);
  assert.doesNotMatch(log, /Linux version|Run \/init/);
  assert.match(log, /\nrestored-before-42\n/);
  assert.match(log, /\n0-1\n/);
  assert.match(log, /\ncontention=0\n/);
  console.log("Restore and contention retired", checkCPU());
} catch (error) {
  console.error(log.slice(-1600));
  throw error;
} finally {
  clearTimeout(timeout);
  await vm?.stop();
}

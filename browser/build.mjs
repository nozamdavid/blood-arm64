import { bloodKernel } from "./kernel.mjs";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import binaryen from "binaryen";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const reference = process.argv.includes("--reference");
const out = resolve(reference ? "build/browser/reference" : "build/browser/blood");
mkdirSync(out, { recursive: true });
const deps = resolve("browser/node_modules");
const sdk = deps + "/unkernel/dist";
function pinned(path, sha) {
  const bytes = readFileSync(sdk + path);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha, "unexpected unkernel release");
  return bytes;
}

const input = pinned("/unkernel.wasm", "462be42ae29e3b0797dbb49fd55bf1a092d8b7f31c4dcd781c42038edd52d61b");
const core = pinned("/_chunks/core.mjs", "89964df580cfd84757be69612c7d9d0d8b7f78fd8bafb1aaad91722821071c92").toString();
const env = { ...process.env, PATH: [root+".toolchain", root+".toolchain/lld/usr/lib/llvm-21/bin", process.env.PATH].join(":") };
execFileSync("blood", ["build", reference ? "example" : "linuxcpu", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", out+"/arm64.wasm"], { env, stdio: "inherit" });

const output = reference ? hybridKernel(input) : bloodKernel(input);
function hybridKernel(input) {
  // Keep the original in-kernel MMU, faults and user-mode engine as an export.
  // Route its single-CPU entry through the host so both engines share one budget.
  const mod = binaryen.readBinary(input);
  const run = mod.getFunction("kw_run");
  assert.ok(run);
  const { params, results, vars, body } = binaryen.getFunctionInfo(run);
  assert.deepEqual(binaryen.expandType(params), [binaryen.i64, binaryen.i64]);
  assert.equal(results, binaryen.i32);
  mod.addFunction("kw_stock", params, results, vars, body);
  mod.addFunctionExport("kw_stock", "kw_stock");
  mod.addFunctionImport("blood_dispatch", "unkernel", "blood_dispatch", params, results);
  binaryen.Function.setBody(run, mod.call("blood_dispatch", [
    mod.local.get(0, binaryen.i64), mod.local.get(1, binaryen.i64),
  ], results));
  assert.ok(mod.validate());
  const output = mod.emitBinary();
  mod.dispose();
  return output;
}
const compiled = new WebAssembly.Module(output);
for (const section of ["unkernel.initrd", "unkernel.cmdline"]) {
  const read = m => WebAssembly.Module.customSections(m, section)[0];
  const before = read(new WebAssembly.Module(input));
  assert.ok(before?.byteLength);
  assert.deepEqual(read(compiled), before);
}
cpSync(sdk+"/_chunks", out+"/_chunks", { recursive: true });
for (const file of ["web.mjs", "node.mjs"]) cpSync(sdk+"/"+file, out+"/"+file);
writeFileSync(out+"/unkernel.wasm", output);
const anchor = "const unkernel = {\n\t\t\twasm_dump_stacktrace";
assert.equal(core.split(anchor).length, 2);
writeFileSync(out+"/_chunks/core.mjs", core.replace(anchor,
  "const unkernel = {\n\t\t\tblood_dispatch: (cpu, regs) => dispatch(k, cpu, regs),\n\t\t\twasm_dump_stacktrace")
  + "\nlet dispatch;\nexport function installDispatch(fn) { dispatch = fn; }\n");
for (const file of ["xterm/lib/xterm.mjs", "xterm/css/xterm.css", "addon-fit/lib/addon-fit.mjs"]) {
  cpSync(deps+"/@xterm/"+file, out+"/"+file.split("/").pop());
}
mkdirSync(out + "/notices", { recursive: true });
for (const file of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) {
  cpSync(deps + "/unkernel/" + file, out + "/notices/" + file);
}
for (const pkg of ["xterm", "addon-fit"]) {
  cpSync(deps + "/@xterm/" + pkg + "/LICENSE", out + "/notices/" + pkg + "-LICENSE");
}
if (reference) {
  cpSync("browser/reference.mjs", out + "/dispatch.mjs");
} else {
  const ram = binaryen.parseText(readFileSync("browser/ram.wat", "utf8"));
  assert.ok(ram.validate());
  writeFileSync(out + "/ram.wasm", ram.emitBinary());
  ram.dispose();
  cpSync("browser/site", out, { recursive: true });
}
console.log(reference ? "Built test-only hybrid reference." : "Built Blood-only Linux CPU and browser kernel.");

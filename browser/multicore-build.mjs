import { smpKernel } from "./multicore-kernel.mjs";
import { makeDispatch } from "../multicore/dispatch.mjs";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const sdk = "browser/node_modules/unkernel";
const out = resolve("build/multicore/runtime");
const src = resolve("build/multicore/src");
mkdirSync(out, {recursive: true});
// Do not retain renamed or removed Blood sources across incremental builds.
for (const name of ["linuxcpu", "arm64"]) rmSync(src + "/" + name, {recursive: true, force: true});
mkdirSync(src + "/linuxcpu", {recursive: true});
function pinned(file, hash) {
  const bytes = readFileSync(sdk + "/dist/" + file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, "unexpected unkernel " + file);
  return bytes;
}
function patch(text, anchor, code) {
  assert.equal(text.split(anchor).length, 2, anchor);
  return text.replace(anchor, () => code);
}

// Assemble the shared Linux run loop with the SMP Ram service and manifest
// in a separate workspace. Do not change the UP module's host capabilities.
for (const name of ["arm64", "package.lock", "linuxcpu/sv48", "linuxcpu/abi.blood",
  "linuxcpu/run.blood", "linuxcpu/mmu.blood"]) cpSync(name, src + "/" + name, {recursive: true});
for (const file of ["ram.blood", "package.blood"]) cpSync("multicore/" + file, src + "/linuxcpu/" + file);
writeFileSync(src + "/workspace.blood", 'Workspace { members: ["arm64", "linuxcpu", "linuxcpu/sv48"] }\n');
const env = { ...process.env, PATH: [root+".toolchain", root+".toolchain/lld/usr/lib/llvm-21/bin", process.env.PATH].join(":") };
execFileSync("blood", ["build", "linuxcpu", "--target", "wasm32-unknown-unknown", "--emit", "cdylib",
  "-o", out + "/arm64.wasm"], { cwd: src, env, stdio: "inherit" });

const input = pinned("unkernel.wasm", "462be42ae29e3b0797dbb49fd55bf1a092d8b7f31c4dcd781c42038edd52d61b");
const kernel = await smpKernel(input);
const fingerprint = "blood-smp-v1-" + createHash("sha256").update(kernel)
  .update(readFileSync(out + "/arm64.wasm")).digest("hex");
writeFileSync(out + "/unkernel.wasm", kernel);
cpSync(sdk + "/dist/_chunks", out + "/_chunks", { recursive: true });
cpSync(sdk + "/dist/node.mjs", out + "/node.mjs");
for (const file of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) cpSync(sdk + "/" + file, out + "/" + file);
for (const file of ["dispatch", "machine", "worker", "client"]) cpSync("multicore/" + file + ".mjs", out + "/" + file + ".mjs");

let core = pinned("_chunks/core.mjs", "89964df580cfd84757be69612c7d9d0d8b7f78fd8bafb1aaad91722821071c92").toString();
core = patch(core, "spawnCpu: platform.spawnCpu,", "blood: opts.blood, spawnCpu: platform.spawnCpu,");
core = patch(core, "wasm_cpu_start: (cpu, idle) => k.startCpu(cpu, idle),",
  `wasm_cpu_start(cpu, idle) {
    if (k.startCpu(cpu, idle) !== 0) throw Error("Failed to start Blood CPU " + cpu);
    return 0;
  },`);
core = patch(core, "ep = spawn({", "ep = spawn({ blood: this.opts.blood,");
core = patch(core, "const unkernel = {", `const dispatch = makeDispatch(k.opts.blood, 0);
    const unkernel = { blood_dispatch: (cpu, regs) => dispatch(k, cpu, regs),`);
core = patch(core, "this.fingerprint = ex.linux_banner", `this.fingerprint = "${fingerprint} " + (ex.linux_banner`);
core = patch(core, 'this.cstr(addr("linux_banner"), 512).trim() : "";', 'this.cstr(addr("linux_banner"), 512).trim() : "");');
writeFileSync(out + "/_chunks/core.mjs", 'import { makeDispatch } from "../dispatch.mjs";\n' + core);

// These generated SDKs inline a standalone secondary CPU worker. Inject the
// very same dispatch function as CPU 0 into its unkernel import object. Node
// embeds the worker as a data URL, the browser embeds the raw module source.
for (const [file, hash, init] of [
  ["_chunks/node.mjs", "c0772406cc13719aabd67fecdbd9eec5ae4a399648f44074208a7eee867deebe", "e"],
  ["web.mjs", "ccdec27a04d1ad6439ed2aafce2cef2943b85384b41242b6c2c3cb739185fc90", "n"]
]) {
  const text = pinned(file, hash).toString();
  const anchor = `N={wasm_init_flag:()=>BigInt(${init}.initFlag)`;
  const inject = `bloodCPU=(${makeDispatch})(${init}.blood,a),N={blood_dispatch:(cpu,regs)=>bloodCPU(${init},cpu,regs),wasm_init_flag:()=>BigInt(${init}.initFlag)`;
  const escaped = init === "e" ? encodeURIComponent(inject) : JSON.stringify(inject).slice(1, -1);
  const lines = text.split("\n");
  const marker = init === "e" ? "/*unkernel-worker:cpu*/" : "/*unkernel-worker:webcpu*/";
  const index = lines.findIndex(line => line.includes(marker));
  assert.ok(index > 0);
  lines[index] = patch(lines[index], anchor, escaped);
  writeFileSync(out + "/" + file, lines.join("\n"));
}
console.log("Built", fingerprint);

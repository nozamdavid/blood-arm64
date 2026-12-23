// Compare interpreter revisions on a real kernel using identical boot files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBoard } from "./host.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const revision = process.env.BENCH_BASELINE ?? "interpreter-baseline";
const load = name => readFileSync(join("build/fullsystem", name));
const assets = { image: load("Image"), dtb: load("board.dtb"), initramfs: load("initramfs.cpio") };
const env = { ...process.env, PATH: [root + ".toolchain", root + ".toolchain/lld/usr/lib/llvm-21/bin", process.env.PATH].join(":") };

function build(baseline) {
  const cwd = mkdtempSync(join(root, "build/boot-"));
  try {
    if (baseline) {
      const input = execFileSync("git", ["archive", revision, "arm64"], { maxBuffer: 32 << 20 });
      execFileSync("tar", ["xf", "-"], { cwd, input });
    } else cpSync("arm64", join(cwd, "arm64"), { recursive: true });
    cpSync("fullsystem", join(cwd, "fullsystem"), { recursive: true });
    cpSync("package.lock", join(cwd, "package.lock"));
    writeFileSync(join(cwd, "workspace.blood"), 'Workspace { members: ["arm64", "fullsystem"] }\n');
    execFileSync("blood", ["pkg", "fetch"], { cwd, env });
    execFileSync("blood", ["build", "fullsystem", "--target", "wasm32-unknown-unknown",
      "--emit", "cdylib", "-o", "board.wasm"], { cwd, env });
    return readFileSync(join(cwd, "board.wasm"));
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

async function boot(wasm) {
  const board = await createBoard({ ...assets, wasm });
  let log = "";
  function step() {
    const result = board.run(250000);
    assert.ok(result.cycles < 100000000, "boot exceeded budget");
    log += result.output;
    return result.poweredOff;
  }
  const start = performance.now();
  while (!log.includes("blood-arm64 # ")) assert.ok(!step(), "early poweroff");
  const elapsed = performance.now() - start;
  assert.ok(log.includes("Linux version 6.12.0") && log.includes("Blood AArch64 Linux ready"));
  board.input("poweroff -f\r");
  while (!step()) { /* drain serial until PSCI shutdown */ }
  assert.ok(log.includes("reboot: Power down"));
  return elapsed;
}

const modules = { baseline: build(true), current: build(false) };
const samples = { baseline: [], current: [] };
for (let i = 0; i <= 5; i++) {
  for (const name of i % 2 ? ["current", "baseline"] : ["baseline", "current"]) {
    const time = await boot(modules[name]);
    if (i > 0) samples[name].push(time);
  }
}
const median = values => values.toSorted((x, y) => x - y)[2];
console.log(JSON.stringify({ revision, node: process.version, milliseconds: samples,
  baselineMedian: median(samples.baseline), currentMedian: median(samples.current) }, null, 2));

// Specialize a private copy so the normal board and native ABI stay untouched.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const out = join(root, "build/jit-board");
mkdirSync(out, { recursive: true });
const cwd = mkdtempSync(join(out, "src-"));
const env = { ...process.env, PATH: [root + ".toolchain", root + ".toolchain/lld/usr/lib/llvm-21/bin", process.env.PATH].join(":") };
const read = path => readFileSync(path, "utf8");
const write = (path, text) => writeFileSync(join(cwd, path), text);
function replace(src, marker, value) {
  if (src.split(marker).length !== 2) throw Error("Board changed, check JIT hook at " + marker);
  return src.replace(marker, () => value);
}
try {
  for (const path of ["arm64", "fullsystem", "package.lock"]) cpSync(path, join(cwd, path), { recursive: true });
  write("workspace.blood", 'Workspace { members: ["arm64", "fullsystem"] }\n');
  write("fullsystem/package.blood", replace(read("fullsystem/package.blood"), '"board_run"',
    '"board_run", "jit_run", "jit_address", "jit_compile"'));
  for (const name of ["dispatch", "emit"]) write("fullsystem/jit_" + name + ".blood", read("jit/" + name + ".blood"));

  const src = read("fullsystem/run.blood");
  let loop = src.match(/priv fn loop_cpu\([^]*?\n\}/)?.[0] ?? "";
  loop = replace(loop, "loop_cpu(", "jit_loop(");
  loop = replace(loop, "budget: u64)", "budget: u64, mut hot: [u64], phase: u64)");
  loop = replace(loop, "for i in 0..budget {", `let sequential: u64 = std.u64.MAX
    for i in 0..budget {`);
  loop = replace(loop, "(i & 31)", "((i + phase) & 31)");
  loop = replace(loop, "        s[TIME] += 1", `        if user(s) && c.pc != sequential && (i != 0 || (phase & 32) == 0) &&
            jit_ready(mut s, ram, mut hot, c.pc, budget - i) { return 11 }
        sequential = c.pc.wrapping_add(4)
        s[TIME] += 1`);
  write("fullsystem/run.blood", src + "\n" + loop + "\n");
  for (const args of [["pkg", "fetch"], ["build", "fullsystem", "--target", "wasm32-unknown-unknown",
    "--emit", "cdylib", "-o", join(out, "board.wasm")]]) {
    execFileSync("blood", args, { cwd, env, stdio: "inherit" });
  }
} finally {
  rmSync(cwd, { force: true, recursive: true });
}

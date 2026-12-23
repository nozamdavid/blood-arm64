import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

// Assemble a tiny Linux ELF and send it through BusyBox to the RAM filesystem.
const root = fileURLToPath(new URL("../", import.meta.url));
const options = { cwd: root, env: { ...process.env,
  PATH: root + ".toolchain/lld/usr/lib/llvm-21/bin:" + process.env.PATH } };
execFileSync("clang", ["--target=aarch64-linux-gnu", "-march=armv8.3-a+dotprod",
  "-c", "browser/profile.S", "-o", "build/browser/profile.o"], options);
execFileSync("ld.lld", ["--no-rosegment", "-z", "max-page-size=4096", "-s",
  "-o", "build/browser/profile.elf", "build/browser/profile.o"], options);
const elf = await readFile(root + "build/browser/profile.elf", "base64");
export const guestCommands = [
  "uname -sm; echo $((6*7)) > /tmp/answer; cat /tmp/answer",
  "base64 -d > /tmp/profile <<'END'",
  ...elf.match(/.{1,76}/g), "END",
  "chmod +x /tmp/profile; /tmp/profile; echo profile=$?",
];

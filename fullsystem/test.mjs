import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBoard } from "./host.mjs";

const asset = name => readFileSync(new URL("../build/fullsystem/" + name, import.meta.url));
const board = await createBoard({
  wasm: asset("board.wasm"), image: asset("Image"), dtb: asset("board.dtb"), initramfs: asset("initramfs.cpio"),
});
const commands = [
  "uname -m",
  "echo $((7*6))",
  "tty",
  "seq 128 > /tmp/seq",
  "gzip -c /tmp/seq > /tmp/data.gz",
  "gzip -dc /tmp/data.gz | cmp - /tmp/seq && echo roundtrip-ok",
  "awk '{s+=$1} END{print s}' /tmp/seq",
  "cat /proc/interrupts",
  "poweroff -f",
];
const cooperative = process.argv.includes("--idle");
let serial = "", sent = 0, result, waits = 0;
do {
  result = board.run(250000, cooperative);
  assert.ok(result.waitMs >= 0 && result.waitMs <= 10);
  if (result.waitMs) waits++;
  serial += result.output;
  process.stdout.write(result.output);
  if (sent < commands.length && serial.split("blood-arm64 # ").length > sent + 1) {
    board.input(commands[sent++] + "\r");
  }
  assert.ok(result.cycles < 150000000, "guest did not power off in time");
} while (!result.poweredOff);

assert.equal(sent, commands.length);
assert.equal(waits > 0, cooperative);
assert.ok(result.irqs && result.userCycles && result.syscalls);
function verifyBoot(serial) {
  serial = serial.replace(/^\[\s*\d+\.\d+\] /gm, "");
  assert.match(serial, /Linux version 6\.12\.0 /);
  assert.match(serial, /All CPU\(s\) started at EL1/);
  for (const line of ["Blood AArch64 Linux ready", "aarch64", "42", "/dev/ttyAMA0", "roundtrip-ok", "8256", "reboot: Power down"]) {
    assert.ok(serial.split(/\r?\n/).includes(line), "missing serial line " + line);
  }
  assert.match(serial, /[1-9]\d* GIC-0 +27 Level +arch_timer/);
  assert.match(serial, /[1-9]\d* GIC-0 +33 Level +uart-pl011/);
  assert.doesNotMatch(serial, /Kernel panic|Oops:|BUG:|WARNING: CPU/);
}
verifyBoot(serial);
if (process.argv.includes("--native")) {
  const script = fileURLToPath(new URL("./boot.py", import.meta.url));
  const child = spawnSync("python3", [script], {
    input: commands.join("\n") + "\n", encoding: "utf8", timeout: 60000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  verifyBoot(child.stdout);
  console.log("Native serial checks passed", child.stderr.trim());
}
const {output, ...stats} = result;
console.log(stats);

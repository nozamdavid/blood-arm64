// Boot the standalone Linux image, feed shell commands at prompts, then power down.
import { readFileSync } from "node:fs";
import { createBoard } from "../fullsystem/host.mjs";
import { createRunner } from "./board.mjs";

const load = name => readFileSync(new URL("../build/" + name, import.meta.url));
const stats = {};
const board = await createBoard({
  wasm: load("jit-board/board.wasm"), image: load("fullsystem/Image"),
  dtb: load("fullsystem/board.dtb"), initramfs: load("fullsystem/initramfs.cpio"),
  createRunner: e => createRunner(e, { stats }),
});
const commands = process.argv.slice(2);
if (!commands.length) commands.push("uname -a", "dd if=/dev/zero bs=4096 count=32 | sha256sum");
commands.push("poweroff -f");
let output = "", result, deadline = 0;
const budget = Number(process.env.GUEST_CYCLES ?? 500000000);
if (!Number.isSafeInteger(budget) || budget <= 0) throw RangeError("Invalid GUEST_CYCLES");
do {
  result = board.run(100000);
  process.stdout.write(result.output);
  output = (output + result.output).slice(-4096);
  if (output.includes("blood-arm64 # ") && commands.length) {
    output = "";
    board.input(commands.shift() + "\r");
    deadline = result.cycles;
  }
  if (result.cycles - deadline > budget) throw Error("Guest exceeded GUEST_CYCLES between prompts");
} while (!result.poweredOff);
console.error(JSON.stringify({ cycles: result.cycles, userCycles: result.userCycles, ...stats }));

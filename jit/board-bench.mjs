// Run both paths on the same board module and deterministic Linux boot assets.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createBoard } from "../fullsystem/host.mjs";
import { createDevices } from "../fullsystem/virtio.mjs";
import { createRunner } from "./board.mjs";

const load = name => readFileSync(new URL("../build/" + name, import.meta.url));
const options = {
  wasm: load("jit-board/board.wasm"), image: load("fullsystem/Image"),
  dtb: load("fullsystem/board.dtb"), initramfs: load("fullsystem/initramfs.cpio"),
};
const virtio = process.argv.includes("--virtio");
const stats = {};
const boards = {};
for (const name of ["interpreter", "jit"]) {
  boards[name] = await createBoard({
    ...options, createRunner: name === "jit" ? e => createRunner(e, { stats }) : undefined,
    devices: virtio ? createDevices({ disk: new Uint8Array(4 << 20) }) : undefined,
  });
}
function execute(board, command, shutdown) {
  const before = Number(board.state[106]);
  const start = performance.now();
  if (command) board.input(command + "\r");
  let serial = "", result;
  do {
    result = board.run(50000);
    serial += result.output;
    assert.ok(result.cycles - before < 150000000, "guest timeout: " + serial.slice(-300));
  } while (!result.poweredOff && !serial.includes("blood-arm64 # "));
  const time = performance.now() - start;
  assert.equal(result.poweredOff, shutdown);
  return { time, serial, result };
}
function pair(command, reversed = false, shutdown = false) {
  const runs = {}, before = stats.translated;
  for (const name of reversed ? ["jit", "interpreter"] : ["interpreter", "jit"]) {
    runs[name] = execute(boards[name], command, shutdown);
  }
  assert.equal(runs.jit.serial, runs.interpreter.serial);
  assert.deepEqual(runs.jit.result, runs.interpreter.result);
  assert.deepEqual(boards.jit.state, boards.interpreter.state);
  assert.equal(stats.disabled, 0);
  return { interpreter: runs.interpreter.time, jit: runs.jit.time,
    translated: stats.translated - before, serial: runs.jit.serial };
}
const boot = pair("");
assert.match(boot.serial, /Blood AArch64 Linux ready/);
if (virtio) assert.match(pair("test -b /dev/vda && echo disk-ok").serial, /\ndisk-ok\r?\n/);
assert.match(pair("dd if=/dev/zero of=/tmp/data bs=4096 count=32").serial, /32\+0 records out/);
const results = {};
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [command, expected] of [
  ["sha256sum /tmp/data", /fa43239bcee7b97ca62f007cc68487560a39e19f74f3dde7486db3f98df8e471  \/tmp\/data/],
  ["wc -l /tmp/data", /\n0 \/tmp\/data/],
  ["gzip -c /tmp/data >/tmp/out.gz && echo compressed", /\ncompressed\r?\n/],
]) {
  const samples = [];
  for (let i = 0; i <= 5; i++) {
    const {serial, ...times} = pair(command, i % 2 === 1);
    assert.match(serial, expected);
    assert.ok(times.translated > 0);
    if (i) samples.push(times);
  }
  const interpreter = median(samples.map(x => x.interpreter));
  const jit = median(samples.map(x => x.jit));
  results[command] = { interpreter, jit, speedup: interpreter / jit, samples };
}
assert.match(pair("poweroff -f", true, true).serial, /reboot: Power down/);
assert.ok(Buffer.from(boards.jit.ram).equals(Buffer.from(boards.interpreter.ram)), "different final RAM");
console.log(JSON.stringify({ node: process.version, virtio, milliseconds: results, stats,
  cycles: Number(boards.jit.state[106]) }, null, 2));

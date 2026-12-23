import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBoard } from "./host.mjs";

const dir = fileURLToPath(new URL("../build/smp/", import.meta.url));
const asset = name => readFileSync(join(dir, name));
const wasm = asset("board.wasm");
const opts = { wasm, image: asset("Image"), dtb: asset("smp.dtb"), initramfs: asset("initramfs.cpio"), cpus: 2 };
const commands = [
  "cat /proc/cpuinfo",
  "cat /sys/devices/system/cpu/online",
  "/bin/busybox taskset 1 /bin/busybox echo cpu0-ok",
  "/bin/busybox taskset 2 /bin/busybox echo cpu1-ok",
  "cat /proc/interrupts",
  "echo saved-ok > /tmp/marker",
];
const prompt = "blood-arm64 # ";

function native(args, input = "") {
  const script = fileURLToPath(new URL("./boot.py", import.meta.url));
  const child = spawnSync("python3", [script, ...args], {
    env: { ...process.env, BOARD_DIR: dir }, encoding: "utf8", input, timeout: 60000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr + child.stdout.slice(-1000));
  return child;
}

function check(serial) {
  assert.match(serial, /smp: Brought up 1 node, 2 CPUs/);
  assert.match(serial, /CPU1: Booted secondary processor/);
  assert.match(serial, /All CPU\(s\) started at EL1/);
  for (const id of [0, 1]) {
    assert.match(serial, new RegExp("processor\\s+: " + id));
    assert.ok(serial.split(/\r?\n/).includes("cpu" + id + "-ok"));
  }
  assert.match(serial, /\n0-1\r?\n/);
  assert.match(serial, /:\s+[1-9]\d*\s+[1-9]\d* GIC-0 +27 Level +arch_timer/);
  assert.match(serial, /IPI1:\s+[1-9]\d*\s+[1-9]\d* +Function call interrupts/);
  assert.doesNotMatch(serial, /Kernel panic|Oops:|BUG:|WARNING: CPU/);
}

function toPrompt(board) {
  let output = "";
  for (let i = 0; i < 1000; i++) {
    const r = board.run(250000, true);
    output += r.output;
    assert.ok(!r.poweredOff && r.waitMs >= 0 && r.waitMs <= 10);
    if (output.includes(prompt)) return output;
  }
  assert.fail("prompt timeout " + output.slice(-500));
}

function counters(result) {
  assert.equal(result.perCpu.length, 2);
  for (const c of result.perCpu) {
    assert.ok(c.cycles > c.userCycles && c.userCycles > 0 && c.irqs > 0 && c.syscalls > 0);
  }
  for (const key of ["cycles", "userCycles", "irqs", "syscalls"]) {
    assert.equal(result[key], result.perCpu[0][key] + result.perCpu[1][key]);
  }
}

async function replay(tmp) {
  const board = await createBoard(opts);
  let serial = toPrompt(board);
  for (const command of commands) {
    board.input(command + "\r");
    serial += toPrompt(board);
  }
  check(serial);
  board.input("cat /tmp/marker\r");
  board.run(13);
  const input = join(tmp, "input.bin"), output = join(tmp, "output.bin");
  const saved = board.snapshot();
  writeFileSync(input, saved);
  await assert.rejects(createBoard({wasm, restore: saved.subarray(1)}), /snapshot/);
  await assert.rejects(createBoard({wasm, restore: saved.subarray(0, -1)}), /snapshot/);
  await assert.rejects(createBoard({wasm, cpus: 1, restore: saved}), /count mismatch/);
  const steps = 200001;
  const continued = board.run(steps);
  const restored = await createBoard({wasm, restore: saved});
  assert.deepEqual(restored.run(steps), continued);
  const result = native(["--restore", input, "--steps", String(steps), "--save", output]);
  assert.equal(result.stdout, continued.output);
  const fromNative = readFileSync(output);
  assert.equal(Buffer.compare(board.snapshot(), fromNative), 0, "native and Wasm snapshots differ");
  assert.equal(Buffer.compare(restored.snapshot(), fromNative), 0, "Wasm replay differs");
  const resumed = await createBoard({wasm, restore: fromNative});
  serial = continued.output;
  if (!serial.includes(prompt)) serial += toPrompt(resumed);
  assert.match(serial, /\nsaved-ok\r?\n/);
  resumed.input("poweroff -f\r");
  let final;
  for (let i = 0; i < 100; i++) {
    final = resumed.run();
    serial += final.output;
    if (final.poweredOff) break;
  }
  assert.ok(final.poweredOff);
  assert.match(serial, /reboot: Power down/);
  counters(final);
  console.log("Wasm SMP shell and cross-host replay passed", final.perCpu);
}

async function hostChecks() {
  const up = {...opts, cpus: 1, dtb: asset("board.dtb")};
  await assert.rejects(createBoard({...up, initrdOffsetMiB: 112}), /offset/);
  await assert.rejects(createBoard({...up, initrdOffsetMiB: 3}), /image size/);
  await assert.rejects(createBoard({...up, initrdOffsetMiB: 111}), /image size/);
  const oversized = Buffer.from(up.image);
  oversized.writeBigUInt64LE(55n << 20n, 16);
  await assert.rejects(createBoard({...up, image: oversized, initrdOffsetMiB: 56}), /overlaps/);
  const board = await createBoard(up);
  assert.equal(board.state.length, 768);
  // Simulate a serial character split over the snapshot boundary.
  board.state[172] = 0xc3n + 1n;
  assert.equal(board.run(1).output, "");
  const restored = await createBoard({wasm, restore: board.snapshot()});
  restored.state[172] = 0xa9n + 1n;
  assert.equal(restored.run(1).output, "é");
  assert.equal(board.state[106], 1n);
  assert.equal(restored.state[106], 2n);
  console.log("UP snapshots, UTF-8 and boot layout checks passed");
}

async function deviceChecks() {
  let attached = 0, serviced = 0;
  const devices = {
    attach(s, bytes) {
      assert.equal(s.length, 1856);
      assert.equal(bytes.length, 128 << 20);
      attached++;
    },
    service(s) {
      // The first service simulates a pending device event before the next instruction.
      assert.equal(s[106], 0n);
      s[175] = ++serviced === 1 ? 1n : 0n;
    },
  };
  const board = await createBoard({...opts, initrdOffsetMiB: 56, devices});
  assert.equal(Buffer.compare(board.ram.subarray(56 << 20, (56 << 20) + opts.initramfs.length), opts.initramfs), 0);
  board.ram[120 << 20] = 123;
  board.state[800] = 17n;
  assert.equal(board.run(1).cycles, 1);
  assert.equal(serviced, 2);
  const restore = board.snapshot();
  await assert.rejects(createBoard({wasm, restore}), /Incompatible/);
  const again = await createBoard({wasm, devices, restore});
  assert.equal(attached, 2);
  assert.equal(again.ram[120 << 20], 123);
  assert.equal(again.state[800], 17n);
  console.log("SMP device event, framebuffer and device snapshot checks passed");
}

const tmp = mkdtempSync(join(dir, "test-"));
try {
  const booted = native(["--cpus", "2"], [...commands, "poweroff -f", ""].join("\n"));
  check(booted.stdout);
  assert.match(booted.stdout, /reboot: Power down/);
  for (const id of [0, 1]) assert.match(booted.stderr, new RegExp("cpu" + id + " cycles=[1-9]\\d* el0=[1-9]\\d* irq=[1-9]\\d* svc=[1-9]"));
  console.log("Native SMP shell passed", booted.stderr.trim());
  await replay(tmp);
  await hostChecks();
  await deviceChecks();
} finally {
  rmSync(tmp, {recursive: true, force: true});
}

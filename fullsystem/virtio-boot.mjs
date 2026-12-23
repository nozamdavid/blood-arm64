import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBoard } from "./host.mjs";
import { createDevices } from "./virtio.mjs";

const asset = name => readFileSync(new URL("../build/fullsystem/" + name, import.meta.url));
const smp = process.argv.includes("--smp");
const options = {
  cpus: smp ? 2 : 1, dtb: asset("board.dtb"),
  wasm: process.env.BOARD_WASM ? readFileSync(process.env.BOARD_WASM) : asset("board.wasm"),
  image: asset("Image"), initramfs: asset("initramfs.cpio"),
};

function prepareBoot() {
  const dir = mkdtempSync(join(tmpdir(), "blood-virtio-"));
  try {
    if (smp) {
      const dtb = join(dir, "smp.dtb");
      execFileSync(fileURLToPath(new URL("smp-dtb.sh", import.meta.url)), ["fullsystem/board.dts", dtb]);
      options.dtb = readFileSync(dtb);
    }
    const file = join(dir, "disk.img");
    execFileSync("mkfs.ext4", ["-q", "-F", file, "16M"]);
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function boot(disk, first) {
  const sent = [], incoming = [];
  const saved = Uint8Array.from(disk);
  let writes = 0;
  const devices = createDevices({
    disk,
    onDirty(offset, length) {
      assert.ok(offset >= 0 && length > 0 && offset + length <= disk.length);
      saved.set(disk.subarray(offset, offset + length), offset);
      writes++;
    },
    network: { send: frame => sent.push(frame), receive: () => incoming.shift() },
  });
  const board = await createBoard({ ...options, devices });
  const commands = [
    "test -b /dev/vda && echo block-ok",
    "cat /sys/class/net/eth0/address",
    "ip addr add 192.0.2.2/24 dev eth0 && ip link set eth0 up",
    "mount -t ext4 /dev/vda /data && echo mounted-ok",
    first ? "echo blood-disk-test > /data/check && sync" : "cat /data/check",
    "umount /data && echo unmounted-ok",
    "cat /proc/interrupts",
    "poweroff -f",
  ];
  let serial = "", next = 0, result;
  do {
    result = board.run(250000);
    serial += result.output;
    process.stdout.write(result.output);
    if (next < commands.length && serial.split("blood-arm64 # ").length > next + 1) {
      if (next === 3) {
        // Ask Linux for 192.0.2.2 using a broadcast ARP request from 192.0.2.1.
        incoming.push(Buffer.from("ffffffffffff02000000000108060001080006040001" +
          "020000000001c0000201000000000000c0000202", "hex"));
      }
      board.input(commands[next++] + "\r");
    }
    assert.ok(result.cycles < 500000000, "guest did not power off");
  } while (!result.poweredOff);
  const expected = ["block-ok", "02:00:00:00:00:02", "mounted-ok", "unmounted-ok"];
  if (!first) expected.push("blood-disk-test");
  for (const line of expected) {
    assert.ok(serial.split(/\r?\n/).includes(line), "missing serial line " + line);
  }
  assert.doesNotMatch(serial, /Kernel panic|Oops:|BUG:|WARNING: CPU/);
  if (smp) assert.match(serial, /CPU0 +CPU1/);
  for (const irq of [34, 35]) {
    assert.match(serial, new RegExp("[1-9]\\d*( +\\d+)* +GIC-0 +" + irq + " Level"));
  }
  assert.ok(sent.some(frame => Buffer.from(frame).toString("hex").startsWith(
    "02000000000102000000000208060001080006040002020000000002c0000202020000000001c0000201"
  )), "guest ARP response missing");
  assert.ok(writes > 0);
  assert.ok(Buffer.from(saved).equals(Buffer.from(disk)), "missed dirty range");
  return saved;
}

const saved = await boot(prepareBoot(), true);
await boot(saved, false);
console.log("Virtio ext4 reboot and Ethernet checks passed");

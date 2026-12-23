// Boot unmodified distribution kernels with the matching driver modules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBoard } from "./host.mjs";
import { createDevices } from "./virtio.mjs";
import { personalize } from "./entropy.mjs";

const build = fileURLToPath(new URL("../build/", import.meta.url));
const wasm = readFileSync(process.env.BOARD_WASM || join(build, "fullsystem/board.wasm"));
const releases = {alpine: "6.12.123-0-virt", debian: "6.1.0-50-cloud-arm64"};

function diskImage() {
  const temp = mkdtempSync(join(build, "vendor-test-"));
  try {
    const disk = join(temp, "disk");
    execFileSync("mkfs.ext4", ["-q", "-F", disk, "16M"]);
    return readFileSync(disk);
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

async function boot(profile) {
  const version = releases[profile];
  assert.ok(version, "unknown vendor profile");
  const asset = ext => readFileSync(join(build, "distros-native", profile + "-vendor." + ext));
  const devices = createDevices({disk: diskImage(), network: {send() {}, receive() {}}});
  const board = await createBoard({
    wasm, image: asset("Image"), dtb: personalize(asset("dtb")), initramfs: asset("cpio"),
    initrdOffsetMiB: 56, devices,
  });
  const commands = ["uname -r", "uname -m", "id -u", "cat /etc/os-release",
    "cat /sys/class/net/eth0/address", "echo vendor-ok > /data/check && sync && cat /data/check", "poweroff -f"];
  let serial = "", sent = 0, result;
  do {
    result = board.run(1000000);
    serial += result.output;
    process.stdout.write(result.output);
    if (sent < commands.length && serial.split("blood-arm64 # ").length > sent + 1) {
      board.input(commands[sent++] + "\r");
    }
    if (/Kernel panic|Oops:|BUG:/.test(serial)) throw Error("Kernel failure");
    assert.ok(result.cycles < 3000000000, "vendor boot exceeded iteration limit");
  } while (!result.poweredOff);
  assert.equal(sent, commands.length);
  assert.ok(result.userCycles && result.syscalls && result.irqs);
  assert.ok(serial.includes("Linux version " + version));
  assert.match(serial, /All CPU\(s\) started at EL1/);
  assert.match(serial, /reboot: Power down/);
  const lines = serial.split(/\r?\n/);
  for (const line of [version, "aarch64", "0", "ID=" + profile, "Persistent home on /dev/vda", "02:00:00:00:00:02", "vendor-ok"]) {
    assert.ok(lines.includes(line), "missing serial line " + line);
  }
  console.log(profile, result.perCpu);
}

const profiles = process.argv.slice(2);
for (const name of profiles.length ? profiles : ["alpine", "debian"]) await boot(name);

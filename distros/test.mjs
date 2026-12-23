// Offline integration checks. All commands and all graphics execute inside the guest.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBoard } from "../fullsystem/host.mjs";
import { createDevices } from "../fullsystem/virtio.mjs";
import { personalize } from "../fullsystem/entropy.mjs";

const build = fileURLToPath(new URL("../build/", import.meta.url));
const root = join(build, "distros-native");
const assets = name => readFileSync(join(build, "fullsystem", name));
const wasm = process.env.BOARD_WASM ? readFileSync(process.env.BOARD_WASM) : assets("board.wasm");
const selected = process.argv.slice(2);
const profiles = selected.length ? selected : ["alpine", "debian", "desktop"];
const packages = { alpine: "skalibs-libs-2.14.4.0-r0.apk", debian: "libtommath1_1.2.0-6+deb12u1_arm64.deb" };

function diskImage() {
  const temp = mkdtempSync(join(tmpdir(), "blood-distros-"));
  try {
    const data = join(temp, "data"), disk = join(temp, "disk");
    mkdirSync(data);
    for (const profile of profiles) {
      const file = packages[profile.replace(/-vendor$/, "")];
      if (file) copyFileSync(join(root, file), join(data, file));
    }
    execFileSync("mkfs.ext4", ["-q", "-F", "-d", data, disk, "16M"]);
    return readFileSync(disk);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function boot(profile, disk, previous) {
  const vendor = profile.endsWith("-vendor");
  const distro = profile.replace(/-vendor$/, "");
  const image = vendor ? readFileSync(join(root, profile + ".Image")) : assets("Image");
  const dtb = personalize(readFileSync(join(root, profile + ".dtb")));
  const initramfs = readFileSync(join(root, profile + ".cpio"));
  const devices = createDevices({ disk, network: { send() {}, receive() {} } });
  const board = await createBoard({ wasm, image, dtb, initramfs, initrdOffsetMiB: 56, devices });
  const desktop = profile.endsWith("desktop");
  let serial = "", result = { cycles: 0 };
  function until(done, label) {
    const start = result.cycles;
    while (!done()) {
      if (result.poweredOff || result.cycles - start > (vendor ? 5000000000 : 350000000) || /Kernel panic|Oops:|BUG:/.test(serial)) {
        throw Error(profile + " failed waiting for " + label + "\n" + serial.slice(-1600));
      }
      result = board.run(250000);
      serial += result.output;
    }
  }
  const prompt = "blood-arm64 # ";
  function command(input, expected) {
    const offset = serial.length;
    board.input(input + "\r");
    until(() => serial.includes(prompt, offset), input);
    // Exclude the echoed command itself.
    const response = serial.slice(offset).split("\n").slice(1).join("\n");
    assert.match(response, expected, input + "\n" + response);
  }
  until(() => serial.includes(prompt), "shell");
  assert.match(serial, /Persistent home on \/dev\/vda/);
  if (desktop) {
    assert.match(serial, /Blood desktop ready/);
    const fb = new Uint32Array(board.ram.buffer, board.ram.byteOffset + (120 << 20), 1024 * 768);
    const pixel = (x, y) => fb[1024*y+x];
    // Check glyphs in the framebuffer against the same font that the guest loaded.
    const name = "usr/local/share/font.bin\0";
    const start = (initramfs.lastIndexOf(name) + name.length + 3) & ~3;
    function shows(x, y, label) {
      for (let i=0; i<label.length; i++) {
        const font = start + label.charCodeAt(i)*16;
        for (let j=0; j<16; j++) for (let bit=0; bit<8; bit++) {
          const ink = Boolean(initramfs[font+j] & (128 >> bit));
          if (ink !== (pixel(x+i*8+bit,y+j) === 0x203950)) return false;
        }
      }
      return true;
    }
    assert.equal(pixel(24,194), 0x66e8d1); // active terminal title bar
    const sky = pixel(21,51);
    board.input("\x1b[<0;60;20M"); // Applications
    until(() => pixel(21,51) === 0x155f70, "launcher");
    board.input("\x1b[B\r"); // Files
    until(() => pixel(714,194) === 0x66e8d1 && pixel(728,288) === 0xadeade, "file selection");
    assert.equal(pixel(21,51), sky);
    board.input("\x1b[<0;805;327M"); // Documents
    until(() => shows(755,252,"/root/Documents"), "directory change");
    board.input("\x7f"); // parent
    until(() => shows(761,377,"Welcome.txt"), "directory return");
    board.input("\x1b[<0;805;385M"); // Welcome.txt
    until(() => shows(729,309,"Welcome to"), "file preview");
    board.input("\x7fnX-" + profile + "\r");
    until(() => shows(761,405,"X-"+profile) || shows(761,433,"X-"+profile), "new folder");
    board.input("\x14");
    until(() => pixel(24,194) === 0x66e8d1, "terminal focus");
  }
  command("tty", desktop ? /\/dev\/pts\/0/ : /\/dev\/ttyAMA0/);
  if (desktop) command("test -d X-" + profile + " && echo created", /created/);
  command("uname -m", /aarch64/);
  command("ip addr show eth0; ip route; cat /etc/resolv.conf",
    /10\.0\.2\.15\/24[^]*default via 10\.0\.2\.2[^]*nameserver 10\.0\.2\.3/);
  if (previous) command("cat proof", new RegExp("saved-" + previous));
  if (profile !== "public-desktop") command("dropbear -V", /Dropbear v/);
  if (vendor) command("uname -r", distro === "debian" ? /6\.1\.0-50-cloud-arm64/ : /6\.12\.123-0-virt/);
  if (distro === "debian") {
    command("apt --version; dpkg --print-architecture", /apt 2\.6\.2 \(arm64\)\r?\narm64/);
    command("dpkg -i /data/*.deb && dpkg-query -W libtommath1", /libtommath1(:arm64)?\s+1\.2\.0/);
  } else if (distro === "alpine") {
    command("apk --version", /apk-tools .*aarch64/);
    command("apk add --no-network /data/*.apk && apk info -e skalibs-libs", /OK:[^]*skalibs-libs/);
  }
  command("echo saved-" + profile + " >proof; sync; cat /data/root/proof", new RegExp("saved-" + profile));
  board.input("poweroff -f\r");
  until(() => result.poweredOff, "shutdown");
  assert.ok(result.userCycles && result.syscalls && result.irqs);
  assert.doesNotMatch(serial, /Kernel panic|Oops:|BUG:|WARNING: CPU/);
  console.log(profile, "passed", result.cycles, "cycles");
}

const disk = diskImage();
for (const [i, profile] of profiles.entries()) await boot(profile, disk, profiles[i-1]);

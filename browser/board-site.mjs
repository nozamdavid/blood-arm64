import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
// Bundle only the terminal and ARM64 board for a plain static file host.
import { existsSync, rmSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const publishing = process.argv.includes("--public");
const out = publishing ? "build/browser/public/" : "build/browser/board/";
rmSync(out, { recursive: true, force: true });
const board = "build/fullsystem/";
const terminal = "browser/node_modules/@xterm/";
const module = new WebAssembly.Module(readFileSync(board + "board.wasm"));
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.ok(WebAssembly.Module.exports(module).some(e => e.name === "board_run"));
mkdirSync(out + "fullsystem", { recursive: true });
cpSync(board + "notices", out + "notices", {recursive: true});
for (const name of ["board.wasm", "Image", "initramfs.cpio", "kernel.config"]) {
  cpSync(board + name, out + "fullsystem/" + name);
}
cpSync("fullsystem/host.mjs", out + "fullsystem/host.mjs");
for (const name of ["index.html", "console.css", "console.mjs", "board.mjs", "board-worker.mjs"]) {
  cpSync("browser/site/" + name, out + name);
}
for (const name of ["xterm/lib/xterm.mjs", "xterm/css/xterm.css", "addon-fit/lib/addon-fit.mjs"]) {
  cpSync(terminal + name, out + name.split("/").pop());
}
for (const name of ["xterm", "addon-fit"]) {
  cpSync(terminal + name + "/LICENSE", out + "notices/" + name + "-LICENSE");
}
const files = out + "fullsystem/";
for (const name of ["virtio", "entropy"]) cpSync("fullsystem/" + name + ".mjs", files + name + ".mjs");
cpSync("net/backend.mjs", files + "backend.mjs");
const jit = existsSync("build/jit-board/board.wasm");
if (jit) {
  cpSync("build/jit-board/board.wasm", files + "jit.wasm");
  cpSync("jit/board.mjs", files + "jit.mjs");
}
const profiles = {};
function profile(id, title, source, mode = "") {
  const dtb = id + ".dtb";
  const initrd = source === "busybox" ? "initramfs.cpio" : source + ".cpio.gz";
  if (source !== "busybox") {
    const path = "build/distros-native/" + source + ".cpio";
    if (!existsSync(path)) return;
    writeFileSync(files + initrd, gzipSync(readFileSync(path), {level: 4}));
  }
  const input = source === "busybox" ? board + initrd : "build/distros-native/" + source + ".cpio";
  execFileSync("fullsystem/profile-dtb.sh", [input, files + dtb, mode]);
  profiles[id] = {title, dtb, initrd, cpus: mode === "smp" ? 2 : 1, desktop: mode === "desktop"};
}
profile("board", "Linux 6.12 · BusyBox", "busybox");
profile("board-smp", "Linux 6.12 · 2 CPUs", "busybox", "smp");
if (publishing) {
  profile("desktop", "Linux desktop · BusyBox", "public-desktop", "desktop");
  if (profiles.desktop) cpSync("build/distros-native/notices", out + "notices", {recursive:true});
  writeFileSync(out + ".nojekyll", "");
} else {
  profile("desktop", "Alpine desktop", "desktop", "desktop");
  profile("native-alpine", "Alpine 3.22 · Linux 6.12", "alpine");
  profile("native-debian", "Debian 12 · Linux 6.12", "debian");
  for (const [id, title] of [["alpine-vendor", "Alpine · stock virt kernel"], ["debian-vendor", "Debian · stock cloud kernel"]]) {
    const image = "build/distros-native/" + id + ".Image";
    if (!existsSync(image)) continue;
    profile(id, title, id);
    if (!profiles[id]) continue;
    profiles[id].image = id + ".Image.gz";
    writeFileSync(files + profiles[id].image, gzipSync(readFileSync(image), {level: 4}));
  }
}
const disk = board + "empty.ext4";
rmSync(disk, {force:true});
execFileSync("mkfs.ext4", ["-q", "-F", disk, "64M"]);
writeFileSync(files + "disk.gz", gzipSync(readFileSync(disk)));
writeFileSync(out + "machines.json", JSON.stringify({board:true, base:false, profiles, jit, distros:{},
  defaultProfile: publishing && profiles.desktop ? "desktop" : "board"}));
console.log("Standalone ARM64 Linux console in " + out);

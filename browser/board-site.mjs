// Bundle only the terminal and ARM64 board for a plain static file host.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const out = "build/browser/board/";
const board = "build/fullsystem/";
const terminal = "browser/node_modules/@xterm/";
const module = new WebAssembly.Module(readFileSync(board + "board.wasm"));
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.ok(WebAssembly.Module.exports(module).some(e => e.name === "board_run"));
mkdirSync(out + "fullsystem", { recursive: true });
cpSync(board + "notices", out + "notices", {recursive: true});
for (const name of ["board.wasm", "Image", "board.dtb", "initramfs.cpio", "kernel.config"]) {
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
writeFileSync(out + "machines.json", JSON.stringify({ board: true, base: false, distros: {} }));
console.log("Standalone ARM64 Linux console in " + out);

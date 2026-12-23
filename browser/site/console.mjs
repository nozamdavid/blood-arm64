import { Terminal } from "./xterm.mjs";
import { FitAddon } from "./addon-fit.mjs";
import { createKernel, fetchRoutes } from "./web.mjs";
import { network } from "./network.mjs";
import { installDispatch } from "./_chunks/core.mjs";
import { makeDispatch } from "./dispatch.mjs";

const el = id => document.getElementById(id);
const buttons = [...document.querySelectorAll("[data-command]")];
const term = new Terminal({
  scrollback: 6000, cursorBlink: true, fontSize: innerWidth < 650 ? 12 : 14, lineHeight: 1.24,
  fontFamily: 'ui-monospace, "DejaVu Sans Mono", monospace',
  theme: { background: "#16191b", foreground: "#e5e9e6", cursor: "#ff835c", yellow: "#f6b269" }
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(el("terminal"));
fit.fit();
let vm, ready = false;
function state(text, live = false) {
  ready = live;
  el("state").textContent = text;
  el("state").dataset.ready = live;
  for (const button of buttons) button.disabled = !live;
}
state("Booting Linux");
const selector = el("machine");
const params = new URLSearchParams(location.search);
const selected = params.get("distro") || "base";
const connected = params.get("net") !== "0";
const persistent = selected !== "base" && params.get("data") !== "0";
const warn = message => {
  el("warning").hidden = false;
  el("warning").textContent = message;
};
async function switchTo(next) {
  const running = ready;
  if (running && !confirm("Restart Linux? Running programs will stop and unsaved RAM will be lost.")) {
    selector.value = selected;
    return;
  }
  selector.disabled = el("restart").disabled = true;
  try {
    if (running && persistent && vm && !await vm.sync({ timeout: 10000 })) {
      throw Error("The disk has not finished syncing. Power off from the shell before changing systems.");
    }
    const url = new URL(location.href);
    url.searchParams.set("distro", next);
    location.assign(url.href);
  } catch (error) {
    warn(error.message);
    selector.value = selected;
    selector.disabled = el("restart").disabled = false;
  }
}
selector.onchange = () => switchTo(selector.value);
el("restart").onclick = () => switchTo(selected);
el("net-test").hidden = !connected;
for (const button of buttons) button.onclick = () => {
  if (ready) vm.write(button.dataset.command + "\n");
  term.focus();
};
term.onData(text => vm?.write(text));
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));
new ResizeObserver(() => fit.fit()).observe(el("terminal"));

let interval;
try {
  if (!WebAssembly.Suspending) throw Error("This browser needs WebAssembly JSPI. Open the console in current Chromium.");
  async function load(name) {
    const response = await fetch("./" + name);
    if (!response.ok) throw Error("Failed to load " + name);
    return response.arrayBuffer();
  }
  const config = await fetch("./machines.json").then(res => res.json());
  const choices = { base: { title: "BusyBox" }, ...config.distros };
  for (const [id, machine] of Object.entries(choices)) selector.add(new Option(machine.title, id));
  selector.disabled = false;
  if (!Object.hasOwn(choices, selected)) throw Error("Image unavailable. Run npm --prefix browser run images and restart the server.");
  selector.value = selected;
  const modules = await Promise.all(["arm64.wasm", "ram.wasm"].map(load));
  const { dispatch, stats } = await makeDispatch(...modules);
  installDispatch(dispatch);
  const update = () => {
    for (const name of ["blood", "syscalls", "faults"]) el(name).value = stats[name].toLocaleString("en-US");
  };
  interval = setInterval(update, 250);
  const decoder = new TextDecoder();
  let tail = "";
  const image = config.distros[selected];
  const memoryMiB = image ? 512 : 256;
  let disk = persistent ? "Saved locally" : "RAM only";
  function displayConfig() {
    el("config").textContent = [memoryMiB + " MiB", disk, connected ? "HTTP mirrors" : "Offline"].join(" · ");
  }
  displayConfig();
  const diskError = message => {
    disk = "Disk unavailable";
    displayConfig();
    warn(message);
  };
  if (persistent && !globalThis.indexedDB) throw Error("IndexedDB unavailable. Open with ?data=0 to use RAM only.");
  vm = await createKernel({
    cpus: 1, memoryMiB, jit: false,
    distro: image ? { kind: "http", url: new URL("./images/" + selected + ".erofs", location.href).href, sha256: image.sha256 } : undefined,
    disks: persistent ? [{ kind: "data", template: "bundled", name: "blood-arm64-" + selected }] : [],
    net: connected ? network(fetchRoutes, location.origin) : undefined,
    log(message) {
      if (/not attached persistently/.test(message)) diskError(message);
      else console.debug(message);
    },
    onDiskError: (_, err) => diskError("Failed to save data. " + err.message),
    consoleSize: { cols: term.cols, rows: term.rows },
    onOutput(bytes) {
      term.write(bytes.slice());
      if (!ready) {
        tail = (tail + decoder.decode(bytes, {stream:true})).slice(-1024);
        if (image && tail.includes("unkernel base shell")) {
          diskError("The distribution failed to mount. Running the temporary BusyBox shell.");
        }
        if ((tail.includes("~ # ") || tail.includes("⇒")) && stats.blood > 0) {
          state("Shell ready", true);
          term.focus();
        }
      }
    }
  });
  const result = await vm.exited;
  update();
  if (result.kind === "trap") throw Error(result.reason);
  state(result.kind === "halt" ? "Powered off" : "Stopped");
  vm = null;
} catch (error) {
  state(ready ? "Execution failed" : "Boot failed");
  vm = null;
  term.writeln("\r\n" + error.message);
  console.error(error);
} finally {
  clearInterval(interval);
}

import { Terminal } from "./xterm.mjs";
import { FitAddon } from "./addon-fit.mjs";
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
  el("save").disabled = !live || saving;
  el("state").textContent = text;
  el("state").dataset.ready = live;
  for (const button of buttons) button.disabled = !live;
}

const selector = el("machine");
const params = new URLSearchParams(location.search);
let selected, persistent, saving = false;
const save = el("save"), restore = el("restore");
state("Booting Linux");
const snapshotURL = new URL("./snapshots/blood-smp-v1", location.href);
const warn = message => {
  el("warning").hidden = false;
  el("warning").textContent = message;
};
async function switchTo(next, resume = false) {
  if (saving) return;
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
    if (vm) await vm.stop();
    const url = new URL(location.href);
    if (resume) url.searchParams.set("resume", "1");
    else url.searchParams.delete("resume");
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
restore.onclick = () => switchTo("smp", true);
save.onclick = async () => {
  if (!ready || saving) return;
  saving = save.disabled = restore.disabled = selector.disabled = el("restart").disabled = true;
  save.textContent = "Saving…";
  try {
    const bytes = await vm.snapshot();
    const cache = await caches.open("blood-arm64");
    await cache.put(snapshotURL, new Response(bytes));
    restore.hidden = false;
    save.textContent = "Saved locally";
  } catch (error) {
    warn("Snapshot failed. " + error.message);
  } finally {
    saving = restore.disabled = selector.disabled = el("restart").disabled = false;
    save.disabled = !ready;
    setTimeout(() => { if (!saving) save.textContent = "Save snapshot"; }, 1800);
  }
};
for (const button of buttons) button.onclick = () => {
  if (ready) vm.write(button.dataset.command + (selected === "board" ? "\r" : "\n"));
  term.focus();
};
term.onData(text => vm?.write(text));
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));
new ResizeObserver(() => fit.fit()).observe(el("terminal"));

function update(stats) {
  for (const name of ["blood", "syscalls", "faults"]) el(name).value = stats[name].toLocaleString("en-US");
  if (stats.perCPU) {
    el("config").textContent = stats.perCPU.map((cpu, i) => "CPU " + i + " · " + cpu.blood.toLocaleString("en-US")).join("  /  ");
  }
}

async function startGuest({image, onOutput, consoleSize}) {
  const [{ createKernel, fetchRoutes }, { network }, { installDispatch }, { makeDispatch }] = await Promise.all([
    import("./web.mjs"), import("./network.mjs"), import("./_chunks/core.mjs"), import("./dispatch.mjs")
  ]);
  const connected = params.get("net") !== "0";
  el("net-test").hidden = !connected;
  async function load(name) {
    const response = await fetch("./" + name);
    if (!response.ok) throw Error("Failed to load " + name);
    return response.arrayBuffer();
  }
  const modules = await Promise.all(["arm64.wasm", "ram.wasm"].map(load));
  const { dispatch, stats } = await makeDispatch(...modules);
  installDispatch(dispatch);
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
  const timer = setInterval(() => update(stats), 250);
  const guest = await createKernel({
    cpus: 1, memoryMiB, jit: false,
    distro: image ? { kind: "http", url: new URL("./images/" + selected + ".erofs", location.href).href, sha256: image.sha256 } : undefined,
    disks: persistent ? [{ kind: "data", template: "bundled", name: "blood-arm64-" + selected }] : [],
    net: connected ? network(fetchRoutes, location.origin) : undefined,
    log(message) {
      if (/not attached persistently/.test(message)) diskError(message);
      else console.debug(message);
    },
    onDiskError: (_, err) => diskError("Failed to save data. " + err.message),
    consoleSize, onOutput
  }).catch(error => { clearInterval(timer); throw error; });
  guest.exited.then(() => { clearInterval(timer); update(stats); });
  return guest;
}

async function startSmp(options) {
  const { createMachine } = await import("/multicore/client.mjs");
  const resume = params.get("resume") === "1";
  let bytes;
  if (resume) {
    const url = new URL(location.href);
    url.searchParams.delete("resume");
    history.replaceState(null, "", url);
  }
  try {
    const cache = await caches.open("blood-arm64");
    save.hidden = false;
    const saved = await cache.match(snapshotURL);
    restore.hidden = !saved;
    restore.disabled = !saved;
    if (resume) {
      if (!saved) throw Error("No saved snapshot on this origin.");
      bytes = new Uint8Array(await saved.arrayBuffer());
    }
  } catch (error) {
    if (resume) throw error;
    warn("Snapshot storage unavailable. " + error.message);
  }
  const guest = await createMachine({ ...options, cpus: 2, memoryMiB: 256, restore: bytes });
  if (resume) {
    term.writeln("Resumed the saved Linux session. Press Enter to redraw the prompt.");
    state("Shell ready", true);
    term.focus();
  }
  return guest;
}

try {
  const config = await fetch("./machines.json").then(res => res.json());
  const choices = {
    ...(config.board && { board: { title: "Linux 6.12 · ARM64" } }),
    ...(config.base !== false && { base: { title: "BusyBox" } }), ...config.distros,
    ...(config.smp && { smp: { title: "BusyBox · 2 CPUs" } })
  };
  selected = params.get("distro") || (config.board ? "board" : "base");
  for (const [id, machine] of Object.entries(choices)) selector.add(new Option(machine.title, id));
  selector.disabled = false;
  selector.hidden = selector.length === 1;
  if (!Object.hasOwn(choices, selected)) throw Error("Machine unavailable. Build its assets or choose another system.");
  selector.value = selected;
  const image = config.distros[selected];
  const board = selected === "board";
  if (!board && !WebAssembly.Suspending) throw Error("This machine needs WebAssembly JSPI. Open the console in current Chromium.");
  persistent = !!image && params.get("data") !== "0";
  el("net-test").hidden = true;
  const decoder = new TextDecoder();
  let tail = "";
  const options = {
    consoleSize: { cols: term.cols, rows: term.rows },
    onStats: update,
    onOutput(bytes) {
      term.write(bytes.slice());
      if (ready) return;
      tail = (tail + (typeof bytes === "string" ? bytes : decoder.decode(bytes, {stream:true}))).slice(-1024);
      if (image && tail.includes("unkernel base shell")) warn("The distribution failed to mount. Running the temporary BusyBox shell.");
      if (tail.includes(board ? "blood-arm64 # " : "~ # ") || tail.includes("⇒")) {
        state("Shell ready", true);
        term.focus();
      }
    }
  };
  if (board) {
    el("halt").dataset.command = "poweroff -f";
    el("config").textContent = "128 MiB · EL1 + EL0 · PL011";
    el("units").textContent = "cycles";
    el("events").textContent = "interrupts";
    const { startBoard } = await import("./board.mjs");
    vm = startBoard(options);
  } else if (selected === "smp") {
    vm = await startSmp(options);
  } else {
    vm = await startGuest({ ...options, image });
  }
  const result = await vm.exited;
  if (result.kind === "trap") throw Error(result.reason);
  state(result.kind === "halt" ? "Powered off" : "Stopped");
} catch (error) {
  state(ready ? "Execution failed" : "Boot failed");
  term.writeln("\r\n" + error.message);
  console.error(error);
} finally {
  vm = null;
}

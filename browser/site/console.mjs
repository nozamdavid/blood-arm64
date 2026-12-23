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
let snapshotURL, board;
const warn = message => {
  el("warning").hidden = false;
  el("warning").textContent = message;
};
async function switchTo(next, resume = false) {
  if (saving) return;
  const running = ready;
  if (running && !confirm("Restart Linux? Running programs will stop. Use sync or Power off first to save pending disk writes. Unsaved RAM will be lost.")) {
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
restore.onclick = () => switchTo(selected, true);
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
  if (ready) vm.write(button.dataset.command + (board ? "\r" : "\n"));
  focusGuest();
};
term.onData(text => vm?.write(text));
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));
new ResizeObserver(() => fit.fit()).observe(el("terminal"));

function update(stats) {
  for (const name of ["blood", "syscalls", "faults"]) el(name).value = stats[name].toLocaleString("en-US");
  if (stats.perCpu?.length === 2) {
    el("blood").title = stats.perCpu.map((cpu,i) => "CPU " + i + " · " + cpu.cycles.toLocaleString()).join(" / ");
  }
  if (stats.perCPU) {
    el("config").textContent = stats.perCPU.map((cpu, i) => "CPU " + i + " · " + cpu.blood.toLocaleString("en-US")).join("  /  ");
  }
}

const canvas = el("desktop");
function focusGuest() {
  if (board?.desktop) canvas.focus();
  else term.focus();
}
function guestReady() {
  if (board?.desktop) {
    el("terminal").hidden = true;
    el("screen").hidden = false;
    document.querySelector(".tools strong").hidden = true;
    for (const button of buttons) button.hidden = button !== el("halt");
    el("halt").dataset.command = "\x14sync; poweroff -f";
    for (const button of document.querySelectorAll("[data-key]")) {
      button.hidden = false;
      button.onclick = () => {
        if (ready) vm.write(String.fromCharCode(Number(button.dataset.key)));
        canvas.focus();
      };
    }
  }
  state(board?.desktop ? "Desktop ready" : "Shell ready", true);
  focusGuest();
}
canvas.onpointerdown = event => {
  if (!ready || event.button !== 0) return;
  canvas.focus();
  const box = canvas.getBoundingClientRect();
  const x = 1 + Math.floor((event.clientX - box.left) * canvas.width / box.width);
  const y = 1 + Math.floor((event.clientY - box.top) * canvas.height / box.height);
  vm.write("\x1b[<0;" + x + ";" + y + "M");
};
canvas.onpaste = event => {
  if (!ready) return;
  event.preventDefault();
  vm.write(event.clipboardData.getData("text/plain").replace(/\r?\n/g, "\r"));
};
canvas.onkeydown = event => {
  if (!ready || event.altKey || event.metaKey || (event.ctrlKey && event.key.toLowerCase() === "v")) return;
  const keys = {Enter:"\r", Backspace:"\x7f", Escape:"\x1b", Tab:"\t",
    ArrowUp:"\x1b[A", ArrowDown:"\x1b[B", ArrowLeft:"\x1b[D", ArrowRight:"\x1b[C"};
  let value = keys[event.key];
  if (event.key.length === 1) {
    value = event.ctrlKey ? String.fromCharCode(event.key.toUpperCase().charCodeAt(0) & 31) : event.key;
  }
  if (value) {
    event.preventDefault();
    vm.write(value);
  }
};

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

async function snapshotBytes() {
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
  return bytes;
}
async function startSmp(options) {
  const { createMachine } = await import("/multicore/client.mjs");
  const bytes = await snapshotBytes();
  const guest = await createMachine({ ...options, cpus: 2, memoryMiB: 256, restore: bytes });
  if (bytes) {
    term.writeln("Resumed the saved Linux session. Press Enter to redraw the prompt.");
    state("Shell ready", true);
    term.focus();
  }
  return guest;
}

try {
  const config = await fetch("./machines.json").then(res => res.json());
  const choices = {
    ...config.profiles,
    ...(config.base !== false && { base: { title: "BusyBox" } }), ...config.distros,
    ...(config.smp && { smp: { title: "BusyBox · 2 CPUs" } })
  };
  selected = params.get("distro") || config.defaultProfile || (config.board ? "board" : "base");
  for (const [id, machine] of Object.entries(choices)) selector.add(new Option(machine.title, id));
  selector.disabled = false;
  selector.hidden = selector.length === 1;
  if (!Object.hasOwn(choices, selected)) throw Error("Machine unavailable. Build its assets or choose another system.");
  selector.value = selected;
  const image = config.distros[selected];
  board = config.profiles?.[selected];
  snapshotURL = new URL("./snapshots/blood-" + selected + "-v1" + (board && params.get("net") === "0" ? "-offline" : ""), location.href);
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
        guestReady();
      }
    }
  };
  if (board) {
    el("halt").dataset.command = "sync; poweroff -f";
    el("units").textContent = "cycles";
    el("events").textContent = "interrupts";
    const { startBoard } = await import("./board.mjs");
    const restore = await snapshotBytes();
    const connected = params.get("net") !== "0";
    const online = connected && !!config.online;
    const keep = !restore && params.get("data") !== "0";
    const jit = config.jit && board.cpus === 1 && params.get("jit") === "1";
    el("net-test").hidden = !connected;
    el("config").textContent = [board.cpus + (board.cpus === 1 ? " CPU" : " CPUs"), "128 MiB",
      jit ? "JIT" : "Interpreter", keep ? "Saved disk" : "RAM disk",
      online ? "Package mirrors" : connected ? "Local network" : "Offline"].join(" · ");
    if (restore) warn("Resumed a private disk copy. Save a new snapshot to keep further changes. Live connections must reconnect.");
    vm = startBoard({onOutput:options.onOutput, onStats:update, profile:board, name:selected,
      persistent:keep, connected, online, jit, restore, canvas:board.desktop ? canvas : undefined,
      onStarted() {
        if (restore) {
          term.writeln("Session resumed. Press Enter to redraw the prompt.");
          guestReady();
        }
      }
    });
  } else if (selected === "smp") {
    vm = await startSmp(options);
  } else {
    vm = await startGuest({ ...options, image });
  }
  const result = await vm.exited;
  if (result.kind === "trap") throw Error(result.reason);
  state(result.kind === "halt" ? "Powered off" : "Stopped");
} catch (error) {
  el("screen").hidden = true;
  el("terminal").hidden = false;
  state(ready ? "Execution failed" : "Boot failed");
  term.writeln("\r\n" + error.message);
  console.error(error);
} finally {
  vm = null;
}

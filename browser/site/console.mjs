import { Terminal } from "./xterm.mjs";
import { FitAddon } from "./addon-fit.mjs";
import { createKernel } from "./web.mjs";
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
el("restart").onclick = () => {
  if (!ready || confirm("Restart Linux and discard changes in guest RAM?")) location.reload();
};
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
  const modules = await Promise.all(["arm64.wasm", "ram.wasm"].map(load));
  const { dispatch, stats } = await makeDispatch(...modules);
  installDispatch(dispatch);
  const update = () => {
    for (const name of ["blood", "syscalls", "faults"]) el(name).value = stats[name].toLocaleString("en-US");
  };
  interval = setInterval(update, 250);
  const decoder = new TextDecoder();
  let tail = "";
  vm = await createKernel({
    cpus: 1, memoryMiB: 256, jit: false,
    consoleSize: { cols: term.cols, rows: term.rows },
    onOutput(bytes) {
      term.write(bytes.slice());
      if (!ready) {
        tail = (tail + decoder.decode(bytes, {stream:true})).slice(-1024);
        if (tail.includes("~ # ") && stats.blood > 0) {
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

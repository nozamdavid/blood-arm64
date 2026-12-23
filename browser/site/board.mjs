export function startBoard({ onOutput, onStats }) {
  const worker = new Worker(new URL("./board-worker.mjs", import.meta.url), { type: "module", name: "Blood ARM64 board" });
  const exit = Promise.withResolvers();
  function stop(result = { kind: "stop" }) {
    worker.terminate();
    exit.resolve(result);
  }
  worker.onerror = event => stop({ kind: "trap", reason: event.message || "Board worker failed" });
  worker.onmessage = ({ data }) => {
    if (data.output) onOutput(data.output);
    onStats({ blood: data.cycles, syscalls: data.syscalls, faults: data.irqs });
    if (data.poweredOff) stop({ kind: "halt" });
  };
  return {
    exited: exit.promise, stop,
    write: text => worker.postMessage(text),
    resize() {} // A PL011 serial line has no window-size signal.
  };
}

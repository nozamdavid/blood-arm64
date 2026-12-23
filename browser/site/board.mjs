export function startBoard({ onOutput, onStats, onStarted, canvas, ...settings }) {
  const worker = new Worker(new URL("./board-worker.mjs", import.meta.url), { type: "module", name: "Blood ARM64 board" });
  const exit = Promise.withResolvers();
  let pending;
  function finish(result) {
    worker.terminate();
    pending?.reject(Error("Machine stopped"));
    exit.resolve(result);
  }
  worker.onerror = event => finish({ kind: "trap", reason: event.message || "Board worker failed" });
  worker.onmessage = ({ data }) => {
    if (data.error) return finish({kind:"trap", reason:data.error});
    if (data.stopped) return finish({kind:"stop"});
    if (data.started) return onStarted();
    if (data.saved || data.saveError) {
      if (data.saved) pending.resolve(data.saved);
      else pending.reject(Error(data.saveError));
      pending = undefined;
      return;
    }
    if (data.output) onOutput(data.output);
    onStats({ blood: data.cycles, syscalls: data.syscalls, faults: data.irqs, perCpu:data.perCpu });
    if (data.poweredOff) finish({ kind: "halt" });
  };
  const display = canvas?.transferControlToOffscreen();
  const transfer = [display, settings.restore?.buffer].filter(Boolean);
  worker.postMessage({...settings, canvas:display}, transfer);
  return {
    exited: exit.promise,
    stop() { worker.postMessage({stop:true}); return exit.promise; },
    snapshot() {
      if (!pending) {
        pending = Promise.withResolvers();
        worker.postMessage({snapshot:true});
      }
      return pending.promise;
    },
    write: text => worker.postMessage(text),
    resize() {} // A PL011 serial line has no window-size signal.
  };
}

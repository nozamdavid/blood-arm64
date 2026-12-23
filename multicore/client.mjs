export async function createMachine({onOutput, onStats, ...options} = {}) {
  if (!crossOriginIsolated || typeof SharedArrayBuffer !== "function")
    throw Error("SMP Linux requires cross-origin isolation and shared memory");
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), {type: "module", name: "Blood CPU 0"});
  const boot = Promise.withResolvers(), exit = Promise.withResolvers();
  let pending, ended = false, latest;
  function finish(result) {
    ended = true;
    worker.terminate();
    const error = Error(result.reason || "VM stopped");
    pending?.reject(error);
    boot.reject(error);
    exit.resolve(result);
  }
  worker.onerror = e => finish({kind: "trap", reason: e.message || "CPU worker failed"});
  worker.onmessageerror = () => finish({kind: "trap", reason: "CPU worker message failed"});
  worker.onmessage = ({data}) => {
    switch (data.type) {
      case "ready": boot.resolve(); break;
      case "output": onOutput?.(data.chunk); break;
      case "stats": latest = data.stats; onStats?.(latest); break;
      case "exit": finish(data.result); break;
      case "fatal": finish({kind: "trap", reason: data.error}); break;
      case "snapshot":
        if (data.error) pending.reject(Error(data.error));
        else pending.resolve(data.image);
        pending = undefined;
        break;
    }
  };
  try {
    worker.postMessage({type: "boot", options});
    await boot.promise;
  } catch (error) {
    worker.terminate();
    throw error;
  }
  return {
    write: text => worker.postMessage({type: "write", text}),
    resize: (cols, rows) => worker.postMessage({type: "resize", cols, rows}),
    stats: () => latest,
    async snapshot() {
      if (ended || pending) throw Error(ended ? "VM stopped" : "Snapshot in progress");
      pending = Promise.withResolvers();
      worker.postMessage({type: "snapshot"});
      return pending.promise;
    },
    stop() {
      if (!ended) worker.postMessage({type: "stop"});
      return exit.promise;
    },
    exited: exit.promise
  };
}

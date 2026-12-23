// CPU 0 needs blocking Wasm atomics, which browsers forbid on the UI thread.
import * as sdk from "./web.mjs";
import { createLocalMachine } from "./machine.mjs";

let vm;
self.onmessage = async ({ data }) => {
  try {
    switch (data.type) {
      case "boot": {
        const response = await fetch(new URL("./arm64.wasm", import.meta.url));
        if (!response.ok) throw Error("Unable to load the Blood CPU");
        vm = await createLocalMachine(sdk, await response.arrayBuffer(), {
          ...data.options,
          onOutput: chunk => postMessage({type: "output", chunk: chunk.slice()}),
          onStats: stats => postMessage({type: "stats", stats})
        });
        postMessage({type: "ready"});
        const {kind, code, reason} = await vm.exited;
        postMessage({type: "exit", result: {kind, code, reason}});
        break;
      }
      case "write": vm.write(data.text); break;
      case "resize": vm.resize(data.cols, data.rows); break;
      case "stop": await vm.stop(); break;
      case "snapshot": {
        const image = await vm.snapshot();
        postMessage({type: "snapshot", image}, [image.buffer]);
        break;
      }
    }
  } catch (error) {
    postMessage({type: data.type === "snapshot" ? "snapshot" : "fatal", error: error.message || String(error)});
  }
};

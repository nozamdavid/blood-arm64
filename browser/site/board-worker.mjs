import { createBoard } from "./fullsystem/host.mjs";

async function load(name) {
  const response = await fetch(new URL("./fullsystem/" + name, import.meta.url));
  if (!response.ok) throw Error("Failed to load " + name);
  return response.arrayBuffer();
}

const [wasm, image, dtb, initramfs] = await Promise.all(
  ["board.wasm", "Image", "board.dtb", "initramfs.cpio"].map(load)
);
const board = await createBoard({ wasm, image, dtb, initramfs });
let timer, lastUpdate = 0;
self.onmessage = ({ data }) => {
  board.input(data);
  clearTimeout(timer);
  tick();
};
function tick() {
  const result = board.run(250000, true);
  const now = performance.now();
  if (result.output || result.poweredOff || now - lastUpdate >= 250) {
    postMessage(result);
    lastUpdate = now;
  }
  if (result.poweredOff) self.close();
  else timer = setTimeout(tick, result.waitMs);
}
tick();

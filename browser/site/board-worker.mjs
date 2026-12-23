import { createBoard } from "./fullsystem/host.mjs";
import { createDevices } from "./fullsystem/virtio.mjs";
import { personalize } from "./fullsystem/entropy.mjs";
import { createNetwork } from "./fullsystem/backend.mjs";

const diskSize = 64 << 20;
let board, timer, disk, file, dirty, frame, display, lastFrame = 0, lastUpdate = 0;
async function decode(stream) {
  return new Uint8Array(await new Response(stream.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}
async function load(name) {
  const response = await fetch(new URL("./fullsystem/" + name, import.meta.url));
  if (!response.ok) throw Error("Failed to load " + name);
  return name.endsWith(".gz") ? decode(response.body) : new Uint8Array(await response.arrayBuffer());
}
function write(offset, length) {
  if (!file) return;
  if (file.write(disk.subarray(offset, offset + length), {at:offset}) !== length) throw Error("Incomplete disk write");
  dirty = true;
}
function flush() {
  if (dirty) file.flush();
  dirty = false;
}
async function openDisk(name, persistent) {
  if (persistent) {
    try {
      const dir = await navigator.storage.getDirectory();
      const entry = await dir.getFileHandle("blood-arm64-" + name + ".ext4", {create:true});
      file = await entry.createSyncAccessHandle();
    } catch (error) {
      throw Error("Cannot open saved disk. Close other tabs running this machine or use ?data=0. " + error.message);
    }
  }
  if (file?.getSize()) {
    disk = new Uint8Array(diskSize);
    if (file.getSize() !== diskSize || file.read(disk, {at:0}) !== diskSize) throw Error("Invalid saved disk size");
  } else {
    disk = await load("disk.gz");
    if (disk.length !== diskSize) throw Error("Invalid disk template");
    write(0, disk.length);
    flush();
  }
}
function draw() {
  const pixels = new Uint32Array(board.ram.buffer, board.ram.byteOffset + (120 << 20), 1024 * 768);
  const target = new Uint32Array(frame.data.buffer);
  for (let i = 0; i < pixels.length; i++) {
    const p = pixels[i];
    target[i] = 0xff000000 | ((p & 255) << 16) | (p & 0xff00) | ((p >> 16) & 255);
  }
  display.putImageData(frame, 0, 0);
}
function shutdown(message) {
  clearTimeout(timer);
  file?.close();
  postMessage(message);
  self.close();
}
function tick() {
  clearTimeout(timer);
  try {
    const result = board.run(250000, true);
    flush();
    const now = performance.now();
    if (display && now - lastFrame > 65) {
      draw();
      lastFrame = now;
    }
    if (result.poweredOff) return shutdown(result);
    if (result.output || now - lastUpdate >= 250) {
      postMessage(result);
      lastUpdate = now;
    }
    timer = setTimeout(tick, result.waitMs);
  } catch (error) { shutdown({error:error.message}); }
}
async function boot({profile, name, persistent, online, connected, jit, restore, canvas}) {
  const {cpus, initrd} = profile;
  const wasm = await load(jit ? "jit.wasm" : "board.wasm");
  const createRunner = jit ? (await import("./fullsystem/jit.mjs")).createRunner : undefined;
  let image, dtb, initramfs;
  if (restore) {
    // A resumed disk is a private copy. Never roll back the user's newer home.
    const all = await decode(new Blob([restore]).stream());
    disk = all.subarray(0, diskSize);
    restore = all.subarray(diskSize);
  } else {
    [image, dtb, initramfs] = await Promise.all([load(profile.image ?? "Image"), load(profile.dtb), load(initrd)]);
    personalize(dtb);
    await openDisk(name, persistent);
  }
  const network = connected ? createNetwork({ origin:online ? location.origin : undefined, wake() {
    clearTimeout(timer);
    timer = setTimeout(tick, 0);
  }}) : undefined;
  const devices = createDevices({disk, onDirty:write, network});
  board = await createBoard({ wasm, image, dtb, initramfs, initrdOffsetMiB:56, cpus, devices, createRunner, restore });
  if (canvas) {
    display = canvas.getContext("2d", {alpha:false});
    frame = display.createImageData(1024, 768);
    draw();
  }
  postMessage({started:true});
  tick();
}
self.onmessage = async ({ data }) => {
  try {
    if (data.profile) return await boot(data);
    if (data.stop) return shutdown({stopped:true});
    if (data.snapshot) {
      // Both copies are taken during one worker event, between CPU slices.
      try {
        const stream = new Blob([disk, board.snapshot()]).stream().pipeThrough(new CompressionStream("gzip"));
        const saved = await new Response(stream).arrayBuffer();
        postMessage({saved}, [saved]);
      } catch (error) { postMessage({saveError:error.message}); }
    } else if (board) {
      board.input(data);
      tick();
    }
  } catch (error) { shutdown({error:error.message}); }
};

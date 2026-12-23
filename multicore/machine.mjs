import { stats } from "./dispatch.mjs";

// A checksum detects accidental damage before the SDK allocates guest RAM.
// Snapshots include the complete guest kernel. Only restore trusted images.
async function save(sdk, vm) {
  const bytes = sdk.encodeSnapshot(await vm.snapshot());
  const image = new Uint8Array(bytes.length + 32);
  image.set(bytes);
  image.set(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), bytes.length);
  return image;
}

async function load(sdk, image, cpus, memoryMiB) {
  if (!(image instanceof Uint8Array) || image.length < 44) throw Error("Invalid Blood snapshot");
  const bytes = image.subarray(0, -32);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (!digest.every((x, i) => image[bytes.length + i] === x)) throw Error("Snapshot checksum mismatch");
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
  const h = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  if (h.cpus !== cpus || h.memoryBytes !== memoryMiB * 1048576 || h.memory64 ||
      !h.fingerprint?.startsWith("blood-smp-v1-") || !Number.isSafeInteger(h.chunks) ||
      h.chunks < 0 || h.chunks > memoryMiB * 16 || !Number.isSafeInteger(h.inputBytes) ||
      h.inputBytes < 0 || 12 + length + h.inputBytes + h.chunks * 65540 !== bytes.length)
    throw Error("Snapshot does not match the Blood machine configuration");
  return sdk.decodeSnapshot(bytes);
}

export async function createLocalMachine(sdk, arm64, {
  cpus = 2, memoryMiB = 256, restore, onOutput, onStats, consoleSize
} = {}) {
  if (![1, 2].includes(cpus) || !Number.isInteger(memoryMiB) || memoryMiB < 128 || memoryMiB > 2048)
    throw Error("Use 1 or 2 CPUs and 128–2048 MiB of RAM");
  const blood = {
    module: await WebAssembly.compile(arm64),
    control: new Int32Array(new SharedArrayBuffer((cpus + 1) * 4)),
    counts: new BigUint64Array(new SharedArrayBuffer(cpus * 64))
  };
  const vm = await sdk.createKernel({
    blood, memoryMiB, memoryFallbackMiB: [], cpus, jit: false, worker: false, onOutput, consoleSize,
    cmdline: "console=hvc0 rdinit=/init kw.smp=boot",
    restore: restore == null ? undefined : await load(sdk, restore, cpus, memoryMiB)
  });
  if (vm.stats().cpus !== cpus) {
    await vm.stop();
    throw Error("Host could not start the requested CPU topology");
  }
  const read = () => stats(blood.counts);
  const timer = onStats && setInterval(() => onStats(read()), 250);
  return {
    write: text => vm.write(text),
    resize: (cols, rows) => vm.resize(cols, rows),
    snapshot: () => save(sdk, vm),
    stats: read,
    stop: () => vm.stop(),
    exited: vm.exited.then(result => {
      clearInterval(timer);
      onStats?.(read());
      return result;
    })
  };
}

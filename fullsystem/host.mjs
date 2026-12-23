// Browser and Node host for the Blood board, with optional external device backends.
const MiB = 1 << 20;
const smpSlots = 1856;
const ramSize = 128 * MiB;
const encoder = new TextEncoder();

// Same little-endian wire format as boot.py. Snapshots are trusted local files.
const magic = encoder.encode("BLDARM64");
const header = 32;

function parseSnapshot(data, devices) {
  if (!(data instanceof Uint8Array) || data.length < header || !magic.every((v, i) => data[i] === v)) {
    throw Error("Invalid board snapshot");
  }
  const view = new DataView(data.buffer, data.byteOffset, header);
  const [version, slots, size, queued, flags, tail] = Array.from({length: 6}, (_, i) => view.getUint32(8 + i * 4, true));
  if (version !== 1 || size !== ramSize || flags > 3 || tail > 3 ||
      Boolean(flags & 2) !== Boolean(devices) || (slots !== smpSlots && slots !== (devices ? 1024 : 768)) ||
      data.length !== header + slots * 8 + size + queued + tail) throw Error("Incompatible board snapshot");
  return {cpus: slots === smpSlots ? 2 : 1, poweredOff: Boolean(flags & 1), queued};
}

// Keep an incomplete UTF-8 suffix in the snapshot instead of hidden decoder state.
function utf8End(output) {
  let i = output.length - 1;
  while (i >= 0 && (output[i] & 0xc0) === 0x80) i--;
  if (i < 0 || output[i] < 0xc2 || output[i] > 0xf4) return output.length;
  const length = output[i] < 0xe0 ? 2 : output[i] < 0xf0 ? 3 : 4;
  return output.length - i < length ? i : output.length;
}

export async function createBoard({ wasm, image, dtb, initramfs, cpus, devices, createRunner, initrdOffsetMiB = 96, restore }) {
  const saved = restore == null ? null : parseSnapshot(restore, devices);
  cpus ??= saved?.cpus ?? 1;
  if (saved && cpus !== saved.cpus) throw Error("Snapshot CPU count mismatch");
  if (cpus !== 1 && cpus !== 2) throw RangeError("Invalid CPU count");
  if (!Number.isInteger(initrdOffsetMiB) || initrdOffsetMiB <= 2 || initrdOffsetMiB >= 112) {
    throw RangeError("Invalid initramfs offset");
  }
  const slots = cpus === 2 ? smpSlots : devices ? 1024 : 768;
  const { instance, module } = await WebAssembly.instantiate(wasm, {});
  if (WebAssembly.Module.imports(module).length) throw Error("Unexpected board imports");
  const e = instance.exports;
  e.__wasm_call_ctors?.();
  const runSlice = createRunner && cpus === 1 ? createRunner(e) : e.board_run;
  const state = e.blood_alloc(slots * 8, 16) >>> 0;
  const ram = e.blood_alloc(ramSize, 16) >>> 0;
  if (!state || !ram) throw Error("Cannot allocate board RAM");
  const bytes = new Uint8Array(e.memory.buffer, ram, ramSize);
  const s = new BigUint64Array(e.memory.buffer, state, slots);
  const slotBytes = new Uint8Array(s.buffer, state, slots * 8);
  const ramStart = header + slotBytes.length;
  const queueStart = ramStart + ramSize;
  const queue = [];
  let head = 0;
  let poweredOff = saved?.poweredOff ?? false;
  let pending = [];
  const decoder = new TextDecoder("utf-8", {ignoreBOM: true});
  if (saved) {
    slotBytes.set(restore.subarray(header, ramStart));
    if (cpus === 2 && (s[1792] !== 2n || s[1793] || s[1794] > 1n || s[1795] > s[1794] || s[1798] > 1024n)) {
      throw Error("Invalid snapshot scheduler state");
    }
    bytes.set(restore.subarray(ramStart, queueStart));
    for (const byte of restore.subarray(queueStart, queueStart + saved.queued)) queue.push(byte);
    pending = Array.from(restore.subarray(queueStart + saved.queued));
  } else {
    bytes.fill(0);
    s.fill(0n);
    function load(blob, start, end) {
      if (!(blob instanceof Uint8Array || blob instanceof ArrayBuffer) ||
          !blob.byteLength || blob.byteLength > (end - start) * MiB) throw Error("Invalid board image size");
      bytes.set(blob instanceof Uint8Array ? blob : new Uint8Array(blob), start * MiB);
    }
    load(image, 2, initrdOffsetMiB);
    // A Linux Image reserves additional space for its zero-initialized data.
    const linux = new DataView(bytes.buffer, ram + 2 * MiB, 64);
    if (linux.getUint32(56, true) === 0x644d5241 &&
        linux.getBigUint64(16, true) > BigInt((initrdOffsetMiB - 2) * MiB)) {
      throw Error("Kernel memory overlaps initramfs");
    }
    load(initramfs, initrdOffsetMiB, 112);
    load(dtb, 112, 114);
    s[0] = 0x47000000n;
    s[32] = 0x40200000n;
    s[110] = 0x3c5n; // EL1h with DAIF masked
    if (cpus === 2) s[1792] = 2n;
  }
  devices?.attach(s, bytes);
  return {
    state: s, ram: bytes,
    snapshot() {
      const queued = queue.length - head;
      const data = new Uint8Array(queueStart + queued + pending.length);
      const view = new DataView(data.buffer);
      data.set(magic);
      const flags = Number(poweredOff) | (devices ? 2 : 0);
      [1, slots, ramSize, queued, flags, pending.length].forEach((v, i) => view.setUint32(8 + i * 4, v, true));
      data.set(slotBytes, header);
      data.set(bytes, ramStart);
      data.set(queue.slice(head), queueStart);
      data.set(pending, queueStart + queued);
      return data;
    },
    input(data) {
      for (const byte of typeof data === "string" ? encoder.encode(data) : data) queue.push(byte);
    },
    run(budget = 250000, yieldOnIdle = false) {
      if (!Number.isInteger(budget) || budget <= 0 || budget > 0xffffffff) throw RangeError("Invalid budget");
      if (!poweredOff) devices?.service(s, bytes);
      let waitMs = 0;
      s[173] = yieldOnIdle ? 1n : 0n;
      const output = pending;
      const end = Number(s[106]) + budget;
      while (!poweredOff && Number(s[106]) < end) {
        if (!s[171] && head < queue.length) {
          s[171] = BigInt(queue[head++] + 1);
          if (head === queue.length) { head = 0; queue.length = 0; }
        }
        const slice = Math.min(end - Number(s[106]), queue.length ? 512 : budget);
        const status = runSlice(state, slots, ram, ramSize, slice);
        if (status === 1) {
          output.push(Number(s[172]) - 1);
          s[172] = 0n;
        } else if (status === 3) {
          poweredOff = true;
        } else if (status === 8) {
          waitMs = Number(s[174]) / 50000;
          break;
        } else if (status === 9) {
          devices?.service(s, bytes);
          if (s[175]) throw Error("Unhandled device request");
        } else if (status !== 0) {
          const id = cpus === 2 ? Number(s[1799]) : 0;
          const pc = s[id * 1024 + 32], word = s[id * 1024 + 150];
          throw Error(`Board stop ${status} CPU${id} PC=0x${pc.toString(16)} word=0x${word.toString(16)}`);
        }
      }
      pending = poweredOff ? [] : output.splice(utf8End(output));
      return {
        output: decoder.decode(Uint8Array.from(output)),
        poweredOff, waitMs, cycles: Number(s[106]), irqs: Number(s[155]),
        userCycles: Number(s[156]), syscalls: Number(s[153]),
        perCpu: Array.from({length: cpus}, (_, i) => {
          const base = 1800 + 4 * i;
          const [cycles, userCycles, irqs, syscalls] = cpus === 1
            ? [s[106], s[156], s[155], s[153]] : s.subarray(base, base + 4);
          return {cycles: Number(cycles), userCycles: Number(userCycles), irqs: Number(irqs), syscalls: Number(syscalls)};
        }),
      };
    },
  };
}

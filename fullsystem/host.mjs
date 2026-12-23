// Browser and Node host. All guest execution and devices live in the Blood module.
const MiB = 1 << 20;
const slots = 768;
const ramSize = 128 * MiB;
const encoder = new TextEncoder();

export async function createBoard({ wasm, image, dtb, initramfs }) {
  const { instance, module } = await WebAssembly.instantiate(wasm, {});
  if (WebAssembly.Module.imports(module).length) throw Error("Unexpected board imports");
  const e = instance.exports;
  e.__wasm_call_ctors?.();
  const state = e.blood_alloc(slots * 8, 16) >>> 0;
  const ram = e.blood_alloc(ramSize, 16) >>> 0;
  if (!state || !ram) throw Error("Cannot allocate board RAM");
  const bytes = new Uint8Array(e.memory.buffer, ram, ramSize);
  const s = new BigUint64Array(e.memory.buffer, state, slots);
  bytes.fill(0);
  s.fill(0n);
  function load(blob, start, end) {
    if (!blob?.byteLength || blob.byteLength > (end - start) * MiB) throw Error("Invalid board image size");
    bytes.set(new Uint8Array(blob), start * MiB);
  }
  load(image, 2, 96);
  load(initramfs, 96, 112);
  load(dtb, 112, 114);
  s[0] = 0x47000000n;
  s[32] = 0x40200000n;
  s[110] = 0x3c5n; // EL1h with DAIF masked
  const queue = [];
  let head = 0;
  let poweredOff = false;
  const decoder = new TextDecoder();
  return {
    input(data) {
      for (const byte of typeof data === "string" ? encoder.encode(data) : data) queue.push(byte);
    },
    run(budget = 250000, yieldOnIdle = false) {
      if (!Number.isInteger(budget) || budget <= 0 || budget > 0xffffffff) throw RangeError("Invalid budget");
      let waitMs = 0;
      s[173] = yieldOnIdle ? 1n : 0n;
      const output = [];
      const end = Number(s[106]) + budget;
      while (!poweredOff && Number(s[106]) < end) {
        if (!s[171] && head < queue.length) {
          s[171] = BigInt(queue[head++] + 1);
          if (head === queue.length) { head = 0; queue.length = 0; }
        }
        const slice = Math.min(end - Number(s[106]), queue.length ? 512 : budget);
        const status = e.board_run(state, slots, ram, ramSize, slice);
        if (status === 1) {
          output.push(Number(s[172]) - 1);
          s[172] = 0n;
        } else if (status === 3) {
          poweredOff = true;
        } else if (status === 8) {
          waitMs = Number(s[174]) / 50000;
          break;
        } else if (status !== 0) {
          throw Error(`Board stop ${status} PC=0x${s[32].toString(16)} word=0x${s[150].toString(16)}`);
        }
      }
      return {
        output: decoder.decode(Uint8Array.from(output), { stream: !poweredOff }),
        poweredOff, waitMs, cycles: Number(s[106]), irqs: Number(s[155]),
        userCycles: Number(s[156]), syscalls: Number(s[153]),
      };
    },
  };
}

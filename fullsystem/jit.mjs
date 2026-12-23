// The compiler is in Blood. This host supplies standard Wasm section framing,
// instantiation, cache management and the board_run-compatible dispatch loop.
const HOT = 8196, CAPACITY = 32768, CACHE = 256;
function leb(n) {
  return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)];
}

function instantiate(e, body) {
  const size = leb(body.length);
  const bytes = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    // type 0: jit_address, type 1: run(state, slots, ram, len, limit, code)
    1, 22, 2,
    0x60, 7, 127, 127, 127, 127, 126, 127, 127, 1, 127,
    0x60, 6, 127, 127, 127, 127, 127, 127, 1, 127,
    2, 14, 2, 1, 104, 1, 109, 2, 0, 0, 1, 104, 1, 97, 0, 0,
    3, 2, 1, 1,
    7, 7, 1, 3, 114, 117, 110, 0, 1,
    10, ...leb(1 + size.length + body.length), 1, ...size, ...body,
  );
  const module = new WebAssembly.Module(bytes);
  return new WebAssembly.Instance(module, { h: { m: e.memory, a: e.jit_address } }).exports.run;
}

// Install immediately after board constructors, before the host takes views.
// The scratch allocation lives as long as this dedicated board instance.
export function createRunner(e, { threshold = 128, stats = {}, minWords = 4 } = {}) {
  if (!Number.isSafeInteger(threshold) || threshold < 0 ||
      !Number.isInteger(minWords) || minWords < 1 || minWords > 128) throw RangeError("Invalid JIT options");
  if (!(e.memory.buffer instanceof ArrayBuffer) || !e.jit_compile || !e.jit_run || !e.jit_address)
    throw Error("Expected a single-threaded Blood JIT board module");
  const ptr = e.blood_alloc(HOT * 8 + CAPACITY, 16) >>> 0;
  if (!ptr) throw Error("JIT scratch allocation failed");
  const out = ptr + HOT * 8;
  const counters = new BigUint64Array(e.memory.buffer, ptr, HOT);
  counters.fill(0n);
  counters[0] = BigInt(threshold);
  const cache = new Map();
  let enabled = true;
  Object.assign(stats, { compiled: 0, invalidated: 0, translated: 0, calls: 0, disabled: 0 });

  function lookup(pc, addr) {
    // jit_ready has checked execute access. All cached words must still
    // match, including after remap, host input, DMA or interpreted stores.
    const code = new DataView(e.memory.buffer, addr, 4096 - Number(pc & 4095n));
    let block = cache.get(pc);
    if (block) {
      if (block.words.every((w, i) => code.getUint32(block.offsets[i], true) === w)) return block;
      cache.delete(pc);
      stats.invalidated++;
    }
    const result = e.jit_compile(out, CAPACITY, addr, code.byteLength, pc);
    const count = result >>> 16;
    if (count < minWords) return null;
    const meta = new DataView(e.memory.buffer, out + CAPACITY - 256, 256);
    const offsets = Array.from({ length: count }, (_, i) => meta.getUint16(i * 2, true));
    const words = offsets.map(index => code.getUint32(index, true));
    try {
      block = { words, offsets, run: instantiate(e, new Uint8Array(e.memory.buffer, out, result & 65535)) };
    } catch (error) {
      if (!(error instanceof WebAssembly.CompileError)) throw error;
      enabled = false;
      stats.disabled++;
      return null;
    }
    if (cache.size === CACHE) cache.delete(cache.keys().next().value);
    cache.set(pc, block);
    stats.compiled++;
    return block;
  }

  return function run(state, slots, ram, size, budget) {
    if (!enabled || (slots !== 768 && slots !== 1024)) return e.board_run(state, slots, ram, size, budget);
    const s = new BigUint64Array(e.memory.buffer, state, slots);
    const hot = new BigUint64Array(e.memory.buffer, ptr, HOT);
    const start = s[106];
    let remaining = budget, phase = 0;
    while (remaining > 0) {
      const status = e.jit_run(state, slots, ram, size, remaining, ptr, HOT, phase);
      if (status !== 11) return status;
      const offset = Number(hot[1]), limit = Number(hot[2]);
      const block = lookup(s[32], ram + offset);
      let skip = true;
      if (block && block.words.length <= limit) {
        const steps = block.run(state, slots, ram, size, limit, offset) >>> 0;
        stats.calls++;
        stats.translated += steps;
        if (steps) {
          skip = false;
          const n = BigInt(steps);
          s[106] += n;
          s[136] += n;
          s[156] += n;
          s[150] = BigInt(block.words[(steps - 1) % block.words.length]);
        }
        // Avoid paying the host crossing on every iteration for side exits.
        if (steps < block.words.length) hot[hot[3]] = 0n;
      } else if (!block) hot[hot[3]] = 0n;
      const elapsed = Number(s[106] - start);
      remaining = budget - elapsed;
      // Preserve the interpreter's masked timer cadence. Bit 5
      // suppresses the first probe even on a bailout with no progress.
      phase = (skip ? 32 : 0) | (elapsed & 31);
      if (!enabled) hot[0] = 0xffffffffffffffffn;
    }
    return 0;
  };
}

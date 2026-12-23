import { compileBlock } from "./compiler.mjs";

const SLOTS = 34, HEADER = SLOTS * 8, X = 4;
const CACHE_LIMIT = 256;

// Host adapter for a Blood Wasm instance with an initialized runtime. Each
// engine owns one contiguous allocation and a bounded, instance-local cache.
export class Engine {
  #e;
  #ptr;
  #size;
  #base;
  #cache = new Map();
  #enabled;
  stats = { compiled: 0, invalidated: 0, blocks: 0, translated: 0, ticks: 0, disabled: 0 };

  constructor(exports, base, size, { jit = true } = {}) {
    if (typeof base !== "bigint" || base < 0n || base >= (1n << 64n) ||
        !Number.isSafeInteger(size) || size < 0 || HEADER + size * 2 > 0xffffffff ||
        base + BigInt(size) > (1n << 64n)) throw new RangeError("invalid guest mapping");
    if (!(exports.memory.buffer instanceof ArrayBuffer))
      throw new TypeError("JIT requires exclusive, non-shared Wasm memory");
    this.#e = exports;
    this.#base = base;
    this.#size = size;
    this.#enabled = jit;
    this.#ptr = exports.blood_alloc(HEADER + size * 2, 16) >>> 0;
    if (!this.#ptr) throw new Error("Blood allocation failed");
    this.slots.fill(0n);
    this.data.fill(0);
    this.perms.fill(0);
  }

  get #buffer() {
    if (!this.#ptr) throw new Error("engine closed");
    return this.#e.memory.buffer;
  }

  // Reacquire views after any operation that could grow Wasm memory.
  get slots() { return new BigUint64Array(this.#buffer, this.#ptr, SLOTS); }
  get data() { return new Uint8Array(this.#buffer, this.#ptr + HEADER, this.#size); }
  get perms() { return new Uint8Array(this.#buffer, this.#ptr + HEADER + this.#size, this.#size); }

  close() {
    if (this.#ptr) {
      this.#cache.clear();
      this.#e.blood_free(this.#ptr, HEADER + this.#size * 2);
      this.#ptr = 0;
    }
  }

  #block() {
    const slots = this.slots;
    const pc = slots[32];
    if ((pc & 3n) || (slots[33] & ~0xf0000000n)) return null;
    const offset = Number(pc - this.#base);
    if (offset < 0 || offset > this.#size - 4) return null;
    const perms = this.perms;
    const code = new DataView(this.#buffer, this.#ptr + HEADER, this.#size);
    const fetch = i => {
      const p = offset + 4 * i;
      if (p > this.#size - 4 || !(perms[p] & perms[p + 1] & perms[p + 2] & perms[p + 3] & X))
        return null;
      return code.getUint32(p, true);
    };

    // An interpreted store or a host edit can change any byte, even in the
    // middle of a cached block. Validate the entire block before executing it.
    const cached = this.#cache.get(offset);
    if (cached) {
      if (cached.words.every((word, i) => fetch(i) === word)) return cached;
      this.#cache.delete(offset);
      this.stats.invalidated++;
    }
    let block;
    try {
      block = compileBlock(this.#e.memory, pc, fetch);
    } catch (error) {
      // No guest state was touched. A host may disable dynamic Wasm compilation.
      if (!(error instanceof WebAssembly.CompileError)) throw error;
      this.#enabled = false;
      this.stats.disabled++;
      return null;
    }
    if (block) {
      if (this.#cache.size >= CACHE_LIMIT) this.#cache.delete(this.#cache.keys().next().value);
      this.#cache.set(offset, block);
      this.stats.compiled++;
    }
    return block;
  }

  // One host call for the whole interpreter loop, with a u32 budget.
  runInterpreted(budget) {
    if (!Number.isInteger(budget) || budget < 0 || budget > 0xffffffff)
      throw new RangeError("invalid interpreter budget");
    if (!this.#ptr) throw new Error("engine closed");
    if (!budget) return { status: 0, steps: 0 };
    const data = this.#ptr + HEADER;
    const result = this.#e.arm64_run(this.#ptr, SLOTS, data, this.#size,
      data + this.#size, this.#size, this.#base, budget);
    return { status: Number(result >> 32n), steps: Number(result & 0xffffffffn) };
  }

  // Success means the entire budget retired. Failed attempts do not count.
  run(budget) {
    if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError("invalid budget");
    if (!this.#ptr) throw new Error("engine closed");
    let steps = 0;
    while (steps < budget) {
      const block = this.#enabled && this.#block();
      if (block && block.words.length <= budget - steps) {
        // A translated block only writes the register frame. If it branches
        // back to itself, no host call, store or permission edit can intervene
        // until we leave this synchronous loop. Recheck on all other entries.
        const slots = this.slots;
        const start = slots[32];
        const count = block.words.length;
        do {
          block.run(this.#ptr);
          steps += count;
          this.stats.blocks++;
          this.stats.translated += count;
        } while (count <= budget - steps && slots[32] === start);
        continue;
      }
      // Blood resolves unsupported forms, precise faults, and short budgets.
      this.stats.ticks++;
      const data = this.#ptr + HEADER;
      const status = this.#e.arm64_tick(this.#ptr, SLOTS, data, this.#size,
        data + this.#size, this.#size, this.#base);
      if (status) return { status, steps };
      steps++;
    }
    return { status: 0, steps };
  }
}

// This function is also embedded in the pinned SDK's secondary CPU workers.
// Each instance owns a private Blood stack and monitor. Only Linux RAM, the
// physical reservation table, transfer lock and counters cross worker bounds.
export function makeDispatch({ module, control, counts }, id) {
  let memory, blood, ram;
  const slot = id * 8;
  function attach(mem) {
    memory = mem;
    const buffer = memory.buffer;
    if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength >= 2 ** 32 ||
        new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) throw Error("Need little-endian shared memory32");
    const u8 = new Uint8Array(buffer), u16 = new Uint16Array(buffer);
    const u32 = new Uint32Array(buffer), u64 = new BigUint64Array(buffer);
    ram = new DataView(buffer);
    const lanes = { 1: u8, 2: u16, 4: u32, 8: u64 };
    // 16-byte physical granules. Each CPU reserves at most one. A granule
    // number + 1 fits in a positive i32 even at the top of memory32.
    const tag = p => (p >>> 4) + 1;
    let locked = false;
    function unlock() {
      locked = false;
      if (Atomics.exchange(control, 0, 0) === 2) Atomics.notify(control, 0, 1);
    }
    const env = {
      ram_read32: p => Atomics.load(u32, p >>> 2),
      ram_write32: (p, value) => Atomics.store(u32, p >>> 2, value),
      ram_read64: p => Atomics.load(u64, p >>> 3),
      ram_lock() {
        // No kernel callbacks or JSPI suspension inside a transfer.
        if (Atomics.compareExchange(control, 0, 0, 1) !== 0) {
          while (Atomics.exchange(control, 0, 2) !== 0) {
            if (Atomics.wait(control, 0, 2, 5000) === "timed-out")
              throw Error("Blood RAM lock stalled");
          }
        }
        locked = true;
      },
      ram_unlock: unlock,
      ram_reserve(p) { Atomics.store(control, id + 1, tag(p)); },
      ram_valid: p => +(Atomics.load(control, id + 1) === tag(p)),
      ram_invalidate(p) {
        for (let i = 1; i < control.length; i++) {
          if (Atomics.load(control, i) === tag(p)) Atomics.store(control, i, 0);
        }
      },
      ram_load: (p, width) => BigInt(Atomics.load(lanes[width], (p >>> 0) / width)),
      ram_commit(p, mode, old, value) {
        const width = mode & 15, view = lanes[width], index = (p >>> 0) / width;
        const next = width === 8 ? value : Number(value);
        if (mode & 16) {
          Atomics.store(view, index, next);
          return 1;
        }
        const expected = width === 8 ? BigInt.asUintN(64, old) : Number(old);
        return +(Atomics.compareExchange(view, index, expected, next) === expected);
      }
    };
    blood = new WebAssembly.Instance(module, {env}).exports;
    blood.__wasm_call_ctors?.();
    return () => { if (locked) unlock(); };
  }
  let cleanup;
  return (kernel, cpuPtr, regsPtr) => {
    cleanup ??= attach(kernel.memory);
    const cpu = Number(cpuPtr), regs = Number(regsPtr);
    if (memory !== kernel.memory || cpu <= 0 || cpu + 72 > ram.byteLength || cpu % 8 ||
        regs <= 0 || regs + 800 > ram.byteLength || regs % 8) throw Error("Invalid Blood context");
    const budget = ram.getBigUint64(cpu + 24, true);
    const start = ram.getBigUint64(cpu + 32, true);
    let event;
    try {
      event = blood.blood_run(cpu, regs, ram.byteLength);
    } finally {
      cleanup();
    }
    const retired = budget - ram.getBigUint64(cpu + 24, true);
    if (event < 0 || event > 6 || event !== ram.getUint32(cpu + 40, true) ||
        retired < 0n || BigInt.asUintN(64, start + retired) !== ram.getBigUint64(cpu + 32, true))
      throw Error("Invalid Blood event or retirement count");
    Atomics.add(counts, slot, retired);
    Atomics.add(counts, slot + 1 + event, 1n);
    return event;
  };
}

export function stats(counts) {
  const keys = ["blood", "budgets", "syscalls", "faults", "illegal", "breaks", "misaligned", "interrupts"];
  const perCPU = Array.from({length: counts.length / 8}, (_, cpu) =>
    Object.fromEntries(keys.map((key, i) => [key, Number(Atomics.load(counts, 8 * cpu + i))])));
  return { perCPU, ...Object.fromEntries(keys.map(key =>
    [key, perCPU.reduce((sum, row) => sum + row[key], 0)])) };
}

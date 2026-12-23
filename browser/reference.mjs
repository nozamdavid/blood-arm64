// The kernel owns task switches and guest data accesses. The single CPU is
// synchronous between events, so each kw_run observes one address space.
const PAGE = 4096;
const U64 = value => BigInt.asUintN(64, value);
const wrapAddress = (base, offset) => Number(U64(base + offset));

// Mirror the public kw_emu.h Sv48 instruction-fetch rules. Never fill a TLB or
// alter a PTE. A missing, inaccessible or uncertain translation goes to kwemu,
// which raises the actual Linux fault and leaves PC on the offending word.
export function codePage(mem, cpu, pc) {
  if (pc >> 48n || (pc & 3n)) return null;
  const base = mem.getBigUint64(cpu, true);
  let page = wrapAddress(base, mem.getBigUint64(cpu + 8, true));
  for (let shift = 39n; shift >= 12n; shift -= 9n) {
    if (page % PAGE || page > mem.byteLength - PAGE) return null;
    const slot = page + Number((pc >> shift) & 511n) * 8;
    const pte = mem.getBigUint64(slot, true);
    if (!(pte & 1n)) return null;
    page = wrapAddress(base, ((pte >> 10n) & 0xfffffffffffn) << 12n);
    if (shift > 12n) {
      if (pte & 14n) return null;
    } else if ((pte & 0x58n) !== 0x58n || (pte & 6n) === 4n) return null;
  }
  return page <= mem.byteLength - PAGE ? page : null;
}

// Keep memory, exclusive reservations, cache maintenance, system instruction
// effects, exception delivery and host clocks with Linux's original engine.
function registerOp(word) {
  const group = (word >>> 25) & 15;
  if (group < 4 || (group & 5) === 4) return false; // unallocated or load/store
  return (word >>> 24) !== 0xd4 && (word >>> 24) !== 0xd5;
}

const FRAME = 110;
// The kernel packs NZCV/FPCR together and stores FPSR, a pad, TPIDR and
// then V0..31. Blood uses one slot per scalar. Never write the kernel pad.
function toBlood(frame, task, count) {
  frame.set(task.subarray(0, 67));          // 31 X, SP, PC, NZCV
  frame.set(task.subarray(72, 200), 68);    // 32 vector registers
  frame[196] = task[67];                    // FPCR
  frame[198] = task[68];                    // FPSR
  frame[200] = task[70];                    // TPIDR_EL0
  frame[201] = task[71];
  frame[202] = 0x3ff;                       // features enabled in the pinned kernel
  frame[214] = 1;                           // 8c60aa6 branch and LDAPR semantics
  frame[212] = Number(count & 0xffffffffn);
  frame[213] = Number(count >> 32n);
}

function commit(task, frame) {
  task.set(frame.subarray(0, 67));
  task.set(frame.subarray(68, 196), 72);
  task[67] = frame[196];
  task[68] = frame[198];
  task[70] = frame[200];
  task[71] = frame[201];
}

export async function makeDispatch(bytes, { audit = false } = {}) {
  const { instance: { exports: blood } } = await WebAssembly.instantiate(bytes, {});
  blood.__wasm_call_ctors?.();
  const ptr = blood.blood_alloc(FRAME * 8, 16) >>> 0;
  if (!ptr || !blood.arm64_step_full) throw Error("Build the 110-slot Blood bridge first");
  const stats = { blood: 0, kwemu: 0, entries: 0, compared: 0, faults: 0, unsupported: 0 };
  const fallbacks = new Map();
  let frame = new Uint32Array(blood.memory.buffer, ptr, FRAME * 2);
  frame.fill(0);
  const expected = new Uint32Array(200);
  function auditStep(raw, word, stock, cpuPtr, regsPtr, mem, cpu, pc, left) {
    // The guest is single-threaded. Let the original engine take one
    // instruction from the same pre-state. It owns icount and the event.
    expected.set(raw);
    commit(expected, frame);
    mem.setBigUint64(cpu + 24, 1n, true);
    const event = stock(cpuPtr, regsPtr);
    if (event || mem.getBigUint64(cpu + 24, true) !== 0n) {
      throw Error("Unexpected reference exit " + event + " for 0x" + word.toString(16));
    }
    mem.setBigUint64(cpu + 24, left - 1n, true);
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== expected[i]) {
        throw Error(`Divergence at PC 0x${pc.toString(16)} word 0x${word.toString(16)} byte ${i*4} expected ${raw[i]} got ${expected[i]}`);
      }
    }
    stats.compared++;
  }
  function dispatch(kernel, cpuPtr, regsPtr) {
    const cpu = Number(cpuPtr), regs = Number(regsPtr);
    const mem = new DataView(kernel.memory.buffer);
    const raw = new Uint32Array(mem.buffer, regs, 200);
    const irq = Number(mem.getBigUint64(cpu + 16, true));
    let left = mem.getBigUint64(cpu + 24, true);
    const stock = kernel.exports.kw_stock;
    let page = null, vpn;
    stats.entries++;
    while (left && !(irq && mem.getUint32(irq, true))) {
      const pc = mem.getBigUint64(regs + 256, true);
      if ((pc >> 12n) !== vpn) {
        vpn = pc >> 12n;
        page = codePage(mem, cpu, pc);
      }
      if (page !== null && !(pc & 3n)) {
        const word = mem.getUint32(page + Number(pc & 4095n), true);
        if (registerOp(word)) {
          if (!frame.byteLength) frame = new Uint32Array(blood.memory.buffer, ptr, FRAME * 2);
          const count = mem.getBigUint64(cpu + 32, true);
          toBlood(frame, raw, count);
          const status = blood.arm64_step_full(ptr, FRAME, word);
          if (status === 0) {
            if (!frame.byteLength) frame = new Uint32Array(blood.memory.buffer, ptr, FRAME * 2);
            if (audit) {
              auditStep(raw, word, stock, cpuPtr, regsPtr, mem, cpu, pc, left);
            } else {
              commit(raw, frame);
              mem.setBigUint64(cpu + 32, count + 1n, true);
              mem.setBigUint64(cpu + 24, left - 1n, true);
            }
            left--;
            stats.blood++;
            continue;
          }
          if (status !== 1) throw Error("Invalid Blood CPU frame or register exit " + status);
          stats.unsupported++;
        }
        if (audit) fallbacks.set(word, (fallbacks.get(word) ?? 0) + 1);
      }
      // Use a one-instruction sub-budget. Restore the unused outer budget on
      // *every* return, including a non-retiring page fault and a retired SVC.
      mem.setBigUint64(cpu + 24, 1n, true);
      const event = stock(cpuPtr, regsPtr);
      const retired = 1n - mem.getBigUint64(cpu + 24, true);
      stats.kwemu += Number(retired);
      if (event === 2) stats.faults++;
      left -= retired;
      mem.setBigUint64(cpu + 24, left, true);
      if (event || !left) return event;
      if (!retired) throw Error("kwemu made no progress");
    }
    // Let kwemu populate its own interrupt or budget event.
    return stock(cpuPtr, regsPtr);
  }
  return { dispatch, stats, fallbacks };
}

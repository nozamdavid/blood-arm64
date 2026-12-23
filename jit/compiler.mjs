// A block is a Wasm function (frame: i32) -> (). Its only import is Blood's
// memory. Every load/store addresses a constant register slot relative to the
// trusted frame pointer. No guest address is used as a Wasm pointer.
const PC = 32, NZCV = 33;
const ADD = 0x7c, SUB = 0x7d, AND = 0x83, OR = 0x84, XOR = 0x85;
const SHL = 0x86, ASR = 0x87, LSR = 0x88, EQZ = 0x50, LT_U = 0x54, GE_U = 0x5a;
const WRAP = 0xa7, EXTEND = 0xad, SELECT = 0x1b;
const FRAME = [0x20, 0], A = [0x20, 1], B = [0x20, 2], R = [0x20, 3];

function uleb(n) {
  const bytes = [];
  while (n >= 128) {
    bytes.push((n & 127) | 128);
    n >>>= 7;
  }
  return [...bytes, n];
}

function constant(value) {
  // i64.const uses signed LEB128, including for addresses above 2^63.
  let n = BigInt.asIntN(64, BigInt(value));
  const bytes = [0x42];
  while (n < -64n || n > 63n) {
    bytes.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  return [...bytes, Number(n & 127n)];
}

function load(slot, wide, signed = false) {
  const op = wide ? 0x29 : signed ? 0x34 : 0x35; // i64.load / load32_s / load32_u
  return [...FRAME, op, wide ? 3 : 2, ...uleb(slot * 8)];
}

function write(slot, value) {
  return [...FRAME, ...value, 0x37, 3, ...uleb(slot * 8)]; // i64.store
}

function flags(wide, sub) {
  const sign = constant(wide ? 63 : 31);
  const n = [...R, ...sign, LSR, ...constant(31), SHL];
  const z = [...R, EQZ, EXTEND, ...constant(30), SHL];
  const carry = sub ? [...A, ...B, GE_U] : [...R, ...A, LT_U];
  const c = [...carry, EXTEND, ...constant(29), SHL];
  // V is the top bit of (a ^ result) & (sub ? a ^ b : result ^ b).
  const v = [...A, ...R, XOR, ...(sub ? A : R), ...B, XOR, AND, ...sign, LSR,
    ...constant(28), SHL];
  return write(NZCV, [...n, ...z, OR, ...c, OR, ...v, OR]);
}

function arithmetic(word, immediate) {
  const wide = word >>> 31, sub = word & 0x40000000, set = word & 0x20000000;
  const rd = word & 31, rn = (word >>> 5) & 31;
  const a = !immediate && rn === 31 ? constant(0) : load(rn, wide);
  let b;
  if (immediate) {
    b = constant(((word >>> 10) & 4095) << ((word & 0x400000) ? 12 : 0));
  } else {
    const rm = (word >>> 16) & 31, shift = (word >>> 22) & 3;
    const amount = (word >>> 10) & 63;
    if (shift === 3 || (!wide && amount >= 32)) return null;
    b = rm === 31 ? constant(0) : load(rm, wide, shift === 2);
    b.push(...constant(amount), [SHL, LSR, ASR][shift]);
    if (!wide) b.push(WRAP, EXTEND);
  }
  // Snapshot both operands before writeback, including aliases. W inputs and
  // results are zero-extended before the unsigned comparisons in flags().
  const ops = [...a, 0x21, 1, ...b, 0x21, 2, ...A, ...B, sub ? SUB : ADD];
  if (!wide) ops.push(WRAP, EXTEND);
  ops.push(0x21, 3);
  if (rd !== 31 || (immediate && !set)) ops.push(...write(rd, R));
  if (set) ops.push(...flags(wide, sub));
  return ops;
}

function translate(word, pc) {
  const immediate = (word & 0x1f800000) === 0x11000000;
  if (immediate || (word & 0x1f200000) === 0x0b000000) {
    const ops = arithmetic(word, immediate);
    return ops && { ops };
  }
  if ((word & 0x7f800000) === 0x52800000) { // MOVZ
    const half = (word >>> 21) & 3, rd = word & 31;
    if (!(word >>> 31) && half >= 2) return null;
    const value = BigInt((word >>> 5) & 65535) << BigInt(16 * half);
    return { ops: rd === 31 ? [] : write(rd, constant(value)) };
  }
  if ((word & 0xfc000000) === 0x14000000) { // B
    return { exit: constant(pc + BigInt((word << 6) >> 4)) };
  }

  let zero, invert;
  if ((word & 0x7e000000) === 0x34000000) { // CBZ / CBNZ
    const rt = word & 31;
    zero = [...(rt === 31 ? constant(0) : load(rt, word >>> 31)), EQZ];
    invert = word & 0x01000000;
  } else if ((word & 0xff00001e) === 0x54000000) { // B.EQ / B.NE
    zero = [...load(NZCV, false), ...constant(1 << 30), AND, EQZ, 0x45];
    invert = word & 1;
  } else {
    return null;
  }
  const target = constant(pc + BigInt(((word << 8) >> 13) * 4)); // sign_extend(imm19) * 4
  const next = constant(pc + 4n);
  if (invert) zero.push(0x45); // i32.eqz
  return { exit: [...target, ...next, ...zero, SELECT] };
}

function instantiate(memory, ops) {
  const body = [1, 3, 0x7e, ...ops, 0x0b]; // three i64 locals and end
  const code = [1, ...uleb(body.length), ...body];
  const module = new WebAssembly.Module(new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 0x60, 1, 0x7f, 0, // type (i32) -> ()
    2, 8, 1, 1, 104, 1, 109, 2, 0, 0, // import h.m memory
    3, 2, 1, 0, // function of type 0
    7, 7, 1, 3, 114, 117, 110, 0, 0, // export run
    10, ...uleb(code.length), ...code,
  ]));
  return new WebAssembly.Instance(module, { h: { m: memory } }).exports.run;
}

// fetch(i) returns a little-endian word or null for a non-executable span.
// Speculative fetch never delivers faults. Blood issues them at the actual PC.
export function compileBlock(memory, pc, fetch) {
  const words = [], ops = [];
  let exit;
  while (words.length < 32) {
    const word = fetch(words.length);
    if (word === null) break;
    const instr = translate(word, pc);
    if (!instr) break;
    words.push(word);
    if (instr.exit) {
      exit = instr.exit;
      break;
    }
    ops.push(...instr.ops);
    pc += 4n;
  }
  if (!words.length) return null;
  ops.push(...write(PC, exit ?? constant(pc)));
  return { words, run: instantiate(memory, ops) };
}

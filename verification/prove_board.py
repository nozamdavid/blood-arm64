#!/usr/bin/env python3
"""Verify selected fullsystem walk and exception arithmetic with bitvectors."""

import z3

from prove_memory import PAGE, ROOT, check, match_source, widesum


RAM = 0x40000000
FRAME = 0xFFFFFFFFF000
VA_SHIFTS = (39, 30, 21, 12)


def check_source_contracts():
    mmu = "fullsystem/mmu.blood"
    if f"\npriv const RAM: u64 = {RAM:#x}\n" not in (ROOT / mmu).read_text(encoding="utf-8"):
        raise SystemExit(f"Source contract drift in {mmu}:RAM")
    match_source(mmu, "walk", [
        "if sz < 16 || sz > 39 || ram.len() < 4096 { return BAD }",
        "let bits = 64 - sz",
        "let shift: u64 = if bits > 39 { 39 } else if bits > 30 { 30 } else { 21 }",
        "let table = (if lower { s[TTBR0] } else { s[TTBR1] }) & 0xfffffffff000",
        "let mask: u64 = (1 << (bits - shift)) - 1",
        "if table < RAM || table - RAM > ram.len() - 4096 { return BAD }",
        "let desc = read(ram, table - RAM + ((va >> shift) & mask) * 8, 8)",
        "table = desc & 0xfffffffff000",
        "shift -= 9\n            mask = 511\n            continue",
        "if shift == 39 || (shift == 12 && (desc & 2) == 0) { return BAD }",
        "let low: u64 = (1 << shift) - 1",
        "let pa = (table & ~low) | (va & low)",
    ])
    match_source(mmu, "read", [
        "for i in 0..n { v |= ram[offset + i].to_u64() << (8 * i) }",
    ])
    path = "fullsystem/privilege.blood"
    match_source(path, "user", ["(s[PS] & 12) == 0"])
    match_source(path, "switch_ps", [
        "s[SP0 + (s[PS] & 1)] = c.sp", "s[PS] = value & 0x3cf",
        "c.sp = s[SP0 + (value & 1)]",
    ])
    match_source(path, "exception", [
        "let vector: u64 = if user(s) { 0x400 } else if (s[PS] & 1) != 0 { 0x200 } else { 0 }",
        "s[SPSR] = s[PS] | c.nzcv.to_u64()", "s[ELR] = c.pc",
        "if !irq { s[ESR] = syndrome | 0x2000000 }",
        "switch_ps(mut c, mut s, 0x3c5)",
        "c.pc = (s[VBAR] & 0xfffffffffffff800) | vector | (if irq { 0x80 } else { 0 })",
        "c.clear_exclusive()",
    ])
    match_source(path, "system", [
        "if w == 0xd69f03e0 && !user(s) {",
        "let saved = s[SPSR]", "switch_ps(mut c, mut s, saved)",
        "c.nzcv = saved.to_u32() & 0xf0000000", "c.pc = s[ELR]", "c.clear_exclusive()",
    ])
    match_source("fullsystem/extended_system.blood", "system_access_trap", [
        """let iss = (((w >> 19) & 3) << 20) | (((w >> 5) & 7) << 17) |
        (((w >> 16) & 7) << 14) | (((w >> 12) & 15) << 10) |
        ((w & 31) << 5) | (((w >> 8) & 15) << 1) | ((w >> 21) & 1)""",
        "exception(mut c, mut s, (0x18 << 26) | iss.to_u64(), false)",
    ])


def prove_walk():
    va, descriptor, length, sz, byte = z3.BitVecs("va descriptor length sz byte", 64)
    bits = 64 - sz
    shift = z3.If(z3.UGT(bits, 39), z3.BitVecVal(39, 64),
                  z3.If(z3.UGT(bits, 30), z3.BitVecVal(30, 64), z3.BitVecVal(21, 64)))
    supported = [z3.UGE(sz, 16), z3.ULE(sz, 39)]
    check("first-level index has 1 through 9 bits", supported,
          z3.And(z3.UGE(bits - shift, 1), z3.ULE(bits - shift, 9)))

    # The first level has the reduced mask above. Every descent subtracts nine
    # from shift and uses the next 9-bit VA field. Prove a single read for any of
    # these masks, then apply the result once at each reached level.
    table = descriptor & FRAME
    offset = table - RAM
    mask, level_shift = z3.BitVecs("mask level_shift", 64)
    slot = (z3.LShR(va, level_shift) & mask) * 8
    assumptions = [z3.UGE(length, PAGE), z3.UGE(table, RAM), z3.ULE(offset, length - PAGE),
                   z3.ULE(mask, 511), z3.ULT(byte, 8)]
    routed = offset + slot + byte
    wide_routed = widesum(offset, slot) + z3.ZeroExt(1, byte)
    check("every descriptor byte stays in the admitted RAM page and slice", assumptions,
          z3.And(z3.ULT(slot + byte, PAGE), z3.ULT(wide_routed, z3.ZeroExt(1, length)),
                 z3.ZeroExt(1, routed) == wide_routed))
    check("control: one extra descriptor index bit can leave the table", assumptions[:3] + [
        mask == 1023, byte == 7, level_shift == 12,
    ], z3.ULT(slot + byte, PAGE), z3.sat)

    for leaf_shift in VA_SHIFTS[1:]:
        low = (1 << leaf_shift) - 1
        pa = (table & ~low) | (va & low)
        # Reference splits the physical address into its frame number and the
        # remainder of the virtual address in that frame.
        check(f"level {VA_SHIFTS.index(leaf_shift)} output frame and offset", [],
              z3.And(z3.LShR(pa, leaf_shift) == z3.LShR(table, leaf_shift),
                     z3.URem(pa, 1 << leaf_shift) == z3.URem(va, 1 << leaf_shift),
                     z3.LShR(pa, 48) == 0))


def prove_exceptions():
    pc, vbar, ps, flags, sp, other_sp = z3.BitVecs("pc vbar ps flags sp other_sp", 64)
    irq = z3.Bool("irq")
    mode = ps & 15
    legal = [z3.Or(mode == 0, mode == 4, mode == 5), (ps & ~0x3CF) == 0,
             (flags & ~0xF0000000) == 0]
    saved = ps | flags
    elr = pc
    sp0_after_entry = z3.If((ps & 1) == 0, sp, other_sp)
    sp1_after_entry = z3.If((ps & 1) == 1, sp, other_sp)
    # Entry and return are adjacent. ERET saves the active handler SP back in
    # SP_EL1 before reselecting the original bank.
    eret_sp = z3.If((saved & 1) == 0, sp0_after_entry, sp1_after_entry)
    check("unchanged ERET frame restores PC, PSTATE, NZCV and original SP", legal,
          z3.And(elr == pc, saved & 0x3CF == ps, saved & 0xF0000000 == flags, eret_sp == sp))
    check("control: ERET always using SP_EL1", legal, sp1_after_entry == sp, z3.sat)

    vector = z3.If((ps & 12) == 0, 0x400, z3.If((ps & 1) != 0, 0x200, z3.BitVecVal(0, 64)))
    handler = (vbar & ~0x7FF) | vector | z3.If(irq, z3.BitVecVal(0x80, 64), 0)
    expected_group = z3.If(mode == 4, 0, z3.If(mode == 5, 1, z3.BitVecVal(2, 64)))
    expected = (z3.LShR(vbar, 11) << 11) + expected_group * 512
    expected += z3.If(irq, z3.BitVecVal(128, 64), 0)
    check("EL0, EL1t and EL1h select their sync/IRQ vector within the aligned VBAR", legal,
          handler == expected)

    w = z3.BitVec("word", 32)
    def field(shift, mask):
        return z3.LShR(w, shift) & mask

    iss = ((field(19, 3) << 20) | (field(5, 7) << 17) | (field(16, 7) << 14)
           | (field(12, 15) << 10) | ((w & 31) << 5) | (field(8, 15) << 1) | field(21, 1))
    encoded = z3.Extract(21, 0, iss)
    decoded = z3.Concat(
        z3.Extract(0, 0, encoded), z3.Extract(21, 20, encoded),
        z3.Extract(16, 10, encoded), z3.Extract(4, 1, encoded), z3.Extract(19, 17, encoded),
        z3.Extract(9, 5, encoded),
    )
    check("EC 0x18 ISS preserves all system operand bits and clears reserved bits", [],
          z3.And(decoded == z3.Extract(21, 0, w), z3.LShR(iss, 22) == 0))


if __name__ == "__main__":
    check_source_contracts()
    print(f"Source contracts matched. Z3 {z3.get_version_string()}", flush=True)
    prove_walk()
    prove_exceptions()

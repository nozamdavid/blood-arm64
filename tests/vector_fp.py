"""Cross-check AdvSIMD floating instructions with Unicorn and full Blood state."""
import ctypes as c
from itertools import product
from pathlib import Path
from random import Random
import argparse

from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM, arm64_const as arm

BASE = 0x10000
MASK = (1 << 64) - 1
Frame = c.c_uint64 * 110
REGS = [getattr(arm, f"UC_ARM64_REG_X{i}") for i in range(31)]
REGS += [arm.UC_ARM64_REG_SP, arm.UC_ARM64_REG_PC, arm.UC_ARM64_REG_NZCV]
QREGS = [getattr(arm, f"UC_ARM64_REG_Q{i}") for i in range(32)]
SYS = [arm.UC_ARM64_REG_FPCR, arm.UC_ARM64_REG_FPSR, arm.UC_ARM64_REG_TPIDR_EL0]


def words():
    # Keep Rn=1, Rm=2 and Rd=0 unless the alias test changes Rd.
    for prefix in (0x0E000000, 0x4E000000, 0x5E000000):
        scalar = prefix == 0x5E000000
        q = prefix >> 30
        for wide in range(2):
            form = prefix | wide << 22 | 1 << 5
            if not scalar:
                for opc in (22, 23):  # FCVTN and FCVTL, including high halves.
                    yield form | 0x200800 | opc << 12
            if wide:
                yield form | 0x20216800  # FCVTXN
            if wide and not q:
                continue
            for u, high in product(range(2), repeat=2):
                ins = form | u << 29 | high << 23
                key = 2 * u + high
                # Three operands. Pairwise variants exist only in vector forms.
                ops = [(27, 28, 31), (31,), (28, 29), (26, 28, 29)][key]
                if not scalar:
                    ops += [(24, 25, 26, 30), (24, 25, 26, 30),
                            (24, 26, 27, 30, 31), (24, 30)][key]
                for op in ops:
                    yield ins | 0x220400 | op << 11
                # Two-register misc, including integer and estimate conversions.
                unary = [(26, 27, 28, 29), (12, 13, 14, 26, 27, 29),
                         (26, 27, 28, 29), (12, 13, 26, 27, 29)][key]
                if not scalar:
                    unary += [(24, 25), (15, 24, 25), (24, 25), (15, 25, 31)][key]
                elif key == 1:
                    unary += (31,)
                for op in unary:
                    yield ins | 0x200800 | op << 12
                if u and q and (scalar or not wide):
                    for op in (12, 15):
                        yield ins | 0x300800 | op << 12
                    if scalar and not high:
                        yield ins | 0x30D800
            for u in range(2):
                stem = (prefix | 0x01000020) | u << 29
                # Fixed point with a fractional scale ranging through both ends.
                width = 32 << wide
                for frac in (1, width // 2, width):
                    for op in (28, 31):
                        yield stem | (2 * width - frac) << 16 | op << 11 | 0x400
                # By-element operands, including H=1 from the high half.
                for op in ((9,) if u else (1, 5, 9)):
                    for index in range(4 >> wide):
                        h, low = divmod(index, 2 >> wide)
                        yield (stem | 0x820000 | wide << 22 | low << 21 | op << 12 | h << 11)


def inputs(rng, mode, wide):
    if mode == 0:
        # Exact 1, -2, 0.5 and zero.
        pool = (0x3FF0000000000000, 0xC000000000000000, 0x3FE0000000000000, 0)
    elif mode == 1:
        pool = (0x8000000000000000, 0x7FF0000000000000, 0xFFF0000000000000, 0)
    elif mode == 2:
        pool = (0x7FF0000000001234, 0xFFF8123400005678, 1, 0x7FEFFFFFFFFFFFFF)
    else:
        return [rng.getrandbits(128) for _ in range(3)]
    if not wide:
        pool = [(0x3F800000, 0xC0000000, 0x3F000000, 0),
                (0x80000000, 0x7F800000, 0xFF800000, 0),
                (0x7F801234, 0xFFC05678, 1, 0x7F7FFFFF)][mode]
    bits = 64 if wide else 32
    return [sum(rng.choice(pool) << j for j in range(0, 128, bits)) for _ in range(3)]


def halves(vectors):
    return [v for q in vectors for v in (q & MASK, q >> 64)]


def compare(lib, sweep):
    rng = Random(0xADD5EED)
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    if sweep:
        # Four data pools crossed with all modes of AHP, DN, FZ and RMode.
        cases = [(i % 3, i // 32, (i % 32) << 22) for i in range(128)]
    else:
        cases = [(0, 0, 0), (1, 1, 0), (2, 2, 0), (0, 3, 0x400000),
                 (1, 3, 0x800000), (2, 3, 0xC00000), (0, 3, 0x3000000), (0, 3, 0x4000000)]
    tests = [(word | alias, mode, fpcr) for word in words() for alias, mode, fpcr in cases]
    code = b"".join(w.to_bytes(4, 'little') for w, _, _ in tests)
    uc.mem_map(BASE, (len(code) + 4095) & -4096)
    uc.mem_write(BASE, code)
    gprs = [rng.getrandbits(64) for _ in range(32)] + [BASE, 0xB0000000]
    vectors = [rng.getrandbits(128) for _ in range(32)]
    for reg, value in zip(REGS + QREGS, gprs + vectors):
        uc.reg_write(reg, value)
    for i, (word, mode, fpcr) in enumerate(tests):
        pc = BASE + 4 * i
        gprs[32] = pc
        vectors[:3] = inputs(rng, mode, bool(word & 0x400000))
        system = [fpcr, 0x8000000, 0x12345678]
        for reg, value in zip(QREGS[:3] + SYS, vectors[:3] + system):
            uc.reg_write(reg, value)
        uc.emu_start(pc, pc + 4, count=1)
        frame = Frame(*gprs, *halves(vectors), *system, 255)
        status = lib.arm64_step_full(frame, 110, word)
        if status or lib.blood_last_trap_code():
            raise AssertionError(f'word={word:#010x} status={status} case={i}')
        expected = [uc.reg_read(r) for r in REGS]
        expected += halves(uc.reg_read(r) for r in QREGS)
        expected += [uc.reg_read(r) for r in SYS] + [255, 0, 0, 0, 0, 1, 0, 0, 0]
        if list(frame) != expected:
            diff = [(j,hex(got),hex(want)) for j,(got,want) in enumerate(zip(frame,expected)) if got != want]
            raise AssertionError(f'word={word:#010x} case={i} vectors={list(map(hex, vectors[:3]))} '
                                 f'fpcr={system[0]:#x} differences (slot, Blood, Unicorn)={diff}')
    print(f'{len(tests)} AdvSIMD FP steps matched Unicorn across 110 slots')


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lib", nargs="?", type=Path, default=Path(__file__).resolve().parents[1] / "build/arm64.so")
    parser.add_argument("--sweep", action="store_true", help="exercise every combination of FPCR bits 22–26")
    args = parser.parse_args()
    lib = c.CDLL(str(args.lib.resolve()))
    lib.arm64_step_full.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
    lib.arm64_step_full.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        compare(lib, args.sweep)
    finally:
        lib.blood_thread_leave()

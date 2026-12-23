"""Compare AdvSIMD integer decoding and state changes against Unicorn AArch64."""

import ctypes as c
from itertools import product
from pathlib import Path
from random import Random
import sys

from unicorn import Uc, UcError, UC_ARCH_ARM64, UC_MODE_ARM, UC_ERR_EXCEPTION, arm64_const as arm

BASE = 0x10000
MASK = (1 << 64) - 1
FRAME = c.c_uint64 * 110
GPR = [getattr(arm, f"UC_ARM64_REG_X{i}") for i in range(31)]
GPR += [arm.UC_ARM64_REG_SP, arm.UC_ARM64_REG_PC, arm.UC_ARM64_REG_NZCV]
VREG = [getattr(arm, f"UC_ARM64_REG_Q{i}") for i in range(32)]
SYS = [arm.UC_ARM64_REG_FPCR, arm.UC_ARM64_REG_FPSR, arm.UC_ARM64_REG_TPIDR_EL0]


def encodings():
    # Cover legal and reserved combinations. The oracle decides which execute.
    # Exclude the logical move and floating-point opcode spaces.
    for top, u, size in product([0, 0x40000000, 0x50000000], range(2), range(4)):
        common = top | (u << 29) | (size << 22) | (31 << 5)
        for op in range(24):
            if op != 3:
                yield common | 0x0E220400 | (op << 11)
        for op in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 18, 19, 20, 28]:
            if op != 28 or size >= 2:
                yield common | 0x0E200800 | (op << 12)
        for op in [3, 10, 26, 27]:
            yield common | 0x0E300800 | (op << 12)


def run(lib, dot=False, cases=None):
    """Run four input fixtures per word, including one with Rd set to V31."""
    rng = Random(0x5E200400)
    if cases is None:
        cases = [0x0E8297E0 | (mode << 29) for mode in range(4)] if dot else encodings()
    words = list(cases)
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    if dot:
        uc.ctl_set_cpu_model(arm.UC_CPU_ARM64_MAX)
    uc.mem_map(BASE, (4 * len(words) + 4095) & ~4095)
    uc.mem_write(BASE, b"".join(w.to_bytes(4, "little") for w in words))
    succeeded = refused = 0
    for i, word in enumerate(words):
        pc = BASE + 4 * i
        for mode in range(4):
            # Edge patterns and unconstrained operands. Exercise Rd=Rn aliases.
            gprs = [rng.getrandbits(64) for _ in range(32)] + [pc, 0xA0000000]
            vectors = [rng.getrandbits(128) for _ in range(32)]
            if mode == 0:
                width = 8 << ((word >> 22) & 3)
                pattern = sum(1 << (pos + width - 1) for pos in range(0, 128, width))
                vectors[31] = vectors[2] = pattern
            elif mode == 1:
                vectors[31] = vectors[0] = (1 << 128) - 1
                vectors[2] = int.from_bytes(bytes([1, 0, 8, 16, 32, 63, 64, 127,
                                                   128, 192, 224, 240, 248, 255, 0, 1]), "little")
            elif mode == 3:
                word |= 31
                uc.mem_write(pc, word.to_bytes(4, "little"))
                uc.ctl_remove_cache(pc, pc + 4)
            system = [0x400000, 0x08000001 if mode == 1 else 1, 0x1234]
            for reg, value in zip(GPR + VREG + SYS, gprs + vectors + system):
                uc.reg_write(reg, value)
            halves = [x for v in vectors for x in (v & MASK, v >> 64)]
            private = [1023 if dot else 255, 8, 0x8000, 21, 0, 77, 0, 0, 0]
            state = FRAME(*gprs, *halves, *system, *private)
            before = list(state)
            if dot:
                disabled = FRAME(*before)
                disabled[101] &= ~512
                unchanged = list(disabled)
                status = lib.arm64_step_full(disabled, len(disabled), word)
                if status != 1 or list(disabled) != unchanged:
                    raise AssertionError(f"{word:08x} executed with DotProd disabled")
            status = lib.arm64_step_full(state, len(state), word)
            label = f"{word:08x}, mode {mode}"
            if lib.blood_last_trap_code():
                raise AssertionError(f"{label} trapped")
            try:
                uc.emu_start(pc, pc + 4, count=1)
            except UcError as error:
                if error.errno != UC_ERR_EXCEPTION:
                    raise
                if status != 1 or list(state) != before:
                    raise AssertionError(f"{label} must reject without changes, status={status}")
                refused += 1
                continue
            if status:
                raise AssertionError(f"{label} unexpectedly rejected, status={status}")
            expected = [uc.reg_read(reg) for reg in GPR]
            for reg in VREG:
                value = uc.reg_read(reg)
                expected.extend([value & MASK, value >> 64])
            expected.extend(uc.reg_read(reg) for reg in SYS)
            private[5] += 1
            expected.extend(private)
            for slot, (got, want) in enumerate(zip(state, expected)):
                if got != want:
                    raise AssertionError(f"{label} slot {slot} Blood={got:#x} Unicorn={want:#x}")
            succeeded += 1
    return succeeded, refused


if __name__ == "__main__":
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "build/arm64.so"
    lib = c.CDLL(str(path.resolve()))
    lib.arm64_step_full.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
    lib.arm64_step_full.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        passed, rejected = run(lib)
        dot, invalid = run(lib, dot=True)
        if (passed, rejected, dot, invalid) != (2256, 1824, 16, 0):
            raise AssertionError("unexpected integer SIMD case counts")
        print(f"AdvSIMD integer, {passed + dot} steps and {rejected} rejections matched Unicorn")
    finally:
        lib.blood_thread_leave()

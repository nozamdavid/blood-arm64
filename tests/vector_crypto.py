"""AArch64 extension instructions checked against Unicorn's ARM64_MAX CPU."""

import ctypes as c
from pathlib import Path
from random import Random
import sys

from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM, arm64_const as arm

BASE = 0x10000
MASK = (1 << 64) - 1
Frame = c.c_uint64 * 110
REGS = [getattr(arm, "UC_ARM64_REG_X%d" % i) for i in range(31)] + [
    arm.UC_ARM64_REG_SP, arm.UC_ARM64_REG_PC, arm.UC_ARM64_REG_NZCV,
]
EXTRA = [arm.UC_ARM64_REG_FPCR, arm.UC_ARM64_REG_FPSR, arm.UC_ARM64_REG_TPIDR_EL0]


def encodings():
    # Cover all operand fields, including complete overlap and V31 destinations.
    for d, n, m, a in [(0, 1, 2, 3), (0, 0, 2, 3), (0, 1, 0, 3),
                        (0, 1, 2, 0), (31, 31, 31, 31), (31, 0, 1, 2)]:
        two = (n << 5) | d
        three = (m << 16) | two
        for op in range(4):
            yield "AES", 1, 0x4E284800 | (op << 12) | two
        for op in range(2):
            yield "PMULL", 2, 0x0EE0E000 | (op << 30) | three
        for op in range(7):
            yield "SHA32", 4 if op < 4 else 8, 0x5E000000 | (op << 12) | three
        for op in range(3):
            yield "SHA32", 4 if op < 2 else 8, 0x5E280800 | (op << 12) | two
        for op in range(3):
            yield "SHA512", 72, 0xCE608000 | (op << 10) | three
        yield "SHA512", 72, 0xCEC08000 | two
        yield "SHA3", 128, 0xCE608C00 | three
        for op in range(2):
            yield "SHA3", 128, 0xCE000000 | (op << 21) | (a << 10) | three
        for rotation in range(64):
            yield "SHA3", 128, 0xCE800000 | (rotation << 10) | three


def oracle(cpu, initial):
    for reg, value in zip(REGS, initial):
        cpu.reg_write(reg, value)
    for i in range(32):
        low, high = initial[34 + i * 2:36 + i * 2]
        cpu.reg_write(arm.UC_ARM64_REG_Q0 + i, low | (high << 64))
    for reg, value in zip(EXTRA, initial[98:101]):
        cpu.reg_write(reg, value)
    pc = initial[32]
    cpu.emu_start(pc, pc + 4, count=1)
    expected = [cpu.reg_read(reg) for reg in REGS]
    for i in range(32):
        q = cpu.reg_read(arm.UC_ARM64_REG_Q0 + i)
        expected.extend([q & MASK, q >> 64])
    expected.extend(cpu.reg_read(reg) for reg in EXTRA)
    expected.extend(initial[101:])
    expected[106] = (initial[106] + 1) & MASK
    return expected


def compare(lib):
    rng = Random(0xA64CE)
    cpu = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    cpu.ctl_set_cpu_model(arm.UC_CPU_ARM64_MAX)
    vectors = list(encodings())
    cpu.mem_map(BASE, 4096)
    cpu.mem_write(BASE, b"".join(word.to_bytes(4, "little") for _, _, word in vectors))
    checks = denied = 0
    for i, (name, required, word) in enumerate(vectors):
        for fill in (0, MASK, None, None, None, None):
            initial = [rng.getrandbits(64) for _ in range(110)]
            initial[32] = BASE + 4 * i
            initial[33] &= 0xF0000000
            if fill is not None:
                initial[34:98] = [fill] * 64
            initial[98] = 0x400000
            initial[99] = 0x8000001
            initial[101] = required
            initial[102] = 8
            initial[107:] = [0] * 3
            expected = oracle(cpu, initial)
            actual = Frame(*initial)
            status = lib.arm64_step_full(actual, len(actual), word)
            if lib.blood_last_trap_code() or status:
                raise RuntimeError(f"{name} word={word:#010x}, status={status}")
            if list(actual) != expected:
                j = next(j for j, v in enumerate(actual) if expected[j] != v)
                raise AssertionError(f"{name} word={word:#010x} slot {j}: "
                                     f"Blood={actual[j]:#x} Unicorn={expected[j]:#x}")
            checks += 1
        for bit in (1, 2, 4, 8, 64, 128):
            if bit & required:
                initial[101] = 255 ^ bit
                actual = Frame(*initial)
                status = lib.arm64_step_full(actual, len(actual), word)
                if lib.blood_last_trap_code() or status != 1 or list(actual) != initial:
                    raise AssertionError(f"{word:#010x} changed state without feature {bit}")
                denied += 1
        status = lib.arm64_step(actual, 34, word)
        if lib.blood_last_trap_code() or status != 1 or list(actual) != initial:
            raise AssertionError(f"{word:#010x} accepted by legacy bridge")
        denied += 1
    print(f"Vector crypto, {checks} full frames matched Unicorn, {denied} atomic rejections")


if __name__ == "__main__":
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "build/arm64.so"
    lib = c.CDLL(str(path.resolve()))
    for fn in (lib.arm64_step_full, lib.arm64_step):
        fn.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
        fn.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        compare(lib)
    finally:
        lib.blood_thread_leave()

"""One-word AdvSIMD differential tests for the full native Blood bridge."""

import ctypes as c
from itertools import product
from pathlib import Path
from random import Random
import sys

from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM, arm64_const as arm

BASE = 0x10000
MASK = (1 << 64) - 1
PAGE = 4096
Legacy = c.c_uint64 * 34
Frame = c.c_uint64 * 110
Buffer = c.c_uint8 * PAGE
GPRS = [getattr(arm, f"UC_ARM64_REG_X{i}") for i in range(31)]
GPRS += [arm.UC_ARM64_REG_SP, arm.UC_ARM64_REG_PC, arm.UC_ARM64_REG_NZCV]
VECTORS = [getattr(arm, f"UC_ARM64_REG_Q{i}") for i in range(32)]
SYS = [arm.UC_ARM64_REG_FPCR, arm.UC_ARM64_REG_FPSR, arm.UC_ARM64_REG_TPIDR_EL0]


def moves():
    # N=31, M=2, D=0 makes the tables wrap through both D and M.
    regs = (2 << 16) | (31 << 5)
    for q in (0, 1 << 30):
        for op, mode, imm in product(range(2), range(16), [0, 0x4A, 0x93, 0xFF]):
            if mode == 15 and op and not q:
                continue
            yield 0x0F000400 | q | op << 29 | mode << 12 | (imm >> 5) << 16 | (imm & 31) << 5
        for op in range(8):
            yield 0x0E201C00 | regs | q | (op >> 2) << 29 | (op & 3) << 22
            yield 0x0E000000 | regs | q | op << 12
        for off in range(16 if q else 8):
            yield 0x2E000000 | regs | q | off << 11
        for size in range(4 if q else 3):
            for op in (1, 2, 3, 5, 6, 7):
                yield 0x0E000800 | regs | q | size << 22 | op << 12
        for size in range(4):
            for index in range(16 >> size):
                lane = ((2 * index + 1) << size) << 16
                word = 0x0E000400 | q | lane | 1 << 5
                if size < 3 or q:
                    yield word  # DUP element
                if index == 0 and (size < 3 or q):
                    yield word | 1 << 11  # DUP general
                if q:
                    yield word | 3 << 11  # INS general
                    yield word | 1 << 28  # DUP scalar
                    for src in range(16 >> size):
                        yield word | 1 << 29 | (src << size) << 11
                if size < (3 if q else 2):
                    yield word | 5 << 11  # SMOV
                if bool(q) == (size == 3):
                    yield word | 7 << 11  # UMOV


def structures():
    # Unaligned base, wrap at V31. Post-index updates SP or X0.
    for load, post in product(range(2), [None, 31, 1]):
        word = 0x0C00001F | load << 22
        if post is not None:
            word |= 1 << 23 | post << 16
        if post == 31:
            word |= 31 << 5
        for q, op, size in product(range(2), [0, 2, 4, 6, 7, 8, 10], range(4)):
            if not q and size == 3 and op in (0, 4, 8):
                continue
            yield word | q << 30 | op << 12 | size << 10
        for count, size in product(range(4), range(4)):
            single = word | 1 << 24 | (count & 1) << 21 | (count >> 1) << 13
            if load:
                for q in (0, 1):
                    yield single | q << 30 | 3 << 14 | size << 10
            for lane in range(16 >> size):
                pos = lane << size
                typ = [0, 0x4000, 0x8000, 0x8400][size]
                yield single | typ | (pos >> 3) << 30 | (pos & 7) << 10


def run(lib, words, memory):
    rng = Random(0x561D)
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    uc.mem_map(BASE, PAGE)
    perms = Buffer(*([4] * 4 + [3] * (PAGE - 4)))
    count = 0
    for word in words:
        image = word.to_bytes(4, "little") + rng.randbytes(PAGE - 4)
        uc.mem_write(BASE, image)
        uc.ctl_remove_cache(BASE, BASE + 4)
        gprs = [rng.getrandbits(64) for _ in range(31)] + [BASE + 75, BASE, 0xA0000000]
        if memory:
            gprs[:2] = [BASE + 77, MASK - 2]
        vectors = [rng.getrandbits(128) for _ in range(32)]
        vectors[2] = int.from_bytes(bytes([0, 15, 16, 31, 32, 47, 48, 63, 64, 255, 7, 1, 2, 3, 4, 5]), 'little')
        system = [0x400000, 0x8000000, 0x12345678]
        for reg, value in zip(GPRS + VECTORS + SYS, gprs + vectors + system):
            uc.reg_write(reg, value)
        uc.emu_start(BASE, BASE + 4, count=1)
        halves = [x for v in vectors for x in (v & MASK, v >> 64)]
        frame = Frame(*gprs, *halves, *system, 255)
        data = Buffer.from_buffer_copy(image)
        legacy = Legacy(*gprs)
        if memory:
            rejected = lib.arm64_tick(legacy, 34, data, PAGE, perms, PAGE, BASE)
        else:
            rejected = lib.arm64_step(legacy, 34, word)
        if rejected != 1 or list(legacy) != gprs or bytes(data) != image or lib.blood_last_trap_code():
            raise AssertionError(f"{word:08x} legacy rejection failed")
        if memory:
            status = lib.arm64_tick_full(frame, 110, data, PAGE, perms, PAGE, BASE)
        else:
            status = lib.arm64_step_full(frame, 110, word)
        if status or lib.blood_last_trap_code():
            raise AssertionError(f"{word:08x} status={status} trap={lib.blood_last_trap_code()}")
        expected = [uc.reg_read(r) for r in GPRS]
        for r in VECTORS:
            v = uc.reg_read(r)
            expected.extend([v & MASK, v >> 64])
        expected.extend(uc.reg_read(r) for r in SYS)
        expected += [255] + [0] * 8
        expected[106] = 1  # Full API counts retirements.
        for i, (actual, value) in enumerate(zip(frame, expected)):
            if actual != value:
                raise AssertionError(f"{word:08x} slot {i}: Blood={actual:#x} Unicorn={value:#x}")
        if memory and bytes(data) != uc.mem_read(BASE, PAGE):
            raise AssertionError(f"{word:08x} memory differs")
        count += 1
    return count


if __name__ == "__main__":
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "build/arm64.so"
    lib = c.CDLL(str(path.resolve()))
    lib.arm64_step.argtypes = [Legacy, c.c_size_t, c.c_uint32]
    lib.arm64_tick.argtypes = [Legacy, c.c_size_t, Buffer, c.c_size_t, Buffer, c.c_size_t, c.c_uint64]
    lib.arm64_step_full.argtypes = [Frame, c.c_size_t, c.c_uint32]
    lib.arm64_tick_full.argtypes = [Frame, c.c_size_t, Buffer, c.c_size_t, Buffer, c.c_size_t, c.c_uint64]
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        moves_checked = run(lib, moves(), False)
        transfers_checked = run(lib, structures(), True)
        print(f"AdvSIMD matched Unicorn on {moves_checked} moves and {transfers_checked} structure transfers")
    finally:
        lib.blood_thread_leave()

"""One real instruction per case. Compare all extended slots and guest bytes."""

import argparse
import ctypes as c
from itertools import product
from pathlib import Path
from random import Random

from unicorn import UC_ARCH_ARM64, UC_MODE_ARM, Uc, arm64_const as arm

BASE = 0x10000
SIZE = 0x6000
DATA = BASE + 0x4000
MASK = (1 << 64) - 1
X = [getattr(arm, f"UC_ARM64_REG_X{i}") for i in range(31)]
Q = [getattr(arm, f"UC_ARM64_REG_Q{i}") for i in range(32)]
INTEGER = X + [arm.UC_ARM64_REG_SP, arm.UC_ARM64_REG_PC, arm.UC_ARM64_REG_NZCV]
SYS = [arm.UC_ARM64_REG_FPCR, arm.UC_ARM64_REG_FPSR, arm.UC_ARM64_REG_TPIDR_EL0]
Frame = c.c_uint64 * 110
Image = c.c_uint8 * SIZE


def transfers():
    # Keep code away from data, and give every word a unique PC so Unicorn
    # never reuses a translation after host-side code changes.
    for vector, op, offset in product(range(2), range(4), (-1024, 2048)):
        if vector and op == 3:
            continue
        yield "literal", 0x18000001 | vector << 26 | op << 30 | (offset & 0x7FFFF) << 5, {}

    for vector, size, load, mode in product(range(2), range(3), range(2), range(4)):
        if not vector and size == 1 and (not load or mode == 0):
            continue
        for rn, rt, disp in [(0, 1, -64), (31, 31, 63)]:
            word = (0x28000000 | vector << 26 | size << 30 | load << 22 | mode << 23
                    | (disp & 127) << 15 | 2 << 10 | rn << 5 | rt)
            yield "pair", word, {rn: DATA if rn == 31 else DATA + 1}

    # Unsigned scaled, signed unscaled, pre/post, unprivileged, then each
    # legal extended register mode with shift disabled and enabled.
    for vector, size, op in product(range(2), range(4), range(4)):
        if vector and size and op >= 2 or not vector and op == 3 and size >= 2:
            continue
        prefetch = not vector and size == 3 and op == 2
        for rn, rt in [(0, 1), (31, 31)]:
            raw = 0x38000000 | vector << 26 | size << 30 | op << 22 | rn << 5 | rt
            base = DATA if rn == 31 else DATA + 1
            yield "scaled", raw | 1 << 24 | 17 << 10, {rn: base}
            for mode in range(4):
                if (prefetch and mode != 0) or (vector and mode == 2):
                    continue
                for imm in (-256, 255):
                    yield "imm9", raw | (imm & 511) << 12 | mode << 10, {rn: base}
            for option, scale in product([2, 3, 6, 7], range(2)):
                # Nontrivial upper bits exercise word truncation before extension.
                rm = {2: 0xFFFF000000000003, 3: 3, 6: 0x1234FFFFFFFD, 7: MASK - 2}[option]
                word = raw | 1 << 21 | 3 << 16 | option << 13 | scale << 12 | 2 << 10
                yield "register", word, {rn: base, 3: rm}
            yield "register", raw | 0x003F6800, {rn: base}  # LSL with XZR


def compare(lib):
    rng = Random(0x1D57)
    oracle = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    oracle.mem_map(BASE, SIZE)
    permissions = bytes([7]) * SIZE
    initial = rng.randbytes(SIZE)
    counts = {}
    for i, (kind, word, overrides) in enumerate(transfers()):
        pc = BASE + 0x1000 + i * 4
        assert pc < DATA - 2048
        data = bytearray(initial)
        data[pc - BASE:pc - BASE + 4] = word.to_bytes(4, "little")
        slots = [rng.getrandbits(64) for _ in range(98)]
        slots[32:34] = [pc, rng.randrange(16) << 28]
        slots += [0x400000, 0x8000000, 0x12345678, 255] + [0] * 8
        for index, value in overrides.items():
            slots[index] = value
        oracle.mem_write(BASE, bytes(data))
        for reg, value in zip(INTEGER, slots):
            oracle.reg_write(reg, value)
        for j, reg in enumerate(Q):
            oracle.reg_write(reg, slots[34 + 2*j] | slots[35 + 2*j] << 64)
        for reg, value in zip(SYS, slots[98:]):
            oracle.reg_write(reg, value)
        oracle.emu_start(pc, pc + 4, count=1)
        expected = [oracle.reg_read(reg) for reg in INTEGER]
        for reg in Q:
            value = oracle.reg_read(reg)
            expected.extend([value & MASK, value >> 64])
        expected.extend(oracle.reg_read(reg) for reg in SYS)
        expected.extend(slots[101:])
        expected[106] += 1  # host counter, outside Unicorn architectural state
        actual = Frame(*slots)
        memory = Image.from_buffer_copy(data)
        perms = Image.from_buffer_copy(permissions)
        status = lib.arm64_tick_full(actual, len(actual), memory, SIZE, perms, SIZE, BASE)
        case = f"{kind} {i} word={word:#010x}"
        if status or lib.blood_last_trap_code():
            raise AssertionError(f"{case} status={status} trap={lib.blood_last_trap_code()}")
        for index, (got, want) in enumerate(zip(actual, expected)):
            if got != want:
                raise AssertionError(f"{case} slot {index}: {got:#x} != {want:#x}")
        if bytes(memory) != oracle.mem_read(BASE, SIZE) or bytes(perms) != permissions:
            raise AssertionError(f"{case} memory mismatch")
        counts[kind] = counts.get(kind, 0) + 1
    print(f"{sum(counts.values())} ordinary transfers matched Unicorn, {counts}")


def selectors():
    # Keep operand fields fixed, including for reserved encodings which a
    # disassembler would filter out. Offset and register tests above vary them.
    for size, vector in product(range(4), range(2)):
        prefix = size << 30 | vector << 26
        yield prefix | 0x18000000 | 8 << 5  # literal [PC + 32]
        for load, mode in product(range(2), range(4)):
            yield prefix | 0x28000020 | load << 22 | mode << 23 | 1 << 15 | 3 << 10
        for op in range(4):
            single = prefix | 0x38000020 | op << 22
            for imm in (0, 4095):
                yield single | 1 << 24 | imm << 10
            for mode in range(4):
                yield single | 0x1FF << 12 | mode << 10
            # mode 0 is the separately tested atomic group.
            for mode, option, shift in product((1, 2, 3), range(8), range(2)):
                yield single | 1 << 21 | 2 << 16 | option << 13 | shift << 12 | mode << 10


def compare_kwemu(lib, path):
    oracle = c.CDLL(str(path))
    page = 4096
    Mapped = c.c_uint8 * (3 * page)
    oracle.oracle_init.restype = c.c_bool
    oracle.oracle_tick.argtypes = [c.POINTER(Frame), c.POINTER(Mapped)]
    oracle.oracle_close.restype = None
    if not oracle.oracle_init():
        raise RuntimeError("kwemu initialization failed")
    counts = [0, 0]
    rng = Random(23)
    initial = rng.randbytes(3 * page)
    permissions = bytes([5]) * page + bytes([3]) * (2 * page)
    try:
        for word in selectors():
            source = Frame(*(rng.getrandbits(64) for _ in range(98)))
            source[1] = BASE + page + 2049
            source[2] = 3
            source[32], source[33], source[101] = BASE, 0x90000000, 255
            if (word & 0x3B000000) == 0x39000000:
                shift = 4 if word & 0x04800000 == 0x04800000 else word >> 30
                source[1] -= ((word >> 10) & 4095) << shift
            expected = Frame.from_buffer_copy(source)
            memory = Mapped.from_buffer_copy(initial)
            c.c_uint32.from_buffer(memory).value = word
            reference = Mapped.from_buffer_copy(memory)
            perms = Mapped.from_buffer_copy(permissions)
            ref = oracle.oracle_tick(expected, reference)
            if ref not in (0, 1):
                raise AssertionError(f"unexpected kwemu fault for {word:#010x}: {ref}")
            expected[106] = int(ref == 0)
            status = lib.arm64_tick_full(source, len(source), memory, len(memory), perms, len(perms), BASE)
            if (lib.blood_last_trap_code() or status != ref or bytes(source) != bytes(expected)
                    or bytes(memory) != bytes(reference) or bytes(perms) != permissions):
                raise AssertionError(f"kwemu mismatch {word:#010x}: kwemu={ref} Blood={status}")
            counts[ref] += 1
    finally:
        oracle.oracle_close()
    print(f"{sum(counts)} load/store selectors matched kwemu, {counts[0]} retired and {counts[1]} rejected")


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--kwemu", action="store_true", help="also use the built coverage oracle")
    options = args.parse_args()
    build = Path(__file__).resolve().parents[1] / "build"
    path = build / "arm64.so"
    lib = c.CDLL(str(path))
    lib.arm64_tick_full.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.POINTER(c.c_uint8),
                                    c.c_size_t, c.POINTER(c.c_uint8), c.c_size_t, c.c_uint64]
    lib.arm64_tick_full.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        compare(lib)
        if options.kwemu:
            compare_kwemu(lib, build / "coverage/oracle.so")
    finally:
        lib.blood_thread_leave()


if __name__ == "__main__":
    main()

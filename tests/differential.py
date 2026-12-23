"""Compare the native Blood bridge with one AArch64 Unicorn step per case."""

import ctypes as c
from itertools import product
from pathlib import Path
from random import Random

from unicorn import (
    Uc, UC_ARCH_ARM64, UC_HOOK_MEM_FETCH_UNMAPPED, UC_MODE_ARM,
    UC_PROT_EXEC, UC_PROT_READ, UC_PROT_WRITE, arm64_const as arm,
)

BASE = 0x10000
PAGE_SIZE = 4096
MEMORY_SIZE = 10 * PAGE_SIZE
NAMES = [f"X{i}" for i in range(31)] + ["SP", "PC", "NZCV"]
REGS = [getattr(arm, "UC_ARM64_REG_" + name) for name in NAMES]
Frame = c.c_uint64 * len(REGS)
Memory = c.c_uint8 * MEMORY_SIZE
# Each route gives Rn, Rd and Rm.
SHIFTED_ROUTES = [
    (0, 30, 1), (5, 5, 8), (9, 12, 12), (31, 30, 1),
    (0, 31, 1), (0, 30, 31), (31, 31, 31), (5, 5, 5),
]


def cases():
    rng = Random(0xA64)
    routes = [(0, 30), (5, 5), (31, 1), (30, 31), (31, 31)]
    for mode, shift, (rn, rd) in product(range(8), range(2), routes):
        sign = 1 << (63 if mode & 4 else 31)
        for imm in (0, 1, 4095, rng.randrange(2, 4095)):
            word = (mode << 29) | 0x11000000 | (shift << 22) | (imm << 10) | (rn << 5) | rd
            delta = imm << (12 * shift)
            for value in (0, 1, delta, sign - 1, sign, 2 * sign - 1, rng.getrandbits(64)):
                state = [rng.getrandbits(64) for _ in range(32)]
                state[rn] = value
                yield word, state + [0, rng.randrange(16) << 28]


def random_state(rng):
    return [rng.getrandbits(64) for _ in range(32)] + [0, rng.randrange(16) << 28]


def shifted_cases(logical):
    rng = Random(0x10A1C if logical else 0xADD)
    shifts = range(4 if logical else 3)
    inversions = range(2 if logical else 1)
    opcode = 0x0A000000 if logical else 0x0B000000
    for mode, shift_type, invert, (rn, rd, rm) in product(
        range(8), shifts, inversions, SHIFTED_ROUTES,
    ):
        width = 64 if mode & 4 else 32
        sign = 1 << (width - 1)
        mask = 2 * sign - 1
        for amount in (0, 1, width - 1, rng.randrange(2, width - 1)):
            word = (mode << 29) | opcode | (shift_type << 22) | (invert << 21)
            word |= (rm << 16) | (amount << 10) | (rn << 5) | rd
            for left, right in (
                (0, 0), (sign - 1, 1), (sign, mask), (mask, 1), (0, 1), (1, 1),
                (rng.getrandbits(width), rng.getrandbits(width)),
            ):
                initial = random_state(rng)
                if rn != 31:
                    initial[rn] = (initial[rn] & ~mask) | left
                if rm != 31:
                    initial[rm] = (initial[rm] & ~mask) | right
                yield word, initial


def wide_move_cases():
    rng = Random(0xBEEF)
    for wide, op, rd in product(range(2), (0, 2, 3), (0, 18, 30, 31)):
        for half in range(4 if wide else 2):
            for immediate in (0, 1, 0x8000, 0xFFFF, rng.randrange(2, 0x8000)):
                word = (wide << 31) | (op << 29) | 0x12800000
                word |= (half << 21) | (immediate << 5) | rd
                yield word, random_state(rng)


def signed_offsets(bits, rng):
    limit = 1 << (bits - 1)
    return (-limit, -1, 0, 1, 2, limit - 1, rng.randrange(-limit + 1, -1))


def branch_cases():
    rng = Random(0xB12)
    for link, offset in product(range(2), signed_offsets(26, rng)):
        word = 0x14000000 | (link << 31) | (offset & 0x03FFFFFF)
        yield word, random_state(rng)

    for opcode, rn, target in product(
        (0xD61F0000, 0xD63F0000, 0xD65F0000),
        (0, 5, 30, 31),
        (0, BASE, BASE + 128 * PAGE_SIZE),
    ):
        initial = random_state(rng)
        if rn != 31:
            initial[rn] = target
        yield opcode | (rn << 5), initial

    for cond, flags, offset in product(range(16), range(16), signed_offsets(19, rng)):
        word = 0x54000000 | ((offset & 0x7FFFF) << 5) | cond
        initial = random_state(rng)
        initial[33] = flags << 28
        yield word, initial

    for wide, nonzero, rt, offset in product(
        range(2), range(2), (0, 30, 31), signed_offsets(19, rng),
    ):
        word = 0x34000000 | (wide << 31) | (nonzero << 24) | ((offset & 0x7FFFF) << 5) | rt
        for value in (0, 1, 1 << 31, 1 << 32, 1 << 63, rng.getrandbits(64)):
            initial = random_state(rng)
            if rt != 31:
                initial[rt] = value
            yield word, initial

    for nonzero, rt, offset, bit in product(
        range(2), (0, 30, 31), signed_offsets(14, rng), (0, 1, 31, 32, 63, rng.randrange(2, 31)),
    ):
        word = 0x36000000 | ((bit >> 5) << 31) | (nonzero << 24)
        word |= ((bit & 31) << 19) | ((offset & 0x3FFF) << 5) | rt
        for value in (0, 1 << bit, ~(1 << bit) & 0xFFFFFFFFFFFFFFFF, rng.getrandbits(64)):
            initial = random_state(rng)
            if rt != 31:
                initial[rt] = value
            yield word, initial


def memory_cases():
    rng = Random(0xDA7A)
    routes = [(0, 30), (5, 5), (31, 1), (30, 31), (31, 31)]
    for size, load, (rn, rt) in product(range(4), range(2), routes):
        width = 1 << size
        for imm in (0, 1, 4095, rng.randrange(2, 4095)):
            word = 0x39000000 | (size << 30) | (load << 22) | (imm << 10) | (rn << 5) | rt
            for position in (PAGE_SIZE, 5 * PAGE_SIZE, MEMORY_SIZE - width):
                initial = random_state(rng)
                initial[rn] = BASE + position - imm * width
                payload = rng.getrandbits(8 * width).to_bytes(width, "little")
                if position == PAGE_SIZE:
                    payload = bytes(width)
                elif position == MEMORY_SIZE - width:
                    payload = b"\xff" * width
                yield word, initial, position, payload


def oracle_step(cpu, initial):
    pc = initial[32]
    for reg, value in zip(REGS, initial):
        cpu.reg_write(reg, value)
    cpu.emu_start(pc, pc + 4, count=1)


def check_frame(lib, cpu, actual, status, case):
    trap = lib.blood_last_trap_code()
    if status or trap:
        raise RuntimeError(f"{case} status={status} trap={trap}")
    for name, reg, got in zip(NAMES, REGS, actual):
        expected = cpu.reg_read(reg)
        if got != expected:
            raise AssertionError(f"{case} {name}: Blood={got:#x} Unicorn={expected:#x}")


def map_branch_target(cpu, _access, address, _size, _value, _data):
    # Unicorn can fetch the target even when the instruction count stops there.
    cpu.mem_map(address & -PAGE_SIZE, PAGE_SIZE)
    return True


def compare_instructions(lib, name, cases, branches=False):
    cpu = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    vectors = list(cases)
    # Give every word a fresh address so a cached translation cannot be reused.
    code = b"".join(word.to_bytes(4, "little") for word, _ in vectors)
    # Keep the largest negative branch displacement within ordinary guest addresses.
    base = 0x10000000 if branches else BASE
    cpu.mem_map(base, (len(code) + PAGE_SIZE - 1) & -PAGE_SIZE)
    cpu.mem_write(base, code)
    if branches:
        cpu.hook_add(UC_HOOK_MEM_FETCH_UNMAPPED, map_branch_target)
    for i, (word, initial) in enumerate(vectors):
        initial[32] = base + 4 * i
        oracle_step(cpu, initial)
        actual = Frame(*initial)
        status = lib.arm64_step(actual, len(actual), word)
        rn = (word >> 5) & 31
        case = f"{name} case {i} word={word:#010x} src={initial[rn]:#x}"
        check_frame(lib, cpu, actual, status, case)
    print(f"{name}, {len(vectors)} steps matched Unicorn across all {len(REGS)} slots")
    return len(vectors)


def compare_memory(lib):
    cpu = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    cpu.mem_map(BASE, PAGE_SIZE, UC_PROT_READ | UC_PROT_EXEC)
    cpu.mem_map(BASE + PAGE_SIZE, MEMORY_SIZE - PAGE_SIZE, UC_PROT_READ | UC_PROT_WRITE)
    image = Random(0x1A6E).randbytes(MEMORY_SIZE)
    permissions = bytes([UC_PROT_READ | UC_PROT_EXEC]) * PAGE_SIZE
    permissions += bytes([UC_PROT_READ | UC_PROT_WRITE]) * (MEMORY_SIZE - PAGE_SIZE)
    vectors = list(memory_cases())
    # Each word has its own PC in the executable page.
    assert 4 * len(vectors) <= PAGE_SIZE
    for i, (word, initial, position, payload) in enumerate(vectors):
        code_offset = 4 * i
        initial[32] = BASE + code_offset
        initial_memory = bytearray(image)
        initial_memory[code_offset:code_offset + 4] = word.to_bytes(4, "little")
        initial_memory[position:position + len(payload)] = payload
        cpu.mem_write(BASE, bytes(initial_memory))
        oracle_step(cpu, initial)
        actual = Frame(*initial)
        memory = Memory.from_buffer_copy(initial_memory)
        perms = Memory.from_buffer_copy(permissions)
        status = lib.arm64_tick(actual, len(actual), memory, len(memory), perms, len(perms), BASE)
        case = f"LDR/STR case {i} word={word:#010x} address={BASE + position:#x}"
        check_frame(lib, cpu, actual, status, case)
        expected = cpu.mem_read(BASE, len(memory))
        actual_memory = bytes(memory)
        if actual_memory != expected:
            offset = next(j for j, (got, want) in enumerate(zip(actual_memory, expected)) if got != want)
            raise AssertionError(
                f"{case} memory {BASE + offset:#x}: Blood={actual_memory[offset]:#x} "
                f"Unicorn={expected[offset]:#x}"
            )
        if bytes(perms) != permissions:
            raise AssertionError(f"{case} modified memory permissions")
    print(f"LDR/STR, {len(vectors)} ticks matched Unicorn across all {len(REGS)} slots and memory bytes")
    return len(vectors)


def main(path):
    lib = c.CDLL(str(path))
    lib.arm64_step.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
    lib.arm64_step.restype = c.c_uint32
    lib.arm64_tick.argtypes = [
        c.POINTER(c.c_uint64), c.c_size_t,
        c.POINTER(c.c_uint8), c.c_size_t,
        c.POINTER(c.c_uint8), c.c_size_t, c.c_uint64,
    ]
    lib.arm64_tick.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter() != 0:
        raise RuntimeError("Blood thread registration failed")
    try:
        total = compare_instructions(lib, "ADD/SUB immediate", cases())
        total += compare_instructions(lib, "ADD/SUB shifted", shifted_cases(logical=False))
        total += compare_instructions(lib, "Logical shifted", shifted_cases(logical=True))
        total += compare_instructions(lib, "MOVN/MOVZ/MOVK", wide_move_cases())
        total += compare_instructions(lib, "Branches", branch_cases(), branches=True)
        total += compare_memory(lib)
        print(f"{total} native steps matched Unicorn")
    finally:
        lib.blood_thread_leave()


if __name__ == "__main__":
    main(Path(__file__).resolve().parents[1] / "build/arm64.so")

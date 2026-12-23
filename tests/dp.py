"""A64 data-processing comparisons supplementing differential.py."""

import argparse
import ctypes as c
from itertools import product
from pathlib import Path
from random import Random

from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM

from differential import BASE, Frame, check_frame, compare_instructions, oracle_step, random_state


def immediate_cases():
    rng = Random(0x1AA)
    for page, offset, rd in product((0, 1), (-1048576, -4097, -1, 0, 1, 2, 3, 1048575), (0, 31)):
        word = 0x10000000 | page << 31 | (offset & 3) << 29 | ((offset >> 2) & 0x7FFFF) << 5 | rd
        yield word, random_state(rng)

    for sf in (0, 1):
        width = 32 << sf
        for size in (2, 4, 8, 16, 32, 64):
            if size > width:
                continue
            for ones, rotation, op, (rn, rd) in product(
                sorted({1, size // 2, size - 1}), (0, 1, size - 1, 63), range(4),
                ((0, 2), (31, 2), (0, 31), (0, 0)),
            ):
                imms = ((-2 * size) | (ones - 1)) & 63
                word = 0x12000000 | sf << 31 | op << 29 | (size == 64) << 22
                yield word | rotation << 16 | imms << 10 | rn << 5 | rd, random_state(rng)
        base = sf << 31 | sf << 22
        shifts = (0, 1, width // 2 - 1, width // 2, width - 2, width - 1)
        for r, s, op, (rn, rd) in product(shifts, shifts, range(3), ((0, 2), (0, 0), (31, 2), (0, 31))):
            word = 0x13000000 | base | op << 29 | r << 16 | s << 10 | rn << 5 | rd
            yield word, random_state(rng)
        for lsb, rm in product(range(width), (0, 1, 31)):
            yield 0x13800002 | base | rm << 16 | lsb << 10, random_state(rng)


def arithmetic_cases():
    rng = Random(0xADC)
    for sf, op in product(range(2), range(4)):
        base = sf << 31 | op << 29
        for option, shift, (rn, rd) in product(range(8), range(5), ((0, 2), (31, 31), (31, 1), (0, 31))):
            word = 0x0B210000 | base | option << 13 | shift << 10 | rn << 5 | rd
            yield word, random_state(rng)
        sign = 1 << ((32 << sf) - 1)
        edges = [0, 1, sign - 1, sign, 2 * sign - 1, rng.getrandbits(64)]
        for a, b, carry in product(edges, edges, (0, 1)):
            state = random_state(rng)
            state[0], state[1], state[33] = a, b, carry << 29
            yield 0x1A010002 | base, state
        for cond, flags in product(range(16), range(16)):
            state = random_state(rng)
            state[33] = flags << 28
            yield 0x1A810002 | sf << 31 | (op >> 1) << 30 | cond << 12 | (op & 1) << 10, state
            # CCMN/CCMP: op bit 0 chooses register or immediate.
            yield 0x3A41000B | sf << 31 | (op >> 1) << 30 | cond << 12 | (op & 1) << 11, state.copy()


def register_cases():
    rng = Random(0xB17)
    for sf in (0, 1):
        width = 32 << sf
        sign = 1 << (width - 1)
        edges = [0, 1, sign - 1, sign, 2 * sign - 1, width, width + 1, rng.getrandbits(64)]
        for op, value in product(range(6), edges):
            if op == 3 and not sf:
                continue
            state = random_state(rng)
            state[0] = value
            yield 0x5AC00002 | sf << 31 | op << 10, state
        for op, a, b in product((2, 3, 8, 9, 10, 11), edges, edges):
            state = random_state(rng)
            state[0], state[1] = a, b
            yield 0x1AC10002 | sf << 31 | op << 10, state
        for kind, sub, a, b in product((0, 1, 2, 5, 6), range(2), edges, edges):
            if (not sf and kind != 0) or (sub and kind in (2, 6)):
                continue
            state = random_state(rng)
            state[0], state[1] = a, b
            acc = 31 if kind in (2, 6) else 3
            yield 0x1B010002 | sf << 31 | kind << 21 | sub << 15 | acc << 10, state


def compare_crc(lib):
    rng = Random(0xC32)
    cpu = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    cpu.mem_map(BASE, 4096)
    count = 0
    for op, (rn, rm, rd), _ in product(range(16, 24), ((0, 1, 2), (31, 30, 30), (0, 31, 31)), range(4)):
        sf = (op & 3) == 3
        word = 0x1AC00000 | sf << 31 | rm << 16 | op << 10 | rn << 5 | rd
        initial = random_state(rng)
        initial[32] = BASE + 4 * count
        cpu.mem_write(initial[32], word.to_bytes(4, "little"))
        oracle_step(cpu, initial)
        case = f"CRC case {count} word={word:#010x}"
        disabled = Frame(*initial)
        if lib.arm64_step(disabled, 34, word) != 1 or list(disabled) != initial or lib.blood_last_trap_code():
            raise AssertionError(f"{case} failed to reject in legacy profile")
        full = initial + [rng.getrandbits(64) for _ in range(64)] + [0] * 12
        full[101] = 0xEF
        slots = (c.c_uint64 * len(full))(*full)
        if lib.arm64_step_full(slots, len(full), word) != 1 or list(slots) != full or lib.blood_last_trap_code():
            raise AssertionError(f"{case} failed to reject when CRC feature disabled")
        slots[101] = full[101] = 16
        status = lib.arm64_step_full(slots, len(full), word)
        check_frame(lib, cpu, slots[:34], status, case)
        full[106] += 1  # architectural instruction retirement
        if slots[34:] != full[34:]:
            raise AssertionError(f"{case} modified extended state")
        count += 1
    print(f"CRC32/CRC32C, {count} steps matched Unicorn and checked extended state and retirement, {2 * count} gated rejections")
    return count


def compare_kwemu(lib, oracle_path):
    """Sweep control fields directly, including encodings an assembler would filter out."""
    oracle = c.CDLL(str(oracle_path))
    full_frame = c.c_uint64 * 110
    image = c.c_uint8 * (3 * 4096)
    oracle.oracle_init.restype = c.c_bool
    oracle.oracle_tick.argtypes = [c.POINTER(full_frame), c.POINTER(image)]
    oracle.oracle_tick.restype = c.c_uint32
    oracle.oracle_close.restype = None
    if not oracle.oracle_init():
        raise RuntimeError("kwemu initialization failed")
    counts = [0, 0]
    memory = image()
    instruction = c.c_uint32.from_buffer(memory)
    try:
        # Cover every value of bits 31..21 and 15..10 in the integer groups.
        # Alternate Rm / Rn / Rd fields include register 31 and CCMP bit 4.
        for isa, rm, rn, rd in ((255, 0, 1, 2), (255, 2, 31, 31), (0, 31, 0, 0)):
            rng = Random(0xD000 + rm)
            initial = full_frame(*random_state(rng), *(rng.getrandbits(64) for _ in range(64)))
            initial[32], initial[101] = BASE, isa
            for top, op in product(range(2048), range(64)):
                if (top >> 4) & 15 not in (5, 8, 9, 13):
                    continue
                word = top << 21 | rm << 16 | op << 10 | rn << 5 | rd
                instruction.value = word
                expected = full_frame.from_buffer_copy(initial)
                actual = full_frame.from_buffer_copy(initial)
                ref = oracle.oracle_tick(expected, memory)
                got = lib.arm64_step_full(actual, len(actual), word)
                if ref == 0:
                    expected[106] = 1  # oracle resets its private retirement count
                trap = lib.blood_last_trap_code()
                if ref not in (0, 1) or ref != got or trap or bytes(actual) != bytes(expected):
                    changed = [i for i in range(len(actual)) if actual[i] != expected[i]]
                    raise AssertionError(
                        f"{word:#010x} isa={isa:#x} kwemu={ref} Blood={got} trap={trap} slots={changed}"
                    )
                counts[ref] += 1
    finally:
        oracle.oracle_close()
    print(f"kwemu control-field sweep matched {counts[0]} retired and {counts[1]} rejected words")


def main(path, kwemu=False):
    lib = c.CDLL(str(path))
    for fn in (lib.arm64_step, lib.arm64_step_full):
        fn.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
        fn.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter() != 0:
        raise RuntimeError("Blood thread registration failed")
    try:
        count = compare_instructions(lib, "ADR, logical immediate, bitfield and extract", immediate_cases())
        count += compare_instructions(lib, "Extended arithmetic, carry and conditional", arithmetic_cases())
        count += compare_instructions(lib, "Unary, division, variable shifts and multiply", register_cases())
        count += compare_crc(lib)
        print(f"{count} additional data-processing steps matched Unicorn")
        if kwemu:
            compare_kwemu(lib, Path(__file__).resolve().parents[1] / "build/coverage/oracle.so")
    finally:
        lib.blood_thread_leave()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kwemu", action="store_true", help="also use the shared library from coverage/build.sh")
    main(Path(__file__).resolve().parents[1] / "build/arm64.so", parser.parse_args().kwemu)

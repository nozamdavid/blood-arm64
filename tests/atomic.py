"""Differential EL0 atomics against Unicorn MAX, with monitor effects checked by store outcomes."""

import argparse
import ctypes as c
from itertools import product
from pathlib import Path
from random import Random

import unicorn as uc
from unicorn import arm64_const as arm

BASE = 0x10000
N = 3 * 4096
DATA = BASE + N - 32
Frame = c.c_uint64 * 110
Memory = c.c_uint8 * N
REGS = [getattr(arm, "UC_ARM64_REG_" + n) for n in
        [f"X{i}" for i in range(31)] + ["SP", "PC", "NZCV"]]
CLREX = 0xD5033F5F


def cases():
    rng = Random(0xA64A)
    for size, op, order in product(range(4), range(9), range(4)):
        bits = 8 << size
        for rn, rs, rt, initial, arg in (
            (0, 2, 4, (1 << bits) - 1, 1),
            (31, 2, 2, 1 << (bits - 1), (1 << (bits - 1)) - 1),
            (0, 2, 31, 0, (1 << bits) - 1),
            (0, 31, 4, 1, 0),
            (0, 2, 4, rng.getrandbits(bits), rng.getrandbits(64)),
        ):
            word = (size << 30) | 0x38200000 | (order << 22) | (rs << 16) | (op << 12) | (rn << 5) | rt
            yield [word], {2: arg}, initial
    for kind, order, success in product(range(6), range(4), [False, True]):
        pair = kind >= 4
        size = kind % 4
        bits = (32 if pair else 8) << size
        expected = rng.getrandbits(bits)
        high = rng.getrandbits(bits) if pair else 0
        initial = expected | (high << bits)
        compares = {2: expected, 3: high}
        if not success:
            compares[3 if pair else 2] ^= 1
        word = (size << 30) | (0x08227C04 if pair else 0x08A27C04)
        word |= ((order >> 1) << 22) | ((order & 1) << 15)
        yield [word], compares, initial
    for size in range(4):
        # STLR and LDAR, Rn=SP. An ordered load cannot establish a reservation.
        yield [(size << 30) | w for w in [0x089FFFE4, 0x08DFFFE2, 0x08067FE4]], {}, 0
    for kind, acquire, release in product(range(6), range(2), range(2)):
        pair = kind >= 4
        size = kind - 2 if pair else kind
        load = (size << 30) | (0x087F0C02 if pair else 0x085F7C02) | (acquire << 15)
        store = (size << 30) | (0x08261404 if pair else 0x08067C04) | (release << 15)
        initial = rng.getrandbits(128)
        yield [load, store, store], {}, initial
        yield [load, CLREX, store], {}, initial


def signed_minmax(word, regs, payload):
    # Unicorn 2.1.4 MAX sometimes orders narrow signed values as unsigned.
    # Derive the exact signed and unsigned outcomes independently by width.
    op = (word >> 12) & 15
    if word & 0x3F200C00 != 0x38200000 or op not in (4, 5) or word >> 30 == 3:
        return None
    size = 1 << (word >> 30)
    rs = (word >> 16) & 31
    arg = 0 if rs == 31 else regs[rs]
    choices = (payload[:size], arg.to_bytes(8, "little")[:size])
    select = max if op == 4 else min
    return tuple(select(choices, key=lambda x: int.from_bytes(x, "little", signed=signed))
                 + payload[size:] for signed in (True, False))


def compare(lib, oracle, profile):
    # Independent addresses avoid reuse of translations between test sequences.
    vectors = list(cases())
    code = b"".join(w.to_bytes(4, "little") for words, _, _ in vectors for w in words)
    assert len(code) <= 4096
    cpu = uc.Uc(uc.UC_ARCH_ARM64, uc.UC_MODE_ARM)
    cpu.ctl_set_cpu_model(arm.UC_CPU_ARM64_MAX)
    cpu.mem_map(BASE, N)
    cpu.mem_write(BASE, code)
    memory = Memory()
    memory[:len(code)] = code
    perms = Memory()
    perms[:len(code)] = bytes([4]) * len(code)
    perms[-32:] = bytes([3]) * 32
    original_perms = bytes(perms)
    rng = Random(89)
    discrepancies = 0
    pc = BASE
    for seq, (words, overrides, initial) in enumerate(vectors):
        regs = [rng.getrandbits(64) for _ in range(31)] + [DATA, pc, rng.randrange(16) << 28]
        regs[0] = DATA
        for index, value in overrides.items():
            regs[index] = value
        for reg, value in zip(REGS, regs):
            cpu.reg_write(reg, value)
        payload = initial.to_bytes(16, "little") + rng.randbytes(16)
        cpu.mem_write(DATA, payload)
        memory[-32:] = payload
        frame = Frame(*regs)
        frame[101] = 255
        frame[107] = profile
        # The optional kwemu oracle resets its monitor on each call. Check
        # the first step of each sequence, including all LSE operations.
        if oracle:
            other = Frame.from_buffer_copy(frame)
            other_data = Memory.from_buffer_copy(memory)
            if oracle.oracle_tick(other, other_data):
                raise AssertionError(f"kwemu did not execute sequence {seq}")
        for i, word in enumerate(words):
            label = f"sequence {seq}, step {i}, word {word:#010x}"
            cpu.emu_start(pc, pc + 4, count=1)
            status = lib.arm64_tick_full(frame, len(frame), memory, N, perms, N, BASE)
            trap = lib.blood_last_trap_code()
            if status or trap:
                raise RuntimeError(f"{label} status={status} trap={trap}")
            if oracle and i == 0:
                if frame[:106] != other[:106] or bytes(memory) != bytes(other_data):
                    raise AssertionError(f"{label} mismatch with kwemu")
            expected = [cpu.reg_read(reg) for reg in REGS]
            for j, (got, want) in enumerate(zip(frame, expected)):
                if got != want:
                    raise AssertionError(f"{label} slot {j}, Blood {got:#x}, Unicorn {want:#x}")
            # Unicorn's monitor is private. Paired store results check its effect.
            if frame[34:102] != [0] * 67 + [255] or frame[106] != i + 1 or frame[107:] != [profile, 0, 0]:
                raise AssertionError(f"{label} invalid extended state")
            reference = cpu.mem_read(BASE, N)
            if bytes(perms) != original_perms or bytes(memory)[:-32] != reference[:-32]:
                raise AssertionError(f"{label} changed permissions or bytes outside test data")
            actual = bytes(memory[-32:])
            signed = signed_minmax(word, regs, payload)
            if signed and actual != signed[0]:
                raise AssertionError(f"{label} disagrees with signed min/max")
            if actual != reference[-32:]:
                if not signed or reference[-32:] != signed[1]:
                    raise AssertionError(f"{label} unexpected memory mismatch")
                discrepancies += 1
            pc += 4
        if any(frame[102:106]):
            raise AssertionError(f"{label} monitor remained open")
    print(f"{len(code) // 4} atomic steps in {len(vectors)} sequences, "
          f"{discrepancies} narrow signed min/max results differed from Unicorn MAX "
          "and matched signed arithmetic")
    if oracle:
        print(f"{len(vectors)} first steps matched kwemu including monitor values")


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser()
    parser.add_argument("--extended", action="store_true", help="use 8c60aa6 and profile 1")
    parser.add_argument("--kwemu", action="store_true", help="also check build/coverage/oracle.so")
    parser.add_argument("path", nargs="?", type=Path, default=root / "build/arm64.so")
    args = parser.parse_args()
    lib = c.CDLL(str(args.path.resolve()))
    lib.arm64_tick_full.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.POINTER(c.c_uint8),
                                    c.c_size_t, c.POINTER(c.c_uint8), c.c_size_t, c.c_uint64]
    lib.arm64_tick_full.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        oracle = None
        if args.kwemu or args.extended:
            directory = "new-oracle" if args.extended else "coverage"
            oracle = c.CDLL(str(root / "build" / directory / "oracle.so"))
            oracle.oracle_init.restype = c.c_bool
            oracle.oracle_close.restype = None
            oracle.oracle_tick.argtypes = [c.POINTER(c.c_uint64), c.POINTER(c.c_uint8)]
            oracle.oracle_tick.restype = c.c_uint32
            if not oracle.oracle_init():
                raise RuntimeError("kwemu initialization failed")
        try:
            compare(lib, oracle, int(args.extended))
        finally:
            if oracle:
                oracle.oracle_close()
    finally:
        lib.blood_thread_leave()


if __name__ == "__main__":
    main()

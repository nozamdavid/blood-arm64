"""Reproducible IEEE edge and rounding checks against Unicorn's A64 engine."""
import ctypes as c
from pathlib import Path
from random import Random
import argparse

from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM
from unicorn import arm64_const as arm

BASE = 0x10000
FRAME = c.c_uint64 * 110
REGS = [getattr(arm, "UC_ARM64_REG_" + name) for name in
        [f"X{i}" for i in range(31)] + ["SP", "PC", "NZCV"] +
        [f"Q{i}" for i in range(32)] + ["FPCR", "FPSR", "TPIDR_EL0"]]


def operands(wide):
    frac, sign = (52, 1 << 63) if wide else (23, 1 << 31)
    unit = 1 << frac
    inf = sign - unit
    one = inf // 2
    quiet = inf + unit // 2
    values = [0, 1, unit - 1, unit, one - 1, one, one + 1, one + unit // 2,
              one + unit, inf - 1, inf, inf + 1, quiet, quiet + 5]
    return values + [v | sign for v in values]


def words(wide):
    op = 0x1e200020 | (wide << 22)  # Sn or Dn = 1, Rd = 0
    for code in range(9):
        yield op | 0x20800 | code << 12
    for code in (0, 1, 2, 3, 8, 9, 10, 11, 12, 14, 15, 5 - wide, 7):
        yield op | 0x4000 | code << 15
    for subtract in range(2):
        for negate in range(2):
            yield 0x1f020c20 | wide << 22 | subtract << 15 | negate << 21
    for comparison in [0x22000, 0x22010, 0x2008, 0x2018, 0x2040a, 0x21c00]:
        yield op | comparison
    for sf in range(2):
        for code in [0, 1, 2, 3, 4, 5, 8, 9, 16, 17, 24, 25]:
            yield op | sf << 31 | code << 16
        for code in (2, 3, 24, 25):
            for fbits in (1, 32 << sf):
                yield (op ^ 0x200000) | sf << 31 | code << 16 | (64 - fbits) << 10
    for move in [6, 7]:
        yield op | wide << 31 | move << 16
    yield 0x1ee24020 | wide << 15  # FCVT from half


def cases():
    rng = Random(0xB100DA64)
    for wide in (0, 1):
        values = operands(wide)
        for word in words(wide):
            for index in range(len(values) + 32):
                inputs = [rng.getrandbits(64) for _ in range(3)]
                if index < len(values):
                    inputs = [values[index], rng.choice(values), rng.choice(values)]
                # Cycle all combinations of RMode, FZ, DN, AHP.
                yield word, inputs, (index % 32) << 22, rng.randrange(16) << 28


def js_cases():
    rng = Random(0x1e7e)
    values = operands(True) + [0x41e0000000000000, 0xc1e0000000000000, 0x41f0000000300000,
                               0x4510000000000000]
    for i in range(1024):
        value = values[i // 2] if i < 2 * len(values) else rng.getrandbits(64)
        yield 0x1e7e0020, [value, 0, 0], (i % 32) << 22, rng.randrange(16) << 28


def check(path, kwemu):
    lib = c.CDLL(str(path))
    lib.arm64_step_full.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
    lib.arm64_step_full.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("thread registration failed")
    try:
        compare(lib, False)
        compare(lib, True)
        if kwemu:
            compare_kwemu(lib)
    finally:
        lib.blood_thread_leave()


def compare(lib, jscvt):
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    if jscvt:
        uc.ctl_set_cpu_model(arm.UC_CPU_ARM64_MAX)
    samples = list(js_cases() if jscvt else cases())
    code = b"".join(w.to_bytes(4, "little") for w, *_ in samples)
    uc.mem_map(BASE, (len(code) + 4095) & -4096)
    uc.mem_write(BASE, code)
    rng = Random(0xF04)
    start = [rng.getrandbits(64) for _ in range(101)] + [255] + [0] * 8
    if jscvt:
        start[101] |= 0x100
    known_differences = 0
    for i, (word, args, fpcr, nzcv) in enumerate(samples):
        start[1] = args[0]
        start[36], start[38], start[40] = args
        start[32], start[33] = BASE + 4 * i, nzcv
        start[98:100] = [fpcr, 0x8000000]
        q = [start[j] | start[j + 1] << 64 for j in range(34, 98, 2)]
        uc.reg_write_batch(list(zip(REGS, start[:34] + q + start[98:101])))
        uc.emu_start(start[32], start[32] + 4, count=1)
        regs = uc.reg_read_batch(REGS)
        expected = start.copy()
        expected[:34] = regs[:34]
        for j, v in enumerate(regs[34:66]):
            expected[34 + j * 2] = v & ((1 << 64) - 1)
            expected[35 + j * 2] = v >> 64
        expected[98:101] = regs[66:]
        expected[106] += 1
        frame = FRAME(*start)
        status = lib.arm64_step_full(frame, 110, word)
        trap = lib.blood_last_trap_code()
        context = f"case={i} word={word:#010x} args={list(map(hex, args))} fpcr={fpcr:#x}"
        if status or trap:
            raise RuntimeError(f"{context} status={status} trap={trap}")
        for slot, (want, got) in enumerate(zip(expected, frame)):
            if want == got:
                continue
            # kwemu 8c60aa6 tests the raw value for exactness, while Unicorn
            # 2.1.4 tests the flushed zero for a positive subnormal.
            if (jscvt and slot == 33 and 0 < args[0] < (1 << 52) and fpcr & (1 << 24)
                    and want == 0x40000000 and got == 0):
                known_differences += 1
            else:
                raise AssertionError(f"{context} slot={slot} Unicorn={want:#x} Blood={got:#x}")
    name = "JSCVT" if jscvt else "scalar FP"
    print(f"{len(samples) - known_differences} {name} steps matched Unicorn, "
          f"{known_differences} known FJCVTZS flushed-subnormal Z differences")
    if known_differences != (2 if jscvt else 0):
        raise AssertionError("Recheck FJCVTZS engine behavior and the documented discrepancy")


def compare_kwemu(lib):
    """Use the project's independently built single-step oracle for a wider sweep."""
    oracle = c.CDLL(str(Path(__file__).resolve().parents[1] / "build/coverage/oracle.so"))
    image = (c.c_uint8 * 12288)()
    oracle.oracle_init.restype = c.c_bool
    oracle.oracle_close.restype = None
    oracle.oracle_tick.argtypes = [c.POINTER(FRAME), c.POINTER(type(image))]
    if not oracle.oracle_init():
        raise RuntimeError("kwemu initialization failed")
    rng = Random(945)
    corpus = [list(words(i)) for i in (0, 1)]
    special = [operands(i) for i in (0, 1)]
    accepted = 0
    try:
        for i in range(300000):
            if i < 32768:
                # Sweep bits 24..10 with sf = S = Rn = Rd = 0.
                word = 0x1e000000 | i << 10
            elif i < 120000:
                word = 0x1e000000 | (rng.getrandbits(32) & 0xa1ffffff)
            else:
                word = rng.choice(corpus[rng.randrange(2)])
            wide = (word >> 22) & 1
            ref = FRAME()
            ref[32] = BASE
            ref[33] = rng.randrange(16) << 28
            ref[98] = rng.randrange(32) << 22
            ref[99] = rng.randrange(32)
            ref[101] = 255
            ref[1] = rng.getrandbits(64)
            for slot in (34, 36, 38, 40):
                ref[slot] = rng.choice(special[wide]) if rng.randrange(2) else rng.getrandbits(64)
            actual = FRAME.from_buffer_copy(ref)
            image[:4] = word.to_bytes(4, "little")
            status = lib.arm64_step_full(actual, 110, word)
            trap = lib.blood_last_trap_code()
            expected = oracle.oracle_tick(ref, image)
            # kwemu's harness tracks its retirement counter outside the frame.
            if expected != status or trap or bytes(ref)[:808] != bytes(actual)[:808]:
                diffs = [(j, hex(ref[j]), hex(actual[j])) for j in range(101) if ref[j] != actual[j]]
                raise AssertionError(f"case {i} word={word:#010x} kwemu={expected} Blood={status} "
                                     f"trap={trap} slot differences={diffs}")
            accepted += status == 0
    finally:
        oracle.oracle_close()
    print(f"300000 scalar FP cases matched kwemu, {accepted} advanced, {300000 - accepted} rejected")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("library", nargs="?", type=Path,
                        default=Path(__file__).resolve().parents[1] / "build/arm64.so")
    parser.add_argument("--kwemu", action="store_true", help="also use the built coverage oracle")
    args = parser.parse_args()
    check(args.library.resolve(), args.kwemu)

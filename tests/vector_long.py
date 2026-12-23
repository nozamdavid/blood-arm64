"""Compare AdvSIMD long arithmetic, indexed integers and shifts with Unicorn."""

import argparse
from collections import Counter
import ctypes as c
from itertools import product
from pathlib import Path
import sys

from vector_int import run


def encodings():
    # Keep D equal to N or M in some cases to catch early destination writes.
    for form, u in product((0, 0x40000000, 0x50000000), range(2)):
        scalar = form == 0x50000000
        top = form | (u << 29)
        for size in range(3):
            ops = [] if scalar else [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12]
            if not u and size:
                ops.extend([9, 11, 13])
            if not u and not scalar and not size:
                ops.append(14)
            for op, rd in product(ops, (0, 1, 2)):
                yield top | 0x0E220020 | (size << 22) | (op << 12) | rd

        for size in (1, 2):
            ops = [] if scalar else [2, 6, 10] + ([0, 4] if u else [8])
            if not u:
                ops.extend([3, 7, 11, 12, 13])
            # 16-bit Vm=V2, all eight lanes. 32-bit Vm=V2 or V18, all four.
            for op, hlm in product(ops, range(8)):
                m = 2 if size == 1 else 2 + 16 * (hlm & 1)
                yield (top | 0x0F020020 | (size << 22) | (op << 12)
                       | ((hlm & 3) << 20) | ((hlm >> 2) << 11) | m)

        for imm in range(8, 128):
            if imm >= 64 and not form:
                continue
            ops = [14]
            if u:
                ops.append(12)
            if not scalar or imm >= 64:
                ops.extend([0, 2, 4, 6, 10])
                if u:
                    ops.append(8)
            if imm < 64:
                ops.extend([18, 19])
                if not scalar or u:
                    ops.extend([16, 17])
                if not scalar:
                    ops.append(20)
            for op in ops:
                yield top | 0x0F000420 | (imm << 16) | (op << 11) | (imm & 1)


def indexed_dot():
    for q, u, hlm in product(range(2), range(2), range(8)):
        yield (0x0F82E020 | (q << 30) | (u << 29) | ((hlm & 3) << 20)
               | ((hlm >> 2) << 11) | 2 | ((hlm & 1) << 4))


def decoder_words():
    # Keep D=0 and N=1, and all four low bits of M=2. Include reserved
    # combinations and the adjacent FP and PMULL.P64 operations.
    for form, u in product((0, 0x40000000, 0x50000000), range(2)):
        top = form | (u << 29)
        for size, op in product(range(4), range(16)):
            fields = top | (size << 22) | (op << 12)
            yield fields | 0x0E220020
            for hlm in range(8):
                yield fields | 0x0F020020 | ((hlm & 3) << 20) | ((hlm >> 2) << 11)
        for imm, op in product(range(8, 128), range(32)):
            yield top | 0x0F000420 | (imm << 16) | (op << 11)


def compare_kwemu(path):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "coverage"))
    import check

    parser = argparse.ArgumentParser()
    check.extra_args(parser)
    args = parser.parse_args(["--lib", str(path), "--isa", "0xff"])
    oracle, blood, tick = check.native(args)
    totals = Counter()
    try:
        for word in decoder_words():
            group = oracle.oracle_group(word).decode()
            result, ref, got, detail = check.compare(oracle, blood, tick, args, word, group, "raw")
            if result not in ("match", "illegal"):
                raise AssertionError(f"{word:08x} kwemu={ref} Blood={got} {detail}")
            totals[result] += 1
        if sum(totals.values()) != 26496:
            raise AssertionError(f"unexpected census size {totals}")
        print(f"kwemu matched {totals['match']} steps and {totals['illegal']} reserved or disabled words")
    finally:
        blood.blood_thread_leave()
        oracle.oracle_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", type=Path, default=Path(__file__).resolve().parents[1] / "build/arm64.so")
    parser.add_argument("--kwemu", action="store_true", help="also check a raw encoding sweep against kwemu")
    args = parser.parse_args()
    path = args.path
    lib = c.CDLL(str(path.resolve()))
    lib.arm64_step_full.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.c_uint32]
    lib.arm64_step_full.restype = c.c_uint32
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        regular, invalid = run(lib, cases=encodings())
        dot, unavailable = run(lib, dot=True, cases=indexed_dot())
        if (regular, invalid, dot, unavailable) != (23872, 0, 128, 0):
            raise AssertionError("unexpected AdvSIMD long case counts")
        print(f"{regular + dot} AdvSIMD long, indexed and shift steps matched Unicorn")
    finally:
        lib.blood_thread_leave()
    if args.kwemu:
        compare_kwemu(path)

"""Check the EL0 system space and optional later profile against kwemu."""
import argparse
from collections import Counter
import itertools

import check


def system_cases():
    # L, op0, op1, CRn, CRm and op2 vary independently. Rt is X0 or XZR.
    for field in range(1 << 17):
        for rt in (0, 31):
            yield 0xD5000000 | (field << 5) | rt, 255


def extension_cases():
    for mask in (0, 0x3ff):
        for size, rn, rt in itertools.product(range(4), (0, 31), (0, 1, 31)):
            word = 0x38bfc000 | (size << 30) | (rn << 5) | rt
            for bad in (0, 1 << 16, 1 << 22, 1 << 23):
                yield word ^ bad, mask
        for op, rn in itertools.product((0xd61f0000, 0xd63f0000, 0xd65f0000), range(32)):
            yield op | (rn << 5), mask
    for mask in (0xff, 0x1ff, 0x2ff, 0x3ff):
        yield 0xD5380600, mask
        yield 0xD5380620, mask
        for rn, rd in itertools.product(range(32), repeat=2):
            yield 0x1E7E0000 | (rn << 5) | rd, mask
        for q, u, rm, rn, rd in itertools.product(range(2), range(2), (0, 2, 31), (0, 31), (0, 1, 31)):
            operands = (q << 30) | (u << 29) | (rn << 5) | rd
            yield 0x0E809400 | operands | (rm << 16), mask
            for index in range(4):
                yield (0x0F80E000 | operands | (rm << 16) |
                       ((index & 1) << 21) | ((index >> 1) << 11)), mask


def directed_cases(extended):
    # Both kwemu profiles reject data tags. Only the newer profile strips
    # instruction tags in the lower VA range. Probe both sides of bit 55.
    for tag, upper in itertools.product((0x10, 0xab, 0xff), range(2)):
        target = (tag << 56) | (upper << 55) | (check.BASE + check.PAGE)
        for word in (0xd61f0020, 0xd63f0020, 0xd65f0020, 0xf9400020, 0xc85f7c20):
            yield word, {1: target}
    if extended:
        yield 0x91000400, {32: 0xab00000000000000 | check.BASE}
        for bits, fpcr in itertools.product((1, (1 << 52) - 1), (0x1000000, 0x1400000)):
            yield 0x1e7e0020, {36: bits, 98: fpcr}  # FJCVTZS with FZ


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    check.extra_args(parser)
    parser.add_argument("--extended", action="store_true", help="use 8c60aa6 for JSCVT and DotProd")
    args = parser.parse_args()
    if args.extended:
        args.profile = 1
        args.oracle = check.ROOT / "build/new-oracle/oracle.so"
    oracle, blood, tick = check.native(args)
    totals = Counter()
    try:
        cases = extension_cases() if args.extended else system_cases()
        for i, (word, mask) in enumerate(cases):
            args.isa = mask
            args.seed = i + 1
            if args.extended:
                args.edges = i % 3 == 0
                args.fpcr = (i % 8) << 22
            group = oracle.oracle_group(word).decode()
            result, ref, got, detail = check.compare(oracle, blood, tick, args, word, group, "raw")
            totals[result] += 1
            if result in check.GAPS:
                raise AssertionError(f"{word:08x} mask={mask:#x} seed={args.seed} kwemu={ref} Blood={got} {detail}")
        args.isa = 0x3ff if args.extended else 0xff
        for word, overrides in directed_cases(args.extended):
            group = oracle.oracle_group(word).decode()
            result, ref, got, detail = check.compare(
                oracle, blood, tick, args, word, group, "raw", overrides=overrides)
            if result in check.GAPS:
                raise AssertionError(f"{word:08x} {overrides} kwemu={ref} Blood={got} {detail}")
            totals[result] += 1
        print(f"{sum(totals.values()):,} cases agreed with {args.oracle.name} {dict(totals)}")
    finally:
        blood.blood_thread_leave()
        oracle.oracle_close()


if __name__ == "__main__":
    main()

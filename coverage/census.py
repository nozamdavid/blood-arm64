"""Stratified random A64 word census. No assembler or disassembly filter."""
import argparse
from collections import Counter
import random

from check import GAPS, OUT, compare, extra_args, native


def words(seed):
    rng = random.Random(seed)
    for high in range(2048):
        for low in range(64):
            yield high << 21 | rng.getrandbits(5) << 16 | low << 10 | rng.getrandbits(10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    extra_args(parser)
    parser.add_argument("--sweeps", type=int, default=1)
    args = parser.parse_args()
    if args.sweeps < 1:
        parser.error("--sweeps must be positive")
    oracle, blood, tick = native(args)
    totals = Counter()
    gaps = OUT / (f"census-{args.seed}.tsv" if args.word is None else "replay.tsv")
    try:
        with gaps.open("w") as out:
            print("seed", "word", "group", "result", "kwemu", "blood", "detail", file=out, sep="\t")
            for seed in range(args.seed, args.seed + args.sweeps):
                args.seed = seed
                for word in words(seed) if args.word is None else [args.word]:
                    group = oracle.oracle_group(word).decode()
                    result, ref, got, detail = compare(oracle, blood, tick, args, word, group, "raw")
                    totals[result] += 1
                    if result in GAPS:
                        print(seed, f"{word:08x}", group, result, ref, got, detail, file=out, sep="\t", flush=True)
                    if args.word is not None:
                        print(f"{word:08x}", group, result, ref, got, detail)
                print(f"Through seed {seed}: {sum(totals.values())} cases, {dict(totals)}", flush=True)
    finally:
        blood.blood_thread_leave()
        oracle.oracle_close()
    if any(totals[k] for k in GAPS):
        print(f"See {gaps}")
        raise SystemExit(1)


if __name__ == "__main__":
    main()

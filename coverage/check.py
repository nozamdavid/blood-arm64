#!/usr/bin/env python3
"""Compare fresh, single-step executions to kwemu at the architectural boundary."""
import argparse
import ctypes as c
import csv
from hashlib import sha256
from collections import Counter, defaultdict
from pathlib import Path
import random

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "build/coverage"
BASE = 0x10000
PAGE = 4096
FRAME = c.c_uint64 * 110
IMAGE = c.c_uint8 * (3 * PAGE)
PERMS = IMAGE.from_buffer_copy(bytes([5]) * PAGE + bytes([3]) * 2 * PAGE)
INITIAL = IMAGE.from_buffer_copy(bytes((i * 13 + 19) % 256 for i in range(3 * PAGE)))
NAMES = ([f"x{i}" for i in range(31)] + ["sp", "pc", "nzcv"]
         + [f"v{i}.{half}" for i in range(32) for half in ("lo", "hi")]
         + ["fpcr", "fpsr", "tpidr", "isa", "exclusive_size", "exclusive_address",
            "exclusive_low", "exclusive_high"])
STATUS = ["advanced", "unsupported", "invalid", "alignment", "bounds", "permission", "svc", "brk"]
COLUMNS = ["match", "unsupported", "different", "blood_fault", "ref_fault", "illegal"]
GAPS = {"unsupported", "different", "blood_fault"}


def family(group, word, mnemonic):
    if group == "crypto" or mnemonic.startswith(("crc32", "pmull")):
        for ext in ("aes", "sha1", "sha256", "sha512", "crc32", "pmull"):
            if mnemonic.startswith(ext):
                if ext == "pmull" and (word >> 22) & 3 != 3:
                    return "polynomial8"
                return ext
        return "sha3"
    if group == "ldst":
        if word & 0x3f000000 == 0x08000000:
            return "lse" if mnemonic.startswith("cas") else "exclusive/ordered"
        if word & 0x3b000000 == 0x18000000:
            return "literal"
        if word & 0x38000000 == 0x28000000:
            return "pair"
        if word & 0x01200c00 == 0x00200000:
            return "lse"
        return "single"
    if group == "branch":
        return {0xd4: "exception", 0xd5: "system"}.get(word >> 24, "control")
    if group == "simd_arith":
        return "floating" if mnemonic.startswith(("f", "scvtf", "ucvtf")) else "integer"
    return group


def initial(word, group, mnemonic, args):
    rng = random.Random((args.seed << 32) | word)
    frame = FRAME()
    for i in range(31):
        frame[i] = rng.getrandbits(64)
    frame[31] = BASE + 2 * PAGE
    frame[32] = BASE
    frame[33] = rng.randrange(16) << 28
    for i in range(34, 98):
        frame[i] = rng.getrandbits(64)
    if args.edges:
        patterns = [0, 1, (1 << 64) - 1, 1 << 63, (1 << 63) - 1,
                    0x7ff0000000000000, 0x7ff0000000000001, 0xff8000007fc00000,
                    0x3f80000080000000, 0x000000017f800001, 0x7fefffffffffffff]
        for i in [*range(31), *range(34, 98)]:
            frame[i] = rng.choice(patterns)
    frame[98] = args.fpcr
    frame[100] = 0x123456789abcdef0
    frame[101] = args.isa
    frame[107] = getattr(args, 'profile', 0)
    # Keep memory operands in the two RW pages where possible. Literal loads
    # remain relative to PC and some larger offsets fall outside this map.
    if group in ("ldst", "simd_ldst"):
        rn, rm = (word >> 5) & 31, (word >> 16) & 31
        if word & 0x3b200c00 == 0x38200800 and rm != 31:
            frame[rm] = 3
        frame[rn] = BASE + {"mapped": PAGE + 0x800, "rx": PAGE // 2,
                            "edge": 3 * PAGE - 1, "unaligned": PAGE + 3}[args.memory]
        if word & 0x3b000000 == 0x39000000:
            scale = 4 if word & 0x04800000 == 0x04800000 else word >> 30
            frame[rn] -= ((word >> 10) & 4095) << scale
    if mnemonic in ("ic", "dc") and word & 31 != 31:
        frame[word & 31] = BASE + PAGE + 0x840
    image = IMAGE.from_buffer_copy(INITIAL)
    c.c_uint32.from_buffer(image).value = word
    return frame, image


def delta(expected, actual, emem, amem):
    for i in range(106 if expected[102] else 103):
        if expected[i] != actual[i]:
            return f"{NAMES[i]} expected {expected[i]:#x} got {actual[i]:#x}"
    if bytes(emem) != bytes(amem):
        i = next(i for i, (a, b) in enumerate(zip(emem, amem)) if a != b)
        return f"mem[{BASE+i:#x}] expected {emem[i]:#x} got {amem[i]:#x}"
    return ""


def compare(oracle, blood, tick, args, word, group, mnemonic, *, overrides=None):
    start, data = initial(word, group, mnemonic, args)
    if overrides:
        for slot, value in overrides.items():
            start[slot] = value
    expect, emem = FRAME.from_buffer_copy(start), IMAGE.from_buffer_copy(data)
    actual, amem = FRAME.from_buffer_copy(start), IMAGE.from_buffer_copy(data)
    ref = oracle.oracle_tick(expect, emem)
    got = tick(actual, 34 if args.legacy else 110, amem, len(amem), PERMS, len(PERMS), BASE)
    trap = blood.blood_last_trap_code()
    if trap or got == 2 or got >= len(STATUS):
        raise RuntimeError(f"{word:08x}: bridge returned {got}, runtime trap {trap}")
    if args.word is not None:
        for i in range(0, 101, 4):
            print(" ".join(f"{NAMES[j]}={start[j]:016x}" for j in range(i, min(i + 4, 101))))
    changed = delta(start, actual, data, amem) if got in (1, 3, 4, 5, 7) else ""
    if not args.legacy and actual[107:] != start[107:]:
        verdict, detail = "different", "profile or reserved slot changed"
    elif not args.legacy and actual[106] != int(got in (0, 6)):
        verdict, detail = "different", f"wrong retirement counter {actual[106]}"
    elif changed:
        verdict, detail = "different", "rejection changed " + changed
    elif ref in (1, 3, 4, 5):
        detail = "rejection exit mismatch" if ref != got else delta(expect, actual, emem, amem)
        verdict = "different" if detail else ("illegal" if ref == 1 else "ref_fault")
    elif got == 1:
        verdict, detail = "unsupported", ""
    elif got in (3, 4, 5):
        verdict, detail = "blood_fault", ""
    else:
        detail = "exit" if ref != got else delta(expect, actual, emem, amem)
        verdict = "different" if detail else "match"
    return verdict, "illegal" if ref == 1 else STATUS[ref], STATUS[got], detail


def table(rows, key):
    counts = defaultdict(Counter)
    for row in rows:
        counts[row[key]][row["result"]] += 1
        counts["All"][row["result"]] += 1
    lines = ["| " + key + " | words | " + " | ".join(COLUMNS) + " |", "|---" + "|---:" * 7 + "|"]
    for name in sorted(counts, key=lambda x: (x == "All", x)):
        stats = counts[name]
        lines.append(f"| {name} | {sum(stats.values())} | " + " | ".join(str(stats[k]) for k in COLUMNS) + " |")
    return "\n".join(lines)


def save(rows, args):
    stem = "legacy" if args.legacy else "full"
    for filename, selected in ((stem, rows), (stem + "-gaps", [r for r in rows if r["result"] in GAPS])):
        with (OUT / f"{filename}.tsv").open("w") as f:
            writer = csv.DictWriter(f, fieldnames=rows[0], delimiter="\t", lineterminator="\n")
            writer.writeheader()
            writer.writerows(selected)
    with (OUT / f"{stem}-mnemonics.tsv").open("w") as f:
        print("group", "family", "mnemonic", *COLUMNS, "first_gap", sep="\t", file=f)
        grouped = defaultdict(list)
        for row in rows:
            grouped[row["group"], row["family"], row["mnemonic"]].append(row)
        for key, items in sorted(grouped.items()):
            counts = Counter(r["result"] for r in items)
            first = next((r["word"] for r in items if r["result"] in GAPS), "")
            print(*key, *(counts[k] for k in COLUMNS), first, sep="\t", file=f)


def report(rows):
    valid = [r for r in rows if r["kwemu"] in ("advanced", "svc", "brk")]
    matched = sum(r["result"] == "match" for r in valid)
    corpus = sha256((OUT / "words.txt").read_bytes()).hexdigest()
    lines = [
        "# kwemu comparison", "",
        f"**{matched:,} of {len(valid):,} executable or event-producing words matched** "
        f"on one seed-1 input each. The inventory contains {len(rows):,} distinct words. "
        "These counts measure this corpus only. See [method and reproduction](README.md).", "",
        "The reference is [unkernel a406e9d](https://github.com/pithings/unkernel/tree/a406e9d3a6c491bafad70b48596d3ee6f66aee0e) "
        "with feature mask `0xff`. Results use the native 110-slot Blood tick.", "",
        "## Decoder groups", "", table(rows, "group"), "",
        "## Families and extensions", "", table(rows, "family"), "",
        "## Exit accounting", "",
        "| kwemu | Blood | words |", "|---|---|---:|",
    ]
    for (ref, got), n in sorted(Counter((r["kwemu"], r["blood"]) for r in rows).items()):
        lines.append(f"| {ref} | {got} | {n} |")
    lines += ["", "## Gaps", ""]
    gaps = defaultdict(list)
    for row in rows:
        if row["result"] in GAPS:
            gaps[row["group"], row["result"]].append(row)
    if not gaps:
        lines.append("No unmatched state or exit was observed in this run.")
    for (group, verdict), samples in sorted(gaps.items()):
        ex = samples[0]
        names = sorted({r["mnemonic"] for r in samples})
        lines.append(f"- **{group} / {verdict}** covers {len(samples):,} words across "
                     f"{len(names)} mnemonic labels. Reproduce the first with "
                     f"`python3 coverage/check.py --word {ex['word']}` ({ex['mnemonic']}).")
    lines += ["", "The per-word and per-mnemonic TSV files are generated under "
              "`build/coverage/`. Negative controls and reference faults are outside "
              "the headline denominator.", "", f"Inventory SHA-256 `{corpus}`", ""]
    (ROOT / "coverage/REPORT.md").write_text("\n".join(lines))


def native(args):
    if args.word is not None and not 0 <= args.word < 1 << 32:
        raise SystemExit("word must fit 32 bits")
    if args.fpcr & ~0x07c00000:
        raise SystemExit("FPCR uses unsupported bits")
    oracle = c.CDLL(str(args.oracle.resolve()))
    oracle.oracle_init.restype = c.c_bool
    oracle.oracle_group.argtypes = [c.c_uint32]
    oracle.oracle_group.restype = c.c_char_p
    oracle.oracle_tick.argtypes = [c.POINTER(FRAME), c.POINTER(IMAGE)]
    oracle.oracle_close.restype = None
    blood = c.CDLL(str(args.lib.resolve()))
    tick = blood.arm64_tick if args.legacy else blood.arm64_tick_full
    tick.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.POINTER(c.c_uint8), c.c_size_t,
                     c.POINTER(c.c_uint8), c.c_size_t, c.c_uint64]
    tick.restype = c.c_uint32
    blood.blood_thread_leave.restype = None
    if not oracle.oracle_init() or blood.blood_thread_enter():
        raise RuntimeError("native initialization failed")
    return oracle, blood, tick


def extra_args(parser):
    parser.add_argument("--edges", action="store_true", help="fill X/V with integer and FP edge patterns")
    parser.add_argument("--memory", choices=("mapped", "rx", "edge", "unaligned"), default="mapped")
    parser.add_argument("--fpcr", type=lambda x: int(x, 0), default=0)
    parser.add_argument("--isa", type=lambda x: int(x, 0), choices=[0, 255, 511, 767, 1023], default=255)
    parser.add_argument("--profile", type=int, choices=range(4), default=0)
    parser.add_argument("--word", type=lambda x: int(x, 16))
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--legacy", action="store_true", help="use 34-slot arm64_tick")
    parser.add_argument("--lib", type=Path, default=ROOT / "build/arm64.so")
    parser.add_argument("--oracle", type=Path, default=OUT / "oracle.so")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    extra_args(parser)
    parser.add_argument("--group")
    parser.add_argument("--family")
    parser.add_argument("--mnemonic")
    parser.add_argument("--report", action="store_true")
    parser.add_argument("--strict", action="store_true", help="fail on any execution gap or differing exit")
    args = parser.parse_args()
    filtered = any((args.group, args.family, args.mnemonic, args.word is not None, args.seed != 1, args.fpcr, args.isa != 255,
                    args.memory != "mapped", args.edges, args.profile, args.oracle != OUT / "oracle.so"))
    if args.report and (filtered or args.legacy):
        parser.error("--report requires the default full corpus")
    corpus = {}
    for line in (OUT / "words.txt").read_text().splitlines():
        raw, desc = line.split(maxsplit=1)
        corpus[int(raw, 16)] = desc
    if args.word is not None:
        corpus = {args.word: corpus.get(args.word, "custom")}
    rows = []
    oracle, blood, tick = native(args)
    try:
        for word, desc in corpus.items():
            group = oracle.oracle_group(word).decode()
            mnemonic = desc.split()[0]
            category = family(group, word, mnemonic)
            if ((args.group and group != args.group) or (args.family and category != args.family)
                    or (args.mnemonic and mnemonic != args.mnemonic)):
                continue
            result, ref, got, detail = compare(oracle, blood, tick, args, word, group, mnemonic)
            rows.append(dict(word=f"{word:08x}", group=group, family=category, mnemonic=mnemonic,
                             result=result, kwemu=ref, blood=got, detail=detail, instruction=desc))
    finally:
        blood.blood_thread_leave()
        oracle.oracle_close()
    if not rows:
        parser.error("selection matched no words")
    print(table(rows, "group"))
    if not filtered:
        save(rows, args)
    elif args.group or args.family or args.mnemonic or args.word is not None:
        for row in rows:
            print(*row.values(), sep="\t")
    if args.report:
        report(rows)
    if args.strict and any(r["result"] in GAPS for r in rows):
        raise SystemExit(1)


if __name__ == "__main__":
    main()

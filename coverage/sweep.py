"""Add representative encodings absent from static upstream guest objects."""
import re
import subprocess
from collections import defaultdict
from pathlib import Path

OUT = Path(__file__).resolve().parents[1] / "build/coverage"


def probes():
    # Fixed Rd=0, Rn=1. Sweep top-level fields, U/Q/size, opcodes and
    # flags. Rm is not always a register (SIMD misc, conversions, shifts).
    for upper in range(2048):
        if (upper >> 4) & 15 < 4:
            continue
        hi = upper << 21
        mids = [2, 31]
        if hi & 0x0e000000 == 0x0e000000:
            mids += [0, 1, 4, 8, 16, 17]
        elif hi & 0x1f000000 in (0x1a000000, 0x0c000000, 0x0d000000):
            mids += [0]
        for mid in mids:
            for op in range(64):
                yield hi | mid << 16 | op << 10 | 32
    # Explicit FP integer-conversion and scalar one-source opcodes.
    for wide in (0, 1):
        for size in range(4):
            for op in range(32):
                for low in (0, 16, 48):
                    yield 0x1e200020 | wide << 31 | size << 22 | op << 16 | low << 10
    # Branch, exception, cache maintenance, hints, barriers, system registers.
    yield from (0xd61f0020, 0xd63f0020, 0xd65f03c0, 0xd4000001, 0xd4200000,
                0xd5033f5f, 0xd5033f9f, 0xd5033bbf, 0xd5033fdf, 0xd51b4200,
                0xd51b4400, 0xd51b4420, 0xd51bd040, 0xd53b4200, 0xd53b4400,
                0xd53b4420, 0xd53bd040, 0xd53bd060, 0xd53b00e0, 0xd53b0020,
                0xd53be000, 0xd53be040, 0xd5380000, 0xd53800a0, 0xd53800c0)
    for crm in (4, 5, 10, 11, 14):
        yield 0xd50b7020 | crm << 8
    for op in range(128):
        yield 0xd503201f | op << 5
    for crm in range(2, 8):
        for op in range(8):
            yield 0xd5380000 | crm << 8 | op << 5
    for cond in range(16):
        yield 0x54000040 | cond
    # CASP needs adjacent even/odd register pairs distinct from the base.
    for size in range(4):
        for ordering in (0, 0x8000, 0x400000, 0x408000):
            yield 0x08227c80 | size << 30 | ordering
            yield 0x08a27c80 | size << 30 | ordering
    for base in (0x18000000, 0x58000000, 0x98000000, 0xd8000000,
                 0x1c000000, 0x5c000000, 0x9c000000):
        yield base | (4 << 5)


def disassemble():
    data = "\n".join(w.to_bytes(4, "little").hex() for w in sorted(set(probes())))
    result = subprocess.run(
        ["llvm-mc-21", "-triple=aarch64", "-mattr=+aes,+sha2,+sha3,+crc,+lse",
         "--disassemble", "--hex", "--show-encoding"],
        input=data, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
    )
    for line in result.stdout.splitlines():
        match = re.match(r"\s*(.*?)\s*// encoding: \[(.*?)\]", line)
        if match:
            desc = " ".join(match[1].split())
            raw = bytes(int(b, 16) for b in match[2].split(","))
            yield int.from_bytes(raw, "little"), desc


def main():
    # Retain up to 16 evenly spaced examples per top byte + mnemonic.
    groups = defaultdict(list)
    for word, desc in disassemble():
        groups[word >> 24, desc.split()[0]].append((word, desc))
    selected = {}
    for words in groups.values():
        n = len(words)
        for i in range(min(n, 16)):
            word, desc = words[i * (n - 1) // max(1, min(n, 16) - 1)]
            selected[word] = desc
    if len(selected) < 1000:
        raise RuntimeError("unexpected LLVM disassembly format")
    # Keep explicit system register and hint cases even when the dense
    # instruction classes above would otherwise crowd them out.
    for words in groups.values():
        for word, desc in words:
            if word >> 24 == 0xd5 and word & 31 in (0, 31):
                selected[word] = desc
    # Include reserved neighbours as negative controls. These are never
    # considered successful guest execution, even when both reject them.
    for word in (0, 0x02000000, 0x04000000, 0x06000000, 0xffffffff,
                 0x91800000, 0x0bc00000, 0x0b008000, 0x12c00000):
        selected[word] = "negative-control"
    guest = (OUT / "vendor/a64-corpus/guest.txt").read_text().splitlines()
    for line in guest:
        word, desc = line.split(maxsplit=1)
        selected[int(word, 16)] = desc
    with (OUT / "words.txt").open("w") as out:
        for word, desc in sorted(selected.items()):
            print(f"{word:08x} {desc}", file=out)
    print(f"Inventory: {len(selected):,} distinct words")


if __name__ == "__main__":
    main()

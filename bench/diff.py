#!/usr/bin/env python3
"""Differential fuzz of two Blood builds: the optimized one against the baseline.

Random instruction words (biased to loads and stores), permissions, bases and
boundary addresses go through both libraries. Status, retired count, all frame
slots, memory and permissions must match exactly.
"""

import argparse
import collections
import ctypes as c
from pathlib import Path
import random

SIZE = 512
U64 = (1 << 64) - 1
Buffer = c.c_uint8 * SIZE


def load(path):
    lib = c.CDLL(str(Path(path).resolve()))
    for name, slots in (("arm64_run", 34), ("arm64_run_full", 110)):
        fn = getattr(lib, name)
        fn.restype = c.c_uint64
        fn.argtypes = [c.c_void_p, c.c_size_t, c.c_void_p, c.c_size_t,
                       c.c_void_p, c.c_size_t, c.c_uint64, c.c_uint32]
    if lib.blood_thread_enter():
        raise RuntimeError("cannot register thread")
    return lib


def instruction(rng, corpus):
    """A real word from the corpus, or a random one biased to the transfer encodings."""
    if corpus and rng.randrange(2):
        word = rng.choice(corpus)
        # Vary the registers of half of them.
        return word ^ (rng.getrandbits(10) if rng.randrange(2) else 0)
    word = rng.getrandbits(32)
    pick = rng.randrange(10)
    if pick < 3:  # scalar and vector loads and stores, every addressing mode
        word = (word & ~0x3a000000) | 0x38000000
    elif pick < 5:  # register pairs
        word = (word & ~0x3a000000) | 0x28000000
    elif pick == 5:  # literal loads
        word = (word & ~0x3b000000) | 0x18000000
    elif pick == 6:  # atomics and exclusives
        word = (word & ~0x3f000000) | rng.choice((0x08000000, 0x38200000))
    elif pick == 7:  # vector structures
        word = (word & ~0xbe000000) | 0x0c000000
    elif pick == 8:  # integer and branch groups
        word = (word & ~(15 << 25)) | (rng.choice((5, 8, 9, 10, 11, 13)) << 25)
    if rng.randrange(40) == 0:
        word = rng.choice((0xd4000001, 0xd4200000, 0xd50b7421 | (word & 31), 0xd503201f))
    return word


def case(rng, corpus):
    base = rng.choice((0x1000, 0, 0x0080000000000000, U64 - SIZE + 1, rng.getrandbits(60) & ~15))
    data = bytearray(rng.randbytes(SIZE))
    words = [instruction(rng, corpus) for _ in range(rng.randrange(1, 5))]
    for i, word in enumerate(words):
        data[i * 4:i * 4 + 4] = word.to_bytes(4, "little")
    perms = bytearray([7]) * SIZE
    for _ in range(rng.choice((0, 0, 1, 4, 32, SIZE))):
        perms[rng.randrange(SIZE)] = rng.choice((0, 1, 2, 3, 4, 5, 6, rng.getrandbits(8)))

    def address():
        near = rng.choice((0, SIZE, rng.randrange(SIZE), 256 + 16 * rng.randrange(8)))
        value = (base + near + rng.choice((0, 0, rng.randrange(-20, 21)))) & U64
        if rng.randrange(12) == 0:
            value = rng.choice((rng.getrandbits(64), rng.randrange(-40, 40) & U64))
        if rng.randrange(12) == 0:
            value = (value & ((1 << 56) - 1)) | (rng.getrandbits(8) << 56)
        return value

    frame = [0] * 110
    # Half the cases keep every base register well inside the window.
    inside = rng.randrange(2)

    def register():
        if inside:
            return (base + rng.choice((128, 256, 264, 288, 320)) + rng.choice((0, 0, 0, 1, 4))) & U64
        return address() if rng.randrange(3) else rng.choice((0, 1, 8, 16, U64, rng.getrandbits(64)))

    for i in range(31):
        frame[i] = register()
    frame[31] = register() if inside else address()
    frame[32] = base
    frame[33] = rng.randrange(16) << 28
    for i in range(34, 98):
        frame[i] = rng.getrandbits(64)
    frame[98] = rng.choice((0, 1 << 24, 3 << 22, rng.getrandbits(32)))
    frame[99] = rng.getrandbits(32) & 0xF800009F
    frame[100] = rng.getrandbits(64)
    frame[101] = rng.choice((0x3FF, 0x3FF, 0xFF, 0, rng.randrange(1024)))
    frame[102] = rng.choice((0, 0, 1, 2, 4, 8, 16))
    frame[103] = address()
    frame[104] = rng.getrandbits(64)
    frame[105] = rng.getrandbits(64)
    frame[106] = rng.getrandbits(64)
    frame[107] = rng.randrange(4)
    return base, data, perms, frame, rng.randrange(1, len(words) + 2)


def run(lib, legacy, base, data, perms, frame, budget):
    slots = 34 if legacy else 110
    registers = (c.c_uint64 * slots)(*frame[:slots])
    memory, permissions = Buffer.from_buffer_copy(data), Buffer.from_buffer_copy(perms)
    fn = lib.arm64_run if legacy else lib.arm64_run_full
    out = fn(registers, slots, memory, SIZE, permissions, SIZE, base, budget)
    trap = lib.blood_last_trap_code()
    return out, trap, bytes(registers), bytes(memory), bytes(permissions)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("baseline")
    ap.add_argument("candidate")
    ap.add_argument("--cases", type=int, default=1_000_000)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--corpus", help="instruction words, one hex word per line start "
                                     "(build/coverage/words.txt)")
    args = ap.parse_args()
    corpus = []
    if args.corpus:
        with open(args.corpus) as lines:
            corpus = [int(line.split()[0], 16) for line in lines if line.strip()]
    before, after = load(args.baseline), load(args.candidate)
    rng = random.Random(args.seed)
    statuses = collections.Counter()
    retired = 0
    for index in range(args.cases):
        legacy = rng.randrange(8) == 0
        base, data, perms, frame, budget = case(rng, corpus)
        if legacy:
            frame[33] &= 0xF0000000
        expected = run(before, legacy, base, data, perms, frame, budget)
        actual = run(after, legacy, base, data, perms, frame, budget)
        if expected != actual:
            words = [data[i:i + 4][::-1].hex() for i in range(0, 16, 4)]
            raise SystemExit(f"case {index} seed {args.seed} differs: words {words}, base {base:#x}, "
                             f"legacy {legacy}, status {expected[0] >> 32} vs {actual[0] >> 32}, "
                             f"trap {expected[1]} vs {actual[1]}")
        if expected[1]:
            raise SystemExit(f"case {index}: both builds trapped with {expected[1]}")
        statuses[expected[0] >> 32] += 1
        retired += expected[0] & 0xFFFFFFFF
    print(f"{args.cases:,} cases identical, {retired:,} instructions retired, "
          f"status counts {dict(sorted(statuses.items()))}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Replay the coverage inventory in Wasm and compare to native full-frame ticks."""

import argparse
from collections import Counter
import ctypes as c
from pathlib import Path
from struct import Struct
import subprocess
import sys
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "coverage"))
from check import BASE, FRAME, INITIAL, OUT, PERMS, STATUS, initial

HEADER = Struct("<IIQ")
CASE = Struct("<III")
SLOTS = Struct("<110Q")


def stream(output, corpus, native_path, oracle_path):
    oracle = c.CDLL(str(oracle_path))
    oracle.oracle_group.argtypes = [c.c_uint32]
    oracle.oracle_group.restype = c.c_char_p
    lib = c.CDLL(str(native_path))
    lib.arm64_tick_full.argtypes = [
        c.POINTER(c.c_uint64), c.c_size_t, c.POINTER(c.c_uint8), c.c_size_t,
        c.POINTER(c.c_uint8), c.c_size_t, c.c_uint64,
    ]
    lib.arm64_tick_full.restype = c.c_uint32
    lib.blood_thread_enter.restype = c.c_int32
    lib.blood_thread_leave.restype = None
    lib.blood_last_trap_code.restype = c.c_int32
    if lib.blood_thread_enter():
        raise RuntimeError("native thread registration failed")

    counts = Counter()
    permissions = bytes(PERMS)
    sample = SimpleNamespace(seed=1, edges=False, fpcr=0, isa=0xff, memory="mapped")
    try:
        # Header and shared memory templates, followed by one record per word.
        output.write(HEADER.pack(len(INITIAL), len(corpus), BASE))
        output.write(bytes(INITIAL))
        output.write(permissions)
        for line in corpus:
            encoded, mnemonic, *_ = line.split()
            word = int(encoded, 16)
            group = oracle.oracle_group(word).decode()
            frame, memory = initial(word, group, mnemonic, sample)
            memory[:4] = word.to_bytes(4, "little")
            before = FRAME.from_buffer_copy(frame)
            initial_memory = bytes(memory)

            status = lib.arm64_tick_full(frame, len(frame), memory, len(memory), PERMS, len(PERMS), BASE)
            trap = lib.blood_last_trap_code()
            if trap or status == 2 or status >= len(STATUS):
                raise RuntimeError(f"{encoded} {mnemonic} native status={status} trap={trap}")
            retired = int(status in (0, 6))
            if frame[106] != before[106] + retired:
                raise AssertionError(f"{encoded} {mnemonic} native retirement count {frame[106]}")
            if bytes(PERMS) != permissions:
                raise AssertionError(f"{encoded} {mnemonic} native permissions changed")

            final_memory = bytes(memory)
            changed = final_memory != initial_memory
            counts[status] += 1
            output.write(CASE.pack(word, status, changed))
            output.write(SLOTS.pack(*before))
            output.write(SLOTS.pack(*frame))
            if changed:
                output.write(final_memory)
    finally:
        lib.blood_thread_leave()
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lib", type=Path, default=ROOT / "build/arm64.so")
    parser.add_argument("--wasm", type=Path, default=ROOT / "build/arm64.wasm")
    parser.add_argument("--coverage", type=Path, default=OUT)
    args = parser.parse_args()
    corpus = (args.coverage / "words.txt").read_text().splitlines()
    if not corpus:
        parser.error("coverage inventory is empty")
    print(f"Native library size is {args.lib.stat().st_size:,} bytes", flush=True)

    command = ["node", str(Path(__file__).with_suffix(".mjs")), str(args.wasm.resolve()), "--corpus"]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as node:
        try:
            with node.stdin:
                counts = stream(node.stdin, corpus, args.lib.resolve(), (args.coverage / "oracle.so").resolve())
        except BrokenPipeError:
            raise SystemExit(node.wait() or 1) from None
        if node.wait():
            raise SystemExit(node.returncode)

    print("Corpus exits by status")
    for status, name in enumerate(STATUS):
        print(f"  {status} {name:>11} {counts[status]:>6,}")
    print(f"{counts[0] + counts[6]:,} retired, {counts.total() - counts[0] - counts[6]:,} unretired")


if __name__ == "__main__":
    main()

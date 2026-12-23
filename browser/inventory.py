"""Generate one-step expected outcomes from the native kwemu oracle for Node."""
import argparse
import ctypes as c
import gzip
from pathlib import Path
import struct
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "coverage"))
import check as corpus


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dense", action="store_true", help="include all LLVM-decoded sweep probes")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--edges", action="store_true", help="use integer and floating point edge patterns")
    parser.add_argument("--memory", choices=("mapped", "rx", "edge", "unaligned"), default="mapped")
    profile = parser.add_mutually_exclusive_group()
    profile.add_argument("--baseline", action="store_true", help="disable optional instruction extensions")
    profile.add_argument("--browser", action="store_true", help="use 8c60aa6, JSCVT and DotProd")
    parser.add_argument("--fpcr", type=lambda x: int(x, 0), default=0)
    args = parser.parse_args()
    if args.fpcr & ~0x07c00000:
        parser.error("FPCR uses unsupported bits")
    args.isa = 0 if args.baseline else 0x3ff if args.browser else 0xff
    args.profile = int(args.browser)
    reference = ROOT / "build/new-oracle" if args.browser else corpus.OUT
    words = {}
    if args.browser:
        from system import extension_cases
        words.update((w, "extension") for w, mask in extension_cases() if mask == args.isa)
    if args.dense:
        import sweep
        decoded = dict(sweep.disassemble())
        if len(decoded) < 1000:
            raise RuntimeError("empty or incomplete LLVM disassembly")
        words.update(decoded)
    for line in (corpus.OUT / "words.txt").read_text().splitlines():
        raw, desc = line.split(maxsplit=1)
        words[int(raw, 16)] = desc
    print(f"Comparing {len(words):,} words with operand seed {args.seed}, mask {args.isa:#x}", flush=True)
    oracle = c.CDLL(str(reference / "oracle.so"))
    oracle.oracle_init.restype = c.c_bool
    oracle.oracle_group.restype = c.c_char_p
    oracle.oracle_group.argtypes = [c.c_uint32]
    oracle.oracle_tick.argtypes = [c.POINTER(corpus.FRAME), c.POINTER(corpus.IMAGE)]
    oracle.oracle_close.restype = None
    if not oracle.oracle_init():
        raise RuntimeError("kwemu initialization failed")
    out = ROOT / "build/browser/inventory.gz"
    try:
        with gzip.open(out, "wb", compresslevel=1) as stream:
            stream.write(bytes(corpus.PERMS))
            for word, desc in words.items():
                group = oracle.oracle_group(word).decode()
                initial, image = corpus.initial(word, group, desc.split()[0], args)
                expected = corpus.FRAME.from_buffer_copy(initial)
                after = corpus.IMAGE.from_buffer_copy(image)
                status = oracle.oracle_tick(expected, after)
                # Rejections must be atomic, including the register frame.
                if status in (0, 6):
                    expected[106] = 1
                elif bytes(expected) != bytes(initial) or bytes(after) != bytes(image):
                    raise RuntimeError(f"reference changed state on rejection: {word:08x}")
                stream.write(struct.pack("<II", word, status))
                for part in (initial, image, expected, after):
                    stream.write(bytes(part))
    finally:
        oracle.oracle_close()
    cmd = ["node", ROOT / "browser/inventory.mjs"]
    sys.exit(subprocess.call(cmd + (["--browser"] if args.browser else [])))


if __name__ == "__main__":
    main()

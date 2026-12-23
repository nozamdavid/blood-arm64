"""Small deterministic Linux EL0 acceptance host for a static AArch64 musl ELF."""

import ctypes as c
from dataclasses import dataclass
from pathlib import Path
from struct import Struct, pack, unpack
import sys

PAGE = 4096
STACK = 1024 * 1024
MAX_IMAGE = 32 * 1024 * 1024
MAX_OUTPUT = 65536
MAX_STEPS = 1_000_000
ELF = Struct("<16sHHIQQQIHHHHHH")
PH = Struct("<IIQQQQQQ")
Frame = c.c_uint64 * 110
MASK = (1 << 64) - 1


@dataclass
class Image:
    base: int
    entry: int
    sp: int
    data: bytearray
    perms: bytearray

    def read(self, address, count):
        start = address - self.base
        if start < 0 or count < 0 or count > len(self.data) - start or any(
            not p & 1 for p in self.perms[start:start + count]
        ):
            raise ValueError(f"unreadable guest span {address:#x}+{count:#x}")
        return self.data[start:start + count]


def load(elf, args, home):
    """ELF64 ET_EXEC with disjoint load pages, a guard page and an RW stack."""
    if not args:
        raise ValueError("argv[0] required")
    if len(elf) < ELF.size:
        raise ValueError("truncated ELF")
    ident, kind, machine, version, entry, offset, _, _, _, size, count, *_ = ELF.unpack_from(elf)
    if (ident[:7] != b"\x7fELF\x02\x01\x01" or (kind, machine, version) != (2, 183, 1)
            or size != PH.size or offset + size * count > len(elf)):
        raise ValueError("expected little-endian AArch64 ET_EXEC")
    segments = []
    phdr = None
    for i in range(count):
        typ, flags, src, addr, _, filesz, memsz, _ = PH.unpack_from(elf, offset + i * size)
        if typ in (2, 3):
            raise ValueError("dynamic ELFs unsupported")
        if typ != 1:
            continue
        if filesz > memsz or src + filesz > len(elf) or addr % PAGE != src % PAGE:
            raise ValueError("invalid load segment")
        if src <= offset and offset + size * count <= src + filesz:
            phdr = addr + offset - src
        if memsz:
            segments.append((addr, memsz, src, filesz, flags))
    if not segments or phdr is None:
        raise ValueError("missing load segments or mapped program headers")
    base = min(addr for addr, *_ in segments) & -PAGE
    end = max(addr + memsz for addr, memsz, *_ in segments)
    top = ((end + PAGE - 1) & -PAGE) + PAGE + STACK
    if top > MASK or top - base > MAX_IMAGE:
        raise ValueError("image too large")
    data = bytearray(top - base)
    perms = bytearray(top - base)
    previous = 0
    for addr, memsz, src, filesz, flags in sorted(segments):
        start = addr - base
        lo, hi = start & -PAGE, (start + memsz + PAGE - 1) & -PAGE
        if lo < previous:
            raise ValueError("overlapping load pages")
        previous = hi
        mask = ((flags & 4) >> 2) | (flags & 2) | ((flags & 1) << 2)
        perms[lo:hi] = bytes([mask]) * (hi - lo)
        data[start:start + filesz] = elf[src:src + filesz]
    if entry % 4 or not base <= entry < end or not perms[entry - base] & 4:
        raise ValueError("invalid entry point")
    perms[-STACK:] = b"\x03" * STACK
    sp = top - 64  # Leave zeroed padding after argv for libc string reads.

    def push(blob):
        nonlocal sp
        sp -= len(blob)
        if sp < top - STACK:
            raise ValueError("initial stack too large")
        data[sp - base:sp - base + len(blob)] = blob
        return sp

    argv = [push(arg.encode() + b"\0") for arg in args]
    env = push(b"HOME=" + home.encode() + b"\0")
    # PHDR, PHENT, PHNUM, PAGESZ, ENTRY, UID/EUID/GID/EGID, HWCAP, SECURE,
    # RANDOM (reproducible test bytes only), EXECFN, NULL.
    aux = [3, phdr, 4, size, 5, count, 6, PAGE, 9, entry, 11, 1000, 12, 1000,
           13, 1000, 14, 1000, 16, 3, 23, 0, 25, push(bytes(range(16))), 31, argv[0], 0, 0]
    words = [len(args), *argv, 0, env, 0, *aux]
    sp -= (sp - 8 * len(words)) % 16
    push(pack(f"<{len(words)}Q", *words))
    return Image(base, entry, sp, data, perms)


class Policy:
    """Capture stdout. No guest syscall is forwarded to the host OS."""

    max_steps = MAX_STEPS

    def __init__(self):
        self.stdout = bytearray()
        self.status = None
        self.calls = []

    def syscall(self, image, regs):
        nr, a, b, n = regs[8], regs[0], regs[1], regs[2]
        self.calls.append(nr)
        if nr == 96:  # set_tid_address, single synthetic thread
            return 1
        if nr == 29 and a == 1 and b == 0x5413:  # TIOCGWINSZ on non-terminal stdout
            return -25 & MASK
        if nr == 66 and a == 1:  # writev
            if n > 1024:
                raise ValueError("too many iovecs")
            chunk = bytearray()
            for i in range(n):
                address, count = unpack("<QQ", image.read(b + i * 16, 16))
                if count:
                    if count > MAX_OUTPUT - len(self.stdout) - len(chunk):
                        raise ValueError("output limit exceeded")
                    chunk.extend(image.read(address, count))
            self.stdout.extend(chunk)
            return len(chunk)
        if nr in (93, 94):  # exit, exit_group
            self.status = a & 255
            return 0
        raise RuntimeError(f"unhandled syscall {nr} ({a:#x}, {b:#x}, {n:#x})")


def execute(lib, image, budget=MAX_STEPS, observe=None, *, policy=None):
    """Run only Blood instructions. A non-SVC exit always fails this acceptance run."""
    if policy is None:
        policy = Policy()
    if not 0 <= budget <= min(policy.max_steps, 0xffffffff):
        raise ValueError("invalid guest budget")
    run = lib.arm64_run_full
    run.argtypes = [c.POINTER(c.c_uint64), c.c_size_t, c.POINTER(c.c_uint8), c.c_size_t,
                    c.POINTER(c.c_uint8), c.c_size_t, c.c_uint64, c.c_uint32]
    run.restype = c.c_uint64
    regs = Frame()
    regs[31], regs[32], regs[101] = image.sp, image.entry, 255
    size = len(image.data)
    data = (c.c_uint8 * size).from_buffer(image.data)
    perms = (c.c_uint8 * size).from_buffer(image.perms)
    retired = 0
    lib.blood_thread_leave.restype = None
    if lib.blood_thread_enter():
        raise RuntimeError("Blood thread registration failed")
    try:
        while policy.status is None:
            result = run(regs, len(regs), data, size, perms, size, image.base, budget - retired)
            status, steps = result >> 32, result & 0xffffffff
            retired += steps
            trap = lib.blood_last_trap_code()
            if status != 6 or not steps or retired > budget or trap:
                pc = regs[32]
                off = pc - image.base
                word = int.from_bytes(image.data[off:off + 4], "little") if 0 <= off <= size - 4 else 0
                raise RuntimeError(f"Blood stopped status={status} pc={pc:#x} word={word:#010x} "
                                   f"retired={retired} calls={policy.calls} trap={trap}")
            if image.read(regs[32] - 4, 4) != b"\x01\x00\x00\xd4":
                raise RuntimeError("only Linux SVC #0 is supported")
            if regs[106] != retired:
                raise RuntimeError("retirement counter mismatch")
            if observe:
                observe(retired, regs, image)
            regs[0] = policy.syscall(image, regs)
    finally:
        lib.blood_thread_leave()
    return policy, retired


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("usage: host.py arm64.so hello.elf [guest arguments ...]")
    path = Path(sys.argv[2])
    image = load(path.read_bytes(), [path.name, *sys.argv[3:]], "/")
    policy, retired = execute(c.CDLL(str(Path(sys.argv[1]).resolve())), image)
    sys.stdout.buffer.write(policy.stdout)
    print(f"Blood retired={retired} calls={policy.calls} exit={policy.status}", file=sys.stderr)
    sys.exit(policy.status)

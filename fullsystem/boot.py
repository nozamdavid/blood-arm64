"""Load a raw Linux Image and relay PL011 bytes to a terminal or pipeline."""
import argparse
import ctypes as C
from collections import deque
from pathlib import Path
import os
import select
import struct
import sys
import termios
import time
import tty

OUT = Path(os.getenv("BOARD_DIR", Path(__file__).resolve().parents[1] / "build/fullsystem"))
MIB = 1 << 20
PROMPT = b"blood-arm64 # "


HEADER = struct.Struct("<8s6I")
RAM = C.c_uint8 * (128 * MIB)


def save_snapshot(path, s, ram, rx, powered_off):
    with path.open("wb") as file:
        file.write(HEADER.pack(b"BLDARM64", 1, len(s), len(ram), len(rx), int(powered_off), 0))
        file.write(s)
        file.write(ram)
        file.write(bytes(rx))


def read_snapshot(path, cpus):
    with path.open("rb") as file:
        data = file.read(HEADER.size)
        if len(data) != HEADER.size:
            raise ValueError("truncated board snapshot")
        magic, version, slots, size, queued, flags, tail = HEADER.unpack(data)
        if (magic != b"BLDARM64" or version != 1 or slots not in (768, 1856)
                or size != C.sizeof(RAM) or flags > 1 or tail > 3
                or path.stat().st_size != HEADER.size + slots * 8 + size + queued + tail):
            raise ValueError("invalid or device-backed board snapshot")
        if cpus and cpus != (2 if slots == 1856 else 1):
            raise ValueError("snapshot CPU count mismatch")
        s = (C.c_uint64 * slots)()
        ram = RAM()
        if file.readinto(s) != slots * 8 or file.readinto(ram) != size:
            raise ValueError("truncated board snapshot")
        if slots == 1856 and (s[1792] != 2 or s[1793] or s[1794] > 1
                              or s[1795] > s[1794] or s[1798] > 1024):
            raise ValueError("invalid scheduler state")
        return s, ram, deque(file.read(queued)), bool(flags), file.read(tail)


def load_library():
    lib = C.CDLL(str(OUT / "board.so"))
    lib.blood_thread_leave.restype = None
    lib.blood_last_trap_msg.restype = C.c_char_p
    lib.board_run.argtypes = [C.POINTER(C.c_uint64), C.c_size_t, C.POINTER(C.c_uint8),
                              C.c_size_t, C.c_uint32]
    lib.board_run.restype = C.c_uint32
    return lib


def boot(cpus, dtb, offset, image, initramfs):
    if cpus not in (1, 2) or not 2 < offset < 112:
        raise ValueError("invalid CPU count or initramfs offset")
    state = (C.c_uint64 * (1856 if cpus == 2 else 768))()
    if cpus == 2:
        state[1792] = 2
    dtb = dtb or ("smp.dtb" if cpus == 2 else "board.dtb")
    ram = RAM()
    for start, end, name in [(2, offset, image), (offset, 112, initramfs), (112, 114, dtb)]:
        data = (OUT / name).read_bytes()
        if not 0 < len(data) <= (end - start) * MIB:
            raise ValueError(f"invalid {name} size")
        if start == 2 and data[56:60] == b"ARMd" and int.from_bytes(data[16:24], "little") > (end - start) * MIB:
            raise ValueError("kernel memory overlaps initramfs")
        C.memmove(C.addressof(ram) + start * MIB, data, len(data))
    state[0], state[32], state[110] = 0x47000000, 0x40200000, 0x3c5
    return state, ram, deque(), False, b""


def next_line(rx):
    line = sys.stdin.buffer.readline()
    if not line:
        return False
    rx.extend(line.rstrip(b"\r\n") + b"\r")
    return True


def run(lib, s, ram, rx, terminal, restored, steps):
    guard = int(os.getenv("LIMIT", str(2**63 if terminal else 600_000_000)))
    limit = s[106] + (steps if steps is not None else guard)
    s[173] = int(terminal)
    recent = bytearray()
    has_prompt = restored
    if restored and not terminal and steps is None and not rx and not s[171]:
        if not next_line(rx):
            return False
    while s[106] < limit:
        if rx and not s[171]:
            s[171] = rx.popleft() + 1
        budget = min(512 if rx else 250_000, limit - s[106])
        status = lib.board_run(s, len(s), ram, len(ram), budget)
        if lib.blood_last_trap_code():
            raise RuntimeError(lib.blood_last_trap_msg())
        if status == 1:
            ch = bytes([s[172] - 1])
            s[172] = 0
            sys.stdout.buffer.write(ch)
            sys.stdout.flush()
            recent.extend(ch)
            del recent[:-len(PROMPT)]
            if recent == PROMPT:
                has_prompt = True
                if not terminal and steps is None and not next_line(rx):
                    return False
        elif status == 3:
            print("PSCI poweroff/reset", file=sys.stderr)
            return True
        elif status not in (0, 8):
            cpu = s[1799] if len(s) == 1856 else 0
            bank = s[cpu * 1024:cpu * 1024 + 151]
            raise RuntimeError(f"stop={status} cpu={cpu} pc={bank[32]:#x} word={bank[150]:#010x} "
                               f"lr={bank[30]:#x} esr={bank[121]:#x} far={bank[122]:#x} elr={bank[119]:#x}")
        if terminal and has_prompt and not rx:
            if select.select([sys.stdin], [], [], s[174] / 50_000_000)[0]:
                data = os.read(sys.stdin.fileno(), 4096)
                if not data or b"\x1d" in data:  # Ctrl-]
                    return False
                rx.extend(data)
    if steps is not None:
        return False
    raise RuntimeError(f"cycle budget reached at pc={s[32]:#x}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cpus", type=int, choices=(1, 2))
    parser.add_argument("--dtb")
    parser.add_argument("--image", default="Image")
    parser.add_argument("--initramfs", default="initramfs.cpio")
    parser.add_argument("--initrd-offset-mib", type=int, default=96)
    parser.add_argument("--save", type=Path, help="save a snapshot at EOF, Ctrl-], shutdown or --steps")
    parser.add_argument("--restore", type=Path, help="resume a trusted local snapshot")
    parser.add_argument("--steps", type=int, help="run a fixed number of iterations without reading stdin")
    args = parser.parse_args()
    if args.steps is not None and args.steps < 0:
        parser.error("--steps must be nonnegative")
    if sys.byteorder != "little":
        parser.error("this host requires little-endian slot storage")
    lib = load_library()
    if args.restore:
        state, ram, rx, powered_off, tail = read_snapshot(args.restore, args.cpus)
        # Native serial output is raw bytes. Flush any UTF-8 prefix held by the JS decoder.
        sys.stdout.buffer.write(tail)
    else:
        state, ram, rx, powered_off, _ = boot(args.cpus or 1, args.dtb, args.initrd_offset_mib, args.image, args.initramfs)
    terminal = args.steps is None and sys.stdin.isatty() and sys.stdout.isatty()
    old = termios.tcgetattr(sys.stdin) if terminal else None
    if lib.blood_thread_enter():
        raise RuntimeError("thread registration failed")
    start = time.monotonic()
    try:
        if terminal:
            tty.setraw(sys.stdin)
        if not powered_off:
            powered_off = run(lib, state, ram, rx, terminal, bool(args.restore), args.steps)
        if args.save:
            save_snapshot(args.save, state, ram, rx, powered_off)
    finally:
        if terminal:
            termios.tcsetattr(sys.stdin, termios.TCSADRAIN, old)
        lib.blood_thread_leave()
        if len(state) == 1856:
            for i in range(2):
                base = 1800 + 4 * i
                cycles, user, irq, svc = state[base:base+4]
                print(f"cpu{i} cycles={cycles} el0={user} irq={irq} svc={svc} "
                      f"pc={state[1024*i+32]:#x} lr={state[1024*i+30]:#x}", file=sys.stderr)
        print(f"{state[106]:,} cycles in {time.monotonic()-start:.2f}s "
              f"irq={state[155]} el0={state[156]} svc={state[153]}", file=sys.stderr)


if __name__ == "__main__":
    main()

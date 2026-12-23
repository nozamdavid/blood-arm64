"""Load a raw Linux Image and relay PL011 bytes to a terminal or pipeline."""
import ctypes as C
from collections import deque
from pathlib import Path
import os
import select
import sys
import termios
import time
import tty

OUT = Path(__file__).resolve().parents[1] / "build/fullsystem"
MIB = 1 << 20
PROMPT = b"blood-arm64 # "


def load():
    lib = C.CDLL(str(OUT / "board.so"))
    lib.blood_thread_leave.restype = None
    lib.blood_last_trap_msg.restype = C.c_char_p
    lib.board_run.argtypes = [C.POINTER(C.c_uint64), C.c_size_t, C.POINTER(C.c_uint8),
                              C.c_size_t, C.c_uint32]
    lib.board_run.restype = C.c_uint32
    state = (C.c_uint64 * 768)()
    ram = (C.c_uint8 * (128 * MIB))()
    for start, end, name in [(2, 96, "Image"), (96, 112, "initramfs.cpio"), (112, 114, "board.dtb")]:
        data = (OUT / name).read_bytes()
        if not 0 < len(data) <= (end - start) * MIB:
            raise ValueError(f"invalid {name} size")
        C.memmove(C.addressof(ram) + start * MIB, data, len(data))
    state[0], state[32], state[110] = 0x47000000, 0x40200000, 0x3c5
    return lib, state, ram


def run(lib, s, ram, terminal):
    limit = int(os.getenv("LIMIT", str(2**63 if terminal else 600_000_000)))
    s[173] = int(terminal)
    rx = deque()
    recent = bytearray()
    has_prompt = False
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
                if not terminal:
                    line = sys.stdin.buffer.readline()
                    if not line:
                        return
                    rx.extend(line.rstrip(b"\r\n") + b"\r")
        elif status == 3:
            print("PSCI poweroff/reset", file=sys.stderr)
            return
        elif status not in (0, 8):
            raise RuntimeError(f"stop={status} pc={s[32]:#x} word={s[150]:#010x} lr={s[30]:#x} "
                               f"esr={s[121]:#x} far={s[122]:#x} elr={s[119]:#x}")
        if terminal and has_prompt and not rx:
            if select.select([sys.stdin], [], [], s[174] / 50_000_000)[0]:
                data = os.read(sys.stdin.fileno(), 4096)
                if not data or b"\x1d" in data:  # Ctrl-]
                    return
                rx.extend(data)
    raise RuntimeError(f"cycle budget reached at pc={s[32]:#x}")


def main():
    lib, state, ram = load()
    terminal = sys.stdin.isatty() and sys.stdout.isatty()
    old = termios.tcgetattr(sys.stdin) if terminal else None
    if lib.blood_thread_enter():
        raise RuntimeError("thread registration failed")
    start = time.monotonic()
    try:
        if terminal:
            tty.setraw(sys.stdin)
        run(lib, state, ram, terminal)
    finally:
        if terminal:
            termios.tcsetattr(sys.stdin, termios.TCSADRAIN, old)
        lib.blood_thread_leave()
        print(f"{state[106]:,} cycles in {time.monotonic()-start:.2f}s "
              f"irq={state[155]} el0={state[156]} svc={state[153]}", file=sys.stderr)


if __name__ == "__main__":
    main()

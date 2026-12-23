"""Feed a deterministic multi-step Unicorn reference trace to the Wasm tests."""

import json
from pathlib import Path
from random import Random
import struct
import subprocess

from unicorn import UC_ARCH_ARM64, UC_HOOK_CODE, UC_MODE_ARM, Uc, arm64_const

HERE = Path(__file__).resolve().parent
BASE = 0x10000
DATA = 0x20000
NAMES = [f"X{i}" for i in range(31)] + ["SP", "PC", "NZCV"]
REGS = [getattr(arm64_const, "UC_ARM64_REG_" + name) for name in NAMES]

# In-place rolling sum. The last two instructions use the final input and
# accumulator to exercise W-register truncation and the zero register.
CODE = struct.pack(
    "<8I",
    0xF9400003,  # loop: ldr x3, [x0]
    0x8B020462,  #       add x2, x3, x2, lsl #1
    0xF9000002,  #       str x2, [x0]
    0x91002000,  #       add x0, x0, #8
    0xF1000421,  #       subs x1, x1, #1
    0x54FFFF61,  #       b.ne loop
    0x6B430C44,  #       subs w4, w2, w3, lsr #3
    0x8B8407E5,  #       add x5, xzr, x4, asr #1
)


def trace(count):
    rng = Random(92187 + count)
    cpu = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    cpu.mem_map(BASE, 4096)
    cpu.mem_map(DATA, 4096)
    cpu.mem_write(BASE, CODE)
    values = [rng.getrandbits(64) for _ in range(count)]
    cpu.mem_write(DATA, struct.pack(f"<{count}Q", *values))
    initial = [rng.getrandbits(64) for _ in REGS]
    initial[0:2] = [DATA, count]
    initial[32] = BASE
    initial[33] &= 0xF0000000
    for reg, value in zip(REGS, initial):
        cpu.reg_write(reg, value)

    frames = []

    def record(*_):
        # Hex strings preserve every bit across JSON and JavaScript.
        frames.append({
            "cpu": [hex(cpu.reg_read(reg)) for reg in REGS],
            "data": cpu.mem_read(DATA, 8 * count).hex(),
        })

    cpu.hook_add(UC_HOOK_CODE, record)
    cpu.emu_start(BASE, BASE + len(CODE), count=6 * count + 3)
    record()
    if len(frames) != 6 * count + 3 or cpu.reg_read(REGS[32]) != BASE + len(CODE):
        raise AssertionError("guest did not reach its expected exit")

    # Check the result independently of both instruction engines.
    acc = initial[2]
    for i, value in enumerate(values):
        acc = (2 * acc + value) % (1 << 64)
        if cpu.mem_read(DATA + 8 * i, 8) != struct.pack("<Q", acc):
            raise AssertionError(f"unexpected rolling sum at index {i}")
    return frames


if __name__ == "__main__":
    vectors = {
        "base": BASE,
        "data": DATA,
        "code": CODE.hex(),
        "runs": [trace(n) for n in (1, 2, 3, 7, 17, 31, 64)],
    }
    subprocess.run(
        ["node", HERE / "wasm_trace.mjs"], input=json.dumps(vectors), text=True, check=True
    )

"""Cross-check static-musl execution against Unicorn at each syscall boundary."""

import ctypes as c
from hashlib import sha256
from pathlib import Path
import sys

from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM, UC_HOOK_INTR, UC_HOOK_CODE
from unicorn import arm64_const as arm

from host import load, execute, Policy, MAX_STEPS, PAGE

REGS = [getattr(arm, "UC_ARM64_REG_" + name) for name in (
    [f"X{i}" for i in range(31)] + ["SP", "PC", "NZCV"] +
    [f"Q{i}" for i in range(32)] + ["FPCR", "FPSR", "TPIDR_EL0"]
)]


def reference(image, observe):
    vm = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    vm.mem_map(image.base, len(image.data))
    vm.mem_write(image.base, bytes(image.data))
    for pos in range(0, len(image.data), PAGE):
        vm.mem_protect(image.base + pos, PAGE, image.perms[pos])
    vm.reg_write(arm.UC_ARM64_REG_SP, image.sp)
    vm.reg_write(arm.UC_ARM64_REG_NZCV, 0)
    policy = Policy()
    retired = 0

    def trace(cpu, pc, width, _):
        nonlocal retired
        retired += 1

    def interrupt(cpu, trap, _):
        if trap != 2:
            raise RuntimeError(f"Unicorn exception {trap}")
        regs = [cpu.reg_read(reg) for reg in REGS]
        image.data[:] = cpu.mem_read(image.base, len(image.data))
        observe(retired, regs, image)
        result = policy.syscall(image, regs)
        if policy.status is not None:
            cpu.emu_stop()
        else:
            cpu.reg_write(arm.UC_ARM64_REG_X0, result)

    vm.hook_add(UC_HOOK_CODE, trace)
    vm.hook_add(UC_HOOK_INTR, interrupt)
    vm.emu_start(image.entry, 0, count=MAX_STEPS)
    if policy.status is None:
        raise RuntimeError("Unicorn did not exit")
    return policy, retired


def check(lib, elf, args, home):
    expected = []

    def record(retired, regs, image):
        expected.append((retired, regs, sha256(image.data).digest()))

    oracle, count = reference(load(elf, args, home), record)
    print(f"Unicorn: retired={count} calls={oracle.calls} exit={oracle.status}", flush=True)

    def verify(retired, regs, image):
        target, values, digest = expected.pop(0)
        if retired != target:
            raise AssertionError(f"retired {retired} vs {target}")
        vectors = [regs[i] | (regs[i + 1] << 64) for i in range(34, 98, 2)]
        actual = list(regs[:34]) + vectors + list(regs[98:101])
        for i, (got, want) in enumerate(zip(actual, values, strict=True)):
            if got != want:
                raise AssertionError(f"after {retired} words, reg {i}: {got:#x} vs {want:#x}")
        if sha256(image.data).digest() != digest:
            raise AssertionError(f"memory differs after {retired} words")

    result, steps = execute(lib, load(elf, args, home), observe=verify)
    if (expected or count != steps or result.calls != oracle.calls or result.stdout != oracle.stdout
            or result.status != oracle.status or result.status != 42):
        raise AssertionError("guest result mismatch")
    print(f"Blood matched all {len(result.calls)} syscall boundaries and stdout")


if __name__ == "__main__":
    elf = Path(sys.argv[2]).read_bytes()
    lib = c.CDLL(str(Path(sys.argv[1]).resolve()))
    check(lib, elf, ["hello.elf", "from-blood"], "/")
    check(lib, elf, ["hello.elf", "second", "run"], "/guest")

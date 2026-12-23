"""Execute unkernel's A64 self-tests on the standalone native Blood CPU."""
import ctypes as c
from pathlib import Path
import sys

from host import PAGE, MASK, MAX_IMAGE, Policy, execute, load


class GuestTests(Policy):
    """Provide one anonymous guest code page for the instruction trampolines."""

    max_steps = 500_000_000

    def __init__(self, image):
        super().__init__()
        # Extend the byte arrays before ctypes takes their addresses. Leave
        # an inaccessible page between the end of the stack and test code.
        end = image.base + len(image.data)
        if len(image.data) + 2 * PAGE > MAX_IMAGE or end + 2 * PAGE > MASK:
            raise ValueError("no room for guest code")
        image.data.extend(bytes(2 * PAGE))
        image.perms.extend(bytes(2 * PAGE))
        self.page = end + PAGE
        self.mapped = False

    def syscall(self, image, regs):
        nr = regs[8]
        if nr == 222 and not self.mapped and list(regs[:6]) == [0, PAGE, 7, 0x22, MASK, 0]:
            self.calls.append(nr)
            image.data[-PAGE:] = bytes(PAGE)
            image.perms[-PAGE:] = bytes([7]) * PAGE
            self.mapped = True
            return self.page
        if nr == 215 and self.mapped and list(regs[:2]) == [self.page, PAGE]:
            self.calls.append(nr)
            image.perms[-PAGE:] = bytes(PAGE)
            self.mapped = False
            return 0
        return super().syscall(image, regs)


def run(lib, path):
    image = load(path.read_bytes(), [path.name], "/")
    policy = GuestTests(image)
    result, retired = execute(lib, image, policy.max_steps, policy=policy)
    path.with_suffix(".blood").write_bytes(result.stdout)
    print(f"{path.stem}: Blood retired={retired:,} syscalls={len(result.calls)} exit={result.status}", flush=True)
    if result.status:
        raise RuntimeError(f"guest {path} failed")


if __name__ == "__main__":
    library = c.CDLL(str(Path(sys.argv[1]).resolve()))
    for arg in sys.argv[2:]:
        run(library, Path(arg))

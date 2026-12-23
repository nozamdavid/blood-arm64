"""Rejection checks using the generated ELF and native Blood library."""

import ctypes as c
from pathlib import Path
from struct import pack
import unittest

from host import ELF, MASK, PH, PAGE, Policy, execute, load
from suite import GuestTests

OUT = Path(__file__).resolve().parents[1] / "build" / "standalone"


class HostChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.elf = (OUT / "hello.elf").read_bytes()
        cls.lib = c.CDLL(str(OUT / "arm64.so"))

    def setUp(self):
        self.image = load(self.elf, ["hello.elf"], "/")

    def test_bad_image(self):
        with self.assertRaises(ValueError):
            load(self.elf[:64], ["bad"], "/")
        modified = bytearray(self.elf)
        offset = ELF.unpack_from(modified)[5]
        hdr = list(PH.unpack_from(modified, offset))
        hdr[0] = 3  # PT_INTERP
        PH.pack_into(modified, offset, *hdr)
        with self.assertRaises(ValueError):
            load(modified, ["bad"], "/")

    def test_stack_and_guard(self):
        self.assertEqual(self.image.sp % 16, 0)
        self.assertEqual(self.image.read(self.image.sp, 8), pack("<Q", 1))
        guard = self.image.base + self.image.perms.rindex(0)
        with self.assertRaises(ValueError):
            self.image.read(guard, 2)

    def test_bad_iovec(self):
        policy = Policy()
        # The second span straddles the end of guest memory.
        end = self.image.base + len(self.image.data)
        self.image.data[-PAGE:-PAGE+32] = pack("<QQQQ", self.image.sp, 8, end-1, 2)
        with self.assertRaises(ValueError):
            policy.syscall(self.image, [1, end-PAGE, 2, 0, 0, 0, 0, 0, 66])
        self.assertEqual(policy.stdout, b"")

    def test_no_forwarding(self):
        with self.assertRaisesRegex(RuntimeError, "unhandled syscall"):
            Policy().syscall(self.image, [0] * 8 + [56])  # openat

    def test_guest_code_page(self):
        image = self.image
        policy = GuestTests(image)
        args = [0, PAGE, 7, 0x22, MASK, 0, 0, 0, 222]
        with self.assertRaises(RuntimeError):
            policy.syscall(image, [0, PAGE * 2, *args[2:]])
        addr = policy.syscall(image, args)
        self.assertEqual(image.perms[-PAGE:], bytes([7]) * PAGE)
        with self.assertRaises(RuntimeError):
            policy.syscall(image, args)
        image.data[-1] = 9
        self.assertEqual(policy.syscall(image, [addr, PAGE, 0, 0, 0, 0, 0, 0, 215]), 0)
        with self.assertRaises(ValueError):
            image.read(addr, 1)
        self.assertEqual(policy.syscall(image, args), addr)
        self.assertEqual(image.read(addr, PAGE), bytes(PAGE))

    def test_budget(self):
        with self.assertRaisesRegex(RuntimeError, "status=0 .*retired=1 "):
            execute(self.lib, self.image, budget=1)

    def test_undefined_instruction(self):
        start = self.image.entry - self.image.base
        self.image.data[start:start+4] = bytes(4)
        with self.assertRaisesRegex(RuntimeError, "status=1 .*retired=0 "):
            execute(self.lib, self.image)


if __name__ == "__main__":
    unittest.main()

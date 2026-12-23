#!/usr/bin/env python3
"""Exercise the native Blood board through its exported board_run ABI."""

import argparse
import ctypes as C
from pathlib import Path
import struct
import unittest


RAM = 0x40000000
SIZE = 0x8000000
PAGE = 4096
SP, PC, NZCV, EXCLUSIVE = 31, 32, 33, 102
PS, SP0, SP1, SCTLR, TCR, TTBR0, TTBR1 = range(110, 117)
VBAR, ELR, SPSR, ESR, FAR = range(118, 123)
CNTKCTL, TIME, VIRTUAL_TIMER = 127, 136, 139
NOP, ERET = 0xD503201F, 0xD69F03E0
ROOT_LEVELS = ((0, range(16, 25)), (1, range(25, 34)), (2, range(34, 40)))
DIRTY_LIMIT = 0x20000


class Board(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.lib = C.CDLL(str(cls.library))
        cls.lib.board_run.argtypes = (
            C.POINTER(C.c_uint64), C.c_size_t, C.POINTER(C.c_uint8), C.c_size_t, C.c_uint32
        )
        cls.lib.board_run.restype = C.c_uint32
        cls.lib.blood_last_trap_msg.restype = C.c_char_p
        if cls.lib.blood_thread_enter():
            raise RuntimeError("Blood thread registration failed")
        cls.addClassCleanup(cls.lib.blood_thread_leave)
        cls.ram = (C.c_uint8 * SIZE)()
        # Both exported layouts use the same CPU0 fields and reject other lengths.
        for cls.slots in (1856, 768):
            probe = (C.c_uint64 * cls.slots)()
            if cls.lib.board_run(probe, cls.slots, cls.ram, SIZE, 0) == 0:
                break
        else:
            raise RuntimeError("unrecognized board state layout")

    def setUp(self):
        self.reset()

    def reset(self):
        C.memset(self.ram, 0, DIRTY_LIMIT)
        self.s = (C.c_uint64 * self.slots)()
        self.s[PC], self.s[VBAR], self.s[PS] = RAM, RAM + PAGE, 0x3C5

    def word(self, offset, opcode):
        struct.pack_into("<I", self.ram, offset, opcode)

    def quad(self, offset, value):
        struct.pack_into("<Q", self.ram, offset, value)

    def step(self, cycles=1):
        status = self.lib.board_run(self.s, self.slots, self.ram, SIZE, cycles)
        self.assertFalse(self.lib.blood_last_trap_code(), self.lib.blood_last_trap_msg())
        self.assertEqual(status, 0, f"PC={self.s[PC]:#x} ESR={self.s[ESR]:#x}")

    def test_timer_traps_and_permission_changes(self):
        self.s[PS], self.s[SP], self.s[SP1] = 0, 0x5550, 0x8880
        self.s[NZCV], self.s[EXCLUSIVE] = 0xA0000000, 8
        self.s[TIME], self.s[5] = 40, 0xBEEF
        self.word(0, 0xD53BE045)  # MRS X5, CNTVCT_EL0
        self.word(PAGE + 0x400, ERET)
        self.step()
        self.assertEqual(self.s[5], 0xBEEF)
        self.assertEqual(
            (self.s[PC], self.s[ELR], self.s[SPSR], self.s[SP0], self.s[SP], self.s[EXCLUSIVE]),
            (RAM + PAGE + 0x400, RAM, 0xA0000000, 0x5550, 0x8880, 0),
        )
        # EC=0x18, IL=1, {op0, op2, op1, CRn, Rt, CRm, direction} = {3, 2, 3, 14, 5, 0, 1}.
        self.assertEqual(self.s[ESR], 0x6234F8A1)
        self.s[CNTKCTL] = 2
        self.step(2)
        self.assertEqual((self.s[PC], self.s[5], self.s[NZCV], self.s[PS], self.s[SP]),
                         (RAM + 4, 43, 0xA0000000, 0, 0x5550))
        self.word(4, 0xD53BE000)  # MRS X0, CNTFRQ_EL0
        self.step()
        self.assertEqual(self.s[0], 50_000_000)
        self.word(8, 0xD53BE024)  # MRS X4, CNTPCT_EL0
        self.step()
        self.assertEqual(self.s[ESR], 0x6232F881)

    def test_timer_access_does_not_inherit_counter_permission(self):
        self.s[PS], self.s[CNTKCTL], self.s[6] = 0, 2, 0x1234
        self.word(0, 0xD51BE346)  # MSR CNTV_CVAL_EL0, X6
        self.word(4, 0xD53BE347)  # MRS X7, CNTV_CVAL_EL0
        self.word(PAGE + 0x400, ERET)
        self.step()
        self.assertEqual(self.s[VIRTUAL_TIMER + 1], 0)
        self.assertEqual(self.s[ESR], 0x6234F8C6)
        self.s[CNTKCTL] = 1 << 8
        self.step(3)
        self.assertEqual((self.s[PC], self.s[7], self.s[VIRTUAL_TIMER + 1]),
                         (RAM + 8, 0x1234, 0x1234))

    def test_cache_permission_and_set_way(self):
        self.s[PS], self.s[1] = 0, RAM + 2 * PAGE + 15
        self.word(0, 0xD53B00E0)  # MRS X0, DCZID_EL0
        self.word(4, 0xD50B7421)  # DC ZVA, X1
        self.word(8, 0xD53B0022)  # MRS X2, CTR_EL0
        self.word(12, 0xD50B7521)  # IC IVAU, X1
        self.word(PAGE + 0x400, ERET)
        self.ram[2 * PAGE - 1:2 * PAGE + 65] = b"\xAB" * 66
        self.step(2)
        self.assertEqual((self.s[0], self.s[ESR], self.s[ELR]), (0x14, 0x6212DC28, RAM + 4))
        self.assertEqual(bytes(self.ram[2 * PAGE:2 * PAGE + 64]), b"\xAB" * 64)
        self.s[SCTLR] = 1 << 14
        self.step(3)
        self.assertEqual(bytes(self.ram[2 * PAGE - 1:2 * PAGE + 65]), b"\xAB" + bytes(64) + b"\xAB")
        self.assertEqual(self.s[ESR], 0x6232C041)
        self.s[SCTLR] |= 1 << 15
        self.step(3)
        self.assertEqual(self.s[2], 0x84448004)
        self.assertEqual(self.s[ESR], 0x6212DC2A)
        self.s[SCTLR] |= 1 << 26
        self.step(2)
        self.assertEqual(self.s[PC], RAM + 16)

        for addr, opcode in enumerate((0xD5087640, 0xD5087A40, 0xD5087E40), 4):
            self.word(addr * 4, opcode)
        self.s[PS] = 5
        self.step(3)
        self.assertEqual(self.s[PC], RAM + 28)
        self.s[PC], self.s[PS] = RAM + 16, 0
        self.step()
        self.assertEqual((self.s[ESR], self.s[ELR]), (0x02000000, RAM + 16))

    def map_pc(self, size, start, upper, last_index=False):
        """Set nonzero walk indices, with distinct tables and code pages."""
        va = 0x103050708018 & ((1 << (64 - size)) - 1)
        if last_index:
            va |= 511 << 12
        if upper:
            va |= (1 << 64) - (1 << (64 - size))
        self.s[PC], self.s[SCTLR] = va, 1
        self.s[TCR] = size | (size << 16) | (2 << 30)
        self.s[TTBR1 if upper else TTBR0] = RAM
        descriptors = []
        for relative, level in enumerate(range(start, 4)):
            shift = (39, 30, 21, 12)[level]
            mask = (1 << (64 - size - shift)) - 1 if level == start else 511
            offset = relative * PAGE + ((va >> shift) & mask) * 8
            self.quad(offset, RAM + (relative + 1) * PAGE + 3 if level < 3 else RAM + 0x8403)
            descriptors.append(offset)
        self.word(0x8000 + va % PAGE, NOP)
        return va, descriptors

    def test_walk_start_levels_and_root_selection(self):
        for start, sizes in ROOT_LEVELS:
            for size in sizes:
                for upper in (False, True):
                    with self.subTest(size=size, upper=upper):
                        self.reset()
                        va, _ = self.map_pc(size, start, upper)
                        self.step()
                        self.assertEqual(self.s[PC], va + 4)

    def test_instruction_abort_at_each_walk_level(self):
        for level in range(4):
            for ps, vector, ec in ((0, 0x400, 0x20), (4, 0, 0x21), (5, 0x200, 0x21)):
                with self.subTest(level=level, ps=ps):
                    self.reset()
                    va, descriptors = self.map_pc(16, 0, False)
                    self.quad(descriptors[level], 0)
                    self.s[PS] = ps
                    self.step()
                    self.assertEqual(
                        (self.s[ESR], self.s[FAR], self.s[ELR], self.s[PC]),
                        ((ec << 26) | 0x02000000 | (4 + level), va, va, RAM + PAGE + vector),
                    )

    def test_descriptor_on_last_ram_page_and_outside_ram(self):
        va, descriptors = self.map_pc(16, 0, False, last_index=True)
        last_entry = SIZE - 8
        self.quad(last_entry, RAM + 0x8403)
        self.addCleanup(self.quad, last_entry, 0)
        self.quad(descriptors[-2], RAM + SIZE - PAGE + 3)
        self.step()
        self.assertEqual(self.s[PC], va + 4)
        self.reset()
        va, descriptors = self.map_pc(16, 0, False)
        self.quad(descriptors[-2], RAM + SIZE + 3)
        self.step()
        self.assertEqual((self.s[ESR], self.s[FAR]), (0x86000007, va))

    def test_second_page_store_fault_and_eret_retry(self):
        self.s[PC], self.s[VBAR], self.s[SCTLR] = 0x100, 0x4000, 1
        self.s[TCR], self.s[TTBR0] = 16, RAM
        for i in range(3):
            self.quad(i * PAGE, RAM + (i + 1) * PAGE + 3)
        leaf = 3 * PAGE
        self.quad(leaf, RAM + 0x8403)
        self.quad(leaf + 8, RAM + 0xA483)  # Second page read-only.
        self.quad(leaf + 4 * 8, RAM + 0xC403)
        self.word(0x8100, 0xA8810440)  # STP X0, X1, [X2], #16
        self.word(0xC200, 0xD508871F)  # TLBI VMALLE1
        self.word(0xC204, ERET)
        self.s[0], self.s[1], self.s[2] = 42, 43, 0xFF8
        self.step()
        self.assertEqual((self.s[PC], self.s[ELR], self.s[ESR], self.s[FAR], self.s[2]),
                         (0x4200, 0x100, 0x9600004F, 0x1000, 0xFF8))
        self.assertEqual(struct.unpack_from("<Q", self.ram, 0x8FF8)[0], 0)
        self.assertEqual(struct.unpack_from("<Q", self.ram, 0xA000)[0], 0)
        self.quad(leaf + 8, RAM + 0xA403)
        self.step(3)
        self.assertEqual((self.s[PC], self.s[2]), (0x104, 0x1008))
        self.assertEqual(struct.unpack_from("<Q", self.ram, 0x8FF8)[0], 42)
        self.assertEqual(struct.unpack_from("<Q", self.ram, 0xA000)[0], 43)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path, help="path to the compiled native board.so")
    Board.library = parser.parse_args().board.resolve()
    unittest.main(argv=[__file__], verbosity=2)

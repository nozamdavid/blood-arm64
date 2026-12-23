# EL0 bridge ABI

The expanded exports use **110 u64 slots (880 bytes)**. Each takes the same
arguments as its 34-slot counterpart. Lengths count elements. Memory and
permissions are separate byte arrays. Use disjoint aligned buffers.

| Slots | Contents |
| --- | --- |
| 0–30, 31, 32, 33 | X0–X30, SP, PC, NZCV (bits 31–28) |
| 34–97 | V0 through V31, low u64 then high u64 for each |
| 98, 99, 100 | FPCR, FPSR (u32 values), TPIDR_EL0 |
| 101 | Enabled features in kwemu bit order, 0xff for a406e9d, 0x3ff for 8c60aa6, 0 for baseline |
| 102–105 | Exclusive size in bytes (0 means none), address, low value, high value |
| 106 | Instructions retired before this call, incremented on retirement |
| 107 | Profile flags. 0 for a406e9d, 1 for 8c60aa6 (instruction TBI0 and LDAPR). Bit 1 separately enables data TBI0. |
| 108–109 | Reserved. Initialize to zero. |

- `arm64_step_full(slots, 110, word)` takes one numeric u32 without memory.
- `arm64_tick_full(slots, 110, data, len, perms, len, base)` fetches one word.
- `arm64_run_full(slots, 110, data, len, perms, len, base, budget)` uses a u32
  budget. The u64 result contains status in the high 32 bits and retired
  count in the low 32 bits. Base is u64. Ordinary unaligned transfers are
  allowed. Fetch and atomics enforce alignment.

Status 0 retired normally or exhausted the budget, 1 unsupported, 2 invalid
frame/map, 3 alignment, 4 bounds, 5 permission, 6 SVC (retired, PC advanced),
7 BRK (unretired). Only statuses 0 and 6 retire the current word. For native
calls check the runtime trap record before committing any output.

A hybrid host retaining its own MMU and trap handling should dispatch memory,
system, hints/barriers and exception words through kwemu. In particular keep
kwemu's counter, reservation and SVC handling authoritative. For pure register
operations, pass the actual ISA mask and all vector and FP state, commit only
on status 0, and otherwise fall back on the original frame. The 34-slot bridge
continues to reject instructions that need state it cannot transport.

## Selecting a profile

| Reference | Slot 101 | Slot 107 |
| --- | ---: | ---: |
| a406e9d | 0xff | 0 |
| 8c60aa6 | 0x3ff | 1 |

Feature bits 0 through 9 are AES, PMULL, SHA1, SHA2, CRC32, LSE, SHA512,
SHA3, JSCVT and ASIMDDP. The profile flags are independent of this mask.
For example, slot 107 set to 1 enables LDAPR even with slot 101 set to 0.
Unknown profile bits are invalid. Treat the two reserved slots as read-only.

Instruction TBI0 ignores bits 63–56 for the entry PC and BR, BLR and RET
targets when bit 55 is clear. The CPU uses the translated entry for link
values. On a rejected or faulting word or BRK, Blood preserves the supplied
PC, including its tag. kwemu 8c60aa6 canonicalizes the entry before its
run loop, so pass a canonical entry to compare those exits exactly.

Both reference versions retain data address tags. For a separate flat-memory
host that wants data TBI0, set bit 1 in slot 107. This translates data,
cache and atomic addresses under the same bit-55 rule and records translated
exclusive addresses. Address calculations and base writeback keep the original
tagged register value as their input. This flag does not enable memory tagging
or check allocation tags.

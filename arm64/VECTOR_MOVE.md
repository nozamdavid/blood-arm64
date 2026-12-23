# AdvSIMD moves and structure transfers

The standalone implementation covers kwemu's EL0
[simd_move](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/src/a64/simd_move.zig)
and [simd_ldst](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/src/a64/simd_ldst.zig)
families. The 34-slot bridge rejects them because it cannot transport vector
state. Use `Cpu.el0()` or the [full bridge](../example/ABI.md).
A successful instruction advances PC by four and counts one retirement in
EL0 mode. NZCV, FPCR, FPSR and all fields outside the specified destinations
are preserved.

## Register operations

[vector_move.blood](vector_move.blood) uses low-to-high integer lanes,
including for vector FMOV immediate. Source/destination aliases read the
old operands. A 64-bit vector write clears the upper half.

| Family | Semantics |
| --- | --- |
| DUP, INS, SMOV, UMOV | Duplicate a general register or selected element, extract a scalar DUP with higher bits cleared, replace one lane or move an element to a W/X register. SMOV sign-extends before W truncation. General register 31 denotes zero. |
| MOVI, MVNI, ORR, BIC, FMOV immediate | Expand shifted, masked, per-byte or floating immediates. ORR and BIC merge with the existing destination. FP16 immediate forms are outside this profile. |
| AND, BIC, ORR, ORN, EOR, BSL, BIT, BIF | Operate bitwise on both input vectors and, for the selection forms, the old destination. |
| UZP1/2, ZIP1/2, TRN1/2, EXT | Rearrange elements or extract consecutive bytes from the concatenated active vector widths. |
| TBL, TBX | Each index addresses a byte in 1–4 consecutive 128-bit registers, wrapping V31 to V0. Out-of-range indices produce zero for TBL or preserve that byte for TBX. |

## Memory operations

[vector_move_memory.blood](vector_move_memory.blood) supports LD1–LD4 and
ST1–ST4 for full register lists or one selected lane, plus LD1R–LD4R
replication. LD1/ST1 transfer registers consecutively. Multiple-register
LD2–LD4/ST2–ST4 interleave by lane. Register lists wrap from V31 to V0.
A lane load preserves every other lane. Post-indexed forms increment the
old base (Xn or SP) by the total byte count or Xm, modulo 2⁶⁴.

Ordinary EL0 transfers permit unaligned addresses. Strict mode requires
element alignment. The complete contiguous span of up to 64 bytes must be
mapped and permitted before any transfer or writeback. A failed transfer
preserves the whole CPU and memory. The fault records the attempted span,
or the first element's width on a strict alignment failure. No shared-memory
ordering or concurrent mutation is modeled.

## Evidence

Run from the repository root with the documented toolchain and Unicorn 2.1.4.

```sh
blood test arm64/vector_move_tests.blood
blood test --release arm64/vector_move_tests.blood
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/vector_move.py
```

[The finite models](vector_move_tests.blood) call the production decoder and
require a `Proved` verdict and exact graph sizes. Each graph has a single
root and distinct one-step cases.

- **Table lookup** checks 4,096 edges and 4,097 states. It varies TBL/TBX,
  Q, the four table lengths and all 256 starts of a consecutive byte-index
  vector. V2 holds both indices and destination. Tables begin at V31 and
  extend through V2 at maximum length. The expectation is computed directly
  from the byte patterns. The entire CPU and outcome must match.
- **Structure isolation** checks 130 edges and 131 states. LD4 and ST4 of
  V31, V0, V1 and V2 use 16 byte lanes each with immediate post-index on SP.
  Each case denies the required permission on exactly one of the 64 bytes,
  or on none. The model checks the exact fault or successful transfer,
  complete CPU, SP writeback and all 80 mapped bytes.

[Unicorn comparisons](../tests/vector_move.py) exercise 897 register cases
and 1,134 memory cases with seeded operands. They cover all listed families,
all canonical INS element lane pairs, selected immediates, multiple
arrangements, all valid single-lane positions, replication, register-list
wrap and both post-index sources. Each comparison checks all 110 slots,
using Unicorn for architectural values and explicit expectations for bridge
metadata including retirement. Transfers additionally compare the entire
4 KiB image. Each case must also reject through the legacy bridge without
changing the register frame or image. These tests are samples. The models assume their fixtures
and expected computations, and do not exhaust arbitrary vector contents,
encodings, addresses or multi-instruction sequences.

# Ordinary AArch64 transfers

[The decoder](ldst.blood) handles the ordinary load/store families selected by
[kwemu's ldst.zig](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/src/a64/ldst.zig).
[Memory dispatch](memory.blood) handles fetch and routes exclusive, ordered,
LSE atomic and AdvSIMD structure operations separately.

| Form | Addressing and effects |
| --- | --- |
| Literal | PC plus signed imm19 × 4. LDR W/X/S/D/Q, LDRSW and PRFM. |
| Single register | Unsigned imm12 scaled by transfer width, signed byte imm9 (unscaled, pre-indexed, post-indexed, or unprivileged integer), or UXTW/LSL/SXTW/SXTX register offset with optional scaling. |
| Integer data | STR/B/H and LDR/B/H use 1, 2, 4 or 8 bytes. LDRSB/SH sign-extend to W or X and LDRSW to X. W writes zero the upper 32 bits. LDUR/STUR and LDTR/STTR variants use the corresponding data semantics. |
| FP/SIMD data | B/H/S/D/Q transfer 1, 2, 4, 8 or 16 bytes. Partial loads zero all higher bits. Stores read the low part only. Requires extended state. |
| Pair | Signed imm7 scaled by one element. STP/LDP use offset, pre-index or post-index. STNP/LDNP use offset. Elements are W/X/S/D/Q. LDPSW sign-extends each 32-bit element to X. |
| Prefetch | PRFM and PRFUM are hints. They check the encoding and advance PC without touching data or testing data permissions. |

The base register uses SP for 31. Integer transfer and offset registers use
ZR for 31. All V registers are real, including V31. Addresses wrap modulo
2⁶⁴. Data is little-endian. Unprivileged transfers use the same EL0 access
checks. The [extended bridge](../example/ABI.md) permits ordinary unaligned
data accesses, while the 34-slot bridge uses strict natural alignment and
rejects vector transfers.

A post-index transfer uses the original base. A pre-index transfer uses the
updated address. Both write back only on success. For constrained overlaps
we follow kwemu's choice. Stores read original operands, load destinations
overwrite base writeback, and the second loaded register wins if both are
the same. Avoid relying on these choices on other implementations.

Each successful transfer advances PC by four. Other than writeback and
specified destinations or stored bytes, architectural state is preserved.
The host retirement counter advances when enabled. Denied transfers change
neither CPU nor memory. Both elements of a pair are validated before any
write. A fault identifies the first failing element and its width.

## Evidence

Run from the repository root with the toolchain and environment in the
[main instructions](../README.md).

```sh
blood test arm64/ldst_tests.blood arm64/ldst_model_tests.blood
blood test --release arm64/ldst_tests.blood arm64/ldst_model_tests.blood
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/ldst.py
# Optional direct kwemu sweep with the pinned reference
coverage/build.sh /absolute/path/to/unkernel
.venv/bin/python tests/ldst.py --kwemu
```

[The model](ldst_model_tests.blood) requires a Proved result for 132 edges,
133 states and depth one. It calls production tick on LDP/STP Q0,Q1 with X2
pre- or post-indexed by +16. The two 16-byte elements start at guest addresses
16 and 32. For each of the four words, deny the relevant permission on each
of 32 bytes separately or allow all. Check the entire CPU, memory, status
and fault description against a fixed expected image. This proves atomic
writeback and transfer for those cases. It assumes the fixture, expected
values and checker, and excludes concurrency, other data, instruction
sequences and mappings.

[Unit tests](ldst_tests.blood) exercise signed extension, constrained
overlaps, an address wrapping below zero, strict alignment, prefetch and
reserved encodings. [The independent tests](../tests/ldst.py) compare the
extended frame, guest memory and unchanged permissions in two ways.

* 912 actual transfers matched Unicorn 2.1.4. The cases include 14 literal,
  86 pair, 48 unsigned offset, 332 signed offset and 432 register offset
  words. Unicorn supplies integer, FP/SIMD and system register results.
  The harness supplies host counter and reserved slot expectations.
* A separate sweep matched kwemu on 1,800 words with fixed register fields
  and chosen offsets. It varies vector, size, opcode and indexing fields,
  including all register extension/scale choices and reserved neighbours.
  Both engines retired 373 and rejected 1,427. Rejections are negative
  controls. Neither sweep establishes correctness for every encoding or
  operand value.

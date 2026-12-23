# Integer AdvSIMD arithmetic

[The decoder](vector_int.blood) handles integer ARMv8.0 three-same,
two-register miscellaneous, across-lane and scalar pairwise operations.
[Lane arithmetic](vector_int_lane.blood) uses explicit wrapping, unsigned
distance-to-limit checks for saturation and signed low-byte register shift
counts. Input lanes remain intact until the complete result is ready, so
the destination can alias a source.

| Group | Operations |
| --- | --- |
| Arithmetic | ADD, SUB, MUL, MLA, MLS, PMUL, SQDMULH, SQRDMULH, signed/unsigned HADD, RHADD, HSUB, QADD, QSUB, ABD, ABA |
| Comparison and selection | CMEQ, CMTST, CMGT, CMGE, CMHI, CMHS, signed/unsigned MIN and MAX, signed comparisons with zero |
| Variable shifts | SSHL, USHL, SQSHL, UQSHL, SRSHL, URSHL, SQRSHL, UQRSHL |
| Reductions and pairs | ADDP (vector and scalar), ADDV, signed/unsigned MINP, MAXP, MINV, MAXV, ADDLV, ADDLP and ADALP |
| Other operations | REV16/32/64, CLS, CLZ, CNT, NOT, RBIT, SQABS, SQNEG, ABS, NEG, SUQADD, USQADD, XTN, SQXTN, UQXTN, SQXTUN, SHLL, URECPE, URSQRTE |
| Optional DotProd | SDOT and UDOT, four byte products per 32-bit accumulator. Vector and [indexed](vector_long.blood) forms require ISA bit 9 (0x200) as in [unkernel 8c60aa6](https://github.com/pithings/unkernel/blob/8c60aa6/src/a64/simd_arith.zig). |

The decoder checks size, scalar/vector and Q restrictions per opcode. Scalar
operations clear bits above the scalar. A 64-bit vector write clears the upper
half. Narrowing “2” forms preserve the lower half and fill the upper half.
Saturation sets cumulative FPSR.QC (bit 27) without clearing any FPSR bits.
Only Vd, QC when saturated, PC (+4 modulo 2⁶⁴) and the enabled retirement
counter can change. Unsupported encodings leave the state intact. The legacy
34-slot interface rejects these instructions because it carries no vectors.

## Evidence

Run from the root with Blood 0.0.19 and Unicorn 2.1.4.

```sh
blood test arm64/vector_int*.blood
blood test arm64/vector_int*.blood --release
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/vector_int.py
```

[The finite model](vector_int_model_tests.blood) requires Proved at depth one
with 57,344 edges and 57,345 states. For each of six saturating add/subtract
forms and eight register shift forms, it covers all 256 × 256 byte operand
pairs. Each transition packs sixteen successive first operands in V0 and
repeats the second operand across V1. V0 is also the destination. It calls
production step and compares the entire CPU and outcome against an i64
calculation. For 8-bit lanes, shift magnitudes beyond nine have the same
low byte and saturation behavior as nine. The model uses that equivalence
to keep the reference arithmetic in range. QC is checked per vector, so
simultaneous saturation in another lane may mask a missing QC update. This
model makes no claim about arbitrary lane arrangements, larger widths,
other instructions or sequences.

[Unicorn comparisons](../tests/vector_int.py) independently exercise the
encoding matrix over scalar/vector forms, sizes, signedness and four operand
fixtures, including Rd=Rn. They check all 110 slots on 2,272 successful steps
and unchanged state on 1,824 rejected cases. This includes 16 successful
vector dot products on Unicorn's MAX CPU. Another 16 checks disable the
feature in Blood and require rejection. [Directed tests](vector_int_tests.blood)
exercise signed extrema, sticky QC, aliasing, narrowing and the DotProd gate.
These are sampled checks. No wider instruction profile or full operand-space
equivalence follows from them.

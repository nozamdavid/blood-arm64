# AdvSIMD widening, narrowing, indexed arithmetic and immediate shifts

[The Blood decoder](vector_long.blood) runs on the full-register interface.
The 34-slot bridge rejects all of these words because it has no vector state.
The [integer lane helpers](vector_int_lane.blood) share the arithmetic rules
with the same-width SIMD instructions.

| Class | Integer operations |
| --- | --- |
| Three different widths | Signed and unsigned ADDL, ADDW, SUBL, SUBW, ABAL, ABDL, MLAL, MLSL, MULL. ADDHN, RADDHN, SUBHN, RSUBHN and PMULL with byte inputs. Signed SQDMLAL, SQDMLSL and SQDMULL also support scalar forms. |
| Indexed elements | MUL, MLA, MLS, signed and unsigned MLAL, MLSL and MULL. Scalar and vector SQDMLAL, SQDMLSL, SQDMULL, SQDMULH and SQRDMULH. Indexed SDOT and UDOT require ISA bit 9 (0x200). |
| Shift by immediate | Signed and unsigned SHR, SRA, RSHR, RSRA, QSHL, QSHRN, QRSHRN and SHLL. SHL, SLI, SRI, SQSHLU, SHRN, RSHRN, SQSHRUN and SQRSHRUN. |

Each accepted instruction writes only Vd, advances PC by four, and may set
the sticky QC bit of FPSR on saturation. The event-counting mode also increments
its retirement counter. All inputs are read before any destination write.
A widening “2” form consumes the upper half of a narrow source. A narrowing
“2” form writes the high half while preserving the previous low half.
Scalar forms clear unused bits and ordinary 64-bit results clear the high half.
Doubling products saturate before the add or subtract. Narrowing shifts
round before clamping. Reserved forms reject without changing state.

PMULL with 64-bit inputs routes separately to the crypto decoder. Floating
point indexed and fixed-point conversion slots belong to the vector FP
decoder. Later extensions such as RDM and I8MM are outside this profile.

## Verification

Run from the root with the toolchain and Python environment in the
[project guide](../README.md).

```sh
blood test arm64/vector_long_tests.blood arm64/vector_long_model_tests.blood
blood test --release arm64/vector_long_tests.blood arm64/vector_long_model_tests.blood
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/vector_long.py
# Optional decoder sweep after building the kwemu oracle
coverage/build.sh /path/to/unkernel
.venv/bin/python tests/vector_long.py --kwemu
```

**Finite proof.** [The model](vector_long_model_tests.blood) invokes
production step twice per path. Every byte value fills V0's low half and
its complement fills the high half. Each path selects signed or unsigned
widening, low or high half, and a shift from 1 through 7. It checks every
field against an independently computed state after SSHLL/USHLL and again
after an in-place SQSHRN/UQSHRN by the same amount. All 7,168 paths must
restore the selected bytes, leave QC clear and preserve unrelated state.
The test requires Proved, 14,337 states and 14,336 edges at depth two.
This fixture contains repeated bytes within each half. It does not prove
lane order for heterogeneous data, clamping or other instruction families.

**Execution tests.** [Boundary cases](vector_long_tests.blood) exercise
saturating products and accumulation, sticky QC, full-width shifts, signed
rounding, byte polynomial multiplication, feature gating and atomic rejection.
[The differential generator](../tests/vector_long.py) covers 6,000 selected
encodings with four deterministic operand arrangements each, including
aliases, every legal integer immediate shift and all indexed lanes. All
24,000 steps matched Unicorn 2.1.4. The 128 indexed dot cases also require
unchanged rejection with DotProd disabled.

**Raw decoder sweep.** The optional [kwemu comparison](../coverage/README.md)
uses feature mask 0xff and a single seeded operand fixture per word.
For three-different, indexed and shift-immediate encodings it sweeps both U
values and all three valid scalar/vector prefixes, all sizes and opcodes,
all H:L:M combinations for indexed and all nonzero immh values with every
immb. Rd is 0, Rn is 1, and the low four bits of Rm are 2 when applicable.
The sweep includes the adjacent FP and PMULL.P64 slots. On kwemu a406e9d
there were 6,690 matching executions and 19,806 matching rejections.
These are sampled data comparisons. Neither the 0xff oracle nor that pinned
revision enables DotProd, which was checked independently with Unicorn MAX.

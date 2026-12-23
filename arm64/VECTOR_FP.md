# AdvSIMD floating point

[vector_fp.blood](vector_fp.blood) handles the vector and AdvSIMD scalar FP
slots of the interpreter. It uses the same [integer-based floating-point
arithmetic](scalar_fp_math.blood) as the scalar FP decoder. The full bridge
supplies all vector halves and the FP control/status registers. The 34-slot
bridge rejects these words.

## Scope

| Class | Operations |
| --- | --- |
| Arithmetic | FADD, FSUB, FMUL, FDIV, FMULX, FABD, FMLA, FMLS, FABS, FNEG, FSQRT |
| Extremum and comparison | FMAX, FMIN, FMAXNM, FMINNM, FCMEQ, FCMGE, FCMGT, FACGE, FACGT and the supported comparisons with zero, including FCMLE and FCMLT |
| Horizontal | FADDP, FMAXP, FMINP, FMAXNMP, FMINNMP and the four max/min reductions over 4S |
| By element | FMUL, FMULX, FMLA and FMLS with an indexed multiplier |
| Estimate and refinement | FRECPE, FRSQRTE, FRECPX, FRECPS and FRSQRTS |
| Rounding and conversions | FRINTN/M/P/Z/A/X/I, signed and unsigned FCVT with N/M/A/P/Z rounding, SCVTF, UCVTF, fixed-point variants, FCVTN, FCVTXN and FCVTL with applicable upper-half variants |

Single and double precision follow the ARMv8.0 forms accepted by kwemu.
Half precision is supported for narrowing and widening conversions. FP16
arithmetic, FHM, FCMA, BF16 and FRINTTS are outside this target. Unsupported
shapes and encodings return before writing architectural state.

An accepted operation increments PC by four, replaces the selected V
register and accumulates FPSR exceptions across all active lanes. Inactive
lanes are zeroed, except that upper-half narrowing preserves the original
low half. Source reads and accumulator reads precede destination writeback,
including when registers coincide. Integer registers, NZCV, FPCR, memory,
the exclusive monitor and other vector registers stay unchanged. EL0 event
counting follows the shared step interface.

FMLA/FMLS use one final rounding. FRSQRTS scales the exact intermediate
before rounding. Estimate operations use integer midpoint arithmetic.
FCVTXN uses truncation with the low bit set on an inexact conversion, with
each lane's inexact flag isolated from any previous sticky exceptions.

## Evidence and bounds

Run from the root with the dependencies in the [project guide](../README.md).

```sh
blood test arm64/vector_fp_tests.blood
blood test arm64/vector_fp_tests.blood --release
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/vector_fp.py
.venv/bin/python tests/vector_fp.py --sweep
# After generating the separate kwemu oracle and corpus
python3 coverage/check.py --family floating --strict
```

The [finite model](vector_fp_tests.blood) calls the production step and
requires a Proved verdict, 576 edges, 577 states including the root and depth
one. It exhausts the two vector lengths and scalar form, all four size and
four H:L index fields, FMUL and FMULX, destinations V0/V1/V2 and two fixed
input fixtures. Sources are V1 and V2. One fixture multiplies by +1 so
the indexed lane is visible in each result. The other multiplies +∞ by
negative zero to check the invalid-operation NaN versus signed 2.0 rule.
It compares the entire CPU and exit, including rejection of reserved shapes.
This proves only those cases. Separate edge tests cover exception
accumulation, round-to-odd packing and pre-rounding scaling.

The [Unicorn test](../tests/vector_fp.py) constructs 366 base words.
The default run checks 2,928 steps. The sweep checks 46,848 steps by crossing
four seeded operand pools with all 32 settings of FPCR bits 22–26. It checks
all 110 bridge slots, using Unicorn for registers and FP state and explicit
expectations for bridge-only fields and the retirement count. The local
kwemu inventory also matched 1,216 sampled FP words. The inventory can
change as the corpus grows. These are differential tests, with no claim
about every operand, alias, exception combination or instruction sequence.

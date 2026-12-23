# Scalar floating point

[The decoder](scalar_fp.blood) targets the scalar FP group of
[kwemu a406e9d](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/src/a64/fp.zig).
It needs the extended CPU with V registers, FPCR and FPSR. The 34-slot
bridge rejects the entire group, including FMOV between GPRs and FP
registers. All supported words advance PC by four. Rejection preserves
every field.

| Family | Semantics |
| --- | --- |
| FMOV immediate, register and GPR transfer, FABS, FNEG, FCSEL | Operate on raw bits. The upper-lane FMOV to Vd.D[1] preserves the low lane. |
| FCMP, FCMPE, FCCMP, FCCMPE | Replace NZCV with less, equal, greater or unordered flags. A skipped conditional comparison uses the encoded flags and leaves FPSR intact. |
| FMUL, FDIV, FADD, FSUB, FNMUL, FSQRT, FMAX, FMIN, FMAXNM, FMINNM | IEEE single and double operations with signed zeros, infinities and Arm NaN selection. |
| FMADD, FMSUB, FNMADD, FNMSUB | Retain the complete product and round once after accumulation. |
| FRINTN/P/M/Z/A/X/I | Round to integral FP. FRINTX signals inexact when it rounds. |
| FCVT, SCVTF, UCVTF, FCVT[NPMZA][SU] | Convert among H/S/D formats or between S/D and W/X. Fixed-point forms scale by the encoded power of two. Out-of-range float-to-integer conversions saturate and raise invalid. |
| FJCVTZS | Optional [JSCVT extension](https://github.com/pithings/unkernel/blob/8c60aa6/src/a64/fp.zig) gated on ISA bit 8. Truncate Dn modulo 2³² and set only Z for an exact signed 32-bit conversion excluding negative zero. |

Scalar FP results clear all other destination bits, apart from the upper-lane
FMOV. GPR writes to register 31 are discarded. W writes zero-extend. Only
comparisons and FJCVTZS change NZCV. FP exceptions accumulate in FPSR
(IOC, DZC, OFC, UFC, IXC and IDC). Other state is preserved except the
retirement counter when enabled by the caller.

[Arithmetic](scalar_fp_math.blood) uses two u64 significand limbs and a
signed exponent, independent of host floating-point state. A sticky bit
records discarded nonzero tails. The common rounding step supports FPCR
rounding, flush-to-zero, default NaN and alternative half conversions. The
square root uses exact integer square comparisons. The same helpers serve
AdvSIMD lanes. No host FP exception traps are delivered. The profile omits
half-precision arithmetic, BF16 and FRINT32/64.

## Reproduce

From the repository root with the documented Blood and Python toolchains,
use

```sh
blood test arm64/scalar_fp_tests.blood
blood test arm64/scalar_fp_tests.blood --release
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/scalar_fp.py
# Optional extended comparison with the independently built kwemu oracle
coverage/build.sh /path/to/unkernel
.venv/bin/python tests/scalar_fp.py --kwemu
```

[The model](scalar_fp_tests.blood) requires Proved, 257 states, 256 edges
and depth one. It checks full CPU state after FADD on S or D values at
magnitude 1 or the next representable value, plus a same-sign half-ULP.
It exhausts both signs and all 32 settings of FPCR bits 26–22. This tests
tie handling for both retained-bit parities, preserved cumulative flags,
IXC and destination clearing. Its argument assumes the fixtures and
expected rounding table. It says nothing about other operand values or
instruction families.

[The differential tests](../tests/scalar_fp.py) compare 9,000 native steps
with Unicorn 2.1.4, checking the complete frame including FPSR and modeling
the retirement counter separately. They combine signed zeros, subnormals,
finite extremes, signaling and quiet NaNs with deterministic random bit
patterns. The optional kwemu sweep checks status and slots 0–100 on 300,000
inputs with ISA mask 0xff. It varies all 32,768 combinations of instruction
bits 24–10 with sf, S, Rn and Rd zero, then samples random words and selected
legal forms. The recorded run had 199,410 successful steps and 100,590
rejections. The pinned kwemu comparison excludes JSCVT.

A separate JSCVT sweep on Unicorn's MAX CPU matched 1,022 of 1,024 steps.
Two positive subnormal cases with FZ enabled differed in Z. Blood follows
[kwemu 8c60aa6](https://github.com/pithings/unkernel/blob/8c60aa6/src/a64/fparith.zig)
and clears Z because the original nonzero input was inexact. Unicorn 2.1.4
sets Z after flushing the input to positive zero. The test checks the exact
disagreement, including matching zero result and IDC flag. The Blood unit
test fixes the reference choice explicitly. Agreement on a sample cannot
establish complete decoder equivalence or prove correct arithmetic for
arbitrary inputs.

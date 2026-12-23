# Integer and branch execution

[step](cpu.blood) takes one numeric A64 word. It reads all source values
before changing the destination. An advanced instruction changes only the
fields listed below and increments the retirement counter when CPU events
are enabled. An unsupported instruction leaves every field intact.
There is no memory access or instruction fetch in this API.

## [Integer operations](integer.blood)

All forms advance PC by four, wrapping at 64 bits. W operations use the low
32 bits of each source and zero-extend the written result. X operations use
64 bits. Register 31 reads as zero and ignores writes except for the SP forms
listed below. The [immediate](dp_immediate.blood) and
[register](dp_register.blood) decoders target kwemu's ARMv8.0 integer
data-processing profile, including its optional CRC extension.

| Family | Result and changed state | Restrictions |
| --- | --- | --- |
| ADR, ADRP | Write a full X register with the current PC plus a signed 21-bit byte offset, or the current 4 KiB page plus a signed 21-bit page offset. | Modular 64-bit addressing. |
| ADD, ADDS, SUB, SUBS immediate | Rd receives Rn ± unsigned imm12 modulo the width. Rn 31 reads SP. Rd 31 writes SP only without S. | LSL 0 or 12. Tagged forms are unsupported. |
| ADD, ADDS, SUB, SUBS shifted register | Rd receives Rn ± shifted Rm modulo the width. Includes NEG, CMP and CMN aliases. | LSL, LSR or ASR. Arithmetic ROR is reserved. |
| ADD, ADDS, SUB, SUBS extended register | Rn ± extended and then shifted Rm. SP handling matches immediate ADD/SUB. | Signed or unsigned byte, halfword, word or X extension, LSL 0–4. |
| ADC, ADCS, SBC, SBCS | Rn + Rm + C or Rn − Rm − (1 − C). | Register 31 always denotes zero. |
| AND, ORR, EOR, ANDS immediate | Combine Rn with a replicated, rotated run of ones. Rd 31 writes SP except for ANDS. | Element sizes 2, 4, 8, 16, 32 or 64 within operand width. All-ones elements are reserved. |
| AND, ORR, EOR, ANDS shifted register | Rd receives the bitwise result of Rn and shifted Rm. Includes MOV and TST aliases. BIC, ORN, EON and BICS invert the shifted operand first. | LSL, LSR, ASR or ROR. |
| MOVZ, MOVN, MOVK | Place imm16 into a selected halfword of Rd. MOVZ clears other bits. MOVN complements the MOVZ result. MOVK keeps other bits within the destination width. | Lanes 0–1 for W or 0–3 for X. Opcode 01 is reserved. |
| SBFM, BFM, UBFM | Extract or insert a field. SBFM sign-extends above it, BFM preserves unaffected bits, and UBFM clears them. | N must equal sf. Both bit positions must fit. |
| EXTR | Extract a register-width window from the concatenation Rn:Rm. | N must equal sf. Start bit must fit the width. |
| CCMN, CCMP | Replace NZCV with the flags for Rn + operand or Rn − operand if the condition holds, otherwise use the encoded flag nibble. | Register or unsigned five-bit immediate. No destination write. |
| CSEL, CSINC, CSINV, CSNEG | Choose Rn when the condition holds. Otherwise use Rm, Rm + 1, bitwise inverse of Rm, or −Rm. | No flag write. |
| RBIT, REV16, REV32, REV, CLZ, CLS | Reverse bits, reverse bytes within each indicated element, or count leading zero or sign bits. | CLS excludes the sign bit. Full 64-bit reversal requires X. |
| UDIV, SDIV | Quotient truncated toward zero. | Zero divisor returns zero. Signed minimum divided by −1 returns the minimum. |
| LSLV, LSRV, ASRV, RORV | Shift or rotate Rn by Rm modulo the operand width. | Low five or six count bits. |
| MADD, MSUB, SMADDL, SMSUBL, UMADDL, UMSUBL | Ra ± product modulo width. Long forms multiply signed or unsigned W operands and accumulate into X. | Long forms require X destination. |
| SMULH, UMULH | Top 64 bits of a signed or unsigned 128-bit product. | X only. The Ra field is ignored as in kwemu. |
| CRC32 and CRC32C | Update the raw W accumulator with 8, 16, 32 or 64 low source bits in least-significant-bit order. | Requires ISA bit 4. Only the 64-bit source uses sf=1. The legacy bridge disables CRC. |

Immediate shifts must be smaller than the operand width. The S forms replace N and Z
from the width-limited result, even if the destination is the zero register.
Arithmetic S forms set C on addition carry or absence of subtraction borrow,
and V on signed overflow. Logical S forms clear C and V. Apart from
the conditional compares described above, all other forms preserve NZCV.

The decoder rejects tagged ADD/SUB, FlagM instructions, pointer authentication
and the reserved forms of these classes. These extensions lie outside the
reference profile. No known opcode family from kwemu's dp_imm or dp_reg
tables is omitted. The checks below measure coverage without proving full decoder parity.

## [Control flow](branch.blood)

Relative displacements are signed instruction counts multiplied by four,
added to the current PC modulo 2⁶⁴. An untaken branch advances PC by four.
All branches preserve SP and NZCV.

- B and BL use a signed 26-bit field. BL writes the sequential PC to X30.
- BR, BLR and RET copy their register target into PC. BLR saves the
  sequential PC in X30 after reading the target, including for BLR X30.
  With instruction TBI0 enabled, the top byte of the entry PC and indirect
  target is ignored if bit 55 is clear. See [the profile model](profile_tests.blood).
  A misaligned or unmapped target is checked by the next fetch.
- B.cond uses a signed 19-bit field and the current flags. AL and NV both
  branch unconditionally. BC.cond remains unsupported.
- CBZ and CBNZ test the selected W or X value for zero or nonzero. Their
  offset uses a signed 19-bit field.
- TBZ and TBNZ test one bit for zero or one. Bit 31 of the instruction
  supplies the high bit of the bit index, allowing positions 0–63.
  Their offset uses a signed 14-bit field.

## Verification boundary

Run `blood test arm64 -k 'all shift counts'` for the
[finite model](integer_model_tests.blood). The model calls production
`arm64.step` and compares its outcome and entire post-step CPU state with
an expectation constructed separately. It requires a `Proved` verdict,
6,573 edges, 6,574 states including the root and depth one. The state
retains the input case, so identical output registers cannot collapse
different cases.

The fixture uses PC 0x1000, SP 77, NZCV 0x30000000, X0 0x5555555555555555,
X1 0x8000000180000001, X2 0x0123456789abcdef and X30 0x2000. Other
registers are zero. Only B.cond varies the initial flags.

| Cases | Exhausted domain | Expected behavior |
| ---: | --- | --- |
| 6,144 | Both widths × four shift codes × 64 amounts × four arithmetic and eight logical operations | Arithmetic uses ZR ± shifted X1, logical operations combine X0 with shifted X1, and Rd is 2. A repeated single-bit calculation supplies the shifted value. Invalid width or shift combinations must reject atomically. |
| 32 | Both widths × four opcode values × four lanes | Wide moves use immediate 0xabcd and Rd 2. A halfword-by-halfword calculation checks the result, including rejection of reserved encodings. |
| 256 | All 16 B.cond codes × 16 NZCV combinations | A truth table chooses PC − 8 or PC + 4. |
| 128 | TBZ and TBNZ × 64 bit positions | X1 has only bits 0, 31, 32 and 63 set. The taken target is PC + 8. |
| 8 | CBZ and CBNZ × both widths × X1 or ZR | The taken target is PC + 8. |
| 5 | B, BL, BR, BLR, RET | Immediate branches use PC − 8. Indirect forms use X30. Link writes and target ordering are checked. |

The result depends on the fixture, encodings and expected calculations.
It does not cover arbitrary register values, all displacements or multiple
steps. [Integer tests](integer_tests.blood) and [branch tests](branch_tests.blood)
exercise additional cases including overlapping registers, signed overflow,
zero destinations, PC wrap, displacement extrema and nearby unsupported
encodings. The [immediate routing model](routing_tests.blood) independently
covers 32,768 immediate ADD/SUB cases on a different fixture. Run
`blood test arm64` and `blood test arm64 --release` for the complete CPU suite.

### Logical masks and bitfields

Run `blood test arm64/dp_model_tests.blood` for the
[mask model](dp_model_tests.blood). Its depth-one graph requires `Proved`,
40,960 edges and 40,961 states including the root. Each non-root state names
one word. Its invariant executes the production step and compares the entire
CPU and outcome to a bit-by-bit reference, including atomic rejection and the
retirement counter.

- 16,384 cases vary sf, N, immr and imms over their entire ranges for ORR
  immediate from ZR to register 2.
- 24,576 cases vary sf, immr and imms for SBFM, BFM and UBFM with N equal to
  sf. Rn is 0 and Rd is 2. Invalid W positions must reject.

The fixture uses PC 0x1000, SP 77, NZCV 0xa0000000, X0 0xb63c1a8da255cab5,
X2 0x5ca7def102db65ac and events enabled. Other fields use CPU defaults.
The result depends on the independent test calculation and applies to
this fixture. Other register values, other logical operations, mismatched N
on bitfields and data-dependent arithmetic have separate test coverage.

### Differential and boundary tests

[Focused tests](dp_tests.blood) cover carry chains, SP, destination overlap,
division, high products, conditional flags, CRC and reserved encodings.
The [differential harness](../tests/dp.py) uses the Linux shared library
and Unicorn 2.1.4 installed as in the repository README. From the project root
run

```sh
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/dp.py
# Optional direct comparison, requiring the coverage toolchain and unkernel checkout
./coverage/build.sh /path/to/unkernel
.venv/bin/python tests/dp.py --kwemu
```

All 10,584 additional steps matched Unicorn across 34 integer slots.
These include 3,040 immediate, 5,952 extended arithmetic, carry and
conditional, 1,496 unary, division, variable shift and multiply, and 96 CRC
cases. The CRC checks also require unchanged extended slots except for
retirement and exercise 192 rejections with the feature disabled.

The optional kwemu sweep checks all values of bits 31–21 and 15–10 in
data-processing groups 5, 8, 9 and 13. It uses three fixed tuples of ISA mask
and bit fields 20–16, 9–5 and 4–0, namely (255, 0, 1, 2), (255, 2, 31, 31)
and (0, 31, 0, 0). Each tuple has a deterministic register fixture. All
43,183 retired and 55,121 rejected steps matched the oracle's status and
110-slot frame after accounting for the oracle's separate retirement
counter. These are sampled executions. They leave other register tuples,
ISA combinations, operand values and multi-instruction interactions open.

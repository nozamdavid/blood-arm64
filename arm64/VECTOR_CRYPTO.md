# A64 vector extensions

[The decoder](vector_crypto.blood) accepts the vector cryptographic
instructions in the kwemu EL0 profile through the extended CPU interface.
The CPU reads all source lanes before replacing Vd. V31 is an ordinary
vector register and all operands can overlap. Successful execution
advances PC by four, and with events enabled increments the retirement
counter. Both wrap at 64 bits. Every other field, including NZCV, FPCR,
FPSR and the exclusive monitor, stays unchanged.

| Required ISA bits | Instructions | Destination semantics |
| --- | --- | --- |
| 0x01 | AESE, AESD | XOR Vd and Vn, substitute bytes and shift rows in the selected direction. |
| 0x01 | AESMC, AESIMC | Mix or inverse-mix the four columns of Vn. |
| 0x02 | PMULL, PMULL2 with 64-bit inputs | Write the 128-bit carry-less product of the low or high input pair. |
| 0x04 | SHA1C, SHA1P, SHA1M, SHA1H, SHA1SU0, SHA1SU1 | Four rounds with the indicated Boolean operation, or one state or schedule update. SHA1H clears the upper 96 bits. |
| 0x08 | SHA256H, SHA256H2, SHA256SU0, SHA256SU1 | Four rounds producing the selected half of state, or a schedule update. |
| 0x48 | SHA512H, SHA512H2, SHA512SU0, SHA512SU1 | Paired 64-bit round contributions or a schedule update. This profile requires SHA2 with SHA512. |
| 0x80 | EOR3, BCAX, RAX1, XAR | Three-way XOR, XOR with a bit-clear result, XOR with a rotated lane, or rotate the XOR of two lanes. |

Missing required features, reserved encodings, SM3 and SM4 return
`.Unsupported` with no state change. The 34-slot bridge also rejects
these vector instructions. PMULL with byte inputs belongs to AdvSIMD long
arithmetic. CRC32 belongs to the integer decoder.

The [AES and polynomial routines](vector_crypto_aes.blood) use integer
operations on packed bytes or pairs of u64 values. The [SHA routines](vector_crypto_sha.blood)
use wrapping 32-bit and 64-bit operations. These implement guest instructions.
There is no timing guarantee or cryptographic security claim.

## Verification boundary

Run from the repository root with the toolchain and Unicorn environment
described in the [main README](../README.md).

```sh
blood test arm64/vector_crypto_tests.blood
blood test arm64/vector_crypto_tests.blood --release
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/vector_crypto.py
```

[The finite model](vector_crypto_tests.blood) requires a `Proved` verdict,
6,145 states and 6,144 one-step edges. It uses one word per instruction form
(24 total) and all 256 feature masks. V0–V3 have fixed values, XAR uses
rotation 57, and PC and counter are each one retirement from wraparound.
It compares the entire CPU and outcome against fixed expected V0 values
from Unicorn 2.1.4 or exact preservation on rejection. This establishes
the feature and writeback behavior for those fixtures. The model assumes
those expected values and does not exhaust operands, aliases or encodings.
A separate unit test checks ten unsupported words.

[The differential test](../tests/vector_crypto.py) runs 3,132 comparisons
against Unicorn's ARM64_MAX CPU. Six register arrangements include overlap
with the destination, full aliasing and V31. Each has all 64 XAR rotations
and one encoding of each other form. It uses zero, all-one and four seeded
random vector files. All 110 output slots are compared, with the retirement
count and private state checked by the harness. A further 1,068 cases
check rejection after removing a required bit or using the legacy bridge.
These are functional samples, independent of the kwemu comparison corpus.

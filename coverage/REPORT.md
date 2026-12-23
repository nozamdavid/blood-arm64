# kwemu comparison

**19,147 of 19,147 executable or event-producing words matched** on one seed-1 input each. The inventory contains 19,518 distinct words. These counts measure this corpus only. See [method and reproduction](README.md).

The reference is [unkernel a406e9d](https://github.com/pithings/unkernel/tree/a406e9d3a6c491bafad70b48596d3ee6f66aee0e) with feature mask `0xff`. Results use the native 110-slot Blood tick.

## Decoder groups

| group | words | match | unsupported | different | blood_fault | ref_fault | illegal |
|---|---:|---:|---:|---:|---:|---:|---:|
| branch | 1590 | 1318 | 0 | 0 | 0 | 0 | 272 |
| crypto | 221 | 221 | 0 | 0 | 0 | 0 | 0 |
| dp_imm | 2786 | 2784 | 0 | 0 | 0 | 0 | 2 |
| dp_reg | 2215 | 2213 | 0 | 0 | 0 | 0 | 2 |
| fp | 1013 | 1013 | 0 | 0 | 0 | 0 | 0 |
| ldst | 4548 | 4458 | 0 | 0 | 0 | 90 | 0 |
| simd_arith | 5461 | 5461 | 0 | 0 | 0 | 0 | 0 |
| simd_ldst | 925 | 925 | 0 | 0 | 0 | 0 | 0 |
| simd_move | 754 | 754 | 0 | 0 | 0 | 0 | 0 |
| unallocated | 5 | 0 | 0 | 0 | 0 | 0 | 5 |
| All | 19518 | 19147 | 0 | 0 | 0 | 90 | 281 |

## Families and extensions

| family | words | match | unsupported | different | blood_fault | ref_fault | illegal |
|---|---:|---:|---:|---:|---:|---:|---:|
| aes | 7 | 7 | 0 | 0 | 0 | 0 | 0 |
| control | 1034 | 1034 | 0 | 0 | 0 | 0 | 0 |
| crc32 | 56 | 56 | 0 | 0 | 0 | 0 | 0 |
| dp_imm | 2786 | 2784 | 0 | 0 | 0 | 0 | 2 |
| dp_reg | 2159 | 2157 | 0 | 0 | 0 | 0 | 2 |
| exception | 34 | 18 | 0 | 0 | 0 | 0 | 16 |
| exclusive/ordered | 212 | 212 | 0 | 0 | 0 | 0 | 0 |
| floating | 1216 | 1216 | 0 | 0 | 0 | 0 | 0 |
| fp | 1013 | 1013 | 0 | 0 | 0 | 0 | 0 |
| integer | 4213 | 4213 | 0 | 0 | 0 | 0 | 0 |
| literal | 114 | 24 | 0 | 0 | 0 | 90 | 0 |
| lse | 352 | 352 | 0 | 0 | 0 | 0 | 0 |
| pair | 1014 | 1014 | 0 | 0 | 0 | 0 | 0 |
| pmull | 16 | 16 | 0 | 0 | 0 | 0 | 0 |
| polynomial8 | 16 | 16 | 0 | 0 | 0 | 0 | 0 |
| sha1 | 36 | 36 | 0 | 0 | 0 | 0 | 0 |
| sha256 | 26 | 26 | 0 | 0 | 0 | 0 | 0 |
| sha3 | 124 | 124 | 0 | 0 | 0 | 0 | 0 |
| sha512 | 28 | 28 | 0 | 0 | 0 | 0 | 0 |
| simd_ldst | 925 | 925 | 0 | 0 | 0 | 0 | 0 |
| simd_move | 754 | 754 | 0 | 0 | 0 | 0 | 0 |
| single | 2856 | 2856 | 0 | 0 | 0 | 0 | 0 |
| system | 522 | 266 | 0 | 0 | 0 | 0 | 256 |
| unallocated | 5 | 0 | 0 | 0 | 0 | 0 | 5 |
| All | 19518 | 19147 | 0 | 0 | 0 | 90 | 281 |

## Exit accounting

| kwemu | Blood | words |
|---|---|---:|
| advanced | advanced | 19129 |
| bounds | bounds | 90 |
| brk | brk | 17 |
| illegal | unsupported | 281 |
| svc | svc | 1 |

## Gaps

No unmatched state or exit was observed in this run.

The per-word and per-mnemonic TSV files are generated under `build/coverage/`. Negative controls and reference faults are outside the headline denominator.

Inventory SHA-256 `82959c8c4ce9b3440dd77f6a3bd703a87ae4ec034c2e406410ad08f77a1705fd`

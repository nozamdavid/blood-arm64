# A64 coverage against kwemu

[The generated inventory](REPORT.md) compares one instruction at a time
through the full native [Blood ABI](../example/ABI.md) and unkernel's
unmodified `runRef(1)`. The independent Zig oracle loads only kwemu. It never
falls back to Blood, and Blood never calls the oracle.

## Reproduce

Tested on Linux x86-64 with Blood 0.0.19, Zig 0.16.0, LLVM 21.1.8
(`llvm-objdump-21` and `llvm-mc-21`), Python 3.14 and Node 24.
Use a Git repository containing [unkernel a406e9d](https://github.com/pithings/unkernel/tree/a406e9d3a6c491bafad70b48596d3ee6f66aee0e).
The build only reads it with `git archive`. No distro image, kernel build
or network connection is needed once the tools and revision are available.

```sh
# From the project root. Optional local Zig install if Zig is absent.
uv pip install --target .toolchain/zig ziglang==0.16.0

# Run once, or when changing the corpus or oracle.
coverage/build.sh /path/to/unkernel

# Repeat when changing Blood.
export PATH="$PWD/.toolchain:$PATH"
blood build example --emit cdylib -o build/arm64.so
python3 coverage/check.py --report --strict
```

[The build script](build.sh) compiles ten upstream A64 test guests to
relocatable objects and uses LLVM plus upstream's `test/a64-coverage.mjs`
importer to extract distinct words. Static disassembly includes unexecuted
instructions and unrelocated immediates. [The sampler](sweep.py) adds
representative encoding fields, including SIMD and FP classes, system
registers, optional instructions and explicit negative controls. Up to 16
LLVM-disassembled samples per top byte and mnemonic are retained from the
main sweep, plus targeted system words and the imported corpus. The inventory
hash in the report lets two runs check that the inputs match.

[The reference](oracle.zig) supplies each top-level group via `decode.route`.
Family labels are finer diagnostic categories assigned by bit fields and
LLVM mnemonics. The pinned CPU implements ARMv8.0-A EL0 plus FP, AdvSIMD,
AES, PMULL, SHA1, SHA2, CRC32, LSE, SHA512 and SHA3 (mask `0xff`).
The newer browser profile's JSCVT and ASIMDDP extensions are outside this
comparison. There is no claim of exhaustive ISA or operand coverage.

## Diagnose gaps

```sh
python3 coverage/check.py --group simd_arith
python3 coverage/check.py --family lse
python3 coverage/check.py --mnemonic scvtf
python3 coverage/check.py --word 1e028020
python3 coverage/check.py --legacy
```

Unfiltered runs write `full.tsv`, `full-gaps.tsv` and `full-mnemonics.tsv`
under `build/coverage/`, including the first differing slot or memory byte.
Filters print selected rows instead. A word replay prints initial registers.
`--lib PATH` chooses another shared build. The optional 34-slot legacy
comparison writes separate `legacy*.tsv` files. Its smaller register set and
strict alignment rules intentionally limit what it can match.

For each word the harness seeds X and V values and NZCV from the seed and
the word. FPCR, FPSR and the retirement counter start at zero by default.
TPIDR_EL0 is fixed. There is no initial reservation. Each side receives one
4 KiB RX page at 0x10000 with PC at the start, followed by two RW pages.
The harness biases memory bases and register offsets toward mapped data.
The 90 default reference faults are out-of-range literal loads.

The comparator checks X0–X30, SP, PC, NZCV, all 32 vector registers, FPCR,
FPSR, TPIDR_EL0, the ISA mask, reservation size, active reservation address
and values, and all 12,288 bytes. It checks the full bridge's retirement
counter against the exit class. Rejections must preserve the observable
state. It cannot observe internal mutations discarded by the bridge, fault
addresses, trap payloads or private kernel fields. Fault comparisons use
the category exposed by the ABI. This exercise covers isolated words only,
so it does not establish synchronization, instruction sequences, or
successful store-exclusive following a matching load-exclusive.

| Column | Meaning |
| --- | --- |
| match | Normal, SVC or BRK exit and state agree |
| illegal | kwemu rejected the word and Blood returned unsupported, state unchanged |
| ref_fault | Both reported the same memory fault class and unchanged state |
| unsupported | kwemu executed or raised a guest event, Blood returned unsupported |
| blood_fault | Blood faulted on a word kwemu executed or reported as a guest event |
| different | A state or exit discrepancy, including overacceptance or changed state on rejection |

`--strict` fails on any of the last three categories. A runtime trap, invalid
frame or unexpected status aborts the comparison.

## Unfiltered random census

[The census](census.py) bypasses LLVM and all legality filtering. Each sweep
checks all 131,072 combinations of bits 31–21 and 15–10 with the remaining
15 bits drawn from a seeded generator. Each new seed changes register
numbers, other fields and initial state. Runs can repeat words across seeds.
The commands below tested 2,097,152 one-step cases with zero gaps. The
census exits nonzero on any discrepancy.

```sh
python3 coverage/census.py --seed 1  --sweeps 4
python3 coverage/census.py --seed 5  --sweeps 4 --fpcr 0x7c00000
python3 coverage/census.py --seed 9  --sweeps 4 --isa 0
python3 coverage/census.py --seed 13 --sweeps 2 --edges --memory edge
python3 coverage/census.py --seed 15 --sweeps 2 --edges --memory rx
```

| Seeds | Matched executions or events | Matched illegal | Matched faults |
| --- | ---: | ---: | ---: |
| 1–4 | 143,482 | 368,556 | 12,250 |
| 5–8 | 143,521 | 368,516 | 12,251 |
| 9–12 | 142,288 | 369,770 | 12,230 |
| 13–14 | 57,323 | 184,271 | 20,550 |
| 15–16 | 62,484 | 184,293 | 15,367 |

`--edges` uses integer extrema and floating-point edge bit patterns.
`--memory edge` targets the final mapped byte, `rx` targets the code page
and `unaligned` selects a non-aligned data address. Offsets can move the
effective address. Gaps are saved in `build/coverage/census-<first-seed>.tsv`.
Replay with `python3 coverage/census.py --seed N --word HEX` and the same
state options. The direct census and the curated inventory have different
inputs, so their counts should be kept separate.

## System registers and newer EL0 profile

After the default build, run these additional comparisons from the project root.
The [secondary build](new-oracle.sh) downloads and checks a pinned
[8c60aa6 archive](https://github.com/pithings/unkernel/tree/8c60aa603a3e57e385b2abc7217702faf9a6cf81)
on first use. Both references build under ignored directories. The second
build and comparisons leave the default inventory and report in place.

```sh
python3 coverage/system.py
coverage/new-oracle.sh
python3 coverage/system.py --extended
.venv/bin/python tests/atomic.py --extended
python3 coverage/check.py --oracle build/new-oracle/oracle.so --profile 1 --isa 0x3ff --strict --seed 789
python3 coverage/census.py --oracle build/new-oracle/oracle.so --profile 1 --isa 0x3ff --seed 789 --sweeps 4
```

[The system sweep](system.py) checks all 131,072 values of bits 21–5
under prefix `0xd5000000`, each with Rt 0 and 31. For a406e9d the 262,144
comparisons yielded 450 matches, eight faults and 261,686 illegal words.
This includes the zero-valued EL0 ID selectors with CRm 8–15 that the
reference accepts. Thirty directed branch and tagged data cases bring the
total to 262,174. No exits or compared fields differed.

With 8c60aa6 the same script selects 5,963 focused cases, including feature
ID reads, JSCVT, vector and indexed dot products, LDAPR with and without LSE,
adjacent illegal words, tagged branches, data addresses and entry PC.
The 3,039 matches, 12 faults and 2,912 rejections all agreed. This also
checks FJCVTZS with positive subnormal inputs under flush-to-zero, including
the two FPCR settings where [Unicorn differs](../arm64/FP.md). The separate
[atomic check](../arm64/ATOMIC.md) matched both references on all 820 first
steps, including narrow signed min/max.

The 19,518-word inventory under the newer profile and seed 789 yielded
19,147 matches, 90 faults and 281 illegal words. The four additional
unfiltered sweeps gave 143,602 matches, 12,229 faults and 368,457 illegal
words. No mismatches were observed. See [the ABI](../example/ABI.md) for
entry-PC rollback on rejected words and the separate data TBI0 option.
The [browser inventory](../browser/README.md#check-the-standalone-wasm)
uses the dense corpus and its own Wasm artifact. The
[native adapter](../integration/README.md) and live browser boot use hybrid
dispatch. Neither adapter's fallback counts as a successful Blood comparison.

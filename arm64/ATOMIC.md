# Single-CPU atomic transfers

[The interpreter](atomic.blood) targets the single-threaded semantics of
kwemu's [exclusives](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/src/a64/excl.zig)
and [LSE operations](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/src/a64/lse.zig).
Use `arm64.tick` with extended state or the [full bridge](../example/ABI.md).
A 34-slot frame cannot carry a reservation and rejects these words.

## Contract

A single CPU has exclusive access to its mapping throughout each tick.
Acquire/release variants share the same sequential behavior. These operations
do not synchronize concurrent host threads or implement a shared-memory
ordering model. There is no SMP support.

- LDAR/STLR and LDXR/LDAXR/STXR/STLXR support 1, 2, 4 and 8 bytes.
  LDXP/LDAXP/STXP/STLXP transfer two W or two X registers. Loads zero-extend
  each element and stores take the low bits. Ordered transfers never create or
  consume a reservation. With `cpu.ldapr` enabled (slot 107 bit 0), LDAPR,
  LDAPRB and LDAPRH execute like LDAR at the corresponding width even when
  LSE is off. This follows kwemu 8c60aa6.
- An exclusive load records the address, total size and loaded values. A
  conditional store succeeds exactly when the address and size match. It
  writes status 0 on success or 1 on a miss, then closes the monitor. Even a
  miss checks alignment, but a miss skips mapping and permission checks.
  A fault leaves the monitor available for retry. A W pair and one X word
  cover the same eight bytes and can use each other's reservation.
- The monitor is part of the snapshot. CLREX and `cpu.clear_exclusive()`
  discard it. Local plain and LSE stores preserve it, as in single-CPU kwemu.
  Hosts switching contexts or replacing mappings should call
  `cpu.clear_exclusive()`. A reservation records values for inspection and
  interchange. Successful STXR/STXP does not require the contents to match.
- FEAT_LSE (ISA mask bit 5) enables CAS, SWP and LDADD, LDCLR, LDEOR,
  LDSET, LDSMAX, LDSMIN, LDUMAX and LDUMIN at all four widths plus CASP
  for W and X pairs. All A, L and AL variants and ST aliases are included.
  The old value goes to Rt, or to the compare register(s) for CAS/CASP, even
  on comparison failure. CASP requires even first registers and compares
  both lanes before either write. An operand numbered 31 is SP for the
  address and zero for data or status. Source operands precede writeback.
- Width alignment is mandatory, including alignment to the entire pair.
  Read-modify-write instructions validate every byte for W and then R before
  accessing memory, even on comparison failure. Blood permits write-only
  masks, whereas in kwemu valid writable PTEs imply read access.
- Success advances PC by four. In event mode the outer tick increments the
  retirement counter. The instructions preserve NZCV and all unmentioned
  registers and bytes. Rejections and faults preserve the entire state.
  Unsupported encodings include LOR, other RCpc forms, reserved opcodes, non-31 unused
  register fields and CASP with odd register bases.

## Evidence

From the repository root with the documented toolchain and Unicorn installed,
run

```sh
blood test arm64/atomic_tests.blood arm64/atomic_model_tests.blood
blood test --release arm64/atomic_tests.blood arm64/atomic_model_tests.blood
mkdir -p build
blood build example --emit cdylib -o build/arm64.so
.venv/bin/python tests/atomic.py
# Optional independent kwemu comparison using Zig 0.16 and LLVM 21
coverage/build.sh /path/to/unkernel
.venv/bin/python tests/atomic.py --kwemu
coverage/new-oracle.sh
.venv/bin/python tests/atomic.py --extended
```

[The model](atomic_model_tests.blood) requires `Proved` for 2,772 one-step
edges from one root (2,773 states). Its fixed 40-byte image contains a single
instruction and zeroed data. It varies six forms (four scalar widths and two
pairs), addresses 16 and 17, seven modes (no reservation, wrong address,
wrong size, match, CAS success, CAS failure and disabled CAS) and 33 masks
(deny R or W for one of bytes 16–31, or allow all). It checks the full CPU,
bytes and outcome, including fault precedence, with a separate prediction.
The model leaves event counting off. It does not cover arbitrary reservations,
data, register choices, interleavings or all LSE operation values.

[Boundary tests](atomic_tests.blood) cover failed retries, snapshot forks,
CLREX, mixed-width accesses, X30/XZR pairs, field rejection and all 65,536
byte operand combinations for each of LDSMAXB and LDSMINB.

[The differential test](../tests/atomic.py) checks 924 steps in 820 sequences,
including all LSE operations, widths and order bits, against Unicorn 2.1.4
with its MAX model. All 34 integer slots matched. On 83 narrow signed
LDSMAX/MIN cases Unicorn stored the unsigned result. For example, with
`0x38224004` and byte operands 255 and 1, the signed maximum of −1 and 1 is
1. Unicorn stored 255. The test reports this discrepancy and requires Blood
to match independently decoded signed values. It rejects any other memory
disagreement. All 820 first steps, including every LSE case, matched both kwemu
revisions on registers, reservation and memory. That oracle resets its monitor on each
call, so subsequent steps rely on Unicorn's observed store effects and
Blood's own checks. These are sampled comparisons, separate from the proof.

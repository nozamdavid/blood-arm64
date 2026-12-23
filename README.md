<img src="assets/icon.svg" width="64" height="64" alt="">

# blood-arm64

An AArch64 interpreter written in [Blood](https://github.com/anomalyco/blood)
for native hosts and WebAssembly. The [full-system board](fullsystem/README.md)
boots an upstream Linux 6.12 ARM64 kernel to an interactive BusyBox shell.
Blood executes both kernel (EL1) and user (EL0) instructions, translates
addresses and drives the timer, interrupt controller and serial port.

[Open the desktop](https://nozamdavid.github.io/blood-arm64/?distro=desktop)
· [Boot two CPUs](https://nozamdavid.github.io/blood-arm64/?distro=board-smp)
· [Download the standalone site and sources](https://github.com/nozamdavid/blood-arm64/releases)

- **Boot Linux in the browser.** The [standalone board](browser/README.md)
  runs one or two virtual CPUs with 128 MiB of RAM, a 64 MiB persistent
  ext4 disk and a [VirtIO network](net/README.md). It needs no kwemu,
  unkernel or remote VM. The hosted demo uses Linux 6.12 and BusyBox.
- **Run Alpine or Debian locally.** [Build the profiles](distros/README.md)
  for upstream Linux or each distribution's stock ARM64 kernel. The Alpine
  desktop runs a guest terminal and file manager on a Linux framebuffer.
  Package mirror access and loopback SSH are opt-in.
- **Save and resume a running guest.** Browser snapshots include the CPU,
  RAM, devices and disk. Restoring runs on a private disk copy.
  The optional [Blood JIT](jit/BOARD.md) translates hot single-CPU EL0 code
  into WebAssembly. Kernel code runs in the interpreter.
- **Run a program on Blood alone.** The [sum example](guest/main.blood)
  computes 39 and replays from a snapshot. The [static ELF host](standalone/README.md)
  runs musl startup, a hello program and eight upstream instruction tests
  without kwemu fallback.
- **Audit coverage.** See the [per-family report](coverage/REPORT.md),
  [comparison method](coverage/README.md) and [roadmap](ROADMAP.md).
  The EL0 comparison target is kwemu's AArch64 profile. The board adds
  the EL1 subset required by the configured kernel. Complete ISA coverage
  remains open. See [symbolic memory proofs](verification/README.md) for
  what has been verified across input ranges.

## Quick start

Tested on Linux x86-64 with [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19)
and Clang 21. Put the release directory on `PATH` with `std-store` beside
the executable. Blood is pre-alpha. The workspace lock pins the test-only
[verify package](https://github.com/anomalyco/blood/tree/v0.0.19/pkg/verify).
Run commands from this repository's root.

```sh
# Optional for the ignored toolchain already present in this checkout
export PATH="$PWD/.toolchain:$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"

blood pkg fetch
blood check
blood lint arm64 example guest linuxcpu linuxcpu/sv48 fullsystem
blood test
blood test --release
blood run example.main
blood run guest.main
# sum=39 retired=28 stop=SVC replay=identical
```

The [small example](example/main.blood) uses just the word interface.
The guest uses [sum.bin](guest/sum.bin), a 36-byte raw text section.
Reproduce it with Clang and LLVM (adjust the objcopy suffix for your install).

```sh
mkdir -p build
clang --target=aarch64-none-elf -c guest/sum.S -o build/sum.o
llvm-objcopy-21 -O binary --only-section=.text build/sum.o build/sum.bin
cmp guest/sum.bin build/sum.bin
```

## Embedding in Blood

```blood
let cpu = arm64.Cpu.el0()
cpu.pc = 0x1000
cpu.sp = 0x8000
let outcome = arm64.step(mut cpu, 0xd10043ff) // sub sp, sp, #16
// .Advanced, SP = 0x7ff0, PC = 0x1004, counter = 1
```

[Cpu](arm64/cpu.blood) contains X0–X30, SP, PC, NZCV, 32 vector registers
as low/high u64 pairs, FPCR, FPSR, TPIDR_EL0, a local exclusive monitor,
a retirement counter and profile settings. `Cpu.el0()` enables exit events,
counting and ordinary unaligned data accesses. The default `Cpu {}` retains
strict alignment and disables events and counting. In that mode the sum
guest stops before SVC after 28 instructions. In EL0 mode SVC retires as
instruction 29 and reports a syscall. BRK never retires.

- [step](arm64/cpu.blood) executes one caller-supplied u32 with no memory.
  A word it cannot execute returns `.Unsupported` with state unchanged.
- [tick](arm64/memory.blood) fetches at PC and can access guest memory.
  Use equally sized byte and permission slices with a nonwrapping base.
  Each byte has read, write and execute bits 1, 2 and 4. Fetch requires
  execute permission and four-byte alignment. Atomics require natural
  alignment. Transfers are little-endian. Faults report access, address,
  width and cause. A failing instruction preserves CPU and memory.
- [run](arm64/machine.blood) takes a u64 budget. Zero fetches nothing.
  The result includes the retired prefix and stop reason. `Machine` owns
  its mapping and offers `tick()`, `run(budget)` and `snapshot()`.
  Each `restore()` makes an independent copy including permissions and
  code. Reapply external events and mapping changes at the same boundaries
  for deterministic replay. Snapshots are in-memory only.

### Supported profile

| Area | Execution and boundaries |
| --- | --- |
| [Integer and control](arm64/INTEGER.md) | Immediate and register data processing, integer flags, shifts, bitfields, multiply/divide, conditional operations, branches, CRC32 |
| [Memory](arm64/LDST.md) | Literal, scaled, unscaled, pre/post-indexed, register-offset and pair transfers, sign extension, scalar and vector data |
| [Atomics](arm64/ATOMIC.md) | Exclusive and ordered accesses, CAS/CASP, LSE operations and optional LDAPR, single CPU only |
| [Scalar FP](arm64/FP.md) and [vector FP](arm64/VECTOR_FP.md) | Integer-based floating-point arithmetic, conversions, rounding and exception flags |
| [SIMD arithmetic](arm64/VECTOR_INT.md), [wide and indexed forms](arm64/VECTOR_LONG.md) | Packed integer operations, saturation, reductions, long and narrow results, indexed elements and dot products |
| [SIMD moves and memory](arm64/VECTOR_MOVE.md) | Lane copies, immediates, permutations, tables and structure transfers |
| [Vector extensions](arm64/VECTOR_CRYPTO.md) | AES, PMULL and SHA instruction families |
| [System and exceptions](arm64/system.blood) | EL0 register reads and writes, feature IDs, counter, hints, barriers, CLREX, cache operations including DC ZVA, SVC and BRK |

The default ISA mask `0xff` follows unkernel a406e9d. For 8c60aa6 use
`isa = 0x3ff` (adds JSCVT and ASIMDDP), `instruction_tbi = true` and
`ldapr = true`. Both versions retain data address tags. Separate
`data_tbi` support is opt-in. The [profile table](example/ABI.md) gives
exact bridge settings and tagged entry-PC behavior. The counter reads
retired instructions before the current word. Hints and barriers can
complete immediately. The flat-memory CPU has no MMU. The Linux adapter
adds a [software page-table walker](linuxcpu/mmu.blood). The [board](fullsystem/README.md)
has its own ARM stage-1 MMU. [SMP](multicore/README.md) uses atomic
operations and a shared transfer lock. Its memory ordering has limits,
particularly for concurrent kernel accesses. SVE and SME are unsupported.

## Native, Wasm and independent checks

[CI](ci/README.md) bootstraps the pinned toolchain and runs the core and
Linux tests on x86-64 Linux. To compare native interpreter throughput with
kwemu, see the [benchmark harness](bench/run.sh). The
[native integration harness](integration/README.md) uses hybrid dispatch
for comparison only.

Install Node 24, wasm-ld 21, Python 3 and [uv](https://docs.astral.sh/uv/).
For unkernel checks also use Zig 0.16.0, llvm-mc-21, llvm-objdump-21 and a
local Git checkout containing a406e9d. Builds read that revision with
`git archive` and write under `build/`.

```sh
uv venv .venv
uv pip install --python .venv/bin/python unicorn==2.1.4
tests/check.sh
# Or include the reference inventory, guest suite and hybrid adapter
uv pip install --target .toolchain/zig ziglang==0.16.0
tests/check.sh /absolute/path/to/unkernel
```

[The script](tests/check.sh) runs both Blood test profiles and the examples,
builds the native and Wasm bridges, and runs standalone comparisons including
the optional [Wasm block JIT](jit/README.md). Additional
[raw word sweeps and the 8c60aa6 comparison](coverage/README.md) and
[browser tests](browser/README.md) have separate commands.

```sh
mkdir -p build
blood build example --emit cdylib -o build/arm64.so --emit-header build/arm64.h
blood build example --target wasm32-unknown-unknown --emit cdylib -o build/arm64.wasm
node tests/full_wasm.mjs
```

The [bridge](example/bridge.blood) preserves the 34-u64 `arm64_step`,
`arm64_tick` and `arm64_run` API for X0–X30, SP, PC and NZCV. It rejects
instructions that need missing state. Use [the 110-slot ABI](example/ABI.md)
and the corresponding `_full` exports for EL0. Follow the generated C
header for thread registration and trap handling. Always check
`blood_last_trap_code` before using a native result. Traps can return zero.

## Verification is part of each instruction

Document accepted encodings, aliases, changed and preserved state. Add
edge and rejection tests, compare real instructions and full state with an
independent engine where feasible, and extend a finite invariant calling the
production code. Record assumptions, bounds, verdicts and gaps. Require
`Proved` and check graph counts. Report sampled comparisons separately.

### Exhaustive within the stated models

| Model | Domain and invariant |
| --- | --- |
| [Immediate routing](arm64/routing_tests.blood) | 32,768 one-step edges. Both widths, ADD/SUB, both flag and shift modes, immediates 1 and 4095 and all 32 × 32 register pairs. Check outcome and entire CPU against independently computed results. The fixed positive sources avoid wrap, zero and signed overflow. |
| [Other integer forms](arm64/integer_model_tests.blood) | 6,573 one-step edges covering all shift counts, wide move lanes and opcode values, branch conditions and selected operands. See [exact fixtures and reserved cases](arm64/INTEGER.md). |
| [Isolation](arm64/isolation_tests.blood) | 2,720 one-step edges. For a fixed 16-byte map at 256, vary start 254–273, four widths, load/store and one denied byte or none. X0 is the address, X1 the transfer register, offset zero. Check precise status, CPU and every byte, including overlapping code and rejected transfers. |
| [Replay](arm64/machine_tests.blood) | 1,025 states and edges, exhausting a four-instruction byte counter starting at 254 before the 1,100-state cap. At each state compare four retirements with a two-step run, snapshot and two more steps after restore. Mutating a sibling fork must leave the saved image intact. |
| [Register branch tags](arm64/profile_tests.blood) | 3,072 transitions. BR, BLR and RET via X30 with every tag, bit 55 and instruction TBI0 setting. Verify the complete CPU, including the link register, on one fixed low address. |
| [DC ZVA](arm64/system_tests.blood) | 4,160 transitions. Each of 64 offsets in one block with each single-byte write denial or full access. Check the entire CPU, stop, block and surrounding bytes. |

The linked instruction guides describe additional models for bitfields,
pair transfers, atomic operations, scalar and vector FP, saturation, shifts,
table lookup, structure transfers and vector extensions.

These models assume their fixtures, encoders, expected calculations, compiler
and checker. They do not prove arbitrary programs, operand values, mappings,
JIT translations or host adapters correct. As a negative control, allowing
CMN to write SP in an isolated copy caused a violation on `0x3100041f`.

### Empirical coverage

The [native inventory](coverage/REPORT.md) covers 19,518 words across
all nine allocated kwemu decoder groups. All 19,147 executed words or
events, 90 faults and 281 illegal outcomes agreed. The
[Wasm replay](tests/full_wasm.py) matched native on the same inputs.
The [raw census](coverage/README.md) sampled another 2,097,152 one-step
cases on a406e9d. These counts include rejections and may overlap.

Two differences remain against Unicorn 2.1.4. Blood follows kwemu for
[83 narrow signed atomic min/max results](arm64/ATOMIC.md) and
[two flushed-subnormal FJCVTZS flag results](arm64/FP.md).
See the [guest comparison](standalone/README.md) for whole-program evidence
and the [hybrid adapter results](integration/README.md) for the separate
fallback path.

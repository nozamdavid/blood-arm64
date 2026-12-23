# Native unkernel integration

This builds [unkernel at a406e9d](https://github.com/pithings/unkernel/tree/a406e9d3a6c491bafad70b48596d3ee6f66aee0e)
with a hybrid `kw_run` on Linux x86-64. The guest runs through unkernel's native
ELF and syscall harness, including its actual kwemu page tables, fault handling,
instruction budget and traps. The integration uses a single host thread. It
does not boot the Wasm Linux kernel or run unkernel's JIT or SMP.

## Reproduce

From the repository root, use Blood 0.0.19 and Zig 0.16.0. Supply a local Git
checkout containing the pinned unkernel commit. The script reads committed
sources with `git archive`, applies [the dispatcher patch](dispatch.patch) in
`build/unkernel/` and compiles there. It never writes to the source checkout.

```sh
# Optional when Zig 0.16.0 is absent from PATH
uv pip install --target .toolchain/zig ziglang==0.16.0

integration/run.sh /path/to/unkernel
```

The script also looks in `.toolchain/` for Blood. It uses Zig's native
`ReleaseFast` mode like upstream. The ELF harness expects fresh demand-paged
frames to contain zeroes. Zig's allocator fills them with 0xaa in
`ReleaseSafe`, which breaks musl startup even with the original interpreter.

## Dispatch and evidence

[The adapter](blood.zig) runs after kwemu checks alignment and fetches through
its MMU. The [full bridge](../example/ABI.md) receives X0–X30, SP, PC, NZCV,
V0–V31, FPCR, FPSR, TPIDR_EL0 and kwemu's enabled ISA mask. Only successful
register operations commit. A Blood runtime trap or invalid frame stops the
test. All memory instructions (including atomics), system and cache operations,
hints, barriers, exceptions and unallocated words go directly to kwemu.
Its existing `decode.exec` also handles any word Blood rejects. kwemu owns
the page tables, monitor, instruction count and syscall handling.
The dispatcher polls interrupts on every accepted branch
encoding, including untaken branches. No interrupt timing claims are made.

The script checks three paths.

1. [Direct comparisons](checks.zig) require Blood to handle 33 instruction
   words with each of 16 initial NZCV patterns, varying source operands
   along with the flags. All 528 resulting register files matched kwemu's
   original `runRef` with a budget of one. These include immediate and
   shifted arithmetic, logical instructions, wide moves, branches, vector operations,
   scalar FP, AESE and CRC32X.
2. [The shared sum guest](../guest/sum.S) first faults on an unmapped
   input page. After mapping it, the hybrid and original decoded tier agree
   on every subsequent one-word exit, registers, budget, retirement count
   and data page. Result 39, 22 Blood steps and eight kwemu attempts including
   the failed load. In this path kwemu retires SVC as
   instruction 29 and reports a syscall.
3. The script cross-compiles upstream's unmodified
   [hello.c](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/test/guest/a64/hello.c)
   as a static AArch64 musl ELF. It runs once on the original interpreter
   and again in upstream's lockstep mode, where the hybrid and reference each
   get their own memory. The harness compares events, instruction counts
   and all registers at slice boundaries, plus allocated memory at exit.
   The script checks matching stdout, exit 42 and use of both engines.
   Observed with seed 27 were 19 events, 8,478 retirements, 6,087 Blood
   steps and 2,398 kwemu attempts. Fault retries explain the excess attempts.

These are differential tests of specific programs and inputs. The adapter
copies registers for each instruction and prioritizes observability over speed.
The build consumes GPL-licensed unkernel sources only in the ignored build
directory. The standalone Blood package has no unkernel dependency.

# Blood CPU for unkernel

[The run loop](run.blood) executes AArch64 EL0 instructions in Blood using
[the standalone CPU](../arm64/cpu.blood). It implements the public
[unkernel ABI 7](https://github.com/pithings/unkernel/blob/8c60aa603a3e57e385b2abc7217702faf9a6cf81/include/kw_emu.h)
run contract for a single CPU. There is no kwemu import, decoder or fallback
in this module. The separate kernel Wasm instance handles Linux syscalls,
page faults, scheduling and signals. See [the browser guide](../browser/README.md)
for kernel integration. The [SMP build](../multicore/README.md) shares this
run loop, register adapter and page walker with a separate atomic RAM service.

## Build and test

Use Blood 0.0.19, Clang and wasm-ld 21, and Node 24. From the repository root
with the local toolchain installed, run

```sh
export PATH="$PWD/.toolchain:$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"
mkdir -p build
blood pkg fetch
blood test linuxcpu/sv48
blood build linuxcpu --target wasm32-unknown-unknown --emit cdylib -o build/linuxcpu.wasm
node linuxcpu/test.mjs
```

[The workspace check](../tests/check.sh) includes these checks along with the
native and Wasm regression suites. The Wasm package uses the linker flag
`--allow-undefined` for the four RAM imports. The permission predicate and
its model occupy a separate pure [workspace member](sv48/package.blood)
so native tests can link without the Wasm flag.

## Calling convention

Instantiate the module once and call `__wasm_call_ctors?.()` before first use.
[The RAM service](ram.blood) needs four synchronous functions in module
`env`. Reads take a u32 byte offset and return u32. Writes take an offset
and a u32 value and return nothing. Use little-endian access to **kernel RAM**
for `ram_read32`, `ram_write32`, `ram_read8` and `ram_write8`. A byte read
zero-extends. Interpret Wasm i32 addresses as unsigned in JavaScript.
The Blood module's own exported memory is separate.

`blood_run(cpu: u32, regs: u32, size: u32) -> u32` takes the byte offsets of
valid kernel-owned `kw_cpu` and `kw_regs` records and the size of kernel RAM
in bytes. The pointer fields in ABI 7 remain 64 bits. Within a call, keep
the RAM backing, mappings and task fixed. The CPU reads the physical bias,
PGD, IRQ pointer, budget and icount at offsets 0, 8, 16, 24 and 32. It writes
back budget, icount, the 24-byte event at offset 40 and the 800-byte task
register file, preserving its padding. No private CPU storage is required.

| Return and ev.kind | Result |
| --- | --- |
| 0 budget | No remaining instructions, PC at the next word |
| 1 syscall | SVC retired, PC advanced four bytes |
| 2 fault | PC unchanged, ev.addr on the failing page, ev.access 0 read, 1 write or 2 fetch |
| 3 illegal | PC unchanged, ev.addr is PC and ev.insn is the raw word |
| 4 breakpoint | Same payload as illegal, BRK unretired |
| 5 misaligned | Faulting PC or unaligned atomic data address in ev.addr |
| 6 interrupt | IRQ observed at an instruction boundary |

Only retired instructions consume budget and increment icount. CNTVCT_EL0
reads the pre-retirement count. IRQ polling runs on entry before the budget
check, at least every 64 instructions and after branch-class words. Every
entry starts with an empty exclusive monitor, including after a budget stop.
Use this interface for trap returns. Splitting a load/store-exclusive pair
across calls can cause the conditional store to fail.

## Address translation and limits

[The walker](mmu.blood) accepts the entire low 48-bit virtual range. It
adds the physical bias modulo 2⁶⁴ and checks RAM bounds before narrowing
to u32. It walks four levels of 512 little-endian PTEs and supports 4 KiB
leaves only. Access requires V, U and A plus the requested permission.
Stores also require D and R. W without R is reserved. The kernel handles
missing A or D bits. The CPU never edits PTEs.

The CPU caches one page translation per access kind for one call. It fetches
every word from live RAM, so stores through code aliases take effect on the
next fetch. [Execution against an empty data window](../arm64/memory.blood)
either finishes the word or reports the data address and width before any
state change. For an ordinary pair the loop includes both elements. It
translates the complete span before retrying against up to 64 bytes of
scratch space. Only a successful store commits changed bytes. The host must
supply ordinary RAM without device side effects or concurrent writers.

The profile is fixed at 8c60aa6 with ISA mask 0x3ff, LDAPR and instruction
TBI0. Entry PC and indirect targets ignore the high byte when bit 55 is clear.
Data pointers retain all bits. This implementation assumes RAM smaller than
4 GiB, one CPU, stable trusted kernel metadata and no SMP, huge pages, JIT,
or dynamic feature selection. It exports the run function only. The kernel
adapter is responsible for other ABI hooks. Invalid caller offsets are
outside the contract.

## Evidence

- [The verify model](sv48/pte_tests.blood) requires a Proved verdict,
  12,289 states and 12,288 edges. It compares the production PTE predicate
  with individual flag conditions for every combination of ten low bits,
  four levels and three access kinds at a fixed PPN. It does not prove
  the walk, cache, FFI, full instruction execution or boot.
- [The Node harness](test.mjs) makes 3,202 calls against synthetic kernel
  RAM. It checks the exact imports, all 3,072 leaf permission combinations,
  high VAs, negative physical bias, cross-page pairs, unaligned data,
  permission repair and retry, SIMD and DC ZVA, atomics, code aliases,
  counter wrap, trap payloads and preemption. It checks the page tables
  remain unchanged. Live Linux boot is a separate integration test.

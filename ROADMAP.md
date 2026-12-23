# Implementation status

The current target is unkernel's AArch64 EL0 interpreter profile. The
[standalone CPU](README.md#supported-profile) implements families in all
nine allocated top-level decoder groups. No mismatch remains in the
recorded kwemu inventories. Exhaustive ISA equivalence is open.

| Milestone | Evidence | Boundary |
| --- | --- | --- |
| Single step and flags | [Immediate routing](arm64/routing_tests.blood) covers 32,768 transitions. [Integer models](arm64/INTEGER.md) also cover shifts, conditions and bitfields. | Fixed fixtures and explicit encodings |
| Memory and replay | [Ordinary transfers](arm64/LDST.md), [atomics](arm64/ATOMIC.md), [structure transfers](arm64/VECTOR_MOVE.md), [counter replay](arm64/machine_tests.blood) and a sum guest returning 39 | One contiguous map, single CPU, host-supplied events |
| FP, SIMD and extensions | [Family guides](README.md#supported-profile), 19,518 words in the [native report](coverage/REPORT.md), complete [Wasm replay](tests/full_wasm.py) of that corpus | Samples include faults and illegal words. Two categories of Unicorn disagreement are documented. |
| Profile compatibility | [Two kwemu revisions](coverage/README.md#system-registers-and-newer-el0-profile), ID reads, JSCVT, DotProd, LDAPR, tagged branches and [34/110-slot APIs](example/ABI.md) | Data tags are preserved by both references. Rejected tagged entry PCs require care. |
| Standalone Linux userspace | [Static musl guests](standalone/README.md), ten hello syscall boundaries matched Unicorn. Eight more ELFs matched kwemu stdout and exit over 276,989,445 Blood retirements. | Test-only syscall handling, no general OS or dynamic linker |
| Wasm JIT | [1,759 checks](jit/README.md) and 771 independent budget prefixes | Optional 34-slot translator. Load-heavy loops were faster in the batched interpreter. |
| Native unkernel | [528 direct comparisons](integration/README.md), fault retry and 8,478 lockstep ELF retirements with 6,087 Blood steps and 2,398 kwemu attempts | Hybrid, includes retry attempts |
| Browser Linux | [Blood CPU](linuxcpu/run.blood) boots a [BusyBox shell](browser/README.md) without kwemu. A second boot runs eight static AArch64 tests under Linux and compares their output to reference fixtures. | The kernel itself is compiled to Wasm. One CPU, RAM only, no SMP or snapshot restoration. |
| Linux memory and events | [Page walks](linuxcpu/mmu.blood), [permission model](linuxcpu/sv48) and [ABI tests](linuxcpu/test.mjs) cover access bits, split transfers, faults, retries, traps and interrupts. | Single CPU. Translation caches and reservations are scoped to a kernel entry. |

## Next milestone

Exercise a larger Linux userspace with a dynamically linked loader and
persistent disk. Keep the CPU-only browser build independent of the
test-only reference engine.

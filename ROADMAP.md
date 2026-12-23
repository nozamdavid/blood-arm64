# Implementation status

The core targets unkernel's AArch64 EL0 interpreter profile. The board adds a Linux-capable subset of EL1. The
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
| ARM64 Linux | [Blood board](fullsystem/README.md) runs upstream 6.12 and [stock Alpine and Debian kernels](distros/README.md). | EL1 subset, 128 MiB RAM and selected modules. |
| Desktop and devices | [Guest framebuffer](distros/desktop.c), [VirtIO queues](fullsystem/virtio.md), [package downloads and SSH](net/README.md) | Simple desktop, persistent home, restricted network. |
| SMP and snapshots | [Native/Wasm replay](fullsystem/smp-test.mjs) and [browser disk snapshots](browser/README.md) | Interleaved execution on two virtual CPUs. Active network connections are external. |
| Full-system JIT | [EL0 block compiler](jit/BOARD.md) with invalidation and interpreter fallback | Optional, single CPU only. |
| Memory and events | [Symbolic checks](verification/README.md) cover mapping bounds, permission indexing and byte routing. [ABI tests](linuxcpu/test.mjs) exercise faults and retries. | The solver checks a handwritten model. Successful page translations are assumed for byte routing. |
| CI and performance | [Local bootstrap](ci/README.md) and [native comparisons](bench/run.sh) run from the project root. | Performance depends on the processor, compiler and guest workload. |

## Further work

Track unsupported instructions and architectural features independently of
successful Linux boots. Expand [symbolic verification](verification/README.md)
beyond descriptor arithmetic and exception state to TLB lifetimes and
exclusive-monitor invalidation across CPUs. Test more kernel configurations,
multicore workloads and graphical programs.

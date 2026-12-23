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
| ARM64 Linux | [Blood board](fullsystem/README.md) boots the upstream 6.12 Image on native and Wasm hosts, runs a shell, delivers interrupts and powers off via PSCI. | One CPU, 128 MiB, configured kernel and initramfs. No block or network devices on this board. |
| Browser distributions | [BusyBox, Alpine and Debian](browser/README.md) run ARM64 programs including dynamic loaders without kwemu. Reboot tests read back data from ext4. | Linux is compiled to Wasm here. Distribution disks are per origin. Guest HTTP is limited to named routes. |
| SMP and snapshots | [Two CPU workers](multicore/README.md) run a contention test and resume a live shell and files from a snapshot. | Separate unkernel build. Host-dependent scheduling. No external disks or network in this mode. |
| Memory and events | [Symbolic checks](verification/README.md) cover mapping bounds, permission indexing and byte routing. [ABI tests](linuxcpu/test.mjs) exercise faults and retries. | The solver checks a handwritten model. Successful page translations are assumed for byte routing. |
| CI and performance | [Local bootstrap](ci/README.md) and [native comparisons](bench/run.sh) run from the project root. | Performance depends on the processor, compiler and guest workload. |

## Further work

Extend the privileged board's device support to cover a writable block
device and additional kernel configurations. Track unsupported instructions
and architectural features independently of successful Linux boots. Expand
verification to the page-table walk, exception entry and return, and
exclusive-monitor invalidation across CPUs.

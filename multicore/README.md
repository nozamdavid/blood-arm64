# SMP Linux and VM snapshots

This is a separate build of the pinned unkernel Linux 7.3.8+ image. Linux
runs as WebAssembly. One Blood AArch64 EL0 interpreter per CPU executes
the guest's userspace programs. The default here is two CPUs, 256 MiB of
shared RAM and a BusyBox initramfs.

## Build and test

Use the repository toolchain with Blood 0.0.19, Clang and LLD 21, Node 24
with JSPI and npm. From the repository root run

```sh
npm --prefix browser ci --ignore-scripts
npm --prefix browser run build:multicore
npm --prefix browser run test:multicore
```

[The Node integration test](test.mjs) assembles [an AArch64 ELF](contend.S)
and transfers it over the console. The program uses clone with CLONE_VM,
pins one task to each CPU, verifies placement with getcpu and races LDAXR /
STLXR and LDADDAL against a shared counter. Success requires exactly 20,000
increments. It also checks CAS, CASP and pair exclusives. With an empty
CPU module the kernel must trap before the shell starts. The test snapshots the live shell, modifies its state, stops the
VM, restores into fresh workers and checks its PID, current directory,
shell variable and file contents. It reruns the contention test and powers
off. A damaged image and one with the wrong CPU count must fail.

## Embedding

[The build script](../browser/multicore-build.mjs) places the SDK, licenses,
Blood CPU, Linux module and client under `build/multicore/runtime/`. Use the
[browser server](../browser/serve.mjs) with the normal browser build or serve
this runtime over localhost or HTTPS with COOP `same-origin` and COEP
`require-corp`. The client needs JSPI, module workers, shared Wasm memory
and Atomics.waitAsync. It keeps CPU 0 in a dedicated worker.

```js
import { createMachine } from "/multicore/client.mjs";

const decoder = new TextDecoder();
const options = {
  cpus: 2, memoryMiB: 256,
  onOutput: chunk => console.log(decoder.decode(chunk, {stream: true})),
  onStats: totals => console.log(totals.perCPU.map(cpu => cpu.blood))
};
const vm = await createMachine(options);
vm.write("cat /sys/devices/system/cpu/online\n");
// Wait for the shell to finish the command before saving.
```

Call `const bytes = await vm.snapshot()` once Linux has booted. The running
machine continues. To roll back, call `await vm.stop()` and then
`await createMachine({...options, restore: bytes})`. The result also supports
`resize(cols, rows)` and the `exited` promise. Output already sent to a
terminal and host diagnostic counters are outside the VM. Send a newline to
redraw a previously visible shell prompt. For Node, see the direct call to
`createLocalMachine` in the test. Both hosts accept one or two CPUs.

## Execution and restore boundaries

- [The kernel adapter](../browser/multicore-kernel.mjs) reconstructs the
  pinned SMP kernel before replacing the inlined user execution loop.
  It deletes 1,279 engine functions, 1,027 table entries and the JIT imports.
  All CPU workers require the Blood dispatch import. Linux retains its IRQ
  paths, scheduler, task parking and primary and secondary resume entries.
- The build assembles a private Blood workspace under `build/multicore/src`
  from the common [run loop](../linuxcpu/run.blood), register and MMU code,
  the arm64 package and [SMP RAM service](ram.blood). The normal linuxcpu
  build retains its original four RAM imports.
- [Each worker](dispatch.mjs) uses private interpreter memory. The CPUs run
  concurrently. A shared lock serializes individual EL0 data transfers,
  including register-pair atomics. Shared physical 16-byte reservations
  detect peer stores even through virtual aliases or with unchanged data.
  Each trap return clears the local exclusive monitor. Aligned PTEs, IRQ
  words and memory lanes use atomic accesses. Read-modify-write operations
  up to eight bytes retry against concurrent Linux writes with compare/exchange.
  Linux itself does not take the EL0 transfer lock. A 16-byte transfer can
  be observed as two lanes by kernel code. The monitor cannot detect a
  kernel write that changes a value and restores it before the next check.
  This is a functional SMP implementation with host-dependent scheduling.
- [Saving](machine.mjs) uses Linux's coordinated park point. All CPU register
  state has returned to guest RAM by then. Temporary interpreter stacks,
  translation caches and reservation records can be discarded. The SDK saves
  nonempty RAM pages and kernel device state. Linux may reject a snapshot
  when a task cannot park. Restore requires matching memory size, CPU count
  and the fingerprint of both compiled Wasm binaries. External storage and
  networking are disabled in this configuration.
- **Restore only your own trusted snapshots.** These contain live VM memory,
  including guest secrets. The file is the SDK snapshot with a 32-byte
  SHA-256 checksum appended for accidental corruption detection. Anyone
  who modifies the file can replace the checksum.

# Linux guest JIT

The optional single-CPU board build compiles hot AArch64 EL0 instructions to
WebAssembly at runtime. The compiler and address checks are written in Blood.
The JS host instantiates generated functions, caches them and accounts for
their retired instructions. Linux, the board and the interpreter run in the
same Blood Wasm instance with no external emulator.

## Run

From the repository root, use the same Blood compiler, wasm-ld and Node
setup as the [board](../fullsystem/README.md).

```sh
# Prepare the Linux Image, DTB and initramfs once if they are missing.
fullsystem/build.sh

node jit/build-board.mjs
node jit/board-test.mjs
node jit/board-run.mjs 'uname -m' 'seq 500 | wc -l'
node jit/board-bench.mjs
node jit/board-bench.mjs --virtio
```

[The build script](build-board.mjs) creates a disposable workspace under
`build/jit-board`, adds the compiler and a second copy of the interpreter loop
with a hot-PC check, and writes `build/jit-board/board.wasm`. The script
checks the source markers it uses. Changes to the board loop may require
updating those markers. The standard `board_run` export remains available
for baseline measurements. The build and differential tests also work
without boot assets.

[The CLI](board-run.mjs) sends one shell command per argument, waits for
the normal BusyBox prompt between commands and appends `poweroff -f`.
With no arguments it runs `uname -a` and a checksum pipeline. Serial output
goes to stdout and counters to stderr. Set `GUEST_CYCLES` to change the
500 million cycle limit between prompts.

## Node or browser host

Pass bytes for the JIT board module and the normal Linux boot files. This
example assumes imports relative to the repository root.

```js
import { createBoard } from "./fullsystem/host.mjs";
import { createRunner } from "./jit/board.mjs";

const stats = {};
const board = await createBoard({
  wasm, image, dtb, initramfs,
  createRunner: e => createRunner(e, { stats }),
});
const slice = board.run(250000);
console.log(slice.output, stats);
```

The host accepts `createRunner` directly when counters are unnecessary.
Omitting it selects the interpreter. Two-CPU configurations always use
the interpreter. The single-CPU host supports both 768 slots and the
1024-slot VirtIO layout. The board module and [runner](board.mjs) have
no Node dependencies. Use a host that allows dynamic Wasm compilation.
A WebAssembly compile error disables further translation for that instance.
Unexpected runtime traps propagate because the block may already have
modified the guest. The runner assumes trusted host code, synchronous
device service and exclusive, non-shared Wasm memory. Snapshots contain
only guest and board state, so restored boards start with a cold cache.

## Execution

* [Blood dispatch](dispatch.blood) samples nonsequential entries and slice
  starts. The default `threshold` is 128 prior visits in a 4096-entry
  direct-mapped table. The `minWords` option defaults to four. These are
  optimization hints. A cold or rejected PC keeps running in Blood.
* [The emitter](emit.blood) decodes up to 128 instructions within one
  4 KiB executable page. It emits the Wasm function body and the offset
  of each guest instruction. The host supplies the Wasm module header
  and imports for the board memory and the Blood address resolver.
  Direct forward branches can connect noncontiguous code. For a conditional
  jump, a different outcome returns the exact executed prefix. Backedges
  to the start can iterate inside Wasm while a full iteration fits.
* Supported instructions include W/X ADD/SUB with optional flags, shifted
  logical operations, MOVN/Z/K, MADD/MSUB, UBFM, immediate ROR, B/BL,
  all B.cond conditions, CBZ/CBNZ and TBZ/TBNZ. Scalar byte, halfword,
  word and doubleword loads and stores support unsigned scaled, signed
  unscaled, pre/post-index and selected register offsets. System calls,
  FP/SIMD, atomics, indirect jumps, unsupported encodings and EL1 execution
  use the board interpreter.
* The board takes pending IRQs before dispatch. Runs stop by the next timer
  transition or the slice budget. Masked IRQs, tagged or misaligned PCs
  and an enabled PC stop use the interpreter. The original periodic timer
  check phase survives transitions between compiled and interpreted code.
* Every generated data access uses the board MMU with EL0 permissions.
  Only checked offsets into RAM can reach a Wasm load or store. The
  interpreter handles split pages, MMIO, translation failures and writes
  to the active physical code page, even through a virtual alias. It
  retries that instruction with its original PC and registers.
* A per-board FIFO cache holds at most 256 traces. Each entry rechecks
  execute translation and compares every compiled instruction at its
  current physical location before use. This covers host changes, guest
  stores, DMA and remaps. During a synchronous call no device, other CPU
  or compiled store can change the active code page.

## Evidence

[The differential test](board-test.mjs) checks 657 cases against the
same module's interpreter, including register aliases, flags, budgets,
timer IRQs, traps, code modification, a four-level MMU walk, permission
revocation, remaps and VirtIO notification. It compares stop status,
all 1024 board slots and the 64 KiB RAM region used by the cases. A
separate test simulates a host denying dynamic compilation.

[The Linux benchmark](board-bench.mjs) boots two boards, creates a
128 KiB zero-filled file in each and alternates execution order. It
checks identical serial output, counters and board slots after each
command and compares all 128 MiB of RAM after shutdown. The VirtIO
variant also checks that Linux recognized the block device.

Example command-to-prompt medians on Linux x86-64, Ryzen 9 9950X3D,
Node v24.23.0, Linux guest 6.12.0 and BusyBox 1.35.0, with one warmup
and five measured runs per command, without VirtIO.

| BusyBox command | Interpreter | JIT | Speedup |
| --- | ---: | ---: | ---: |
| `sha256sum /tmp/data` | 183.05 ms | 48.59 ms | 3.77× |
| `wc -l /tmp/data` | 148.64 ms | 140.14 ms | 1.06× |
| `gzip -c /tmp/data >/tmp/out.gz && echo compressed` | 224.24 ms | 214.41 ms | 1.05× |

These are warm workload timings. They exclude boot, file setup and
the first invocation. The checksum loop benefits from long runs inside
one Wasm function. Shorter traces pay more host crossings and revalidation,
and can run slower. The smaller differences are within the observed timing
variation. These tests establish agreement on the exercised paths only.

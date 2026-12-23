# AArch64 to WebAssembly block JIT

For real Linux guests, see the [Blood compiler and standalone board JIT](BOARD.md).
The following instructions cover the separate flat-memory example.

This optional JavaScript host compiles AArch64 blocks at runtime using the
standard WebAssembly API. It shares the guest register frame with the Blood
interpreter. The standalone Blood library has no JavaScript dependency.

From the repository root with Blood, wasm-ld and Node installed, run

```sh
mkdir -p build
blood build example --target wasm32-unknown-unknown --emit cdylib -o build/arm64.wasm
node jit/test.mjs
node jit/bench.mjs
```

## Embedding

```js
import { Engine } from "./jit/engine.mjs";

const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const e = instance.exports;
e.__wasm_call_ctors?.();
const m = new Engine(e, 0x10000n, 4096);
try {
  m.data.set([0x00, 0x04, 0x00, 0x91]); // ADD X0,X0,#1
  m.perms.fill(4, 0, 4);                // execute this word
  m.slots[32] = 0x10000n;
  const { status, steps } = m.run(1);   // 0, 1
  console.log(m.slots[0]);              // 1n
} finally {
  m.close();
}
```

Pass `{ jit: false }` as a fourth constructor argument to interpret every
word via `arm64_tick`. The `runInterpreted(budget)` method runs a whole
unsigned 32-bit instruction budget in a single call to `arm64_run`. The mapping begins at a BigInt base and holds one
permission mask per byte (R=1, W=2, X=4). The constructor rejects wrapping
ranges. All storage starts zeroed. The 34 slots hold X0–X30, SP, PC and NZCV.
Use the views only while the engine is open and reacquire them after operations
that may grow memory, including allocating another engine.

`run(budget)` takes a nonnegative safe integer and returns the status and
number of retired words. Zero means the budget ran out. Other values come
from the [Blood bridge](../example/bridge.blood). Unsupported words return 1,
invalid state returns 2 and alignment, bounds and permission faults return 3,
4 and 5 respectively. A rejected instruction does not retire. The caller
decides how to handle exits, including SVC.

## Execution and invalidation

[The compiler](compiler.mjs) emits a Wasm binary per block and instantiates it
with just one import, the Blood instance's linear memory. Generated loads and
stores use constant slot offsets from the host frame pointer. The translator
handles W/X ADD, ADDS, SUB and SUBS immediate and shifted register forms,
MOVZ, B, B.EQ, B.NE, CBZ and CBNZ. It stops at a branch, a 32-word limit,
a non-executable span or an unhandled encoding. It writes PC once on exit.

[The dispatcher](engine.mjs) runs only whole blocks within the remaining
budget. It calls Blood for short tails, fetch faults, loads, stores, other
instructions and reserved encodings. Speculative fetch checks never raise
guest faults. A dynamic Wasm compilation error disables translation for that
engine before any state is changed. Unexpected Wasm execution traps propagate
to the host because rerunning a partially executed block would be unsafe.

Each engine caches at most 256 blocks by start offset, with FIFO eviction.
On every cache lookup it rechecks the exact bytes and execute permission of all four
bytes of every instruction. This catches guest stores and host edits,
including permission revocation in the middle of a block. A block branching
to itself can repeat without a lookup while the current budget permits.
Translated instructions cannot write code or change permissions. A return to
the host or interpreter ends that optimization. Execution assumes
exclusive, non-shared Wasm memory, synchronous dispatch, little-endian typed
array views and a trusted host. There is no concurrent guest mutation or
mid-block interrupt handling. The example was exercised under Node only.

## Evidence and limits

[The test](test.mjs) runs both Blood interpreter paths and the JIT from matching states and compares
exit status, retired count, all 34 slots, guest bytes and permissions. Its
1,759 comparisons include arithmetic boundaries, invalid encodings, branch
targets, 128 seeded blocks covering every compare-branch width and register
field, PC wrap, faults, guest code replacement and execute revocation. It
runs [sum](../guest/sum.S) at every budget through SVC for counts 0 and 5.
For the five-element input the JIT retires 22 translated instructions in six
block invocations. Blood handles five loads, a store, and the final SVC exit.
The result is 39 after 28 retired words. These tests establish agreement on
the selected cases. They do not prove translator correctness or check the
underlying interpreter against an independent ISA implementation.

[The benchmark](bench.mjs) rotates execution order, excludes two warmups
including compilation, and reports medians of nine runs. It checks matching
state after each run. One Linux x86-64 run on Node v24.23.0 gave

| Workload | Retired | Blood tick | Blood run | JIT |
| --- | ---: | ---: | ---: | ---: |
| 32-word arithmetic loop | 640,000 | 31.75 ms | 8.81 ms | 0.24 ms |
| Sum 100,000 ones | 500,003 | 33.91 ms | 10.01 ms | 73.64 ms |

Tick crosses the JS/Wasm boundary per instruction. Run keeps the interpreter
loop inside Wasm and is the more useful baseline. The arithmetic loop stays
inside one translated block, and Wasm can optimize its 30 repeated additions.
The sum uses the interpreter for each load, crossing the boundary and
revalidating a four-word block each iteration. For that workload Blood run
was much faster. These timings depend on hardware, engine and workload.
They exclude cold compilation and give no native performance comparison.

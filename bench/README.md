# Blood against kwemu, by the clock

Ten AArch64 kernels run on kwemu and on two builds of the Blood CPU, natively
and as WebAssembly. Each engine gets the same code bytes, registers, addresses
and data. Each table stops if any engine's retired count or final state
(X0–X30, SP, PC, NZCV, V0–V31, FPCR, FPSR, TPIDR_EL0 and the whole data
window) differs from the others.

```sh
bench/run.sh /path/to/unkernel          # optional: --runs 11 --only sum,copy
```

The unkernel checkout must contain a406e9d and is only read with
`git archive`. Everything is built under `build/bench/`. Needed: the Blood
toolchain in `.toolchain/`, Zig 0.16.0, Clang 21 with ld.lld, wasm-ld and
llvm-objcopy, Python 3 and Node 24. `BENCH_TARGETS=native` or `wasm` runs one
half. `BENCH_BASELINE` picks the "before" revision (interpreter-baseline).

## Engines

| Name | What runs |
| --- | --- |
| `blood-before`, `blood-after` | `arm64_run_full` from [the bridge](../example/ABI.md), at the baseline revision and the working tree. Flat memory with one permission byte per guest byte. |
| `kwemu-ref` | kwemu's one-instruction reference interpreter, the closest design to Blood. |
| `kwemu-tier` | kwemu's decoded-block interpreter, its default without a JIT. |
| `kwemu-jit` | The same with kwemu's wasm JIT (WebAssembly only). |
| `linux-before`, `linux-after` | [linuxcpu](../linuxcpu/README.md), the browser adapter, with its page-table walk and host RAM imports, around each CPU. |

kwemu is built `ReleaseFast` for x86-64-v3, Blood's default CPU level, and
translates every access through Sv48 page tables. The flat Blood bridge does
not, so it has less work per access than kwemu. The `linux-*` engines do walk
page tables.

[The kernels](guests/) cover loads and stores of several widths, register
arithmetic, branches, calls, SHA-256 and scalar floating point, each 20–53
million instructions. They are loops built for this comparison. They do not
represent a Linux workload: no system calls, faults or atomics, and code and
data fit in a few pages.

## Results

2026-12-23, Ryzen 9 9950X3D, Linux 7.0, Blood 0.0.19, Zig 0.16.0, Node 24.
Million guest instructions per second, median of 11 native or 7 wasm runs.
Other work was running on the machine (load about 6 of 32 threads).

### Native (thread CPU time, pinned to the quietest core)

| Workload | kwemu-tier | kwemu-ref | blood-before | blood-after |
| --- | ---: | ---: | ---: | ---: |
| sum | 793 | 117 | 117 | 206 |
| copy (X pairs) | 968 | 85 | 69 | 127 |
| copy_q (Q pairs) | 797 | 110 | 71 | 119 |
| bytes | 718 | 117 | 111 | 193 |
| alu | 571 | 137 | 124 | 195 |
| sieve | 928 | 128 | 117 | 209 |
| sort | 828 | 125 | 118 | 209 |
| calls | 689 | 99 | 95 | 160 |
| sha | 967 | 132 | 118 | 203 |
| fp | 332 | 105 | 79 | 119 |
| **geometric mean** | **729** | **114** | **100** | **170** |

Blood is 1.71 times its baseline and 1.48 times kwemu's reference
interpreter. kwemu's decoded tier is still 4.3 times faster than Blood.
(Max − min) / median was at most 6.3% in any cell.

### WebAssembly (wall time, unpinned, 2 million instruction slices)

| Workload | kwemu-jit | kwemu-tier | kwemu-ref | blood-before | blood-after |
| --- | ---: | ---: | ---: | ---: | ---: |
| sum | 1318 | 504 | 77 | 85 | 136 |
| copy | 1151 | 568 | 65 | 54 | 85 |
| copy_q | 1180 | 472 | 73 | 55 | 80 |
| bytes | 1325 | 489 | 81 | 83 | 128 |
| alu | 2721 | 420 | 91 | 90 | 123 |
| sieve | 1556 | 608 | 85 | 90 | 133 |
| sort | 1730 | 600 | 79 | 89 | 136 |
| calls | 1196 | 448 | 74 | 69 | 106 |
| sha | 1890 | 583 | 94 | 88 | 131 |
| fp | 267 | 216 | 71 | 59 | 75 |
| **geometric mean** | **1265** | **474** | **78** | **75** | **111** |

Blood is 1.48 times its baseline and 1.41 times `kwemu-ref`. The tier is 4.3
times faster than Blood and the JIT 11 times. Single slow samples were common
in wasm, so read the medians.

Behind the browser adapter the gain is much smaller: 26.6 to 29.4 MIPS
(1.11 times) with the adapter at 538f178, and 28.4 to 31.0 (1.09 times) with
the adapter at interpreter-baseline. Memory-heavy kernels stay near 10 MIPS. The adapter
first executes each load or store against an empty window, then copies bytes
through one host call each and executes it again. That path, not the CPU,
limits memory throughput in the browser.

## What changed in the CPU

No change to `Cpu`, the exported ABI or `linuxcpu`.

1. **Force the per-instruction chain to inline** (`tick`, `retire`,
   `dispatch`, `execute`, the integer, branch and transfer functions). Before,
   each step passed `Tick`, `Option<Fault>` and the transfer plan through
   memory across several calls. This is the largest part of the gain.
2. **Constant transfer widths.** `validate_data` specializes 1, 4, 8 and 16
   bytes, so the inlined `validate_span` needs no divide for the alignment
   check and unrolls its permission loop. `validate_span`'s body is unchanged
   and remains the only gate.
3. **Word loads** in `read_le`, and constant-count byte stores in `write_le`.
4. `retire` returns `.Advanced` as a fresh value instead of reloading the
   enum it was handed.

Compiler flags `--opt 3` and `--lto thin`, tried before the inlining change,
gained under 1% on four kernels and are not used. The cost of inlining is size: the wasm bridge grew from 70,639
to 79,660 bytes, `linuxcpu.wasm` from 73,056 to 81,057 and the native library
from 141,880 to 149,496.

## Checking correctness

- Every benchmark sample is compared as above.
- [diff.py](diff.py) runs random words, permissions, bases and boundary
  addresses through the baseline and the new library and requires identical
  status, retired count, frame, memory and permissions.
  3,000,000 cases matched with no runtime trap. With the 16-byte permission
  check deliberately narrowed to 8 bytes, it reported a difference at case 491.

  ```sh
  python3 bench/diff.py build/bench/blood-base.so build/bench/blood-head.so \
      --corpus build/coverage/words.txt
  ```

- [transfer_width_tests.blood](../arm64/transfer_width_tests.blood) covers
  widths 1, 2, 4, 8 and 16 with each byte denied in turn.
- `tests/check.sh /path/to/unkernel` passed on baseline interpreter-baseline plus these CPU
  changes, including the 19,518-word kwemu inventory with no differing or
  unsupported word.

## Where the rest of the gap is

kwemu's tier decodes a block once and reuses it. Blood fetches, checks four
permission bytes and decodes on every step. Closing that needs a decoded-block
cache with invalidation on writes and permission changes, which is a design
change and not a hot-path fix. For the browser, fixing the adapter's memory
path comes first.

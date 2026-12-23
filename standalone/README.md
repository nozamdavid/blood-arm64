# Static musl guest on Blood alone

This acceptance test compiles unkernel’s
[hello.c](https://github.com/pithings/unkernel/blob/a406e9d3a6c491bafad70b48596d3ee6f66aee0e/test/guest/a64/hello.c)
for AArch64 Linux with musl. The executable starts at its ELF entry point.
Every guest instruction, including musl startup, TLS setup, SIMD string
operations and SVC, runs through Blood’s [full native bridge](../example/ABI.md).
There is no kwemu fallback. Python provides the initial process image and
responds to syscalls.

## Run

From the repository root on Linux, use Blood 0.0.19, Clang, Zig 0.16.0,
Python 3.10+ and an unkernel checkout containing commit
`a406e9d3a6c491bafad70b48596d3ee6f66aee0e`. The script reads only the guest
source and license from that revision using `git archive`. It builds under
`build/standalone/` and checks exact stdout and exit status.

```sh
standalone/run.sh /path/to/unkernel
python3 standalone/test_host.py
```

The guest exits with 42. A passing script returns 0. The output here was

```text
hello from a64: argc=2
argv[0] = hello.elf
argv[1] = from-blood
HOME=/
tls=42 buf=xxxcopyxxxxxxxxxxxxx len=20
```

To run the same ELF directly with other arguments, use
`python3 standalone/host.py build/standalone/arm64.so build/standalone/hello.elf one two`.
This command returns the guest’s own exit status.

## Independent comparison

The optional [Unicorn check](check.py) runs each engine separately with the
same ELF, initial state and syscall policy. With the project’s differential
test environment installed, run

```sh
uv pip install --python .venv/bin/python unicorn==2.1.4
.venv/bin/python standalone/check.py build/standalone/arm64.so build/standalone/hello.elf
```

The two inputs exercised different argument counts and environment strings.

| Arguments after argv[0] | HOME | Retired | Syscalls | Exit |
| --- | --- | ---: | ---: | ---: |
| `from-blood` | `/` | 8,456 | 5 | 42 |
| `second run` | `/guest` | 9,792 | 5 | 42 |

Both runs matched before every syscall response on retired count, X0–X30,
SP, PC, NZCV, V0–V31, FPCR, FPSR, TPIDR_EL0 and a SHA-256 digest of the
entire mapped image. The test also compares syscall numbers, stdout and
exit status. This compares CPU behavior at those boundaries. The engines
share the ELF loader and host policy, and the test does not check every
intermediate state or establish general Linux compatibility.

## Scope of the test host

[host.py](host.py) accepts a little-endian AArch64 static ET_EXEC with
disjoint 4 KiB load pages and mapped program headers. It copies PT_LOAD
contents, zeroes BSS and maps permissions from ELF flags. A guard page
precedes the 1 MiB read/write stack. The stack contains argc, argv, HOME,
and a small auxiliary vector with deterministic test bytes for AT_RANDOM.
The limit is 32 MiB for the image and one million retired words per run.

The host accepts Linux SVC #0 only. It models one thread for set_tid_address,
returns ENOTTY for stdout TIOCGWINSZ, checks readable buffers for stdout
writev (64 KiB total), and captures exit or exit_group. No guest syscall
is forwarded to the host OS. Unknown calls, unsupported words, faults and
budget exhaustion stop the test with an error. The host is for trusted
test fixtures. It provides no dynamic linker, filesystem, heap service,
signals, real entropy, scheduling or general process isolation.

## Whole-program instruction tests

[The suite](suite.sh) builds eight more static AArch64 musl ELFs directly
from the same upstream revision. Run the entire comparison with
`tests/check.sh /path/to/unkernel`. To repeat only this part after building
the native bridge and running [the integration script](../integration/README.md),
use the following commands.

```sh
standalone/suite.sh /path/to/unkernel
python3 standalone/test_host.py
```

The reference process runs each ELF with kwemu's `--ref` interpreter and
checks that the hybrid dispatcher saw zero words. The Blood process loads
only the native Blood bridge. The script requires both exits to be zero and
compares all stdout bytes, including the guests' per-form result hashes.
The generated binaries, logs and outputs are in `build/guests/`.

| Guest | Blood retirements | Syscalls |
| --- | ---: | ---: |
| atomictest | 291,574 | 8 |
| cryptotest | 507,362 | 6 |
| fptest | 128,414,300 | 9 |
| inttest | 1,950,949 | 8 |
| lsetest | 74,104,819 | 17 |
| simdfptest | 22,090,059 | 9 |
| simdmovetest | 8,149,888 | 24 |
| simdtest | 41,480,494 | 14 |

All eight outputs matched over 276,989,445 Blood retirements. The counts
describe Blood execution. This check compares program results, without
comparing every intermediate state or requiring identical host layouts.
The SIMD enumerators report 6,228 integer words and 1,266 FP words.

The [suite host](suite.py) allows up to 500 million retirements per ELF.
It accepts one specific anonymous private 4 KiB guest mapping and its
matching unmap so guests can rewrite and execute instruction trampolines.
An extra inaccessible page separates it from the stack. RWX applies to
guest permission bytes only. The host never executes that buffer as native
code. The original hello host still rejects these two syscall numbers.

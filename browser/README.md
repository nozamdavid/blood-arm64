# Linux console in a browser

The console has two ways to run Linux. When the [ARM64 board](../fullsystem/README.md)
is built, it is the default. Blood executes an upstream Linux 6.12 ARM64
kernel and BusyBox at EL1 and EL0. Its WebAssembly module has zero imports.
A [worker](site/board-worker.mjs) loads the Image, device tree and initramfs,
relays PL011 bytes, and yields during guest idle. The guest has 128 MiB of
volatile RAM, one CPU and no network. Use `poweroff -f` to shut it down.

The other machines use unkernel's WebAssembly Linux 7.3.8+ port. The
[Blood CPU](../linuxcpu/run.blood) executes all AArch64 userspace code
including init, BusyBox and dynamically linked programs. No browser
machine has a kwemu fallback.

## Run

Use the [root toolchain](../README.md#quick-start) with Blood 0.0.19,
Clang, wasm-ld and ld.lld 21, Node 24, npm and a Chromium browser with
WebAssembly JSPI for the unkernel machines. Run from the repository root.
See [board prerequisites](../fullsystem/README.md) for the kernel build.

```sh
npm --prefix browser ci --ignore-scripts
fullsystem/build.sh
node fullsystem/test.mjs
npm --prefix browser run build:board
npm --prefix browser run build
npm --prefix browser test
npm --prefix browser start
```

Open [the console](http://localhost:4179/) and wait for `blood-arm64 #`.
The [standalone site](http://localhost:4179/board/) under `build/browser/board/`
only needs static HTTP hosting with module MIME types. Its payload contains
the terminal, board, guest boot files, kernel configuration and notices. No
SDK or unkernel Wasm binary is loaded. Refresh this directory with
`npm --prefix browser run build:board` after rebuilding board assets.
Before redistributing the kernel or BusyBox, review the notices and
corresponding source requirements.

Skip the three board commands for just the unkernel machines. The
[BusyBox machine](http://localhost:4179/?distro=base) has 256 MiB of RAM
and a `base ~ #` prompt. The server binds to loopback. Set `PORT` to change the port. The build looks
for the compiler in `.toolchain` and on `PATH`. Rebuild after changing the
interpreter, adapter or UI.

```sh
uname -smr
seq 10 | awk '{n+=$1} END{print n}'
echo browser-ok > /tmp/roundtrip
cat /tmp/roundtrip
```

The pipeline prints 55.
Use **Power off** to halt the guest and **Restart** to boot a fresh one.

## Distributions, storage and networking

Run these commands after the browser build and before starting the server.
Restart an existing server to make newly installed images available.

```sh
npm --prefix browser run images
npm --prefix browser run test:distros
```

[The installer](distros.mjs) downloads the pinned Alpine and Debian EROFS
images through the SDK. It verifies SHA-256 before installation and the server
checks both size and digest at startup. The server supports HTTP byte ranges.
Select [Alpine](http://localhost:4179/?distro=alpine) or
[Debian](http://localhost:4179/?distro=debian) to try their native ARM64
dynamic loaders and package tools. The [test](distros-test.mjs) boots and
reboots each image from loopback under Node, checks `apk --version` or
`apt --version`, exercises guest TCP and reads a marker back from ext4.

Each distribution gets a separate ext4 data disk in IndexedDB for the
current browser origin. Clearing site data or eviction can lose that disk.
Use **Power off** before closing a tab and wait for the guest to report a
clean disk. Append `&data=0` for an ephemeral session.

The single-CPU unkernel guests have restricted HTTP networking. Try
`wget -qO- http://vm.local/` for the local test route or
`wget -qO- http://deb.debian.org/debian/README` to reach a public mirror.
[The bridge](serve.mjs) forwards GET and HEAD under the configured Alpine,
Debian and Debian Security mirror paths over HTTPS. Arbitrary destinations,
redirects, guest TLS and inbound connections are unavailable. Some package
manager defaults require protocols outside these routes. Use `?net=0` or
append `&net=0` to disable the network.

## Two CPUs and snapshot restore

```sh
npm --prefix browser run build:multicore
npm --prefix browser run test:multicore
```

Open [BusyBox with two CPUs](http://localhost:4179/?distro=smp) and run
`cat /sys/devices/system/cpu/online`. Linux reports `0-1`. Set a shell
variable or create a file under `/tmp`. Click **Save snapshot**, change
the variable or remove the file, then power off and click **Resume snapshot**.
The shell and memory resume in a new pair of workers. Instruction counters
restart. Console scrollback stays with the old terminal.

One saved image lives in Cache Storage for the current origin. A new save
overwrites it and clearing site data removes it. Snapshots can contain
secrets. Use only a trusted origin. The exact kernel and Blood binaries
must match. See the [SMP guide](../multicore/README.md) for concurrency
limits. This machine has no external disk or network.

## Inside the single-CPU unkernel build

- [The build](build.mjs) pins the kernel and SDK by SHA-256 from
  `unkernel@0.3.0-261211-8c60aa6`. [The kernel adapter](kernel.mjs) replaces
  `kw_run` with a required import, removes 1,277 Zig engine functions, 1,027
  indirect table entries, the JIT imports, snapshot resume and the SMP
  patch. It replaces inlined CPU initialization and retains Linux's HWCAP,
  IRQ and address-space setup. The original initramfs and command line
  are checked byte for byte. The transformation depends on this exact build.
- The [Blood run loop](../linuxcpu/run.blood) handles instruction fetch,
  loads and stores, atomics, register state, budget, interrupts, faults,
  syscalls and debug traps. Linux handles the resulting events. For
  example, on a missing page Linux can install a mapping and retry the
  instruction. [Blood's walker](../linuxcpu/mmu.blood) reads the kernel's
  four-level Sv48-format tables. Each call starts with fresh translations
  and an empty exclusive monitor.
- [Four Wasm primitives](ram.wat) let Blood access the kernel's linear RAM
  while keeping the interpreter's own stack and heap separate.
  [JavaScript](site/dispatch.mjs) connects the modules, checks retirement
  accounting and reports event counters. It implements no ARM instructions.
- The server serves the console from `build/browser/blood/`. The upstream licenses
  and notices are under `notices/`. Neither the npm install nor the
  upstream Git checkout is patched. Snapshots from the hybrid VM are
  incompatible. This build fixes the ISA profile at `0x3ff`.

## Verify the boot

[The Node test](test.mjs) uses the same kernel, CPU and RAM bridge as the
browser. A negative control deliberately disables the CPU. The expected
trap before the shell confirms there is no fallback. A fresh boot checks
file I/O, gzip, page faults and poweroff. It runs [an AArch64 ELF](profile.S)
that uses a tagged indirect branch, FJCVTZS, SDOT and LDAPR, then exits
with 42. Two additional invocations intentionally request an illegal
instruction and a breakpoint. Linux delivers SIGILL and SIGTRAP to those
children and the shell continues.

For a longer interactive test, expect `roundtrip-ok` and `8390656` from
these commands.

```sh
seq 4096 > /tmp/list
gzip -c /tmp/list > /tmp/list.gz
gzip -dc /tmp/list.gz | cmp - /tmp/list && echo roundtrip-ok
awk '{s+=$1} END{print s}' /tmp/list
```

## Optional comparisons

The normal build and boot need no reference interpreter. For broader
validation first run [the root tests](../README.md#native-wasm-and-independent-checks)
with an unkernel checkout. These generate the eight guest ELFs, reference
outputs and flat-memory Wasm. With GNU cpio available, run

```sh
npm --prefix browser run test:guests
```

[The suite](suite.mjs) appends the binaries and expected output files to an
in-memory copy of the initramfs. Linux runs each program on the Blood CPU.
All eight exited successfully and matched their expected stdout byte for
byte. The reference engine never runs inside that VM.

For the previous hybrid and register lockstep tests, run
`npm --prefix browser run test:reference`. That explicit test builds a
separate kernel under `build/browser/reference/`. The live console has
no option to switch to it. The former `?audit=1` URL now boots Blood only.

### Replay single instructions

Follow the [coverage prerequisites](../coverage/README.md). Python obtains
expected results from native kwemu. The default profile tests the standalone
flat-memory ABI in `build/arm64.wasm`. The `--browser` runs use the
[actual Linux CPU and RAM bridge](replay.mjs) with an in-memory page table,
a one-instruction budget and no kernel. Each checks exit class, the 800-byte
task frame, retirement count, page tables and 12 KiB of mapped RAM.

```sh
coverage/build.sh /path/to/unkernel
python3 browser/inventory.py
python3 browser/inventory.py --edges --memory edge --fpcr 0x03400000 --seed 321
coverage/new-oracle.sh
python3 browser/inventory.py --browser --dense --seed 789
python3 browser/inventory.py --browser --dense --edges --memory unaligned --fpcr 0x7c00000 --seed 502
```

The default reference is a406e9d with mask `0xff`. Use `--baseline` to
disable extensions. The browser profile uses 8c60aa6 with mask `0x3ff`
and instruction top-byte ignore enabled. This adds JSCVT, DotProd, LDAPR and indirect branch
cases. Linux ignores the top byte of a branch target when bit 55 is clear.
The reference keeps data address tags. Its build downloads a pinned
source archive on first use. The dense option includes every LLVM-decoded
probe from the [field sweep](../coverage/sweep.py) before sampling.
Replay a browser input with `node browser/inventory.mjs --browser`.
Omit the flag for a flat-memory input.
Inspect `build/browser/inventory-gaps.tsv` for differences.

With the pinned tools, the two dense runs each covered 103,318 distinct
instruction words. Seed 789 produced 96,579 retirements, 465 illegal
encodings, 6,144 faults and 130 breakpoints. Seed 502 produced 92,926
retirements, 465 illegal encodings, 9,797 faults and 130 breakpoints.
Both runs matched kwemu in every case. The runs reuse the same words with
different input states. The results only establish agreement on these inputs.

# AArch64 Linux on Blood

This board boots the raw upstream **Linux 6.12 arm64 Image** to a BusyBox
shell on the PL011 serial port. Blood interprets kernel code at EL1 and user
programs at EL0. Linux handles the syscalls, processes, filesystem and page
faults. The board uses neither kwemu nor QEMU. The [Wasm host](host.mjs)
requires a module with zero imports.

## Build and run

Tested on Linux x86-64 with [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19),
LLVM/Clang, LLD and wasm-ld 21.1.8, GNU make, Python 3 and Node 24.
Put the Blood release directory on PATH with its std-store. Kernel build
requirements include the usual host C headers, binutils, bc, bison, flex,
OpenSSL development headers, Perl and a complete LLVM toolchain with
unversioned commands. The scripts also use Bash, curl, tar, xz, dpkg-deb,
sha256sum and dtc. The first build downloads about 150 MB. Allow several
GiB for the unpacked sources and build tree.

From the project root, run

```sh
# When using a checkout-local toolchain
export PATH="$PWD/.toolchain:$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"

fullsystem/build.sh
python3 fullsystem/boot.py
```

Wait for `blood-arm64 # `. Try `uname -a`, `cat /proc/interrupts` and
`poweroff -f`. Ctrl-] exits the native terminal. Changes in the guest are
lost at shutdown. With piped input the [native host](boot.py) sends one
command per prompt. It stops at EOF or at a 600 million iteration guard,
adjustable with `LIMIT`. Example for a noninteractive run

```sh
printf 'uname -m\necho $((7*6))\npoweroff -f\n' | python3 fullsystem/boot.py
```

The [browser guide](../browser/README.md) covers the interactive web console.
To run the board regression suite without a browser, use

```sh
blood test fullsystem
blood test --release fullsystem
node fullsystem/test.mjs
node fullsystem/test.mjs --native --idle
(cd build/fullsystem && sha256sum -c SHA256SUMS)
```

The default Node test uses Wasm. The second command with flags also boots
the native shared library and exercises cooperative idle exits in Wasm.
The harness checks the kernel banner, EL1 entry, shell prompt, architecture,
arithmetic, tty, a gzip pipeline with byte comparison, an awk sum, both
interrupt sources and shutdown. An excerpt of observed serial output follows.

```text
Machine model: Blood AArch64
CPU: All CPU(s) started at EL1
Run /init as init process
Blood AArch64 Linux ready
blood-arm64 # uname -m
aarch64
blood-arm64 # tty
/dev/ttyAMA0
blood-arm64 # awk '{s+=$1} END{print s}' /tmp/seq
8256
blood-arm64 # poweroff -f
reboot: Power down
```

## Time to the shell

After building the board, run `node fullsystem/benchmark.mjs` from the
repository root. The [benchmark](benchmark.mjs) compiles the current board
twice, using the arm64 package at `693c06d` and the working copy. Override
the original revision with `BENCH_BASELINE`. Both versions boot identical
kernel, initramfs and device tree bytes. The harness checks the real prompt
and clean shutdown on every run.

The timer starts just before the first CPU step and ends at the first
250,000-iteration slice that prints the prompt. It excludes compilation,
asset loading, allocation and shutdown. Idle time advances in the guest
without waiting for a browser timer. After a warm-up for each build, five
samples per build alternate execution order. On a Ryzen 9 9950X3D with
Node 24.23.0, median elapsed time was 1,161 ms with the baseline and 1,027 ms
with the optimized interpreter. These are local measurements and can vary
with host load.

## Reproduction and licensing

[build.sh](build.sh) writes to `build/fullsystem/`. It generates a native
`board.so` and C header, a `board.wasm` with no system imports, `Image`,
`kernel.config`, `board.dtb`, `initramfs.cpio`, `SHA256SUMS` and a
`notices/` directory. Set `JOBS` to change the default 12 kernel build jobs.
The scripts use the kernel's own gen_init_cpio, so building device nodes
requires no privileges. If bison, flex and dtc are absent, this optional
Ubuntu setup installs those tools inside the ignored build directory.

```sh
mkdir -p build/fullsystem/tools
(
  cd build/fullsystem
  apt-get download bison flex device-tree-compiler libfdt1
  for pkg in *.deb; do dpkg-deb -x "$pkg" tools; done
)
```

- [kernel.sh](kernel.sh) verifies the [Linux 6.12 release](https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.12.tar.xz)
  against SHA-256 `b1a2562be56e42afb3f8489d4c2a7ac472ac23098f1ef1c1e40da601f54625eb`.
  It uses upstream tinyconfig with explicit configuration changes and no
  source patches. Kbuild user, host, timestamp, version, timezone and locale
  are fixed. The unpacked tree is reused. Start with an empty build directory
  to reproduce from pristine sources. Linux is GPL-2.0-only with the
  Linux-syscall-note exception. See the included COPYING, GPL-2.0 and
  Linux-syscall-note files.
- [initramfs.sh](initramfs.sh) verifies the [Debian arm64 BusyBox static package](https://deb.debian.org/debian/pool/main/b/busybox/busybox-static_1.35.0-4+deb12u1+b1_arm64.deb)
  against SHA-256 `732c9135564fc71337e0e05fb4da4d11e6c28c1834bce3e405e575afef2a52f5`.
  It includes the static binary, applet links, device nodes, [init](init)
  and Debian's copyright notice. The BusyBox package is GPL version 2.
  [Debian's source package](https://deb.debian.org/debian/pool/main/b/busybox/)
  includes its source and packaging changes.
- The [DTB script](dtb.sh) inserts the exact end of the uncompressed
  initramfs before compiling the [board description](board.dts).
  The browser host must serve the DTB and initramfs from the same build.
  Generated binaries are local artifacts. Anyone redistributing them must
  account for the applicable licenses and corresponding source requirements.

Here, two successive builds produced the same hashes for the kernel image,
configuration, DTB and initramfs. The Image SHA-256 was
`58b59370b9b94bf0297b5baca7a8e47e03d08d29201220fad48a74c3d49f20b4`.
Two clean builds with the [CI toolchain](../ci/README.md) both yielded
`7eaf5af03f1b5d0f3332cccb5fa7b9b2f876e1cf6672f7eb19e2a53e62463a43`.
The two LLVM packages use different build strings in the kernel banner,
even though both report 21.1.8.

## Board interface

The guest has one AArch64 CPU and 128 MiB of RAM starting at physical
address 0x40000000. Boot starts at 0x40200000 in masked EL1h with the
MMU off, X0 pointing to the DTB at 0x47000000, and X1–X3 zero.
The initramfs starts at 0x46000000. The [device guide](devices.md)
describes the GICv2, generic timers and PL011.

The [Blood entry point](run.blood) takes a mutable array of 768 u64 slots,
a mutable 128 MiB RAM slice and a u32 budget. Use the generated header for
FFI lengths and native thread registration. Keep both buffers alive and
disjoint. The slots are internal board state, including the translation
cache and exclusive monitor. Host slice boundaries preserve this state.

The JS factory `await createBoard({wasm, image, dtb, initramfs})` accepts
Uint8Array or ArrayBuffer inputs. Call `input(stringOrBytes)` to queue serial
input. Call `run(budget, yieldOnIdle)` repeatedly to receive new output,
`poweredOff`, `waitMs` and cumulative `cycles`, `userCycles`, `irqs` and
`syscalls`. The two cycle counts are interpreter loop iterations including
fault attempts. They do not measure retired instructions or real hardware
cycles. The counter runs at a synthetic 50 MHz with one tick per iteration.
WFI can advance time to the next enabled timer, up to 10 ms. With
`yieldOnIdle=true` the loop also returns a suggested delay in milliseconds.
The caller can wake early for input. This avoids an OS clock dependency.
The serial input schedule can change interrupt counts across hosts.

## Verification and limits

- [The MMU model](mmu_tests.blood) requires a Proved verdict, 6,145 states
  and 6,144 one-step edges. It calls the production [stage-1 walker](mmu.blood)
  on a cold four-level 4 KiB mapping at VA 0xabc. It exhausts EL0/EL1,
  read/write/fetch, the two AP bits, AF, UXN, PXN, WXN and all 16 combinations
  of table restrictions on one ancestor. It checks the resulting address or
  the access-flag or permission fault code against a separate calculation.
  The proof is specific to those inputs. It does not cover arbitrary tables,
  the translation cache, guest programs, or Linux boot.
- Direct tests check block and page translations, split stores and retry,
  TBI0, TLBI, [SVC and ERET, stack switching, privilege violations, IRQ
  masking and timer compare](privilege_tests.blood), and [device state](devices_tests.blood).
  Boot tests check observable guest behavior. No claim of full architectural
  equivalence follows from these checks.
- [Privileged execution](privilege.blood) implements a subset for this board
  and kernel configuration. The MMU targets a 4 KiB granule, up to 48-bit
  VAs, 1 GiB and 2 MiB blocks, and 4 KiB pages. It conservatively flushes
  local translations on TTBR, SCTLR and TCR writes and supported TLBI forms.
  Cache maintenance assumes coherent single-CPU RAM. Device memory types,
  all architectural trap controls, debug registers and fault syndromes are
  only partially modeled. The guest may report a missing cache hierarchy.
  Unknown EL1 words stop execution. Unsupported EL0 words normally take
  an undefined-instruction exception.
- No EL2/EL3 execution, stage 2, SMP, storage, network or firmware stack
  is supplied. Minimal PSCI via HVC reports version 0.2 and handles shutdown
  and reset by stopping. This test kernel disables mitigations and boots a
  root shell on a volatile filesystem. Use trusted test assets only.

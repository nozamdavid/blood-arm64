# AArch64 Linux on Blood

Blood interprets AArch64 Linux kernel code at EL1 and user programs at
EL0 on native and WebAssembly hosts. Linux handles the syscalls, processes,
filesystem and page faults. The default build boots a raw upstream Linux
6.12 Image to a BusyBox shell on PL011. It also supports [two CPUs and
snapshots](SMP.md), [Virtio block and Ethernet](virtio.md) and
[stock distribution kernels](#stock-distribution-kernels). The
[Wasm board](host.mjs) requires zero imports. Neither host requires kwemu
or QEMU.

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
`poweroff -f`. Ctrl-] exits the native terminal. By default the root filesystem
is volatile. With piped input the [native host](boot.py) sends one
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

## Additional board checks

After building the board, these commands exercise both CPU counts, snapshot
replay between hosts, a persistent ext4 disk and an Ethernet frame exchange.
The Virtio checks use `mkfs.ext4` from e2fsprogs.

```sh
fullsystem/smp-build.sh
node fullsystem/smp-test.mjs
node fullsystem/virtio-test.mjs --boot
node fullsystem/virtio-test.mjs --boot --smp
```

See [SMP and snapshots](SMP.md) for a native shell example and the limits
of deterministic replay. The [boot benchmark](benchmark.mjs) compares
two interpreter revisions with the same Linux and BusyBox bytes. Run
`node fullsystem/benchmark.mjs` with the `interpreter-baseline` Git ref
available, or set `BENCH_BASELINE` to a compatible local revision.
It measures time from the first CPU step through the 250,000-iteration
slice containing the prompt, excluding compilation, loading and shutdown.

## Stock distribution kernels

[The distribution build](../distros/vendor.sh) extracts the packaged arm64
kernels and matching modules. It uses a custom [initramfs entry point](../distros/init)
to load drivers and open a root shell. The kernel binaries are unpatched.
The Alpine package uses an EFI zboot wrapper whose gzip payload is extracted
before boot. The Debian initramfs uses zstd compression to fit the 128 MiB
board. Follow the [distribution prerequisites](../distros/README.md#build-and-run),
including Python 3.12+, `zstd` and `mkfs.ext4`.

```sh
distros/vendor.sh alpine debian
node fullsystem/vendor-test.mjs
printf 'uname -r\nid -u\npoweroff -f\n' | distros/run.sh alpine-vendor
printf 'uname -r\nid -u\npoweroff -f\n' | distros/run.sh debian-vendor
```

[The Wasm test](vendor-test.mjs) defaults to `build/fullsystem/board.wasm`.
Set `BOARD_WASM` to try another build or pass `alpine` or `debian` as a
positional argument to test one distribution. It checks the kernel banner,
EL1 boot, `uname -r`, architecture, root UID, distribution ID, Virtio MAC,
ext4 mount, write, sync, read and poweroff. It uses an offline Ethernet
backend and a temporary disk. The native CLI provides serial I/O and RAM
without external disk or network backends.

| Distribution | Observed kernel release | Tested hosts |
| --- | --- | --- |
| Alpine 3.22.8 | `6.12.123-0-virt` | Native and Wasm |
| Debian 12 | `6.1.0-50-cloud-arm64` | Native and Wasm |

The Debian kernel reports that it cannot reserve a 64 MiB contiguous
memory area on this board. It still reaches the shell. The vendor checks
use one CPU and a custom initramfs. They do not exercise a distribution's
normal bootloader, init system or login manager.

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

Use the generated SHA256SUMS to check artifacts from the same build.
Compiler build strings, kernel configuration and initramfs changes can
alter the resulting hashes.

## Board interface

The guest has one or two AArch64 CPUs and 128 MiB of RAM at 0x40000000.
CPU 0 starts at 0x40200000 in masked EL1h with the MMU off, X0 pointing
to the DTB at 0x47000000 and X1–X3 zero. The default initramfs starts at
0x46000000. Distribution profiles use 0x43800000. The [desktop DTB](desktop.dtsi)
reserves the final 8 MiB at 0x47800000 and describes a 1024×768 framebuffer.
See the [device guide](devices.md) for the GICv2, generic timers and PL011.

The [Blood entry point](run.blood) takes mutable u64 slots, a mutable
128 MiB RAM slice and a u32 budget. Use the generated header for FFI
lengths and native thread registration. Keep both buffers alive and disjoint.
Use 768 slots for the basic board, 1,024 for one CPU with Virtio or 1,856
with slot 1,792 set to 2 for SMP. Slot 175 requests synchronous host device
service with exit status 9. Slot 176 carries additional interrupt levels.
The remaining slots include the CPU registers, translation cache, exclusive
monitor and device state. Preserve them between calls.

The JS factory `await createBoard({wasm, image, dtb, initramfs})` accepts
Uint8Array or ArrayBuffer inputs. It exposes live `state` and `ram` views.
Use a matching DTB when setting `cpus: 2` or `initrdOffsetMiB: 56` (default
96). The loader checks the kernel file and declared Image size against
the initramfs start, limits the initramfs to the space before the DTB
and allows 2 MiB for the DTB. It trusts the addresses encoded in the DTB.
Optional `devices` provide `attach(state, ram)` and `service(state, ram)`.
The host calls service at the start of each active run and on status 9.
An optional `createRunner(exports)` can replace the single-CPU Wasm runner.

Call `input(stringOrBytes)` to queue serial input and `run(budget, yieldOnIdle)`
to receive `output`, `poweredOff`, `waitMs`, cumulative `cycles`, `userCycles`,
`irqs`, `syscalls` and a `perCpu` array with the same counters. Cycle counts
measure interpreter iterations, including fault attempts. The synthetic
50 MHz counter advances once per iteration. WFI can advance time to the
next enabled timer, up to 10 ms. With `yieldOnIdle=true` the loop also
returns a suggested delay in milliseconds. The caller can wake early for
input. Serial input scheduling can change interrupt counts across hosts.

## Verification and limits

- [The MMU model](mmu_tests.blood) requires a Proved verdict, 6,145 states
  and 6,144 one-step edges. It calls the production [stage-1 walker](mmu.blood)
  on a cold four-level 4 KiB mapping at VA 0xabc. It exhausts EL0/EL1,
  read/write/fetch, the two AP bits, AF, UXN, PXN, WXN and all 16 combinations
  of table restrictions on one ancestor. It checks the resulting address or
  the access-flag or permission fault code against a separate calculation.
  The proof is specific to those inputs. It does not cover arbitrary tables,
  the translation cache, guest programs, or Linux boot.
- [The SGI model](smp_tests.blood) checks the recipients and source IDs
  for 384 single-interrupt cases. [SMP.md](SMP.md) details the finite
  model and the separate Linux and snapshot integration tests.
- Direct tests check block and page translations, split stores and retry,
  TBI0, TLBI, [SVC and ERET, stack switching, privilege violations, IRQ
  masking and timer compare](privilege_tests.blood), and [device state](devices_tests.blood).
  Boot tests check observable guest behavior. No claim of full architectural
  equivalence follows from these checks.
- [Privileged execution](privilege.blood) implements a subset for this board
  and kernel configuration. The MMU targets a 4 KiB granule, up to 48-bit
  VAs, 1 GiB and 2 MiB blocks, and 4 KiB pages. It conservatively flushes
  local translations on TTBR, SCTLR and TCR writes and supported TLBI forms.
  Cache maintenance assumes coherent RAM. Device memory types,
  all architectural trap controls, debug registers and fault syndromes are
  only partially modeled. The guest may report a missing cache hierarchy.
  Unknown EL1 words stop execution. Unsupported EL0 words normally take
  an undefined-instruction exception.
- [Debug register tests](vendor_tests.blood) check independent per-CPU
  storage for six breakpoint and four watchpoint pairs and the 32-bit
  CONTEXTIDR_EL1. Hardware breakpoint and watchpoint exceptions are absent.
- EL2/EL3 execution, stage 2 and a full firmware stack are outside this
  board. Minimal PSCI via HVC reports version 0.2, starts the secondary
  CPU and stops on shutdown or reset. The test command line disables
  mitigations and boots a root shell. Use trusted assets and snapshots.

#!/usr/bin/env bash
# Build the upstream release with configuration changes only.
set -euo pipefail
cd "$(dirname "$0")"/..
root=$PWD
out=$root/build/fullsystem
mkdir -p "$out"
export PATH="$out/tools/usr/bin:$root/.toolchain/lld/usr/lib/llvm-21/bin:/usr/lib/llvm-21/bin:$PATH"
if [[ -d "$out/tools/usr/share/bison" ]]; then
    export BISON_PKGDATADIR="$out/tools/usr/share/bison"
fi
cd "$out"
if [[ ! -f linux.tar.xz ]]; then
    curl -fsSL --retry 2 -o linux.tar.xz.tmp https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.12.tar.xz
    mv linux.tar.xz.tmp linux.tar.xz
fi
echo "b1a2562be56e42afb3f8489d4c2a7ac472ac23098f1ef1c1e40da601f54625eb  linux.tar.xz" | sha256sum -c -
if [[ ! -d linux-6.12 ]]; then
    src=$(mktemp -d)
    tar xf linux.tar.xz -C "$src"
    mv "$src/linux-6.12" .
    rmdir "$src"
fi
cd linux-6.12
export ARCH=arm64 LLVM=1 KBUILD_BUILD_VERSION=1
export KBUILD_BUILD_USER=blood KBUILD_BUILD_HOST=arm64
export KBUILD_BUILD_TIMESTAMP='Sun Nov 17 00:00:00 UTC 2024'
export LC_ALL=C TZ=UTC
make tinyconfig
scripts/config \
    -e PRINTK -e TTY -e SERIAL_AMBA_PL011 -e SERIAL_AMBA_PL011_CONSOLE -e SERIAL_EARLYCON \
    -e BLK_DEV_INITRD -e BINFMT_ELF -e BINFMT_SCRIPT -e FUTEX -e MULTIUSER -e POSIX_TIMERS \
    -e DEVTMPFS -e DEVTMPFS_MOUNT -e PROC_FS -e SYSFS -e TMPFS -e SHMEM -e FILE_LOCKING \
    -e UNIX98_PTYS -e ARM_PSCI_FW -e KALLSYMS -e IKCONFIG -e HIGH_RES_TIMERS \
    -d RANDOMIZE_BASE -d ARM64_PTR_AUTH -d ARM64_BTI -d ARM64_MTE -d ARM64_SVE -d ARM64_SME \
    -d ARM64_USE_LSE_ATOMICS -d COMPAT -d EFI -d MODULES -d ARM64_ERRATUM_843419 \
    -d STACKPROTECTOR -d ARM64_PAN -d ARM64_VA_BITS_39 -d ARM64_VA_BITS_52 -e ARM64_VA_BITS_48 \
    -d ARM64_PA_BITS_52 -e ARM64_PA_BITS_48 -d VT -d HZ_250 -e HZ_100 --set-val NR_CPUS 2
make olddefconfig
make -j"${JOBS:-12}" Image
cp .config "$out/kernel.config"
cp arch/arm64/boot/Image "$out/Image.tmp"
mv "$out/Image.tmp" "$out/Image"

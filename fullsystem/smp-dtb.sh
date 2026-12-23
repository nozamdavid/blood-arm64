#!/usr/bin/env bash
# Expand the existing single-CPU board description without duplicating its devices.
set -euo pipefail
cd "$(dirname "$0")"/..
src=${1:-fullsystem/board.dts}
out=${2:-build/smp/smp.dtb}
archive=${3:-build/fullsystem/initramfs.cpio}
mkdir -p "$(dirname "$out")"
export PATH="$PWD/build/fullsystem/tools/usr/bin:$PATH"
export LD_LIBRARY_PATH="$PWD/build/fullsystem/tools/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
n=$(stat -c%s "$archive")
((n <= 0x1000000))
end=$(printf '0x%x' "$((0x46000000 + n))")
sed -e "s/INITRD_END/$end/" -e 's/0x104>/0x304>/g' "$src" | {
    cat
    cat fullsystem/smp.dtsi
} | dtc -I dts -O dtb -o "$out"

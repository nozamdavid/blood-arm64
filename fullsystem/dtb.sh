#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"/..
out=build/fullsystem
export PATH="$PWD/$out/tools/usr/bin:$PATH"
export LD_LIBRARY_PATH="$PWD/$out/tools/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
n=$(stat -c%s "$out/initramfs.cpio")
((n <= 0x1000000))
end=$(printf '0x%x' "$((0x46000000 + n))")
sed "s/INITRD_END/$end/" fullsystem/board.dts | dtc -I dts -O dtb -o "$out/board.dtb"

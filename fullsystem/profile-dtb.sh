#!/usr/bin/env bash
# Distribution initramfs files start at RAM + 56 MiB.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$root/build/fullsystem/tools/usr/bin:$PATH"
export LD_LIBRARY_PATH="$root/build/fullsystem/tools/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
n=$(stat -c%s "${1:?input initramfs}")
((n > 0 && n <= 56 * 1048576))
end=$(printf '0x%x' "$((0x43800000 + n))")
source="$root/fullsystem/board.dts"
{
    extra=()
    if [[ ${3:-} == smp ]]; then
        extra+=(-e 's/0x104>/0x304>/g')
    fi
    sed "${extra[@]}" -e "s/rdinit=/rootfstype=ramfs rdinit=/" -e '/chosen {/a\        boot-time = "1700000000";\n        xxx-seed = "blood-random-placeholder-32-byte";' -e 's/0x46000000/0x43800000/' -e "s/INITRD_END/$end/" -e '$d' "$source"
    if [[ ${3:-} == desktop ]]; then cat "$root/fullsystem/desktop.dtsi"; fi
    echo '};'
    if [[ ${3:-} == smp ]]; then cat "$root/fullsystem/smp.dtsi"; fi
} | dtc -I dts -O dtb -o "${2:?output DTB}"

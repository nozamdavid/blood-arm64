#!/usr/bin/env bash
# The native Linux runner has a serial console. Use the browser for the framebuffer.
set -euo pipefail
cd "$(dirname "$0")"/..
profile=${1:-alpine}
dir="$PWD/build/distros-native"
case "$profile" in
    alpine|debian) image="$PWD/build/fullsystem/Image" ;;
    alpine-vendor|debian-vendor) image="$dir/$profile.Image" ;;
    *) echo "usage: distros/run.sh [alpine|debian|alpine-vendor|debian-vendor]" >&2; exit 2 ;;
esac
dtb=$(mktemp "$dir/native.XXXXXXXX")
trap 'rm -f "$dtb"' EXIT
node --input-type=module - "$dir/$profile.dtb" >"$dtb" <<'JS'
import { readFileSync } from "node:fs";
import { personalize } from "./fullsystem/entropy.mjs";
process.stdout.write(personalize(readFileSync(process.argv[2])));
JS
if [[ ! -t 0 ]]; then export LIMIT=${LIMIT:-4000000000}; fi
python3 fullsystem/boot.py --image "$image" --dtb "$dtb" --initramfs "$dir/$profile.cpio" --initrd-offset-mib 56

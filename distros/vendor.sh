#!/usr/bin/env bash
# Optional stock distribution kernels, separate from the upstream 6.12 profiles.
set -euo pipefail
cd "$(dirname "$0")"/..
mkdir -p build/distros-native
if (($# == 0)); then set -- alpine debian; fi
for distro; do
    python3 distros/vendor.py "$distro"
    out=build/distros-native/$distro-vendor
    fullsystem/profile-dtb.sh "$out.cpio" "$out.dtb"
    sha256sum "$out.Image" "$out.cpio" "$out.dtb"
done

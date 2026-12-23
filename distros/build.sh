#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"/..
export PATH="$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"
mkdir -p build/distros-native
if (($# == 0)); then set -- alpine debian desktop; fi
for profile; do
    python3 distros/build.py "$profile"
    out=build/distros-native/$profile
    fullsystem/profile-dtb.sh "$out.cpio" "$out.dtb" "${profile#public-}"
    sha256sum "$out.cpio" "$out.dtb"
done

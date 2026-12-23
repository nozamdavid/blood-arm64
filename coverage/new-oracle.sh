#!/usr/bin/env bash
# Optional secondary reference for JSCVT and DotProd. No checkout is modified.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/.toolchain/zig/ziglang:$PATH"
rev=8c60aa603a3e57e385b2abc7217702faf9a6cf81
out=build/new-oracle
mkdir -p "$out"
if [[ ! -e "$out/src.tar.gz" ]]; then
    curl -fsSL "https://codeload.github.com/pithings/unkernel/tar.gz/$rev" -o "$out/src.tar.gz"
fi
echo "007b34370ac4c6376f071da8b91fd16b6307edaed3bf1ee2a5078e5fb0653d24  $out/src.tar.gz" | sha256sum -c -
tar xf "$out/src.tar.gz" -C "$out" --strip-components=1 "unkernel-$rev/src" "unkernel-$rev/include" "unkernel-$rev/LICENSE"
cp coverage/oracle.zig "$out/src/"
cd "$out"
zig translate-c include/kw_emu.h > kw_h.zig
zig build-lib -dynamic -O ReleaseSafe --dep kw_h --dep kwemu_options -Mroot=src/oracle.zig \
    -Mkw_h=kw_h.zig -Mkwemu_options=../../integration/options.zig -femit-bin=oracle.so

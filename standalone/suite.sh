#!/usr/bin/env bash
# Requires the native bridge and the independent --ref path from integration/run.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/.toolchain/zig/ziglang:$PATH"
source_repo=${1:?usage: standalone/suite.sh /path/to/unkernel}
revision=a406e9d3a6c491bafad70b48596d3ee6f66aee0e
out=build/guests
mkdir -p "$out"
git -C "$source_repo" archive "$revision" test/guest/a64 LICENSE | tar -xf - -C "$out"
for name in atomictest cryptotest fptest inttest lsetest simdfptest simdmovetest simdtest; do
    dest="$out/$name"
    zig cc -target aarch64-linux-musl -static -O2 -mcpu=generic -fno-vectorize -fno-slp-vectorize \
        "$out/test/guest/a64/$name.c" -o "$dest.elf"
    build/unkernel/kwemu-blood --mem 32 --ref "$dest.elf" >"$dest.kwemu" 2>"$dest.log"
    grep -Fxq '[dispatch] Blood=0 kwemu=0' "$dest.log"
    python3 standalone/suite.py build/arm64.so "$dest.elf"
    diff -u "$dest.kwemu" "$dest.blood"
done
echo 'Eight standalone guest outputs and exit statuses matched kwemu --ref'

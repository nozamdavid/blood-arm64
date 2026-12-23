#!/usr/bin/env bash
# Build the independent oracle and construct a fixed instruction inventory.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
export PATH="$root/.toolchain/zig/ziglang:$PATH"
source_repo=${1:?usage: coverage/build.sh /path/to/unkernel}
revision=a406e9d3a6c491bafad70b48596d3ee6f66aee0e
out=$root/build/coverage
mkdir -p "$out"
git -C "$source_repo" archive "$revision" src include test/guest/a64 test/a64-coverage.mjs LICENSE LICENSE-MIT |
    tar -xf - -C "$out"
cp coverage/oracle.zig "$out/src/"
cd "$out"
zig translate-c include/kw_emu.h > kw_h.zig
zig build-lib -dynamic -O ReleaseSafe --dep kw_h --dep kwemu_options -Mroot=src/oracle.zig \
    -Mkw_h=kw_h.zig -Mkwemu_options="$root/integration/options.zig" -femit-bin=oracle.so
for file in test/guest/a64/*.c; do
    zig cc -target aarch64-linux-musl -O2 -mcpu=generic -fno-vectorize -fno-slp-vectorize \
        -c "$file" -o "$(basename "$file" .c).o"
done
llvm-objdump-21 -d --mattr=+aes,+sha2,+sha3,+crc,+lse *.o > guests.dis
node test/a64-coverage.mjs --import guest=guests.dis
python3 "$root/coverage/sweep.py"

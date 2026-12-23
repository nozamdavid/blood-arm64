#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
root=$PWD
export PATH="$root/.toolchain:$root/.toolchain/zig/ziglang:$PATH"
source_repo=${1:?usage: integration/run.sh /path/to/unkernel}
revision=a406e9d3a6c491bafad70b48596d3ee6f66aee0e
out=$root/build/unkernel
mkdir -p "$out"
git -C "$source_repo" archive "$revision" src include test/guest/a64/hello.c LICENSE |
    tar -xf - -C "$out"
blood build example --emit cdylib -o "$out/arm64.so"
cp integration/{main,checks}.zig "$out/src/"
cp integration/blood.zig "$out/src/a64/"
cp guest/sum.bin "$out/src/"
cd "$out"
git apply --no-index "$root/integration/dispatch.patch"
zig translate-c include/kw_emu.h > kw_h.zig
zig build-exe -O ReleaseFast -lc "$out/arm64.so" \
    --dep kw_h --dep kwemu_options -Mroot=src/main.zig \
    -Mkw_h=kw_h.zig -Mkwemu_options="$root/integration/options.zig" \
    -femit-bin=kwemu-blood
zig cc -target aarch64-linux-musl -static -O2 test/guest/a64/hello.c -o hello.elf
./kwemu-blood

# The upstream guest deliberately exits with the TLS counter (42).
run_hello() {
    local output=$1 status=0
    shift
    ./kwemu-blood --mem 32 "$@" hello.elf from-blood >"$output.out" 2>"$output.log" || status=$?
    cat "$output.log" >&2
    if [[ $status != 42 ]]; then
        echo "hello.elf exited $status (expected 42)" >&2
        exit 1
    fi
}
run_hello original --ref
run_hello hybrid --stats --lockstep 27
cmp original.out hybrid.out
grep -q '^tls=42 ' hybrid.out
grep -q '^\[lockstep\].*identical$' hybrid.log
grep -Eq '^\[dispatch\] Blood=[1-9][0-9]* kwemu=[1-9][0-9]*$' hybrid.log
cat hybrid.out
echo 'hello.elf stdout and exit status (42) matched'

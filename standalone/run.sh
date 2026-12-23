#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
root=$PWD
export PATH="$root/.toolchain:$root/.toolchain/zig/ziglang:$PATH"
source_repo=${1:?usage: standalone/run.sh /path/to/unkernel}
revision=a406e9d3a6c491bafad70b48596d3ee6f66aee0e
out=$root/build/standalone
mkdir -p "$out"
git -C "$source_repo" archive "$revision" test/guest/a64/hello.c LICENSE |
    tar -xf - -C "$out"
blood build example --emit cdylib -o "$out/arm64.so"
cd "$out"
zig cc -target aarch64-linux-musl -static -O2 test/guest/a64/hello.c -o hello.elf
status=0
python3 "$root/standalone/host.py" ./arm64.so hello.elf from-blood > blood.out || status=$?
if [[ $status != 42 ]]; then
    echo "Expected guest exit 42, got $status" >&2
    exit 1
fi
cat >expected.out <<'EOF'
hello from a64: argc=2
argv[0] = hello.elf
argv[1] = from-blood
HOME=/
tls=42 buf=xxxcopyxxxxxxxxxxxxx len=20
EOF
diff -u expected.out blood.out
cat blood.out

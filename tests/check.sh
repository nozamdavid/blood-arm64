#!/usr/bin/env bash
# Run from any directory. The optional argument is an unkernel checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/.toolchain:$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"
mkdir -p build
blood -V
blood pkg fetch
blood check
blood lint arm64 example guest linuxcpu linuxcpu/sv48 fullsystem
blood test
blood test --release
blood run example.main
blood build guest.main -o build/sum
build/sum
blood build example --emit cdylib -o build/arm64.so --emit-header build/arm64.h
blood build example --target wasm32-unknown-unknown --emit cdylib -o build/arm64.wasm
node tests/wasm.mjs
node tests/full_wasm.mjs
blood build linuxcpu --target wasm32-unknown-unknown --emit cdylib -o build/linuxcpu.wasm
node linuxcpu/test.mjs
node jit/test.mjs
.venv/bin/python tests/differential.py
.venv/bin/python tests/trace_oracle.py
oracle=()
if [[ $# -gt 0 ]]; then
    coverage/build.sh "$1"
    python3 coverage/check.py --strict
    python3 coverage/system.py
    python3 tests/full_wasm.py
    oracle=(--kwemu)
fi
for family in dp ldst atomic scalar_fp vector_long; do
    .venv/bin/python "tests/$family.py" "${oracle[@]}"
done
for family in vector_crypto vector_int vector_move vector_fp; do
    .venv/bin/python "tests/$family.py"
done
if [[ $# -gt 0 ]]; then
    standalone/run.sh "$1"
    python3 standalone/test_host.py
    .venv/bin/python standalone/check.py build/standalone/arm64.so build/standalone/hello.elf
    integration/run.sh "$1"
    standalone/suite.sh "$1"
fi

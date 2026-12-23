#!/usr/bin/env bash
# Build kwemu and two Blood libraries (baseline revision and working tree) in
# build/bench/, then benchmark them on the same guest code.
#
#   bench/run.sh /path/to/unkernel [bench.py options]
#
# BENCH_BASELINE selects the "before" revision (default interpreter-baseline).
# BENCH_TARGETS selects "native", "wasm" or both (default).
# BENCH_ADAPTER selects the linuxcpu revision wrapped around both CPUs (HEAD).
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
export PATH="$root/.toolchain:$root/.toolchain/zig/ziglang:$root/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"
source_repo=${1:?usage: bench/run.sh /path/to/unkernel [bench.py options]}
shift
revision=a406e9d3a6c491bafad70b48596d3ee6f66aee0e
baseline=${BENCH_BASELINE:-interpreter-baseline}
out=$root/build/bench

# kwemu: committed sources only, ReleaseFast for Blood's default x86-64-v3.
rm -rf "$out/kwemu" "$out/base" "$out/head" "$out/linux-base" "$out/linux-head"
mkdir -p "$out/kwemu" "$out/base" "$out/head"
git -C "$source_repo" archive "$revision" src include test/kwemu-jit-host.mjs LICENSE |
    tar -xf - -C "$out/kwemu"
cp bench/kwemu_shim.zig "$out/kwemu/src/"
(
    cd "$out/kwemu"
    zig translate-c include/kw_emu.h >kw_h.zig
    zig build-lib -dynamic -O ReleaseFast -mcpu=x86_64_v3 -lc \
        --dep kw_h --dep kwemu_options -Mroot=src/kwemu_shim.zig \
        -Mkw_h=kw_h.zig -Mkwemu_options="$root/integration/options.zig" \
        -femit-bin=libkwbench.so
    # The same shim as wasm64, with kwemu's browser features, without and
    # with its JIT (the browser kernel builds enable the JIT).
    # Typed like build.zig's options, which the JIT sources require.
    sed -e 's/^pub const jit = false;/pub const jit = true;/' \
        -e 's/^pub const \(jit_[a-z_]*\) =/pub const \1: u32 =/' \
        "$root/integration/options.zig" >options_jit.zig
    for jit in "" _jit; do
        options="$root/integration/options.zig"
        [[ -z $jit ]] || options=options_jit.zig
        zig build-exe -O ReleaseFast -target wasm64-freestanding \
            -mcpu=mvp+bulk_memory+sign_ext+nontrapping_fptoint+mutable_globals \
            -fno-entry -rdynamic --export-table \
            --dep kw_h --dep kwemu_options -Mroot=src/kwemu_shim.zig \
            -Mkw_h=kw_h.zig -Mkwemu_options="$options" \
            -femit-bin="kwbench$jit.wasm"
    done
)

# Blood: each side gets a private workspace holding only the CPU and bridge.
git archive "$baseline" arm64 example package.lock | tar -xf - -C "$out/base"
cp -r arm64 example package.lock "$out/head/"
for side in base head; do
    echo 'Workspace { members: ["arm64", "example"] }' >"$out/$side/workspace.blood"
    (
        cd "$out/$side"
        blood pkg fetch >/dev/null
        blood build example --release --emit cdylib -o "$out/blood-$side.so"
        blood build example --release --target wasm32-unknown-unknown --emit cdylib \
            -o "$out/blood-$side.wasm"
    )
done

# The same committed browser adapter around each CPU.
for side in base head; do
    mkdir -p "$out/linux-$side"
    git archive "${BENCH_ADAPTER:-HEAD}" linuxcpu | tar -xf - -C "$out/linux-$side"
    cp -r "$out/$side/arm64" "$out/$side/package.lock" "$out/linux-$side/"
    echo 'Workspace { members: ["arm64", "linuxcpu", "linuxcpu/sv48"] }' >"$out/linux-$side/workspace.blood"
    (
        cd "$out/linux-$side"
        blood pkg fetch >/dev/null
        blood build linuxcpu --release --target wasm32-unknown-unknown --emit cdylib \
            -o "$out/linuxcpu-$side.wasm"
    )
done

zig version
blood -V
clang --version | head -1
echo "kwemu $revision, Blood baseline $baseline"
objcopy=$(command -v llvm-objcopy-21 || command -v llvm-objcopy)
common=(--clang clang --lld ld.lld --objcopy "$objcopy")
if [[ ${BENCH_TARGETS:-native wasm} == *native* ]]; then
    python3 bench/bench.py --out "$out/native" --kwemu "$out/kwemu/libkwbench.so" \
        --blood "blood-before=$out/blood-base.so" --blood "blood-after=$out/blood-head.so" \
        "${common[@]}" "$@"
fi
if [[ ${BENCH_TARGETS:-native wasm} == *wasm* ]]; then
    node --version
    python3 bench/bench.py --out "$out/wasm" \
        --kwemu-wasm "$out/kwemu/kwbench.wasm" --kwemu-wasm-jit "$out/kwemu/kwbench_jit.wasm" \
        --jit-host "$out/kwemu/test/kwemu-jit-host.mjs" \
        --blood-wasm "blood-before=$out/blood-base.wasm" \
        --blood-wasm "blood-after=$out/blood-head.wasm" \
        --linux-wasm "linux-before=$out/linuxcpu-base.wasm" \
        --linux-wasm "linux-after=$out/linuxcpu-head.wasm" \
        "${common[@]}" "$@"
fi

# Each table checks its own engines against each other. Check across them too.
if [[ ${BENCH_TARGETS:-native wasm} == *native*wasm* ]]; then
    python3 - "$out/native/results.json" "$out/wasm/results.json" <<'PY'
import json, sys
native, wasm = (json.load(open(p))["workloads"] for p in sys.argv[1:])
for name in native.keys() & wasm.keys():
    for key in ("iterations", "retired", "x0", "state"):
        assert native[name][key] == wasm[name][key], (name, key)
print(f"native and WebAssembly final states match on {len(native.keys() & wasm.keys())} workloads")
PY
fi

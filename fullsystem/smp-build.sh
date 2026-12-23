#!/usr/bin/env bash
# Run fullsystem/build.sh first for the shared Linux and BusyBox artifacts.
set -euo pipefail
cd "$(dirname "$0")"/..
export PATH="$PWD/.toolchain:$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"
out=build/smp
mkdir -p "$out"
cp build/fullsystem/{board.dtb,Image,initramfs.cpio,kernel.config} "$out/"
grep -qx 'CONFIG_SMP=y' "$out/kernel.config"
fullsystem/smp-dtb.sh fullsystem/board.dts "$out/smp.dtb" "$out/initramfs.cpio"
blood build fullsystem --emit cdylib -o "$out/board.so"
blood build fullsystem --target wasm32-unknown-unknown --emit cdylib -o "$out/board.wasm"

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"/..
export PATH="$PWD/.toolchain:$PWD/.toolchain/lld/usr/lib/llvm-21/bin:$PATH"
out=build/fullsystem
mkdir -p "$out"
blood pkg fetch
blood build fullsystem --emit cdylib -o "$out/board.so" --emit-header "$out/board.h"
blood build fullsystem --target wasm32-unknown-unknown --emit cdylib -o "$out/board.wasm"
fullsystem/kernel.sh
fullsystem/initramfs.sh
fullsystem/dtb.sh
cd "$out"
mkdir -p notices
cp linux-6.12/COPYING linux-6.12/LICENSES/preferred/GPL-2.0 linux-6.12/LICENSES/exceptions/Linux-syscall-note notices/
cp initfs/pkg/usr/share/doc/busybox-static/copyright notices/busybox-copyright
sha256sum Image kernel.config board.dtb initramfs.cpio board.wasm board.so | tee SHA256SUMS

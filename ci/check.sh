#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    echo "CI toolchain requires x86-64 Linux." >&2
    exit 1
fi

scratch="$PWD/build/ci"
downloads="$scratch/downloads"
tools="$scratch/tools"
mkdir -p "$downloads" "$tools"/{blood,llvm,node,python}

fetch() {
    local url=$1 checksum=$2 archive="$downloads/${1##*/}"
    if [[ ! -f $archive ]]; then
        curl --fail --silent --show-error --location --retry 3 \
            --connect-timeout 15 --max-time 180 --output "$archive.part" "$url"
        printf '%s  %s\n' "$checksum" "$archive.part" | sha256sum --check >&2
        mv "$archive.part" "$archive"
    else
        printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check >&2
    fi
    printf '%s\n' "$archive"
}

archive=$(fetch https://github.com/anomalyco/blood/releases/download/v0.0.19/blood-0.0.19-linux-x86_64.tar.gz \
    1ed9c1a22f26a5de04901a0cd2ac4e5dc86fc74dc1151231d30cc01f88a1b9c8)
tar -xf "$archive" -C "$tools/blood"

archive=$(fetch https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.xz \
    2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369)
tar -xf "$archive" --strip-components=1 -C "$tools/node"

archive=$(fetch https://github.com/astral-sh/python-build-standalone/releases/download/20260510/cpython-3.12.13%2B20260510-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz \
    d480f5d5878910ecbae212bf23bd7c25d7b209eb8cf5e98823c977384d272e88)
tar -xf "$archive" --strip-components=1 -C "$tools/python"

# Unpack the Noble LLVM packages in the checkout so CI needs no system installs.
llvm_base=https://apt.llvm.org/noble/pool/main/l/llvm-toolchain-21
llvm_release='21.1.8~++20251221032922+2078da43e25a-1~exp1~20251221153059.70'
while read -r package checksum; do
    archive=$(fetch "$llvm_base/${package}_${llvm_release}_amd64.deb" "$checksum")
    dpkg-deb --extract "$archive" "$tools/llvm"
done <<'PACKAGES'
clang-21 943b013e1f8e0ae4940a41406dd4f63e468e435054cbf5db5951a6dbbd3785ec
libclang-common-21-dev 8cac87266a164b961d85ebcc583806454957ba05429c74e87c4de5e9de2730aa
libclang-cpp21 68d5b7f5f1a9e4861f91ef51ea89724214a94caa3703fd311f344b53780c0088
libllvm21 f1f058fff19f9d711c32b9efe5cd473dd2f0e7d5338d082fa5a25858322048cd
llvm-21 9c5dab1ac8b64afb4bc7a749f9e1bd0f506570a603bbe3aed78b8d3bf0bec0cc
lld-21 956fff1ab75aaa2039de4e9237a18827e4f3fda1e485766e52f85107aee777d2
PACKAGES

# The Noble LLVM build needs these sonames on newer Ubuntu hosts as well.
ubuntu_pool=https://snapshot.ubuntu.com/ubuntu/20261220T000000Z/pool/main
archive=$(fetch "$ubuntu_pool/libx/libxml2/libxml2_2.9.14+dfsg-1.3ubuntu3.10_amd64.deb" \
    c5a065f85c1e6f605741e365e40cad71c3ceb0e85e2791400bd35b8896e12ad1)
dpkg-deb --extract "$archive" "$tools/llvm"
archive=$(fetch "$ubuntu_pool/i/icu/libicu74_74.2-1ubuntu3.3_amd64.deb" \
    8f7ffb2b03dbad52edd6244b80ea17a08c6ac72852a0755c799cfa0ad29548d0)
dpkg-deb --extract "$archive" "$tools/llvm"

export PATH="$tools/blood:$tools/llvm/usr/lib/llvm-21/bin:$tools/node/bin:$tools/python/bin:$PATH"
export LD_LIBRARY_PATH="$tools/llvm/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

# Clang searches installed toolchain directories before PATH. Keep LTO on
# the same LLVM version as Blood even on hosts with a system ld.lld.
export BLOOD_LLVM_BIN="$tools/llvm/usr/lib/llvm-21/bin"
export BLOOD_WASM_LD="$BLOOD_LLVM_BIN/wasm-ld"
cat >"$tools/blood/clang" <<'DRIVER'
#!/bin/sh
exec "$BLOOD_LLVM_BIN/clang" "-B$BLOOD_LLVM_BIN" "--ld-path=$BLOOD_LLVM_BIN/ld.lld" -Qunused-arguments "$@"
DRIVER
chmod +x "$tools/blood/clang"
export BLOOD_CC="$tools/blood/clang" BLOOD_RELEASE_CC="$tools/blood/clang" BLOOD_DEV_CC="$tools/blood/clang"
blood --version
clang --version
wasm-ld --version
ld.lld --version
node --version
npm --version
python3 --version

python3 -m venv .venv
.venv/bin/python -m pip --isolated install --disable-pip-version-check --no-cache-dir \
    --require-hashes --only-binary=:all: -r ci/requirements.txt

bash tests/check.sh
.venv/bin/python verification/prove_memory.py
npm --prefix browser --cache "$scratch/npm-cache" ci --ignore-scripts --include=dev --no-audit --no-fund
npm --prefix browser run build
npm --prefix browser test
npm --prefix browser run images
npm --prefix browser run test:distros
npm --prefix browser run build:multicore
npm --prefix browser run test:multicore

# Build and boot the upstream kernel using unprivileged Noble build tools.
mkdir -p build/fullsystem/tools
while read -r path checksum; do
    archive=$(fetch "$ubuntu_pool/$path" "$checksum")
    dpkg-deb --extract "$archive" build/fullsystem/tools
done <<'PACKAGES'
b/bc/bc_1.07.1-3ubuntu4_amd64.deb cb85d5929476088533b3c5e1db2de5ab4593a69fa54243710f762197dbaea60d
b/bison/bison_3.8.2+dfsg-1build2_amd64.deb 18f487c400da3e968a44ecb3783a443641bcd14e2b080ed9ed1167f4aa2c1612
d/device-tree-compiler/device-tree-compiler_1.7.0-2build1_amd64.deb b2c1e8c86f18b6bda26408f92bfb9ec1a1e40bfdc41f1034600ccd68e82d2ed7
f/flex/flex_2.6.4-8.2build1_amd64.deb c5604f55827b50e3f568b4731b7799f86b147454c867be02bc141d9d8ce561ff
d/device-tree-compiler/libfdt1_1.7.0-2build1_amd64.deb 274d20dfab9d6b216b5de85446a93f6ce5b2cd82c847b8dfdc508577f76eb96a
m/m4/m4_1.4.19-4build1_amd64.deb 30ea715845a1863abd55d11e47ab91513130bf347852d4cdeae69e9d98fa795c
PACKAGES
JOBS="${JOBS:-4}" fullsystem/build.sh
node fullsystem/test.mjs --native --idle
npm --prefix browser run build:board
.venv/bin/python verification/prove_board.py
.venv/bin/python verification/check_board.py build/fullsystem/board.so
node fullsystem/virtio-test.mjs --boot
node fullsystem/virtio-test.mjs --boot --smp
fullsystem/smp-build.sh
node fullsystem/smp-test.mjs
node --test net/test.mjs
node net/boot.mjs
node jit/build-board.mjs
node jit/board-test.mjs
distros/public-desktop.sh
node distros/test.mjs public-desktop
node browser/board-site.mjs --public

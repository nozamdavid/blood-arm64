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
npm --prefix browser --cache "$scratch/npm-cache" ci --ignore-scripts --include=dev --no-audit --no-fund
npm --prefix browser run build
npm --prefix browser test

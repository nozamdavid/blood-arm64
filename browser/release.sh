#!/usr/bin/env bash
# Package the Pages site and upstream sources. Does not publish anything.
set -euo pipefail
cd "$(dirname "$0")/.."
distros/public-desktop.sh
node browser/board-site.mjs --public
out=build/browser/release
mkdir -p "$out/sources"
cp build/fullsystem/linux.tar.xz "$out/linux-6.12.tar.xz"
echo "b1a2562be56e42afb3f8489d4c2a7ac472ac23098f1ef1c1e40da601f54625eb  $out/linux-6.12.tar.xz" | sha256sum -c -
tar -C build/browser/public -czf "$out/blood-arm64-site.tar.gz" .
cd "$out/sources"
fetch() {
  local name=$1 hash=$2
  if [[ ! -f $name ]]; then
    curl -fsSL --retry 3 "$base/$name" -o "$name.part"
    mv "$name.part" "$name"
  fi
  echo "$hash  $name" | sha256sum -c -
}
while read -r path digest; do
  base=https://deb.debian.org/debian/pool/main/${path%/*}
  dsc=${path##*/}
  fetch "$dsc" "$digest"
  while read -r hash size name; do
    fetch "$name" "$hash"
  done < <(awk '/^Checksums-Sha256:/{p=1; next} /^[^ ]/{p=0} p' "$dsc")
done <<'PACKAGES'
b/busybox/busybox_1.35.0-4+deb12u1.dsc 9c01fe128b0eeded371c70e37d474fdb5055f71b5d0a778db44c6b0c62d3a7fa
m/musl/musl_1.2.5-3.1~deb13u1.dsc 972970614ed9159b04343b7f85bdf16f565b4a903f05d97e57dc730c7b0b8066
c/console-setup/console-setup_1.221.dsc 5557688a422aa8ed927a95ac7a3f96639993e6773dd118bab1bf72b19cefd7c2
PACKAGES
cd ..
tar -cf guest-sources.tar sources
sha256sum blood-arm64-site.tar.gz linux-6.12.tar.xz guest-sources.tar >SHA256SUMS

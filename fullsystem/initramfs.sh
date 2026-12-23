#!/usr/bin/env bash
# Build the uncompressed newc archive after kernel.sh builds gen_init_cpio.
set -euo pipefail
cd "$(dirname "$0")"/..
out=build/fullsystem
mkdir -p "$out/initfs"
cp fullsystem/init "$out/initfs/init"
cd "$out/initfs"

# Debian bookworm main/binary-arm64, busybox-static 1:1.35.0-4+deb12u1+b1
deb=busybox-static_1.35.0-4+deb12u1+b1_arm64.deb
hash=732c9135564fc71337e0e05fb4da4d11e6c28c1834bce3e405e575afef2a52f5
if [[ ! -f busybox.deb ]]; then
    curl -fsSL --retry 2 -o busybox.deb.tmp "https://deb.debian.org/debian/pool/main/b/busybox/$deb"
    mv busybox.deb.tmp busybox.deb
fi
echo "$hash  busybox.deb" | sha256sum -c -
dpkg-deb -x busybox.deb pkg

# gen_init_cpio writes root-owned device nodes without host privileges.
cat >manifest <<'LIST'
dir /bin 0755 0 0
dir /dev 0755 0 0
dir /etc 0755 0 0
dir /proc 0555 0 0
dir /root 0700 0 0
dir /sys 0555 0 0
dir /data 0755 0 0
dir /tmp 01777 0 0
nod /dev/console 0600 0 0 c 5 1
nod /dev/null 0666 0 0 c 1 3
nod /dev/zero 0666 0 0 c 1 5
nod /dev/tty 0666 0 0 c 5 0
nod /dev/ttyAMA0 0600 0 0 c 204 64
file /init init 0755 0 0
file /bin/busybox pkg/bin/busybox 0755 0 0
file /etc/busybox-copyright pkg/usr/share/doc/busybox-static/copyright 0644 0 0
LIST
for applet in sh ash awk cat chmod cmp cp cut date dd df dmesg echo env free grep gzip \
    head hostname id ifconfig ip ping route wget kill ln ls mkdir mount mv poweroff printf ps pwd reboot rm sed seq \
    sha256sum sleep sort stty sync tail tar touch tr tty umount uname uptime wc whoami yes; do
    echo "slink /bin/$applet busybox 0777 0 0" >>manifest
done
../linux-6.12/usr/gen_init_cpio -t 0 manifest >initramfs.cpio
mv initramfs.cpio ../initramfs.cpio
sha256sum ../initramfs.cpio

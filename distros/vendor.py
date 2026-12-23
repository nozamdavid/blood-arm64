"""Extract the stock ARM64 Image and matching drivers for each distribution."""
import gzip
from pathlib import Path
import stat
import struct
import subprocess as sp
import sys

import build


def extract(distro):
    if distro == "alpine":
        package = build.apk("linux-virt-6.12.123-r0",
                            "0f83056e9cdd366f7e75eba4dc738c823b573d04c194a4c196285f351b4878ea")
        kernel = "boot/vmlinuz-virt"
        modules = "crc32c_generic crc16 mbcache jbd2 ext4"
    elif distro == "debian":
        package = build.deb("l/linux-signed-arm64/linux-image-6.1.0-50-cloud-arm64_6.1.176-1_arm64",
                            "9d41a53f5d687ae1a33cf546d0ed8be955f72e5f9e97b2b4e45e41dff3353b97")
        kernel = "./boot/vmlinuz-6.1.0-50-cloud-arm64"
        modules = "virtio virtio_ring"
    else:
        sys.exit("usage: distros/vendor.sh [alpine|debian ...]")

    modules += " failover net_failover virtio_blk virtio_net virtio_mmio"
    with build.archive(package) as tar:
        image = tar.extractfile(kernel).read()
        # Alpine distributes an EFI zboot wrapper with a gzip payload.
        if image[4:8] == b"zimg":
            assert image[24:28] == b"gzip"
            offset, length = struct.unpack_from("<II", image, 8)
            image = gzip.decompress(image[offset:offset+length])
        if image[56:60] != b"ARM\x64":
            raise ValueError("invalid arm64 Linux Image")
        (build.OUT / (distro + "-vendor.Image")).write_bytes(image)

        drivers = {Path(m.name).name.split(".")[0]: m for m in tar
                   if m.name.endswith((".ko", ".ko.gz"))}
        build.add("drivers", mode=stat.S_IFDIR | 0o755)
        for i, name in enumerate(modules.split()):
            member = drivers[name]
            data = tar.extractfile(member).read()
            if member.name.endswith(".gz"):
                data = gzip.decompress(data)
            build.add(f"drivers/{i:02}-{name}.ko", data)


if __name__ == "__main__":
    distro = sys.argv[1]
    extract(distro)
    build.main(distro, output=distro + "-vendor")
    if distro == "debian":
        # The stock Debian kernel needs more RAM while initramfs is being unpacked.
        path = build.OUT / "debian-vendor.cpio"
        packed = path.with_suffix(".tmp")
        sp.run(["zstd", "-q", "-f", "-T1", "-1", path, "-o", packed], check=True)
        packed.replace(path)

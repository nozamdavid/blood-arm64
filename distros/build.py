"""Build root-owned newc archives without root, a container or target execution."""
from pathlib import Path
import gzip
import hashlib
import io
import stat
import subprocess as sp
import sys
import tarfile
import tempfile

BUSYBOX_PATH = "b/busybox/busybox-static_1.35.0-4+deb12u1+b1_arm64"
BUSYBOX = "732c9135564fc71337e0e05fb4da4d11e6c28c1834bce3e405e575afef2a52f5"
OUT = Path("build/distros-native")
SRC = Path("distros")
ALPINE = "https://dl-cdn.alpinelinux.org/alpine/v3.22/"
DEBIAN = "https://deb.debian.org/debian/pool/main/"


def fetch(url, digest, name=None):
    target = OUT / (name or url.split("/")[-1])
    path = target if target.exists() else target.with_suffix(target.suffix + ".tmp")
    if path != target:
        sp.run(["curl", "-fsSL", "--retry", "3", "--max-time", "120", "-o", path, url], check=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"SHA256 mismatch for {path}")
    path.replace(target)
    return target


def apk(name, digest):
    return fetch(ALPINE + "main/aarch64/" + name + ".apk", digest)


def deb(name, digest):
    path = fetch(DEBIAN + name + ".deb", digest)
    return io.BytesIO(sp.check_output(["dpkg-deb", "--fsys-tarfile", path]))


def archive(source):
    if isinstance(source, Path):
        return tarfile.open(source, ignore_zeros=True)
    return tarfile.open(fileobj=source)


files = {}


def add(name, data=b"", mode=stat.S_IFREG | 0o644, uid=0, gid=0):
    files[name] = (mode, uid, gid, data)


def overlay(source, keep=lambda name: True):
    with archive(source) as tar:
        for member in tar:
            name = member.name.removeprefix("./")
            if not name or name.startswith(".") or not keep(name):
                continue
            if member.isdir():
                kind, data = stat.S_IFDIR, b""
            elif member.issym():
                kind, data = stat.S_IFLNK, member.linkname.encode()
            elif member.isreg() or member.islnk():
                kind, data = stat.S_IFREG, tar.extractfile(member).read()
            else:
                continue
            add(name, data, kind | member.mode, member.uid, member.gid)


def write_newc(profile):
    # A stable inode order and zero mtimes make output independent of host FS.
    path = OUT / (profile + ".cpio")
    add("dev/console", mode=stat.S_IFCHR | 0o600)
    add("TRAILER!!!", mode=0)
    with path.with_suffix(".tmp").open("wb") as out:
        for ino, (name, (mode, uid, gid, data)) in enumerate(files.items(), 1):
            major, minor = (5, 1) if name == "dev/console" else (0, 0)
            filename = name.encode() + b"\0"
            header = (ino, mode, uid, gid, 1, 0, len(data), 0, 0, major, minor, len(filename), 0)
            out.write(b"070701" + b"".join(f"{n:08x}".encode() for n in header))
            out.write(filename)
            out.write(b"\0" * (-out.tell() % 4))
            out.write(data)
            out.write(b"\0" * (-out.tell() % 4))
        out.write(b"\0" * (-out.tell() % 512))
        print(profile, out.tell(), "bytes")
        if out.tell() > 48 * 1024**2:
            raise ValueError("initramfs exceeds board budget")
    Path(out.name).replace(path)


def alpine():
    overlay(fetch(ALPINE + "releases/aarch64/alpine-minirootfs-3.22.8-aarch64.tar.gz",
                  "36091efacd083c1cf5a8c837272530bff4fc72db1fbfdef559f52de0d890bca4"))
    overlay(apk("dropbear-2025.88-r1", "1f0be7952d825fc368ca2efc37d63ef104775e87c1a2c3f436afd1aebd285ace"))
    overlay(apk("utmps-libs-0.1.3.1-r0", "dbc6a9bd1d1899074b60ada4ad7e8d3ce6eaabb5d9e3ff532c27d78c82d38a40"))
    overlay(apk("skalibs-libs-2.14.4.0-r0", "cf56900eea79347e8ccdaccb2917a19dae138d1eb083b4b80f85ea1bd73998be"))


def keep_debian(name):
    if name.startswith("usr/bin/"):
        return name.split("/")[-1].startswith(("apt", "dpkg", "debconf", "deb-systemd")) or name.split("/")[-1] in {
            "bash", "sh", "dash", "install", "mountpoint", "perl", "awk", "mawk", "gpgv", "tar", "gzip", "gunzip",
            "update-alternatives", "getent", "ldd", "run-parts", "which", "which.debianutils"}
    if name.startswith("usr/sbin/"):
        return name.split("/")[-1] in {
            "ldconfig", "dpkg-preconfigure", "dpkg-reconfigure", "start-stop-daemon",
            "adduser", "addgroup", "useradd", "groupadd", "invoke-rc.d", "update-rc.d", "policy-rc.d"}
    if name.startswith("usr/share/zoneinfo/"):
        return name in {"usr/share/zoneinfo/Etc", "usr/share/zoneinfo/Etc/UTC", "usr/share/zoneinfo/UTC"}
    return not name.startswith(("usr/lib/aarch64-linux-gnu/gconv/", "usr/lib/aarch64-linux-gnu/security/",
                                "usr/lib/aarch64-linux-gnu/perl-base/unicore/", "var/cache/debconf/templates.dat-old"))


def debian():
    # The single OCI layer from docker-debian-artifacts, arm64v8/bookworm/slim.
    overlay(fetch("https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts/"
                  "c6456e3451089a15330de6fa33c75d47fa1ef247/bookworm/slim/oci/blobs/rootfs.tar.gz",
                  "e8aec582d9747d2837a39db4c7b4a443b1e28562159b1ad600f6237f25b83900",
                  "debian.tar.gz"), keep_debian)
    overlay(deb(BUSYBOX_PATH, BUSYBOX), lambda name: name != "bin")
    files["usr/bin/busybox"] = files.pop("bin/busybox")
    overlay(deb("d/dropbear/dropbear-bin_2022.83-1+deb12u3_arm64",
                "5ac2b0026ee47cbbb2378e339400a183196e9fe291d4794754b144b2dd8723e0"))
    overlay(deb("libt/libtomcrypt/libtomcrypt1_1.18.2-6_arm64",
                "e9fb6df9fde6b428fd7ae0dbbd012a20b77db999adbf38e4b331357c0ca04ec3"))
    overlay(deb("libt/libtommath/libtommath1_1.2.0-6+deb12u1_arm64",
                "517fb3c1c0a0277fa55f332bdf7b5e6f9d9bd35edfbc95344c3eb2edc3cd365b"))
    applets("usr/bin")
    add("etc/mtab", b"/proc/mounts", stat.S_IFLNK | 0o777)
    add("etc/hosts", b"127.0.0.1 localhost blood-arm64\n")


def applets(directory):
    for applet in """[ [[ ash basename cat chgrp chmod chown chroot clear cmp cp cut date dd df diff dirname
        dmesg du echo env expr false find free grep head hostname id ip kill less ln ls md5sum mkdir
        mkfifo mknod mktemp mount mv netstat nslookup od ping poweroff printf ps pwd readlink
        realpath reboot rm rmdir sed seq setsid sha256sum sleep sort stat stty sync tail tee test timeout
        touch tr true tty umount uname uniq uptime vi wc wget whoami xargs yes zcat""".split():
        add(directory + "/" + applet, b"busybox", stat.S_IFLNK | 0o777)


def public_desktop():
    for name in "bin dev etc proc root sys tmp usr usr/local usr/local/bin usr/local/share".split():
        mode = {"root": 0o700, "tmp": 0o1777}.get(name, 0o755)
        add(name, mode=stat.S_IFDIR | mode)
    package = Path("build/fullsystem/initfs/busybox.deb")
    if not package.exists():
        package = fetch(DEBIAN + BUSYBOX_PATH + ".deb", BUSYBOX)
    if hashlib.sha256(package.read_bytes()).hexdigest() != BUSYBOX:
        raise ValueError(f"SHA256 mismatch for {package}")
    with archive(io.BytesIO(sp.check_output(["dpkg-deb", "--fsys-tarfile", package]))) as tar:
        add("bin/busybox", tar.extractfile("./bin/busybox").read(), stat.S_IFREG | 0o755)
        add("etc/busybox-copyright", tar.extractfile("./usr/share/doc/busybox-static/copyright").read())
    applets("bin")
    for name in "sh awk gzip gunzip tar".split():
        add("bin/" + name, b"busybox", stat.S_IFLNK | 0o777)
    add("etc/os-release", b'NAME="Linux / BusyBox"\n')
    add("etc/passwd", b"root:x:0:0:root:/root:/bin/sh\n")
    add("etc/group", b"root:x:0:\ntty:x:5:\n")
    add("etc/hosts", b"127.0.0.1 localhost blood-arm64\n")
    desktop()


def notice(name, data):
    notices = OUT / "notices"
    notices.mkdir(exist_ok=True)
    (notices / name).write_bytes(data)
    add("etc/" + name, data)


def desktop():
    # Link against the selected root's musl. The public image only uses Debian packages.
    loader = "lib/ld-musl-aarch64.so.1"
    if loader not in files:
        with archive(deb("m/musl/musl_1.2.5-3.1~deb13u1_arm64",
                         "46cf1fcaa2d49d1573ef0ceabdb36e04a359a9a37d8e4304024f9018682e3f35")) as tar:
            add("lib", mode=stat.S_IFDIR | 0o755)
            add(loader, tar.extractfile("./usr/lib/aarch64-linux-musl/libc.so").read(), stat.S_IFREG | 0o755)
            add("lib/libc.so", b"ld-musl-aarch64.so.1", stat.S_IFLNK | 0o777)

    musl = deb("m/musl/musl-dev_1.2.5-3.1~deb13u1_arm64",
               "384ea029e3694baac696d3993d93246f9a4b3741c493697e1ceb7256d8820748")
    with archive(musl) as tar, tempfile.TemporaryDirectory(dir=OUT) as tmp:
        notice("musl-copyright", tar.extractfile("./usr/share/doc/musl-dev/copyright").read())
        for entry in tar:
            if entry.isreg() and entry.name.startswith(("./usr/include/", "./usr/lib/")):
                tar.extract(entry, path=tmp, filter="data")
        lib = Path(tmp) / "usr/lib/aarch64-linux-musl"
        binary = Path(tmp) / "desktop"
        (lib / "libc.so").write_bytes(files[loader][3])
        sp.run(["clang", "--target=aarch64-linux-musl", "--sysroot=" + tmp, "-fuse-ld=lld",
                "-isystem", Path(tmp) / "usr/include/aarch64-linux-musl", "-O2", "-Wall", "-Wextra",
                "-Werror", "-nostdlib", "-no-pie", "-Wl,--build-id=none,-s", lib / "crt1.o",
                SRC / "desktop.c", "-L" + str(lib), "-lc", "-o", binary], check=True)
        add("usr/local/bin/desktop", binary.read_bytes(), stat.S_IFREG | 0o755)
    with archive(deb("c/console-setup/keyboard-configuration_1.221_all",
                     "d410789d702346e3fee560d1a32ecc850dcbba343ac3983ed713feb0873a8d4a")) as tar:
        doc = "./usr/share/doc/keyboard-configuration/"
        notice("console-setup-copyright", tar.extractfile(doc + "copyright").read())
        notice("console-fonts-copyright", gzip.decompress(tar.extractfile(doc + "copyright.fonts.gz").read()))
    with archive(deb("c/console-setup/console-setup-linux_1.221_all",
                     "65fac4777b0d36e48d90c577ba296c9ceeb051210aa1bf405925e2bf6bc6fecd")) as tar:
        font = gzip.decompress(tar.extractfile("./usr/share/consolefonts/Lat15-Fixed16.psf.gz").read())
        assert font[:4] == bytes([0x36, 4, 2, 16])
        add("usr/local/share/font.bin", font[4:4+128*16])


def main(profile, output=None):
    if profile == "debian":
        debian()
    elif profile in ("alpine", "desktop"):
        alpine()
        if profile == "desktop":
            desktop()
    elif profile == "public-desktop":
        public_desktop()
    else:
        sys.exit("usage: distros/build.sh [alpine|debian|desktop|public-desktop ...]")
    add("init", (SRC / "init").read_bytes(), stat.S_IFREG | 0o755)
    if profile != "public-desktop":
        add("usr/local/bin/start-ssh", (SRC / "start-ssh").read_bytes(), stat.S_IFREG | 0o755)
    write_newc(output or profile)


if __name__ == "__main__":
    main(sys.argv[1])

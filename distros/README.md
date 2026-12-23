# ARM64 distributions on the Blood board

Blood executes Linux at EL1 and the distribution's own programs at EL0. These
profiles run on the native or Wasm board without unkernel, QEMU, containers,
a privileged mount or an ARM host.

## Build and run

From the repository root, build the [standalone board](../fullsystem/README.md)
first. The distribution builders use Bash, Python 3.12+, curl, dpkg-deb, dtc,
sha256sum and, for the graphical profiles, Clang and LLD with AArch64 support.
The Debian vendor kernel profile also needs zstd. Tests use Node 24 and
mkfs.ext4. Use the same tool versions for byte-for-byte rebuilds.

```sh
fullsystem/build.sh
distros/build.sh                       # alpine, debian, desktop
distros/run.sh alpine                   # native serial console
printf 'apt --version\npoweroff -f\n' | distros/run.sh debian
node distros/test.mjs
```

Pass one or more names to `distros/build.sh` to build a subset.
The console starts as root. Use `poweroff -f` to shut down or Ctrl+] to
exit the native runner. The native CLI supplies serial I/O. Use the browser
or the Node VirtIO backend for a disk or network.

| Profile | Guest | Linux |
| --- | --- | --- |
| alpine | Alpine 3.22.8 minirootfs, ash and apk | Board 6.12 |
| debian | Debian 12 bookworm-slim, dash, bash, apt and dpkg | Board 6.12 |
| desktop | Alpine with the framebuffer desktop | Board 6.12 |
| public-desktop | Debian BusyBox static, musl and the framebuffer desktop | Board 6.12 |
| alpine-vendor | Alpine with matching modules | Alpine 6.12.123-0-virt |
| debian-vendor | Debian with matching modules | Debian 6.1.0-50-cloud-arm64 |

Build the additional profiles independently.

```sh
distros/public-desktop.sh
distros/vendor.sh                      # or distros/vendor.sh alpine
distros/run.sh debian-vendor
node distros/test.mjs alpine debian desktop public-desktop alpine-vendor debian-vendor
```

The test uses a fresh 16 MiB ext4 disk shared between successive boots. It
checks messages from the running shell, its TTY, the network configuration,
persistence of a file under /root, local apk and dpkg installs on the
distribution consoles, and PSCI shutdown. Desktop checks send mouse and
keyboard input, compare rendered glyphs with the guest font, create a folder
in Files and check for it from the shell. Vendor kernels take longer to boot.
Set `BOARD_WASM` to test another board build. The tests run offline once the
archives and their cached package inputs have been built.

## Desktop

Build the [browser board](../browser/README.md) after generating the guest
images. The local bundle picks up the Alpine desktop. The public bundle
uses `public-desktop.cpio`, a separate Linux / BusyBox build without Alpine,
SSH or a package manager.

[desktop.c](desktop.c) runs inside Linux. It maps /dev/fb0 as 1024×768
XRGB8888 with a 4096-byte stride at physical address 0x47800000. A shell
runs on a real 80×24 pseudo-terminal via forkpty. [terminal.h](terminal.h)
handles ASCII, basic ANSI colors and a subset of VT100 cursor movement and
erase sequences. Full-screen applications that need a complete terminal
emulator may render incorrectly. The desktop mirrors PTY output to PL011.

* Ctrl+L opens Applications. Select Terminal, Files or System information
  with the arrows and Enter, or click a menu item.
* Ctrl+T focuses Terminal. Ctrl+F refreshes and focuses Files. The top
  panel and both windows also accept clicks.
* In Files, use arrows or j/k to select an entry. Enter opens a directory
  or previews the beginning of a regular file. Backspace goes back, h goes
  home, r refreshes, and a period toggles hidden entries. Press n, type a
  folder name and press Enter to create it.
* Input is raw serial bytes on /dev/ttyAMA0. A left click sends
  `ESC[<0;X;YM` with decimal, one-based **pixel** coordinates. For example,
  `\x1b[<0;60;20M` opens Applications. Arrow keys use CSI A/B/C/D.

## Storage, networking and SSH

[init](init) mounts proc, sysfs, devtmpfs and devpts. An existing ext4
filesystem on /dev/vda mounts at /data, with /data/root bind-mounted on
/root. The guest never formats the disk. Use a trusted disk because this
home also holds SSH authorization and host keys. The rest of the system,
including installed packages, lives in RAM and resets at shutdown.

When eth0 is present, init sets 10.0.2.15/24, gateway 10.0.2.2 and DNS
10.0.2.3. See the [network guide](../net/README.md) for available services,
mirror access, and end-to-end installation and SSH tests.

```sh
node net/ssh.mjs --key ~/.ssh/id_ed25519.pub --port 2222
```

The distribution profiles include Dropbear. The [start-ssh](start-ssh)
helper requires /root/.ssh/authorized_keys, generates an Ed25519 host key
under /root/.ssh on first use and disables password logins. With eth0 and
a preseeded authorized_keys, init starts it automatically. No keys are
embedded in the archives.

## Images and reproducibility

Each profile generates `build/distros-native/NAME.cpio` and a matching
`NAME.dtb`. Load the initramfs at RAM + 56 MiB with
`initrdOffsetMiB: 56`. Call [personalize](../fullsystem/entropy.mjs) on a
fresh copy of the DTB before boot to supply the time and a fresh random
seed. Without a personalized clock, the guest falls back to 2026-12-18.
The DTB specifies ramfs so the larger initramfs can be unpacked in 128 MiB.
Use the board Image unless the profile supplies its own `NAME.Image`.

[build.py](build.py) pins every download by SHA-256, verifies cached files,
and writes root-owned newc archives with stable ordering and timestamps.
The Alpine input is the official aarch64 minirootfs. Debian uses the arm64v8
bookworm/slim OCI layer from debuerreotype commit
`c6456e3451089a15330de6fa33c75d47fa1ef247`. Its complete filesystem exceeds
the board's 48 MiB initramfs budget. The builder keeps the package manager,
keyrings and package database, substitutes Debian BusyBox applets for many
utilities, and prunes most administrative tools, PAM modules, optional
character conversions, Perl Unicode tables and non-UTC time zones.
Package databases describe the base images, including pruned files. Extra
tools such as Dropbear are overlaid from verified packages. Some maintainer
scripts may require missing tools, and full repository indexes can exhaust
RAM. The tests install small packages from the attached disk.

[vendor.py](vendor.py) pins Alpine linux-virt and Debian's signed cloud
kernel packages. It extracts Alpine's gzip payload from EFI zboot and
uses Debian's arm64 Image directly. Matching modules are loaded in
dependency order from /drivers, including VirtIO MMIO, block and network.
Alpine also needs ext4 and its dependencies. The stock Debian kernel needs
more space during boot, so only `debian-vendor.cpio` is a Zstandard-compressed
newc archive. Linux unpacks it directly. The others are uncompressed.

The public desktop uses the same pinned Debian busybox-static package as
the base board, Debian musl 1.2.5 and the ASCII glyphs of Debian
console-setup's Lat15-Fixed16 font. The build embeds their notices in /etc
and stages musl and font notices in `build/distros-native/notices/` for the
public bundle alongside the board's Linux and BusyBox notices. The source
and build inputs for the desktop are in this directory. Keep downloaded
packages, generated archives, and local disk images out of Git.

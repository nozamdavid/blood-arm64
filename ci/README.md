# Continuous integration

GitHub Actions runs `bash ci/check.sh` on Ubuntu 24.04 x86-64 for pushes, pull requests and manual runs. The script downloads and verifies Blood 0.0.19 with its standard library store, Clang and LLD 21.1.8, Node 24.23.0 with its bundled npm, and CPython 3.12.13. It creates `.venv` for the hashed Unicorn and Z3 wheels and uses the repository lockfiles for the Blood and browser packages.

The host needs Bash, Git, curl, GNU core utilities, tar with gzip and xz support, `dpkg-deb`, Perl, GNU make, OpenSSL development headers, and a native linker and C development libraries (provided by `build-essential` on Ubuntu). The unpacked LLVM packages use the host's glibc, C++ runtime, zlib, zstd, libedit and libffi. Downloads need access to GitHub, Node.js, apt.llvm.org, snapshot.ubuntu.com, PyPI, npm, the pinned distribution images, kernel.org and deb.debian.org. The script installs everything it downloads in the source tree as the current user.

## Run from a clean source snapshot

From the repository root, use a fresh archive so existing build products, installed toolchains and other edits in the checkout cannot affect the run. `HEAD` selects the source to test. The copy adds the current CI files, including uncommitted CI edits.

```bash
set -euo pipefail
mkdir -p build/ci
scratch=$(mktemp -d "$PWD/build/ci/clean.XXXXXXXX")
mkdir "$scratch/src"
git archive HEAD | tar -xf - -C "$scratch/src"
cp -a ci "$scratch/src/"
(cd "$scratch/src" && bash ci/check.sh) 2>&1 | tee "$scratch/check.log"
```

The script prints the compiler and linker versions before running `tests/check.sh` for Blood checks, lint, debug and release tests, examples, the Wasm ABI and JIT suites, and Unicorn comparisons. It then installs the locked browser packages with `npm ci`, builds the Blood-only kernel and runs `npm test`. The browser test boots that kernel under Node and checks the guest and its intentional traps. CI also runs the symbolic memory proofs, fetches and checks the images,
reboots Alpine and Debian, exercises SMP contention and snapshot restore,
and builds the native and WebAssembly board. It downloads the kernel build
tools into the checkout and checks the upstream Linux Image on both hosts. The
last step packages the static browser site. Chromium and the optional
comparisons requiring an unkernel checkout run separately. Set `JOBS` to
control kernel build parallelism (default 4).

The board checks also need mkfs.ext4 from e2fsprogs. They exercise the
native ABI, symbolic board properties, VirtIO reboot and networking, SMP
snapshot replay, JIT differential checks and the public desktop image.
Stock vendor kernels, live package mirrors and SSH are separate opt-in
tests documented in the distribution and network guides.

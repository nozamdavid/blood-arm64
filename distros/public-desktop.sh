#!/usr/bin/env bash
# Requires the same verified Debian busybox-static package as the base board.
set -euo pipefail
cd "$(dirname "$0")"/..
exec distros/build.sh public-desktop

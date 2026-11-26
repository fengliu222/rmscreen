#!/bin/bash
# Runs inside the rmscreen-build container (see ../build.sh). Installs what is missing:
#   the official rm2 SDK at /opt/rm2sdk (from the installer given as $1),
#   Rust at /opt/rust (rustup, toolchain 1.100.0, target armv7-unknown-linux-gnueabihf).
# Both stay in the container's own file system; nothing is written to the mounted directories.
set -euo pipefail
if [ ! -f /opt/rm2sdk/environment-setup-cortexa7hf-neon-remarkable-linux-gnueabi ]; then
  echo "installing the rm2 SDK"
  command -v zstd >/dev/null || { apt-get update -qq && apt-get install -y -qq zstd >/dev/null; }
  sh "$1" -y -d /opt/rm2sdk >/dev/null
fi
export RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo
if [ ! -x /opt/rust/cargo/bin/cargo ]; then
  echo "installing Rust"
  curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain 1.100.0 -t armv7-unknown-linux-gnueabihf >/dev/null
fi

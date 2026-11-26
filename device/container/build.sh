#!/bin/bash
# Runs inside the rmscreen-build container after setup.sh: builds the Rust library, then the Qt
# program linked against it, and leaves the stripped executable at /w/out/rmscreen-screen.
set -euo pipefail
export RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo PATH=/opt/rust/cargo/bin:$PATH
cd /w/core
RUSTFLAGS="-C target-cpu=cortex-a7 -C target-feature=+neon" CARGO_TARGET_DIR=/build/core \
  cargo build --release --lib --target armv7-unknown-linux-gnueabihf
export LC_ALL=C.UTF-8
unset LD_LIBRARY_PATH
. /opt/rm2sdk/environment-setup-cortexa7hf-neon-remarkable-linux-gnueabi
cmake -S /w/app -B /build/app -DCMAKE_BUILD_TYPE=Release \
  -DSCREEN_CORE=/build/core/armv7-unknown-linux-gnueabihf/release/libscreen_core.a >/dev/null
cmake --build /build/app
mkdir -p /w/out
$STRIP -o /w/out/rmscreen-screen /build/app/rmscreen-screen

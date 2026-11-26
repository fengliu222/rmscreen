#!/bin/bash
# Builds the tablet program on an Apple Silicon Mac. Result: device/out/rmscreen-screen, a stripped
# 32-bit ARM executable for the reMarkable 2.
#
# Everything is compiled inside a Linux arm64 container (Apple's `container` tool) named
# rmscreen-build. This script creates it when it is missing, installs the official rm2 SDK and Rust
# inside it the first time, then builds:
#   core/  Rust: Blitz layout + paint + hit testing behind a C interface -> libscreen_core.a
#   app/   C++/QML: the Qt Quick program, linked against that library      -> rmscreen-screen
# The container mounts this device/ directory read-write at /w and the SDK installer's directory
# read-only at /dl. The SDK, Rust and all build directories live in the container's own file
# system: the Mac file system is case-insensitive, which breaks the SDK.
#
# Environment:
#   RMSCREEN_SDK_INSTALLER  the SDK installer (default: ~/.cache/rmscreen/, the official download).
#                           If the file is missing it is downloaded there (about 330 MB); its
#                           sha256 is checked either way.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
NAME=rmscreen-build
IMAGE=docker.io/library/python:3.12-bookworm
# From https://developer.remarkable.com/links, row "3.29.1.0", reMarkable 2, aarch64 host.
SDK_URL=https://storage.googleapis.com/remarkable-codex-toolchain/3.29.1.0/remarkable-production-image-6.0.112-rm2-public-aarch64-toolchain.sh
SDK_SHA256=07a1bb72120fcd82b4476b318a00ee33f845229013a6627b711bf4a1df800b69
SDK_INSTALLER=${RMSCREEN_SDK_INSTALLER:-"$HOME/.cache/rmscreen/$(basename "$SDK_URL")"}

if [ ! -f "$SDK_INSTALLER" ]; then
  SDK_INSTALLER="$HOME/.cache/rmscreen/$(basename "$SDK_URL")"
  if [ ! -f "$SDK_INSTALLER" ]; then
    echo "SDK installer not found, downloading $SDK_URL"
    mkdir -p "$(dirname "$SDK_INSTALLER")"
    curl -fL --progress-bar -o "$SDK_INSTALLER.part" "$SDK_URL"
    mv "$SDK_INSTALLER.part" "$SDK_INSTALLER"
  fi
fi
actual=$(shasum -a 256 "$SDK_INSTALLER" | cut -d' ' -f1)
[ "$actual" = "$SDK_SHA256" ] || { echo "SDK installer $SDK_INSTALLER has sha256 $actual, expected $SDK_SHA256" >&2; exit 1; }
sdk_dir=$(cd "$(dirname "$SDK_INSTALLER")" && pwd)

[ "$(container system status 2>/dev/null | awk '$1 == "status" {print $2}')" = running ] || container system start

# A container left over from another checkout mounts a directory that may no longer exist.
if container inspect "$NAME" >/dev/null 2>&1; then
  mounts=$(container inspect "$NAME" | jq -r '.[0].configuration.mounts[] | "\(.destination)=\(.source)"' | sort | tr '\n' ' ')
  if [ "$mounts" != "/dl=$sdk_dir /w=$here " ]; then
    echo "container $NAME mounts other directories ($mounts), recreating it"
    container rm -f "$NAME" >/dev/null
  fi
fi
if ! container inspect "$NAME" >/dev/null 2>&1; then
  echo "creating container $NAME"
  container run -d --name "$NAME" --platform linux/arm64 -c 6 -m 6G -v "$here:/w" -v "$sdk_dir:/dl:ro" "$IMAGE" sleep infinity >/dev/null
fi
[ "$(container inspect "$NAME" | jq -r '.[0].status.state')" = running ] || container start "$NAME" >/dev/null
# A start has hung before (stuck in "Starting container"); give it a minute, then say what to do.
for _ in $(seq 60); do
  [ "$(container inspect "$NAME" | jq -r '.[0].status.state')" = running ] && break
  sleep 1
done
[ "$(container inspect "$NAME" | jq -r '.[0].status.state')" = running ] || {
  echo "container $NAME did not start. Try: pkill -f 'containers/$NAME'; container rm -f $NAME; then run this again" >&2
  exit 1
}

container exec -e LC_ALL=C.UTF-8 "$NAME" bash /w/container/setup.sh "/dl/$(basename "$SDK_INSTALLER")"
container exec -e LC_ALL=C.UTF-8 "$NAME" bash /w/container/build.sh
file "$here/out/rmscreen-screen"
ls -la "$here/out/rmscreen-screen"

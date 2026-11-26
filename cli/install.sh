#!/bin/sh
# 把 rmscreen 编译成单个可执行文件，放到指定目录（默认 ~/.local/bin）。
# 用法：cli/install.sh [目标目录]
set -eu
target="${1:-$HOME/.local/bin}"
mkdir -p "$target"
target="$(cd "$target" && pwd)"  # 下面要换目录，先把相对路径变成绝对路径
cd "$(dirname "$0")"
bun build --compile src/main.ts --outfile "$target/rmscreen"
echo "已装到 $target/rmscreen"

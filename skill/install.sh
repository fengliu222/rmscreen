#!/bin/sh
# 把 skill/rmscreen 链接到 Claude Code 和 Codex 的全局 skill 目录（Codex 兼容已有的 ~/.codex/skills 和官方文档写的 ~/.agents/skills，两个都链）。
# 已有同名的链接就换成指向这里；已有同名的真实目录或文件就不动，报错退出。
set -eu

src=$(cd "$(dirname "$0")/rmscreen" && pwd)

for dir in "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.agents/skills"; do
  if [ ! -d "$dir" ]; then
    echo "跳过 ${dir}：目录不存在"
    continue
  fi
  target="$dir/rmscreen"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "$target 已存在而且不是链接，没有动它" >&2
    exit 1
  fi
  ln -sfn "$src" "$target"
  echo "已链接 $target -> $src"
done

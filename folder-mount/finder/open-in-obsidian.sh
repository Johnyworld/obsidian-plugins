#!/usr/bin/env bash
# Finder에서 고른 폴더를 Obsidian 볼트에 마운트하고 엽니다 (folder-mount 플러그인 필요).
# .md 파일을 고르면 Obsidian으로 그 파일만 엽니다 (Obsidian 1.14+ 의 '볼트 밖 파일 열기').
#
#   ./open-in-obsidian.sh <폴더 또는 파일> [...]
#
# 마운트할 볼트 이름: 환경변수 OBSIDIAN_MOUNT_VAULT. 비우면 마지막으로 연 볼트.
# Finder 빠른 동작에서는 ~/.zshrc 를 읽지 않으므로, 빠른 동작 안에서 변수를 직접 지정하세요.

set -euo pipefail

VAULT="${OBSIDIAN_MOUNT_VAULT:-}"

urlencode() {
  osascript -l JavaScript -e 'function run(a) { return encodeURIComponent(a[0]) }' "$1"
}

for p in "$@"; do
  if [ -d "$p" ]; then
    url="obsidian://folder-mount?path=$(urlencode "$p")"
    [ -n "$VAULT" ] && url="obsidian://folder-mount?vault=$(urlencode "$VAULT")&path=$(urlencode "$p")"
    open "$url"
  elif [ -f "$p" ]; then
    open -a Obsidian "$p"
  fi
done

#!/usr/bin/env bash
# 이 레포의 플러그인을 Obsidian 볼트에 설치(최신 버전으로 덮어쓰기)합니다.
#
#   ./install.sh                 # OBSIDIAN_VAULTS 가 있으면 그 볼트들에, 없으면 경로를 물어봄
#   ./install.sh "<볼트 경로>"    # 지정한 볼트에 바로 설치 (OBSIDIAN_VAULTS 무시)
#
# 환경변수 OBSIDIAN_VAULTS: 볼트 경로 목록, 쉼표(,)로 구분
#   export OBSIDIAN_VAULTS="$HOME/Documents/Vault A,$HOME/Documents/Vault B"
#
# - main.js / manifest.json / styles.css 만 덮어쓰고, 플러그인 설정(data.json)은 그대로 둡니다.
# - 볼트의 플러그인 폴더가 이 레포를 가리키는 심볼릭 링크면 건드리지 않습니다.
# - 설치한 플러그인을 커뮤니티 플러그인 목록(community-plugins.json)에 켜 둡니다.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS=(goal-meter habit-calendar inline-icon folder-mount csv-editor fold-toggle)
FILES=(main.js manifest.json styles.css)

# 끌어다 놓기·복사로 붙는 따옴표, 백슬래시 이스케이프, 앞뒤 공백, 끝 슬래시, ~ 정리
normalize_path() {
  local v="$1"
  v="$(printf '%s' "$v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  v="${v#\"}"; v="${v%\"}"
  v="${v#\'}"; v="${v%\'}"
  v="$(printf '%s' "$v" | sed -e 's/\\\(.\)/\1/g')"
  v="${v/#\~/$HOME}"
  v="${v%/}"
  [ "$(basename "$v")" = ".obsidian" ] && v="$(dirname "$v")"
  printf '%s' "$v"
}

manifest_version() {
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -1
}

# 볼트 하나에 설치. 실패하면 1 반환
install_to_vault() {
  local vault="$1"
  echo
  echo "▸ 설치 대상: $vault"

  if [ -z "$vault" ] || [ ! -d "$vault" ]; then
    echo "  ✗ 폴더를 찾을 수 없습니다." >&2
    return 1
  fi
  if [ ! -d "$vault/.obsidian" ]; then
    echo "  ✗ Obsidian 볼트가 아닙니다 (.obsidian 폴더 없음)." >&2
    return 1
  fi

  local dest_root="$vault/.obsidian/plugins"
  mkdir -p "$dest_root"

  local p src dest version old f
  for p in "${PLUGINS[@]}"; do
    src="$REPO_DIR/$p"
    dest="$dest_root/$p"
    version="$(manifest_version "$src/manifest.json")"

    if [ -L "$dest" ]; then
      if [ "$(cd "$dest" 2>/dev/null && pwd -P)" = "$(cd "$src" && pwd -P)" ]; then
        echo "  = $p $version (이 레포에 링크돼 있음 — 건너뜀)"
        continue
      fi
      rm "$dest"   # 다른 곳을 가리키는 링크는 실제 폴더로 바꿈
    fi

    old=""
    [ -f "$dest/manifest.json" ] && old="$(manifest_version "$dest/manifest.json")"

    mkdir -p "$dest"
    for f in "${FILES[@]}"; do
      [ -f "$src/$f" ] && cp "$src/$f" "$dest/$f"
    done

    if [ -n "$old" ]; then
      echo "  ✓ $p $old → $version (덮어씀)"
    else
      echo "  ✓ $p $version (새로 설치)"
    fi
  done

  # 커뮤니티 플러그인 목록에 켜기
  local cp_json="$vault/.obsidian/community-plugins.json"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$cp_json" "${PLUGINS[@]}" <<'PY'
import json, os, sys
path, ids = sys.argv[1], sys.argv[2:]
cur = []
if os.path.exists(path):
    try:
        with open(path, encoding="utf-8") as f:
            cur = json.load(f)
    except ValueError:
        print(f"  ⚠ {path} 를 읽지 못해 플러그인 켜기를 건너뜁니다.")
        sys.exit(0)
added = [i for i in ids if i not in cur]
if added:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(cur + added, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print("  ✓ 켜 둔 플러그인: " + ", ".join(added))
PY
  else
    echo "  ⚠ python3 가 없어 플러그인을 켜지 못했습니다. 설정 → 커뮤니티 플러그인에서 직접 켜 주세요."
  fi
}

ask_vault_path() {
  local input
  # 결과만 stdout 으로 내보내야 하므로 안내 문구는 stderr 로
  echo >&2
  echo "볼트 폴더 경로를 입력하세요. (Finder에서 폴더를 터미널로 끌어다 놓아도 됩니다)" >&2
  read -r -p "> " input || true
  normalize_path "$input"
}

# ── 1. 최신 버전 받기 (git 레포일 때만, 실패해도 계속)
if git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "▸ 최신 버전 받는 중 (git pull)…"
  git -C "$REPO_DIR" pull --ff-only --quiet || echo "  ⚠ git pull 실패 — 지금 있는 버전으로 설치합니다."
fi

# ── 2. 설치할 볼트 정하기: 인자 > OBSIDIAN_VAULTS > 직접 입력
VAULTS=()
if [ $# -gt 0 ]; then
  for arg in "$@"; do VAULTS+=("$(normalize_path "$arg")"); done
elif [ -n "${OBSIDIAN_VAULTS:-}" ]; then
  IFS=',' read -r -a raw <<< "$OBSIDIAN_VAULTS"
  for v in "${raw[@]}"; do
    v="$(normalize_path "$v")"
    [ -n "$v" ] && VAULTS+=("$v")
  done
fi

if [ ${#VAULTS[@]} -eq 0 ]; then
  VAULTS=("$(ask_vault_path)")
elif [ $# -eq 0 ]; then
  echo
  echo "OBSIDIAN_VAULTS 에 저장된 볼트:"
  for v in "${VAULTS[@]}"; do
    if [ -d "$v/.obsidian" ]; then echo "  • $v"; else echo "  • $v  (⚠ 볼트를 찾을 수 없음)"; fi
  done
  read -r -p "이 볼트들에 설치할까요? [Y/n] " answer || answer="n"
  case "$answer" in
    ""|[Yy]*) ;;
    *) VAULTS=("$(ask_vault_path)") ;;
  esac
fi

# ── 3. 설치
failed=0
for v in "${VAULTS[@]}"; do
  install_to_vault "$v" || failed=$((failed + 1))
done

echo
if [ "$failed" -gt 0 ]; then
  echo "볼트 ${#VAULTS[@]}개 중 ${failed}개는 설치하지 못했습니다."
  exit 1
fi
echo "완료. Obsidian이 열려 있다면 다시 시작하거나 플러그인을 껐다 켜 주세요."
echo "(처음 설치한 볼트라면 설정 → 커뮤니티 플러그인에서 '제한 모드'가 꺼져 있어야 합니다.)"

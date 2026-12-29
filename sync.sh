#!/usr/bin/env bash
# shared/ 의 공통 코드를 각 플러그인의 main.js·styles.css 에 채워 넣습니다.
#
#   ./sync.sh           # 채워 넣기
#   ./sync.sh --check   # 원본과 다른 곳이 있는지만 확인 (있으면 1로 끝남)
#
# Obsidian 은 플러그인마다 main.js 하나만 읽으므로, 공통 코드를 불러오는 대신 복사해 둡니다.
# 플러그인 파일에 아래 두 줄이 있으면 그 사이를 shared/<이름> 의 내용으로 바꿉니다.
#   // ▼ shared/<이름>
#   // ▲ shared/<이름>
# 두 줄 사이를 직접 고치면 다음 실행 때 사라지므로, shared/ 의 원본을 고치세요.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# 커밋할 때 자동으로 확인하는 훅 켜기 (.githooks/pre-commit). 다른 훅 폴더를 쓰고 있으면 그대로 둠
if [ $# -eq 0 ] && [ -e .git ] && ! git config --get core.hooksPath >/dev/null; then
  git config core.hooksPath .githooks
  echo "  ✓ 커밋 전 확인 훅을 켰습니다."
fi

python3 - "$@" <<'PY'
import glob, os, re, sys

args = sys.argv[1:]
if args not in ([], ["--check"]):
    sys.exit("사용법: ./sync.sh [--check]")
check = bool(args)
OPEN = re.compile(r"^(?:// |/\* )▼ shared/(\S+)")
CLOSE = re.compile(r"^(?:// |/\* )▲ shared/(\S+)")
NOTE = "(여기 말고 원본을 고친 뒤 ./sync.sh)"

def marks(name):
    if name.endswith(".css"):
        return f"/* ▼ shared/{name} {NOTE} */", f"/* ▲ shared/{name} */"
    return f"// ▼ shared/{name} {NOTE}", f"// ▲ shared/{name}"

changed, used = [], set()
results = []
for path in sorted(glob.glob("*/main.js") + glob.glob("*/styles.css")):
    if path.startswith("shared/"):
        continue
    with open(path, encoding="utf-8") as f:
        text = f.read()
    out, name = [], None
    for no, line in enumerate(text.split("\n"), 1):
        start, end = OPEN.match(line), CLOSE.match(line)
        if name is None and start:
            name = start[1]
            src = os.path.join("shared", name)
            if not os.path.isfile(src):
                sys.exit(f"✗ {path}:{no} {src} 가 없습니다.")
            with open(src, encoding="utf-8") as f:
                body = f.read().strip("\n")
            first, last = marks(name)
            out += [first, *body.split("\n"), last]
            used.add(name)
        elif name is not None and end and end[1] == name:
            name = None
        elif start or end:
            sys.exit(f"✗ {path}:{no} ▼ 와 ▲ 의 짝이 맞지 않습니다.")
        elif name is None:
            out.append(line)
    if name is not None:
        sys.exit(f"✗ {path} shared/{name} 를 닫는 ▲ 줄이 없습니다.")
    new = "\n".join(out)
    if new != text:
        changed.append(path)
        results.append((path, new))

if not check:
    for path, new in results:  # 모두 읽은 뒤에 씀. 짝이 안 맞는 파일이 있으면 아무것도 바꾸지 않음
        with open(path, "w", encoding="utf-8") as f:
            f.write(new)
for path in changed:
    print(f"  {'✗ 원본과 다름' if check else '✓ 갱신'}: {path}")
for name in sorted(set(os.listdir("shared")) - used):
    print(f"  ⚠ 쓰는 곳이 없음: shared/{name}")
if not changed:
    print("  모두 원본과 같습니다.")
sys.exit(1 if check and changed else 0)
PY

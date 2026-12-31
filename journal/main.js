const { Plugin, MarkdownRenderChild, Notice, Platform, TFile, setIcon } = require("obsidian");

// ─────────────────────────────── 상수
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const DOW_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const VIEW_ALIAS = { calendar: "calendar", heatmap: "heatmap", list: "list", day: "day", 달력: "calendar", 히트맵: "heatmap", 리스트: "list", 목록: "list", 데이: "day", 하루: "day" };
const DEFAULT_FOLDER = "area/diary";
const MEMORIAL = "memorial"; // 기념일 문서 이름 (일기와 같은 폴더)
const MEMORIAL_COLOR = "var(--journal-memorial)";
const MAX_LINES = 4; // 달력 한 칸에 보이는 항목 수. 넘으면 +n
// 히트맵 진하기(%) 5단계: 보고 있는 기간에서 가장 많은 날 대비 비율로 정함
const BLUE_LEVELS = [40, 55, 70, 85, 100];
const GRAY_LEVELS = [8, 14, 20, 26, 32];
// 가장 많은 날이 늘 가장 진함 (2개가 최대면 2개 = 5단계, 1개 = 3단계)
const blueLevel = (n, max) => BLUE_LEVELS[Math.ceil((n / max) * 5) - 1];
// 최대가 5개가 안 되면 옅은 단계부터 하나씩 씀 (2개가 최대면 1단계, 2단계)
const grayLevel = (n, max) => GRAY_LEVELS[Math.ceil((n / Math.max(5, max)) * 5) - 1];
// '최근' 히트맵: 블록 안쪽 폭에 들어가는 만큼의 주. 칸 크기·간격은 styles.css .journal-heat-grid 와 같게
const HEAT_CELL = 10;
const HEAT_GAP = 3;
const HEAT_DOW_W = 18; // 요일 이름 열 폭(대략)
const HEAT_MAX_WEEKS = 53;
const HEAT_MIN_WEEKS = 8;
const STALE = "그 사이 문서가 바뀌어 고치지 못했어요. 다시 시도해 주세요.";

// ─────────────────────────────── 문서 이름(키): "2026" | "2026-12" | "2026-12-01"
// ▼ shared/dates.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 날짜는 "2026-12-01" 글자로 다룸. 글자 순서가 곧 날짜 순서
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m: 0-based
const dateKey = (d) => keyOf(d.getFullYear(), d.getMonth(), d.getDate());
const todayKey = () => dateKey(new Date());
// ▲ shared/dates.js
const rankOf = (key) => ({ 10: 0, 7: 1, 4: 2 })[key.length]; // 일 0 < 월 1 < 연 2
function validKey(key) {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(key);
  if (!m) return false;
  if (!m[2]) return true;
  const d = new Date(+m[1], +m[2] - 1, +(m[3] ?? 1));
  return d.getMonth() === +m[2] - 1 && d.getDate() === +(m[3] ?? 1);
}
function labelOf(key, long) {
  const [y, m, d] = key.split("-").map(Number);
  if (!m) return `${y}년`;
  if (!d) return long ? `${y}년 ${m}월` : `${m}월`;
  return `${long ? `${y}년 ` : ""}${m}월 ${d}일 (${DOW_NAMES[new Date(y, m - 1, d).getDay()]})`;
}

// ─────────────────────────────── 문서 읽기
//   - 메모
//   - [ ] 할 일            todo
//   - [x] 한 일            done
//   - [ ] ~~취소~~         cancelled
//   - [ ] → ~~미룬 일~~    later   (다른 날짜·월·연도로)
//   - [ ] ← ~~올린 일~~    up      (일 → 월·연, 월 → 연)
// 목록이 아닌 줄(제목·문단)은 text 로 보여주고, 코드 블록은 고치지 못하게 둠(fixed)
const BULLET_RE = /^(\s*)([-*+]|\d+[.)])(?:\s+(.*))?$/;
const TASK_RE = /^\[(.)\](?:\s+(.*))?$/;
const STRUCK_RE = /^(?:([→←])\s*)?~~((?:(?!~~).)+)~~$/;
// 맨 뒤에 붙은 `#태그1 #태그2` 가 그 항목의 태그. 태그만 있는 줄은 첫 태그를 글로 봄. `#12` 처럼 숫자뿐이면 태그가 아님
const TAG_BODY = "(?!\\d+$)[\\p{L}\\p{M}\\p{N}\\p{Extended_Pictographic}\\u200d_/-]+";
const TAG_RE = new RegExp(`^${TAG_BODY}$`, "u");
const TAIL_TAG_RE = new RegExp(`^(.*\\S)\\s+#(${TAG_BODY})$`, "u");
const tagId = (tag) => tag.toLowerCase(); // Obsidian처럼 대소문자를 구별하지 않음
function splitTags(text) {
  const tags = [];
  let body = text;
  for (let m; (m = TAIL_TAG_RE.exec(body)); body = m[1]) tags.unshift(m[2]);
  return { body, tags };
}
const withTags = (text, tags) => [text, ...tags.map((t) => `#${t}`)].join(" ");
const hasTag = (it, tags) => it.tags.some((t) => tags.some((x) => tagId(x) === tagId(t))); // 하나라도 있으면

const widthOf = (ws) => ws.replace(/\t/g, "    ").length;

function parseDoc(text) {
  const lines = text.split("\n");
  const items = [];
  let i = 0;
  if (/^---\s*$/.test(lines[0])) {
    const end = lines.findIndex((l, n) => n > 0 && /^---\s*$/.test(l));
    if (end > 0) i = end + 1; // 속성(frontmatter)
  }
  let fence = null;
  for (; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trimEnd();
    if (!line) continue;
    const ws = /^\s*/.exec(line)[0];
    const item = { line: i, raw, ws, indent: widthOf(ws), marker: "", kind: "text", state: null, text: line.trim(), tags: [] };
    const f = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || f) {
      if (!fence) fence = f;
      else if (f && f[0] === fence[0] && f.length >= fence.length && line.trim() === f) fence = null;
      items.push({ ...item, fixed: true });
      continue;
    }
    const b = BULLET_RE.exec(line);
    if (b) {
      item.marker = b[2];
      item.kind = "memo";
      item.text = b[3] ?? "";
      const t = TASK_RE.exec(item.text);
      if (t) {
        item.kind = "task";
        item.text = t[2] ?? "";
        item.state = /x/i.test(t[1]) ? "done" : "todo";
      }
    }
    const tail = splitTags(item.text);
    item.text = tail.body;
    item.tags = tail.tags;
    const s = item.state === "todo" && STRUCK_RE.exec(item.text);
    if (s) {
      const inner = splitTags(s[2]); // 취소선 안에 적은 태그도
      item.state = s[1] === "→" ? "later" : s[1] === "←" ? "up" : "cancelled";
      item.text = inner.body;
      item.tags = [...inner.tags, ...item.tags];
    }
    items.push(item);
  }
  return items;
}

// 최상위 항목만 → [{ at(items 번호), it, subs(딸린 하위 줄) }]. 하위 줄은 개수와 목록에 넣지 않고, 있다는 표시만 하다가 항목을 고르면 보여줌
function topsOf(items) {
  const tops = [];
  let prev = null; // 바로 앞 줄이 하위인지
  items.forEach((it, at) => {
    const top = tops[tops.length - 1];
    const inCode = it.fixed && items[at - 1]?.fixed; // 코드 블록은 들여쓰기와 상관없이 앞 줄을 따름
    const sub = inCode ? prev : !!top?.it.text && it.indent > top.it.indent;
    if (sub) top.subs.push(it);
    else tops.push({ at, it, subs: [] });
    prev = sub;
  });
  return tops.filter((t) => t.it.text);
}

// 무엇으로 셀지: todo | done | memo | off(취소했거나 다른 문서로 옮긴 일). 제목·구분선·코드처럼 세지 않는 것은 null
function countAs(it) {
  if (!it.text) return null;
  if (it.kind === "task") return it.state in ARROW ? "off" : it.state;
  return it.fixed || (it.kind === "text" && /^(#{1,6}\s|[-*_]{3,}$)/.test(it.text)) ? null : "memo";
}
function countItems(items) {
  const n = { todo: 0, done: 0, memo: 0, off: 0 };
  for (const it of items) {
    const as = countAs(it);
    if (as) n[as]++;
  }
  return n;
}

// ─────────────────────────────── 기념일 문서 읽기
//   * 1월
//     * 10일: 홍길동, 성춘향
//     * 12일: 결혼기념일
// parseDoc 의 항목들 → Map("01-10" → ["홍길동", "성춘향"]). `1월 10일: 이름` 처럼 한 줄에 적거나, 이름을 날짜 아래 줄에 하나씩 적어도 됨
function memorialsOf(items) {
  const all = new Map();
  let month = null;
  let day = null; // 이름 없이 날짜만 적은 줄 { key, indent }
  const add = (key, text) => {
    const names = text.split(/,(?![^()]*\))/).map((s) => s.trim()).filter(Boolean); // 괄호 안의 쉼표는 그대로
    if (names.length) all.set(key, [...(all.get(key) ?? []), ...names]);
  };
  for (const it of items) {
    if (it.fixed || !it.text) continue;
    if (day && it.indent > day.indent) {
      add(day.key, it.text);
      continue;
    }
    day = null;
    const m = /^(?:#{1,6}\s+)?(?:(\d{1,2})월)?\s*(?:(\d{1,2})일)?\s*(?:[:：]\s*(.*))?$/.exec(it.text);
    if (!m || (!m[1] && !m[2])) continue;
    if (m[1]) month = m[1];
    if (!month || !m[2]) continue;
    const key = `${pad(month)}-${pad(m[2])}`;
    if (!validKey(`2000-${key}`)) continue; // 2월 29일은 되고 2월 30일은 안 됨
    if (m[3]) add(key, m[3]);
    else day = { key, indent: it.indent };
  }
  return all;
}
// 그 달의 요약: "기념일 2" (기념일이 있는 날짜 수). 없으면 ""
function memorialSummary(memorials, month) {
  const n = [...memorials.keys()].filter((k) => k.startsWith(`${month}-`)).length;
  return n ? `기념일 ${n}` : "";
}
const plainLinks = (text) => text.replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1");

// ─────────────────────────────── 문서 고치기 (모두 text → 새 text, 줄을 못 찾으면 null)
const ARROW = { cancelled: "", later: "→ ", up: "← " };
function lineOf(it, state, text, tags = it.tags) {
  const cr = it.raw.endsWith("\r") ? "\r" : "";
  const head = it.marker ? `${it.ws}${it.marker} ` : it.ws;
  if (!state) return head + withTags(text, tags) + cr;
  // 안쪽에 있던 ~~ 는 취소선이 끊기지 않게 뺌
  const body = state in ARROW ? `${ARROW[state]}~~${text.replace(/~~/g, "")}~~` : text;
  return `${head}[${state === "done" ? "x" : " "}] ${withTags(body, tags)}${cr}`;
}

// 화면에 그릴 때의 줄을 지금 문서에서 찾음: 같은 자리 → 없으면 똑같은 줄이 하나뿐일 때 그 줄
function locate(text, item) {
  const items = parseDoc(text);
  let at = items.findIndex((x) => x.line === item.line && x.raw === item.raw);
  if (at < 0) {
    const same = items.flatMap((x, i) => (x.raw === item.raw ? [i] : []));
    if (same.length !== 1) return null;
    at = same[0];
  }
  let end = at + 1;
  while (end < items.length && items[end].indent > items[at].indent) end++;
  return { it: items[at], subs: items.slice(at + 1, end) };
}

function replaceLines(text, changes) {
  const lines = text.split("\n");
  for (const [n, s] of changes) lines[n] = s;
  return lines.join("\n");
}

// 상태 바꾸기. 하위 줄은 그대로 둠
function setState(text, item, state) {
  const f = locate(text, item);
  return f && replaceLines(text, [[f.it.line, lineOf(f.it, state, f.it.text)]]);
}

// value 는 태그까지 적힌 글
function setText(text, item, value) {
  const f = locate(text, item);
  const { body, tags } = splitTags(value);
  return f && replaceLines(text, [[f.it.line, lineOf(f.it, f.it.state, body, tags)]]);
}

function setTags(text, item, tags) {
  const f = locate(text, item);
  return f && replaceLines(text, [[f.it.line, lineOf(f.it, f.it.state, f.it.text, tags)]]);
}

function memoToTask(text, item) {
  const f = locate(text, item);
  return f && replaceLines(text, [[f.it.line, lineOf(f.it, "todo", f.it.text)]]);
}

function removeItem(text, item) {
  const f = locate(text, item);
  if (!f) return null;
  const lines = text.split("\n");
  const last = f.subs.length ? f.subs[f.subs.length - 1].line : f.it.line;
  lines.splice(f.it.line, last - f.it.line + 1);
  return lines.join("\n");
}

// at 번째 항목과 나란한(같은 부모 아래) 항목들을 하위 줄까지 묶음 → [{ start, end }] (items 번호, end 포함)
// 코드 블록은 사이에 끼워 넣지 못하게 통째로 한 묶음
function siblingsOf(items, at) {
  let from = at;
  while (from > 0 && items[from - 1].indent >= items[at].indent) from--;
  const parent = from > 0 ? items[from - 1].indent : -1;
  const units = [];
  for (let i = from; i < items.length && items[i].indent > parent; ) {
    let end = i;
    while (end + 1 < items.length && (items[end + 1].indent > items[i].indent || (items[end].fixed && items[end + 1].fixed))) end++;
    units.push({ start: i, end });
    i = end + 1;
  }
  return units;
}

// 순서 바꾸기: 항목을 하위 줄과 함께 나란한 항목 anchor 의 앞(뒤)으로 → { text, line(옮긴 뒤의 줄 번호) }
function reorderItem(text, item, anchor, after) {
  const items = parseDoc(text);
  const find = (x) => {
    const f = locate(text, x);
    return f ? items.findIndex((y) => y.line === f.it.line) : -1;
  };
  const a = find(item);
  const b = find(anchor);
  if (a < 0 || b < 0) return null;
  const units = siblingsOf(items, a);
  const me = units.find((u) => u.start === a);
  const to = units.find((u) => u.start === b);
  if (!me || !to || me === to) return null;
  const lines = text.split(/\r?\n/);
  const first = items[me.start].line;
  const count = items[me.end].line - first + 1;
  let at = after ? items[to.end].line + 1 : items[to.start].line;
  let chunk = lines.splice(first, count);
  if (at > first) at -= count;
  // 들여쓰기가 조금 다른 이웃 옆으로 가도 그 아래로 딸려 들어가지 않게 맞춤
  const { ws } = items[a];
  const next = items[b].marker ? items[b].ws : ws;
  if (next !== ws) chunk = chunk.map((l) => (l.startsWith(ws) && l.trim() ? next + l.slice(ws.length) : l));
  lines.splice(at, 0, ...chunk);
  return { text: lines.join(text.includes("\r\n") ? "\r\n" : "\n"), line: at };
}

// 옮길 줄들: 할 일과 거기에 딸린 하위 줄 모두
function linesToMove(text, item) {
  const f = locate(text, item);
  if (!f) return null;
  const subs = f.subs.map((s) => s.raw.trimEnd()).map((raw) => (raw.startsWith(f.it.ws) ? raw.slice(f.it.ws.length) : raw));
  return [`- [ ] ${withTags(f.it.text, f.it.tags)}`, ...subs];
}

function appendLines(text, add) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = text.trimEnd();
  return (body ? body + eol : "") + add.join(eol) + eol;
}

// 입력칸 글 → 줄. `- `, `- [ ] `, `[ ] ` 로 시작하게 적으면 고른 종류 대신 그대로 따름
function linesFromInput(value, kind) {
  return value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      if (/^[-*+]\s+\S/.test(l)) return l;
      const t = /^\[([ xX]?)\]\s+(.+)$/.exec(l);
      if (t) return `- [${t[1].trim() ? "x" : " "}] ${t[2]}`;
      return kind === "task" ? `- [ ] ${l}` : `- ${l}`;
    });
}

// 줄마다 태그를 붙임. 이미 적혀 있는 태그는 빼고
function tagLines(lines, tags) {
  return lines.map((l) => withTags(l, tags.filter((t) => !hasTag(splitTags(l), [t]))));
}

// ─────────────────────────────── 블록 설정
//   folder: area/diary
//   week-start: 일
//   view: heatmap | list | day
function parseSource(source) {
  const cfg = { folder: DEFAULT_FOLDER, weekStart: 1, view: "calendar" };
  for (const line of source.split("\n")) {
    const m = /^\s*(folder|week-start|view)\s*:\s*(.+?)\s*$/i.exec(line);
    if (!m) continue;
    const v = m[2];
    if (m[1].toLowerCase() === "folder") cfg.folder = v.split("/").filter(Boolean).join("/") || DEFAULT_FOLDER;
    else if (m[1].toLowerCase() === "view") cfg.view = VIEW_ALIAS[v.toLowerCase()] ?? cfg.view;
    else cfg.weekStart = DOW[v.toLowerCase()] ?? cfg.weekStart;
  }
  return cfg;
}

// 고른 보기를 블록에 저장. 다른 줄은 그대로 둠
async function saveView(plugin, el, ctx, view) {
  const sec = ctx.getSectionInfo(el);
  const file = plugin.app.vault.getAbstractFileByPath(ctx.sourcePath);
  if (!sec || !(file instanceof TFile)) return;
  await plugin.app.vault.process(file, (text) => {
    const lines = text.split("\n");
    const fence = /^\s*(`{3,}|~{3,})\s*journal\b/.exec(lines[sec.lineStart] ?? "")?.[1];
    if (!fence) return text;
    const end = lines.findIndex((l, i) => i > sec.lineStart && l.trim().startsWith(fence) && /^(`+|~+)$/.test(l.trim()));
    if (end < 0) return text;
    const body = lines.slice(sec.lineStart + 1, end).filter((l) => !/^\s*view\s*:/i.test(l));
    if (view !== "calendar") body.push(`view: ${view}`);
    lines.splice(sec.lineStart + 1, end - sec.lineStart - 1, ...body);
    return lines.join("\n");
  });
}

// ─────────────────────────────── 문서 저장소 (읽은 내용 기억 + 순서대로 쓰기)
class Store {
  constructor(app) {
    this.app = app;
    this.cache = new Map(); // path → { mtime, items }
    this.gen = 0; // 읽는 도중 파일이 바뀌었는지 확인용
    this.queue = Promise.resolve();
  }
  path(folder, key) {
    return `${folder}/${key}.md`;
  }
  file(folder, key) {
    const f = this.app.vault.getAbstractFileByPath(this.path(folder, key));
    return f instanceof TFile ? f : null;
  }
  forget(path) {
    this.gen++;
    this.cache.delete(path);
  }
  async load(folder, key) {
    const file = this.file(folder, key);
    if (!file) return [];
    const hit = this.cache.get(file.path);
    if (hit && hit.mtime === file.stat.mtime) return hit.items;
    const { gen } = this;
    const { mtime } = file.stat;
    const items = parseDoc(await this.app.vault.cachedRead(file));
    if (gen === this.gen) this.cache.set(file.path, { mtime, items });
    return items;
  }
  async memorials(folder) {
    return memorialsOf(await this.load(folder, MEMORIAL));
  }
  keys(folder) {
    const dir = this.app.vault.getAbstractFileByPath(folder);
    return (dir?.children ?? [])
      .filter((f) => f instanceof TFile && f.extension === "md")
      .map((f) => f.basename)
      .filter(validKey);
  }
  // prefixes("2026" 또는 "2026-12" 의 목록)와 그 안에 드는 월·일 문서들 → Map(키 → 개수와 센 항목들 items)
  // tags 가 있으면 그중 하나라도 붙은 항목만 셈
  async counts(folder, prefixes, tags = []) {
    const keys = this.keys(folder).filter((k) => prefixes.some((p) => k === p || k.startsWith(`${p}-`)));
    const count = async (k) => {
      let items = topsOf(await this.load(folder, k)).map((t) => t.it);
      if (tags.length) items = items.filter((it) => hasTag(it, tags));
      return [k, { ...countItems(items), items }];
    };
    return new Map(await Promise.all(keys.map(count)));
  }
  // 모든 문서의 항목 → [{ key, it, top }]. 하위 줄도 찾을 수 있게 넣고, top 은 목록에 보이는 최상위 항목
  async all(folder, tags = []) {
    const docs = await Promise.all(this.keys(folder).map(async (key) => [key, await this.load(folder, key)]));
    return docs.flatMap(([key, items]) =>
      topsOf(items)
        .filter((t) => !tags.length || hasTag(t.it, tags))
        .flatMap((t) => [t.it, ...t.subs].filter((it) => it.text && !it.fixed).map((it) => ({ key, it, top: t.it })))
    );
  }
  // 모든 문서의 태그 → [{ name, n }] 많이 쓴 순. 옮긴 일은 옮겨 간 문서에서 세므로 0번으로 침
  async tags(folder) {
    const all = new Map();
    for (const items of await Promise.all(this.keys(folder).map((k) => this.load(folder, k))))
      for (const { it } of topsOf(items))
        for (const id of new Set(it.tags.map(tagId))) {
          const t = all.get(id) ?? { name: it.tags.find((x) => tagId(x) === id), n: 0 };
          if (it.state !== "later" && it.state !== "up") t.n++;
          all.set(id, t);
        }
    return [...all.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, "ko", { numeric: true }));
  }

  // 쓰기는 한 번에 하나씩. 실패하면 알리고 false
  run(fn) {
    const job = this.queue.then(fn).then(
      () => true,
      (e) => {
        console.error("[journal]", e);
        new Notice(e?.message || "저장하지 못했어요.");
        return false;
      }
    );
    this.queue = job;
    return job;
  }
  async edit(folder, key, fn) {
    const file = this.file(folder, key);
    if (!file) throw new Error(STALE);
    let ok = false;
    await this.app.vault.process(file, (text) => {
      const next = fn(text);
      ok = next != null;
      return next ?? text;
    });
    this.forget(file.path);
    if (!ok) throw new Error(STALE);
  }
  // 항목 삭제. 남은 글이 하나도 없으면 파일도 휴지통으로 (속성이나 다른 글이 있으면 둠)
  async remove(folder, key, item) {
    await this.edit(folder, key, (text) => removeItem(text, item));
    const { vault, fileManager } = this.app;
    const file = this.file(folder, key);
    if (!file || (await vault.read(file)).trim()) return;
    // trashFile: 설정의 '삭제된 파일' 방식을 따름 (Obsidian 1.6.6+)
    if (fileManager?.trashFile) await fileManager.trashFile(file);
    else await vault.trash(file, true);
    this.forget(file.path);
  }
  async append(folder, key, lines) {
    const { vault } = this.app;
    const file = this.file(folder, key);
    if (file) return this.edit(folder, key, (text) => appendLines(text, lines));
    if (!(await vault.adapter.exists(folder))) await vault.createFolder(folder);
    await vault.create(this.path(folder, key), appendLines("", lines));
    this.forget(this.path(folder, key));
  }
  move(folder, from, item, to) {
    return this.copy(folder, from, item, to, rankOf(to) > rankOf(from) ? "up" : "later");
  }
  // 완료 후 이어서: 원래 항목은 완료로 두고(이미 완료면 그대로) 새 할 일로 한 번 더 적음
  continue(folder, from, item, to) {
    return this.copy(folder, from, item, to, "done");
  }
  // 새 문서에 먼저 적고 나서 원래 줄에 표시 (중간에 실패해도 내용이 사라지지 않게)
  async copy(folder, from, item, to, state) {
    const file = this.file(folder, from);
    const lines = file && linesToMove(await this.app.vault.read(file), item);
    if (!lines) throw new Error(STALE);
    await this.append(folder, to, lines);
    if (item.state === state) return;
    try {
      await this.edit(folder, from, (text) => setState(text, item, state));
    } catch (e) {
      console.error("[journal]", e);
      throw new Error(`${labelOf(to, true)}에 적었지만, 원래 항목에는 표시하지 못했어요.`);
    }
  }
}

// ─────────────────────────────── 글자 꾸미기: 링크, 굵게, 취소선, 코드
const INLINE_RE =
  /!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|!?\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|~~(.+?)~~|`([^`]+)`|(https?:\/\/[^\s<>]+)/g;
// 꾸미기 표시를 뺀 글자만 (달력 칸)
const plainText = (text) => text.replace(INLINE_RE, (all, ...m) => m[1] ?? m[2] ?? m.slice(0, 8).find((x) => x) ?? all);
function renderInline(app, el, text, sourcePath) {
  let at = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > at) el.appendText(text.slice(at, m.index));
    at = m.index + m[0].length;
    const url = m[4] ?? m[8];
    if (m[1] || (url && !/^[a-z][a-z0-9+.-]*:/i.test(url))) {
      let link = m[1] ?? url;
      if (!m[1]) {
        try {
          link = decodeURIComponent(url);
        } catch {} // 잘못된 % 표기는 적힌 그대로
      }
      const a = el.createEl("a", { cls: "internal-link", text: m[2] ?? m[3] ?? link });
      a.addEventListener("click", (e) => {
        e.preventDefault();
        closePopover();
        app.workspace.openLinkText(link, sourcePath, e.metaKey || e.ctrlKey);
      });
    } else if (url && /^(https?|obsidian|mailto):/i.test(url)) {
      el.createEl("a", { cls: "external-link", text: m[3] ?? url, attr: { href: url, target: "_blank", rel: "noopener" } });
    } else if (m[5]) el.createEl("strong", { text: m[5] });
    else if (m[6]) el.createEl("s", { text: m[6] });
    else if (m[7]) el.createEl("code", { text: m[7] });
    else el.appendText(m[0]);
  }
  if (at < text.length) el.appendText(text.slice(at));
}

// ─────────────────────────────── 열린 팝오버 (한 번에 하나) / 블록 상태 (다시 그려져도 보던 달 유지)
let pop = null;
function closePopover() {
  pop?.close();
}
const viewState = new Map(); // `${path}:${lineStart}` → { y, m, heatYear(null이면 최근), heatWeeks, tags(필터), query(검색어), day(데이뷰에서 보는 날짜, 없으면 오늘), feedAt(리스트에서 보던 자리) }
let addKind = "task"; // 새로 적을 종류: 마지막에 고른 것을 기억

// ▼ shared/month-picker.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// dates.js 와 obsidian 의 setIcon 을 씀. 모양은 month-picker.css
// ─────────────────────────────── 월 선택기: anchor 버튼 아래에 띄우는 연도 + 열두 달
// 창은 날짜 선택기와 함께 씀. 월은 `연 * 12 + (월 - 1)` 숫자로 다룸
// 블록 안에 두면 잘릴 수 있어 body 에 띄움. 다이얼로그 안이면 다이얼로그에 (밖에 두면 뒤에 가려지고 포커스를 빼앗김). 한 번에 하나만 열림
let picker = null; // 열린 창 { el, anchor, owner?, close }
const MONTH_COLS = 4;
const monthOf = (d) => d.getFullYear() * 12 + d.getMonth();
const monthKey = (m) => `${Math.floor(m / 12)}-${pad((m % 12) + 1)}`;
const monthTitle = (m) => `${Math.floor(m / 12)}년 ${(m % 12) + 1}월`;

// 월·날짜 선택기가 함께 쓰는 창: 머리(이전, 제목, 다음) + 칸 + 아래 버튼
// o: { label, owner?, app?, cls?, onMove(칸 수), keys: { 키 이름: 칸 수 } }. 칸 밖(머리·아래)에서는 PageUp·PageDown 만 받음
function openGridPicker(anchor, o) {
  picker?.close();
  const doc = anchor.ownerDocument;
  const win = doc.defaultView;
  const el = (anchor.closest(".modal-container") ?? doc.body).createDiv({ cls: `rotein-picker ${o.cls ?? ""}`, attr: { role: "dialog", "aria-label": `${o.label} 선택` } });
  const close = (refocus) => {
    if (picker?.el !== el) return;
    picker = null;
    if (scope) o.app.keymap.popScope(scope);
    el.remove();
    doc.removeEventListener("pointerdown", onOutside, true);
    win.removeEventListener("scroll", onScroll, true);
    win.removeEventListener("resize", onResize);
    anchor.setAttribute("aria-expanded", "false");
    if (refocus) anchor.focus({ preventScroll: true });
  };
  const onOutside = (e) => !el.contains(e.target) && !anchor.contains(e.target) && close();
  const onScroll = (e) => !el.contains(e.target) && close();
  const onResize = () => close();

  const head = el.createDiv({ cls: "rotein-picker-head" });
  const grid = el.createDiv({ cls: "rotein-picker-grid" });
  const foot = el.createDiv({ cls: "rotein-picker-foot" });
  const nav = (icon, label, fn) => {
    const b = head.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": label } });
    setIcon(b, icon);
    b.addEventListener("click", fn);
    return b;
  };

  el.addEventListener("keydown", (e) => {
    const by = o.keys[e.key];
    if (e.key === "Escape") close(true);
    else if (by && (grid.contains(e.target) || e.key.startsWith("Page"))) o.onMove(by);
    else if (e.key === "Tab") {
      // 열려 있는 동안 포커스가 창 안에서 돎
      const items = [...el.querySelectorAll("button:not(:disabled)")].filter((b) => b.tabIndex >= 0);
      const edge = e.shiftKey ? items[0] : items[items.length - 1];
      if (e.target !== edge) return;
      (e.shiftKey ? items[items.length - 1] : items[0]).focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });

  // app: 다이얼로그 안에서 열 때 넘김. 옵시디언이 Esc 를 먼저 받아 다이얼로그까지 닫으므로, 열려 있는 동안 이 창이 받음
  const scope = o.app && new (require("obsidian").Scope)();
  scope?.register([], "Escape", () => {
    close(true);
    return false;
  });
  if (scope) o.app.keymap.pushScope(scope);

  picker = { el, anchor, owner: o.owner, close };
  // 칸을 다 그린 뒤에. 아래에 자리가 없으면 위에. 화면 밖으로 나가지 않게
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = el;
    const top = a.bottom + 4 + h <= win.innerHeight - 8 ? a.bottom + 4 : a.top - 4 - h;
    el.style.left = `${Math.max(8, Math.min(a.left, win.innerWidth - w - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(top, win.innerHeight - h - 8))}px`;
    doc.addEventListener("pointerdown", onOutside, true);
    win.addEventListener("scroll", onScroll, true);
    win.addEventListener("resize", onResize);
    anchor.setAttribute("aria-expanded", "true");
  };
  return { head, grid, foot, nav, close, place };
}

// opts: { label, value(지금 월, 없으면 null), cursor?(처음 보여줄 월), min?, range?: [시작, 끝] (옅게 칠할 기간), extra?: { text, month }, owner?, app?, onPick }
function openMonthPicker(anchor, opts) {
  const min = opts.min ?? 1000 * 12;
  const max = 9999 * 12 + 11;
  const current = monthOf(new Date());
  let cursor = opts.cursor ?? opts.value; // 방향키로 움직이는 자리

  const { head, grid, foot, nav, close, place } = openGridPicker(anchor, {
    label: opts.label,
    owner: opts.owner,
    app: opts.app,
    keys: { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -MONTH_COLS, ArrowDown: MONTH_COLS, PageUp: -12, PageDown: 12 },
    onMove: (by) => move(cursor + by, true),
  });
  const pick = (month) => {
    close(true);
    opts.onPick(month);
  };
  const prev = nav("chevron-left", "이전 해", () => move(cursor - 12));
  const title = head.createSpan({ cls: "rotein-picker-year", attr: { "aria-live": "polite" } });
  const next = nav("chevron-right", "다음 해", () => move(cursor + 12));

  function draw(focus) {
    const year = Math.floor(cursor / 12);
    title.setText(`${year}년`);
    prev.disabled = year <= Math.floor(min / 12);
    next.disabled = year >= Math.floor(max / 12);
    grid.empty();
    for (let m = year * 12; m < year * 12 + 12; m++) {
      const b = grid.createEl("button", { text: `${(m % 12) + 1}월`, attr: { type: "button", "aria-label": monthTitle(m), "aria-pressed": String(m === opts.value), tabindex: m === cursor ? "0" : "-1" } });
      b.disabled = m < min;
      b.toggleClass("is-selected", m === opts.value);
      b.toggleClass("is-range", !!opts.range && m >= opts.range[0] && m <= opts.range[1]);
      b.toggleClass("is-current", m === current);
      b.addEventListener("click", () => pick(m));
      if (focus && m === cursor) b.focus({ preventScroll: true });
    }
  }
  function move(to, focus) {
    cursor = Math.min(max, Math.max(min, to));
    draw(focus);
  }

  for (const x of [opts.extra, { text: "이번 달", month: current }]) {
    if (!x || x.month < min || x.month === opts.value) continue;
    foot.createEl("button", { text: x.text, attr: { type: "button" } }).addEventListener("click", () => pick(x.month));
  }
  move(cursor);
  place();
  move(cursor, true);
}
// ▲ shared/month-picker.js

// ▼ shared/date-picker.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// dates.js 와 month-picker.js 를 씀. 모양은 date-picker.css
// ─────────────────────────────── 날짜 선택기: 한 달 달력. 제목을 누르면 월 선택기로 바뀌고, 월을 고르면 돌아옴
const WEEK_DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const monthNum = (key) => +key.slice(0, 4) * 12 + +key.slice(5, 7) - 1;
const inRange = (key) => /^[1-9]\d{3}-/.test(key); // 1000년 ~ 9999년
const shiftDay = (key, by) => {
  const [y, m, d] = key.split("-").map(Number);
  return dateKey(new Date(y, m - 1, d + by));
};
// 같은 날짜로 by 달 옮김. 그 달에 없는 날(31일 등)이면 마지막 날로
const shiftMonth = (key, by) => {
  const [y, m, d] = key.split("-").map(Number);
  return dateKey(new Date(y, m - 1 + by, Math.min(d, new Date(y, m + by, 0).getDate())));
};

// opts: { label, value(지금 날짜 "2026-12-01", 없으면 null), cursor?(처음 보여줄 날짜), weekStart, owner?, app?, clear?(지우기 버튼의 글. 누르면 onPick("")), onPick }
function openDatePicker(anchor, opts) {
  const today = todayKey();
  let cursor = opts.cursor ?? opts.value; // 방향키로 움직이는 자리

  const { head, grid, foot, nav, close, place } = openGridPicker(anchor, {
    label: opts.label,
    owner: opts.owner,
    app: opts.app,
    cls: "is-days",
    keys: { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, PageUp: "prev", PageDown: "next" },
    onMove: (by) => move(by === "prev" ? shiftMonth(cursor, -1) : by === "next" ? shiftMonth(cursor, 1) : shiftDay(cursor, by), true),
  });
  const pick = (key) => {
    close(true);
    opts.onPick(key);
  };
  nav("chevron-left", "이전 달", () => move(shiftMonth(cursor, -1)));
  const title = head.createEl("button", { cls: "rotein-picker-year", attr: { type: "button" } });
  title.addEventListener("click", () => {
    const month = monthNum(cursor);
    openMonthPicker(anchor, {
      label: "월",
      value: month,
      owner: opts.owner,
      app: opts.app,
      onPick: (m) => openDatePicker(anchor, { ...opts, cursor: shiftMonth(cursor, m - month) }),
    });
  });
  nav("chevron-right", "다음 달", () => move(shiftMonth(cursor, 1)));

  function draw(focus) {
    const [y, m] = cursor.split("-").map(Number);
    title.setText(`${y}년 ${m}월`);
    title.setAttribute("aria-label", `${y}년 ${m}월, 월 선택`);
    grid.empty();
    for (let i = 0; i < 7; i++) {
      const dow = (opts.weekStart + i) % 7;
      grid.createDiv({ cls: `rotein-picker-dow dow-${dow}`, text: WEEK_DAYS[dow] });
    }
    const lead = (new Date(y, m - 1, 1).getDay() - opts.weekStart + 7) % 7;
    // 늘 여섯 주. 빈칸은 앞뒤 달의 날짜로 채움 (고를 수 있음)
    for (let i = 0; i < 42; i++) {
      const date = new Date(y, m - 1, 1 - lead + i);
      const key = dateKey(date);
      if (!inRange(key)) {
        grid.createDiv();
        continue;
      }
      const [dow, month, d] = [date.getDay(), date.getMonth() + 1, date.getDate()];
      const b = grid.createEl("button", {
        cls: `dow-${dow}`,
        text: String(d),
        attr: { type: "button", "aria-label": `${date.getFullYear()}년 ${month}월 ${d}일 (${WEEK_DAYS[dow]})`, "aria-pressed": String(key === opts.value), tabindex: key === cursor ? "0" : "-1" },
      });
      b.toggleClass("is-outside", month !== m);
      b.toggleClass("is-selected", key === opts.value);
      b.toggleClass("is-current", key === today);
      b.addEventListener("click", () => pick(key));
      if (focus && key === cursor) b.focus({ preventScroll: true });
    }
  }
  function move(to, focus) {
    if (inRange(to)) cursor = to;
    draw(focus);
  }

  if (opts.clear && opts.value) foot.createEl("button", { text: opts.clear, attr: { type: "button" } }).addEventListener("click", () => pick(""));
  if (opts.value !== today) foot.createEl("button", { text: "오늘", attr: { type: "button" } }).addEventListener("click", () => pick(today));
  move(cursor);
  place();
  move(cursor, true);
}
// ▲ shared/date-picker.js

// ─────────────────────────────── 태그 선택기: 검색 + 많이 쓴 순 목록. 여러 개 고를 수 있고 열어 둔 채로 계속 고름
// 입력한 글 → 태그 이름. 띄어쓰기는 태그에 쓸 수 없어 _ 로
const tagName = (s) => s.trim().replace(/^#+/, "").trim().replace(/\s+/g, "_");
const squash = (s) => s.toLowerCase().replace(/[\s_-]+/g, "");
function searchTags(all, query) {
  const q = squash(tagName(query));
  if (!q) return all;
  // 앞부분이 맞는 것 먼저, 그 안에서는 많이 쓴 순 그대로
  const at = (t) => squash(t.name).indexOf(q);
  return all.filter((t) => at(t) >= 0).sort((a, b) => (at(a) > 0) - (at(b) > 0));
}

// 검색 칸 + 목록 창 (태그 선택기와 내용 검색이 함께 씀)
// opts: { kind, label, placeholder, query?, foot?, owner?, anchor(): 지금 버튼(다시 그려질 수 있음), draw(ui, 검색어, keep), onClose? }
// draw 는 ui.row / ui.note 로 목록을 채움. keep: 보던 자리를 그대로 두고 다시 그릴 때
function openFinder(opts) {
  picker?.close();
  const start = opts.anchor();
  const doc = start.ownerDocument;
  const win = doc.defaultView;
  const vv = win.visualViewport;

  const el = doc.body.createDiv({ cls: `journal-finder is-${opts.kind}`, attr: { role: "dialog", "aria-label": opts.label } });
  const close = (refocus) => {
    if (picker?.el !== el) return;
    picker = null;
    el.remove();
    doc.removeEventListener("pointerdown", onOutside, true);
    win.removeEventListener("scroll", onScroll, true);
    win.removeEventListener("resize", place);
    vv?.removeEventListener("resize", place);
    const a = opts.anchor();
    a?.setAttribute("aria-expanded", "false");
    if (refocus) a?.focus({ preventScroll: true });
    opts.onClose?.();
  };
  const onOutside = (e) => {
    if (el.contains(e.target) || opts.anchor()?.contains(e.target)) return;
    // 닫으면서 항목이 다시 그려지므로, 목록 안을 누른 것은 닫기만 하고 다른 일은 하지 않음
    if (e.target.closest?.(".journal-pop, .journal-feed")) swallowClick(doc);
    close();
  };
  const onScroll = (e) => !el.contains(e.target) && place();

  const input = el.createEl("input", {
    cls: "journal-finder-search",
    attr: {
      type: "text", placeholder: opts.placeholder, "aria-label": opts.placeholder, autocomplete: "off", enterkeyhint: "done",
      role: "combobox", "aria-expanded": "true", "aria-controls": "journal-finder-list",
    },
  });
  input.value = opts.query ?? "";
  const box = el.createDiv({ cls: "journal-finder-list", attr: { id: "journal-finder-list", role: "listbox" } });

  // 키보드로 고른 줄. 포커스는 검색 칸에 두고 표시만 옮김
  let rows = [];
  let active = -1;
  const setActive = (i) => {
    active = i;
    rows.forEach((r, n) => r.toggleClass("is-active", n === i));
    if (i < 0) return input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-activedescendant", rows[i].id);
    rows[i].scrollIntoView({ block: "nearest" });
  };
  const list = (keep) => {
    const top = keep ? box.scrollTop : 0;
    const was = keep ? active : -1;
    const q = input.value.trim();
    box.empty();
    rows = [];
    opts.draw(ui, q);
    setActive(q && rows.length ? 0 : Math.min(was, rows.length - 1)); // 검색했으면 Enter 로 첫 번째 줄
    box.scrollTop = top;
  };
  const ui = {
    el,
    input,
    list,
    row: (cls, fn) => {
      const b = box.createEl("button", { cls: `journal-finder-item${cls}`, attr: { type: "button", role: "option", tabindex: "-1", id: `journal-finder-${rows.length}` } });
      b.addEventListener("click", fn);
      rows.push(b);
      return b;
    },
    note: (text) => box.createDiv({ cls: "journal-finder-note", text }),
  };

  let height = 0; // 검색 결과가 줄어도 창이 움직이지 않게 처음 높이를 유지
  let above = null;
  function place() {
    const a = opts.anchor()?.getBoundingClientRect();
    if (!a) return;
    const vh = Math.min(win.innerHeight, vv?.height ?? Infinity);
    height ||= Math.max(el.offsetHeight, opts.minHeight ?? 150);
    const h = Math.min(height, vh - 16);
    const w = el.offsetWidth;
    above ??= a.bottom + 4 + h > vh - 8 && a.top > vh - a.bottom;
    const top = above ? a.top - 4 - h : a.bottom + 4;
    el.style.height = `${h}px`;
    el.style.left = `${Math.max(8, Math.min(a.left, win.innerWidth - w - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(top, vh - h - 8))}px`;
  }

  // 눌러도 검색 칸의 포커스를 잃지 않게
  el.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    if (e.target !== input) e.preventDefault();
  });
  el.addEventListener("click", (e) => e.stopPropagation());
  let last = input.value.trim();
  input.addEventListener("input", () => {
    if (input.value.trim() !== last) list();
    last = input.value.trim();
  });
  el.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중
    const n = rows.length;
    if (e.key === "Escape") close(true);
    else if (e.key === "Enter" && e.target === input) {
      if (rows[active]) rows[active].click();
      else if (!input.value.trim()) close(true);
    } else if (e.key === "ArrowDown" && n) setActive(active >= n - 1 ? 0 : active + 1);
    else if (e.key === "ArrowUp" && n) setActive(active <= 0 ? n - 1 : active - 1);
    else if (e.key === "Tab") close(true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  picker = { el, anchor: start, owner: opts.owner, kind: opts.kind, close };
  opts.setup?.(ui);
  list();
  place();
  doc.addEventListener("pointerdown", onOutside, true);
  win.addEventListener("scroll", onScroll, true);
  win.addEventListener("resize", place);
  vv?.addEventListener("resize", place);
  start.setAttribute("aria-expanded", "true");
  // 모바일은 목록이 키보드에 가리지 않게 바로 띄우지 않음 (목록이 없는 내용 검색은 바로)
  if (!Platform.isMobile || opts.focus) {
    input.focus({ preventScroll: true });
    input.select();
  }
}

// opts: { label, all: [{ name, n }], value: [태그], canAdd, owner?, anchor, onChange?(tags), onClose?(tags) }
function openTagPicker(opts) {
  let value = [...opts.value];
  const isOn = (name) => value.some((v) => tagId(v) === tagId(name));
  const all = [...opts.all];
  for (const v of value) if (!all.some((t) => tagId(t.name) === tagId(v))) all.push({ name: v, n: 0 });
  let foot = null;
  const change = (next) => {
    value = next;
    opts.onChange?.(value);
  };
  const toggle = (ui, name) => {
    change(isOn(name) ? value.filter((v) => tagId(v) !== tagId(name)) : [...value, name]);
    // 검색해서 골랐으면 다음 태그를 바로 찾을 수 있게 비움
    const searched = !!ui.input.value;
    ui.input.value = "";
    ui.list(!searched);
    if (searched) ui.el.querySelector(`[data-tag="${CSS.escape(name)}"]`)?.scrollIntoView({ block: "nearest" }); // 고른 태그가 보이게
  };
  openFinder({
    kind: "tags",
    label: opts.label,
    placeholder: opts.canAdd ? "태그 검색 또는 추가" : "태그 검색",
    owner: opts.owner,
    anchor: opts.anchor,
    onClose: () => opts.onClose?.(value),
    setup: (ui) => {
      if (opts.canAdd) return;
      foot = ui.el.createEl("button", { cls: "journal-finder-clear", text: "필터 지우기", attr: { type: "button" } });
      foot.addEventListener("click", () => {
        change([]);
        ui.list();
      });
    },
    draw: (ui, query) => {
      const q = tagName(query);
      const found = searchTags(all, query);
      for (const t of found) {
        const on = isOn(t.name);
        const b = ui.row("", () => toggle(ui, t.name));
        b.setAttrs({ "data-tag": t.name, "aria-selected": String(on) });
        b.createSpan({ cls: "journal-finder-name", text: `#${t.name}` });
        if (on) setIcon(b.createSpan({ cls: "journal-finder-check" }), "check");
        b.createSpan({ cls: "journal-finder-count", text: String(t.n) });
      }
      if (!q && !all.length) ui.note("아직 태그가 없어요.");
      else if (q && !opts.canAdd && !found.length) ui.note("없는 태그예요.");
      else if (q && opts.canAdd && !all.some((t) => tagId(t.name) === tagId(q))) {
        if (TAG_RE.test(q))
          ui
            .row(" is-new", () => {
              all.push({ name: q, n: 0 });
              toggle(ui, q);
            })
            .createSpan({ cls: "journal-finder-name", text: `'#${q}' 새로 추가` });
        else ui.note("태그에는 글자, 숫자, _, -, / 만 쓸 수 있어요. 숫자만으로는 만들 수 없어요.");
      }
      if (foot) foot.disabled = !value.length;
    },
  });
}

// ─────────────────────────────── 내용 검색
const FOUND_LIMIT = 50;
const wordsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);
// all: [{ key, it, top }] → 적힌 낱말이 모두 들어 있는 항목, 최근 날짜부터. 월·연은 그 기간의 날들 뒤에
function searchItems(all, query) {
  const words = wordsOf(query);
  if (!words.length) return [];
  return all
    .filter(({ it }) => {
      const text = withTags(it.text, it.tags).toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : a.it.line - b.it.line));
}
// 찾은 낱말을 굵게. 앞이 길면 찾은 곳부터 보이게 줄임
function renderFound(el, text, query) {
  const words = wordsOf(query).sort((a, b) => b.length - a.length);
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  const first = text.search(re);
  if (first > 40) text = `…${text.slice(first - 15)}`;
  let at = 0;
  for (const m of text.matchAll(re)) {
    el.appendText(text.slice(at, m.index));
    el.createEl("strong", { text: m[0] });
    at = m.index + m[0].length;
  }
  el.appendText(text.slice(at));
}

// opts: { all, query, tags, owner, anchor, onQuery(검색어), onPick(key, 최상위 항목) }
function openSearch(opts) {
  const thisYear = String(new Date().getFullYear());
  openFinder({
    kind: "search",
    label: "내용 검색",
    placeholder: opts.tags.length ? `${opts.tags.map((t) => `#${t}`).join(" ")} 안에서 검색` : "할 일, 메모 검색",
    query: opts.query,
    owner: opts.owner,
    anchor: opts.anchor,
    focus: true,
    minHeight: 300,
    draw: (ui, query) => {
      opts.onQuery(query);
      const found = searchItems(opts.all, query);
      for (const { key, it, top } of found.slice(0, FOUND_LIMIT)) {
        const b = ui.row(` is-${it.state ?? it.kind}`, () => {
          picker?.close();
          opts.onPick(key, top);
        });
        const mark = b.createSpan({ cls: "journal-finder-mark" });
        const icon = { cancelled: "x", later: "arrow-right", up: "arrow-left" }[it.state];
        if (icon) setIcon(mark, icon);
        else mark.createSpan({ cls: `journal-dot is-${it.state ?? "memo"}` });
        const body = b.createSpan({ cls: "journal-finder-body" });
        const text = body.createSpan({ cls: "journal-finder-text" });
        renderFound(text, it.text.replace(/^#{1,6}\s+/, ""), query);
        for (const t of it.tags) {
          renderFound(badge(text, { cls: "journal-tag" }), `#${t}`, query);
        }
        body.createSpan({ cls: "journal-finder-date", text: labelOf(key, !key.startsWith(thisYear)) });
      }
      if (!query) ui.note("찾을 내용을 적으세요.");
      else if (!found.length) ui.note("찾은 항목이 없어요.");
      else if (found.length > FOUND_LIMIT) ui.note(`${found.length - FOUND_LIMIT}개 더 있어요. 낱말을 더 적어 좁혀 보세요.`);
    },
  });
}

// 지금 누른 것에서 이어질 클릭 한 번을 막음
function swallowClick(doc) {
  const block = (e) => {
    if (e.detail) {
      e.stopPropagation();
      e.preventDefault();
    }
    off();
  };
  const off = () => {
    doc.removeEventListener("click", block, true);
    doc.removeEventListener("pointerdown", off, true);
  };
  doc.addEventListener("click", block, true);
  setTimeout(() => doc.addEventListener("pointerdown", off, true), 0);
}

// ─────────────────────────────── 히트맵 공통
function heatWeeksFor(width) {
  const n = Math.floor((width - HEAT_DOW_W + HEAT_GAP) / (HEAT_CELL + HEAT_GAP));
  return Math.max(HEAT_MIN_WEEKS, Math.min(HEAT_MAX_WEEKS, n));
}
// year가 null이면 이번 주까지 최근 weeks주, 아니면 그 해 1월 1일 ~ 12월 31일
function heatRange(year, weekStart, weeks, today = new Date()) {
  if (year != null) return { from: new Date(year, 0, 1), to: new Date(year, 11, 31), label: `${year}년` };
  const [y, m] = [today.getFullYear(), today.getMonth()];
  const start = today.getDate() - ((today.getDay() - weekStart + 7) % 7); // 이번 주 첫날
  return { from: new Date(y, m, start - (weeks - 1) * 7), to: new Date(y, m, start + 6), label: "최근" };
}

// ▼ shared/badge.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 어두운 바탕의 작은 배지. 모양은 badge.css
//   dot: 앞에 찍을 점의 색 ("#e5484d", "var(--…)"). 없으면 점을 찍지 않음
//   tag: 누를 수 있는 배지면 "button"
function badge(parent, { text, dot, tag = "span", cls = "", attr } = {}) {
  const el = parent.createEl(tag, { cls: `rotein-badge${dot ? " has-dot" : ""}${cls ? ` ${cls}` : ""}`, text, attr });
  if (dot) el.style.setProperty("--rotein-badge-dot", dot);
  return el;
}
// ▲ shared/badge.js

// ▼ shared/drag-scroll.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 마우스로 끌어서 가로 스크롤 (5px 넘게 움직여야 끌기로 봄 → 그보다 짧으면 평소 클릭)
// 터치는 브라우저 기본 스크롤을 그대로 씀
const DRAG_SCROLL_PX = 5;
function dragToScroll(scroll) {
  scroll.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    if (scroll.scrollWidth <= scroll.clientWidth) return;
    const sx = e.clientX, sl = scroll.scrollLeft;
    let panning = false;
    const onMove = (ev) => {
      const dx = ev.clientX - sx;
      if (!panning) {
        if (Math.abs(dx) <= DRAG_SCROLL_PX) return;
        panning = true;
        scroll.addClass("is-panning");
      }
      ev.preventDefault();
      scroll.scrollLeft = sl - dx;
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      if (!panning) return;
      scroll.removeClass("is-panning");
      // 끌고 놓을 때 생기는 클릭이 팝오버 열기로 처리되지 않게 한 번 막음
      const block = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      scroll.addEventListener("click", block, { capture: true, once: true });
      setTimeout(() => scroll.removeEventListener("click", block, { capture: true }), 0);
    };
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
  });
}
// ▲ shared/drag-scroll.js

// ─────────────────────────────── 리스트 보기: 한 해의 문서를 날짜 순으로 (최신이 아래). 높이는 styles.css .journal-feed
// 데이뷰도 함께 씀. scope: "2026"(그 해의 문서 모두) 또는 "2026-12-01"(팝오버처럼 그날, 그달, 그해 순)
// state.feedAt: 보던 자리 { scope, top }. 블록이 다시 그려져도 유지하고, 없으면 오늘(지난해는 맨 끝)이 보이게 엶
function createFeed(plugin, cfg, scope, state) {
  const { folder } = cfg;
  const { store } = plugin;
  const oneDay = rankOf(scope) === 0;
  const today = todayKey();
  const el = createDiv({ cls: "journal-feed" });
  const inner = el.createDiv({ cls: "journal-feed-body" });
  const empty = el.createDiv({ cls: "journal-feed-empty" });
  let placed = false;
  let revealNext = false;
  let top = 0; // 보던 자리
  let drawnTags = state.tags.join(" ");

  // 고른 항목(펼친 버튼까지)이 잘리지 않게
  const reveal = (x) => {
    if (!x) return;
    const a = x.getBoundingClientRect(), b = el.getBoundingClientRect();
    if (a.bottom > b.bottom) el.scrollTop += Math.min(a.bottom - b.bottom + 4, a.top - b.top);
    else if (a.top < b.top) el.scrollTop -= b.top - a.top + 4;
    top = el.scrollTop;
  };
  const board = createBoard(plugin, cfg, inner, {
    tags: () => state.tags,
    onSelect: () => (revealNext = true),
    onDraw: () => {
      const all = !state.tags.length;
      let n = 0;
      for (const s of board.sections) {
        // 적는 칸이 있으면(오늘은 늘) 비어 있거나 필터에 맞는 항목이 없어도 보여줌
        // 기념일만 있는 날도 보여주되, 필터 중에는 숨김
        const on = !!s.count || !!s.input || (all && s.memorial);
        s.el.toggleClass("is-hidden", !on);
        n += all ? on : !!s.count;
      }
      empty.toggleClass("is-hidden", !!n);
      empty.setText(all ? "이 해에 적은 항목이 없어요." : "필터에 맞는 항목이 없어요.");
      if (placed) {
        if (el.scrollTop !== top) el.scrollTop = top; // 다시 그리는 동안 줄어든 높이에 맞춰 밀렸을 때
        if (revealNext) reveal(inner.querySelector(".journal-item.is-selected"));
        else if (el.contains(document.activeElement) && document.activeElement.closest(".journal-add")) reveal(document.activeElement);
      }
      revealNext = false;
    },
  });
  el.addEventListener("scroll", () => {
    if (!placed || !el.clientHeight) return;
    top = el.scrollTop;
    state.feedAt = { scope, top };
  });

  // 화면에 붙어 높이가 생긴 뒤에 한 번
  const place = () => {
    if (placed || !el.isConnected || !el.clientHeight) return;
    placed = true;
    if (state.feedAt?.scope === scope) el.scrollTop = state.feedAt.top;
    else if (oneDay) el.scrollTop = 0;
    else {
      const past = board.sections.filter((s) => s.key <= today && !s.el.hasClass("is-hidden"));
      const last = past[past.length - 1]?.el;
      if (last) el.scrollTop += last.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
    }
    top = el.scrollTop;
  };

  // 바깥을 누르면 고른 것을 풂 (선택기 창은 안으로 침)
  const onClick = (e) => !el.contains(e.target) && !picker?.el.contains(e.target) && board.blur();
  const onKey = (e) => {
    if (e.key !== "Escape" || e.isComposing || picker || pop) return;
    const at = document.activeElement;
    if (at && at !== document.body && !el.contains(at)) return;
    if (!board.back()) return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);

  return {
    el,
    scope,
    today,
    place,
    load: async () => {
      const keys = new Set(oneDay ? [scope, scope.slice(0, 7), scope.slice(0, 4)] : store.keys(folder).filter((k) => k.slice(0, 4) === scope));
      if (!oneDay) {
        if (today.startsWith(scope)) keys.add(today);
        for (const md of (await store.memorials(folder)).keys()) if (validKey(`${scope}-${md}`)) keys.add(`${scope}-${md}`);
      }
      for (const s of board.sections) keys.delete(s.key);
      for (const k of oneDay ? keys : [...keys].sort()) board.add(k, { add: oneDay || k === today || "toggle" }, !oneDay);
      await board.load();
    },
    draw: () => {
      // 필터가 바뀌면 목록 길이가 달라져 보던 자리가 맞지 않으므로 처음 열 때처럼 다시 맞춤 (이어서 부르는 place 에서)
      const tags = state.tags.join(" ");
      if (tags !== drawnTags) {
        drawnTags = tags;
        placed = false;
        state.feedAt = null;
      }
      board.draw();
    },
    // 검색한 항목을 골라 보여줌
    show: (found) => {
      placed = true;
      board.select(found, true);
      // 데이뷰는 안에서 스크롤하지 않고 길어지므로 항목까지
      ((oneDay && inner.querySelector(".journal-item.is-selected")) || el).scrollIntoView({ block: "nearest" });
    },
    close: () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
      board.close();
    },
  };
}

// ─────────────────────────────── 달력·히트맵·리스트·데이
function render(plugin, el, source, ctx) {
  const { store } = plugin;
  const cfg = parseSource(source);
  const info = ctx.getSectionInfo(el);
  const sKey = `${ctx.sourcePath}:${info ? info.lineStart : "?"}`;
  const now = new Date();
  const state = viewState.get(sKey) ?? { y: now.getFullYear(), m: now.getMonth(), heatYear: null, heatWeeks: HEAT_MAX_WEEKS, tags: [], query: "" };
  viewState.set(sKey, state);

  const root = el.createDiv({ cls: "journal" });
  // 라이브 프리뷰에서 클릭 시 소스 편집으로 전환되지 않도록
  root.addEventListener("mousedown", (e) => e.stopPropagation());
  root.addEventListener("click", (e) => {
    e.stopPropagation();
    const cell = e.target.closest?.("[data-k]");
    if (!cell) return;
    const same = pop?.owner === root && pop.key === cell.dataset.k;
    closePopover();
    if (!same) openPopover(plugin, cfg, root, cell.dataset.k, cell.getBoundingClientRect(), state.tags);
  });
  // 라이브 프리뷰 편집기가 리스트의 입력을 가로채지 않도록
  for (const t of ["keydown", "keypress", "keyup", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"])
    root.addEventListener(t, (e) => e.target.closest?.(".journal-feed") && e.stopPropagation());
  // 누르는 도중에 칸을 새로 그리면 클릭이 사라지므로, 손을 뗀 뒤에 그림
  let pressed = false;
  let waiting = false;
  root.addEventListener("pointerdown", () => {
    pressed = true;
    const up = () => {
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      setTimeout(() => {
        pressed = false;
        if (waiting) draw();
      }, 50);
    };
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
  });

  // '최근' 보기: 폭이 바뀌어 들어가는 주 수가 달라지면 다시 그림
  const measure = () => {
    const cs = getComputedStyle(root);
    const w = root.clientWidth - parseFloat(cs.paddingLeft || 0) - parseFloat(cs.paddingRight || 0);
    if (w <= 0) return false; // 아직 화면에 안 붙음
    const weeks = heatWeeksFor(w);
    const changed = weeks !== state.heatWeeks;
    state.heatWeeks = weeks;
    return changed;
  };
  let feed = null; // 리스트·데이뷰에서 그린 목록
  const dayNow = () => state.day ?? todayKey();
  const goDay = (key) => {
    state.day = key === todayKey() ? null : key; // 오늘이면 날짜가 바뀔 때 따라가게
    state.y = +key.slice(0, 4); // 달력으로 바꾸면 그 달이 보이게
    state.m = +key.slice(5, 7) - 1;
  };
  const resize = new ResizeObserver(() => {
    feed?.place();
    if (measure() && cfg.view === "heatmap" && state.heatYear == null) draw();
  });
  resize.observe(root);

  const rangeNow = () => heatRange(state.heatYear, cfg.weekStart, state.heatWeeks);
  let turn = 0;
  let memorials = new Map();
  async function draw() {
    const mine = ++turn;
    let prefixes = [`${state.y}-${pad(state.m + 1)}`];
    if (cfg.view === "heatmap") {
      const { from, to } = rangeNow();
      // 53주면 세 해에 걸칠 수 있어 사이의 해도 모두 넣음
      prefixes = [];
      for (let y = from.getFullYear(); y <= to.getFullYear(); y++) prefixes.push(`${y}`);
    }
    // 목록으로 보여줄 범위: 한 해 또는 하루
    const scope = { list: String(state.y).padStart(4, "0"), day: dayNow() }[cfg.view];
    if (scope) prefixes = [scope];
    const [counts, marks] = await Promise.all([store.counts(cfg.folder, prefixes, state.tags), store.memorials(cfg.folder)]);
    if (mine !== turn) return;
    memorials = marks;
    if (scope) {
      if (feed?.scope !== scope || feed.today !== todayKey()) {
        feed?.close();
        feed = createFeed(plugin, cfg, scope, state);
      }
      await feed.load();
      if (mine !== turn) return;
    }
    waiting = pressed;
    if (!pressed) paint(counts);
  }

  function paint(counts) {
    const heat = cfg.view === "heatmap";
    const scrollX = state.scrollFor === state.heatYear ? root.querySelector(".journal-heat-scroll")?.scrollLeft : null;
    const list = cfg.view === "list" || cfg.view === "day";
    if (!list) {
      feed?.close();
      feed = null;
    }
    // 리스트는 적던 글과 스크롤이 남도록 그대로 두고 헤더만 새로 그림
    for (const c of [...root.childNodes]) if (c !== feed?.el) c.remove();
    root.toggleClass("is-list", list);
    root.toggleClass("is-day", cfg.view === "day");
    root.toggleClass("is-heatmap", heat); // 최대 폭이 달라지므로 폭을 재기 전에
    if (heat) measure();
    const range = heat ? rangeNow() : null;
    // 합계와 진하기는 보고 있는 기간의 날만으로 셈 (리스트는 월·연 문서도 보이므로 함께)
    const days = [...counts].filter(
      ([k]) => list || k.length === 10 && (!range || (k >= dateKey(range.from) && k <= dateKey(range.to)))
    );
    drawHead(range);
    drawLegend(days);
    if (feed) {
      if (feed.el.parentNode === root) root.prepend(...[...root.children].filter((c) => c !== feed.el));
      else root.append(feed.el);
      feed.draw();
      feed.place();
    }
    if (list) return;
    if (heat) drawHeatmap(counts, days, range, scrollX);
    else drawCalendar(counts);
    markActive(root);
  }

  function drawHead(range) {
    const heat = !!range;
    const list = cfg.view === "list";
    const day = cfg.view === "day" && dayNow();
    const { y, m } = state;
    const head = root.createDiv({ cls: "journal-head" });
    const nav = head.createDiv({ cls: "journal-nav" });
    const go = (icon, label, step) => {
      const b = nav.createEl("button", { cls: "journal-btn clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.addEventListener("click", () => {
        closePopover();
        state.feedAt = null;
        if (day) goDay(shiftDay(day, step));
        else if (heat) {
          // … 작년 < 올해 < 최근 < 내년 …
          const { heatYear } = state;
          const ty = new Date().getFullYear();
          if (heatYear == null) state.heatYear = step < 0 ? ty : ty + 1;
          else if (heatYear === (step < 0 ? ty + 1 : ty)) state.heatYear = null;
          else state.heatYear = heatYear + step;
        } else {
          const d = new Date(state.y, state.m + (list ? step * 12 : step), 1);
          state.y = d.getFullYear();
          state.m = d.getMonth();
        }
        draw();
      });
    };
    go("chevron-left", heat ? "이전" : list ? "이전 해" : day ? "이전 날" : "이전 달", -1);
    if (heat || list) nav.createSpan({ cls: "journal-title", text: heat ? range.label : `${y}년` });
    else if (day) {
      // 누르면 날짜 선택기로 한 번에 이동
      const title = nav.createEl("button", {
        cls: "journal-title",
        text: labelOf(day, day.slice(0, 4) !== todayKey().slice(0, 4)),
        attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" },
      });
      title.addEventListener("click", () => {
        if (picker?.anchor === title) return picker.close(true);
        closePopover();
        openDatePicker(title, {
          label: "이동할 날짜",
          value: day,
          weekStart: cfg.weekStart,
          owner: root,
          onPick: (key) => {
            state.feedAt = null;
            goDay(key);
            draw();
          },
        });
      });
    } else {
      // 누르면 월 선택기로 한 번에 이동
      const title = nav.createEl("button", {
        cls: "journal-title",
        text: `${y}년 ${m + 1}월`,
        attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" },
      });
      title.addEventListener("click", () => {
        if (picker?.anchor === title) return picker.close(true);
        closePopover();
        openMonthPicker(title, {
          label: "이동할 월",
          value: y * 12 + m,
          owner: root,
          onPick: (month) => {
            state.y = Math.floor(month / 12);
            state.m = month % 12;
            draw();
          },
        });
      });
    }
    go("chevron-right", heat ? "다음" : list ? "다음 해" : day ? "다음 날" : "다음 달", 1);
    const t = new Date();
    if (day ? day !== todayKey() : heat ? state.heatYear != null : y !== t.getFullYear() || (!list && m !== t.getMonth())) {
      const b = nav.createEl("button", { cls: "journal-today-btn", text: heat ? "최근" : list ? "올해" : "오늘" });
      b.addEventListener("click", () => {
        closePopover();
        state.feedAt = null;
        if (day) goDay(todayKey());
        else if (heat) state.heatYear = null;
        else {
          state.y = t.getFullYear();
          state.m = t.getMonth();
        }
        draw();
      });
    }
    const seg = head.createDiv({ cls: "journal-seg" });
    // 검색·필터: 버튼 아래에 창을 띄움. open(anchor) 는 읽는 동안 블록이 사라졌으면 부르지 않음
    const tool = (kind, icon, label, on, open) => {
      const isOpen = () => picker?.owner === root && picker.kind === kind;
      const b = seg.createEl("button", {
        cls: `journal-seg-btn journal-tool-${kind} clickable-icon`,
        attr: { "aria-label": label, "aria-haspopup": "dialog", "aria-expanded": String(isOpen()) },
      });
      setIcon(b, icon);
      b.toggleClass("is-on", on);
      b.addEventListener("click", async () => {
        if (isOpen()) return picker.close(true);
        closePopover();
        const show = await open(() => root.querySelector(`.journal-tool-${kind}`));
        if (root.isConnected) show();
      });
    };
    tool("search", "search", "내용 검색", false, async (anchor) => {
      const all = await store.all(cfg.folder, state.tags);
      const onQuery = (q) => (state.query = q);
      return () => openSearch({ all, query: state.query, tags: state.tags, owner: root, anchor, onQuery, onPick: goTo });
    });
    tool("tags", "filter", "태그 필터", !!state.tags.length, async (anchor) => {
      const all = await store.tags(cfg.folder);
      const onChange = (tags) => {
        state.tags = tags;
        draw();
      };
      return () => openTagPicker({ label: "태그 필터", all, value: state.tags, owner: root, anchor, onChange });
    });
    seg.createSpan({ cls: "journal-seg-divider", attr: { "aria-hidden": "true" } });
    for (const [v, icon, label] of [
      ["calendar", "calendar-days", "달력"],
      ["heatmap", "layout-grid", "히트맵"],
      ["list", "list", "리스트"],
      ["day", "sun", "데이"],
    ]) {
      const on = cfg.view === v;
      const b = seg.createEl("button", {
        cls: "journal-seg-btn clickable-icon",
        attr: { "aria-label": label, "aria-pressed": String(on) },
      });
      setIcon(b, icon);
      b.toggleClass("is-active", on);
      b.addEventListener("click", () => {
        if (on) return;
        closePopover();
        cfg.view = v;
        state.feedAt = null; // 리스트와 데이뷰를 새로 열 때는 오늘부터
        state.day = null;
        draw();
        store.run(() => saveView(plugin, el, ctx, v));
      });
    }
  }

  // 찾은 항목이 있는 날로 가서 팝오버를 열고 그 항목을 골라 둠. 월·연 문서면 그 기간의 오늘 또는 첫날로
  async function goTo(key, it) {
    const day = key.length === 10 ? key : suggestTarget(key, "date");
    state.y = +day.slice(0, 4);
    state.m = +day.slice(5, 7) - 1;
    if (cfg.view === "heatmap") {
      const { from, to } = rangeNow();
      if (day < dateKey(from) || day > dateKey(to)) state.heatYear = state.y;
    }
    const found = { key, line: it.line, raw: it.raw, mode: null };
    if (cfg.view === "list") {
      state.y = +key.slice(0, 4);
      await draw();
      return feed?.show(found);
    }
    if (cfg.view === "day") {
      goDay(day);
      await draw();
      return feed?.show(found);
    }
    await draw();
    const cell = root.querySelector(`[data-k="${day}"]`);
    if (!cell) return;
    cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    openPopover(plugin, cfg, root, day, cell.getBoundingClientRect(), state.tags, found);
  }

  // 보고 있는 기간의 합계 (점 모양 설명을 겸함)
  function drawLegend(days) {
    const sum = { todo: 0, done: 0, memo: 0 };
    for (const [, c] of days) for (const k in sum) sum[k] += c[k];
    const lg = root.createDiv({ cls: "journal-legend" });
    for (const [k, name] of [["todo", "할 일"], ["done", "한 일"], ["memo", "메모"]]) {
      const it = lg.createSpan({ cls: "journal-legend-item" });
      it.createSpan({ cls: `journal-dot is-${k}` });
      it.createSpan({ text: name });
      it.createSpan({ cls: "journal-legend-count", text: String(sum[k]) });
    }
    if (state.tags.length) lg.createSpan({ cls: "journal-legend-tags", text: state.tags.map((t) => `#${t}`).join(" ") });
    // 데이뷰는 날짜가 헤더에 있어 목록의 날짜 줄을 숨기므로, 그날의 문서 버튼을 여기에
    if (cfg.view !== "day" || !store.file(cfg.folder, dayNow())) return;
    const open = lg.createEl("button", { cls: "journal-btn journal-legend-open clickable-icon", attr: { "aria-label": "문서 열기" } });
    setIcon(open, "file-text");
    open.addEventListener("click", (e) => {
      plugin.app.workspace.openLinkText(store.path(cfg.folder, dayNow()), "", e.metaKey || e.ctrlKey);
    });
  }

  const describe = (k, c) =>
    [labelOf(k), ...(memorials.get(k.slice(5)) ?? []).map(plainLinks), c?.todo && `할 일 ${c.todo}`, c?.done && `한 일 ${c.done}`, c?.memo && `메모 ${c.memo}`, c?.off && `취소·이동 ${c.off}`]
      .filter(Boolean)
      .join(" · ");

  function drawCalendar(counts) {
    const { y, m } = state;
    const grid = root.createDiv({ cls: "journal-grid" });
    for (let i = 0; i < 7; i++) {
      const dow = (cfg.weekStart + i) % 7;
      grid.createDiv({ cls: `journal-dow dow-${dow}`, text: DOW_NAMES[dow] });
    }
    const lead = (new Date(y, m, 1).getDay() - cfg.weekStart + 7) % 7;
    for (let i = 0; i < lead; i++) grid.createDiv();
    const tKey = todayKey();
    const last = new Date(y, m + 1, 0).getDate();
    for (let d = 1; d <= last; d++) {
      const k = keyOf(y, m, d);
      const c = counts.get(k);
      const cell = grid.createDiv({
        cls: `journal-cell dow-${new Date(y, m, d).getDay()}`,
        attr: { "data-k": k, "aria-label": describe(k, c) },
      });
      cell.toggleClass("is-today", k === tKey);
      cell.toggleClass("is-future", k > tKey);
      cell.createDiv({ cls: "journal-num", text: String(d) });
      // 기념일, 할 일, 한 일, 메모 순. 한 항목에 한 줄
      const all = [...(memorials.get(k.slice(5)) ?? [])];
      for (const s of ["todo", "done", "memo"]) for (const it of c?.items ?? []) if (countAs(it) === s) all.push(it.text);
      for (const text of all.slice(0, MAX_LINES)) cell.createDiv({ cls: "journal-line", text: plainText(text) });
      if (all.length > MAX_LINES) cell.createDiv({ cls: "journal-line", text: `+${all.length - MAX_LINES}` });
    }
  }

  // 한 열 = 한 주. 그날 적은 것(할 일 + 한 일 + 메모)이 많을수록 진한 파란색
  // 그날 적은 것이 없으면 회색: 그 달·그 해의 할 일 + 그날 취소했거나 옮긴 일이 많을수록 진하게
  // 아무것도 없으면 빈 칸 색
  function drawHeatmap(counts, days, { from, to }, scrollX) {
    const recent = state.heatYear == null;
    const scroll = root.createDiv({ cls: "journal-heat-scroll" });
    const grid = scroll.createDiv({ cls: "journal-heat-grid" });
    for (let r = 0; r < 7; r++) {
      const dow = (cfg.weekStart + r) % 7;
      grid.createDiv({ cls: "journal-heat-dow", text: dow % 2 ? DOW_NAMES[dow] : "" }).style.gridRow = String(r + 2);
    }
    const tasks = (key) => (counts.get(key)?.todo ?? 0) + (counts.get(key)?.done ?? 0);
    const total = (key) => tasks(key) + (counts.get(key)?.memo ?? 0);
    const max = Math.max(1, ...days.map(([key]) => total(key)));
    const others = (k) => tasks(k.slice(0, 7)) + tasks(k.slice(0, 4)) + (counts.get(k)?.off ?? 0);
    let grayMax = 1;
    for (let d = from; d <= to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const k = dateKey(d);
      if (!total(k)) grayMax = Math.max(grayMax, others(k));
    }
    const lead = (from.getDay() - cfg.weekStart + 7) % 7;
    const tKey = todayKey();
    let todayCell = null;
    let firstLabel = 0; // 첫 월 이름이 놓인 열
    for (let i = 0; ; i++) {
      const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
      if (d > to) break;
      const col = String(Math.floor((lead + i) / 7) + 2);
      if (d.getDate() === 1) {
        firstLabel ||= +col;
        // '최근'에서는 해가 바뀌는 곳을 알 수 있게 1월 대신 연도
        const text = recent && d.getMonth() === 0 ? `${d.getFullYear()}` : `${d.getMonth() + 1}월`;
        const lb = grid.createDiv({ cls: "journal-heat-month", text });
        lb.style.gridColumn = col;
        lb.toggleClass("is-end", to - d < 14 * 86400000); // 끝 열에서는 글자가 밖으로 넘쳐 스크롤이 생기지 않게
      }
      const k = dateKey(d);
      const n = total(k);
      const cell = grid.createDiv({
        cls: "journal-heat-cell",
        attr: { "data-k": k, "aria-label": describe(k, counts.get(k)) },
      });
      cell.style.gridColumn = col;
      cell.style.gridRow = String(((lead + i) % 7) + 2);
      if (n) {
        cell.addClass("is-lv");
        cell.style.setProperty("--journal-lv", `${blueLevel(n, max)}%`);
      } else if (others(k)) {
        cell.addClass("is-some");
        cell.style.setProperty("--journal-lv", `${grayLevel(others(k), grayMax)}%`);
      }
      cell.toggleClass("is-memorial", memorials.has(k.slice(5)));
      if (k === tKey) (todayCell = cell).addClass("is-today");
    }
    // 첫 달이 중간부터 보일 때: 다음 달 이름과 겹치지 않을 만큼 떨어져 있으면 이름을 붙임
    if (!firstLabel || firstLabel >= 5)
      grid.createDiv({ cls: "journal-heat-month", text: `${from.getMonth() + 1}월` }).style.gridColumn = "2";
    dragToScroll(scroll);
    // 폭이 모자라면 옆으로 스크롤: 올해는 오늘이 보이게 열고, 그 뒤로는 보던 자리를 유지
    state.scrollFor = state.heatYear;
    const place = () => {
      if (recent) scroll.scrollLeft = scroll.scrollWidth;
      else if (scrollX != null) scroll.scrollLeft = scrollX;
      else if (todayCell) scroll.scrollLeft = todayCell.offsetLeft - scroll.clientWidth / 2;
    };
    if (scroll.isConnected) place();
    else requestAnimationFrame(place);
  }

  const view = { folder: cfg.folder, draw };
  const child = new MarkdownRenderChild(root);
  child.onload = () => plugin.views.add(view);
  child.onunload = () => {
    plugin.views.delete(view);
    resize.disconnect();
    turn++; // 읽는 중이던 그리기를 멈춤
    feed?.close();
    if (pop?.owner === root) closePopover();
    if (picker?.owner === root) picker.close();
  };
  ctx.addChild(child);
  paint(new Map()); // 읽는 동안 높이가 튀지 않게 빈 달력부터
  return draw();
}

function markActive(root) {
  const k = pop?.owner === root ? pop.key : null;
  root.querySelectorAll("[data-k]").forEach((c) => c.toggleClass("is-active", c.dataset.k === k));
}

// ─────────────────────────────── 팝오버: 일 → 월 → 연
// 항목 하나에 할 수 있는 일. mode 가 있으면 바로 하지 않고 그 자리에서 입력을 더 받음
function actionsFor(key, it) {
  if (it.fixed) return [];
  const tag = { icon: "tag", label: "태그", mode: "tag" };
  const edit = { icon: "pencil", label: "수정", mode: "edit" };
  const del = { icon: "trash-2", label: "삭제", mode: "delete" };
  if (it.kind === "memo") return [{ icon: "check-square", label: "할 일로 바꾸기", act: "task" }, tag, edit, del];
  if (it.kind === "text") return [tag, edit, del];
  if (!it.text) return [edit, del];
  const go = (label) => ({ icon: "redo-2", label, mode: "continue" });
  if (it.state === "done") return [{ icon: "undo-2", label: "할 일로", state: "todo" }, go("이어서"), tag, edit, del];
  if (it.state !== "todo") return [{ icon: "undo-2", label: "할 일로 되돌리기", state: "todo" }, tag, del];
  const [y, m] = key.split("-");
  const toMonth = { icon: "arrow-left", label: `${labelOf(`${y}-${m}`, true)} 할 일로`, to: `${y}-${m}` };
  const toYear = { icon: "arrow-left", label: `${y}년 할 일로`, to: y };
  const pick = (mode, label) => ({ icon: "arrow-right", label, mode });
  const moves = [
    [toMonth, toYear, pick("date", "날짜로 미루기")],
    [pick("date", "날짜 지정"), pick("month", "다른 월로"), toYear],
    [pick("date", "날짜 지정"), pick("month", "월 지정"), pick("year", "다른 연도로")],
  ][rankOf(key)];
  return [
    { icon: "check", label: "완료", state: "done" },
    go("완료 후 이어서"),
    ...moves,
    { icon: "x", label: "취소", state: "cancelled" },
    tag,
    edit,
    del,
  ];
}

// 연 입력칸의 처음 값, 날짜·월 선택기에서 처음 보여줄 자리
function suggestTarget(key, mode) {
  const [y, m, d] = key.split("-").map(Number);
  const t = todayKey();
  if (mode === "year") return String(y + 1);
  if (mode === "month") {
    return t.startsWith(key) ? t.slice(0, 7) : `${key}-01`;
  }
  if (d) return dateKey(new Date(y, m - 1, d + 1));
  return t.startsWith(key) ? t : m ? `${key}-01` : `${key}-01-01`;
}

// ─────────────────────────────── 문서별 항목 목록 (팝오버와 리스트 보기가 함께 씀)
// opts: { tags(): 필터(있으면 그중 하나라도 붙은 항목만 보여줌), found?(처음부터 골라 둘 항목), rest?('다른 항목 n개 보기'), onSelect?(), onDraw?() }
function createBoard(plugin, { folder, weekStart }, body, opts) {
  const { app, store } = plugin;
  let sel = opts.found ?? null; // 고른 항목 { key, line, raw, mode }
  let editor = null; // 수정 중인 입력칸 { commit }
  let regrip = null; // 키로 순서를 바꾼 뒤 포커스를 되돌릴 손잡이 { key, line, until }
  let closed = false;
  let showAll = !opts.tags().length; // 필터로 숨긴 항목까지 보기
  // 리스트에서 필터 중에 적은 항목은 태그가 달라도 필터를 바꾸기 전까지 보여줌 { tags, texts: "문서 키\n내용" }
  let fresh = { tags: "", texts: new Set() };
  const isFresh = (key, it) => fresh.tags === opts.tags().join(" ") && fresh.texts.has(`${key}\n${it.text}`);
  const isSel = (key, it) => sel?.key === key && sel.line === it.line && sel.raw === it.raw;
  // save: 고치던 글이 있으면 버리지 않고 저장
  const select = (next, save) => {
    if (save && editor) editor.commit(); // 저장하면서 고른 것이 풀림
    picker?.close();
    sel = next;
    editor = null;
    sections.forEach((s) => s.draw());
    opts.onSelect?.();
    opts.onDraw?.();
  };
  const run = (fn) => {
    select(null, true);
    return store.run(fn).then((ok) => {
      plugin.refresh();
      return ok;
    });
  };
  const moveTo = (key, it, to) =>
    run(() => store.move(folder, key, it, to)).then((ok) => ok && new Notice(`${labelOf(to, true)}${to.length === 4 ? "으로" : "로"} 옮겼어요.`));
  const continueTo = (key, it, to) =>
    run(() => store.continue(folder, key, it, to)).then(
      (ok) => ok && new Notice(`${it.state === "done" ? "" : "완료하고 "}${labelOf(to, true)}에 이어서 적었어요.`)
    );

  const sections = [];
  let memorials = new Map();

  // o: { close?(닫기 버튼), add?(새로 적는 칸. "toggle" 이면 + 버튼으로 여닫음) }
  function makeSection(key, o) {
    const sec = body.createDiv({ cls: "journal-sec" });
    const head = sec.createDiv({ cls: "journal-sec-head" });
    head.createSpan({ cls: "journal-sec-title", text: labelOf(key) });
    // 날짜·월 옆의 기념일 배지. 넘치면 옆으로 스크롤
    const badges = head.createDiv({ cls: "journal-memorials" });
    dragToScroll(badges);
    // 모바일에서 사이드바 열기 제스처로 넘어가지 않도록
    for (const t of ["touchstart", "touchmove"]) badges.addEventListener(t, (e) => e.stopPropagation(), { passive: true });
    const drawBadges = () => {
      const left = badges.scrollLeft;
      badges.empty();
      const path = store.path(folder, MEMORIAL);
      if (rankOf(key) === 0) {
        for (const name of memorials.get(key.slice(5)) ?? [])
          renderInline(app, badge(badges, { dot: MEMORIAL_COLOR }).createSpan(), name, path);
      } else if (rankOf(key) === 1) {
        const text = memorialSummary(memorials, key.slice(5));
        if (text)
          badge(badges, { tag: "button", text, dot: MEMORIAL_COLOR, attr: { type: "button" } }).addEventListener("click", (e) => {
            closePopover();
            app.workspace.openLinkText(path, "", e.metaKey || e.ctrlKey);
          });
      }
      const has = !!badges.childElementCount;
      head.toggleClass("has-memorials", has);
      self.memorial = has && rankOf(key) === 0;
      badges.scrollLeft = left;
    };
    const plus =
      o.add === "toggle" &&
      head.createEl("button", { cls: "journal-btn journal-plus clickable-icon", attr: { "aria-label": "새로 적기", "aria-expanded": "false" } });
    if (plus) {
      setIcon(plus, "plus");
      plus.addEventListener("click", () => toggleAdd());
    }
    const open = head.createEl("button", { cls: "journal-btn clickable-icon", attr: { "aria-label": "문서 열기" } });
    setIcon(open, "file-text");
    open.addEventListener("click", (e) => {
      closePopover();
      app.workspace.openLinkText(store.path(folder, key), "", e.metaKey || e.ctrlKey);
    });
    if (o.close) {
      const x = head.createEl("button", { cls: "journal-btn clickable-icon", attr: { "aria-label": "닫기" } });
      setIcon(x, "x");
      x.addEventListener("click", closePopover);
    }
    const list = sec.createDiv({ cls: "journal-list" });
    const rest = sec.createEl("button", { cls: "journal-rest", attr: { type: "button" } });
    rest.addEventListener("click", () => {
      showAll = true;
      select(sel, true);
    });

    // ── 새로 적기
    const makeAdd = () => {
      const add = sec.createDiv({ cls: "journal-add" });
      const kind = add.createEl("button", { cls: "journal-kind clickable-icon" });
      const input = add.createEl("textarea", { cls: "journal-input", attr: { rows: "1", enterkeyhint: "done" } });
      const showKind = () => {
        const task = addKind === "task";
        kind.empty();
        setIcon(kind, task ? "check-square" : "minus");
        kind.setAttribute("aria-label", task ? "할 일로 적기 (누르면 메모로)" : "메모로 적기 (누르면 할 일로)");
        input.placeholder = task ? "할 일 추가" : "메모 추가";
        input.setAttribute("aria-label", `${labelOf(key)} ${input.placeholder}`);
      };
      showKind();
      kind.addEventListener("click", () => {
        addKind = addKind === "task" ? "memo" : "task";
        sections.forEach((s) => s.showKind?.());
        input.focus();
      });

      // 입력칸 아래의 태그: 포커스가 있는 동안 보이고, 고른 태그를 달고 저장함
      const tagRow = add.createDiv({ cls: "journal-add-tags", attr: { role: "group", "aria-label": "태그" } });
      let chosen = null; // 고른 태그. 아직 건드리지 않았으면 null
      // 필터 중이면 그 태그를 미리 골라 둠. 여러 개면 어느 것인지 알 수 없어 고르지 않음
      const chosenTags = () => chosen ?? (opts.tags().length === 1 ? opts.tags() : []);
      const showTags = async () => {
        const all = await store.tags(folder);
        if (!add.contains(add.ownerDocument.activeElement)) return; // 읽는 동안 나감
        const was = tagRow.childElementCount;
        const top = tagRow.scrollTop;
        tagRow.empty();
        for (const { name } of all) {
          const on = hasTag({ tags: chosenTags() }, [name]);
          const b = badge(tagRow, { tag: "button", cls: "journal-add-tag", text: `#${name}`, attr: { type: "button", "aria-pressed": String(on) } });
          b.addEventListener("click", () => {
            const now = chosenTags();
            chosen = hasTag({ tags: now }, [name]) ? now.filter((t) => tagId(t) !== tagId(name)) : [...now, name];
            input.focus({ preventScroll: true });
            showTags();
          });
        }
        tagRow.scrollTop = top;
        if (!was && all.length) tagRow.scrollIntoView({ block: "nearest" }); // 목록 맨 아래의 입력칸이면 가려지므로
      };
      // 적던 글이 있으면 어떤 태그로 저장될지 보이게 남겨 둠
      const hideTags = () => {
        if (input.value.trim() || add.contains(add.ownerDocument.activeElement)) return;
        chosen = null;
        tagRow.empty();
      };
      tagRow.addEventListener("mousedown", (e) => e.preventDefault()); // 눌러도 입력칸의 포커스를 잃지 않게
      input.addEventListener("focus", showTags);
      add.addEventListener("focusout", () => {
        const doc = add.ownerDocument;
        const later = () => setTimeout(hideTags, 0);
        // 누르는 중에 태그가 사라지면 아래에 있던 것이 움직여 클릭이 빗나가므로, 뗀 뒤에 숨김
        if (doc.body.matches(":active")) doc.addEventListener("pointerup", later, { capture: true, once: true });
        else later();
      });

      const submit = async () => {
        const value = input.value;
        const picked = opts.tags();
        const chose = chosen;
        const lines = tagLines(linesFromInput(value, addKind), chosenTags());
        if (!lines.length) return true;
        input.value = "";
        chosen = null;
        fit(input);
        // 필터와 다른 태그로 적은 항목이 바로 숨지 않게
        if (picked.length && lines.some((l) => !hasTag(splitTags(l), picked))) showAll = true;
        const tags = picked.join(" ");
        if (fresh.tags !== tags) fresh = { tags, texts: new Set() };
        for (const { it } of topsOf(parseDoc(lines.join("\n")))) fresh.texts.add(`${key}\n${it.text}`);
        const ok = await store.run(() => store.append(folder, key, lines));
        // 저장 못 한 글은 되돌려 놓음
        if (!ok && !input.value) {
          input.value = value;
          chosen = chose;
        }
        plugin.refresh();
        if (add.contains(add.ownerDocument.activeElement)) showTags();
        else hideTags();
        return ok;
      };
      input.addEventListener("input", () => fit(input));
      onEnter(input, submit);
      const clear = () => {
        input.value = "";
        chosen = null;
        fit(input);
        showTags();
      };
      return { add, input, submit, clear, showKind };
    };
    // 닫을 때 적던 글이 있으면 저장하고, 저장하지 못하면 그대로 둠
    const toggleAdd = async () => {
      const { add } = self;
      if (!add) {
        Object.assign(self, makeAdd());
        self.input.focus({ preventScroll: true });
      } else {
        if (!(await self.submit()) || self.add !== add) return;
        add.remove();
        Object.assign(self, { add: null, input: null, submit: null, clear: null, showKind: null });
      }
      plus.setAttribute("aria-expanded", String(!!self.add));
      opts.onDraw?.();
    };

    let items = [];
    const self = {
      key,
      el: sec,
      plus,
      drawn: false,
      count: 0, // 보이는 항목 수
      memorial: false, // 기념일이 있는 날짜인지
      ...(o.add === true && makeAdd()),
      ...(plus && { toggleAdd }),
      load: async () => void (items = await store.load(folder, key)),
      draw() {
        this.drawn = true;
        const tags = opts.tags();
        const all = opts.rest ? showAll : !tags.length;
        open.toggleClass("is-hidden", !store.file(folder, key));
        drawBadges();
        list.empty();
        list.removeClass("is-sorting"); // 끌어서 옮긴 뒤, 또는 끄는 중에 다시 그릴 때
        const tops = topsOf(items);
        const shown = all ? tops : tops.filter((t) => hasTag(t.it, tags) || isFresh(key, t.it));
        const hidden = tops.length - shown.length;
        this.count = shown.length;
        rest.toggleClass("is-hidden", !hidden || !opts.rest);
        rest.setText(`다른 항목 ${hidden}개 보기`);
        const wraps = []; // items 번호 → 그린 줄 (하위 줄과 숨긴 항목은 없음)
        for (const t of shown) wraps[t.at] = drawItem(list, key, t.it, t.subs);
        items.forEach((it, i) => {
          if (!all || !wraps[i] || !it.marker) return; // 목록 항목만 옮김. 숨긴 항목이 있을 수 있으면 옮기지 않음
          const units = siblingsOf(items, i)
            .map((u) => ({ start: u.start, item: items[u.start], els: wraps.slice(u.start, u.end + 1).filter(Boolean) }))
            .filter((u) => u.els.length);
          const me = units.findIndex((u) => u.start === i);
          if (me >= 0 && units.length > 1) gripButton(list, key, units, me);
        });
        sec.toggleClass("has-grips", !!list.querySelector(".journal-grip")); // 손잡이가 없으면 왼쪽 자리도 없앰
      },
    };
    return self;
  }

  // 줄 왼쪽 손잡이: 끌거나 ↑↓ 키로 순서 변경 (k-cals 의 손잡이와 같게)
  // units: 나란한 항목들 [{ item, els(그린 줄들. 코드 블록은 여러 줄) }], i: 이 항목의 자리
  function gripButton(list, key, units, i) {
    const { item, els } = units[i];
    const grip = els[0].querySelector(".journal-row").createEl("button", {
      cls: "journal-grip clickable-icon",
      attr: { type: "button", "aria-label": "순서 바꾸기" },
    });
    setIcon(grip, "grip-vertical");
    // 저장되면 새 순서로 다시 그려짐. 그 전에 옛 순서로 그리면 깜빡이므로 select 를 거치지 않음
    const move = async (to, byKey) => {
      picker?.close();
      sel = null;
      regrip = null;
      await store.run(() =>
        store.edit(folder, key, (t) => {
          const r = reorderItem(t, item, units[to].item, to > i);
          if (r && byKey) regrip = { key, line: r.line, until: Date.now() + 1000 };
          return r?.text;
        })
      );
      plugin.refresh();
    };
    if (regrip?.key === key && regrip.line === item.line && Date.now() < regrip.until) {
      setTimeout(() => grip.isConnected && grip.focus(), 0);
    }
    grip.addEventListener("keydown", (e) => {
      const to = i + (e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0);
      if (to === i) return;
      e.preventDefault();
      e.stopPropagation();
      if (editor) return void editor.commit();
      if (units[to]) move(to, true);
    });

    // 모바일에서 사이드바 열기 제스처로 넘어가지 않도록
    for (const t of ["touchstart", "touchmove"]) grip.addEventListener(t, (e) => e.stopPropagation(), { passive: true });
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      if (editor) return void editor.commit(); // 고치던 글을 먼저 저장
      regrip = null;
      const rects = units.map((u) => ({
        top: u.els[0].getBoundingClientRect().top,
        bottom: u.els[u.els.length - 1].getBoundingClientRect().bottom,
      }));
      const height = rects[i].bottom - rects[i].top;
      let to = i;
      for (const x of els) x.addClass("is-dragging");
      list.addClass("is-sorting");
      const onMove = (m) => {
        if (m.pointerId !== e.pointerId) return;
        if (!grip.isConnected) return stop(); // 끄는 중에 다시 그려짐
        m.preventDefault();
        const dy = Math.max(
          rects[0].top - rects[i].top,
          Math.min(rects[rects.length - 1].bottom - rects[i].bottom, m.clientY - e.clientY)
        );
        const top = rects[i].top + dy;
        const bottom = rects[i].bottom + dy;
        // 끄는 항목의 끝이 다른 항목의 가운데를 넘으면 그 자리로
        const mid = (r) => (r.top + r.bottom) / 2;
        to = i + rects.filter((r, n) => n > i && bottom > mid(r)).length - rects.filter((r, n) => n < i && top < mid(r)).length;
        units.forEach((u, n) => {
          const shift = n === i ? dy : n > i && n <= to ? -height : n < i && n >= to ? height : 0;
          for (const x of u.els) x.style.transform = shift ? `translateY(${shift}px)` : "";
        });
      };
      const stop = () => {
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", onUp, true);
        document.removeEventListener("pointercancel", onUp, true);
      };
      const onUp = (u) => {
        if (u.pointerId !== e.pointerId) return;
        stop();
        if (!grip.isConnected) return;
        if (u.type === "pointerup" && to !== i) return void move(to);
        for (const x of els) x.removeClass("is-dragging");
        list.removeClass("is-sorting");
        for (const x of units.flatMap((v) => v.els)) x.style.transform = "";
      };
      document.addEventListener("pointermove", onMove, true);
      document.addEventListener("pointerup", onUp, true);
      document.addEventListener("pointercancel", onUp, true);
    });
  }

  function drawItem(list, key, it, subs) {
    const wrap = list.createDiv({ cls: `journal-item is-${it.state ?? it.kind}` });
    fillItem(wrap, key, it, subs);
    return wrap;
  }

  function fillItem(wrap, key, it, subs) {
    const on = isSel(key, it);
    wrap.toggleClass("is-selected", on);
    const row = wrap.createDiv({ cls: "journal-row" });
    const heading = it.kind === "text" && /^#{1,6}\s+(.*)$/.exec(it.text);

    if (it.state === "todo" || it.state === "done") {
      const done = it.state === "done";
      const c = row.createEl("button", {
        cls: "journal-check",
        attr: { role: "checkbox", "aria-checked": String(done), "aria-label": it.text },
      });
      if (done) setIcon(c, "check");
      c.addEventListener("click", () => run(() => store.edit(folder, key, (t) => setState(t, it, done ? "todo" : "done"))));
    } else if (it.kind !== "text") {
      const mark = row.createSpan({ cls: "journal-mark" });
      if (it.kind === "memo") mark.createSpan({ cls: "journal-dot is-memo" });
      else setIcon(mark, { cancelled: "x", later: "arrow-right", up: "arrow-left" }[it.state]);
    }

    if (on && sel.mode === "edit") return drawEditor(row, key, it);

    const text = row.createDiv({ cls: "journal-text" });
    if (heading) text.addClass("is-heading");
    renderInline(app, text, heading ? heading[1] : it.text, store.path(folder, key));
    for (const t of it.tags) {
      badge(text, { cls: "journal-tag", text: `#${t}` });
    }
    if (subs.length) setIcon(text.createSpan({ cls: "journal-subs", attr: { role: "img", "aria-label": `하위 메모 ${subs.length}개` } }), "list-tree");
    const actions = actionsFor(key, it);
    if (!actions.length) return text.addClass("is-fixed");
    text.setAttrs({ role: "button", tabindex: "0", "aria-expanded": String(on) });
    const toggle = () => select(on ? null : { key, line: it.line, raw: it.raw, mode: null }, true);
    text.addEventListener("click", (e) => {
      if (!e.target.closest?.("a")) toggle();
    });
    text.addEventListener("keydown", (e) => {
      if (e.target !== text || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      toggle();
    });
    if (!on) return;

    if (subs.length) drawSubs(wrap, key, subs);
    const box = wrap.createDiv({ cls: "journal-actions" });
    if (sel.mode && sel.mode !== "delete") return drawYear(box, key, it);
    for (const a of actions) {
      const sure = a.mode === "delete" && sel.mode === "delete";
      const b = box.createEl("button", { cls: "journal-action" });
      setIcon(b.createSpan({ cls: "journal-action-icon" }), a.icon);
      b.createSpan({ text: sure ? (subs.length ? `한 번 더 누르면 하위 메모 ${subs.length}개까지 삭제` : "한 번 더 누르면 삭제") : a.label });
      b.toggleClass("is-danger", sure);
      if (["date", "continue", "month", "tag"].includes(a.mode)) b.setAttrs({ "aria-haspopup": "dialog", "aria-expanded": "false" });
      b.addEventListener("click", () => {
        const { state, to, act, mode } = a;
        if (sure) run(() => store.remove(folder, key, it));
        else if (mode === "date") pickDate(b, key, it, "옮길 날짜", moveTo);
        else if (mode === "continue") pickDate(b, key, it, "이어서 할 날짜", continueTo);
        else if (mode === "month") pickMonth(b, key, it);
        else if (mode === "tag") pickTags(b, key, it);
        else if (mode) select({ ...sel, mode });
        else if (to) moveTo(key, it, to);
        else if (act === "task") run(() => store.edit(folder, key, (t) => memoToTask(t, it)));
        else {
          const moved = it.state === "later" || it.state === "up";
          run(() => store.edit(folder, key, (t) => setState(t, it, state))).then(
            (ok) => ok && moved && new Notice("되돌렸어요. 옮겨 간 문서의 항목은 그대로 있어요.")
          );
        }
      });
    }
  }

  // 고른 항목의 하위 줄 (읽기만). 다섯 줄이 넘으면 접어 두고 '더보기'. 줄 수는 styles.css .journal-sub-list
  function drawSubs(wrap, key, subs) {
    const box = wrap.createDiv({ cls: "journal-sub" });
    const list = box.createDiv({ cls: "journal-sub-list" });
    const base = Math.min(...subs.map((s) => s.indent));
    for (const s of subs) {
      const line = list.createDiv({ cls: `journal-sub-line is-${s.state ?? s.kind}` });
      line.style.paddingLeft = `${Math.min(4, Math.ceil((s.indent - base) / 4)) * 10}px`;
      const mark = { memo: /\d/.test(s.marker) ? s.marker : "•", todo: "☐", done: "☑", cancelled: "×", later: "→", up: "←" }[s.state ?? s.kind];
      if (mark) line.createSpan({ cls: "journal-sub-mark", text: mark });
      const text = line.createSpan({ cls: "journal-sub-text" });
      if (s.fixed) text.setText(s.text);
      else renderInline(app, text, withTags(s.text, s.tags), store.path(folder, key));
    }
    const more = box.createEl("button", { cls: "journal-more", attr: { type: "button" } });
    const at = sel; // 다시 그려도 펼친 채로 두게 고른 항목에 적어 둠
    const show = () => {
      list.toggleClass("is-open", !!at.more);
      more.setText(at.more ? "접기" : "더보기");
      more.setAttribute("aria-expanded", String(!!at.more));
      more.toggleClass("is-hidden", !at.more && list.scrollHeight <= list.clientHeight + 1);
    };
    more.addEventListener("click", () => {
      at.more = !at.more;
      show();
    });
    show();
    new ResizeObserver(show).observe(box); // 화면에 붙기 전에 그렸거나 폭이 바뀌었을 때
  }

  // 날짜는 버튼 아래에 날짜 선택기를 띄우고, 고르면 바로 옮김. go: moveTo | continueTo (완료 후 이어서)
  function pickDate(b, key, it, label, go) {
    if (picker?.anchor === b) return picker.close(true);
    const value = rankOf(key) === 0 ? key : null;
    openDatePicker(b, {
      label,
      value,
      cursor: suggestTarget(key, "date"),
      weekStart,
      onPick: (to) => to !== value && go(key, it, to),
    });
  }

  // 월도 같은 방식으로 월 선택기에서
  function pickMonth(b, key, it) {
    if (picker?.anchor === b) return picker.close(true);
    const value = rankOf(key) === 1 ? monthNum(key) : null;
    openMonthPicker(b, {
      label: "옮길 월",
      value,
      cursor: value ?? monthNum(suggestTarget(key, "month")),
      extra: value != null && { text: "다음 달", month: value + 1 },
      onPick: (m) => m !== value && moveTo(key, it, monthKey(m)),
    });
    b.setAttribute("aria-expanded", "true");
  }

  // 태그는 고르는 동안 창을 열어 두고, 닫을 때 한 번에 저장
  async function pickTags(b, key, it) {
    if (picker?.anchor === b) return picker.close(true);
    const all = await store.tags(folder);
    if (closed || !b.isConnected) return;
    openTagPicker({
      label: "태그 선택",
      all,
      value: it.tags,
      canAdd: true,
      anchor: () => b,
      onClose: (next) => {
        const same = next.length === it.tags.length && next.every((t, i) => t === it.tags[i]);
        if (!same) run(() => store.edit(folder, key, (t) => setTags(t, it, next)));
      },
    });
  }

  function drawEditor(row, key, it) {
    const input = row.createEl("textarea", { cls: "journal-input", attr: { rows: "1", "aria-label": "수정" } });
    const before = withTags(it.text, it.tags);
    input.value = before;
    const commit = () => {
      editor = null; // 두 번 저장하지 않게
      const value = input.value.replace(/\s*\n\s*/g, " ").trim();
      if (!value || value === before) return select(null);
      return run(() => store.edit(folder, key, (t) => setText(t, it, value)));
    };
    editor = { commit };
    input.addEventListener("input", () => fit(input));
    onEnter(input, commit);
    fit(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  // 다른 연도로 옮기기
  function drawYear(box, key, it) {
    const input = box.createEl("input", {
      cls: "journal-picker",
      attr: { type: "number", "aria-label": "연도" },
    });
    input.value = suggestTarget(key, "year");
    const ok = box.createEl("button", { cls: "journal-action is-cta", text: "보내기" });
    const back = box.createEl("button", { cls: "journal-action", text: "뒤로" });
    const valid = () => input.value.length === 4 && validKey(input.value) && input.value !== key;
    const check = () => (ok.disabled = !valid());
    const submit = () => valid() && moveTo(key, it, input.value);
    input.addEventListener("input", check);
    onEnter(input, submit);
    ok.addEventListener("click", submit);
    back.addEventListener("click", () => select({ ...sel, mode: null }));
    check();
    input.focus();
  }

  return {
    sections,
    // 문서 이름 순서에 맞는 자리에 넣음. sorted 가 아니면 맨 뒤에
    add: (key, o, sorted) => {
      const s = makeSection(key, o);
      const at = sorted ? sections.findIndex((x) => x.key > key) : -1;
      if (at < 0) return void sections.push(s);
      body.insertBefore(s.el, sections[at].el);
      sections.splice(at, 0, s);
    },
    select,
    load: async () => {
      [memorials] = await Promise.all([store.memorials(folder), ...sections.map((s) => s.load())]);
    },
    // 수정하거나 연도를 적는 중이면 입력이 날아가지 않게 다음으로 미룸 (끝나면 다시 그려짐)
    draw: () => {
      if (closed) return;
      const busy = !!sel?.mode;
      if (!busy && picker && body.contains(picker.anchor)) picker.close(); // 매달린 버튼이 새로 그려짐
      sections.forEach((s) => (!busy || !s.drawn) && s.draw());
      opts.onDraw?.();
    },
    // 바깥을 눌렀을 때: 고치던 글은 저장하고 고른 것을 풂
    blur: () => sel && select(null, true),
    // Esc: 입력·선택부터 하나씩 물림. 물릴 것이 없으면 false
    back: () => {
      const at = sections.find((s) => s.input && s.input === document.activeElement);
      const typing = at?.input.value && at;
      if (typing) typing.clear();
      else if (sel) select(sel.mode && sel.mode !== "edit" ? { ...sel, mode: null } : null);
      else if (at?.toggleAdd) {
        at.toggleAdd();
        at.plus.focus({ preventScroll: true });
      } else return false;
      return true;
    },
    // 적던 글은 버리지 않고 저장
    close: () => {
      if (closed) return;
      closed = true;
      if (picker && body.contains(picker.anchor)) picker.close();
      editor?.commit();
      sections.forEach((s) => s.submit?.());
    },
  };
}

// tags: 블록에서 고른 필터 / found: 처음부터 골라 둘 항목 (검색 결과)
async function openPopover(plugin, cfg, owner, dayKey, rect, tags, found = null) {
  const { folder } = cfg;
  const keys = [dayKey, dayKey.slice(0, 7), dayKey.slice(0, 4)];
  const el = createDiv({ cls: "journal-pop", attr: { role: "dialog", "aria-label": labelOf(dayKey, true) } });
  el.addEventListener("mousedown", (e) => e.stopPropagation());
  el.addEventListener("click", (e) => e.stopPropagation());

  let closed = false;
  const body = el.createDiv({ cls: "journal-pop-body" });
  const board = createBoard(plugin, cfg, body, { tags: () => tags, found, rest: true });
  keys.forEach((key, i) => board.add(key, { close: i === 0, add: true }));

  // ── 위치: 칸 아래, 화면 밖이면 위로 / 좌우는 화면 안으로. 키보드가 올라오면 보이는 영역 안으로
  const vv = window.visualViewport;
  let above = null; // 열 때 정한 방향을 유지
  const place = () => {
    const vh = Math.min(window.innerHeight, vv?.height ?? Infinity);
    el.style.maxHeight = `${vh - 16}px`;
    const w = el.offsetWidth, h = el.offsetHeight;
    above ??= rect.bottom + 6 + h > vh - 8 && rect.top > vh - rect.bottom;
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8));
    const top = Math.max(8, Math.min(above ? rect.top - h - 6 : rect.bottom + 6, vh - h - 8));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  };
  const resize = new ResizeObserver(place);

  const onDown = (e) => {
    if (el.contains(e.target) || picker?.el.contains(e.target)) return;
    // 같은 칸을 다시 누르면 클릭 핸들러가 닫음 (여기서 닫으면 다시 열려버림)
    if (owner.contains(e.target) && e.target.closest?.(".is-active[data-k]")) return;
    closePopover();
  };
  // Esc: 입력·선택부터 하나씩 물리고, 더 없으면 닫음
  const onKey = (e) => {
    if (e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (picker) return picker.close(true);
    if (!board.back()) closePopover();
  };

  const self = {
    key: dayKey,
    owner,
    folder,
    refresh: async () => {
      await board.load();
      if (!closed) board.draw();
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (pop === self) pop = null;
      picker?.close();
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("touchstart", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      vv?.removeEventListener("resize", place);
      resize.disconnect();
      board.close();
      el.remove();
      markActive(owner);
    },
  };
  pop = self;
  markActive(owner);
  await self.refresh();
  if (closed) return;
  document.body.appendChild(el);
  place();
  if (found) el.querySelector(".journal-item.is-selected")?.scrollIntoView({ block: "nearest" });
  resize.observe(el);
  document.addEventListener("mousedown", onDown, true);
  document.addEventListener("touchstart", onDown, true);
  document.addEventListener("keydown", onKey, true);
  vv?.addEventListener("resize", place);
}

// 입력칸 높이를 글에 맞춤
function fit(input) {
  input.style.height = "auto";
  if (input.scrollHeight) input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
}
// Enter (한글 조합 중이거나 Shift+Enter 는 제외)
function onEnter(input, fn) {
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    fn();
  });
}

module.exports = class JournalPlugin extends Plugin {
  onload() {
    this.store = new Store(this.app);
    this.views = new Set();
    this.registerMarkdownCodeBlockProcessor("journal", (source, el, ctx) => render(this, el, source, ctx));

    // 문서가 밖에서 바뀌어도(직접 편집·동기화) 따라 그림
    let timer = null;
    const touched = (...paths) => {
      const folders = [...this.views].map((v) => v.folder);
      if (pop) folders.push(pop.folder);
      for (const p of paths) this.store.forget(p);
      if (!folders.some((f) => paths.some((p) => p === f || p.startsWith(`${f}/`) || f.startsWith(`${p}/`)))) return;
      clearTimeout(timer);
      timer = setTimeout(() => this.refresh(), 80);
    };
    this.register(() => clearTimeout(timer));
    const { vault, workspace } = this.app;
    this.registerEvent(vault.on("modify", (f) => touched(f.path)));
    this.registerEvent(vault.on("delete", (f) => touched(f.path)));
    this.registerEvent(vault.on("rename", (f, old) => touched(f.path, old)));
    workspace.onLayoutReady(() => {
      this.registerEvent(vault.on("create", (f) => touched(f.path)));
      this.refresh(); // 앱을 막 켜서 파일 목록이 덜 읽혔을 때 그린 블록
    });
  }
  refresh() {
    for (const v of this.views) v.draw();
    pop?.refresh();
  }
  onunload() {
    closePopover();
  }
};

// 테스트용
Object.assign(module.exports, {
  splitTags, tagName, searchTags, searchItems, setTags, topsOf, parseDoc, memorialsOf, memorialSummary, countItems, setState, setText, memoToTask, removeItem, linesToMove, appendLines, linesFromInput, tagLines,
  siblingsOf, reorderItem, shiftDay, shiftMonth, Store, blueLevel, grayLevel, parseSource, actionsFor, suggestTarget, validKey, labelOf, heatRange, heatWeeksFor, render,
});

const { Plugin, MarkdownRenderChild, Modal, Notice, Platform, TFile, setIcon, normalizePath } = require("obsidian");

// ─────────────────────────────── 상수
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const DOW_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const FOODS_PATH = "k-cals/foods.csv";
const CUSTOM_CATEGORY = "직접 추가";
const RECENT_LIMIT = 8;
const RESULT_LIMIT = 60;
const STEP_SAVE_MS = 600; // 화살표를 마지막으로 누르고 저장하기까지
const GOAL_SAVE_MS = 250; // 목표 칸을 벗어나고 저장하기까지. 바로 다시 그리면 그때 누르던 버튼의 클릭이 사라짐

// ─────────────────────────────── 날짜·숫자 유틸
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m: 0-based
const todayKey = () => {
  const t = new Date();
  return keyOf(t.getFullYear(), t.getMonth(), t.getDate());
};
function validDate(y, m, d) {
  const dt = new Date(y, m, d);
  return dt.getFullYear() === y && dt.getMonth() === m && dt.getDate() === d;
}
const fmt = (n) => Math.round(n).toLocaleString("en-US");
// 소수 둘째 자리까지 (0.1 + 0.2 같은 오차 제거)
const tidy = (n) => Math.round(n * 100) / 100;
// "1.5", "1,5"(소수점이 쉼표인 키패드) → 숫자. 0 이하나 숫자가 아니면 null
function parseAmount(text) {
  const t = String(text).trim().replace(",", ".");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const n = tidy(+t);
  return n > 0 ? n : null;
}
// 목표 칼로리: "2000", "2,000" → 숫자. 1 이상의 정수가 아니면 null
function parseGoal(text) {
  const t = String(text).trim().replace(/,/g, "");
  return /^\d{1,5}$/.test(t) && +t > 0 ? +t : null;
}
// 목표 범위: "1500-2000", "2000"(최대만), "1500-"(최소만) → { min, max }. 없는 쪽은 null, 잘못된 글이면 null
function parseGoalRange(text) {
  const m = /^([\d,]*)\s*([-~]?)\s*([\d,]*)\s*(?:kcal)?$/i.exec(text.trim());
  if (!m) return null;
  const [min, max] = m[2] ? [m[1], m[3]] : ["", m[1] && m[3] ? "?" : m[1] || m[3]];
  const goal = { min: parseGoal(min), max: parseGoal(max) };
  if ((min && goal.min == null) || (max && goal.max == null)) return null;
  if (goal.min == null && goal.max == null) return null;
  return goal.min != null && goal.max != null && goal.min > goal.max ? null : goal;
}
// g·ml 은 양을, 나머지(그릇, 알, 개…)는 수량을 입력
const isWeight = (unit) => /^(g|ml)$/i.test(unit);
const kcalFor = (food, amount) => Math.round((amount / food.base) * food.kcal);
// 추가할 때 바로 들어가는 양
const defaultAmount = (unit) => (isWeight(unit) ? 100 : 1);
const newEntry = (f) => {
  const amount = defaultAmount(f.unit);
  if (f.id != null) return { id: f.id, amount };
  return { name: f.name, amount, unit: f.unit, kcal: kcalFor(f, amount) };
};
// 기록을 화면에 보여줄 값으로. 이름·단위·kcal 는 음식 목록에서 찾아 계산
function viewOf(entry, foods) {
  if (entry.raw != null) return { name: entry.raw, unit: "", kcal: 0 };
  if (entry.id == null) return { name: entry.name, unit: entry.unit, kcal: entry.kcal }; // 예전 형식
  const f = foods.find((x) => x.id === entry.id);
  if (!f) return { name: `목록에 없는 음식 (id ${entry.id})`, unit: "", kcal: 0, missing: true };
  return { name: f.name, unit: f.unit, kcal: kcalFor(f, entry.amount) };
}
const totalOf = (list, foods) => (list ?? []).reduce((s, e) => s + viewOf(e, foods).kcal, 0);
// 예전 형식의 기록을 id 로 바꿈. 이름·단위·kcal 가 음식 목록과 모두 같을 때만 (값이 달라지지 않게)
// 화면에서 고치는 중인 기록도 함께 바뀌도록 객체를 새로 만들지 않고 고침
function shorten(data, foods) {
  for (const list of data.days.values()) {
    for (const e of list) {
      if (e.name == null) continue;
      const f = foods.find((x) => x.id != null && x.name === e.name && x.unit === e.unit && kcalFor(x, e.amount) === e.kcal);
      if (!f) continue;
      e.id = f.id;
      delete e.name;
      delete e.unit;
      delete e.kcal;
    }
  }
}
// 기록의 양을 바꿈. 예전 형식은 기록 당시의 kcal 비율을 따르되, CSV 와 같은 값이면 CSV 로 계산 (반올림 오차가 쌓이지 않게)
function withAmount(entry, amount, foods) {
  if (entry.id != null) return { ...entry, amount };
  const f = foods.find((x) => x.name === entry.name && x.unit === entry.unit);
  const base = f && kcalFor(f, entry.amount) === entry.kcal ? f : { base: entry.amount, kcal: entry.kcal };
  return { ...entry, amount, kcal: kcalFor(base, amount) };
}

// ─────────────────────────────── 블록 읽기·쓰기
//   foods: k-cals/foods.csv     ← 음식 목록 CSV (없으면 기본 위치)
//   week-start: 일
//   goal: 1500-2000            ← 하루 목표 칼로리. 2000 은 최대만, 1500- 는 최소만 (없으면 색을 칠하지 않음)
//   2026-12-24: 33 1, 84 200    ← 음식 목록의 id 와 수량
//   2026-12-23:                 ← 예전 형식도 읽음. 모두 id 로 바뀌면 한 줄로 저장
//     물냉면 1그릇 385kcal
const DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})\s*:(.*)$/;
const ID_ENTRY_RE = /^([1-9]\d*)\s+(\d+(?:\.\d+)?)$/;
const ENTRY_RE = /^(.+)\s+(\d+(?:\.\d+)?)\s*([^\s\d]\S*)\s+(\d+(?:\.\d+)?)\s*kcal$/i;

// 형식이 다른 글도 버리지 않고 raw 로 보관
function parseEntry(text) {
  const s = ID_ENTRY_RE.exec(text);
  if (s && +s[2] > 0) return { id: +s[1], amount: +s[2] };
  const e = ENTRY_RE.exec(text);
  if (e && +e[2] > 0) return { name: e[1].trim(), amount: +e[2], unit: e[3], kcal: +e[4] };
  return { raw: text };
}

function parseSource(source) {
  // head: 날짜보다 위에 있는 줄 (설정·주석). 그대로 다시 씀
  const data = { head: [], days: new Map(), foods: FOODS_PATH, weekStart: 1, goal: { min: null, max: null } };
  let cur = null;
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const d = DATE_RE.exec(line);
    if (d && validDate(+d[1], +d[2] - 1, +d[3])) {
      const k = keyOf(+d[1], +d[2] - 1, +d[3]);
      if (!data.days.has(k)) data.days.set(k, []);
      cur = data.days.get(k);
      for (const part of d[4].split(",")) if (part.trim()) cur.push(parseEntry(part.trim()));
      continue;
    }
    const fp = /^foods\s*:\s*(.+)$/i.exec(line);
    if (fp) {
      data.foods = normalizePath(fp[1].trim());
      data.head.push(line);
      continue;
    }
    const ws = /^week-start\s*:\s*(\S+)$/i.exec(line);
    if (ws && DOW[ws[1].toLowerCase()] != null) {
      data.weekStart = DOW[ws[1].toLowerCase()];
      data.head.push(line);
      continue;
    }
    const gl = /^goal\s*:(.*)$/i.exec(line);
    const goal = gl && parseGoalRange(gl[1]);
    if (goal) {
      data.goal = goal;
      data.head.push(line);
      continue;
    }
    if (!cur) {
      data.head.push(line);
      continue;
    }
    cur.push(parseEntry(line));
  }
  return data;
}

const entryLine = (e) => e.raw ?? (e.id != null ? `${e.id} ${e.amount}` : `${e.name} ${e.amount}${e.unit} ${e.kcal}kcal`);

function serialize(data) {
  const out = [...data.head];
  for (const k of [...data.days.keys()].sort()) {
    const list = data.days.get(k);
    if (!list.length) continue;
    // 예전 형식이나 읽지 못한 글이 섞인 날은 한 줄에 하나씩 (쉼표가 들어 있을 수 있음)
    if (list.every((e) => e.id != null)) out.push(`${k}: ${list.map(entryLine).join(", ")}`);
    else out.push(`${k}:`, ...list.map((e) => `  ${entryLine(e)}`));
  }
  return out.join("\n");
}

// 노트 안의 k-cals 블록 위치들: { start: 여는 줄, end: 닫는 줄 }
function findBlocks(lines) {
  const out = [];
  let open = null;
  lines.forEach((line, i) => {
    if (open) {
      const c = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (!c || c[1][0] !== open.fence[0] || c[1].length < open.fence.length) return;
      if (open.mine) out.push({ start: open.start, end: i });
      open = null;
      return;
    }
    const o = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (o) open = { fence: o[1], start: i, mine: o[2].toLowerCase() === "k-cals" };
  });
  return out;
}

// 노트의 지금 내용에 change(data) 를 적용한 새 글. 블록을 못 찾거나 change 가 false 면 null
// 화면이 아니라 파일의 최신 내용을 고치므로, 그사이 동기화된 기록을 덮어쓰지 않음
function applyToText(text, lineStart, change) {
  const lines = text.split("\n");
  const blocks = findBlocks(lines);
  const b = blocks.find((x) => x.start === lineStart) ?? (blocks.length === 1 ? blocks[0] : null);
  if (!b) return null;
  const data = parseSource(lines.slice(b.start + 1, b.end).join("\n"));
  if (change(data) === false) return null;
  const body = serialize(data);
  lines.splice(b.start + 1, b.end - b.start - 1, ...(body ? body.split("\n") : []));
  return lines.join("\n");
}

const addEntry = (key, entry) => (data) => {
  if (!data.days.has(key)) data.days.set(key, []);
  data.days.get(key).push(entry);
};
// index 자리의 기록이 바뀌었으면 같은 내용의 기록을 찾음. 없으면 -1
function indexOfEntry(list, index, old) {
  const line = entryLine(old);
  return list[index] && entryLine(list[index]) === line ? index : list.findIndex((e) => entryLine(e) === line);
}
// next 가 null 이면 삭제
const replaceEntry = (key, index, old, next) => (data) => {
  const list = data.days.get(key) ?? [];
  const i = indexOfEntry(list, index, old);
  if (i < 0) return false;
  list.splice(i, 1, ...(next ? [next] : []));
};

const moveEntry = (key, index, old, to) => (data) => {
  const list = data.days.get(key) ?? [];
  const i = indexOfEntry(list, index, old);
  if (i < 0) return false;
  list.splice(to, 0, ...list.splice(i, 1));
};

// 최소·최대가 모두 null 이면 목표를 지움
const setGoal = (goal) => (data) => {
  data.goal = goal;
  data.head = data.head.filter((line) => !/^goal\s*:/i.test(line));
  if (goal.min != null || goal.max != null) data.head.push(`goal: ${goal.min != null ? `${goal.min}-` : ""}${goal.max ?? ""}`);
};

// ─────────────────────────────── 음식 CSV
function parseCsv(text, delim) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const endRow = () => {
    row.push(field);
    if (row.some((v) => v.trim())) rows.push(row.map((v) => v.trim()));
    row = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delim) row.push(field), (field = "");
    else if (ch === "\n") endRow();
    else if (ch !== "\r") field += ch;
  }
  endRow();
  return rows;
}
const quoteField = (v, delim) => (v.includes(delim) || /["\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

const COLUMNS = { name: ["음식", "이름", "음식명"], category: ["분류"], base: ["기준량"], unit: ["단위"], kcal: ["kcal", "칼로리"] };
const COLUMN_ORDER = ["name", "category", "base", "unit", "kcal"];

// 구분자와 열 순서. 첫 줄에 음식·kcal 제목이 없으면 기본 순서로 읽음
function csvLayout(text) {
  const first = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0];
  const delim = [",", ";", "\t"].reduce((a, b) => (first.split(b).length > first.split(a).length ? b : a));
  const head = (parseCsv(first, delim)[0] ?? []).map((v) => v.toLowerCase());
  const col = {};
  for (const key of COLUMN_ORDER) col[key] = head.findIndex((h) => COLUMNS[key].includes(h));
  const hasHeader = col.name >= 0 && col.kcal >= 0;
  if (!hasHeader) COLUMN_ORDER.forEach((key, i) => (col[key] = i));
  col.id = hasHeader ? head.indexOf("id") : -1;
  return { delim, col, hasHeader, width: hasHeader ? head.length : COLUMN_ORDER.length };
}

const idOf = (v) => (/^[1-9]\d*$/.test(v ?? "") ? +v : null);

// 음식마다 id 가 있게 함. 비었거나 겹치는 id 만 새로 매기고, 고칠 게 없으면 그대로 돌려줌
function withIds(text) {
  const { delim, col, hasHeader } = csvLayout(text);
  const rows = parseCsv(text.replace(/^\uFEFF/, ""), delim);
  const head = hasHeader ? rows.shift() : COLUMN_ORDER.map((key) => COLUMNS[key][0]);
  const at = Math.max(col.id, 0);
  if (col.id < 0) for (const r of [head, ...rows]) r.unshift(r === head ? "id" : "");
  let last = rows.reduce((m, r) => Math.max(m, idOf(r[at]) ?? 0), 0);
  let changed = col.id < 0;
  const used = new Set();
  for (const r of rows) {
    if (idOf(r[at]) == null || used.has(idOf(r[at]))) {
      r[at] = String(++last);
      changed = true;
    }
    used.add(idOf(r[at]));
  }
  if (!changed) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return bom + [head, ...rows].map((r) => r.map((v) => quoteField(v, delim)).join(delim) + eol).join("");
}

function parseFoods(text) {
  const { delim, col, hasHeader } = csvLayout(text);
  const foods = [];
  for (const r of parseCsv(text.replace(/^\uFEFF/, ""), delim).slice(hasHeader ? 1 : 0)) {
    const get = (key) => (col[key] >= 0 ? r[col[key]] ?? "" : "");
    const name = get("name");
    const kcal = get("kcal") === "" ? NaN : +get("kcal").replace(/,/g, "");
    const base = get("base") === "" ? 1 : +get("base");
    const unit = get("unit").replace(/\s+/g, "") || "개";
    if (!name || !(kcal >= 0) || !(base > 0)) continue;
    foods.push({ id: col.id >= 0 ? idOf(r[col.id]) : null, name, category: get("category"), base, unit, kcal });
  }
  return foods;
}

// CSV 끝에 음식 한 줄 추가 (열 순서·구분자·줄바꿈은 파일에 맞춤). 새 id 를 food.id 에 넣음
// minId: 기록에 남아 있는 가장 큰 id. 목록에서 지운 음식의 id 를 다시 쓰지 않게
function appendFood(source, food, minId = 0) {
  const text = withIds(source);
  food.id = parseFoods(text).reduce((m, f) => Math.max(m, f.id), minId) + 1;
  const { delim, col, width } = csvLayout(text);
  const row = Array(width).fill("");
  for (const key of ["id", ...COLUMN_ORDER]) if (col[key] >= 0) row[col[key]] = quoteField(String(food[key]), delim);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return text + (text && !text.endsWith("\n") ? eol : "") + row.join(delim) + eol;
}

// 음식 파일. 없으면 기본 목록으로 만들고, 있으면 빠진 id 만 채움
async function foodsFile(app, path, hasIds) {
  const found = app.vault.getAbstractFileByPath(path);
  if (found instanceof TFile) {
    const text = await app.vault.read(found);
    if (withIds(text) !== text) await app.vault.process(found, withIds);
    return found;
  }
  if (found || (await app.vault.adapter.exists(path))) throw new Error(`${path} 파일을 읽을 수 없어요.`);
  // 기록에 id 가 있는데 목록이 없으면 아직 동기화되지 않은 것. 새로 만들면 id 가 어긋날 수 있음
  if (hasIds) throw new Error(`${path} 파일이 없어요. 동기화가 끝났는지 확인해주세요.`);
  const dir = path.split("/").slice(0, -1).join("/");
  if (dir && !(await app.vault.adapter.exists(dir))) await app.vault.createFolder(dir);
  return app.vault.create(path, withIds(DEFAULT_FOODS));
}

// 이름으로 찾기: 띄어쓰기·대소문자 무시, 앞에서부터 맞는 것 먼저
const squash = (s) => s.toLowerCase().replace(/\s+/g, "");
function searchFoods(foods, query) {
  const q = squash(query);
  if (!q) return foods;
  return foods
    .map((f) => [squash(f.name).indexOf(q), f])
    .filter(([i, f]) => i >= 0 || squash(f.category) === q)
    .sort((a, b) => (a[0] < 0) - (b[0] < 0) || (a[0] > 0) - (b[0] > 0) || a[1].name.length - b[1].name.length)
    .map(([, f]) => f);
}

// 최근 먹은 음식 (최신순, 중복 없이). CSV 에서 지운 음식은 기록의 kcal 비율로
function recentFoods(data, foods) {
  const out = new Map();
  for (const k of [...data.days.keys()].sort().reverse()) {
    for (const e of [...data.days.get(k)].reverse()) {
      const v = viewOf(e, foods);
      if (e.raw != null || v.missing || out.has(v.name)) continue;
      const base = defaultAmount(v.unit);
      const food = foods.find((f) => (e.id != null ? f.id === e.id : f.name === e.name));
      out.set(v.name, food ?? { name: e.name, category: "", base, unit: e.unit, kcal: withAmount(e, base, []).kcal });
      if (out.size >= RECENT_LIMIT) return [...out.values()];
    }
  }
  return [...out.values()];
}

const perText = (f) => `${f.base}${f.unit} ${fmt(f.kcal)}kcal`;

// ─────────────────────────────── 기간 (한 열 = 한 주, 한 줄 = 요일)
const dateKey = (d) => keyOf(d.getFullYear(), d.getMonth(), d.getDate());

// '최근' 보기: 블록 안쪽 폭에 들어가는 주 수. 크기는 styles.css 의 .k-cals-dows, .k-cals-week 와 같게
const DOWS_W = 24;
const WEEK_GAP = 3;
const DEFAULT_WEEKS = 7; // 아직 폭을 모를 때
function weeksFor(width, mobile) {
  const n = Math.floor((width - DOWS_W) / ((mobile ? 38 : 34) + WEEK_GAP));
  return Math.max(4, Math.min(53, n));
}

// year 가 null 이면 이번 주까지 최근 count 주, 아니면 그 해. weeks: 주마다 날짜 7개 (그 해 밖의 날도 채우고, 화면에서는 숨김)
function periodOf(year, weekStart, count, now = new Date()) {
  const lead = (d) => (d.getDay() - weekStart + 7) % 7;
  const from =
    year == null
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - lead(now) - (count - 1) * 7)
      : new Date(year, 0, 1);
  const to = year == null ? new Date(from.getFullYear(), from.getMonth(), from.getDate() + count * 7 - 1) : new Date(year, 11, 31);
  const weeks = [];
  for (let n = -lead(from); ; n += 7) {
    const week = Array.from({ length: 7 }, (_, i) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + n + i));
    if (week[0] > to) break;
    weeks.push(week);
  }
  return { label: year == null ? "최근" : `${year}년`, weeks, fromKey: dateKey(from), toKey: dateKey(to) };
}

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
      // 끌고 놓을 때 생기는 클릭이 날짜 열기로 처리되지 않게 한 번 막음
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

// ─────────────────────────────── 화면
// `${path}:${lineStart}` → { year, weeks, day, scroll, edit, savedAt }. 저장 후 다시 그려져도 보던 화면 유지
// edit: 입력 중인 수량 칸 { key, index, value }. 다른 칸을 저장하느라 다시 그려져도 이어서 입력
const viewState = new Map();
const REDRAW_MS = 1500; // 저장 뒤 이 시간 안에 다시 그려지면 저장 때문으로 봄

function render(plugin, el, source, ctx) {
  let data = parseSource(source);
  const info = ctx.getSectionInfo(el);
  const sKey = `${ctx.sourcePath}:${info ? info.lineStart : "?"}`;
  const state = viewState.get(sKey) ?? { year: null, day: null };
  viewState.set(sKey, state);
  const editable = !!info;
  let foods = plugin.foodsCache?.get(data.foods); // 음식 목록. 아직 못 읽었으면 undefined

  const root = el.createDiv({ cls: "k-cals" });
  // 블록 안쪽 폭에 들어가는 주 수. 아직 화면에 안 붙었으면 null
  const fitWeeks = () => {
    const cs = getComputedStyle(root);
    const w = root.clientWidth - parseFloat(cs.paddingLeft || 0) - parseFloat(cs.paddingRight || 0);
    return w > 0 ? weeksFor(w, Platform.isMobile) : null;
  };
  // '최근' 보기: 폭이 바뀌어 들어가는 주 수가 달라지면 다시 그림
  const ro = new ResizeObserver(() => {
    if (!root.isConnected) return ro.disconnect();
    const weeks = fitWeeks();
    if (weeks == null || weeks === state.weeks) return;
    state.weeks = weeks;
    if (foods && !state.day && state.year == null) draw();
  });
  ro.observe(root);
  // 라이브 프리뷰에서 클릭 시 소스 편집으로 전환되지 않도록
  root.addEventListener("mousedown", (e) => e.stopPropagation());
  root.addEventListener("click", (e) => e.stopPropagation());
  // 수량 입력 중의 키·붙여넣기가 노트 편집기로 넘어가지 않도록
  for (const t of ["keydown", "keypress", "keyup", "beforeinput", "input", "copy", "cut", "paste"]) {
    root.addEventListener(t, (e) => e.target.tagName === "INPUT" && e.stopPropagation());
  }

  // 블록에 저장. 성공하면 true
  async function commit(edit) {
    // 화살표로 바꾸고 아직 저장하지 않은 수량도 함께 저장
    const step = state.step;
    if (step) clearTimeout(step.timer);
    state.step = null;
    // 예전 형식의 기록이 있으면 id 로 바꿔 저장
    if ([...data.days.values()].flat().some((e) => e.name != null)) {
      await readFoods(true).catch((e) => console.error("k-cals", e));
    }
    // 고칠 기록을 내용으로 찾으므로, 화면과 파일의 기록을 먼저 같은 형식으로 맞춤
    shorten(data, foods);
    const change = (d) => {
      shorten(d, foods);
      if (edit(d) === false) return false;
      if (step) replaceEntry(step.key, step.index, step.entry, withAmount(step.entry, step.amount, foods))(d); // 그사이 지운 기록이면 넘어감
      shorten(d, foods);
    };
    const file = plugin.app.vault.getAbstractFileByPath(ctx.sourcePath);
    let saved = null;
    state.savedAt = Date.now();
    try {
      if (file instanceof TFile) {
        const lineStart = (ctx.getSectionInfo(el) ?? info).lineStart;
        await plugin.app.vault.process(file, (text) => (saved = applyToText(text, lineStart, change)) ?? text);
      }
    } catch (e) {
      console.error("k-cals", e);
      saved = null;
    }
    if (saved == null) {
      new Notice("기록을 저장하지 못했어요. 노트를 다시 열고 시도해주세요.");
      draw();
      return false;
    }
    change(data);
    state.savedAt = Date.now();
    draw();
    return true;
  }

  const iconButton = (parent, icon, label, fn) => {
    const b = parent.createEl("button", { cls: "k-cals-btn clickable-icon", attr: { "aria-label": label, type: "button" } });
    setIcon(b, icon);
    b.addEventListener("click", fn);
    return b;
  };

  // 음식 검색 창을 열고, 고른 음식을 key 날짜에 기록
  async function openAdd(button, key, title, onSaved) {
    button.disabled = true;
    try {
      const file = await readFoods(true);
      new FoodModal(plugin.app, {
        title,
        foods,
        recent: recentFoods(data, foods),
        onPick: async (food) => {
          const entry = newEntry(food);
          if (await commit(addEntry(key, entry))) onSaved?.(entry);
        },
        onRegister: async (food) => {
          const used = [...data.days.values()].flat().map((e) => e.id ?? 0);
          await plugin.app.vault.process(file, (text) => appendFood(text, food, Math.max(0, ...used)));
          await readFoods();
        },
      }).open();
    } catch (e) {
      console.error("k-cals", e);
      new Notice(`음식 목록을 열지 못했어요: ${e.message}`);
    } finally {
      button.disabled = false;
    }
  }

  function draw() {
    root.empty();
    state.day ? drawDay(state.day) : drawColumns();
  }

  // 하루 목표 칼로리: 최소 ~ 최대. Enter 나 두 칸을 모두 벗어나면 저장, 비운 쪽은 제한 없음
  function goalInput(head) {
    const wrap = head.createDiv({ cls: "k-cals-goal", attr: { role: "group", "aria-label": "하루 목표 칼로리" } });
    wrap.createSpan({ cls: "k-cals-goal-label", text: "목표" });
    const saved = data.goal;
    const field = (value, name) => {
      const input = wrap.createEl("input", {
        cls: "k-cals-goal-input",
        attr: { type: "text", inputmode: "numeric", enterkeyhint: "done", autocomplete: "off", maxlength: "6", placeholder: name, "aria-label": `하루 목표 ${name} (kcal)` },
      });
      input.value = value ?? "";
      return input;
    };
    const minEl = field(saved.min, "최소");
    wrap.createSpan({ text: "~" });
    const maxEl = field(saved.max, "최대");
    const reset = () => {
      minEl.value = saved.min ?? "";
      maxEl.value = saved.max ?? "";
    };
    const isValid = (input) => !input.value.trim() || parseGoal(input.value) != null;
    for (const input of [minEl, maxEl]) {
      input.addEventListener("focus", () => {
        state.edit = { key: "goal" }; // 입력하는 동안 음식 목록이 바뀌어도 다시 그리지 않게
        input.select();
      });
      input.addEventListener("input", () => input.toggleClass("is-invalid", !isValid(input)));
      input.addEventListener("keydown", (ev) => {
        if (ev.isComposing) return;
        if (ev.key === "Escape") reset();
        if (ev.key === "Enter" || ev.key === "Escape") {
          ev.preventDefault();
          input.blur();
        }
      });
      input.addEventListener("blur", () => {
        setTimeout(() => {
          if (document.hasFocus() && wrap.contains(document.activeElement)) return; // 옆 칸으로 옮겨 이어서 입력
          if (state.edit?.key === "goal") state.edit = null;
          if (!input.isConnected) return; // 입력 중에 다시 그려져 사라진 칸
          if (!isValid(minEl)) minEl.value = saved.min ?? "";
          if (!isValid(maxEl)) maxEl.value = saved.max ?? "";
          let goal = { min: parseGoal(minEl.value), max: parseGoal(maxEl.value) };
          if (goal.min != null && goal.max != null && goal.min > goal.max) {
            new Notice("목표 최소값이 최대값보다 커서 저장하지 않았어요.");
            reset();
            goal = saved;
          }
          for (const el of [minEl, maxEl]) el.removeClass("is-invalid");
          if (goal.min !== data.goal.min || goal.max !== data.goal.max) setTimeout(() => commit(setGoal(goal)), GOAL_SAVE_MS);
        }, 0);
      });
    }
  }

  function drawColumns() {
    const now = new Date();
    const today = dateKey(now);
    const thisYear = now.getFullYear();
    const year = state.year;
    state.weeks = fitWeeks() ?? state.weeks;
    const period = periodOf(year, data.weekStart, state.weeks ?? DEFAULT_WEEKS, now);
    const go = (y) => {
      state.year = y;
      draw();
    };

    // 이전 연도들 < 올해 < 최근 (기록이 있는 가장 이른 해까지)
    let minYear = thisYear;
    for (const [k, list] of data.days) if (list.length) minYear = Math.min(minYear, +k.slice(0, 4));
    const head = root.createDiv({ cls: "k-cals-head" });
    const prev = iconButton(head, "chevron-left", "이전", () => go(year == null ? thisYear : year - 1));
    prev.toggleClass("is-invisible", year != null && year <= minYear);
    head.createSpan({ cls: "k-cals-title", text: period.label });
    const next = iconButton(head, "chevron-right", "다음", () => go(year >= thisYear ? null : year + 1));
    next.toggleClass("is-invisible", year == null);
    if (editable) {
      goalInput(head);
      const rec = head.createEl("button", { cls: "k-cals-record", text: "+ 기록", attr: { type: "button", "aria-label": "오늘 먹은 음식 기록" } });
      // 날짜는 누를 때 계산 (자정을 넘겨 열려 있던 노트)
      rec.addEventListener("click", () =>
        openAdd(rec, dateKey(new Date()), "오늘 먹은 음식", (e) => {
          const v = viewOf(e, foods);
          new Notice(`${v.name} ${e.amount}${v.unit} · ${fmt(v.kcal)}kcal 기록했어요.`);
        })
      );
    }

    const scroll = root.createDiv({ cls: "k-cals-scroll" });
    const grid = scroll.createDiv({ cls: "k-cals-grid" });
    const dows = grid.createDiv({ cls: "k-cals-dows" });
    dows.createDiv({ cls: "k-cals-month" });
    for (const d of period.weeks[0]) dows.createDiv({ cls: "k-cals-dow", text: DOW_NAMES[d.getDay()] });

    const inPeriod = (d) => dateKey(d) >= period.fromKey && dateKey(d) <= period.toKey;
    period.weeks.forEach((week, w) => {
      const col = grid.createDiv({ cls: "k-cals-week" });
      // 달 이름: 1일이 든 주 위에. 첫 열은 기간이 시작하는 달
      const first = week.find((d) => d.getDate() === 1 && inPeriod(d)) ?? (w === 0 ? week.find(inPeriod) : null);
      col.createDiv({ cls: "k-cals-month", text: first ? `${first.getMonth() + 1}월` : "" });
      for (const d of week) {
        const k = dateKey(d);
        const list = data.days.get(k);
        const total = totalOf(list, foods);
        const missing = !!list?.some((e) => viewOf(e, foods).missing);
        const kcal = !list?.length ? "" : missing && !total ? "?" : fmt(total); // 기록이 없으면 빈칸
        if (!inPeriod(d)) {
          col.createDiv({ cls: "k-cals-cell is-outside" });
          continue;
        }
        // 지난 날만 목표와 비교 (오늘은 아직 더 먹을 수 있음). 목록에 없는 음식이 있으면 실제 합계는 더 크므로 초과만 판단
        const { min, max } = data.goal;
        const judged = (min != null || max != null) && !!kcal && k < today;
        const over = judged && max != null && total > max;
        const under = judged && !missing && min != null && total < min;
        const within = judged && !missing && !over && !under;
        // 날짜는 툴팁으로 (Obsidian 은 aria-label 을 툴팁으로 보여줌)
        const date = `${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW_NAMES[d.getDay()]})`;
        const cell = col.createDiv({
          cls: "k-cals-cell",
          text: kcal,
          attr: { role: "button", tabindex: "0", "aria-label": `${date}${kcal ? ` · ${kcal}kcal` : ""}${over ? " · 목표 초과" : under ? " · 목표 미달" : within ? " · 목표 달성" : ""}${missing ? " · 목록에 없는 음식 있음" : ""}` },
        });
        cell.toggleClass("is-today", k === today);
        cell.toggleClass("is-empty", !kcal);
        cell.toggleClass("is-off", over || under);
        cell.toggleClass("is-within", within);
        const open = () => {
          state.day = k;
          draw();
        };
        cell.addEventListener("click", open);
        cell.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          open();
        });
      }
    });
    dragToScroll(scroll);

    // 최근은 오른쪽 끝. 연도는 오늘이 든 주가 오른쪽 끝에 오게(지난 해는 12월), 날짜를 보고 돌아오면 보던 자리
    const so = new ResizeObserver(() => {
      if (!scroll.clientWidth) return; // 아직 화면에 안 붙음
      so.disconnect();
      const cell = scroll.querySelector(".k-cals-cell.is-today");
      if (year != null && state.scroll?.year === year) scroll.scrollLeft = state.scroll.left;
      else if (year != null && cell) scroll.scrollLeft += cell.getBoundingClientRect().right - scroll.getBoundingClientRect().right;
      else scroll.scrollLeft = scroll.scrollWidth;
      if (year == null) return;
      scroll.addEventListener("scroll", () => {
        if (scroll.isConnected) state.scroll = { year, left: scroll.scrollLeft };
      });
    });
    so.observe(scroll);
  }

  // 볼트의 음식 목록을 읽음. prepare 면 파일이 없을 때 만들고, 빠진 id 를 채움
  async function readFoods(prepare) {
    const vault = plugin.app.vault;
    const hasIds = [...data.days.values()].flat().some((e) => e.id != null);
    const file = prepare ? await foodsFile(plugin.app, data.foods, hasIds) : vault.getAbstractFileByPath(data.foods);
    foods = file instanceof TFile ? parseFoods(await vault.read(file)) : [];
    (plugin.foodsCache ??= new Map()).set(data.foods, foods);
    return file;
  }
  // 음식 목록이 바뀌면 다시 계산. 수량을 고치거나 순서를 끄는 중이면 다음에 그릴 때 반영
  async function refresh() {
    try {
      await readFoods();
    } catch (e) {
      console.error("k-cals", e);
      foods ??= [];
    }
    if (!state.edit && !root.querySelector(".is-sorting")) draw();
  }

  // 목록의 수량 칸. 입력하는 동안 kcal 를 미리 보여주고, Enter 나 칸을 벗어나면 저장
  function amountInput(row, key, i, e, v, onPreview) {
    const wrap = row.createDiv({ cls: "k-cals-row-amount" });
    const box = wrap.createDiv({ cls: "k-cals-stepper" });
    const by = isWeight(v.unit) ? 10 : 1;
    // ‹ › : 화면은 바로 바꾸고, 연달아 누를 수 있게 저장은 잠시 뒤에 한 번만
    const arrow = (icon, label, d) => {
      const b = iconButton(box, icon, label, () => {
        const amount = tidy((parseAmount(input.value) ?? e.amount) + d);
        if (amount <= 0) return;
        const s = state.step;
        if (s && (s.key !== key || s.index !== i)) commit(() => {}); // 다른 줄에서 바꾼 것 먼저 저장
        else if (s) clearTimeout(s.timer);
        state.step = { key, index: i, entry: e, amount, timer: setTimeout(() => commit(() => {}), STEP_SAVE_MS) };
        input.value = String(amount);
        if (state.edit) state.edit.value = input.value;
        sync();
      });
      b.addEventListener("pointerdown", (ev) => ev.preventDefault()); // 입력 중이던 포커스를 뺏지 않게
      b.addEventListener("mousedown", (ev) => ev.preventDefault());
      return b;
    };
    const dec = arrow("chevron-left", `${v.name} ${by}${v.unit} 줄이기`, -by);
    const input = box.createEl("input", {
      cls: "k-cals-amount",
      attr: { type: "text", inputmode: "decimal", enterkeyhint: "done", autocomplete: "off", "aria-label": `${v.name} ${isWeight(v.unit) ? "양" : "수량"}` },
    });
    arrow("chevron-right", `${v.name} ${by}${v.unit} 늘리기`, by);
    wrap.createSpan({ cls: "k-cals-unit", text: v.unit });
    const pending = state.step?.key === key && state.step.index === i ? state.step.amount : null;
    input.value = String(pending ?? e.amount);
    const sync = () => {
      const n = parseAmount(input.value);
      input.toggleClass("is-invalid", n == null);
      dec.disabled = (n ?? e.amount) <= by;
      onPreview(n == null || n === e.amount ? v.kcal : viewOf(withAmount(e, n, foods), foods).kcal);
    };
    if (pending != null) queueMicrotask(sync); // 줄을 다 그린 뒤
    else dec.disabled = e.amount <= by;
    input.addEventListener("focus", () => {
      state.edit = { key, index: i, value: input.value };
      input.select();
    });
    input.addEventListener("input", () => {
      state.edit = { key, index: i, value: input.value };
      sync();
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (ev.key === "Escape") {
        if (state.step) clearTimeout(state.step.timer);
        state.step = null;
        input.value = String(e.amount);
      }
      if (ev.key === "Enter" || ev.key === "Escape") {
        ev.preventDefault();
        input.blur();
      }
    });
    input.addEventListener("blur", () => {
      // 다시 그려지면서 사라진 칸이면 새 칸에서 이어서 입력하므로 저장하지 않음
      setTimeout(() => {
        if (!input.isConnected && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) return;
        if (state.edit?.key === key && state.edit.index === i) state.edit = null;
        const n = parseAmount(input.value);
        if (n != null && n !== e.amount) return void commit(replaceEntry(key, i, e, withAmount(e, n, foods)));
        input.value = String(e.amount);
        sync();
      }, 0);
    });
    // 다른 칸을 저장해서 다시 그려진 경우: 입력하던 칸과 값을 되살림
    const ed = state.edit;
    if (ed?.key === key && ed.index === i && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) {
      const value = ed.value;
      setTimeout(() => {
        if (!input.isConnected) return;
        input.focus();
        if (value === input.value) return;
        input.value = value;
        state.edit = { key, index: i, value };
        sync();
      }, 0);
    }
  }

  // 줄 왼쪽 손잡이: 끌거나 ↑↓ 키로 순서 변경
  function gripButton(box, row, key, i, e) {
    const grip = iconButton(row, "grip-vertical", `${viewOf(e, foods).name} 순서 바꾸기`, () => {});
    grip.addClass("k-cals-grip");
    const count = data.days.get(key).length;
    const move = (to) => void commit(moveEntry(key, i, e, to));

    grip.addEventListener("keydown", (ev) => {
      const to = i + (ev.key === "ArrowUp" ? -1 : ev.key === "ArrowDown" ? 1 : 0);
      if (to === i) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (to < 0 || to >= count) return;
      state.grip = { key, index: to };
      move(to);
    });
    // 키로 옮긴 뒤 다시 그려지면 옮긴 줄의 손잡이에 포커스를 되돌림
    if (state.grip?.key === key && state.grip.index === i && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) {
      setTimeout(() => grip.isConnected && grip.focus(), 0);
    }

    // 모바일에서 사이드바 열기 제스처로 넘어가지 않도록
    for (const t of ["touchstart", "touchmove"]) grip.addEventListener(t, (ev) => ev.stopPropagation(), { passive: true });
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      state.grip = null;
      if (root.contains(document.activeElement)) document.activeElement.blur(); // 고치던 수량을 먼저 저장
      const rows = [...box.children];
      const rects = rows.map((r) => r.getBoundingClientRect());
      const startY = ev.clientY;
      let to = i;
      row.addClass("is-dragging");
      box.addClass("is-sorting");
      const onMove = (m) => {
        if (m.pointerId !== ev.pointerId) return;
        if (!row.isConnected) return stop(); // 끄는 중에 다시 그려짐
        m.preventDefault();
        const dy = Math.max(rects[0].top - rects[i].top, Math.min(rects.at(-1).bottom - rects[i].bottom, m.clientY - startY));
        const top = rects[i].top + dy;
        const bottom = rects[i].bottom + dy;
        // 끄는 줄의 끝이 다른 줄의 가운데를 넘으면 그 자리로
        const mid = (r) => (r.top + r.bottom) / 2;
        to = i + rects.filter((r, n) => n > i && bottom > mid(r)).length - rects.filter((r, n) => n < i && top < mid(r)).length;
        rows.forEach((r, n) => {
          const shift = n === i ? dy : n > i && n <= to ? -rects[i].height : n < i && n >= to ? rects[i].height : 0;
          r.style.transform = shift ? `translateY(${shift}px)` : "";
        });
      };
      const stop = () => {
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", onUp, true);
        document.removeEventListener("pointercancel", onUp, true);
      };
      const onUp = (u) => {
        if (u.pointerId !== ev.pointerId) return;
        stop();
        if (!row.isConnected) return;
        if (u.type === "pointerup" && to !== i) return move(to); // 저장되면 새 순서로 다시 그려짐
        row.removeClass("is-dragging");
        box.removeClass("is-sorting");
        for (const r of rows) r.style.transform = "";
      };
      document.addEventListener("pointermove", onMove, true);
      document.addEventListener("pointerup", onUp, true);
      document.addEventListener("pointercancel", onUp, true);
    });
  }

  function drawDay(key) {
    const [y, m, d] = key.split("-").map(Number);
    const list = data.days.get(key) ?? [];
    const head = root.createDiv({ cls: "k-cals-head" });
    iconButton(head, "arrow-left", "목록으로", () => {
      state.day = null;
      draw();
    });
    const yearText = y === new Date().getFullYear() ? "" : `${y}년 `;
    head.createSpan({ cls: "k-cals-title is-day", text: `${yearText}${m}월 ${d}일 (${DOW_NAMES[new Date(y, m - 1, d).getDay()]})` });

    const sum = root.createDiv({ cls: "k-cals-total" });
    const sumEl = sum.createSpan({ cls: "k-cals-total-num", text: fmt(totalOf(list, foods)) });
    sum.createSpan({ text: "kcal" });

    const box = root.createDiv({ cls: "k-cals-list" });
    if (!list.length) box.createDiv({ cls: "k-cals-empty", text: "아직 기록이 없어요." });
    list.forEach((e, i) => {
      const row = box.createDiv({ cls: "k-cals-row" });
      if (editable && list.length > 1) gripButton(box, row, key, i, e);
      if (e.raw != null) {
        row.addClass("is-raw");
        row.createSpan({ cls: "k-cals-row-name", text: e.raw, attr: { "aria-label": "형식이 달라 합계에서 뺐어요" } });
        return;
      }
      const v = viewOf(e, foods);
      row.toggleClass("is-raw", !!v.missing);
      row.createSpan({ cls: "k-cals-row-name", text: v.name });
      if (!editable) row.createSpan({ cls: "k-cals-row-amount", text: `${e.amount}${v.unit}` });
      else {
        amountInput(row, key, i, e, v, (kcal) => {
          kcalEl.setText(`${fmt(kcal)}kcal`);
          sumEl.setText(fmt(totalOf(list, foods) - v.kcal + kcal));
        });
      }
      const kcalEl = row.createSpan({ cls: "k-cals-row-kcal", text: v.missing ? "?" : `${fmt(v.kcal)}kcal` });
      if (!editable) return;
      // 삭제: 잘못 누르지 않게 한 번 더 눌러야 지움
      const del = iconButton(row, "x", `${v.name} 삭제`, () => {
        if (del.hasClass("is-armed")) return void commit(replaceEntry(key, i, e, null));
        del.addClass("is-armed");
        del.setText("삭제");
        setTimeout(() => {
          del.removeClass("is-armed");
          setIcon(del, "x");
        }, 3000);
      });
      del.addClass("k-cals-del");
    });

    if (!editable) return;
    const add = root.createEl("button", { cls: "k-cals-record k-cals-add", text: "+ 추가", attr: { type: "button" } });
    add.addEventListener("click", () => openAdd(add, key, "음식 추가"));
  }

  // 음식 목록 파일을 고치거나 동기화로 들어오면 다시 계산
  const child = new MarkdownRenderChild(root);
  const onFile = (f) => f.path === data.foods && refresh();
  child.registerEvent(plugin.app.vault.on("modify", onFile));
  child.registerEvent(plugin.app.vault.on("create", onFile));
  ctx.addChild(child);

  if (foods) draw(); // 전에 읽은 목록으로 먼저 그림
  else refresh();
}

// ─────────────────────────────── 음식 추가 창
// { foods, recent, onPick, onRegister }  음식을 누르면 기본 양(100g 또는 1개)으로 바로 기록
class FoodModal extends Modal {
  constructor(app, opts) {
    super(app);
    this.opts = opts;
    this.query = "";
  }

  onOpen() {
    this.modalEl.addClass("k-cals-modal");
    this.containerEl.addClass("k-cals-modal-wrap");
    // 모바일: 키보드가 올라오면 남은 높이에 맞춤
    const vv = window.visualViewport;
    if (Platform.isMobile && vv) {
      this.fit = () => this.modalEl.style.setProperty("--k-cals-vh", `${vv.height}px`);
      vv.addEventListener("resize", this.fit);
      this.fit();
    }
    this.showSearch();
  }

  onClose() {
    if (this.fit) window.visualViewport.removeEventListener("resize", this.fit);
    this.contentEl.empty();
  }

  pick(food) {
    this.close();
    this.opts.onPick(food);
  }

  reset(title) {
    this.titleEl.setText(title);
    this.contentEl.empty();
    return this.contentEl;
  }

  field(parent, label, attr, value) {
    const wrap = parent.createEl("label", { cls: "k-cals-field" });
    wrap.createSpan({ cls: "k-cals-label", text: label });
    const input = wrap.createEl("input", { attr: { type: "text", autocomplete: "off", ...attr } });
    input.value = value ?? "";
    return input;
  }

  onEnter(inputs, fn) {
    for (const i of inputs) {
      i.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        fn();
      });
    }
  }

  // ── 1. 검색
  showSearch() {
    const c = this.reset(this.opts.title);
    const { foods, recent } = this.opts;
    const input = c.createEl("input", {
      cls: "k-cals-search",
      attr: { type: "text", placeholder: "음식 검색", "aria-label": "음식 검색", autocomplete: "off", enterkeyhint: "search", role: "combobox", "aria-expanded": "true", "aria-controls": "k-cals-results" },
    });
    input.value = this.query;
    const box = c.createDiv({ cls: "k-cals-results", attr: { id: "k-cals-results", role: "listbox" } });

    const item = (f) => {
      const b = box.createEl("button", { cls: "k-cals-item", attr: { type: "button" } });
      b.createSpan({ cls: "k-cals-item-name", text: f.name });
      b.createSpan({ cls: "k-cals-item-per", text: perText(f) });
      b.addEventListener("click", () => this.pick(f));
    };
    // 키보드로 고른 줄. 포커스는 검색 칸에 두고 표시만 옮김
    let items = [];
    let active = -1;
    const setActive = (i) => {
      active = i;
      items.forEach((b, n) => {
        b.toggleClass("is-active", n === i);
        b.setAttribute("aria-selected", String(n === i));
      });
      if (i < 0) return input.removeAttribute("aria-activedescendant");
      input.setAttribute("aria-activedescendant", items[i].id);
      if (i === 0) box.scrollTop = 0; // 위의 '최근 먹은 음식' 글자까지 보이게
      else items[i].scrollIntoView({ block: "nearest" });
    };
    const list = () => {
      box.empty();
      box.scrollTop = 0;
      const q = (this.query = input.value.trim());
      const found = searchFoods(foods, q);
      if (!q && recent.length) {
        box.createDiv({ cls: "k-cals-group", text: "최근 먹은 음식" });
        recent.forEach(item);
        box.createDiv({ cls: "k-cals-group", text: "전체" });
      }
      found.slice(0, RESULT_LIMIT).forEach(item);
      if (found.length > RESULT_LIMIT) box.createDiv({ cls: "k-cals-more", text: `${found.length - RESULT_LIMIT}개 더 있어요. 이름으로 검색하세요.` });
      if (!foods.some((f) => f.name === q)) registerItem(q, found);
      items = [...box.querySelectorAll(".k-cals-item")];
      items.forEach((b, i) => {
        b.id = `k-cals-item-${i}`;
        b.setAttribute("role", "option");
      });
      setActive(q && found.length ? 0 : -1); // 검색했으면 Enter 로 첫 번째 음식
    };
    const registerItem = (q, found) => {
      if (q && !found.length) box.createDiv({ cls: "k-cals-more", text: "목록에 없는 음식이에요." });
      const reg = box.createEl("button", { cls: "k-cals-item is-new", text: q ? `'${q}' 새로 등록` : "새 음식 등록", attr: { type: "button" } });
      reg.addEventListener("click", () => this.showRegister(q));
    };
    input.addEventListener("input", () => input.value.trim() !== this.query && list());
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return; // 한글 조합 중에는 조합이 끝난 뒤 다시 오는 키만 처리
      if (e.key === "Enter") {
        e.preventDefault();
        items[active]?.click();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length) {
        e.preventDefault();
        // 맨 아래에서 ↓ 는 맨 위로, 맨 위에서 ↑ 는 맨 아래로
        const last = items.length - 1;
        if (e.key === "ArrowDown") setActive(active >= last ? 0 : active + 1);
        else setActive(active <= 0 ? last : active - 1);
      }
    });
    list();
    // 모바일은 최근 음식이 키보드에 가리지 않게 바로 띄우지 않음
    if (!Platform.isMobile) setTimeout(() => input.focus(), 0);
  }

  // ── 2. 새 음식 등록 (CSV 에 추가)
  showRegister(name) {
    const c = this.reset("새 음식 등록");
    const nameEl = this.field(c, "이름", { placeholder: "예: 마늘보쌈" }, name);
    let weight = false;
    const seg = c.createDiv({ cls: "k-cals-seg" });
    const segs = [["수량으로", false], ["그램으로", true]].map(([text, v]) => {
      const b = seg.createEl("button", { text, attr: { type: "button" } });
      b.addEventListener("click", () => {
        weight = v;
        sync();
      });
      return [b, v];
    });
    const unitEl = this.field(c, "단위", { placeholder: "개, 그릇, 인분…" }, "개");
    const kcalEl = this.field(c, "", { inputmode: "decimal", placeholder: "0" });
    const kcalLabel = kcalEl.parentElement.querySelector(".k-cals-label");
    const sync = () => {
      for (const [b, v] of segs) {
        b.toggleClass("is-active", v === weight);
        b.setAttribute("aria-pressed", String(v === weight));
      }
      unitEl.parentElement.toggleClass("is-hidden", weight);
      kcalLabel.setText(weight ? "100g당 kcal" : `1${unitEl.value.trim() || "개"}당 kcal`);
    };
    unitEl.addEventListener("input", sync);
    sync();

    const err = c.createDiv({ cls: "k-cals-error", attr: { role: "alert" } });
    const box = c.createDiv({ cls: "k-cals-buttons" });
    box.createEl("button", { text: "이전", attr: { type: "button" } }).addEventListener("click", () => this.showSearch());
    const ok = box.createEl("button", { cls: "mod-cta", text: "등록하고 추가", attr: { type: "button" } });
    const submit = async () => {
      const n = nameEl.value.trim().replace(/\s+/g, " ");
      const unit = weight ? "g" : unitEl.value.trim();
      const kcalText = kcalEl.value.trim();
      const kcal = kcalText === "0" ? 0 : parseAmount(kcalText);
      if (!n) return err.setText("이름을 입력해주세요.");
      if (n.includes("`")) return err.setText("이름에 ` 는 쓸 수 없어요.");
      if (this.opts.foods.some((f) => f.name === n)) return err.setText("이미 있는 음식이에요.");
      if (!unit) return err.setText("단위를 입력해주세요.");
      if (/[\s\d`]/.test(unit)) return err.setText("단위에 숫자나 띄어쓰기는 쓸 수 없어요.");
      if (kcal == null) return err.setText("kcal를 숫자로 입력해주세요.");
      const food = { name: n, category: CUSTOM_CATEGORY, base: defaultAmount(unit), unit, kcal };
      if (ok.disabled) return;
      ok.disabled = true;
      try {
        await this.opts.onRegister(food);
      } catch (e) {
        console.error("k-cals", e);
        ok.disabled = false;
        return err.setText("음식 목록에 저장하지 못했어요.");
      }
      this.pick(food);
    };
    ok.addEventListener("click", submit);
    this.onEnter([nameEl, unitEl, kcalEl], submit);
    setTimeout(() => (nameEl.value ? kcalEl : nameEl).focus(), 0);
  }
}

module.exports = class KCalsPlugin extends Plugin {
  onload() {
    this.registerMarkdownCodeBlockProcessor("k-cals", (source, el, ctx) => render(this, el, source, ctx));
  }
};

// 테스트용
Object.assign(module.exports, { parseSource, serialize, applyToText, addEntry, replaceEntry, moveEntry, viewOf, totalOf, shorten, withIds, parseFoods, appendFood, searchFoods, recentFoods, newEntry, withAmount, kcalFor, parseAmount, periodOf, weeksFor, render });

// ─────────────────────────────── 기본 음식 목록
// CSV 가 없을 때 이 내용으로 만듭니다. 이후에는 볼트의 CSV 만 읽습니다.
// kcal: 식품의약품안전처 전국통합식품영양성분정보(음식·원재료성 식품·가공식품) 기준. 1회 분량은 어림값.
const DEFAULT_FOODS = `음식,분류,기준량,단위,kcal
쌀밥,밥,1,공기,350
현미밥,밥,1,공기,360
잡곡밥,밥,1,공기,305
김밥,밥,1,줄,320
참치김밥,밥,1,줄,435
소고기김밥,밥,1,줄,450
돈가스김밥,밥,1,줄,645
주먹밥,밥,1,개,135
삼각김밥(대),밥,1,개,300
삼각김밥(소),밥,1,개,180
비빔밥,밥,1,그릇,640
돌솥비빔밥,밥,1,그릇,475
육회비빔밥,밥,1,그릇,805
회덮밥,밥,1,그릇,685
볶음밥,밥,1,접시,640
김치볶음밥,밥,1,접시,550
새우볶음밥,밥,1,접시,635
제육덮밥,밥,1,그릇,950
불고기덮밥,밥,1,그릇,730
오징어덮밥,밥,1,그릇,485
카레라이스,밥,1,접시,520
짜장밥,밥,1,그릇,485
잡채밥,밥,1,그릇,825
오므라이스,밥,1,접시,690
유부초밥,밥,1,개,58
모둠초밥,밥,1,인분,460
연어초밥,밥,1,개,62
누룽지,밥,1,그릇,520
전복죽,밥,1,그릇,445
소고기버섯죽,밥,1,그릇,575
호박죽,밥,1,그릇,350
팥죽,밥,1,그릇,325
물냉면,면,1,그릇,385
비빔냉면,면,1,그릇,540
회냉면,면,1,그릇,740
칼국수,면,1,그릇,540
바지락칼국수,면,1,그릇,575
수제비,면,1,그릇,375
잔치국수,면,1,그릇,310
비빔국수,면,1,그릇,510
콩국수,면,1,그릇,650
막국수,면,1,그릇,800
쫄면,면,1,그릇,710
라면,면,1,그릇,450
계란라면,면,1,그릇,595
짜장면,면,1,그릇,920
짬뽕,면,1,그릇,860
우동,면,1,그릇,570
토마토스파게티,면,1,접시,545
쌀국수,면,1,그릇,465
라볶이,면,1,인분,535
떡국,면,1,그릇,590
떡만두국,면,1,그릇,625
육개장,국·찌개,1,그릇,240
설렁탕,국·찌개,1,그릇,120
곰탕,국·찌개,1,그릇,145
갈비탕,국·찌개,1,그릇,360
삼계탕,국·찌개,1,그릇,910
닭곰탕,국·찌개,1,그릇,330
감자탕,국·찌개,1,인분,175
뼈해장국,국·찌개,1,그릇,710
선지해장국,국·찌개,1,그릇,175
황태해장국,국·찌개,1,그릇,180
추어탕,국·찌개,1,그릇,190
순대국밥,국·찌개,1,그릇,675
돼지국밥,국·찌개,1,그릇,910
소고기국밥,국·찌개,1,그릇,330
콩나물국밥,국·찌개,1,그릇,405
미역국,국·찌개,1,그릇,52
소고기무국,국·찌개,1,그릇,60
된장국,국·찌개,1,그릇,80
콩나물국,국·찌개,1,그릇,24
북어국,국·찌개,1,그릇,110
어묵탕,국·찌개,1,그릇,110
김치찌개,국·찌개,1,인분,245
된장찌개,국·찌개,1,인분,185
순두부찌개,국·찌개,1,인분,170
청국장,국·찌개,1,인분,110
부대찌개,국·찌개,1,인분,400
동태찌개,국·찌개,1,인분,150
곱창전골,국·찌개,1,인분,270
샤브샤브,국·찌개,1,인분,265
마라탕,국·찌개,1,인분,460
삼겹살(생),고기,100,g,392
삼겹살(구운 것),고기,100,g,484
목살(생),고기,100,g,227
항정살(생),고기,100,g,307
갈매기살(생),고기,100,g,190
돼지 앞다리살(생),고기,100,g,161
돼지 안심(생),고기,100,g,123
수육·보쌈,고기,100,g,310
소 등심(생),고기,100,g,309
소 안심(생),고기,100,g,205
차돌박이(생),고기,100,g,484
소갈비(생),고기,100,g,388
닭가슴살(생),고기,100,g,106
닭가슴살(익힌 것),고기,100,g,127
닭다리살(생),고기,100,g,190
오리고기(생),고기,100,g,242
돼지갈비 양념구이,고기,100,g,240
불고기,고기,100,g,170
제육볶음,고기,100,g,195
족발,고기,100,g,233
닭갈비,고기,100,g,186
닭볶음탕,고기,100,g,111
안동찜닭,고기,100,g,91
돼지갈비찜,고기,100,g,194
소갈비찜,고기,100,g,198
곱창구이,고기,100,g,184
닭발,고기,100,g,186
육회,고기,100,g,158
오징어볶음,해산물,100,g,128
낙지볶음,해산물,100,g,91
고등어구이,해산물,100,g,293
갈치구이,해산물,100,g,147
연어(생),해산물,100,g,194
모둠회,해산물,100,g,133
간장게장,해산물,100,g,88
아귀찜,해산물,100,g,78
골뱅이무침,해산물,100,g,109
계란(삶은 것),반찬,1,알,72
계란후라이,반찬,1,개,125
계란말이,반찬,100,g,193
계란찜,반찬,100,g,119
두부,반찬,100,g,100
두부조림,반찬,100,g,142
배추김치,반찬,100,g,38
깍두기,반찬,100,g,33
김치볶음,반찬,100,g,106
멸치볶음,반찬,100,g,276
콩나물무침,반찬,100,g,69
시금치나물,반찬,100,g,69
어묵볶음,반찬,100,g,125
감자볶음,반찬,100,g,100
감자조림,반찬,100,g,114
콩자반,반찬,100,g,271
장조림,반찬,100,g,188
잡채,반찬,100,g,146
도토리묵무침,반찬,100,g,56
소시지볶음,반찬,100,g,236
비엔나소시지,반찬,100,g,305
조미김,반찬,1,봉,24
상추,반찬,100,g,14
김치전,반찬,1,장,200
해물파전,반찬,1,장,255
떡볶이,분식,1,인분,430
순대,분식,1,인분,410
김말이튀김,분식,1,개,98
고구마튀김,분식,1,개,100
고기만두,분식,1,개,73
김치만두,분식,1,개,65
군만두,분식,1,개,82
물만두,분식,1,개,23
핫도그,분식,1,개,340
돈가스,배달·외식,1,인분,560
치즈돈가스,배달·외식,1,인분,755
후라이드치킨,배달·외식,100,g,312
양념치킨,배달·외식,100,g,281
닭강정,배달·외식,100,g,219
피자,배달·외식,1,조각,310
햄버거,배달·외식,1,개,530
치즈버거,배달·외식,1,개,675
불고기버거,배달·외식,1,개,450
감자튀김,배달·외식,100,g,312
탕수육,배달·외식,100,g,225
깐풍기,배달·외식,100,g,190
마파두부,배달·외식,100,g,139
스테이크,배달·외식,100,g,270
햄치즈샌드위치,배달·외식,1,개,425
닭가슴살샐러드,배달·외식,1,접시,110
식빵,빵·간식,1,장,92
베이글,빵·간식,1,개,320
크루아상,빵·간식,1,개,305
소금빵,빵·간식,1,개,280
단팥빵,빵·간식,1,개,270
소보로빵,빵·간식,1,개,275
크림빵,빵·간식,1,개,250
링도넛,빵·간식,1,개,210
생크림케이크,빵·간식,1,조각,235
치즈케이크,빵·간식,1,조각,330
마카롱,빵·간식,1,개,145
호떡,빵·간식,1,개,155
가래떡,빵·간식,100,g,210
송편,빵·간식,1,개,56
약과,빵·간식,1,개,120
바닐라아이스크림,빵·간식,1,개,245
고구마(찐 것),빵·간식,100,g,157
감자(삶은 것),빵·간식,100,g,76
옥수수(찐 것),빵·간식,100,g,135
아몬드,빵·간식,100,g,594
호두,빵·간식,100,g,688
땅콩,빵·간식,100,g,567
사과,과일,1,개,110
바나나,과일,1,개,77
귤,과일,1,개,31
배,과일,1,개,160
복숭아,과일,1,개,98
단감,과일,1,개,91
키위,과일,1,개,53
오렌지,과일,1,개,85
토마토,과일,1,개,34
방울토마토,과일,100,g,25
샤인머스캣,과일,100,g,66
포도,과일,100,g,57
딸기,과일,100,g,34
수박,과일,100,g,31
참외,과일,100,g,40
블루베리,과일,100,g,48
아메리카노,음료,1,잔,7
카페라떼,음료,1,잔,145
바닐라라떼,음료,1,잔,265
카페모카,음료,1,잔,260
녹차라떼,음료,1,잔,175
핫초코,음료,1,잔,315
레몬에이드,음료,1,잔,120
우유,음료,100,ml,67
오렌지주스,음료,100,ml,45
사이다,음료,100,ml,45
식혜,음료,100,ml,87
콜라,음료,1,캔,152
소주(병),술,1,병,408
소주(잔),술,1,잔,57
맥주(500ml),술,1,잔,236
와인,술,1,잔,120
막걸리(병),술,1,병,320
`;

const { Plugin, MarkdownRenderChild, Modal, Notice, Platform, TFile, setIcon, normalizePath } = require("obsidian");

// ─────────────────────────────── 상수
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const DOW_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const FOODS_PATH = "resource/k-cals/foods.csv";
const OLD_FOODS_PATH = "k-cals/foods.csv"; // 0.13 까지의 기본 위치
const CUSTOM_CATEGORY = "직접 추가";
const RECENT_LIMIT = 8;
const RESULT_LIMIT = 60;
const STEP_SAVE_MS = 600; // 화살표를 마지막으로 누르고 저장하기까지
const GOAL_SAVE_MS = 250; // 목표 칸을 벗어나고 저장하기까지. 바로 다시 그리면 그때 누르던 버튼의 클릭이 사라짐

// ─────────────────────────────── 날짜·숫자 유틸
// ▼ shared/dates.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 날짜는 "2026-12-01" 글자로 다룸. 글자 순서가 곧 날짜 순서
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m: 0-based
const dateKey = (d) => keyOf(d.getFullYear(), d.getMonth(), d.getDate());
const todayKey = () => dateKey(new Date());
// ▲ shared/dates.js

function validDate(y, m, d) {
  const dt = new Date(y, m, d);
  return dt.getFullYear() === y && dt.getMonth() === m && dt.getDate() === d;
}
const WAVE_MS = 5000; // 합계 숫자의 물결 한 주기 (styles.css 의 애니메이션 시간과 같게)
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
// 기록마다 고치는 칼로리·단백질: "320", "1,500", "6.5", "0" → 숫자. 숫자가 아니면 null
function parseValue(text) {
  const t = String(text).trim();
  if (/^\d{1,3}(,\d{3})+$/.test(t)) return +t.replace(/,/g, "");
  return /^0+$/.test(t) ? 0 : parseAmount(t);
}
const round1 = (n) => Math.round(n * 10) / 10;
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
const proteinFor = (food, amount) => (food?.protein == null ? null : tidy((amount / food.base) * food.protein));
// 추가할 때 바로 들어가는 양
const defaultAmount = (unit) => (isWeight(unit) ? 100 : 1);
const newEntry = (f) => {
  const amount = defaultAmount(f.unit);
  if (f.id != null) return { id: f.id, amount };
  return { name: f.name, amount, unit: f.unit, kcal: kcalFor(f, amount) };
};
// 기록을 화면에 보여줄 값으로. 이름·단위·kcal·단백질은 음식 목록에서 찾아 계산. protein 이 null 이면 모르는 값
function viewOf(entry, foods) {
  if (entry.raw != null) return { name: entry.raw, unit: "", kcal: 0, protein: 0 };
  if (entry.id == null) {
    // 예전 형식
    const f = foods.find((x) => x.name === entry.name && x.unit === entry.unit);
    return { name: entry.name, unit: entry.unit, kcal: entry.kcal, protein: proteinFor(f, entry.amount) };
  }
  const f = foods.find((x) => x.id === entry.id);
  if (!f) return { name: `목록에 없는 음식 (id ${entry.id})`, unit: "", kcal: entry.kcal ?? 0, protein: entry.protein ?? null, missing: true };
  return { name: f.name, unit: f.unit, kcal: entry.kcal ?? kcalFor(f, entry.amount), protein: entry.protein ?? proteinFor(f, entry.amount) };
}
// 기록의 칼로리나 단백질(field)만 따로 고침. value 가 null 이거나 음식 목록의 값과 같으면 목록 값을 따름
function withValue(entry, field, value, foods) {
  let next = { ...entry };
  if (entry.id == null) {
    // 예전 형식은 음식 목록에 있으면 id 로 바꿈. 없으면 kcal 만 고칠 수 있음
    const f = foods.find((x) => x.id != null && x.name === entry.name && x.unit === entry.unit);
    if (!f) return field === "kcal" && value != null ? { ...entry, kcal: value } : entry;
    next = { id: f.id, amount: entry.amount };
    if (entry.kcal !== kcalFor(f, entry.amount)) next.kcal = entry.kcal;
  }
  delete next[field];
  const listed = viewOf({ id: next.id, amount: next.amount }, foods)[field];
  if (value != null && (listed == null || value !== round1(listed))) next[field] = value;
  return next;
}
// 여러 기록의 합. unknown: 단백질을 모르는 음식이 있어 실제 단백질은 더 많을 수 있음
const sumViews = (views) => ({
  kcal: views.reduce((s, v) => s + v.kcal, 0),
  protein: tidy(views.reduce((s, v) => s + (v.protein ?? 0), 0)),
  unknown: views.some((v) => v.protein == null),
});
const totalOf = (list, foods) => sumViews((list ?? []).map((e) => viewOf(e, foods)));
// "(단 22g)". 모르면 "(단 ?)", 모르는 음식을 뺀 합계면 "(단 22g+)"
const proteinText = (v) => `(단 ${v.protein == null ? "?" : `${fmt(v.protein)}g${v.unknown ? "+" : ""}`})`;
// 칼로리 중 단백질이 차지하는 비율 (단백질 1g = 4kcal). 모르거나 0kcal 이면 빈칸
const proteinShare = (v) => (v.protein == null || !(v.kcal > 0) ? "" : `${Math.round((v.protein * 4 * 100) / v.kcal)}%`);
const amountsText = (v) => `${fmt(v.kcal)}kcal ${proteinText(v)}`;
// 하루 목록의 글자 조각들. 좁은 화면에서는 "wide" 조각을 숨겨 한 줄로 보임: 300kcal (단 10g) → 300(10)
const wideText = (parent, text) => parent.createSpan({ cls: "k-cals-wide", text });
function proteinSpans(parent, v) {
  wideText(parent, "kcal ");
  parent.createSpan({ text: "(" });
  wideText(parent, "단 ");
  parent.createSpan({ text: v.protein == null ? "?" : fmt(v.protein) });
  if (v.protein != null) wideText(parent, "g");
  parent.createSpan({ text: ")" });
}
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
  if (entry.id != null) {
    // 따로 고친 값도 양에 맞춰 늘리거나 줄임
    const next = { ...entry, amount };
    if (entry.kcal != null) next.kcal = Math.round((entry.kcal / entry.amount) * amount);
    if (entry.protein != null) next.protein = round1((entry.protein / entry.amount) * amount);
    return next;
  }
  const f = foods.find((x) => x.name === entry.name && x.unit === entry.unit);
  const base = f && kcalFor(f, entry.amount) === entry.kcal ? f : { base: entry.amount, kcal: entry.kcal };
  return { ...entry, amount, kcal: kcalFor(base, amount) };
}

// ─────────────────────────────── 블록 읽기·쓰기
//   foods: resource/k-cals/foods.csv  ← 음식 목록 CSV (없으면 기본 위치)
//   week-start: 일
//   goal: 1500-2000            ← 하루 목표 칼로리. 2000 은 최대만, 1500- 는 최소만 (없으면 색을 칠하지 않음)
//   protein: 60                ← 하루 최소 단백질량(g)
//   2026-12-24: 33 1, 84 200    ← 음식 목록의 id 와 수량
//   2026-12-24: 9 1 320(10)     ← 이 기록만 320kcal, 단백질 10g. 하나만 고치면 "9 1 320" 또는 "9 1 (10)"
//   2026-12-23:                 ← 예전 형식도 읽음. 모두 id 로 바뀌면 한 줄로 저장
//     물냉면 1그릇 385kcal
const DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})\s*:(.*)$/;
const ID_ENTRY_RE = /^([1-9]\d*)\s+(\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?\s*(?:\(\s*(\d+(?:\.\d+)?)\s*\))?$/;
const ENTRY_RE = /^(.+)\s+(\d+(?:\.\d+)?)\s*([^\s\d]\S*)\s+(\d+(?:\.\d+)?)\s*kcal$/i;

// 형식이 다른 글도 버리지 않고 raw 로 보관
function parseEntry(text) {
  const s = ID_ENTRY_RE.exec(text);
  if (s && +s[2] > 0) {
    const entry = { id: +s[1], amount: +s[2] };
    if (s[3] != null) entry.kcal = +s[3];
    if (s[4] != null) entry.protein = +s[4];
    return entry;
  }
  const e = ENTRY_RE.exec(text);
  if (e && +e[2] > 0) return { name: e[1].trim(), amount: +e[2], unit: e[3], kcal: +e[4] };
  return { raw: text };
}

function parseSource(source) {
  // head: 날짜보다 위에 있는 줄 (설정·주석). 그대로 다시 씀
  const data = { head: [], days: new Map(), foods: FOODS_PATH, weekStart: 1, goal: { min: null, max: null, protein: null } };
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
      Object.assign(data.goal, goal);
      data.head.push(line);
      continue;
    }
    const pg = /^protein\s*:\s*([\d,]+)\s*g?$/i.exec(line);
    if (pg && parseGoal(pg[1]) != null) {
      data.goal.protein = parseGoal(pg[1]);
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

const adjustText = (e) => (e.kcal == null && e.protein == null ? "" : ` ${e.kcal ?? ""}${e.protein == null ? "" : `(${e.protein})`}`);
const entryLine = (e) => e.raw ?? (e.id != null ? `${e.id} ${e.amount}${adjustText(e)}` : `${e.name} ${e.amount}${e.unit} ${e.kcal}kcal`);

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

// ▼ shared/note-block.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 노트 안의 lang 블록 위치들: { start: 여는 줄, end: 닫는 줄 }
function findBlocks(lines, lang) {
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
    if (o) open = { fence: o[1], start: i, mine: o[2].toLowerCase() === lang };
  });
  return out;
}

// lineStart 줄에서 여는 블록의 내용을 edit(내용) 이 돌려준 글로 바꾼 노트. 줄이 밀렸어도 블록이 하나뿐이면 그것으로 봄
// 블록을 못 찾거나 edit 이 null 을 돌려주면 null
function editBlock(text, lang, lineStart, edit) {
  const lines = text.split("\n");
  const blocks = findBlocks(lines, lang);
  const b = blocks.find((x) => x.start === lineStart) ?? (blocks.length === 1 ? blocks[0] : null);
  if (!b) return null;
  const body = edit(lines.slice(b.start + 1, b.end).join("\n"));
  if (body == null) return null;
  lines.splice(b.start + 1, b.end - b.start - 1, ...(body ? body.split("\n") : []));
  return lines.join("\n");
}
// ▲ shared/note-block.js

// 노트의 지금 내용에 change(data) 를 적용한 새 글. 블록을 못 찾거나 change 가 false 면 null
// 화면이 아니라 파일의 최신 내용을 고치므로, 그사이 동기화된 기록을 덮어쓰지 않음
function applyToText(text, lineStart, change) {
  return editBlock(text, "k-cals", lineStart, (source) => {
    const data = parseSource(source);
    return change(data) === false ? null : serialize(data);
  });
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

// null 인 목표는 지움
const setGoal = (goal) => (data) => {
  data.goal = goal;
  data.head = data.head.filter((line) => !/^(goal|protein)\s*:/i.test(line));
  if (goal.min != null || goal.max != null) data.head.push(`goal: ${goal.min != null ? `${goal.min}-` : ""}${goal.max ?? ""}`);
  if (goal.protein != null) data.head.push(`protein: ${goal.protein}`);
};

// ─────────────────────────────── 음식 CSV
// ▼ shared/csv.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// CSV 를 줄마다 칸의 배열로. 칸 앞뒤 공백과 빈 줄은 버림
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
// ▲ shared/csv.js

const COLUMNS = { name: ["음식", "이름", "음식명"], category: ["분류"], base: ["기준량"], unit: ["단위"], kcal: ["kcal", "칼로리"], protein: ["단백질(g)", "단백질", "단백질(gram)", "protein"] };
const COLUMN_ORDER = ["name", "category", "base", "unit", "kcal", "protein"];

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

const rowsToCsv = (text, rows, delim) => {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return bom + rows.map((r) => r.map((v) => quoteField(v, delim)).join(delim) + eol).join("");
};

// 단백질 열이 없던 예전 CSV 에 열을 덧붙임. 기본 목록과 이름·기준량·단위가 같은 음식만 값을 채우고 나머지는 빈칸
// 이미 열이 있으면 그대로 돌려줌 (비워 둔 값을 다시 채우지 않게)
function withProtein(text) {
  const { delim, col, hasHeader, width } = csvLayout(text);
  const rows = parseCsv(text.replace(/^\uFEFF/, ""), delim);
  const at = hasHeader ? width : COLUMN_ORDER.indexOf("protein");
  if (!rows.length || (hasHeader ? col.protein >= 0 : rows.some((r) => r.length > at))) return text;
  const defaults = new Map(parseFoods(DEFAULT_FOODS).map((f) => [`${f.name}/${f.base}/${f.unit}`, f.protein]));
  rows.forEach((r, i) => {
    while (r.length < at) r.push("");
    const key = `${r[col.name]}/${+(r[col.base] || 1)}/${(r[col.unit] ?? "").replace(/\s+/g, "") || "개"}`;
    r.splice(at, 0, hasHeader && i === 0 ? COLUMNS.protein[0] : String(defaults.get(key) ?? ""));
  });
  return rowsToCsv(text, rows, delim);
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
  return changed ? rowsToCsv(text, [head, ...rows], delim) : text;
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
    // 비었으면 모르는 값(null). 0kcal 음식은 단백질도 없음
    const p = get("protein") === "" ? NaN : +get("protein").replace(/g$/i, "");
    const protein = p >= 0 ? p : kcal === 0 ? 0 : null;
    foods.push({ id: col.id >= 0 ? idOf(r[col.id]) : null, name, category: get("category"), base, unit, kcal, protein });
  }
  return foods;
}

const prepareCsv = (text) => withIds(withProtein(text));

// CSV 끝에 음식 한 줄 추가 (열 순서·구분자·줄바꿈은 파일에 맞춤). 새 id 를 food.id 에 넣음
// minId: 기록에 남아 있는 가장 큰 id. 목록에서 지운 음식의 id 를 다시 쓰지 않게
function appendFood(source, food, minId = 0) {
  const text = prepareCsv(source);
  food.id = parseFoods(text).reduce((m, f) => Math.max(m, f.id), minId) + 1;
  const { delim, col, width } = csvLayout(text);
  const row = Array(width).fill("");
  for (const key of ["id", ...COLUMN_ORDER]) if (col[key] >= 0) row[col[key]] = quoteField(String(food[key] ?? ""), delim);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return text + (text && !text.endsWith("\n") ? eol : "") + row.join(delim) + eol;
}

// path 의 음식 파일. 기본 위치가 바뀌었으므로, 새 위치와 예전 위치 중 한쪽을 찾다가 없으면 다른 쪽을 봄
function findFoods(app, path) {
  const other = path === FOODS_PATH ? OLD_FOODS_PATH : path === OLD_FOODS_PATH ? FOODS_PATH : null;
  const found = app.vault.getAbstractFileByPath(path);
  return found ?? (other && app.vault.getAbstractFileByPath(other)) ?? null;
}
// ▼ shared/make-folder.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// path 파일이 들어갈 폴더를 만듦
async function makeFolder(app, path) {
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (!(await app.vault.adapter.exists(dir))) await app.vault.createFolder(dir);
  }
}
// ▲ shared/make-folder.js

// 예전 기본 위치에 있는 음식 파일을 새 위치로 옮김. 새 위치에 이미 있으면 건드리지 않음
async function moveOldFoods(app) {
  const old = app.vault.getAbstractFileByPath(OLD_FOODS_PATH);
  if (!(old instanceof TFile) || (await app.vault.adapter.exists(FOODS_PATH))) return;
  await makeFolder(app, FOODS_PATH);
  await app.fileManager.renameFile(old, FOODS_PATH);
  // 비어 있으면 예전 폴더도 지움 (다른 파일이 있으면 그대로 둠)
  const dir = OLD_FOODS_PATH.split("/")[0];
  const left = await app.vault.adapter.list(dir);
  if (!left.files.length && !left.folders.length) await app.vault.adapter.rmdir(dir, false);
}

// 음식 파일. 없으면 기본 목록으로 만들고, 있으면 빠진 id 와 단백질 열만 채움
async function foodsFile(app, path, hasIds) {
  const found = findFoods(app, path);
  if (found instanceof TFile) {
    const text = await app.vault.read(found);
    if (prepareCsv(text) !== text) await app.vault.process(found, prepareCsv);
    return found;
  }
  if (found || (await app.vault.adapter.exists(path))) throw new Error(`${path} 파일을 읽을 수 없어요.`);
  // 기록에 id 가 있는데 목록이 없으면 아직 동기화되지 않은 것. 새로 만들면 id 가 어긋날 수 있음
  if (hasIds) throw new Error(`${path} 파일이 없어요. 동기화가 끝났는지 확인해주세요.`);
  await makeFolder(app, path);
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
      out.set(v.name, food ?? { name: e.name, category: "", base, unit: e.unit, kcal: withAmount(e, base, []).kcal, protein: null });
      if (out.size >= RECENT_LIMIT) return [...out.values()];
    }
  }
  return [...out.values()];
}

const perText = (f) => `${f.base}${f.unit} ${amountsText(f)}`;

// ─────────────────────────────── 기간 (한 열 = 한 주, 한 줄 = 요일)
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

// ▼ shared/ghost-field.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// obsidian 의 setIcon 을 씀. 모양은 ghost-field.css
// ─────────────────────────────── 숫자 입력칸
// 글자처럼 보이다가 마우스를 올리거나 입력할 때만 배경이 생기는 칸. 폭은 글자 수에 맞춰 바뀜
// 최소 폭은 한 글자, placeholder 가 있으면 placeholder 의 폭 (ghost-field.css)
// 폭 때문에 <input> 대신 contenteditable 을 쓰고, value·select() 를 붙여 <input> 처럼 다룸
// Enter 는 칸을 벗어나고, Esc 는 onCancel 뒤에 벗어남
//   clearable: 마우스를 올리거나 입력할 때 오른쪽에 x 를 보일지. 누르면 onClear
//   cls: 칸과 x 를 감싼 상자에 붙일 클래스
const GHOST_MAX = 8; // 숫자 입력칸에 넣을 수 있는 글자 수
function ghostField(parent, { cls, label, value, placeholder, integer, clearable = false, onCancel, onClear }) {
  const box = parent.createSpan({ cls: `rotein-ghost-box${cls ? ` ${cls}` : ""}`, attr: { "data-placeholder": placeholder ?? "" } });
  const el = box.createSpan({
    cls: "rotein-ghost",
    attr: {
      contenteditable: "plaintext-only",
      role: "textbox",
      tabindex: "0",
      inputmode: integer ? "numeric" : "decimal",
      enterkeyhint: "done",
      autocapitalize: "off",
      spellcheck: "false",
      "aria-label": label,
      "data-placeholder": placeholder ?? "\u200b", // 비어도 높이와 줄 맞춤이 유지되게
    },
  });
  const selection = () => el.ownerDocument.getSelection();
  const selectText = (toEnd) => {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    if (toEnd) range.collapse(false);
    selection().removeAllRanges();
    selection().addRange(range);
  };
  const isFocused = () => el.ownerDocument.activeElement === el;
  Object.defineProperty(el, "value", {
    get: () => el.textContent.replace(/\s+/g, " ").trim(),
    set: (v) => {
      el.textContent = v ?? "";
      if (isFocused()) selectText(true);
    },
  });
  el.select = () => selectText(false);
  el.value = value;

  // 길게 붙여넣어도 줄이 깨지지 않게
  el.addEventListener("beforeinput", (ev) => {
    if (!ev.inputType.startsWith("insert") || ev.isComposing) return;
    const text = ev.data ?? ev.dataTransfer?.getData("text/plain") ?? "";
    if (/^insert(LineBreak|Paragraph)$/.test(ev.inputType) || el.textContent.length - selection().toString().length + text.length > GHOST_MAX) ev.preventDefault();
  });
  el.addEventListener("input", (ev) => {
    if (ev.isComposing) return;
    if (!el.value) el.replaceChildren(); // 지운 뒤 남는 <br> 을 없애 placeholder 가 보이게
    else if (/[\r\n]/.test(el.textContent)) el.value = el.value;
  });
  el.addEventListener("keydown", (ev) => {
    if (ev.isComposing || (ev.key !== "Enter" && ev.key !== "Escape")) return;
    ev.preventDefault();
    if (ev.key === "Escape") onCancel?.();
    el.blur();
  });
  // 처음 누르면 전체 선택. 누를 때 커서가 놓이면서 선택이 풀리므로 뗀 뒤에 다시 선택
  let entering = false;
  el.addEventListener("pointerdown", () => (entering = !isFocused()));
  el.addEventListener("focus", () => el.select());
  el.addEventListener("click", () => {
    if (entering && selection().isCollapsed) el.select();
    entering = false;
  });
  el.addEventListener("blur", () => {
    if (el.contains(selection().anchorNode)) selection().removeAllRanges(); // 벗어난 뒤 선택 표시가 남지 않게
  });

  if (clearable) {
    box.addClass("is-clearable");
    // 키보드로는 칸을 비우면 되므로 탭 순서에서 뺌
    const clear = box.createEl("button", { cls: "rotein-ghost-clear clickable-icon", attr: { "aria-label": `${label} 지우기`, type: "button", tabindex: "-1" } });
    setIcon(clear, "x");
    clear.addEventListener("pointerdown", (ev) => ev.preventDefault()); // 입력 중이던 포커스를 뺏지 않게
    clear.addEventListener("mousedown", (ev) => ev.preventDefault());
    clear.addEventListener("click", () => onClear?.());
  }
  return el;
}
// ▲ shared/ghost-field.js

// ─────────────────────────────── 화면
// `${path}:${lineStart}` → { year, weeks, day, scroll, edit, savedAt }. 저장 후 다시 그려져도 보던 화면 유지
// edit: 입력 중인 칸 { key, index, field, value }. 다른 칸을 저장하느라 다시 그려져도 이어서 입력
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
  for (const t of ["keydown", "keypress", "keyup", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"]) {
    root.addEventListener(t, (e) => e.target.closest?.(".rotein-ghost") && e.stopPropagation());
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

  // 하루 목표: 칼로리 최소 ~ 최대, 최소 단백질. Enter 나 칸을 모두 벗어나면 저장, 비운 쪽은 제한 없음
  function goalInput(head) {
    const wrap = head.createDiv({ cls: "k-cals-goal", attr: { role: "group", "aria-label": "하루 목표" } });
    wrap.createSpan({ text: "목표" });
    const saved = data.goal;
    const field = (value, placeholder, label) => ghostField(wrap, { label, value, placeholder, integer: true, onCancel: () => reset() });
    const minEl = field(saved.min, "최소", "하루 목표 최소 칼로리 (kcal)");
    wrap.createSpan({ text: "~" });
    const maxEl = field(saved.max, "최대", "하루 목표 최대 칼로리 (kcal)");
    wrap.createSpan({ cls: "k-cals-goal-protein", text: "단백질" });
    const proteinEl = field(saved.protein, "최소", "하루 최소 단백질량 (g)");
    wrap.createSpan({ text: "g" });
    const inputs = [[minEl, "min"], [maxEl, "max"], [proteinEl, "protein"]];
    const reset = () => {
      for (const [el, key] of inputs) el.value = saved[key] ?? "";
    };
    const isValid = (input) => !input.value.trim() || parseGoal(input.value) != null;
    for (const [input] of inputs) {
      input.addEventListener("focus", () => {
        state.edit = { key: "goal" }; // 입력하는 동안 음식 목록이 바뀌어도 다시 그리지 않게
      });
      input.addEventListener("input", () => input.toggleClass("is-invalid", !isValid(input)));
      input.addEventListener("blur", () => {
        setTimeout(() => {
          if (document.hasFocus() && wrap.contains(document.activeElement)) return; // 옆 칸으로 옮겨 이어서 입력
          if (state.edit?.key === "goal") state.edit = null;
          if (!input.isConnected) return; // 입력 중에 다시 그려져 사라진 칸
          for (const [el, key] of inputs) if (!isValid(el)) el.value = saved[key] ?? "";
          let goal = Object.fromEntries(inputs.map(([el, key]) => [key, parseGoal(el.value)]));
          if (goal.min != null && goal.max != null && goal.min > goal.max) {
            new Notice("목표 최소값이 최대값보다 커서 저장하지 않았어요.");
            reset();
            goal = saved;
          }
          for (const [el] of inputs) el.removeClass("is-invalid");
          if (inputs.some(([, key]) => goal[key] !== data.goal[key])) setTimeout(() => commit(setGoal(goal)), GOAL_SAVE_MS);
        }, 0);
      });
    }
  }

  // 헤더 오른쪽: 목표와 기록 버튼. day 가 있으면 그 날짜에, 없으면 오늘 날짜에 기록
  function headerActions(head, day) {
    if (!editable) return;
    goalInput(head);
    const [, m, d] = day?.split("-").map(Number) ?? [];
    const when = day ? `${m}월 ${d}일` : "오늘";
    const rec = head.createEl("button", { cls: "k-cals-record", text: "+ 기록", attr: { type: "button", "aria-label": `${when} 먹은 음식 기록` } });
    rec.addEventListener("click", () =>
      // 오늘 날짜는 누를 때 계산 (자정을 넘겨 열려 있던 노트)
      openAdd(rec, day ?? dateKey(new Date()), `${when} 먹은 음식`, (e) => {
        if (day) return; // 목록에 바로 보임
        const v = viewOf(e, foods);
        new Notice(`${v.name} ${e.amount}${v.unit} · ${amountsText(v)} 기록했어요.`);
      })
    );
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
    headerActions(head);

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
        const sum = totalOf(list, foods);
        const total = sum.kcal;
        const missing = !!list?.some((e) => viewOf(e, foods).missing);
        const kcal = !list?.length ? "" : missing && !total ? "?" : fmt(total); // 기록이 없으면 빈칸
        if (!inPeriod(d)) {
          col.createDiv({ cls: "k-cals-cell is-outside" });
          continue;
        }
        // 지난 날만 목표와 비교 (오늘은 아직 더 먹을 수 있음). 목록에 없는 음식이 있거나 단백질을 모르면 실제 합계는 더 크므로,
        // 확실히 벗어난 것만 빨강, 확실히 지킨 것만 초록
        const { min, max, protein } = data.goal;
        const judged = (min != null || max != null || protein != null) && !!kcal && k < today;
        const over = judged && max != null && total > max;
        const under = judged && !missing && min != null && total < min;
        const lacking = judged && protein != null && Math.round(sum.protein) < protein; // 화면에 보이는 반올림한 값으로 비교
        const short = lacking && !sum.unknown;
        const off = over || under || short;
        const within = judged && !missing && !off && !lacking;
        const verdict = [over && "목표 초과", under && "목표 미달", short && "단백질 부족", within && "목표 달성"].filter(Boolean);
        // 날짜는 툴팁으로 (Obsidian 은 aria-label 을 툴팁으로 보여줌)
        const date = `${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW_NAMES[d.getDay()]})`;
        const cell = col.createDiv({
          cls: "k-cals-cell",
          text: kcal,
          attr: { role: "button", tabindex: "0", "aria-label": `${date}${kcal ? ` · ${kcal}kcal ${proteinText(sum)}` : ""}${verdict.map((t) => ` · ${t}`).join("")}${missing ? " · 목록에 없는 음식 있음" : ""}` },
        });
        cell.toggleClass("is-today", k === today);
        cell.toggleClass("is-empty", !kcal);
        cell.toggleClass("is-off", off);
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
    const file = prepare ? await foodsFile(plugin.app, data.foods, hasIds) : findFoods(plugin.app, data.foods);
    foods = file instanceof TFile ? parseFoods(withProtein(await vault.read(file))) : [];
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

  // 목록의 수량 칸. 입력하는 동안 kcal·단백질을 미리 보여주고, Enter 나 칸을 벗어나면 저장
  function amountInput(row, key, i, e, v, onPreview) {
    const wrap = row.createDiv({ cls: "k-cals-row-amount" });
    const box = wrap.createDiv({ cls: "rotein-stepper" });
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
        const ed = state.edit; // 이 수량 칸을 입력하던 중이면 이어서 쓸 값도 맞춤
        if (ed?.key === key && ed.index === i && ed.field === "amount") ed.value = input.value;
        sync();
      });
      b.addEventListener("pointerdown", (ev) => ev.preventDefault()); // 입력 중이던 포커스를 뺏지 않게
      b.addEventListener("mousedown", (ev) => ev.preventDefault());
      return b;
    };
    const dec = arrow("chevron-left", `${v.name} ${by}${v.unit} 줄이기`, -by);
    const pending = state.step?.key === key && state.step.index === i ? state.step.amount : null;
    const input = ghostField(box, {
      label: `${v.name} ${isWeight(v.unit) ? "양" : "수량"}`,
      value: String(pending ?? e.amount),
      onCancel: () => {
        if (state.step) clearTimeout(state.step.timer);
        state.step = null;
        input.value = String(e.amount);
      },
    });
    arrow("chevron-right", `${v.name} ${by}${v.unit} 늘리기`, by);
    wrap.createSpan({ cls: "k-cals-unit", text: v.unit });
    const sync = () => {
      const n = parseAmount(input.value);
      input.toggleClass("is-invalid", n == null);
      dec.disabled = (n ?? e.amount) <= by;
      onPreview(n == null || n === e.amount ? v : viewOf(withAmount(e, n, foods), foods));
    };
    if (pending != null) queueMicrotask(sync); // 줄을 다 그린 뒤
    else dec.disabled = e.amount <= by;
    input.addEventListener("focus", () => {
      state.edit = { key, index: i, field: "amount", value: input.value };
    });
    input.addEventListener("input", () => {
      state.edit = { key, index: i, field: "amount", value: input.value };
      sync();
    });
    input.addEventListener("blur", () => {
      // 다시 그려지면서 사라진 칸이면 새 칸에서 이어서 입력하므로 저장하지 않음
      setTimeout(() => {
        if (!input.isConnected && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) return;
        if (state.edit?.key === key && state.edit.index === i && state.edit.field === "amount") state.edit = null;
        const n = parseAmount(input.value);
        if (n != null && n !== e.amount) return void commit(replaceEntry(key, i, e, withAmount(e, n, foods)));
        input.value = String(e.amount);
        sync();
      }, 0);
    });
    // 다른 칸을 저장해서 다시 그려진 경우: 입력하던 칸과 값을 되살림
    const ed = state.edit;
    if (ed?.key === key && ed.index === i && ed.field === "amount" && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) {
      const value = ed.value;
      setTimeout(() => {
        if (!input.isConnected) return;
        input.focus();
        if (value === input.value) return;
        input.value = value;
        state.edit = { key, index: i, field: "amount", value };
        sync();
      }, 0);
    }
  }

  // 목록의 칼로리·단백질 칸 (field: "kcal" | "protein"). 이 기록의 값만 고치고, 비우면 음식 목록의 값으로 돌아감
  // 돌려주는 함수는 수량을 고치는 동안 미리보기 값을 보여줌
  function valueInput(parent, key, i, e, v, field, onPreview) {
    const show = (n) => (n == null ? "" : field === "kcal" ? fmt(n) : String(round1(n)));
    const label = `${v.name} ${field === "kcal" ? "칼로리 (kcal)" : "단백질 (g)"}`;
    const adjusted = e.id != null && e[field] != null;
    let shown = show(v[field]);
    let dirty = false; // 직접 입력했는지. 아니면 수량에 따라 값이 바뀌어도 그대로 따라감
    const input = ghostField(parent, {
      cls: `is-${field}`,
      label: adjusted ? `${label} · 고친 값 (비우면 원래대로)` : label,
      value: shown,
      placeholder: "?",
      clearable: adjusted, // 고친 값이 있을 때만
      onCancel: () => reset(),
      onClear: () => {
        dirty = false;
        if (state.edit?.key === key && state.edit.index === i && state.edit.field === field) state.edit = null;
        save(null);
      },
    });
    const remember = () => (state.edit = { key, index: i, field, value: input.value, dirty });
    const sync = () => {
      const n = parseValue(input.value);
      input.toggleClass("is-invalid", n == null && !!input.value.trim());
      if (n != null) onPreview({ [field]: n });
    };
    input.addEventListener("focus", () => {
      remember();
    });
    input.addEventListener("input", () => {
      dirty = true;
      remember();
      sync();
    });
    const reset = () => {
      dirty = false;
      input.value = shown;
      input.removeClass("is-invalid");
      onPreview(null);
    };
    // value 가 null 이면 고친 값을 없앰
    const save = (value) => {
      // 화살표로 바꾸고 아직 저장하지 않은 수량이 있으면 함께 저장
      const step = state.step?.key === key && state.step.index === i ? state.step : null;
      if (step) {
        clearTimeout(step.timer);
        state.step = null;
      }
      const now = step ? withAmount(e, step.amount, foods) : e;
      commit(replaceEntry(key, i, e, withValue(now, field, value, foods)));
    };
    input.addEventListener("blur", () => {
      setTimeout(() => {
        if (!input.isConnected && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) return; // 새 칸에서 이어서 입력
        if (state.edit?.key === key && state.edit.index === i && state.edit.field === field) state.edit = null;
        const text = input.value.trim();
        const n = parseValue(text);
        if (!dirty || text === shown || (text && n == null)) return reset();
        save(n == null ? null : field === "kcal" ? Math.round(n) : round1(n));
      }, 0);
    });
    // 다른 칸을 저장해서 다시 그려진 경우: 입력하던 칸으로 돌아감. 고치던 값은 되살림
    const ed = state.edit;
    if (ed?.key === key && ed.index === i && ed.field === field && Date.now() - (state.savedAt ?? 0) < REDRAW_MS) {
      setTimeout(() => {
        if (!input.isConnected) return;
        input.focus();
        if (!ed.dirty) return;
        input.value = ed.value;
        dirty = true;
        remember();
        sync();
      }, 0);
    }
    return (view) => {
      shown = show(view[field]);
      if (!dirty) input.value = shown;
    };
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
    headerActions(head, key);

    const sum = root.createDiv({ cls: "k-cals-total" });
    // 합계 숫자와, 바로 아래에 목표까지 남은 양 (모자라면 -, 넘으면 +). 목표가 없으면 합계만
    // 목표 안이면 초록, 최대를 넘으면 빨강. sure: 합계가 확실한지 (기록이 없거나 목록에 없는 음식이 있으면 초록으로 하지 않음)
    const totalNum = (cls, label, min, max) => {
      const goal = max ?? min;
      const wrap = sum.createSpan({ cls: `k-cals-total-box${cls}` });
      const num = wrap.createSpan({ cls: "k-cals-total-num", attr: label ? { "aria-label": label } : {} });
      const left = goal == null ? null : wrap.createSpan({ cls: "k-cals-total-left" });
      if (left) {
        num.addClass("is-water");
        num.style.setProperty("--k-cals-wave-delay", `${-(Date.now() % WAVE_MS)}ms`); // 저장하고 다시 그려도 물결이 이어지게
      }
      return (value, sure, suffix = "") => {
        const text = `${fmt(value)}${suffix}`;
        num.setText(text);
        if (!left) return;
        const shown = Math.round(value);
        const over = shown - goal;
        const isOver = max != null && shown > max;
        // 목표 대비 먹은 양만큼 숫자 안에 물이 참 (모양은 styles.css).
        // 넘으면 다 찬 숫자 위로, 넘은 만큼 색 물이 같은 비율로 다시 참: 최대를 넘으면 빨강, 최소만 있으면 초록. 두 배부터는 가득 찬 채로 둠
        const fill = goal > 0 ? Math.min((over > 0 ? over : shown) / goal, 1) : 1;
        num.setAttribute("data-text", text);
        num.style.setProperty("--k-cals-fill", String(fill));
        num.toggleClass("is-full", fill === 1);
        num.toggleClass("is-dry", fill <= 0);
        num.toggleClass("is-excess", over > 0);
        num.toggleClass("is-over", isOver);
        const isWithin = sure && !isOver && (min == null || shown >= min);
        left.setText(`${over > 0 ? "+" : over < 0 ? "-" : ""}${fmt(Math.abs(over))}`);
        left.toggleClass("is-over", isOver);
        left.toggleClass("is-within", isWithin);
        left.setAttribute("aria-label", isOver ? "목표 초과" : isWithin ? "목표 달성" : "목표까지 남음");
      };
    };
    const { min, max, protein } = data.goal;
    const setKcal = totalNum("", null, min, max);
    sum.createSpan({ text: "kcal" });
    const setProtein = totalNum(" k-cals-total-protein", "단백질", protein, null); // 이름은 글자 대신 툴팁으로
    sum.createSpan({ text: "g" });
    const views = list.map((e) => viewOf(e, foods)); // 수량을 고치는 동안에는 미리보기 값
    const showSum = () => {
      const s = sumViews(views);
      setKcal(s.kcal, views.length > 0 && !views.some((v) => v.missing));
      setProtein(s.protein, true, s.unknown ? "+" : ""); // +: 단백질을 모르는 음식을 뺀 합계
    };
    showSum();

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
      const v = views[i];
      row.toggleClass("is-raw", !!v.missing);
      row.createSpan({ cls: "k-cals-row-name", text: v.name, attr: { title: v.name } });
      let current = v; // 수량을 고치는 동안에는 미리보기 값
      const updates = [];
      if (!editable) wideText(row.createSpan({ cls: "k-cals-row-amount", text: String(e.amount) }), v.unit);
      else {
        amountInput(row, key, i, e, v, (next) => {
          current = next;
          views[i] = next;
          for (const update of updates) update(next);
          showSum();
        });
      }
      const values = row.createSpan({ cls: "k-cals-row-kcal" });
      if (v.missing && e.kcal == null) values.setText("?");
      else if (!editable || v.missing) {
        values.createSpan({ text: fmt(v.kcal) });
        proteinSpans(values, v);
      } else {
        let share = null;
        const showShare = () => share?.setText(proteinShare(views[i]));
        const preview = (patch) => {
          views[i] = { ...current, ...patch };
          showSum();
          showShare();
        };
        // 음식 목록에 없는 예전 형식의 기록은 단백질을 적을 곳이 없음
        const hasFood = e.id != null || foods.some((f) => f.id != null && f.name === e.name && f.unit === e.unit);
        updates.push(valueInput(values, key, i, e, v, "kcal", preview));
        if (!hasFood) proteinSpans(values, v);
        else {
          wideText(values, "kcal ");
          values.createSpan({ text: "(" });
          wideText(values, "단");
          updates.push(valueInput(values, key, i, e, v, "protein", preview));
          wideText(values, "g");
          share = values.createSpan({ cls: "k-cals-row-share", attr: { "aria-label": "칼로리 중 단백질 비율" } });
          values.createSpan({ text: ")" });
          showShare();
          updates.push(showShare);
        }
      }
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
  }

  // 음식 목록 파일을 고치거나 동기화로 들어오면 다시 계산
  const child = new MarkdownRenderChild(root);
  const onFile = (f) => f === findFoods(plugin.app, data.foods) && refresh();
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
    const proteinEl = this.field(c, "", { inputmode: "decimal", placeholder: "모르면 비워두세요" });
    const proteinLabel = proteinEl.parentElement.querySelector(".k-cals-label");
    const kcalLabel = kcalEl.parentElement.querySelector(".k-cals-label");
    const sync = () => {
      for (const [b, v] of segs) {
        b.toggleClass("is-active", v === weight);
        b.setAttribute("aria-pressed", String(v === weight));
      }
      unitEl.parentElement.toggleClass("is-hidden", weight);
      const per = weight ? "100g당" : `1${unitEl.value.trim() || "개"}당`;
      kcalLabel.setText(`${per} kcal`);
      proteinLabel.setText(`${per} 단백질(g)`);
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
      const number = (el) => (el.value.trim() === "0" ? 0 : parseAmount(el.value));
      const kcal = number(kcalEl);
      const protein = number(proteinEl);
      if (!n) return err.setText("이름을 입력해주세요.");
      if (n.includes("`")) return err.setText("이름에 ` 는 쓸 수 없어요.");
      if (this.opts.foods.some((f) => f.name === n)) return err.setText("이미 있는 음식이에요.");
      if (!unit) return err.setText("단위를 입력해주세요.");
      if (/[\s\d`]/.test(unit)) return err.setText("단위에 숫자나 띄어쓰기는 쓸 수 없어요.");
      if (kcal == null) return err.setText("kcal를 숫자로 입력해주세요.");
      if (protein == null && proteinEl.value.trim()) return err.setText("단백질을 숫자로 입력해주세요.");
      const food = { name: n, category: CUSTOM_CATEGORY, base: defaultAmount(unit), unit, kcal, protein };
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
    this.onEnter([nameEl, unitEl, kcalEl, proteinEl], submit);
    setTimeout(() => (nameEl.value ? kcalEl : nameEl).focus(), 0);
  }
}

module.exports = class KCalsPlugin extends Plugin {
  onload() {
    this.registerMarkdownCodeBlockProcessor("k-cals", (source, el, ctx) => render(this, el, source, ctx));
    this.app.workspace.onLayoutReady(() => moveOldFoods(this.app).catch((e) => console.error("k-cals", e)));
  }
};

// 테스트용
Object.assign(module.exports, { parseSource, serialize, applyToText, addEntry, replaceEntry, moveEntry, viewOf, totalOf, shorten, withValue, parseValue, setGoal, withIds, withProtein, parseFoods, appendFood, searchFoods, recentFoods, newEntry, withAmount, kcalFor, parseAmount, periodOf, weeksFor, render, foodsFile, findFoods, moveOldFoods });

// ─────────────────────────────── 기본 음식 목록
// CSV 가 없을 때 이 내용으로 만듭니다. 이후에는 볼트의 CSV 만 읽습니다.
// kcal: 식품의약품안전처 전국통합식품영양성분정보(음식·원재료성 식품·가공식품) 기준. 1회 분량은 어림값.
// 단백질: 일반적인 조리법·분량으로 잡은 어림값 (위 자료에서 가져온 값이 아님)
const DEFAULT_FOODS = `음식,분류,기준량,단위,kcal,단백질(g)
쌀밥,밥,1,공기,350,6.5
현미밥,밥,1,공기,360,7.5
잡곡밥,밥,1,공기,305,7
김밥,밥,1,줄,320,9
참치김밥,밥,1,줄,435,15
소고기김밥,밥,1,줄,450,15
돈가스김밥,밥,1,줄,645,21
주먹밥,밥,1,개,135,3
삼각김밥(대),밥,1,개,300,8
삼각김밥(소),밥,1,개,180,4.5
비빔밥,밥,1,그릇,640,21
돌솥비빔밥,밥,1,그릇,475,16
육회비빔밥,밥,1,그릇,805,33
회덮밥,밥,1,그릇,685,32
볶음밥,밥,1,접시,640,16
김치볶음밥,밥,1,접시,550,14
새우볶음밥,밥,1,접시,635,20
제육덮밥,밥,1,그릇,950,35
불고기덮밥,밥,1,그릇,730,27
오징어덮밥,밥,1,그릇,485,23
카레라이스,밥,1,접시,520,13
짜장밥,밥,1,그릇,485,13
잡채밥,밥,1,그릇,825,18
오므라이스,밥,1,접시,690,20
유부초밥,밥,1,개,58,1.8
모둠초밥,밥,1,인분,460,24
연어초밥,밥,1,개,62,3
누룽지,밥,1,그릇,520,10
전복죽,밥,1,그릇,445,14
소고기버섯죽,밥,1,그릇,575,20
호박죽,밥,1,그릇,350,7
팥죽,밥,1,그릇,325,13
물냉면,면,1,그릇,385,14
비빔냉면,면,1,그릇,540,16
회냉면,면,1,그릇,740,27
칼국수,면,1,그릇,540,19
바지락칼국수,면,1,그릇,575,24
수제비,면,1,그릇,375,12
잔치국수,면,1,그릇,310,13
비빔국수,면,1,그릇,510,14
콩국수,면,1,그릇,650,30
막국수,면,1,그릇,800,25
쫄면,면,1,그릇,710,18
라면,면,1,그릇,450,10
계란라면,면,1,그릇,595,19
짜장면,면,1,그릇,920,26
짬뽕,면,1,그릇,860,38
우동,면,1,그릇,570,19
토마토스파게티,면,1,접시,545,19
쌀국수,면,1,그릇,465,24
라볶이,면,1,인분,535,14
떡국,면,1,그릇,590,20
떡만두국,면,1,그릇,625,23
육개장,국·찌개,1,그릇,240,20
설렁탕,국·찌개,1,그릇,120,14
곰탕,국·찌개,1,그릇,145,17
갈비탕,국·찌개,1,그릇,360,30
삼계탕,국·찌개,1,그릇,910,70
닭곰탕,국·찌개,1,그릇,330,32
감자탕,국·찌개,1,인분,175,15
뼈해장국,국·찌개,1,그릇,710,50
선지해장국,국·찌개,1,그릇,175,18
황태해장국,국·찌개,1,그릇,180,20
추어탕,국·찌개,1,그릇,190,16
순대국밥,국·찌개,1,그릇,675,32
돼지국밥,국·찌개,1,그릇,910,45
소고기국밥,국·찌개,1,그릇,330,18
콩나물국밥,국·찌개,1,그릇,405,17
미역국,국·찌개,1,그릇,52,4
소고기무국,국·찌개,1,그릇,60,6
된장국,국·찌개,1,그릇,80,6
콩나물국,국·찌개,1,그릇,24,2.5
북어국,국·찌개,1,그릇,110,13
어묵탕,국·찌개,1,그릇,110,9
김치찌개,국·찌개,1,인분,245,17
된장찌개,국·찌개,1,인분,185,14
순두부찌개,국·찌개,1,인분,170,14
청국장,국·찌개,1,인분,110,9
부대찌개,국·찌개,1,인분,400,21
동태찌개,국·찌개,1,인분,150,22
곱창전골,국·찌개,1,인분,270,19
샤브샤브,국·찌개,1,인분,265,26
마라탕,국·찌개,1,인분,460,23
삼겹살(생),고기,100,g,392,15
삼겹살(구운 것),고기,100,g,484,22
목살(생),고기,100,g,227,18
항정살(생),고기,100,g,307,16
갈매기살(생),고기,100,g,190,19
돼지 앞다리살(생),고기,100,g,161,20
돼지 안심(생),고기,100,g,123,22
수육·보쌈,고기,100,g,310,23
소 등심(생),고기,100,g,309,17
소 안심(생),고기,100,g,205,20
차돌박이(생),고기,100,g,484,12
소갈비(생),고기,100,g,388,15
닭가슴살(생),고기,100,g,106,23
닭가슴살(익힌 것),고기,100,g,127,27
닭다리살(생),고기,100,g,190,18
오리고기(생),고기,100,g,242,17
돼지갈비 양념구이,고기,100,g,240,18
불고기,고기,100,g,170,15
제육볶음,고기,100,g,195,14
족발,고기,100,g,233,24
닭갈비,고기,100,g,186,15
닭볶음탕,고기,100,g,111,11
안동찜닭,고기,100,g,91,9
돼지갈비찜,고기,100,g,194,14
소갈비찜,고기,100,g,198,14
곱창구이,고기,100,g,184,14
닭발,고기,100,g,186,18
육회,고기,100,g,158,18
오징어볶음,해산물,100,g,128,13
낙지볶음,해산물,100,g,91,10
고등어구이,해산물,100,g,293,24
갈치구이,해산물,100,g,147,21
연어(생),해산물,100,g,194,20
모둠회,해산물,100,g,133,21
간장게장,해산물,100,g,88,13
아귀찜,해산물,100,g,78,10
골뱅이무침,해산물,100,g,109,11
계란(삶은 것),반찬,1,알,72,6.3
계란후라이,반찬,1,개,125,7
계란말이,반찬,100,g,193,12
계란찜,반찬,100,g,119,8.5
두부,반찬,100,g,100,9.5
두부조림,반찬,100,g,142,10
배추김치,반찬,100,g,38,2
깍두기,반찬,100,g,33,1.5
김치볶음,반찬,100,g,106,2.5
멸치볶음,반찬,100,g,276,32
콩나물무침,반찬,100,g,69,5
시금치나물,반찬,100,g,69,4
어묵볶음,반찬,100,g,125,9
감자볶음,반찬,100,g,100,2
감자조림,반찬,100,g,114,2.5
콩자반,반찬,100,g,271,20
장조림,반찬,100,g,188,24
잡채,반찬,100,g,146,3.5
도토리묵무침,반찬,100,g,56,1.5
소시지볶음,반찬,100,g,236,10
비엔나소시지,반찬,100,g,305,13
조미김,반찬,1,봉,24,1
상추,반찬,100,g,14,1.3
김치전,반찬,1,장,200,5
해물파전,반찬,1,장,255,11
떡볶이,분식,1,인분,430,10
순대,분식,1,인분,410,14
김말이튀김,분식,1,개,98,1.7
고구마튀김,분식,1,개,100,1
고기만두,분식,1,개,73,3.2
김치만두,분식,1,개,65,2.7
군만두,분식,1,개,82,3
물만두,분식,1,개,23,1
핫도그,분식,1,개,340,9
돈가스,배달·외식,1,인분,560,28
치즈돈가스,배달·외식,1,인분,755,40
후라이드치킨,배달·외식,100,g,312,22
양념치킨,배달·외식,100,g,281,18
닭강정,배달·외식,100,g,219,13
피자,배달·외식,1,조각,310,14
햄버거,배달·외식,1,개,530,25
치즈버거,배달·외식,1,개,675,34
불고기버거,배달·외식,1,개,450,18
감자튀김,배달·외식,100,g,312,3.5
탕수육,배달·외식,100,g,225,11
깐풍기,배달·외식,100,g,190,14
마파두부,배달·외식,100,g,139,9
스테이크,배달·외식,100,g,270,25
햄치즈샌드위치,배달·외식,1,개,425,20
닭가슴살샐러드,배달·외식,1,접시,110,17
식빵,빵·간식,1,장,92,3
베이글,빵·간식,1,개,320,12
크루아상,빵·간식,1,개,305,6
소금빵,빵·간식,1,개,280,6
단팥빵,빵·간식,1,개,270,7
소보로빵,빵·간식,1,개,275,6
크림빵,빵·간식,1,개,250,6
링도넛,빵·간식,1,개,210,3.5
생크림케이크,빵·간식,1,조각,235,4
치즈케이크,빵·간식,1,조각,330,6
마카롱,빵·간식,1,개,145,2.5
호떡,빵·간식,1,개,155,3
가래떡,빵·간식,100,g,210,4
송편,빵·간식,1,개,56,1
약과,빵·간식,1,개,120,1.2
바닐라아이스크림,빵·간식,1,개,245,4
고구마(찐 것),빵·간식,100,g,157,1.5
감자(삶은 것),빵·간식,100,g,76,2
옥수수(찐 것),빵·간식,100,g,135,4.5
아몬드,빵·간식,100,g,594,21
호두,빵·간식,100,g,688,15
땅콩,빵·간식,100,g,567,26
사과,과일,1,개,110,0.5
바나나,과일,1,개,77,1
귤,과일,1,개,31,0.6
배,과일,1,개,160,0.9
복숭아,과일,1,개,98,1.2
단감,과일,1,개,91,0.8
키위,과일,1,개,53,0.9
오렌지,과일,1,개,85,1.6
토마토,과일,1,개,34,1.7
방울토마토,과일,100,g,25,1.1
샤인머스캣,과일,100,g,66,0.6
포도,과일,100,g,57,0.6
딸기,과일,100,g,34,0.8
수박,과일,100,g,31,0.7
참외,과일,100,g,40,1.3
블루베리,과일,100,g,48,0.6
아메리카노,음료,1,잔,7,0.5
카페라떼,음료,1,잔,145,8
바닐라라떼,음료,1,잔,265,8
카페모카,음료,1,잔,260,9
녹차라떼,음료,1,잔,175,8
핫초코,음료,1,잔,315,10
레몬에이드,음료,1,잔,120,0.2
우유,음료,100,ml,67,3.2
오렌지주스,음료,100,ml,45,0.6
사이다,음료,100,ml,45,0
식혜,음료,100,ml,87,0.4
콜라,음료,1,캔,152,0
소주(병),술,1,병,408,0
소주(잔),술,1,잔,57,0
맥주(500ml),술,1,잔,236,2
와인,술,1,잔,120,0.1
막걸리(병),술,1,병,320,8
`;

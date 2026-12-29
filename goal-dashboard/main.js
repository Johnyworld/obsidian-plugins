const { Plugin, MarkdownRenderChild, Modal, Notice, TFile, setIcon } = require("obsidian");

// ─────────────────────────────── 상수·숫자·날짜
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const NUMBER = 0; // 선행지표 타입
const TODO = 1;
const LINEAR = 0; // 곡선
const EASE_OUT = 1;
const EASE_IN = 2;
const DEFAULT_EASE = 2;
const MAX_EASE = 10;
const STEP_SAVE_MS = 600; // 화살표를 마지막으로 누르고 저장하기까지
const REDRAW_MS = 1500; // 저장 뒤 이 시간 안에 다시 그려지면 저장 때문으로 봄

// ▼ shared/dates.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 날짜는 "2026-12-01" 글자로 다룸. 글자 순서가 곧 날짜 순서
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m: 0-based
const dateKey = (d) => keyOf(d.getFullYear(), d.getMonth(), d.getDate());
const todayKey = () => dateKey(new Date());
// ▲ shared/dates.js
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
// 달은 "연 * 12 + 월(0부터)" 인 정수 하나로 다룸
function parseMonth(text) {
  const m = /^(\d{4})-(\d{1,2})$/.exec(String(text ?? "").trim());
  return m && +m[1] >= 1000 && +m[2] >= 1 && +m[2] <= 12 ? +m[1] * 12 + +m[2] - 1 : null;
}
const decimals = (n) => (/\.(\d+)$/.exec(String(n))?.[1].length ?? 0);
const roundTo = (n, digits) => +n.toFixed(Math.min(digits, 10));
const fmt = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 10 });

// ─────────────────────────────── 목표 수치 계산
// 이 지표에서 쓰는 소수 자릿수. 정수 목표면 계산한 수치도 정수
const digitsOf = (ind) => Math.max(decimals(ind.from), decimals(ind.to));

// 진행 t(0~1) → 곡선을 적용한 진행
function curveAt(t, curve, ease) {
  if (curve === EASE_IN) return t ** ease;
  if (curve === EASE_OUT) return 1 - (1 - t) ** ease;
  return t;
}
// 처음 세운 계획에서 month 말일까지 도달할 수치. 시작월 전이면 시작수치
function milestone(ind, month) {
  if (month < ind.start) return ind.from;
  if (month >= ind.end) return ind.to;
  const t = (month - ind.start + 1) / (ind.end - ind.start + 1);
  return roundTo(ind.from + (ind.to - ind.from) * curveAt(t, ind.curve, ind.ease), digitsOf(ind));
}
// ── 월별 현재 수치: ind.values = [[달, 수치], ...] (달 순서). 바꾼 달만 있고, 없는 달은 그 앞의 기록과 같음
const directionOf = (ind) => (ind.to < ind.from ? -1 : 1); // 줄어드는 목표는 모든 비교가 반대
const isBehind = (ind, a, b) => (a - b) * directionOf(ind) < 0;
const valueAt = (ind, month) => ind.values.reduce((v, [m, x]) => (m <= month ? x : v), ind.from);

// 앞 달보다 뒤로 갈 수 없고, 뒷달 기록이 더 뒤처지면 함께 끌어올림. 끌어올린 달들을 돌려줌
// value 가 null 이면 그 달의 기록을 지움 (앞의 기록을 따라가게 됨)
// 앞날(current 뒤)의 기록이 바로 앞 기록과 같아지면 적어둘 뜻이 없으므로 지움
function setValue(ind, month, value, current = monthOf(new Date())) {
  if (value == null) {
    ind.values = ind.values.filter(([m]) => m !== month);
    return [];
  }
  const floor = valueAt(ind, month - 1);
  const next = isBehind(ind, value, floor) ? floor : value;
  if (next === valueAt(ind, month)) return [];
  const raised = [];
  let last = ind.from;
  ind.values = [...ind.values.filter(([m]) => m !== month), [month, next]]
    .sort((a, b) => a[0] - b[0])
    .map(([m, x]) => [m, m > month && isBehind(ind, x, next) ? next : x, x])
    .filter(([m, x, before]) => {
      const keep = m <= current || x !== last;
      last = x;
      if (keep && x !== before) raised.push(m);
      return keep;
    })
    .map(([m, x]) => [m, x]);
  return raised;
}
// 시작·목표 수치를 고친 뒤에도 기록이 뒤로 가지 않게 맞춤
function settleValues(ind) {
  let last = ind.from;
  ind.values = ind.values.map(([m, x]) => [m, (last = isBehind(ind, x, last) ? last : x)]);
}

// 새 목표: asOf 바로 앞 달의 기록(base)에서 출발해 asOf ~ 목표월을 다시 계산
// 원래 곡선의 남은 구간을 base ~ 목표수치에 맞춰 늘이거나 줄임. 그래서 계획대로 했다면 원래 목표와 같음
// 이미 목표수치에 닿았으면 done
function replan(ind, asOf) {
  const base = valueAt(ind, asOf - 1);
  if (!isBehind(ind, base, ind.to)) return { base: ind.to, done: true, at: () => ind.to };
  const total = ind.end - ind.start + 1;
  const passed = curveAt((asOf - ind.start) / total, ind.curve, ind.ease);
  const at = (month) => {
    if (month < asOf) return base;
    if (month >= ind.end) return ind.to;
    const t = (curveAt((month - ind.start + 1) / total, ind.curve, ind.ease) - passed) / (1 - passed);
    const value = roundTo(base + (ind.to - base) * t, digitsOf(ind));
    return isBehind(ind, value, base) ? base : value; // 반올림으로 기록보다 뒤로 가지 않게
  };
  return { base, done: false, at };
}
// month 를 볼 때 어느 달부터 다시 계산할지: 지난달은 그 달부터(그때의 목표), 앞날은 이번 달부터
const replanMonth = (ind, month, current) => Math.max(ind.start, Math.min(month, current));

const isActive = (ind, month) => ind.start <= month && month <= ind.end;

// min~max 사이에서 value 의 위치(%). 줄어드는 목표(80 → 70)도 됨
function percentOf(min, max, value) {
  if (min === max) return value >= max ? 100 : 0;
  return Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100));
}

// 그 달에서 이번 주 마지막 날까지 지난 비율(0~1). goal-meter 의 "월간 · 주 단위" 와 같음
function weekFraction(month, weekStart, now = new Date()) {
  const cur = monthOf(now);
  if (month !== cur) return month < cur ? 1 : 0;
  const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const weekEnd = addDays(now, 6 - ((now.getDay() - weekStart + 7) % 7));
  return (monthOf(weekEnd) === cur ? weekEnd.getDate() : days) / days;
}

// 그 달의 수치들. indicators 는 블록에 적힌 순서의 전체 목록
//   → Map(지표 → { min, max, line(%), week })
// 같은 목표 안에서 그룹이 같은 지표는 적힌 순서대로 하나씩 채움: 분량을 모두 이어 붙인 길이에서 비율만큼 간 위치
function monthPlan(indicators, month, fraction, current = month) {
  const out = new Map();
  const groups = new Map();
  for (const ind of indicators) {
    if (ind.type !== NUMBER || !isActive(ind, month)) continue;
    const plan = replan(ind, replanMonth(ind, month, current));
    const min = plan.at(month - 1);
    const max = plan.at(month);
    out.set(ind, { min, max });
    const key = ind.group == null ? ind : `${ind.goalId}/${ind.group}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ind);
  }
  for (const members of groups.values()) {
    const amount = (ind) => Math.abs(out.get(ind).max - out.get(ind).min);
    let left = members.reduce((sum, ind) => sum + amount(ind), 0) * fraction;
    for (const ind of members) {
      const p = out.get(ind);
      const all = amount(ind);
      const part = all ? Math.min(1, left / all) : 1;
      left = Math.max(0, left - all);
      p.line = part * 100;
      // 도달해야 하는 수치이므로 목표 쪽으로 올림
      const unit = 10 ** digitsOf(ind);
      const exact = roundTo((p.min + (p.max - p.min) * part) * unit, 6);
      p.week = part ? roundTo((directionOf(ind) > 0 ? Math.ceil(exact) : Math.floor(exact)) / unit, digitsOf(ind)) : p.min;
    }
  }
  return out;
}

// 목표 선까지 온 정도로 막대 색을 정함 (goal-meter 와 같은 기준)
function paceOf(percent, line) {
  const ratio = line > 0 ? percent / line : 1;
  return ratio < 0.25 ? "red" : ratio < 0.5 ? "orange" : ratio < 0.75 ? "yellow" : "green";
}

// 투두형의 완수월(done): 월간 뷰에서 체크한 달. 못 끝냈으면 null
//   그 앞 달에는 체크 안 됨, 그 달에는 체크됨, 그 뒤로는 숨김
// 하위 할 일이 있으면 마지막 것을 끝낸 달
function doneMonthOf(ind) {
  if (!ind.todos.length) return ind.done;
  return ind.todos.every((t) => t.done != null) ? Math.max(...ind.todos.map((t) => t.done)) : null;
}
const isPast = (done, month) => done != null && done < month;

// ─────────────────────────────── 블록 읽기·쓰기
const HEADERS = {
  goal: "# 목표: id, 이름, 순서, 메모",
  number: "# 선행지표 (숫자형 0): 목표id, 이름, 목표수치, 시작월, 목표월, 0, 곡선(각도), 그룹, 시작수치, {달: 현재수치}, 화살표 단위",
  todo: "# 선행지표 (투두형 1): 목표id, 이름, , 시작월, 목표월, 1, 완수월, {할 일, 완수월}",
};
const HEADER_RE = /^# (목표|선행지표 \((숫자형 0|투두형 1)\)): /;

// ▼ shared/fields.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 블록 한 줄의 칸을 읽고 씀
function parseNumber(text) {
  const t = String(text ?? "").trim().replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(t) ? +t : null;
}

// 쉼표로 나눔. "따옴표" 와 {중괄호} 안의 쉼표는 나누지 않음. 짝이 안 맞으면 null
function splitFields(line) {
  const out = [];
  let cur = "", quoted = false, brace = false, atStart = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      cur += ch;
      if (ch === '"') {
        if (line[i + 1] === '"') cur += line[++i];
        else quoted = false;
      }
      continue;
    }
    if (ch === "," && !brace) {
      out.push(cur.trim());
      cur = "";
      atStart = true;
      continue;
    }
    cur += ch;
    if (ch === '"' && atStart) quoted = true;
    else if (ch === "{" && atStart && !brace) {
      brace = true;
      continue;
    } else if (ch === "}") brace = false;
    if (ch === ",") atStart = true;
    else if (/\S/.test(ch)) atStart = false;
  }
  if (quoted || brace) return null;
  out.push(cur.trim());
  return out;
}
const unquote = (v) => (/^"[\s\S]*"$/.test(v) && v.length > 1 ? v.slice(1, -1).replace(/""/g, '"') : v);
const quote = (v) => (/[,"{}]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const cleanName = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
// 메모: 줄마다 앞뒤 공백과 빈 줄은 버리고 이어진 공백은 하나로 줄이고, 한 줄에 적히게 줄바꿈은 \n, 역슬래시는 \\ 로 씀
const cleanMemo = (v) => String(v ?? "").split(/\r?\n/).map(cleanName).filter(Boolean).join("\n");
const escapeMemo = (v) => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
const unescapeMemo = (v) => v.replace(/\\([n\\])/g, (_, c) => (c === "n" ? "\n" : c));
// ▲ shared/fields.js

// 완수월. 0.6 까지는 1/0 이었으므로 1 은 이번 달(기간 밖이면 가까운 끝)로, 목표일이 있었으면 그 달로 읽음
// → 달, 못 끝냈으면 null, 읽을 수 없으면 undefined
function parseDone(text, ind, oldDate) {
  if (!text || text === "0") return null;
  if (text !== "1") return parseMonth(text) ?? undefined;
  const current = monthOf(new Date());
  return Math.min(ind.end, Math.max(ind.start, Math.min(current, parseMonth(oldDate?.slice(0, 7)) ?? current)));
}

// 순서가 없으면 맨 뒤. 0.3 까지는 그 자리에 연도가 있었으므로 네 자리 숫자는 순서로 보지 않음
function parseGoalLine(f) {
  if (f.length < 2 || f.length > 4 || !/^\d+$/.test(f[0]) || !unquote(f[1])) return null;
  if (f[2] && !/^\d{1,4}$/.test(f[2])) return null;
  return { id: +f[0], name: unquote(f[1]), order: f[2] && f[2].length < 4 ? +f[2] : Infinity, memo: cleanMemo(unescapeMemo(unquote(f[3] ?? ""))) };
}
// 목표의 기간 [시작, 끝] 달: 가장 이른 시작월 ~ 가장 늦은 목표월. 선행지표가 없으면 null
function goalPeriod(goalId, indicators) {
  const list = indicators.filter((i) => i.goalId === goalId);
  return list.length ? [Math.min(...list.map((i) => i.start)), Math.max(...list.map((i) => i.end))] : null;
}

function parseTodo(text, ind) {
  const f = /^\{.*\}$/.test(text) ? splitFields(text.slice(1, -1)) : null;
  if (!f || f.length > 3 || (f[2] && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(f[2]))) return null;
  const name = unquote(f[0]);
  const done = parseDone(f[1], ind, f[2]);
  return name && done !== undefined ? { name, done } : null;
}

// {2027-01: 12, 2027-02: 20}. 0.1 까지는 숫자 하나였으므로 이번 달(기간 밖이면 가까운 끝) 기록으로 읽음
function parseValues(text, ind) {
  if (!text) return [];
  const single = parseNumber(text);
  if (single != null) return single === ind.from ? [] : [[Math.min(ind.end, Math.max(ind.start, monthOf(new Date()))), single]];
  const body = /^\{(.*)\}$/.exec(text)?.[1];
  if (body == null) return null;
  const out = new Map();
  for (const part of body.split(",")) {
    if (!part.trim()) continue;
    const [key, value, ...more] = part.split(":");
    const month = parseMonth(key);
    const n = parseNumber(value);
    if (month == null || n == null || more.length) return null;
    out.set(month, n);
  }
  return [...out].sort((a, b) => a[0] - b[0]);
}

function parseIndicatorLine(f) {
  if (f.length < 6 || !/^\d+$/.test(f[0]) || !/^[01]$/.test(f[5])) return null;
  const name = unquote(f[1]);
  const start = parseMonth(f[3]);
  const end = f[4] ? parseMonth(f[4]) : start;
  if (!name || start == null || end == null || end < start) return null;
  const ind = newIndicator(+f[0], +f[5], start, end);
  ind.name = name;
  const rest = f.slice(6);

  if (ind.type === TODO) {
    if (rest.length && !rest[0].startsWith("{")) {
      ind.done = parseDone(rest.shift(), ind);
      if (ind.done === undefined) return null;
    }
    ind.todos = rest.filter(Boolean).map((t) => parseTodo(t, ind));
    return ind.todos.includes(null) ? null : ind;
  }

  if (rest.length > 5) return null;
  const c = /^([012])(?:\(\s*(\d+(?:\.\d+)?)\s*\))?$/.exec(rest[0] || "0");
  if (!c) return null;
  ind.curve = +c[1];
  if (c[2]) ind.ease = Math.min(MAX_EASE, Math.max(1, +c[2]));
  if (rest[1]) {
    if (!/^\d+$/.test(rest[1])) return null;
    ind.group = +rest[1];
  }
  ind.to = parseNumber(f[2]);
  ind.from = rest[2] ? parseNumber(rest[2]) : 0;
  if (ind.to == null || ind.from == null) return null;
  ind.values = parseValues(rest[3], ind);
  if (rest[4]) {
    ind.step = parseNumber(rest[4]);
    if (!(ind.step > 0)) return null;
  }
  return ind.values ? ind : null;
}

const newIndicator = (goalId, type, start, end) => ({
  goalId, name: "", type, start, end,
  from: 0, to: 0, values: [], curve: LINEAR, ease: DEFAULT_EASE, group: null, step: null, // 숫자형 (step: 화살표 단위, null 이면 자동)
  done: null, todos: [], // 투두형 (todos: { name, done })
});

function goalLine(g, index) {
  return `${g.id}, ${quote(g.name)}, ${index + 1}${g.memo ? `, ${quote(escapeMemo(g.memo))}` : ""}`;
}
function indicatorLine(i) {
  const f = [i.goalId, quote(i.name), i.type === NUMBER ? i.to : "", monthKey(i.start), monthKey(i.end), i.type];
  if (i.type === NUMBER) {
    f.push(i.curve === LINEAR ? "0" : `${i.curve}(${i.ease})`, i.group ?? "", i.from);
    if (i.values.length || i.step != null) f.push(i.values.length ? `{${i.values.map(([m, x]) => `${monthKey(m)}: ${x}`).join(", ")}}` : "");
    if (i.step != null) f.push(i.step);
  } else {
    if (i.done != null) f.push(monthKey(i.done));
    f.push(...i.todos.map((t) => `{${quote(t.name)}${t.done == null ? "" : `, ${monthKey(t.done)}`}}`));
  }
  return f.join(", ");
}

// head: week-start 등 설정 줄, extra: 읽지 못한 줄과 직접 쓴 # 메모 (저장할 때 그대로 둠)
function parseSource(source) {
  const data = { view: "month", weekStart: 1, head: [], goals: [], indicators: [], extra: [], unread: 0 };
  const keep = (line) => {
    data.extra.push(line);
    if (!line.startsWith("#")) data.unread++;
  };
  const found = [];
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line || HEADER_RE.test(line)) continue;
    if (line.startsWith("#")) {
      keep(line);
      continue;
    }
    const opt = /^week-start\s*:\s*(\S+)$/i.exec(line);
    if (opt && DOW[opt[1].toLowerCase()] != null) {
      data.weekStart = DOW[opt[1].toLowerCase()];
      data.head.push(line);
      continue;
    }
    const vw = /^view\s*:\s*(year|month)$/i.exec(line);
    if (vw) {
      data.view = vw[1].toLowerCase();
      continue;
    }
    const fields = splitFields(line) ?? [];
    while (fields.length && !fields[fields.length - 1]) fields.pop();
    const goal = parseGoalLine(fields);
    if (goal && !data.goals.some((g) => g.id === goal.id)) data.goals.push(goal);
    else {
      const ind = goal ? null : parseIndicatorLine(fields);
      if (ind) found.push([ind, line]);
      else keep(line);
    }
  }
  // 이 뒤로는 배열의 자리가 곧 순서. 저장할 때 1부터 다시 매김
  data.goals = data.goals
    .map((g, i) => [g, i])
    .sort(([a, i], [b, j]) => (a.order === b.order ? i - j : a.order - b.order))
    .map(([{ id, name, memo }]) => ({ id, name, memo }));
  // 목표가 없는 선행지표는 보여줄 곳이 없으므로 읽지 못한 줄로 둠
  for (const [ind, line] of found) {
    if (data.goals.some((g) => g.id === ind.goalId)) data.indicators.push(ind);
    else keep(line);
  }
  return data;
}

function serialize(data) {
  const out = [...data.head];
  if (data.view !== "month") out.push(`view: ${data.view}`);
  if (data.goals.length) out.push(HEADERS.goal, ...data.goals.map(goalLine));
  if (data.indicators.length) {
    for (const [type, header] of [[NUMBER, HEADERS.number], [TODO, HEADERS.todo]]) {
      if (data.indicators.some((i) => i.type === type)) out.push(header);
    }
    out.push(...data.indicators.map(indicatorLine));
  }
  return [...out, ...data.extra].join("\n");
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
  return editBlock(text, "goal-dashboard", lineStart, (source) => {
    const data = parseSource(source);
    return change(data) === false ? null : serialize(data);
  });
}

// ─────────────────────────────── 고치기 (applyToText 의 change)
// 선행지표에는 id 가 없으므로 자리와 내용으로 가리킴. 그사이 수치가 바뀌었으면 목표와 이름으로 찾음
const refOf = (data, ind) => ({ index: data.indicators.indexOf(ind), line: indicatorLine(ind), goalId: ind.goalId, name: ind.name });
function findIndicator(data, ref) {
  const list = data.indicators;
  if (list[ref.index] && indicatorLine(list[ref.index]) === ref.line) return list[ref.index];
  const same = list.find((i) => indicatorLine(i) === ref.line);
  if (same) return same;
  const at = list[ref.index];
  if (at && at.goalId === ref.goalId && at.name === ref.name) return at;
  const named = list.filter((i) => i.goalId === ref.goalId && i.name === ref.name);
  return named.length === 1 ? named[0] : null;
}
const patchIndicator = (ref, patch) => (data) => {
  const ind = findIndicator(data, ref);
  if (!ind) return false;
  Object.assign(ind, patch);
  if ("from" in patch || "to" in patch) settleValues(ind);
};
const recordValue = (ref, month, value, onRaise) => (data) => {
  const ind = findIndicator(data, ref);
  if (!ind) return false;
  const raised = setValue(ind, month, value);
  if (raised.length) onRaise?.(ind, raised);
};
const toggleTodo = (ref, index, name, done) => (data) => {
  const ind = findIndicator(data, ref);
  const todo = ind?.todos[index]?.name === name ? ind.todos[index] : ind?.todos.find((t) => t.name === name);
  if (!todo) return false;
  todo.done = done;
};
const addIndicator = (ind) => (data) => {
  if (!data.goals.some((g) => g.id === ind.goalId)) return false;
  data.indicators.push(ind);
};
const removeIndicator = (ref) => (data) => {
  const ind = findIndicator(data, ref);
  if (!ind) return false;
  data.indicators.splice(data.indicators.indexOf(ind), 1);
};
// 같은 목표 안에서 앞(-1)·뒤(1) 지표와 자리를 바꿈
const moveIndicator = (ref, by) => (data) => {
  const ind = findIndicator(data, ref);
  if (!ind) return false;
  const mates = data.indicators.filter((i) => i.goalId === ind.goalId);
  const other = mates[mates.indexOf(ind) + by];
  if (!other) return false;
  const a = data.indicators.indexOf(ind);
  const b = data.indicators.indexOf(other);
  data.indicators[a] = other;
  data.indicators[b] = ind;
};
// 목표를 다른 목표의 바로 앞(뒤)으로. 연 뷰에는 일부만 보이므로 자리 번호 대신 옆에 보이는 목표를 기준으로 함
// 순서는 연도와 상관없이 하나이고, 옮긴 목표 말고는 서로의 앞뒤가 바뀌지 않음
const moveGoal = (id, targetId, after) => (data) => {
  const goal = data.goals.find((g) => g.id === id);
  const rest = data.goals.filter((g) => g !== goal);
  const at = rest.findIndex((g) => g.id === targetId);
  if (!goal || at < 0) return false;
  rest.splice(at + (after ? 1 : 0), 0, goal);
  data.goals = rest;
};
const nextGoalId = (data) => {
  // 목표 줄을 읽지 못했어도 그 id 를 다시 쓰지 않게 읽지 못한 줄도 봄
  const others = data.extra.map((l) => +(/^(\d+)\s*,/.exec(l)?.[1] ?? 0));
  return Math.max(0, ...data.goals.map((g) => g.id), ...others) + 1;
};
const setMemo = (id, memo) => (data) => {
  const goal = data.goals.find((g) => g.id === id);
  if (!goal) return false;
  goal.memo = cleanMemo(memo);
};
const removeGoal = (id) => (data) => {
  data.goals = data.goals.filter((g) => g.id !== id);
  data.indicators = data.indicators.filter((i) => i.goalId !== id);
};

// ─────────────────────────────── 선행지표 입력 내용 (문자열) ↔ 지표
function draftOf(ind, isNew) {
  const num = (v) => (isNew ? "" : String(v));
  return {
    name: ind.name, type: ind.type, start: ind.start, end: ind.end,
    from: num(ind.from), to: num(ind.to),
    curve: ind.curve, ease: String(ind.ease), group: ind.group, step: String(ind.step ?? ""),
    done: ind.done, todos: ind.todos.map((t) => ({ ...t })),
  };
}
const TYPE_FIELDS = ["from", "to", "curve", "ease", "group", "step", "done", "todos"]; // 타입을 바꾸면 지워지는 내용
const typePart = (d) => JSON.stringify(TYPE_FIELDS.map((k) => d[k]));

// → { ind } 또는 { error, field }
function readDraft(d, goalId) {
  const fail = (field, error) => ({ field, error });
  const ind = newIndicator(goalId, d.type, d.start, d.end);
  ind.name = cleanName(d.name);
  if (!ind.name) return fail("name", "이름을 입력해주세요.");
  if (d.end < d.start) return fail("end", "목표월은 시작월보다 빠를 수 없어요.");
  if (d.type === TODO) {
    ind.todos = d.todos.map((t) => ({ ...t, name: cleanName(t.name) })).filter((t) => t.name);
    ind.done = d.done;
    return { ind };
  }
  ind.from = d.from.trim() ? parseNumber(d.from) : 0;
  if (ind.from == null) return fail("from", "시작 수치는 숫자로 입력해주세요.");
  ind.to = parseNumber(d.to);
  if (ind.to == null) return fail("to", "목표 수치를 숫자로 입력해주세요.");
  if (ind.to === ind.from) return fail("to", "목표 수치가 시작 수치와 같아요.");
  // 한 달짜리는 곡선이 없음
  if (d.start !== d.end) ind.curve = d.curve;
  if (ind.curve !== LINEAR) {
    ind.ease = parseNumber(d.ease);
    if (ind.ease == null || ind.ease < 1 || ind.ease > MAX_EASE) return fail("ease", `경사도는 1~${MAX_EASE} 사이로 입력해주세요.`);
  }
  ind.group = d.group;
  if (d.step.trim()) {
    ind.step = parseNumber(d.step);
    if (!(ind.step > 0)) return fail("step", "화살표 단위는 0보다 큰 숫자로 입력해주세요.");
  }
  return { ind };
}
// 고친 항목만 골라냄. 편집하는 동안 다른 곳에서 바뀐 값을 되돌리지 않게. 월별 수치와 완수월은 이 화면에서 고치지 않음
function changedFields(before, after) {
  return Object.fromEntries(Object.entries(after).filter(([k, v]) => k !== "values" && k !== "done" && JSON.stringify(v) !== JSON.stringify(before[k])));
}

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

// ─────────────────────────────── 월간 목표 그래프: 선 그래프 아래에 달마다 칸을 맞춘 표
//   원래 목표: 처음 세운 계획 / 기록: 지난달까지 / 새 목표: 이번 달부터, 지난달 기록에서 출발
function drawChart(box, ind) {
  const current = monthOf(new Date());
  const months = Array.from({ length: ind.end - ind.start + 1 }, (_, i) => ind.start + i);
  const rows = [{ cls: "is-plan", label: "원래 목표", at: (m) => milestone(ind, m) }];
  let note = "";
  if (current > ind.start) {
    rows.push({ cls: "is-record", label: "기록", at: (m) => (m < current ? valueAt(ind, m) : null) });
    const plan = replan(ind, Math.min(current, ind.end + 1));
    if (plan.done) note = "목표 수치에 도달했어요.";
    else if (current <= ind.end) {
      rows.push({ cls: "is-new", label: "새 목표", at: (m) => (m >= current ? plan.at(m) : null) });
      note = `새 목표는 ${monthTitle(current - 1)} 기록 ${fmt(plan.base)}에서 다시 계산했어요.`;
    }
  } else rows[0].label = "목표";

  const longest = Math.max(...rows.flatMap((r) => months.map((m) => (r.at(m) == null ? 0 : fmt(r.at(m)).length))));
  const colW = Math.max(36, longest * 7 + 8);
  const width = colW * months.length;
  const H = 120, PAD = 10;
  const all = [ind.from, ...rows.flatMap((r) => months.map(r.at).filter((v) => v != null))];
  const lo = Math.min(...all), hi = Math.max(...all);
  const ratio = (v) => (hi === lo ? 0 : (v - lo) / (hi - lo));
  const y = (v) => H - PAD - ratio(v) * (H - PAD * 2);
  const x = (m) => (m - ind.start + 0.5) * colW; // 시작월 앞은 왼쪽 끝
  const point = (m, v) => [Math.max(2, x(m)), y(v)];

  const table = box.createDiv({ cls: "goal-dash-chart" }).createEl("table");
  const plotRow = table.createEl("tr");
  plotRow.createEl("td");
  const cell = plotRow.createEl("td", { cls: "goal-dash-plot", attr: { colspan: String(months.length) } });
  const svgEl = (parent, tag, attrs) => {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    parent.appendChild(e);
    return e;
  };
  const svg = svgEl(cell, "svg", { width, height: H, viewBox: `0 0 ${width} ${H}`, "aria-hidden": "true" }); // 수치는 아래 표에 있음
  const bands = months.map((m) => svgEl(svg, "rect", { x: (m - ind.start) * colW, y: 0, width: colW, height: H, class: `goal-dash-band${m === current ? " is-now" : ""}` }));
  svgEl(svg, "line", { x1: 0, x2: width, y1: H - 0.5, y2: H - 0.5, class: "goal-dash-axis" });
  for (const r of rows) {
    const points = months.filter((m) => r.at(m) != null).map((m) => point(m, r.at(m)));
    // 새 목표는 지난달 기록에서, 나머지는 시작 수치에서 이어짐
    const first = r.cls === "is-new" ? point(current - 1, valueAt(ind, current - 1)) : point(ind.start - 1, ind.from);
    svgEl(svg, "polyline", { points: [first, ...points].map((p) => p.join(",")).join(" "), class: `goal-dash-series ${r.cls}` });
    if (r.cls !== "is-plan") for (const [cx, cy] of points) svgEl(svg, "circle", { cx, cy, r: 4, class: `goal-dash-dot ${r.cls}` });
  }

  const cols = months.map(() => []);
  const headRow = table.createEl("tr");
  headRow.createEl("th");
  months.forEach((m, i) => {
    const first = i === 0 || m % 12 === 0;
    const th = headRow.createEl("th", { text: `${first ? `${pad(Math.floor(m / 12) % 100)}.` : ""}${(m % 12) + 1}`, attr: { scope: "col", "aria-label": monthTitle(m) } });
    th.style.minWidth = th.style.width = `${colW}px`;
    th.toggleClass("is-now", m === current);
    cols[i].push(th);
  });
  for (const r of rows) {
    const tr = table.createEl("tr");
    const th = tr.createEl("th", { attr: { scope: "row" } });
    th.createSpan({ cls: `goal-dash-key ${r.cls}` });
    th.createSpan({ text: r.label });
    months.forEach((m, i) => {
      const v = r.at(m);
      const td = tr.createEl("td", { text: v == null ? "" : fmt(v) });
      td.toggleClass("is-now", m === current);
      cols[i].push(td);
    });
  }
  // 가리킨 달의 칸을 그래프와 표에서 함께 강조
  const hover = (index) => {
    cols.forEach((cells, i) => cells.forEach((c) => c.toggleClass("is-hover", i === index)));
    bands.forEach((b, i) => b.classList.toggle("is-hover", i === index));
  };
  cols.forEach((cells, i) => [...cells, bands[i]].forEach((c) => c.addEventListener("pointerenter", () => hover(i))));
  table.addEventListener("pointerleave", () => hover(-1));
  if (note) box.createDiv({ cls: "goal-dash-faint", text: note });
}

// ─────────────────────────────── 화면
// `${path}:${lineStart}` → 보던 화면. 저장 후 다시 그려져도 유지
//   month: 보는 달 (null 이면 이번 달), pages: 월간 뷰 위에 쌓인 화면들
//   pending: 화살표로 바꾸고 아직 저장하지 않은 수치, edit: 입력 중인 칸 { key, value }, focus: 포커스가 있는 칸
//   memos: 아직 저장하지 않은 목표 메모 (목표 id → 입력한 글)
const viewState = new Map();

// ▼ shared/taps.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// iOS: 버튼을 연타하면 블록 바깥에 커서가 생기면서 노트 편집기에 포커스가 가고 키보드가 올라옴
// 탭의 기본 동작을 막고 click 만 직접 보냄. 입력칸은 포커스를 받아야 하므로 그대로 둠
const TAP_MOVE = 20; // 손가락이 이보다(px) 움직이면 탭이 아님
const TAP_AGAIN_MS = 700; // 탭하고 이 시간 안에는 연타 중으로 봄
let lastTap = -Infinity; // 블록 안을 마지막으로 탭한 시각. 저장으로 블록이 새로 그려져도 이어지게 전역에 둠
const FIELD = "select, textarea, input:not([type='checkbox'])";

// state.touching: 손가락이 닿아 있는지. 누르고 있는 버튼에는 is-pressed 가 붙음
function ownTaps(root, state) {
  const starts = new Map(); // 손가락 id → 누른 자리와 버튼
  const release = (t) => {
    const start = starts.get(t.identifier);
    starts.delete(t.identifier);
    state.touching = starts.size > 0;
    start?.button?.removeClass("is-pressed");
    return start;
  };
  root.addEventListener(
    "touchstart",
    (e) => {
      for (const t of e.changedTouches) {
        const button = t.target.closest("button");
        button?.addClass("is-pressed");
        starts.set(t.identifier, { x: t.clientX, y: t.clientY, button });
      }
      state.touching = true;
      // 연타 중이면 누르는 순간부터 막음. 첫 탭은 스크롤일 수 있으므로 막지 않음
      if (e.cancelable && !e.target.closest(FIELD) && performance.now() - lastTap < TAP_AGAIN_MS) e.preventDefault();
    },
    { passive: false }
  );
  root.addEventListener("touchcancel", (e) => [...e.changedTouches].forEach(release));
  root.addEventListener("touchend", (e) => {
    for (const t of e.changedTouches) {
      const start = release(t);
      if (!start || !e.cancelable) continue; // 스크롤이 시작됐으면 취소할 수 없음
      if (t.target.closest(FIELD)) {
        lastTap = -Infinity; // 입력칸은 키보드가 올라와야 함
        continue;
      }
      e.preventDefault();
      lastTap = performance.now();
      if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > TAP_MOVE) continue;
      // 기본 동작이 없으니 입력 중이던 칸에서도 직접 나옴
      const active = root.ownerDocument.activeElement;
      if (active !== root && root.contains(active) && active.matches(FIELD)) active.blur();
      t.target.closest("button, input, label")?.click();
    }
  });
}

// rootSelector: 블록의 바깥 요소 (".goal-dash" 등)
// 그래도 연타 중에 블록을 담은 편집기가 포커스를 받으면 바로 되돌림. 블록 바깥을 직접 탭한 것은 그대로 둠
function guardEditorFocus(plugin, rootSelector) {
  plugin.registerDomEvent(document, "touchstart", (e) => !e.target.closest?.(rootSelector) && (lastTap = -Infinity), { capture: true, passive: true });
  plugin.registerDomEvent(
    document,
    "focusin",
    (e) => {
      if (performance.now() - lastTap < TAP_AGAIN_MS && e.target.isContentEditable && e.target.querySelector(rootSelector)) e.target.blur();
    },
    true
  );
}
// ▲ shared/taps.js

function render(plugin, el, source, ctx) {
  let data = parseSource(source);
  const info = ctx.getSectionInfo(el);
  const editable = !!info;
  const sKey = `${ctx.sourcePath}:${info ? info.lineStart : "?"}`;
  // 위치를 모르는 블록(임베드 등)끼리 화면이 섞이지 않게 저장하지 않음
  const state = (editable && viewState.get(sKey)) || { view: null, month: null, pages: [], pending: [], timer: 0, edit: null, memos: new Map(), focus: null, savedAt: 0 };
  if (editable) viewState.set(sKey, state);

  const root = el.createDiv({ cls: "goal-dash" });
  // 라이브 프리뷰에서 클릭 시 소스 편집으로 전환되거나, 입력 중의 키가 노트 편집기로 넘어가지 않도록
  root.addEventListener("mousedown", (e) => e.stopPropagation());
  root.addEventListener("click", (e) => e.stopPropagation());
  ownTaps(root, state);
  // 숫자를 입력하다 바로 다른 버튼을 누르면, 버튼이 화면을 바꾸기 전에 입력을 마무리함
  let finishInput = null;
  root.addEventListener("click", () => finishInput?.(), true);
  for (const t of ["keydown", "keypress", "keyup", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"]) {
    root.addEventListener(t, (e) => e.target.closest?.("input, textarea, select, button") && e.stopPropagation());
  }
  root.addEventListener("focusin", (e) => (state.focus = e.target.dataset?.key ?? null));
  root.addEventListener("focusout", () =>
    setTimeout(() => {
      // 다시 그려져서 사라진 경우에는 새 화면에서 이어감
      if (root.isConnected && !root.contains(root.ownerDocument.activeElement)) state.focus = null;
    }, 0)
  );

  // 날이 바뀌면 이번 달·이번 주 수치를 다시 계산. 입력 중에는 건드리지 않음
  const typingMemo = () => {
    const doc = root.ownerDocument;
    const id = root.contains(doc.activeElement) && doc.hasFocus() ? doc.activeElement.dataset.memo : null;
    return id == null ? null : +id;
  };
  const view = { state, paint, typingMemo, refresh: () => !state.pages.length && !state.focus && paint() };
  const child = new MarkdownRenderChild(el);
  child.onload = () => plugin.views.add(view);
  const closePicker = () => picker && root.contains(picker.anchor) && picker.close();
  child.onunload = () => {
    closePicker();
    plugin.views.delete(view);
    if (state.memos.size) saveSoon(); // 메모를 입력하다 노트를 닫은 경우
  };
  ctx.addChild(child);

  // ── 저장. 성공하면 true
  async function commit(edit) {
    clearTimeout(state.timer);
    const pending = state.pending;
    state.pending = [];
    const memos = readyMemos();
    const raised = new Map(); // 함께 올라간 뒷달 안내
    const onRaise = (ind, months) => raised.set(ind.name, `${ind.name}: ${months.map(monthTitle).join(", ")} 수치도 ${fmt(valueAt(ind, months[0]))}(으)로 맞췄어요.`);
    const change = (d) => {
      if (edit?.(d) === false) return false;
      for (const p of pending) recordValue(p.ref, p.month, p.value, onRaise)(d); // 그사이 지운 지표면 넘어감
      for (const [id, memo] of memos) setMemo(id, memo)(d);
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
      console.error("goal-dashboard", e);
      saved = null;
    }
    if (saved == null) {
      // 다음 저장 때 다시. 그사이 또 바꾼 수치는 새것을 둠
      state.pending.unshift(...pending.filter((p) => !findPending(p.ref, p.month)));
      new Notice("저장하지 못했어요. 노트를 다시 열고 시도해주세요.");
      draw();
      return false;
    }
    for (const [id, memo] of memos) if (state.memos.get(id) === memo) state.memos.delete(id); // 저장하지 못했으면 남겨둠
    change(data);
    data = parseSource(serialize(data));
    state.savedAt = Date.now();
    for (const text of raised.values()) new Notice(text);
    return true;
  }
  const save = async (edit) => (await commit(edit)) && draw();

  const findPending = (ref, month) => state.pending.find((x) => x.month === month && x.ref.line === ref.line && x.ref.index === ref.index);
  const setNow = (ref, month, value) => {
    const p = findPending(ref, month);
    if (p) p.value = value;
    else state.pending.push({ ref, month, value });
    saveSoon();
  };
  // 바로 저장하면 블록이 새로 그려져 이어지는 클릭이 사라지므로 조금 뒤에 저장
  function saveSoon() {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.touching) return saveSoon(); // 손가락이 닿아 있으면 그 탭도 사라지므로, 뗀 뒤에
      if (state.pending.length || readyMemos().length) save();
    }, STEP_SAVE_MS);
  }
  // 저장할 메모. 입력 중인 것은 다 쓰고 칸에서 나올 때 저장
  function readyMemos() {
    const typing = [...plugin.views].filter((v) => v.state === state).map((v) => v.typingMemo());
    return [...state.memos].filter(([id]) => !typing.includes(id));
  }
  // 아직 저장하지 않은 수치까지 반영한 그 달의 현재 수치
  const withPending = (ind) => {
    const copy = { ...ind };
    for (const p of state.pending) if (findIndicator(data, p.ref) === ind) setValue(copy, p.month, p.value);
    return copy;
  };
  const nowOf = (ind, month) => valueAt(withPending(ind), month);

  // ── 화면 이동
  const push = (page) => {
    state.pages.push(page);
    draw();
  };
  const pop = () => {
    state.pages.pop();
    draw();
  };
  const openGoal = (id) => push({ kind: "goal", id });
  function openIndicator(goalId, ind) {
    let base = ind && { ...ind };
    if (!base) {
      const start = state.month ?? monthOf(new Date());
      base = newIndicator(goalId, NUMBER, start, start);
    }
    const draft = draftOf(base, !ind);
    // goalId 가 없으면(월 뷰에서 추가) 페이지에서 목표를 고름
    push({ kind: "indicator", goalId, pickGoal: goalId == null, ref: ind ? refOf(data, ind) : null, base, draft, initial: JSON.stringify(draft) });
  }

  // ── 부품
  const button = (parent, text, fn, cls = "") => {
    const b = parent.createEl("button", { cls: `goal-dash-button ${cls}`, text, attr: { type: "button" } });
    b.addEventListener("click", fn);
    return b;
  };
  const iconButton = (parent, icon, label, fn, key) => {
    const b = parent.createEl("button", { cls: "goal-dash-icon clickable-icon", attr: { type: "button", "aria-label": label } });
    if (key) b.dataset.key = key;
    setIcon(b, icon);
    b.addEventListener("click", fn);
    return b;
  };
  const link = (parent, cls, text, fn) => {
    const b = parent.createEl("button", { cls: `goal-dash-link ${cls}`, text, attr: { type: "button" } });
    b.addEventListener("click", fn);
    return b;
  };
  const checkbox = (parent, checked, label, key, fn) => {
    const c = parent.createEl("input", { cls: "goal-dash-check", attr: { type: "checkbox", "aria-label": label } });
    c.checked = checked;
    c.dataset.key = key;
    c.disabled = !editable || !fn;
    c.addEventListener("change", () => fn(c.checked));
    return c;
  };

  // 저장하면 옵시디언이 블록을 새로 그리는데, 그 시점이 저장이 끝나기 전일 수도 후일 수도 있음
  // 그래서 화면을 바꿀 때는 같은 블록을 보여주는 화면을 모두 다시 그림 (나란히 연 같은 노트도 포함)
  function draw() {
    paint();
    for (const v of plugin.views) if (v !== view && v.state === state) v.paint();
  }

  function paint() {
    closePicker();
    root.empty();
    let page = state.pages[state.pages.length - 1];
    const goalId = page?.kind === "goal" ? page.id : page?.goalId;
    if (page && goalId != null && !data.goals.some((g) => g.id === goalId)) {
      // 다른 곳에서 지운 목표. 방금 저장했다면 이 화면만 아직 옛 내용일 수 있으므로 보던 화면은 남겨둠
      if (Date.now() - state.savedAt > REDRAW_MS) state.pages = [];
      page = null;
    }
    if (!page) (viewNow() === "year" ? drawYear : drawMonth)();
    else if (page.kind === "goal") drawGoal(page);
    else drawIndicator(page);

    if (state.focus && Date.now() - state.savedAt < REDRAW_MS) {
      const key = state.focus;
      // 블록이 화면에 붙은 뒤에 포커스를 되돌림
      setTimeout(() => {
        const target = [...root.querySelectorAll("[data-key]")].find((x) => x.dataset.key === key);
        if (target && !root.contains(root.ownerDocument.activeElement)) target.focus({ preventScroll: true });
      }, 0);
    }
  }

  // ── 연 뷰·월 뷰의 머리: ‹ 2027년 › … [연|월] [+ 추가]
  // 두 뷰가 보고 있는 달(state.month)을 같이 써서, 뷰를 바꿔도 보던 해가 이어짐
  const viewNow = () => state.view ?? data.view;
  function drawHead({ title, by, unit, today, isToday, add }) {
    const current = monthOf(new Date());
    const go = (m) => {
      state.month = m === current ? null : m;
      draw();
    };
    const month = state.month ?? current;
    const head = root.createDiv({ cls: "goal-dash-head is-main" });
    iconButton(head, "chevron-left", `이전 ${unit}`, () => go(month - by));
    if (by === 1) {
      // 월 뷰: 누르면 월 선택기로 한 번에 이동
      const b = head.createEl("button", { cls: "goal-dash-title is-nav", text: title, attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" } });
      b.addEventListener("click", () => {
        if (picker?.anchor === b) return picker.close(true);
        openMonthPicker(b, { label: "이동할 월", value: month, onPick: go });
      });
    } else head.createSpan({ cls: "goal-dash-title is-nav", text: title });
    iconButton(head, "chevron-right", `다음 ${unit}`, () => go(month + by));
    if (!isToday) button(head, today, () => go(current), "is-small");
    const right = head.createDiv({ cls: "goal-dash-right" });
    // 블록에 `view: year` 로 저장돼 다음에 열어도 유지 (habit-calendar 와 같은 방식)
    const seg = right.createDiv({ cls: "goal-dash-views", attr: { role: "group" } });
    for (const [v, icon, label] of [["year", "list", "연 뷰"], ["month", "calendar-days", "월 뷰"]]) {
      const on = viewNow() === v;
      const b = iconButton(seg, icon, label, () => {
        if (on) return;
        state.view = v;
        draw();
        if (editable) save((d) => void (d.view = v));
      });
      b.toggleClass("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (editable) button(right, ...add);
  }
  const drawUnread = () => data.unread && root.createDiv({ cls: "goal-dash-warning", text: `읽지 못한 줄이 ${data.unread}개 있어요. 블록의 원문을 확인해주세요.` });

  // ── 월 뷰: 선행지표가 한 줄씩. 순서는 목표 순서 → 목표 안의 순서
  function drawMonth() {
    const now = new Date();
    const current = monthOf(now);
    const month = state.month ?? current;
    drawHead({
      title: monthTitle(month), by: 1, unit: "달", today: "이번 달", isToday: month === current,
      add: data.goals.length ? ["+ 선행지표", () => openIndicator(null, null)] : ["+ 목표", () => editGoal(null)],
    });

    const live = data.indicators.map(withPending);
    const plan = monthPlan(live, month, weekFraction(month, data.weekStart, now), current);
    const list = data.goals.flatMap((goal) => data.indicators.filter((i) => i.goalId === goal.id && isActive(i, month)));
    const left = list.filter((i) => i.type === NUMBER || !isPast(doneMonthOf(i), month));
    for (const ind of left) {
      if (ind.type === NUMBER) numberRow(root, ind, plan.get(live[data.indicators.indexOf(ind)]), month, month === current);
      else todoRow(root, ind, month);
    }
    if (!left.length) {
      const text = !data.goals.length ? "아직 목표가 없어요." : list.length ? "이전 달까지 모두 마쳤어요." : "이 달에는 선행지표가 없어요.";
      root.createDiv({ cls: "goal-dash-empty", text });
    }
    drawUnread();
  }
  // 선행지표 이름 옆의 목표 이름. 누르면 목표 페이지로
  const goalLink = (parent, ind) => {
    const goal = data.goals.find((g) => g.id === ind.goalId);
    link(parent, "is-goal", goal.name, () => openGoal(goal.id)).setAttribute("aria-label", `목표: ${goal.name}`);
  };

  // 이름 | 시작 [막대] 목표. 막대는 goal-meter 와 같은 모양: 가운데 현재 수치, 오른쪽 끝에 옅게 주간 목표
  // goal-meter 가 <meter> 를 찾아 바꾸므로 <meter> 대신 div 로 그림
  function numberRow(parent, ind, p, month, isCurrent) {
    const ref = refOf(data, ind);
    const key = `now:${ind.goalId}:${ref.index}:${month}`;
    const row = parent.createDiv({ cls: "goal-dash-row is-number" });
    const name = row.createDiv({ cls: "goal-dash-name" });
    link(name, "", ind.name, () => openIndicator(ind.goalId, ind));
    if (ind.group != null) name.createSpan({ cls: "goal-dash-tag", text: `그룹 ${ind.group}` });
    goalLink(name, ind);

    const meter = row.createDiv({ cls: "goal-dash-meter" });
    meter.createSpan({ cls: "goal-dash-min", text: fmt(p.min), attr: { "aria-label": "이 달 시작 수치" } });
    const bar = meter.createDiv({ cls: "goal-dash-bar" });
    const track = bar.createDiv({
      cls: "goal-dash-track",
      attr: { role: "meter", "aria-label": `${ind.name} 이 달 달성률`, "aria-valuemin": "0", "aria-valuemax": "100" },
    });
    const fill = track.createDiv({ cls: "goal-dash-fill" });
    if (isCurrent) {
      track.createDiv({ cls: "goal-dash-line" }).style.left = `${p.line}%`;
      bar.createSpan({ cls: "goal-dash-week", text: fmt(p.week), attr: { "aria-label": `이번 주 목표 ${fmt(p.week)}` } });
    }
    meter.createSpan({ cls: "goal-dash-max", text: fmt(p.max), attr: { "aria-label": "이 달 목표 수치" } });
    // 막대의 왼쪽·오른쪽 1/3 이 줄이기·늘리기 버튼, 가운데는 직접 입력
    const side = (cls, icon, label, dir, k) => {
      const b = iconButton(bar, icon, `${ind.name} ${label}`, () => step(dir), `${key}:${k}`);
      b.addClass("goal-dash-side", cls);
      return b;
    };
    const minus = editable && side("is-minus", "chevron-left", "1칸 줄이기", -1, "-");
    const plus = editable && side("is-plus", "chevron-right", "1칸 늘리기", 1, "+");

    let value = nowOf(ind, month);
    const floor = nowOf(ind, month - 1); // 앞 달 수치. 이보다 뒤로 갈 수 없음
    const show = () => {
      for (const [dir, b] of [[-1, minus], [1, plus]]) if (b) b.setAttribute("aria-disabled", String(value === floor && dir !== directionOf(ind)));
      const percent = p.min === p.max ? (isBehind(ind, value, p.max) ? 0 : 100) : percentOf(p.min, p.max, value);
      fill.style.width = `${percent}%`;
      bar.dataset.pace = paceOf(percent, p.line);
      track.setAttribute("aria-valuenow", String(Math.floor(percent)));
    };
    show();
    if (!editable) {
      bar.createSpan({ cls: "goal-dash-value", text: String(value) });
      return;
    }
    const step = (dir) => {
      state.edit = null;
      // 단위를 정하지 않았으면 수치의 마지막 자리만큼 (정수면 1)
      const size = ind.step ?? 1 / 10 ** Math.max(digitsOf(ind), decimals(value));
      const next = roundTo(value + dir * size, Math.max(decimals(value), decimals(size)));
      value = isBehind(ind, next, floor) ? floor : next;
      input.value = String(value);
      show();
      setNow(ref, month, value);
    };
    const input = bar.createEl("input", {
      cls: "goal-dash-value",
      attr: { type: "text", inputmode: "decimal", enterkeyhint: "done", autocomplete: "off", "aria-label": `${ind.name} 현재 수치` },
    });
    minus.after(input); // Tab 이 줄이기 → 입력 → 늘리기 순서로 가게
    input.dataset.key = key;
    input.value = state.edit?.key === key ? state.edit.value : String(value);

    input.addEventListener("focus", () => state.edit?.key !== key && input.select());
    input.addEventListener("input", () => {
      state.edit = { key, value: input.value };
      input.toggleClass("is-invalid", input.value.trim() !== "" && parseNumber(input.value) == null);
    });
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        step(e.key === "ArrowUp" ? 1 : -1);
      } else if (e.key === "Enter") input.blur();
      else if (e.key === "Escape") {
        state.edit = null;
        input.value = String(value);
        input.blur();
      }
    });
    input.addEventListener("blur", () => {
      const finish = () => {
        if (finishInput !== finish) return; // 이미 마무리함
        finishInput = null;
        if (!input.isConnected) return; // 입력 중에 다시 그려져 사라진 칸. 새 칸에서 이어서 입력
        if (state.edit?.key === key) state.edit = null;
        // 비우면 이 달의 기록을 지우고 앞 달 수치를 따라감
        if (!input.value.trim() && withPending(ind).values.some(([x]) => x === month)) {
          value = floor;
          show();
          setNow(ref, month, null);
        }
        let next = parseNumber(input.value);
        if (next != null && next !== value && isBehind(ind, next, floor)) {
          const limit = directionOf(ind) > 0 ? "적게" : "크게";
          new Notice(`이전 달 수치(${fmt(floor)})보다 ${limit} 입력할 수 없어요.`);
          next = floor;
        }
        input.removeClass("is-invalid");
        if (next != null && next !== value) {
          value = next;
          show();
          setNow(ref, month, value);
        }
        input.value = String(value);
      };
      finishInput = finish;
      setTimeout(finish, 0);
    });
  }

  function todoRow(parent, ind, month) {
    const ref = refOf(data, ind);
    const key = `todo:${ind.goalId}:${ref.index}:${month}`;
    const row = parent.createDiv({ cls: "goal-dash-row is-todo" });
    const total = ind.todos.length;
    const done = doneMonthOf(ind) === month; // 이 뒤의 달에 끝낸 것은 아직 안 한 것으로 보임
    // 체크하면 보고 있는 달이 완수월이 됨
    const doneBy = (checked) => (checked ? month : null);
    // 하위 할 일이 있으면 그것으로 달성 여부가 정해지므로 직접 누를 수 없음
    checkbox(row, done, ind.name, key, total ? null : (checked) => save(patchIndicator(ref, { done: doneBy(checked) })));
    const name = row.createDiv({ cls: "goal-dash-name" });
    link(name, done ? "is-done" : "", ind.name, () => openIndicator(ind.goalId, ind));
    if (total) name.createSpan({ cls: "goal-dash-faint goal-dash-count", text: `${ind.todos.filter((t) => t.done != null && t.done <= month).length}/${total}` });
    goalLink(name, ind);
    if (!total) return;

    const list = parent.createDiv({ cls: "goal-dash-todos" });
    ind.todos.forEach((t, i) => {
      if (isPast(t.done, month)) return;
      const item = list.createEl("label", { cls: "goal-dash-todo" });
      checkbox(item, t.done === month, t.name, `${key}:${i}`, (checked) => save(toggleTodo(ref, i, t.name, doneBy(checked))));
      item.createSpan({ cls: `goal-dash-todo-name${t.done === month ? " is-done" : ""}`, text: t.name });
    });
  }

  // ── 목표 페이지
  function editGoal(goal) {
    new GoalModal(plugin.app, { goal }, async (value) => {
      if (goal) {
        return save((d) => {
          const g = d.goals.find((x) => x.id === goal.id);
          if (!g) return false;
          Object.assign(g, value);
        });
      }
      let id = null;
      const saved = await commit((d) => {
        id = id ?? nextGoalId(d); // 파일에 적용할 때 정한 id 를 화면에도 그대로 씀
        d.goals.push({ id, ...value });
      });
      if (saved) openGoal(id);
    }).open();
  }

  const periodText = (goalId) => [...new Set((goalPeriod(goalId, data.indicators) ?? []).map(monthKey))].join(" ~ ");

  // ── 연 뷰: 기간이 그 해에 걸치는 목표. 선행지표가 없는 목표는 기간이 없으므로 모든 해의 아래에
  function drawYear() {
    const current = monthOf(new Date());
    const year = Math.floor((state.month ?? current) / 12);
    drawHead({
      title: `${year}년`, by: 12, unit: "해", today: "올해", isToday: year === Math.floor(current / 12),
      add: ["+ 목표", () => editGoal(null)],
    });
    const period = new Map(data.goals.map((g) => [g, goalPeriod(g.id, data.indicators)]));
    const inYear = data.goals.filter((g) => period.get(g) && period.get(g)[0] <= year * 12 + 11 && period.get(g)[1] >= year * 12);
    const bare = data.goals.filter((g) => !period.get(g));
    if (inYear.length) goalList(inYear);
    else root.createDiv({ cls: "goal-dash-empty", text: data.goals.length ? "이 해에는 목표가 없어요." : "아직 목표가 없어요. '+ 목표'로 추가해보세요." });
    if (bare.length) {
      root.createDiv({ cls: "goal-dash-label goal-dash-subhead", text: "선행지표가 없는 목표" });
      goalList(bare);
    }
    drawUnread();
  }

  function goalList(goals) {
    const box = root.createDiv({ cls: "goal-dash-list" });
    goals.forEach((goal, i) => {
      const row = box.createDiv({ cls: "goal-dash-item" });
      if (editable && goals.length > 1) gripButton(box, row, goals, i);
      const b = link(row, "is-item", "", () => openGoal(goal.id));
      b.createDiv({ cls: "goal-dash-item-name", text: goal.name });
      const count = data.indicators.filter((x) => x.goalId === goal.id).length;
      if (count) b.createDiv({ cls: "goal-dash-faint", text: `${periodText(goal.id)} · 선행지표 ${count}개` });
    });
  }

  // 줄 왼쪽 손잡이: 끌거나 ↑↓ 키로 순서 변경 (k-cals 의 하루 목록과 같은 방식)
  function gripButton(box, row, goals, i) {
    const goal = goals[i];
    const grip = iconButton(row, "grip-vertical", `${goal.name} 순서 바꾸기`, () => {}, `grip:${goal.id}`);
    grip.addClass("goal-dash-grip");
    const move = (to) => save(moveGoal(goal.id, goals[to].id, to > i));
    grip.addEventListener("keydown", (e) => {
      const by = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (!by) return;
      e.preventDefault();
      if (goals[i + by]) move(i + by);
    });
    // 모바일에서 사이드바 열기 제스처로 넘어가지 않도록
    for (const t of ["touchstart", "touchmove"]) grip.addEventListener(t, (e) => e.stopPropagation(), { passive: true });
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const doc = root.ownerDocument;
      const rows = [...box.children];
      const rects = rows.map((x) => x.getBoundingClientRect());
      let to = i;
      row.addClass("is-dragging");
      box.addClass("is-sorting");
      const onMove = (e) => {
        if (e.pointerId !== ev.pointerId) return;
        if (!row.isConnected) return stop(); // 끄는 중에 다시 그려짐
        e.preventDefault();
        const dy = Math.max(rects[0].top - rects[i].top, Math.min(rects[rects.length - 1].bottom - rects[i].bottom, e.clientY - ev.clientY));
        // 끄는 줄의 끝이 다른 줄의 가운데를 넘으면 그 자리로
        const mid = (x) => (x.top + x.bottom) / 2;
        to = i + rects.filter((x, n) => n > i && rects[i].bottom + dy > mid(x)).length - rects.filter((x, n) => n < i && rects[i].top + dy < mid(x)).length;
        rows.forEach((x, n) => {
          const shift = n === i ? dy : n > i && n <= to ? -rects[i].height : n < i && n >= to ? rects[i].height : 0;
          x.style.transform = shift ? `translateY(${shift}px)` : "";
        });
      };
      const stop = () => {
        doc.removeEventListener("pointermove", onMove, true);
        doc.removeEventListener("pointerup", onUp, true);
        doc.removeEventListener("pointercancel", onUp, true);
      };
      const onUp = (e) => {
        if (e.pointerId !== ev.pointerId) return;
        stop();
        if (!row.isConnected) return;
        if (e.type === "pointerup" && to !== i) return move(to); // 저장되면 새 순서로 다시 그려짐
        row.removeClass("is-dragging");
        box.removeClass("is-sorting");
        for (const x of rows) x.style.transform = "";
      };
      doc.addEventListener("pointermove", onMove, true);
      doc.addEventListener("pointerup", onUp, true);
      doc.addEventListener("pointercancel", onUp, true);
    });
  }

  // 목표 메모: 입력칸이 글에 맞춰 늘어나고, 칸에서 나오면 저장
  function drawMemo(goal) {
    if (!editable) {
      if (goal.memo) root.createDiv({ cls: "goal-dash-memo-text", text: goal.memo });
      return;
    }
    const box = root.createDiv({ cls: "goal-dash-memo" });
    const input = box.createEl("textarea", { attr: { rows: "1", placeholder: "메모를 입력하세요", "aria-label": `${goal.name} 메모` } });
    input.dataset.key = `memo:${goal.id}`;
    input.dataset.memo = String(goal.id);
    const show = (text) => {
      input.value = text;
      fit();
    };
    // 같은 글을 담은 숨은 글상자(::after)가 높이를 정함. 화면에 붙기 전이나 폭이 바뀔 때도 맞음
    const fit = () => (box.dataset.text = input.value);
    show(state.memos.get(goal.id) ?? goal.memo ?? "");
    input.addEventListener("input", () => {
      state.memos.set(goal.id, input.value);
      fit();
    });
    input.addEventListener("keydown", (e) => e.key === "Escape" && !e.isComposing && input.blur());
    input.addEventListener("blur", () => {
      if (!input.isConnected || !state.memos.has(goal.id)) return;
      if (cleanMemo(input.value) !== (goal.memo ?? "")) return saveSoon();
      state.memos.delete(goal.id); // 바뀐 내용이 없음
      show(goal.memo ?? "");
    });
  }

  function drawGoal(page) {
    const goal = data.goals.find((g) => g.id === page.id);
    const list = data.indicators.filter((i) => i.goalId === goal.id);
    const head = root.createDiv({ cls: "goal-dash-head" });
    iconButton(head, "arrow-left", "뒤로", pop);
    head.createSpan({ cls: "goal-dash-title", text: goal.name });
    head.createSpan({ cls: "goal-dash-faint", text: periodText(goal.id) });
    if (editable) {
      iconButton(head, "pencil", "목표 수정", () => editGoal(goal));
      iconButton(head, "trash-2", "목표 삭제", () =>
        new ConfirmModal(plugin.app, {
          title: "목표 삭제",
          text: `'${goal.name}' 목표를 삭제할까요? ${list.length ? `연결된 선행지표 ${list.length}개와 그 기록도 모두 함께 삭제되며, ` : ""}되돌릴 수 없어요.`,
          ok: "삭제",
          onOk: async () => {
            if (!(await commit(removeGoal(goal.id)))) return;
            state.pages = [];
            draw();
          },
        }).open()
      );
      button(head, "+ 선행지표", () => openIndicator(goal.id, null), "is-end");
    }
    drawMemo(goal);
    if (!list.length) root.createDiv({ cls: "goal-dash-empty", text: "아직 선행지표가 없어요. '+ 선행지표'로 추가해보세요." });
    list.forEach((ind, i) => {
      const ref = refOf(data, ind);
      const row = root.createDiv({ cls: "goal-dash-item" });
      const b = link(row, "is-item", "", () => openIndicator(goal.id, ind));
      const name = b.createDiv({ cls: "goal-dash-name" });
      name.createSpan({ text: ind.name });
      if (ind.group != null) name.createSpan({ cls: "goal-dash-tag", text: `그룹 ${ind.group}` });
      const period = ind.start === ind.end ? monthKey(ind.start) : `${monthKey(ind.start)} ~ ${monthKey(ind.end)}`;
      const now = nowOf(ind, monthOf(new Date()));
      const progress =
        ind.type === NUMBER
          ? `${fmt(ind.from)} → ${fmt(ind.to)} · 현재 ${fmt(now)} (${Math.floor(percentOf(ind.from, ind.to, now))}%)`
          : ind.todos.length
            ? `할 일 ${ind.todos.filter((t) => t.done != null).length}/${ind.todos.length}`
            : ind.done != null ? `${monthKey(ind.done)} 완수` : "미완수";
      b.createDiv({ cls: "goal-dash-faint", text: `${period} · ${progress}` });
      if (editable && list.length > 1) {
        const up = iconButton(row, "chevron-up", `${ind.name} 위로`, () => save(moveIndicator(ref, -1)));
        const down = iconButton(row, "chevron-down", `${ind.name} 아래로`, () => save(moveIndicator(ref, 1)));
        up.disabled = i === 0;
        down.disabled = i === list.length - 1;
      }
    });
    if (editable && list.some((i) => i.group != null)) {
      root.createDiv({ cls: "goal-dash-hint", text: "같은 그룹은 위에서부터 순서대로 주간 목표가 채워져요." });
    }
  }

  // ── 선행지표 페이지 (새로 만들기·수정)
  function drawIndicator(page) {
    const d = page.draft;
    const isNew = !page.ref;
    const isDirty = () => JSON.stringify(d) !== page.initial;
    const head = root.createDiv({ cls: "goal-dash-head" });
    iconButton(head, "arrow-left", "뒤로", () => {
      if (!isDirty()) return pop();
      new ConfirmModal(plugin.app, { title: "저장하지 않고 나가기", text: "바꾼 내용이 저장되지 않아요. 나갈까요?", ok: "나가기", onOk: pop }).open();
    });
    head.createSpan({ cls: "goal-dash-title", text: isNew ? "새 선행지표" : page.base.name });
    if (!isNew) head.createSpan({ cls: "goal-dash-faint", text: data.goals.find((g) => g.id === page.goalId).name });

    const form = root.createDiv({ cls: "goal-dash-form" });
    const fields = {};
    const field = (parent, label) => {
      const f = parent.createDiv({ cls: "goal-dash-field" });
      f.createDiv({ cls: "goal-dash-label", text: label });
      return f.createDiv({ cls: "goal-dash-control" });
    };
    const textInput = (parent, name, label, attr = {}, onInput) => {
      const input = parent.createEl("input", { attr: { type: "text", autocomplete: "off", "aria-label": label, ...attr } });
      input.value = d[name];
      input.disabled = !editable;
      input.addEventListener("input", () => {
        d[name] = input.value;
        showError(null);
        onInput?.();
      });
      fields[name] = input;
      return input;
    };
    const segment = (parent, options, value, onPick) => {
      const seg = parent.createDiv({ cls: "goal-dash-seg", attr: { role: "group" } });
      for (const [v, text] of options) {
        const b = seg.createEl("button", { text, attr: { type: "button", "aria-pressed": String(v === value) } });
        b.toggleClass("is-active", v === value);
        b.disabled = !editable;
        b.addEventListener("click", () => v !== value && onPick(v));
      }
    };

    if (isNew) {
      const select = field(form, "목표").createEl("select", { cls: "dropdown goal-dash-goal-select", attr: { "aria-label": "목표" } });
      if (page.goalId == null) select.createEl("option", { text: "목표를 선택해주세요", attr: { value: "" } });
      for (const g of data.goals) select.createEl("option", { text: g.name, attr: { value: String(g.id) } });
      select.value = String(page.goalId ?? "");
      select.disabled = !page.pickGoal; // 목표 페이지에서 추가하면 그 목표로 정해져 있음
      select.addEventListener("change", () => {
        page.goalId = +select.value;
        d.group = null; // 그룹은 목표마다 따로임
        draw();
        root.querySelector(".goal-dash-goal-select")?.focus();
      });
      fields.goal = select;
    }
    textInput(field(form, "이름"), "name", "이름", { placeholder: "예: 듀오링고 일본어" });

    const typeBox = field(form, "타입");
    const types = [[NUMBER, "숫자형"], [TODO, "투두형"]];
    if (!isNew) typeBox.createSpan({ text: types[d.type][1] });
    else {
      segment(typeBox, types, d.type, (type) => {
        const empty = draftOf(newIndicator(page.goalId, type, d.start, d.end), true);
        const change = () => {
          d.type = type;
          for (const k of TYPE_FIELDS) d[k] = empty[k];
          draw();
        };
        if (typePart(d) === typePart(empty)) return change(); // 지워질 내용이 없음
        new ConfirmModal(plugin.app, { title: "타입 바꾸기", text: "타입을 바꾸면 아래에 작성한 내용이 초기화돼요. 바꿀까요?", ok: "바꾸기", onOk: change }).open();
      });
    }

    // 시작월을 고르면 목표월도 같은 달이 됨. 둘 다 비울 수 없음
    const months = form.createDiv({ cls: "goal-dash-pair" });
    const monthButton = (name, label, options) => {
      const b = field(months, label).createEl("button", { cls: "goal-dash-month", attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" } });
      const text = b.createSpan();
      setIcon(b.createSpan({ cls: "goal-dash-month-icon" }), "calendar");
      b.disabled = !editable;
      b.addEventListener("click", () => {
        if (picker?.anchor === b) return picker.close(true);
        openMonthPicker(b, { label, value: d[name], range: [d.start, d.end], ...options() });
      });
      fields[name] = b;
      return () => {
        text.setText(monthTitle(d[name]));
        b.setAttribute("aria-label", `${label} ${monthTitle(d[name])}`);
      };
    };
    const showStart = monthButton("start", "시작월", () => ({ onPick: (m) => m !== d.start && setMonths(m, m) }));
    const showEnd = monthButton("end", "목표월", () => ({
      min: d.start,
      extra: { text: "시작월과 같게", month: d.start },
      onPick: (m) => setMonths(d.start, m),
    }));
    const setMonths = (start, end) => {
      d.start = start;
      d.end = end;
      showStart();
      showEnd();
      showError(null);
      drawCurve();
    };
    showStart();
    showEnd();

    let curveBox = null;
    let previewBox = null;
    if (d.type === NUMBER) {
      const nums = form.createDiv({ cls: "goal-dash-pair" });
      const attr = { inputmode: "decimal" };
      textInput(field(nums, "시작 수치"), "from", "시작 수치", { ...attr, placeholder: "0" }, () => drawPreview());
      textInput(field(nums, "목표 수치"), "to", "목표 수치", { ...attr, placeholder: "예: 70" }, () => drawPreview());
      textInput(field(nums, "화살표 단위"), "step", "화살표 단위", { ...attr, placeholder: "자동" });
      curveBox = form.createDiv({ cls: "goal-dash-curve" });

      const groups = new Map();
      for (const i of data.indicators) {
        if (i.goalId !== page.goalId || i.group == null) continue;
        if (!groups.has(i.group)) groups.set(i.group, []);
        groups.get(i.group).push(i.name);
      }
      const fresh = Math.max(0, ...groups.keys()) + 1;
      const groupBox = field(form, "그룹");
      const select = groupBox.createEl("select", { cls: "dropdown", attr: { "aria-label": "그룹" } });
      select.createEl("option", { text: "없음", value: "" });
      for (const [id, names] of [...groups].sort((a, b) => a[0] - b[0])) select.createEl("option", { text: `그룹 ${id} · ${names.join(", ")}`, value: String(id) });
      select.createEl("option", { text: `새 그룹 (그룹 ${fresh})`, value: String(fresh) });
      select.value = String(d.group ?? "");
      select.disabled = !editable;
      select.addEventListener("change", () => (d.group = select.value ? +select.value : null));
      form.createDiv({ cls: "goal-dash-hint", text: "같은 그룹은 한꺼번에 하지 않고, 목표 페이지의 순서대로 하나씩 주간 목표가 채워져요." });
    } else drawTodos(form.createDiv({ cls: "goal-dash-field" }));

    // 곡선과 월간 목표. 한 달짜리면 곡선이 없음
    function drawCurve() {
      if (!curveBox) return;
      curveBox.empty();
      previewBox = null;
      if (d.start >= d.end) return;
      const control = field(curveBox, "곡선");
      segment(control, [[LINEAR, "리니어"], [EASE_IN, "ease-in"], [EASE_OUT, "ease-out"]], d.curve, (curve) => {
        d.curve = curve;
        drawCurve();
      });
      if (d.curve !== LINEAR) {
        const label = control.createEl("label", { cls: "goal-dash-ease", text: "경사도" });
        textInput(label, "ease", "경사도", { type: "number", min: "1", max: String(MAX_EASE), step: "0.1" }, () => drawPreview());
      }
      previewBox = curveBox.createDiv({ cls: "goal-dash-preview" });
      drawPreview();
    }
    function drawPreview() {
      if (!previewBox) return;
      previewBox.empty();
      const { ind } = readDraft({ ...d, name: "-" }, page.goalId);
      if (!ind) return;
      const saved = page.ref && findIndicator(data, page.ref);
      if (saved) {
        ind.values = withPending(saved).values;
        if (ind.from !== saved.from || ind.to !== saved.to) settleValues(ind); // 저장하면 맞춰질 모습으로
      }
      drawChart(previewBox, ind);
    }

    function drawTodos(box, focusLast) {
      box.empty();
      box.createDiv({ cls: "goal-dash-label", text: "하위 할 일" });
      d.todos.forEach((t, i) => {
        const row = box.createDiv({ cls: "goal-dash-todo-edit" });
        const name = row.createEl("input", { attr: { type: "text", placeholder: "할 일", "aria-label": "할 일 이름", autocomplete: "off" } });
        name.value = t.name;
        name.addEventListener("input", () => (t.name = name.value));
        name.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" || e.isComposing) return;
          e.preventDefault();
          add();
        });
        name.disabled = !editable;
        if (t.done != null) row.createSpan({ cls: "goal-dash-faint", text: `${monthKey(t.done)} 완수` });
        if (editable) {
          iconButton(row, "x", "할 일 삭제", () => {
            d.todos.splice(i, 1);
            drawTodos(box);
          });
        }
        if (focusLast && i === d.todos.length - 1) name.focus();
      });
      const add = () => {
        d.todos.push({ name: "", done: null });
        drawTodos(box, true);
      };
      if (editable) button(box, "+ 할 일", add, "is-small");
      const hint = !d.todos.length && d.done != null ? `${monthKey(d.done)}에 완수했어요. ` : "";
      box.createDiv({ cls: "goal-dash-hint is-below", text: `${hint}체크는 월간 뷰에서 해요.` });
    }

    const error = form.createDiv({ cls: "goal-dash-error", attr: { role: "alert" } });
    function showError(text) {
      error.setText(text ?? "");
    }
    drawCurve();
    if (!editable) return;

    const foot = form.createDiv({ cls: "goal-dash-foot" });
    if (!isNew) {
      button(foot, "삭제", () =>
        new ConfirmModal(plugin.app, {
          title: "선행지표 삭제",
          text: `'${page.base.name}' 선행지표를 삭제할까요?`,
          ok: "삭제",
          onOk: async () => (await commit(removeIndicator(page.ref))) && pop(),
        }).open(), "is-delete");
    }
    const ok = button(foot, isNew ? "추가" : "저장", async () => {
      const { ind, error: message, field: name } =
        page.goalId == null ? { error: "목표를 선택해주세요.", field: "goal" } : readDraft(d, page.goalId);
      if (!ind) {
        showError(message);
        fields[name]?.focus();
        return;
      }
      ok.disabled = true;
      const saved = await commit(isNew ? addIndicator(ind) : patchIndicator(page.ref, changedFields(page.base, ind)));
      if (!saved) return;
      state.pages = state.pages.filter((p) => p !== page);
      draw();
    }, "mod-cta");
  }

  paint();
}

// ─────────────────────────────── 다이얼로그
class GoalModal extends Modal {
  constructor(app, opts, onSubmit) {
    super(app);
    this.opts = opts;
    this.onSubmit = onSubmit;
  }
  onOpen() {
    const { goal } = this.opts;
    this.titleEl.setText(goal ? "목표 수정" : "새 목표");
    this.modalEl.addClass("goal-dash-modal");
    const c = this.contentEl;
    c.createDiv({ cls: "goal-dash-label", text: "이름" });
    const name = c.createEl("input", { attr: { type: "text", placeholder: "예: 🇯🇵 JLPT N3 합격", "aria-label": "이름", autocomplete: "off" } });
    name.value = goal?.name ?? "";
    const error = c.createDiv({ cls: "goal-dash-error", attr: { role: "alert" } });
    const submit = () => {
      const value = { name: cleanName(name.value) };
      if (!value.name) return error.setText("이름을 입력해주세요.");
      this.close();
      this.onSubmit(value);
    };
    name.addEventListener("input", () => error.setText(""));
    name.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      submit();
    });
    const btns = c.createDiv({ cls: "modal-button-container" });
    btns.createEl("button", { cls: "mod-cta", text: goal ? "저장" : "추가" }).addEventListener("click", submit);
    btns.createEl("button", { text: "취소" }).addEventListener("click", () => this.close());
    setTimeout(() => name.focus(), 0);
  }
  onClose() {
    this.contentEl.empty();
  }
}

// ▼ shared/confirm-modal.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// opts: { title, text, ok(버튼 글자), onOk }. obsidian 의 Modal 을 씀
class ConfirmModal extends Modal {
  constructor(app, opts) {
    super(app);
    this.opts = opts;
  }
  onOpen() {
    const { title, text, ok, onOk } = this.opts;
    this.titleEl.setText(title);
    this.contentEl.createEl("p", { text });
    const btns = this.contentEl.createDiv({ cls: "modal-button-container" });
    btns.createEl("button", { cls: "mod-warning", text: ok }).addEventListener("click", () => {
      this.close();
      onOk();
    });
    const cancel = btns.createEl("button", { text: "취소" });
    cancel.addEventListener("click", () => this.close());
    setTimeout(() => cancel.focus(), 0);
  }
  onClose() {
    this.contentEl.empty();
  }
}
// ▲ shared/confirm-modal.js

module.exports = class GoalDashboardPlugin extends Plugin {
  onload() {
    this.views = new Set(); // 화면에 떠 있는 블록들
    guardEditorFocus(this, ".goal-dash");
    this.registerMarkdownCodeBlockProcessor("goal-dashboard", (source, el, ctx) => render(this, el, source, ctx));
    let today = todayKey();
    this.registerInterval(
      window.setInterval(() => {
        const now = todayKey();
        if (now === today) return;
        today = now;
        for (const v of this.views) v.refresh();
      }, 60 * 1000)
    );
  }
  onunload() {
    picker?.close();
  }
};

// 테스트용
Object.assign(module.exports, { parseSource, serialize, applyToText, splitFields, milestone, replan, valueAt, setValue, recordValue, monthPlan, weekFraction, percentOf, paceOf, readDraft, draftOf, changedFields, refOf, findIndicator, patchIndicator, toggleTodo, addIndicator, removeIndicator, moveIndicator, moveGoal, nextGoalId, setMemo, removeGoal, parseMonth, monthKey, render });

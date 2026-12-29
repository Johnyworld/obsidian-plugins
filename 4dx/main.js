const { Plugin, MarkdownRenderChild, Menu, Modal, Notice, TFile, setIcon } = require("obsidian");

// 후행지표(lag) ← 가중목(wig) ← 선행지표(lead) ← 책무공약(promise). 아래 것이 위의 id 를 가리킴
// 판정 규칙은 grayboard 의 목표 기능과 같음

// ─────────────────────────────── 상수·숫자·날짜
const SAVE_SOON_MS = 600; // 입력칸에서 나오고 저장하기까지
const REDRAW_MS = 1500; // 저장 뒤 이 시간 안에 다시 그려지면 저장 때문으로 봄
const MAX_CHIPS = 20; // 카드에 보여줄 주기 수
const RECENT = 5; // 후행지표 카드의 그래프에 그릴 기록 수
const UNITS = ["%", "건", "회", "원", "명", "만 명"];

const WIG_TYPES = ["개선", "유지", "증감"];
const METHODS = {
  합계: "주기 안의 기록을 모두 더해 목표와 비교해요.",
  평균: "주기 안의 기록을 평균 내어 목표와 비교해요.",
  최대: "주기 안에서 가장 큰 기록을 목표와 비교해요.",
  최소: "주기 안에서 가장 작은 기록을 목표와 비교해요.",
};
const CYCLE_UNITS = { d: "일", w: "주", m: "개월" };
const STATUS = {
  doing: { label: "진행중", icon: null },
  early: { label: "달성", icon: "check" }, // 기간이 남았는데 목표에 닿음
  done: { label: "성공", icon: "check-circle" },
  failed: { label: "실패", icon: "x-circle" },
};

// ▼ shared/dates.js (여기 말고 원본을 고친 뒤 ./sync.sh)
// 날짜는 "2026-12-01" 글자로 다룸. 글자 순서가 곧 날짜 순서
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m: 0-based
const dateKey = (d) => keyOf(d.getFullYear(), d.getMonth(), d.getDate());
const todayKey = () => dateKey(new Date());
// ▲ shared/dates.js

function parseDate(text) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(text ?? "").trim());
  if (!m || +m[1] < 1000) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? dateKey(d) : null;
}
const dayNumber = (key) => {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 864e5;
};
const addDays = (key, n) => {
  const [y, m, d] = key.split("-").map(Number);
  return dateKey(new Date(y, m - 1, d + n));
};
// 그 날짜가 없는 달이면 말일로
const addMonths = (key, n) => {
  const [y, m, d] = key.split("-").map(Number);
  return dateKey(new Date(y, m - 1 + n, Math.min(d, new Date(y, m + n, 0).getDate())));
};
const daysBetween = (from, to) => Math.max(0, dayNumber(to) - dayNumber(from) + 1); // 양 끝 포함
const minKey = (a, b) => (a < b ? a : b);

const round4 = (n) => +n.toFixed(4);
const fmt = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
const shortDate = (key) => `${+key.slice(5, 7)}/${+key.slice(8)}`;
const longDate = (key) => {
  const [y, m, d] = key.split("-").map(Number);
  return `${y === new Date().getFullYear() ? "" : `${y}년 `}${m}월 ${d}일`;
};

// ─────────────────────────────── 문장
const BLANK = "___";
const READINGS = {
  "%": "퍼센트", 0: "영", 1: "일", 2: "이", 3: "삼", 4: "사", 5: "오", 6: "육", 7: "칠", 8: "팔", 9: "구",
  A: "에이", B: "비", C: "씨", D: "디", E: "이", F: "에프", G: "지", H: "에이치", I: "아이", J: "제이", K: "케이", L: "엘", M: "엠",
  N: "엔", O: "오", P: "피", Q: "큐", R: "알", S: "에스", T: "티", U: "유", V: "브이", W: "더블유", X: "엑스", Y: "와이", Z: "제트",
};
// 받침에 맞는 조사. 소문자 영어는 어떻게 읽는지 알 수 없어 둘 다 씀
function josa(word, withFinal, without) {
  if (/[a-z][A-Za-z]*$/.test(word)) return `${withFinal}(${without})`;
  const last = word.slice(-1);
  const code = (READINGS[last] ?? last).slice(-1).charCodeAt(0);
  if (!(code >= 0xac00 && code <= 0xd7a3)) return withFinal;
  const final = (code - 0xac00) % 28;
  return !final || (withFinal === "으로" && final === 8) ? without : withFinal;
}
const amount = (n, unit) => (n == null ? BLANK : `${fmt(n)}${unit}`);

// 가중목 문장 → [{ text, faint }]. 옅은 부분은 기록에서 계산한 도착 수치
// 입력 중에는 값이 빌 수 있음 (___ 로 보임)
function wigParts(wig, lag) {
  const day = (key) => (key ? longDate(key) : BLANK);
  const head = `${lag.name}${josa(lag.name, "을", "를")} ${day(wig.start)}부터 ${day(wig.end)}까지`;
  const goal = amount(wig.goal, lag.unit);
  if (wig.type === "유지") {
    return [{ text: `${head} ${wig.mode} ${wig.days ?? BLANK}일 동안 ${goal} ${wig.compare === "이하" ? "이하로" : "이상"} 유지한다.` }];
  }
  if (wig.type === "증감") {
    const target = wig.start && wig.goal != null ? targetOf(wig, lag.records) : null;
    return [
      { text: `${head} ${amount(wig.goal, wig.percent ? "%" : lag.unit)}` },
      ...(target == null ? [] : [{ text: `(목표: ${amount(target, lag.unit)})`, faint: true }]),
      { text: ` ${wig.direction}시킨다.` },
    ];
  }
  return [{ text: `${head} ${amount(wig.from, lag.unit)}에서 ${goal}${josa(goal, "으로", "로")} 개선한다.` }];
}
const wigText = (wig, lag) => wigParts(wig, lag).map((p) => p.text).join("");

const TOKENS = ["{시작일}", "{종료일}", "{목표수치}", "{반복주기}"];
const cycleText = (cycle) => (cycle ? `${cycle.slice(0, -1)}${CYCLE_UNITS[cycle.slice(-1)]}` : BLANK);
function leadText(lead) {
  const values = {
    "{시작일}": lead.start ? longDate(lead.start) : BLANK,
    "{종료일}": lead.end ? longDate(lead.end) : BLANK,
    "{목표수치}": amount(lead.goal, lead.unit),
    "{반복주기}": cycleText(lead.cycle),
  };
  return TOKENS.reduce((text, t) => text.split(t).join(values[t]), lead.text);
}

// ─────────────────────────────── 달성 판정
// records = [[날짜, 수치], ...] (날짜 순서, 하루에 하나)
const statusOf = (achieved, end, today) => (today > end ? (achieved ? "done" : "failed") : achieved ? "early" : "doing");
const recordAt = (records, date) => records.filter(([d]) => d <= date).pop() ?? null; // 그날 또는 바로 앞의 기록

// 닿으면 달성인 수치. 증감만 시작일의 수치에서 계산하고, 그 기록이 없으면 null
function targetOf(wig, records) {
  if (wig.type !== "증감") return wig.goal;
  const base = recordAt(records, wig.start)?.[1];
  if (base == null || (wig.percent && base === 0)) return null;
  const sign = wig.direction === "감소" ? -1 : 1;
  return round4(wig.percent ? base * (1 + (sign * wig.goal) / 100) : base + sign * wig.goal);
}

function wigStatus(wig, records, today = todayKey()) {
  const inside = records.filter(([d]) => d >= wig.start && d <= wig.end);
  if (wig.type === "유지") return keepStatus(wig, records, inside, today);
  // 개선·증감: 기간 안에 한 번이라도 닿으면 달성
  const target = targetOf(wig, records);
  const down = wig.type === "증감" ? wig.direction === "감소" : wig.from > wig.goal;
  return statusOf(target != null && inside.some(([, v]) => (down ? v <= target : v >= target)), wig.end, today);
}

function keepStatus(wig, records, inside, today) {
  const ok = (v) => (wig.compare === "이하" ? v <= wig.goal : v >= wig.goal);
  const total = (lengths) => (wig.mode === "누적" ? lengths.reduce((a, b) => a + b, 0) : Math.max(0, ...lengths));
  // 기록이 없는 날은 앞의 기록이 이어진 것으로 봄. 시작일도 마찬가지
  const before = recordAt(records, wig.start);
  const points = before && inside[0]?.[0] !== wig.start ? [[wig.start, before[1]], ...inside] : inside;
  const last = minKey(today, wig.end);
  const kept = [];
  let from = null;
  for (const [d, v] of points) {
    if (ok(v)) from = from ?? d;
    else if (from) {
      kept.push(daysBetween(from, minKey(addDays(d, -1), last)));
      from = null;
    }
  }
  if (from) kept.push(daysBetween(from, last));
  const status = statusOf(total(kept) >= wig.days, wig.end, today);
  if (status !== "doing") return status;
  // 남은 날을 다 채워도 모자라면 이미 실패. 기록이 없는 날은 나중에 적을 수도 있으므로, 조건을 깬 기록이 있는 날만 뺌
  const free = [];
  let at = wig.start;
  for (const [d, v] of inside) {
    if (ok(v)) continue;
    free.push(daysBetween(at, addDays(d, -1)));
    at = addDays(d, 1);
  }
  free.push(daysBetween(at, wig.end));
  return total(free) < wig.days ? "failed" : status;
}

function gather(method, values) {
  if (!values.length) return 0; // 기록이 없으면 어떤 방법이든 0
  if (method === "최대") return Math.max(...values);
  if (method === "최소") return Math.min(...values);
  const sum = values.reduce((a, b) => a + b, 0);
  return round4(method === "평균" ? sum / values.length : sum);
}
// 시작일부터 반복 주기로 나눈 구간들. 반복 주기가 없으면 기간 전체가 하나
function cyclesOf(lead, today = todayKey()) {
  const n = lead.cycle ? +lead.cycle.slice(0, -1) : 0;
  const unit = lead.cycle?.slice(-1);
  const startOf = (i) => (unit === "m" ? addMonths(lead.start, i * n) : addDays(lead.start, i * n * (unit === "w" ? 7 : 1)));
  const out = [];
  for (let i = 0, start = lead.start; start <= lead.end; i++) {
    const next = lead.cycle ? startOf(i + 1) : addDays(lead.end, 1);
    const end = minKey(addDays(next, -1), lead.end);
    const value = gather(lead.method, lead.records.filter(([d]) => d >= start && d <= end).map(([, v]) => v));
    out.push({ start, end, value, achieved: value >= lead.goal, phase: today > end ? "past" : today < start ? "future" : "now" });
    start = next;
  }
  return out;
}
// 모든 주기를 채워야 달성
const leadStatus = (lead, today = todayKey()) => statusOf(cyclesOf(lead, today).every((c) => c.achieved), lead.end, today);

// ─────────────────────────────── 블록 읽기·쓰기
const KINDS = { 후행: "lags", 가중목: "wigs", 선행: "leads", 공약: "promises" };
const HEADERS = {
  후행: "# 후행지표: id, 이름, 단위, {날짜: 수치}, 보관, 메모",
  가중목: "# 가중목: id, 후행지표id, 개선|유지|증감, 시작일, 종료일, 목표수치, 시작수치|연속 30 이상|증가, 보관, 메모",
  선행: "# 선행지표: id, 가중목id, 문장, 시작일, 종료일, 목표수치, 단위, 반복주기, 계산방법, {날짜: 수치}, 메모",
  공약: "# 책무공약: id, 선행지표id, 완료(1|0), 내용",
};
const LINE_RE = /^(후행|가중목|선행|공약)\s+(\d+)\s*,(.*)$/;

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

const writeMemo = (v) => quote(escapeMemo(v));
const readMemo = (v) => cleanMemo(unescapeMemo(unquote(v)));

function readRecords(text) {
  if (!text) return [];
  const body = /^\{(.*)\}$/.exec(text)?.[1];
  if (body == null) return null;
  const out = new Map();
  for (const part of body.split(",")) {
    if (!part.trim()) continue;
    const [key, value, ...more] = part.split(":");
    const date = parseDate(key);
    const n = parseNumber(value);
    if (!date || n == null || more.length) return null;
    out.set(date, n);
  }
  return [...out].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
const writeRecords = (records) => (records.length ? `{${records.map(([d, v]) => `${d}: ${v}`).join(", ")}}` : "");
const readArchived = (v) => (v === "보관" ? true : v ? null : false);

// f(i): i 번째 칸 (없으면 ""), n: 칸 수. 읽을 수 없으면 null
const READERS = {
  후행(id, f, n) {
    const lag = { id, name: cleanName(unquote(f(0))), unit: cleanName(unquote(f(1))), records: readRecords(f(2)), archived: readArchived(f(3)), memo: readMemo(f(4)) };
    return lag.name && lag.records && lag.archived != null && n <= 5 ? lag : null;
  },
  가중목(id, f, n) {
    const type = f(1);
    const percent = type === "증감" && f(4).endsWith("%");
    const wig = {
      ...newWig(+f(0), type), id,
      start: parseDate(f(2)), end: parseDate(f(3)), goal: parseNumber(percent ? f(4).slice(0, -1) : f(4)), percent,
      archived: readArchived(f(6)), memo: readMemo(f(7)),
    };
    if (!/^\d+$/.test(f(0)) || !WIG_TYPES.includes(type) || !wig.start || !wig.end || wig.end < wig.start) return null;
    if (wig.goal == null || wig.archived == null || n > 8) return null;
    if (type === "개선") {
      wig.from = parseNumber(f(5));
      return wig.from == null ? null : wig;
    }
    if (type === "증감") {
      wig.direction = f(5);
      return wig.goal > 0 && /^(증가|감소)$/.test(wig.direction) ? wig : null;
    }
    const keep = /^(연속|누적)\s+([1-9]\d*)일?\s+(이상|이하)$/.exec(f(5));
    return keep ? { ...wig, mode: keep[1], days: +keep[2], compare: keep[3] } : null;
  },
  선행(id, f, n) {
    const lead = {
      id, wigId: +f(0), text: cleanName(unquote(f(1))), start: parseDate(f(2)), end: parseDate(f(3)), goal: parseNumber(f(4)),
      unit: cleanName(unquote(f(5))), cycle: f(6) || null, method: f(7) || "합계", records: readRecords(f(8)), memo: readMemo(f(9)),
    };
    if (!/^\d+$/.test(f(0)) || !lead.text || !lead.start || !lead.end || lead.end < lead.start || !(lead.goal > 0)) return null;
    if ((lead.cycle && !/^[1-9]\d?[dwm]$/.test(lead.cycle)) || !Object.hasOwn(METHODS, lead.method) || !lead.records || n > 10) return null;
    return lead;
  },
  공약(id, f, n) {
    const text = cleanName(unquote(f(2)));
    return /^\d+$/.test(f(0)) && /^[01]?$/.test(f(1)) && text && n <= 3 ? { id, leadId: +f(0), done: f(1) === "1", text } : null;
  },
};
const WRITERS = {
  후행: (l) => [quote(l.name), quote(l.unit), writeRecords(l.records), l.archived ? "보관" : "", writeMemo(l.memo)],
  가중목: (w) => [
    w.lagId, w.type, w.start, w.end, `${w.goal}${w.percent ? "%" : ""}`,
    w.type === "개선" ? w.from : w.type === "유지" ? `${w.mode} ${w.days} ${w.compare}` : w.direction,
    w.archived ? "보관" : "", writeMemo(w.memo),
  ],
  선행: (l) => [l.wigId, quote(l.text), l.start, l.end, l.goal, quote(l.unit), l.cycle ?? "", l.method, writeRecords(l.records), writeMemo(l.memo)],
  공약: (p) => [p.leadId, p.done ? 1 : 0, quote(p.text)],
};
const newWig = (lagId, type = "개선") => ({
  lagId, type, start: null, end: null, goal: null, archived: false, memo: "",
  from: null, // 개선
  mode: "연속", days: null, compare: "이상", // 유지
  percent: false, direction: "증가", // 증감
});

// extra: 읽지 못한 줄과 직접 쓴 # 메모 (저장할 때 그대로 둠). unread: 그중 읽지 못한 줄 수
function parseSource(source) {
  const data = { lags: [], wigs: [], leads: [], promises: [], extra: [], unread: 0 };
  const headers = Object.values(HEADERS);
  const keep = (line) => {
    data.extra.push(line);
    if (!line.startsWith("#")) data.unread++;
  };
  const lines = new Map(); // 읽은 것 → 원문
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line || headers.includes(line)) continue;
    const m = LINE_RE.exec(line);
    const fields = m && splitFields(m[3]);
    while (fields?.length && !fields[fields.length - 1]) fields.pop();
    const item = fields && READERS[m[1]](+m[2], (i) => fields[i] ?? "", fields.length);
    const list = m && data[KINDS[m[1]]];
    if (!item || list.some((x) => x.id === item.id)) keep(line);
    else {
      list.push(item);
      lines.set(item, line);
    }
  }
  // 위가 없는 것은 보여줄 곳이 없으므로 읽지 못한 줄로 둠
  const attach = (list, key, parents) =>
    list.filter((x) => {
      const ok = parents.some((p) => p.id === x[key]);
      if (!ok) keep(lines.get(x));
      return ok;
    });
  data.wigs = attach(data.wigs, "lagId", data.lags);
  data.leads = attach(data.leads, "wigId", data.wigs);
  data.promises = attach(data.promises, "leadId", data.leads);
  return data;
}

function serialize(data) {
  const out = [];
  for (const [kind, key] of Object.entries(KINDS)) {
    if (!data[key].length) continue;
    out.push(HEADERS[kind]);
    for (const item of data[key]) {
      const f = WRITERS[kind](item).map(String);
      while (f.length && !f[f.length - 1]) f.pop();
      out.push(`${kind} ${item.id}, ${f.join(", ")}`);
    }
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

// 노트의 지금 내용에 change(data) 를 적용 → { text, data }. 블록을 못 찾거나 change 가 false 면 null
// 화면이 아니라 파일의 최신 내용을 고치므로, 그사이 동기화된 기록을 덮어쓰지 않음
function applyToText(text, lineStart, change) {
  let saved = null;
  const next = editBlock(text, "4dx", lineStart, (source) => {
    const data = parseSource(source);
    if (change(data) === false) return null;
    const body = serialize(data);
    saved = parseSource(body);
    return body;
  });
  return next == null ? null : { text: next, data: saved };
}

// ─────────────────────────────── 고치기 (applyToText 의 change)
function nextId(data, kind) {
  // 읽지 못한 줄의 id 도 다시 쓰지 않음
  const others = data.extra.map((l) => LINE_RE.exec(l)).filter((m) => m?.[1] === kind).map((m) => +m[2]);
  return Math.max(0, ...data[KINDS[kind]].map((x) => x.id), ...others) + 1;
}
// 위의 것이 그사이 지워졌으면 저장하지 않음
const add = (kind, item, onId) => (data) => {
  const [key, parents] = { 후행: [], 가중목: ["lagId", data.lags], 선행: ["wigId", data.wigs], 공약: ["leadId", data.leads] }[kind];
  if (key && !parents.some((p) => p.id === item[key])) return false;
  const id = nextId(data, kind);
  data[KINDS[kind]].push({ ...item, id });
  onId?.(id);
};
const patch = (kind, id, values) => (data) => {
  const item = data[KINDS[kind]].find((x) => x.id === id);
  if (!item) return false;
  Object.assign(item, values);
};
// value 가 null 이면 그날의 기록을 지움
const record = (kind, id, date, value) => (data) => {
  const item = data[KINDS[kind]].find((x) => x.id === id);
  if (!item) return false;
  item.records = [...item.records.filter(([d]) => d !== date), ...(value == null ? [] : [[date, value]])].sort((a, b) => (a[0] < b[0] ? -1 : 1));
};
// 아래에 딸린 것도 함께 지움
const remove = (kind, id) => (data) => {
  const key = KINDS[kind];
  if (!data[key].some((x) => x.id === id)) return false;
  data[key] = data[key].filter((x) => x.id !== id);
  const has = (list, i) => list.some((x) => x.id === i);
  data.wigs = data.wigs.filter((w) => has(data.lags, w.lagId));
  data.leads = data.leads.filter((l) => has(data.wigs, l.wigId));
  data.promises = data.promises.filter((p) => has(data.leads, p.leadId));
};

// ─────────────────────────────── 입력 내용(문자열) → 가중목·선행지표. { item } 또는 { error, field }
function readWig(d) {
  const fail = (field, error) => ({ field, error });
  const wig = { ...newWig(d.lagId, d.type), start: parseDate(d.start), end: parseDate(d.end), goal: parseNumber(d.goal), memo: cleanMemo(d.memo) };
  if (!wig.start) return fail("start", "시작일을 선택해주세요.");
  if (!wig.end) return fail("end", "종료일을 선택해주세요.");
  if (wig.end < wig.start) return fail("end", "종료일은 시작일보다 빠를 수 없어요.");
  if (d.type === "개선") {
    wig.from = parseNumber(d.from);
    if (wig.from == null) return fail("from", "시작 수치를 숫자로 입력해주세요.");
  }
  if (wig.goal == null) return fail("goal", d.type === "증감" ? "증감량을 숫자로 입력해주세요." : "목표 수치를 숫자로 입력해주세요.");
  if (d.type === "개선" && wig.from === wig.goal) return fail("goal", "목표 수치가 시작 수치와 같아요.");
  if (d.type === "유지") {
    Object.assign(wig, { mode: d.mode, compare: d.compare, days: parseNumber(d.days) });
    if (!Number.isInteger(wig.days) || wig.days < 1) return fail("days", "유지 일수는 1 이상의 정수로 입력해주세요.");
    if (wig.days > daysBetween(wig.start, wig.end)) return fail("days", `유지 일수가 기간(${daysBetween(wig.start, wig.end)}일)보다 길어요.`);
  }
  if (d.type === "증감") {
    if (wig.goal <= 0) return fail("goal", "증감량은 0보다 커야 해요.");
    Object.assign(wig, { percent: d.percent, direction: d.direction });
  }
  return { item: wig };
}
const draftCycle = (d) => (d.count.trim() ? `${d.count.trim()}${d.cycleUnit}` : null);
function readLead(d) {
  const fail = (field, error) => ({ field, error });
  const lead = {
    wigId: d.wigId, text: cleanName(d.text), start: parseDate(d.start), end: parseDate(d.end), goal: parseNumber(d.goal),
    unit: cleanName(d.unit), cycle: draftCycle(d), method: d.method, memo: cleanMemo(d.memo),
  };
  if (!TOKENS.reduce((t, x) => t.split(x).join(""), lead.text).trim()) return fail("text", "무엇을 할지 문장으로 적어주세요.");
  if (!lead.start) return fail("start", "시작일을 선택해주세요.");
  if (!lead.end) return fail("end", "종료일을 선택해주세요.");
  if (lead.end < lead.start) return fail("end", "종료일은 시작일보다 빠를 수 없어요.");
  if (!(lead.goal > 0)) return fail("goal", "목표 수치를 0보다 큰 숫자로 입력해주세요.");
  if (lead.cycle && !/^[1-9]\d?[dwm]$/.test(lead.cycle)) return fail("count", "반복 주기는 1~99 사이의 정수로 입력해주세요.");
  if (!lead.cycle && lead.text.includes("{반복주기}")) return fail("count", "문장에 {반복주기}가 있어요. 반복 주기를 입력해주세요.");
  return { item: lead };
}

// ─────────────────────────────── 그래프: 기록은 같은 간격으로, 가중목의 목표 수치는 파란 점선으로
// 폭이 바뀌어도 맞게 선만 SVG 로 늘이고, 점과 글자는 % 자리에 둠
function drawChart(box, records, targets, unit, { small, onPick } = {}) {
  const values = [...records.map(([, v]) => v), ...targets];
  let lo = Math.min(...values), hi = Math.max(...values);
  const room = (hi - lo) * 0.06 || Math.abs(hi) * 0.1 || 1;
  lo -= room;
  hi += room;
  const x = (i) => (records.length > 1 ? (i / (records.length - 1)) * 100 : 0);
  const y = (v) => ((hi - v) / (hi - lo)) * 100;

  const chart = box.createDiv({ cls: `fdx-chart${small ? " is-small" : ""}` });
  if (small) chart.setAttribute("aria-hidden", "true");
  const plot = chart.createDiv({ cls: "fdx-plot" });
  if (!small) {
    const raw = (hi - lo) / 4;
    const base = 10 ** Math.floor(Math.log10(raw));
    const step = base * [1, 2, 5, 10].find((n) => n * base >= raw);
    for (let i = Math.ceil(lo / step); i * step <= hi; i++) {
      const line = plot.createDiv({ cls: "fdx-grid" });
      line.style.top = `${y(i * step)}%`;
      line.createSpan({ text: fmt(i * step) });
    }
  }
  for (const t of new Set(targets)) plot.createDiv({ cls: "fdx-target" }).style.top = `${y(t)}%`;

  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" })) svg.setAttribute(k, v);
  const line = document.createElementNS(NS, "polyline");
  line.setAttribute("points", records.map(([, v], i) => `${x(i)},${y(v)}`).join(" "));
  svg.appendChild(line);
  plot.appendChild(svg);

  // 점을 정확히 누르지 않아도 되게 기록마다 세로로 긴 칸을 둠
  const half = records.length > 1 ? 50 / (records.length - 1) : 50;
  records.forEach(([date, v], i) => {
    const left = Math.max(0, x(i) - half);
    const right = Math.min(100, x(i) + half);
    const col = plot.createEl(onPick ? "button" : "div", { cls: "fdx-col" });
    col.style.left = `${left}%`;
    col.style.width = `${right - left}%`;
    const dot = col.createSpan({ cls: "fdx-dot" });
    dot.style.left = `${((x(i) - left) / (right - left)) * 100}%`;
    dot.style.top = `${y(v)}%`;
    if (small) return;
    col.setAttribute("aria-label", `${longDate(date)} · ${fmt(v)}${unit}`);
    if (!onPick) return;
    col.type = "button";
    col.tabIndex = -1; // 키보드로는 '기록하기'의 목록에서 고침
    col.addEventListener("click", () => onPick(date));
  });
  if (small) return;
  const axis = chart.createDiv({ cls: "fdx-axis" });
  const count = Math.min(records.length, 6);
  for (let n = 0; n < count; n++) {
    const i = count > 1 ? Math.round((n * (records.length - 1)) / (count - 1)) : 0;
    axis.createSpan({ text: shortDate(records[i][0]) }).style.left = `${x(i)}%`;
  }
}

// ─────────────────────────────── 화면
// `${path}:${lineStart}` → 보던 화면. 저장 후 다시 그려져도 유지
//   lag: 열어 둔 후행지표 id, open: 펼친 가중목 id
//   drafts: 아직 저장하지 않은 입력 (칸 이름 → 글), pending: 곧 저장할 변경 (칸 이름 → change)
//   focus·caret: 포커스가 있는 칸과 커서 자리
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
  const state = (editable && viewState.get(sKey)) || {
    lag: null, archived: false, open: new Set(), drafts: new Map(), pending: new Map(), timer: 0, focus: null, caret: null, savedAt: 0, touching: false,
  };
  if (editable) viewState.set(sKey, state);

  const root = el.createDiv({ cls: "fdx" });
  // 라이브 프리뷰에서 클릭 시 소스 편집으로 전환되거나, 입력 중의 키가 노트 편집기로 넘어가지 않도록
  root.addEventListener("mousedown", (e) => e.stopPropagation());
  root.addEventListener("click", (e) => e.stopPropagation());
  ownTaps(root, state);
  for (const t of ["keydown", "keypress", "keyup", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"]) {
    root.addEventListener(t, (e) => e.target.closest?.("input, textarea, select, button") && e.stopPropagation());
  }
  const keepCaret = (e) => {
    if (e.target.dataset?.key) state.caret = e.target.matches("textarea, input[type='text']") ? [e.target.selectionStart, e.target.selectionEnd] : null;
  };
  for (const t of ["input", "keyup", "pointerup"]) root.addEventListener(t, keepCaret);
  root.addEventListener("focusin", (e) => (state.focus = e.target.dataset?.key ?? null));
  root.addEventListener("focusout", () =>
    setTimeout(() => {
      // 다시 그려져서 사라진 경우에는 새 화면에서 이어감
      if (root.isConnected && !root.contains(root.ownerDocument.activeElement)) state.focus = null;
    }, 0)
  );

  // 날이 바뀌면 상태를 다시 계산. 입력 중에는 건드리지 않음
  const view = { state, paint, refresh: () => !state.focus && paint() };
  const child = new MarkdownRenderChild(el);
  child.onload = () => plugin.views.add(view);
  child.onunload = () => {
    plugin.views.delete(view);
    // 메모를 입력하다 노트를 닫은 경우. 저장 때문에 새로 그려진 것이면 새 화면에서 이어서 입력
    setTimeout(() => {
      if ([...plugin.views].some((v) => v.state === state)) return;
      for (const [key, text] of state.drafts) if (key.startsWith("memo:")) state.pending.set(key, patch("후행", +key.slice(5), { memo: cleanMemo(text) }));
      if (state.pending.size) commit();
    }, SAVE_SOON_MS);
  };
  ctx.addChild(child);

  // ── 저장. 성공하면 true
  async function commit(edit) {
    clearTimeout(state.timer);
    const pending = new Map(state.pending);
    state.pending.clear();
    const change = (d) => {
      for (const fn of pending.values()) fn(d); // 그사이 지운 것이면 넘어감
      return edit?.(d);
    };
    const file = plugin.app.vault.getAbstractFileByPath(ctx.sourcePath);
    let saved = null;
    state.savedAt = Date.now();
    try {
      if (file instanceof TFile) {
        const lineStart = (ctx.getSectionInfo(el) ?? info).lineStart;
        await plugin.app.vault.process(file, (text) => (saved = applyToText(text, lineStart, change))?.text ?? text);
      }
    } catch (e) {
      console.error("4dx", e);
      saved = null;
    }
    if (!saved) {
      for (const [key, fn] of pending) if (!state.pending.has(key)) state.pending.set(key, fn); // 다음 저장 때 다시
      new Notice("저장하지 못했어요. 노트를 다시 열고 시도해주세요.");
      draw();
      return false;
    }
    for (const key of pending.keys()) if (!state.pending.has(key) && state.focus !== key) state.drafts.delete(key);
    data = saved.data;
    state.savedAt = Date.now();
    return true;
  }
  const save = async (edit) => {
    const ok = await commit(edit);
    if (ok) draw();
    return ok;
  };
  // 입력칸에서 나오며 저장하면 블록이 새로 그려져 이어지는 클릭이 사라지므로 조금 뒤에 저장
  function saveSoon(key, change) {
    if (key) state.pending.set(key, change);
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.touching) return saveSoon();
      if (state.pending.size) save();
    }, SAVE_SOON_MS);
  }

  // ── 부품
  const button = (parent, text, fn, cls = "") => {
    const b = parent.createEl("button", { cls: `fdx-button ${cls}`, text, attr: { type: "button" } });
    b.addEventListener("click", fn);
    return b;
  };
  const iconButton = (parent, icon, label, fn) => {
    const b = parent.createEl("button", { cls: "fdx-icon clickable-icon", attr: { type: "button", "aria-label": label } });
    setIcon(b, icon);
    b.addEventListener("click", () => fn(b));
    return b;
  };
  // items: [이름, 아이콘, 할 일]
  const menuButton = (parent, label, items) =>
    iconButton(parent, "more-vertical", label, (b) => {
      const menu = new Menu();
      for (const [title, icon, fn] of items) menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(fn));
      const r = b.getBoundingClientRect();
      menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, b.ownerDocument);
    });
  const statusBadge = (parent, status, withLabel) => {
    const { label, icon } = STATUS[status];
    const s = parent.createSpan({ cls: `fdx-status is-${status}`, attr: { "aria-label": label } });
    if (icon) setIcon(s.createSpan({ cls: "fdx-status-icon" }), icon);
    else s.createSpan({ cls: "fdx-status-icon" }).createSpan({ cls: "fdx-live" });
    if (withLabel) s.createSpan({ text: label });
  };
  const confirm = (title, text, change, after) =>
    new ConfirmModal(plugin.app, {
      title, text: `${text} 되돌릴 수 없어요.`, ok: "삭제",
      onOk: async () => {
        if (!(await commit(change))) return;
        after?.();
        draw();
      },
    }).open();

  const wigsOf = (lag) => data.wigs.filter((w) => w.lagId === lag.id);
  const leadsOf = (wig) => data.leads.filter((l) => l.wigId === wig.id);
  const promisesOf = (lead) => data.promises.filter((p) => p.leadId === lead.id);
  const targetsOf = (lag) => wigsOf(lag).filter((w) => !w.archived).map((w) => targetOf(w, lag.records)).filter((t) => t != null);

  // 저장하면 옵시디언이 블록을 새로 그리는데, 그 시점이 저장이 끝나기 전일 수도 후일 수도 있음
  // 그래서 화면을 바꿀 때는 같은 블록을 보여주는 화면을 모두 다시 그림
  function draw() {
    paint();
    for (const v of plugin.views) if (v !== view && v.state === state) v.paint();
  }
  function paint() {
    const { focus, caret } = state;
    root.empty();
    const lag = data.lags.find((l) => l.id === state.lag);
    // 다른 곳에서 지운 것. 방금 저장했다면 이 화면만 아직 옛 내용일 수 있으므로 남겨둠
    if (!lag && Date.now() - state.savedAt > REDRAW_MS) state.lag = null;
    if (lag) drawLag(lag);
    else drawHome();
    if (data.unread) root.createDiv({ cls: "fdx-warning", text: `읽지 못한 줄이 ${data.unread}개 있어요. 블록의 원문을 확인해주세요.` });

    if (!focus || Date.now() - state.savedAt >= REDRAW_MS) return;
    state.focus = focus;
    // 블록이 화면에 붙은 뒤에 포커스를 되돌림
    setTimeout(() => {
      const target = [...root.querySelectorAll("[data-key]")].find((x) => x.dataset.key === focus);
      if (!target || root.contains(root.ownerDocument.activeElement)) return;
      target.focus({ preventScroll: true });
      if (caret && target.matches("textarea, input[type='text']")) target.setSelectionRange(...caret);
    }, 0);
  }

  // ── 첫 화면: 후행지표 카드
  function drawHome() {
    const head = root.createDiv({ cls: "fdx-head" });
    head.createSpan({ cls: "fdx-title", text: "목표" });
    const right = head.createDiv({ cls: "fdx-right" });
    const hidden = data.lags.filter((l) => l.archived).length;
    if (hidden) {
      const chip = button(right, `보관 ${hidden}`, () => {
        state.archived = !state.archived;
        draw();
      }, "is-chip");
      chip.setAttribute("aria-pressed", String(state.archived));
    }
    if (editable) button(right, "+ 후행지표", () => editLag(null));

    const list = [...data.lags.filter((l) => !l.archived), ...(state.archived ? data.lags.filter((l) => l.archived) : [])];
    if (!list.length) return void root.createDiv({ cls: "fdx-empty", text: hidden ? "보관하지 않은 후행지표가 없어요." : "아직 후행지표가 없어요. '+ 후행지표'로 추가해보세요." });
    const grid = root.createDiv({ cls: "fdx-grid-cards" });
    for (const lag of list) {
      const card = grid.createEl("button", { cls: "fdx-card is-lag", attr: { type: "button" } });
      card.toggleClass("is-archived", lag.archived);
      card.addEventListener("click", () => {
        state.lag = lag.id;
        draw();
      });
      const name = card.createDiv({ cls: "fdx-card-name" });
      name.createSpan({ text: lag.name });
      const last = lag.records[lag.records.length - 1];
      if (last) name.createSpan({ cls: "fdx-now", text: `${fmt(last[1])}${lag.unit}` });
      if (lag.memo) card.createDiv({ cls: "fdx-memo-short", text: lag.memo });
      if (lag.records.length) drawChart(card, lag.records.slice(-RECENT), targetsOf(lag), lag.unit, { small: true });
      else card.createDiv({ cls: "fdx-no-record", text: "기록 없음" });
      const wigs = wigsOf(lag).filter((w) => !w.archived);
      card.createDiv({ cls: "fdx-faint", text: `${lag.archived ? "보관 · " : ""}가중목 ${wigs.length} · 선행지표 ${wigs.reduce((n, w) => n + leadsOf(w).length, 0)}` });
    }
  }

  function editLag(lag) {
    new LagModal(plugin.app, lag, async (values) => {
      if (lag) return save(patch("후행", lag.id, values));
      const ok = await commit(add("후행", { ...values, records: [], archived: false, memo: "" }, (id) => (state.lag = id)));
      if (ok) draw();
      return ok;
    }).open();
  }

  // ── 후행지표 상세: 메모, 그래프, 가중목
  function drawLag(lag) {
    const wigs = wigsOf(lag);
    const head = root.createDiv({ cls: "fdx-head" });
    iconButton(head, "arrow-left", "뒤로", () => {
      state.lag = null;
      draw();
    });
    head.createSpan({ cls: "fdx-title", text: lag.name });
    if (lag.archived) head.createSpan({ cls: "fdx-tag", text: "보관" });
    if (editable) {
      menuButton(head, "후행지표 메뉴", [
        ["수정", "pencil", () => editLag(lag)],
        [lag.archived ? "보관 해제" : "보관", "archive", () => save(patch("후행", lag.id, { archived: !lag.archived }))],
        ["삭제", "trash-2", () => {
          const count = wigs.reduce((n, w) => n + leadsOf(w).length, 0);
          confirm("후행지표 삭제", `'${lag.name}' 후행지표를 삭제할까요? 기록과 가중목 ${wigs.length}개, 선행지표 ${count}개도 함께 삭제되며,`, remove("후행", lag.id), () => (state.lag = null));
        }],
      ]);
      button(head, "기록하기", () => openRecords("후행", lag.id), "is-end");
    }
    drawMemo(lag);
    if (lag.records.length) drawChart(root, lag.records, targetsOf(lag), lag.unit, { onPick: editable && ((date) => openRecords("후행", lag.id, date)) });
    else root.createDiv({ cls: "fdx-no-record is-big", text: "아직 기록이 없어요." });

    const sub = root.createDiv({ cls: "fdx-head is-sub" });
    sub.createSpan({ cls: "fdx-title", text: "가중목" });
    if (editable) button(sub, "+ 가중목", () => editWig(lag, null), "is-end");
    if (!wigs.length) root.createDiv({ cls: "fdx-empty", text: "아직 가중목이 없어요." });
    // 보관한 것은 아래로, 그 안에서는 새로 만든 것부터
    for (const wig of [...wigs].sort((a, b) => a.archived - b.archived || b.id - a.id)) drawWig(lag, wig);
  }

  // 메모: 입력칸이 글에 맞춰 늘어나고, 칸에서 나오면 저장
  function drawMemo(lag) {
    if (!editable) {
      if (lag.memo) root.createDiv({ cls: "fdx-memo-text", text: lag.memo });
      return;
    }
    const key = `memo:${lag.id}`;
    const box = root.createDiv({ cls: "fdx-memo" });
    const input = box.createEl("textarea", { attr: { rows: "1", placeholder: "메모를 입력하세요", "aria-label": `${lag.name} 메모` } });
    input.dataset.key = key;
    // 같은 글을 담은 숨은 글상자(::after)가 높이를 정함
    const fit = () => (box.dataset.text = input.value);
    input.value = state.drafts.get(key) ?? lag.memo;
    fit();
    input.addEventListener("input", () => {
      state.drafts.set(key, input.value);
      state.pending.delete(key);
      fit();
    });
    input.addEventListener("keydown", (e) => e.key === "Escape" && !e.isComposing && input.blur());
    input.addEventListener("blur", () => {
      if (!input.isConnected || !state.drafts.has(key)) return;
      const memo = cleanMemo(input.value);
      if (memo !== lag.memo) return saveSoon(key, patch("후행", lag.id, { memo }));
      state.drafts.delete(key); // 바뀐 내용이 없음
      input.value = lag.memo;
      fit();
    });
  }

  function openRecords(kind, id, date) {
    const find = () => data[KINDS[kind]].find((x) => x.id === id);
    const item = find();
    const isLead = kind === "선행";
    new RecordsModal(plugin.app, {
      title: isLead ? leadText(item) : item.name, unit: item.unit, date,
      get: () => find()?.records ?? [],
      hint: (d) => (isLead && (d < item.start || d > item.end) ? OUT_OF_PERIOD : ""),
      save: (d, value) => save(record(kind, id, d, value)),
    }).open();
  }

  // ── 가중목: 누르면 선행지표 카드가 펼쳐짐
  function editWig(lag, wig) {
    new WigModal(plugin.app, lag, wig, async (item) => {
      if (wig) return save(patch("가중목", wig.id, { ...item, archived: wig.archived }));
      return save(add("가중목", item, (id) => state.open.add(id)));
    }).open();
  }
  function drawWig(lag, wig) {
    const leads = leadsOf(wig);
    const open = state.open.has(wig.id);
    const box = root.createDiv({ cls: "fdx-wig" });
    box.toggleClass("is-open", open);
    box.toggleClass("is-archived", wig.archived);
    const row = box.createDiv({ cls: "fdx-wig-row" });
    const b = row.createEl("button", { cls: "fdx-wig-button", attr: { type: "button", "aria-expanded": String(open) } });
    b.addEventListener("click", () => {
      if (!state.open.delete(wig.id)) state.open.add(wig.id);
      draw();
    });
    setIcon(b.createSpan({ cls: "fdx-chevron" }), "chevron-right");
    statusBadge(b, wigStatus(wig, lag.records));
    const text = b.createSpan({ cls: "fdx-wig-text" });
    if (wig.archived) text.createSpan({ cls: "fdx-tag", text: "보관" });
    for (const p of wigParts(wig, lag)) text.createSpan({ cls: p.faint ? "is-faint" : "", text: p.text });
    b.createSpan({ cls: "fdx-faint fdx-count", text: `선행지표 ${leads.length}` });
    if (editable) {
      menuButton(row, "가중목 메뉴", [
        ["수정", "pencil", () => editWig(lag, wig)],
        [wig.archived ? "보관 해제" : "보관", "archive", () => save(patch("가중목", wig.id, { archived: !wig.archived }))],
        ["삭제", "trash-2", () => confirm("가중목 삭제", `'${wigText(wig, lag)}' 가중목을 삭제할까요? 선행지표 ${leads.length}개와 그 기록, 책무공약도 함께 삭제되며,`, remove("가중목", wig.id))],
      ]);
    }
    if (!open) return;
    const body = box.createDiv({ cls: "fdx-wig-body" });
    if (wig.memo) body.createDiv({ cls: "fdx-memo-text", text: wig.memo });
    const grid = body.createDiv({ cls: "fdx-grid-cards is-leads" });
    for (const lead of leads) drawLead(grid, wig, lead);
    if (editable) button(grid, "+ 선행지표", () => editLead(wig, null), "is-add");
    else if (!leads.length) grid.createDiv({ cls: "fdx-empty", text: "선행지표가 없어요." });
  }

  // ── 선행지표 카드: 지표 / 기록 / 책무공약
  function editLead(wig, lead) {
    const units = [...new Set([...UNITS, ...data.lags.map((l) => l.unit), ...data.leads.map((l) => l.unit)])].filter(Boolean);
    new LeadModal(plugin.app, wig, lead, units, (item) => save(lead ? patch("선행", lead.id, item) : add("선행", { ...item, records: [] }))).open();
  }
  function drawLead(grid, wig, lead) {
    const text = leadText(lead);
    const card = grid.createDiv({ cls: "fdx-card" });
    const top = card.createDiv({ cls: "fdx-card-top" });
    statusBadge(top, leadStatus(lead), true);
    if (editable) {
      menuButton(top, "선행지표 메뉴", [
        ["수정", "pencil", () => editLead(wig, lead)],
        ["삭제", "trash-2", () => confirm("선행지표 삭제", `'${text}' 선행지표를 삭제할까요? 기록과 책무공약도 함께 삭제되며,`, remove("선행", lead.id))],
      ]);
    }
    card.createDiv({ cls: "fdx-lead-text", text });
    if (lead.memo) card.createDiv({ cls: "fdx-memo-text is-small", text: lead.memo });

    const rec = card.createDiv({ cls: "fdx-block" });
    const recHead = rec.createDiv({ cls: "fdx-block-head" });
    recHead.createSpan({ cls: "fdx-block-title", text: "기록" });
    recHead.createSpan({ cls: "fdx-faint", text: `${lead.records.length}건${lead.method === "합계" ? "" : ` · ${lead.method}`}` });
    if (editable) iconButton(recHead, "list", "기록 목록", () => openRecords("선행", lead.id));
    drawCycles(rec, lead);
    if (editable) recordForm(rec, lead);

    const promises = promisesOf(lead);
    const box = card.createDiv({ cls: "fdx-block" });
    const boxHead = box.createDiv({ cls: "fdx-block-head" });
    boxHead.createSpan({ cls: "fdx-block-title", text: "책무공약" });
    if (promises.length) boxHead.createSpan({ cls: "fdx-faint", text: `${promises.filter((p) => p.done).length}/${promises.length}` });
    for (const p of promises) promiseRow(box, p);
    if (editable) promiseForm(box, lead);
  }

  // 주기마다 작은 칸 하나. 채운 만큼 아래에서 차오름. 반복 주기가 없으면 가로 막대 하나
  function drawCycles(parent, lead) {
    const cycles = cyclesOf(lead);
    const ratio = (c) => `${Math.max(0, Math.min(1, c.value / lead.goal)) * 100}%`;
    const kind = (c) => (c.achieved ? "is-ok" : `is-${c.phase}`);
    const progress = (c) => `${fmt(c.value)}/${fmt(lead.goal)}${lead.unit}`;
    if (!lead.cycle) {
      const gauge = parent.createDiv({ cls: "fdx-gauge" });
      gauge.createDiv({ cls: "fdx-gauge-track" }).createDiv({ cls: `fdx-fill ${kind(cycles[0])}` }).style.width = ratio(cycles[0]);
      gauge.createSpan({ cls: "fdx-faint", text: progress(cycles[0]) });
      return;
    }
    const now = cycles.findIndex((c) => c.phase === "now");
    const at = now >= 0 ? now : cycles[0].phase === "future" ? 0 : cycles.length - 1;
    // 많으면 지금 주기가 보이게 그 둘레만
    const from = Math.max(0, Math.min(at - MAX_CHIPS + 6, cycles.length - MAX_CHIPS));
    const shown = cycles.slice(from, from + MAX_CHIPS);
    const chips = parent.createDiv({ cls: "fdx-chips" });
    const more = (n, label) => n > 0 && chips.createSpan({ cls: "fdx-faint", text: "…", attr: { "aria-label": `${label} 주기 ${n}개` } });
    more(from, "앞의");
    for (const c of shown) {
      const chip = chips.createSpan({ cls: `fdx-chip ${kind(c)}`, attr: { role: "img", "aria-label": `${shortDate(c.start)} ~ ${shortDate(c.end)} · ${progress(c)}` } });
      chip.toggleClass("is-current", c.phase === "now");
      chip.createSpan({ cls: `fdx-fill ${kind(c)}` }).style.height = ratio(c);
    }
    more(cycles.length - from - shown.length, "뒤의");
    if (now >= 0) parent.createDiv({ cls: "fdx-faint", text: `이번 주기(~${shortDate(cycles[now].end)}) ${progress(cycles[now])}` });
    else parent.createDiv({ cls: "fdx-faint", text: `${cycles.filter((c) => c.achieved).length}/${cycles.length} 주기 달성` });
  }

  // 날짜와 수치를 바로 기록. 이미 기록한 날이면 그 수치를 고침
  function recordForm(parent, lead) {
    const dateKeyName = `date:${lead.id}`;
    const valueKey = `value:${lead.id}`;
    const form = parent.createDiv({ cls: "fdx-form-row" });
    const date = form.createEl("input", { attr: { type: "date", "aria-label": "기록할 날짜" } });
    const value = form.createEl("input", { attr: { type: "text", inputmode: "decimal", enterkeyhint: "done", autocomplete: "off", placeholder: lead.unit || "수치", "aria-label": `기록할 수치${lead.unit ? ` (${lead.unit})` : ""}` } });
    date.dataset.key = dateKeyName;
    value.dataset.key = valueKey;
    date.value = state.drafts.get(dateKeyName) ?? todayKey();
    const hint = parent.createDiv({ cls: "fdx-hint" });
    const old = () => lead.records.find(([d]) => d === date.value)?.[1];
    const show = () => {
      value.value = state.drafts.get(valueKey) ?? String(old() ?? "");
      ok.setText(old() == null ? "기록" : "수정");
      hint.setText(date.value && (date.value < lead.start || date.value > lead.end) ? OUT_OF_PERIOD : "");
      check();
    };
    const check = () => {
      const n = parseNumber(value.value);
      value.toggleClass("is-invalid", value.value.trim() !== "" && n == null);
      ok.disabled = !parseDate(date.value) || n == null || n === old();
    };
    const submit = () => {
      if (ok.disabled) return;
      const change = record("선행", lead.id, date.value, parseNumber(value.value));
      state.drafts.delete(dateKeyName);
      state.drafts.delete(valueKey);
      save(change);
    };
    const ok = button(form, "기록", submit);
    date.addEventListener("input", () => {
      state.drafts.set(dateKeyName, date.value);
      show();
    });
    value.addEventListener("input", () => {
      state.drafts.set(valueKey, value.value);
      check();
    });
    value.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter") submit();
      else if (e.key === "Escape") {
        state.drafts.delete(valueKey);
        show();
        value.blur();
      }
    });
    show();
  }

  function promiseRow(parent, p) {
    const key = `promise:${p.id}`;
    const row = parent.createDiv({ cls: "fdx-promise" });
    const check = row.createEl("input", { cls: "fdx-check", attr: { type: "checkbox", "aria-label": p.text } });
    check.checked = p.done;
    check.disabled = !editable;
    check.dataset.key = `check:${p.id}`;
    check.addEventListener("change", () => save(patch("공약", p.id, { done: check.checked })));
    const slot = row.createDiv({ cls: "fdx-promise-slot" });
    const cls = `fdx-promise-text${p.done ? " is-done" : ""}`;
    if (!editable) return void slot.createSpan({ cls, text: p.text });

    let text = p.text;
    const showText = () => {
      slot.empty();
      const b = slot.createEl("button", { cls, text, attr: { type: "button", "aria-label": `${text} 고치기` } });
      b.addEventListener("click", () => {
        state.drafts.set(key, text);
        showInput().focus();
      });
    };
    const showInput = () => {
      slot.empty();
      const input = slot.createEl("input", { attr: { type: "text", autocomplete: "off", "aria-label": "책무공약 내용" } });
      input.dataset.key = key;
      input.value = state.drafts.get(key);
      input.addEventListener("input", () => state.drafts.set(key, input.value));
      input.addEventListener("keydown", (e) => {
        if (e.isComposing) return;
        if (e.key === "Escape") input.value = text;
        if (e.key === "Escape" || e.key === "Enter") input.blur();
      });
      input.addEventListener("blur", () => {
        if (!input.isConnected || !state.drafts.has(key)) return; // 다시 그려져 사라진 칸
        const next = cleanName(input.value) || text; // 비우면 그대로 둠
        state.drafts.delete(key);
        if (next !== text) saveSoon(key, patch("공약", p.id, { text: next }));
        text = next;
        setTimeout(showText, 0);
      });
      return input;
    };
    if (state.drafts.has(key)) showInput();
    else showText();
    iconButton(row, "x", `${p.text} 삭제`, () => save(remove("공약", p.id))).addClass("fdx-remove");
  }
  function promiseForm(parent, lead) {
    const key = `new:${lead.id}`;
    const form = parent.createDiv({ cls: "fdx-form-row" });
    const input = form.createEl("input", { attr: { type: "text", placeholder: "새 책무공약", "aria-label": "새 책무공약", autocomplete: "off", enterkeyhint: "done" } });
    input.dataset.key = key;
    input.value = state.drafts.get(key) ?? "";
    // 추가한 뒤에도 포커스가 남아 이어서 적을 수 있음
    const submit = () => {
      const text = cleanName(input.value);
      if (!text) return;
      state.drafts.delete(key);
      state.focus = key;
      state.caret = null;
      save(add("공약", { leadId: lead.id, done: false, text }));
    };
    const ok = button(form, "추가", submit);
    const check = () => (ok.disabled = !cleanName(input.value));
    input.addEventListener("input", () => {
      state.drafts.set(key, input.value);
      check();
    });
    input.addEventListener("keydown", (e) => e.key === "Enter" && !e.isComposing && submit());
    check();
  }

  paint();
}
const OUT_OF_PERIOD = "기간 밖 날짜라 주기 달성에는 반영되지 않아요.";

// ─────────────────────────────── 다이얼로그
class FormModal extends Modal {
  onClose() {
    this.contentEl.empty();
  }
  start(title) {
    this.titleEl.setText(title);
    this.modalEl.addClass("fdx-modal");
    this.fields = {};
    return this.contentEl;
  }
  field(parent, label) {
    const f = parent.createDiv({ cls: "fdx-field" });
    f.createDiv({ cls: "fdx-label", text: label });
    return f.createDiv({ cls: "fdx-control" });
  }
  // d[name] 과 이어진 입력칸
  input(parent, name, label, attr = {}, tag = "input") {
    const input = parent.createEl(tag, { attr: { ...(tag === "input" ? { type: "text", autocomplete: "off" } : {}), "aria-label": label, ...attr } });
    input.value = this.d[name];
    input.addEventListener("input", () => {
      this.d[name] = input.value;
      this.changed(name);
    });
    if (tag === "input") {
      input.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        this.submit();
      });
    }
    this.fields[name] = input;
    return input;
  }
  // options: [값, 글]
  select(parent, name, label, options) {
    const s = parent.createEl("select", { cls: "dropdown", attr: { "aria-label": label } });
    for (const [value, text] of options) s.createEl("option", { text, attr: { value } });
    s.value = this.d[name];
    s.addEventListener("change", () => {
      this.d[name] = s.value;
      this.changed(name);
    });
    return s;
  }
  changed() {
    this.error.setText("");
  }
  foot(ok) {
    this.error = this.contentEl.createDiv({ cls: "fdx-error", attr: { role: "alert" } });
    const btns = this.contentEl.createDiv({ cls: "modal-button-container" });
    this.ok = btns.createEl("button", { cls: "mod-cta", text: ok });
    this.ok.addEventListener("click", () => this.submit());
    btns.createEl("button", { text: "취소" }).addEventListener("click", () => this.close());
  }
  // 저장하지 못하면 입력한 내용이 사라지지 않게 열어 둠
  async send({ item, error, field }) {
    if (!item) {
      this.error.setText(error);
      this.fields[field]?.focus();
      return;
    }
    if (this.ok.disabled) return;
    this.ok.disabled = true;
    if (await this.onSubmit(item)) this.close();
    else this.ok.disabled = false;
  }
}

class LagModal extends FormModal {
  constructor(app, lag, onSubmit) {
    super(app);
    Object.assign(this, { lag, onSubmit, d: { name: lag?.name ?? "", unit: lag?.unit ?? "" } });
  }
  onOpen() {
    const c = this.start(this.lag ? "후행지표 수정" : "새 후행지표");
    const name = this.input(this.field(c, "이름"), "name", "이름", { placeholder: "예: 블로그 월 방문자" });
    this.input(this.field(c, "단위"), "unit", "단위", { placeholder: "예: 명", list: "fdx-units" });
    unitList(c, UNITS);
    if (this.lag) c.createDiv({ cls: "fdx-hint", text: "단위를 바꿔도 기록한 수치는 그대로예요." });
    this.foot(this.lag ? "저장" : "추가");
    setTimeout(() => name.focus(), 0);
  }
  submit() {
    const item = { name: cleanName(this.d.name), unit: cleanName(this.d.unit) };
    return this.send(item.name ? { item } : { error: "이름을 입력해주세요.", field: "name" });
  }
}
function unitList(parent, units) {
  const list = parent.createEl("datalist", { attr: { id: "fdx-units" } });
  for (const u of units) list.createEl("option", { attr: { value: u } });
}

class WigModal extends FormModal {
  constructor(app, lag, wig, onSubmit) {
    super(app);
    const w = wig ?? { ...newWig(lag.id), start: todayKey() };
    const text = (v) => String(v ?? "");
    const d = { ...w, start: text(w.start), end: text(w.end), goal: text(w.goal), from: text(w.from), days: text(w.days) };
    // auto: 자동으로 채운 값. 직접 고친 값은 덮어쓰지 않음
    Object.assign(this, { lag, wig, onSubmit, d, auto: { from: "", days: "" } });
    this.fill();
  }
  // 시작 수치는 시작일의 기록으로, 유지 일수는 기간 전체로 채움
  fill() {
    const { d, auto } = this;
    const start = parseDate(d.start), end = parseDate(d.end);
    const next = {
      from: start ? recordAt(this.lag.records, start)?.[1] : null,
      days: start && end && end >= start ? daysBetween(start, end) : null,
    };
    for (const k of ["from", "days"]) {
      if (next[k] == null || d[k] !== auto[k]) continue;
      d[k] = auto[k] = String(next[k]);
      if (this.fields?.[k]) this.fields[k].value = d[k];
    }
  }
  onOpen() {
    const c = this.start(this.wig ? "가중목 수정" : "새 가중목");
    const seg = c.createDiv({ cls: "fdx-seg", attr: { role: "group", "aria-label": "가중목 타입" } });
    const tabs = WIG_TYPES.map((type) => {
      const b = seg.createEl("button", { text: type, attr: { type: "button" } });
      b.addEventListener("click", () => {
        this.d.type = type;
        this.drawType();
        this.changed();
      });
      return [type, b];
    });
    this.showTab = () => tabs.forEach(([type, b]) => {
      b.toggleClass("is-active", type === this.d.type);
      b.setAttribute("aria-pressed", String(type === this.d.type));
    });
    const dates = c.createDiv({ cls: "fdx-pair" });
    this.input(this.field(dates, "시작일"), "start", "시작일", { type: "date" });
    this.input(this.field(dates, "종료일"), "end", "종료일", { type: "date" });
    this.typeBox = c.createDiv({ cls: "fdx-pair" });
    this.preview = c.createDiv({ cls: "fdx-preview", attr: { "aria-live": "polite" } });
    this.input(this.field(c, "메모"), "memo", "메모", { rows: "2" }, "textarea");
    this.foot(this.wig ? "저장" : "추가");
    this.drawType();
    this.changed();
  }
  drawType() {
    const { d, lag, typeBox: box } = this;
    box.empty();
    this.showTab();
    const number = { inputmode: "decimal" };
    const unit = (parent, text) => text && parent.createSpan({ cls: "fdx-faint", text });
    const named = (label, name) => {
      const c = this.field(box, label);
      this.input(c, name, label, number);
      return c;
    };
    if (d.type === "개선") {
      unit(named("시작 수치", "from"), lag.unit);
      unit(named("목표 수치", "goal"), lag.unit);
    } else if (d.type === "유지") {
      const days = this.field(box, "유지 일수");
      this.select(days, "mode", "세는 방식", [["연속", "연속"], ["누적", "누적"]]);
      this.input(days, "days", "유지 일수", { inputmode: "numeric" });
      unit(days, "일");
      const goal = named("목표 수치", "goal");
      unit(goal, lag.unit);
      this.select(goal, "compare", "유지 방향", [["이상", "이상"], ["이하", "이하"]]);
    } else {
      const goal = named("증감량", "goal");
      const s = goal.createEl("select", { cls: "dropdown", attr: { "aria-label": "증감 단위" } });
      for (const [value, text] of [["", lag.unit || "단위 없음"], ["%", lag.unit === "%" ? "% (비율)" : "%"]]) s.createEl("option", { text, attr: { value } });
      s.value = d.percent ? "%" : "";
      s.addEventListener("change", () => {
        d.percent = s.value === "%";
        this.changed();
      });
      this.select(this.field(box, "방향"), "direction", "방향", [["증가", "증가"], ["감소", "감소"]]);
    }
  }
  changed(name) {
    super.changed();
    if (name === "start" || name === "end") this.fill();
    const { d, lag, preview } = this;
    const wig = { ...d, start: parseDate(d.start), end: parseDate(d.end), goal: parseNumber(d.goal), from: parseNumber(d.from), days: parseNumber(d.days) };
    preview.empty();
    for (const p of wigParts(wig, lag)) preview.createSpan({ cls: p.faint ? "is-faint" : "", text: p.text });
    if (d.type === "증감" && wig.start && wig.goal != null && targetOf(wig, lag.records) == null) {
      preview.createDiv({ cls: "fdx-hint", text: "시작일이나 그 전의 기록(0이 아닌 수치)이 있어야 목표 수치를 계산할 수 있어요." });
    }
  }
  submit() {
    return this.send(readWig(this.d));
  }
}

class LeadModal extends FormModal {
  constructor(app, wig, lead, units, onSubmit) {
    super(app);
    const l = lead ?? { wigId: wig.id, text: "", start: wig.start, end: wig.end, goal: null, unit: "회", cycle: "1w", method: "합계", memo: "" };
    const d = { ...l, goal: String(l.goal ?? ""), count: l.cycle?.slice(0, -1) ?? "", cycleUnit: l.cycle?.slice(-1) ?? "w" };
    Object.assign(this, { lead, units, onSubmit, d });
  }
  onOpen() {
    const { d } = this;
    const c = this.start(this.lead ? "선행지표 수정" : "새 선행지표");
    const box = this.field(c, "문장");
    const text = this.input(box, "text", "문장", { rows: "3", placeholder: "예: {종료일}까지 {반복주기}마다 블로그 글을 {목표수치} 쓴다." }, "textarea");
    const tokens = box.createDiv({ cls: "fdx-tokens" });
    for (const token of TOKENS) {
      const b = tokens.createEl("button", { text: token, attr: { type: "button", "aria-label": `문장에 ${token} 넣기` } });
      b.addEventListener("click", () => {
        text.setRangeText(token, text.selectionStart, text.selectionEnd, "end");
        text.focus();
        d.text = text.value;
        this.changed();
      });
    }
    this.preview = c.createDiv({ cls: "fdx-preview", attr: { "aria-live": "polite" } });
    const pair = c.createDiv({ cls: "fdx-pair" });
    this.input(this.field(pair, "시작일"), "start", "시작일", { type: "date" });
    this.input(this.field(pair, "종료일"), "end", "종료일", { type: "date" });
    const goal = this.field(pair, "목표 수치 · 단위");
    this.input(goal, "goal", "목표 수치", { inputmode: "decimal", placeholder: "예: 2" });
    this.input(goal, "unit", "단위", { list: "fdx-units", placeholder: "단위" });
    unitList(c, this.units);
    const cycle = this.field(pair, "반복 주기");
    this.input(cycle, "count", "반복 주기", { inputmode: "numeric", placeholder: "없음" });
    this.select(cycle, "cycleUnit", "반복 주기 단위", Object.entries(CYCLE_UNITS));
    this.select(this.field(c, "계산 방법"), "method", "계산 방법", Object.keys(METHODS).map((m) => [m, m]));
    this.hint = c.createDiv({ cls: "fdx-hint" });
    this.input(this.field(c, "메모"), "memo", "메모", { rows: "2" }, "textarea");
    this.foot(this.lead ? "저장" : "추가");
    this.changed();
    setTimeout(() => text.focus(), 0);
  }
  changed() {
    super.changed();
    const { d } = this;
    const cycle = draftCycle(d);
    const lead = { text: cleanName(d.text), start: parseDate(d.start), end: parseDate(d.end), goal: parseNumber(d.goal), unit: cleanName(d.unit), cycle: cycle && /^[1-9]\d?[dwm]$/.test(cycle) ? cycle : null };
    this.preview.setText(lead.text ? leadText(lead) : "문장을 적으면 여기에 완성된 모습이 보여요.");
    this.preview.toggleClass("is-faint", !lead.text);
    this.hint.setText(`${METHODS[d.method]}${d.count.trim() ? "" : " 반복 주기를 비우면 기간 전체를 한 주기로 봐요."}`);
  }
  submit() {
    return this.send(readLead(this.d));
  }
}

// 기록하기 + 기록 목록. 목록의 기록을 누르면 위 칸에서 고침
class RecordsModal extends FormModal {
  constructor(app, opts) {
    super(app);
    Object.assign(this, { opts, d: { date: opts.date ?? todayKey(), value: "" } });
  }
  onOpen() {
    const { title, unit } = this.opts;
    const c = this.start("기록");
    c.createDiv({ cls: "fdx-modal-sub", text: title });
    const row = c.createDiv({ cls: "fdx-form-row" });
    this.input(row, "date", "날짜", { type: "date" });
    const value = this.input(row, "value", "수치", { inputmode: "decimal", placeholder: "수치" });
    if (unit) row.createSpan({ cls: "fdx-faint", text: unit });
    this.ok = row.createEl("button", { cls: "mod-cta", text: "기록", attr: { type: "button" } });
    this.ok.addEventListener("click", () => this.submit());
    this.hint = c.createDiv({ cls: "fdx-hint" });
    this.error = c.createDiv({ cls: "fdx-error", attr: { role: "alert" } });
    this.list = c.createDiv({ cls: "fdx-records" });
    this.load();
    this.drawList();
    setTimeout(() => value.focus(), 0);
  }
  old() {
    return this.opts.get().find(([d]) => d === this.d.date)?.[1];
  }
  // 고른 날짜에 기록이 있으면 그 수치를 채움
  load() {
    const old = this.old();
    this.d.value = String(old ?? "");
    this.fields.date.value = this.d.date;
    this.fields.value.value = this.d.value;
    this.changed();
  }
  changed(name) {
    super.changed();
    if (name === "date") {
      if (this.old() != null || this.loaded) this.load();
    }
    this.loaded = this.old() != null; // 기록이 있던 날에서 옮기면 그 수치를 남기지 않음
    this.ok.setText(this.loaded ? "수정" : "기록");
    this.hint.setText(this.d.date ? this.opts.hint(this.d.date) : "");
  }
  async submit() {
    const date = parseDate(this.d.date);
    const value = parseNumber(this.d.value);
    if (!date || value == null) {
      this.error.setText(date ? "수치를 숫자로 입력해주세요." : "날짜를 선택해주세요.");
      this.fields[date ? "value" : "date"].focus();
      return;
    }
    if (this.ok.disabled || value === this.old()) return;
    await this.put(date, value);
  }
  async put(date, value) {
    this.ok.disabled = true;
    const ok = await this.opts.save(date, value);
    this.ok.disabled = false;
    if (!ok) return;
    if (value == null && date === this.d.date) this.load();
    else this.changed();
    this.drawList();
  }
  drawList() {
    this.list.empty();
    const records = [...this.opts.get()].reverse();
    if (!records.length) this.list.createDiv({ cls: "fdx-empty", text: "아직 기록이 없어요." });
    for (const [date, value] of records) {
      const row = this.list.createDiv({ cls: "fdx-record" });
      const b = row.createEl("button", { cls: "fdx-record-button", attr: { type: "button", "aria-label": `${longDate(date)} 기록 고치기` } });
      b.createSpan({ text: longDate(date) });
      b.createSpan({ text: `${fmt(value)}${this.opts.unit}` });
      b.addEventListener("click", () => {
        this.d.date = date;
        this.load();
        this.fields.value.focus();
      });
      // 두 번 눌러야 삭제
      const x = row.createEl("button", { cls: "fdx-icon clickable-icon", attr: { type: "button", "aria-label": `${longDate(date)} 기록 삭제` } });
      setIcon(x, "x");
      x.addEventListener("click", () => {
        if (x.hasClass("is-armed")) return this.put(date, null);
        x.addClass("is-armed");
        x.setText("삭제");
      });
      x.addEventListener("blur", () => {
        x.removeClass("is-armed");
        setIcon(x, "x");
      });
    }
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

module.exports = class FourDxPlugin extends Plugin {
  onload() {
    this.views = new Set(); // 화면에 떠 있는 블록들
    guardEditorFocus(this, ".fdx");
    this.registerMarkdownCodeBlockProcessor("4dx", (source, el, ctx) => render(this, el, source, ctx));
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
};

// 테스트용
Object.assign(module.exports, { parseSource, serialize, applyToText, splitFields, josa, wigText, leadText, targetOf, wigStatus, cyclesOf, leadStatus, add, patch, record, remove, readWig, readLead, addMonths, daysBetween, render });

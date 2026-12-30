const { Plugin, MarkdownRenderChild, Modal, setIcon } = require("obsidian");

// ─────────────────────────────── 상수
const PALETTE = ["#e5484d", "#3b82f6", "#30a46c", "#f5a524", "#8e4ec6", "#12a594", "#e93d82", "#f76b15"];
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const DOW_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const ALL = "__all__";
const VIEW_ALIAS = {
  calendar: "calendar", heatmap: "heatmap", habits: "habits",
  달력: "calendar", 히트맵: "heatmap", 습관별: "habits",
};

// ─────────────────────────────── 날짜 유틸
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

// ─────────────────────────────── 파싱
// 지원 형식 (섞어 써도 됨)
//   운동하기: 2026-01-02, 2026-01-04
//   운동하기 #e5484d:
//     2026-01: 2, 4, 10-12
//     2026-02: 1
//   week-start: 일
//   명상 #3b82f6 hidden:      ← 숨긴 습관 (전체보기에서 빠짐)
//   view: heatmap             ← 히트맵 보기로 열기 (없으면 달력)
//   view: habits              ← 습관별 보기로 열기 (줄 = 습관, 칸 = 날짜)
//   2026-12: 28, 29(메모\n둘째 줄)  ← 날짜 뒤 괄호는 그날의 메모 (줄바꿈은 \n)
//   (습관 아래 줄)  hidden-memo: 턱걸이 20개{5}  ← 5번 썼을 때 배지를 숨긴 메모
const HABIT_RE = /^([^:]+?)(?:\s+(#[0-9a-fA-F]{3,8}))?(?:\s+(hidden))?\s*:\s*(.*)$/;
const MONTH_RE = /^\s*(\d{4})-(\d{1,2})\s*:\s*(.*)$/;
const FULL_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

// ── 메모
// 저장할 때: 줄마다 앞뒤 공백을 지우고 이어진 공백은 하나로 줄이고, 빈 줄을 없애 줄바꿈은 하나만 남김
const cleanMemo = (text) =>
  text
    .split(/[\r\n]+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");

// 괄호 짝이 맞으면 그대로 두고, 안 맞을 때만 \( \) 로 씀
function escapeMemo(memo) {
  let depth = 0;
  let balanced = true;
  for (const c of memo) {
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) balanced = false;
  }
  let t = memo.replace(/\\/g, "\\\\");
  if (!balanced || depth !== 0) t = t.replace(/[()]/g, "\\$&");
  return t.replace(/\n/g, "\\n");
}

// 괄호 메모를 떼어내 memos에 담고, 그 자리에 \u0001번호\u0001 표시를 남김
// (메모 안의 쉼표·세미콜론·날짜가 기록으로 읽히지 않게). 닫는 괄호가 없으면 줄 끝까지 메모
function extractMemos(text, memos) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "(") {
      out += text[i];
      continue;
    }
    let memo = "";
    let depth = 1;
    for (i++; i < text.length; i++) {
      const c = text[i];
      const next = text[i + 1];
      if (c === "\\" && next && "n\\()".includes(next)) {
        memo += next === "n" ? "\n" : next;
        i++;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) break;
      memo += c;
    }
    out = `${out.trimEnd()}\u0001${memos.length}\u0001 `;
    memos.push(cleanMemo(memo));
  }
  return out;
}

// ── 자주 쓰는 메모: 짧은 메모를 여러 번 쓰면 배지로 보여줌. 횟수는 저장하지 않고 기록에서 셈
const FREQ_MAX_LEN = 10; // 이 글자 수 미만만
const FREQ_MIN = 3; // 이만큼 쓰면 나타나고, 숨긴 뒤에도 이만큼 더 쓰면 다시 나타남
function memoCount(h, memo) {
  let n = 0;
  for (const m of h.memos.values()) if (m === memo) n++;
  return n;
}
// 많이 쓴 순
function frequentMemos(h) {
  const counts = new Map();
  for (const m of h.memos.values()) if ([...m].length < FREQ_MAX_LEN) counts.set(m, (counts.get(m) ?? 0) + 1);
  return [...counts]
    .filter(([m, n]) => n >= (h.hiddenMemos.get(m) ?? 0) + FREQ_MIN)
    .sort((a, b) => b[1] - a[1])
    .map(([m]) => m);
}

// 숨긴 메모 줄: `메모{숨길 때 쓴 횟수}` 를 쉼표로 이음. 메모 안의 { 는 \{ 로 씀
const HIDDEN_MEMO_RE = /^\s+hidden-memo\s*:\s*(.*)$/;
function parseHiddenMemos(text, out) {
  for (const [, raw, n] of text.matchAll(/((?:\\.|[^\\{])+)\{(\d+)\}[\s,]*/g)) {
    const memo = cleanMemo(raw.replace(/\\([n\\{])/g, (_, c) => (c === "n" ? "\n" : c)));
    if (memo) out.set(memo, +n);
  }
}
const serializeHiddenMemos = (map) =>
  [...map].map(([m, n]) => `${m.replace(/[\\{]/g, "\\$&").replace(/\n/g, "\\n")}{${n}}`).join(", ");

function parseDays(text, y, m, h, memos) {
  const out = h.dates;
  // 기간(10-12)에 붙은 메모는 마지막 날의 메모
  const setMemo = (k, id) => {
    if (id != null && memos[id] && out.has(k)) h.memos.set(k, memos[id]);
  };
  for (const raw of text.split(/[\s,]+/)) {
    if (!raw) continue;
    const [tok, memoId] = raw.split("\u0001");
    const r = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(tok);
    if (r) {
      const a = +r[1], b = r[2] ? +r[2] : a;
      for (let d = Math.min(a, b); d <= Math.max(a, b); d++) if (validDate(y, m, d)) out.add(keyOf(y, m, d));
      setMemo(keyOf(y, m, Math.max(a, b)), memoId);
      continue;
    }
    const f = FULL_RE.exec(tok);
    if (f && validDate(+f[1], +f[2] - 1, +f[3])) {
      const k = keyOf(+f[1], +f[2] - 1, +f[3]);
      out.add(k);
      setMemo(k, memoId);
    }
  }
}

function parseDates(source, h) {
  const memos = [];
  const text = extractMemos(source, memos);
  // "2026-01: 2, 4; 2026-02: 1" 처럼 한 줄에 월 묶음을 여러 개 써도 됨
  for (const seg of text.split(";")) {
    const mm = MONTH_RE.exec(seg);
    if (mm) parseDays(mm[3], +mm[1], +mm[2] - 1, h, memos);
    else parseDays(seg, NaN, NaN, h, memos); // 전체 날짜만 인식
  }
}

function parseSource(source) {
  const data = { habits: [], weekStart: 1, weekStartRaw: null, view: "calendar" };
  let cur = null;
  for (const raw of source.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith("//")) continue;

    const ws = /^\s*week-start\s*:\s*(\S+)\s*$/i.exec(line);
    if (ws && DOW[ws[1].toLowerCase()] != null) {
      data.weekStart = DOW[ws[1].toLowerCase()];
      data.weekStartRaw = ws[1];
      continue;
    }
    const vw = /^\s*view\s*:\s*(calendar|heatmap|habits|달력|히트맵|습관별)\s*$/i.exec(line);
    if (vw) {
      data.view = VIEW_ALIAS[vw[1].toLowerCase()];
      continue;
    }
    const hm = cur && HIDDEN_MEMO_RE.exec(line);
    if (hm) {
      parseHiddenMemos(hm[1], cur.hiddenMemos);
      continue;
    }
    if (cur && (MONTH_RE.test(line) || /^\s+/.test(line))) {
      parseDates(line, cur);
      continue;
    }
    const h = HABIT_RE.exec(line.trim());
    if (!h) continue;
    cur = { name: h[1].trim(), color: h[2] || null, hidden: !!h[3], dates: new Set(), memos: new Map(), hiddenMemos: new Map() };
    data.habits.push(cur);
    parseDates(h[4], cur);
  }
  recolor(data);
  return data;
}

const autoColor = (i) => PALETTE[i % PALETTE.length];
// 새 습관 기본 색: 아직 안 쓴 팔레트 색 → 다 썼으면 순서대로
function suggestColor(data) {
  const used = new Set(data.habits.map((h) => h.dot.toLowerCase()));
  return PALETTE.find((p) => !used.has(p)) ?? autoColor(data.habits.length);
}
function recolor(data) {
  data.habits.forEach((h, i) => (h.dot = h.color || autoColor(i)));
}

// 월 단위로 묶어서 다시 씀
function serialize(data) {
  const out = [];
  if (data.weekStartRaw) out.push(`week-start: ${data.weekStartRaw}`);
  if (data.view !== "calendar") out.push(`view: ${data.view}`);
  for (const h of data.habits) {
    out.push(`${h.name}${h.color ? " " + h.color : ""}${h.hidden ? " hidden" : ""}:`);
    if (h.hiddenMemos.size) out.push(`  hidden-memo: ${serializeHiddenMemos(h.hiddenMemos)}`);
    const byMonth = new Map();
    for (const k of [...h.dates].sort()) {
      const ym = k.slice(0, 7);
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      const memo = h.memos.get(k);
      byMonth.get(ym).push(+k.slice(8) + (memo ? `(${escapeMemo(memo)})` : ""));
    }
    for (const [ym, days] of byMonth) out.push(`  ${ym}: ${days.join(", ")}`);
  }
  return out.join("\n");
}

// ─────────────────────────────── 통계
// 오늘(또는 어제)까지 이어지는 연속 일수
function streak(h) {
  let d = new Date();
  let k = keyOf(d.getFullYear(), d.getMonth(), d.getDate());
  if (!h.dates.has(k)) d.setDate(d.getDate() - 1);
  let n = 0;
  for (;;) {
    k = keyOf(d.getFullYear(), d.getMonth(), d.getDate());
    if (!h.dates.has(k)) return n;
    n++;
    d.setDate(d.getDate() - 1);
  }
}

// ─────────────────────────────── 열린 팝오버 (한 번에 하나)
let pop = null;
function closePopover() {
  pop?.close();
}

// ─────────────────────────────── 블록 상태 (다시 그려져도 월/필터 유지)
const viewState = new Map(); // `${path}:${lineStart}` → { y, m, filter }

// ─────────────────────────────── 블록 내용 저장 (블록 안쪽 줄만 다시 씀)
// 팝오버가 열린 채 노트를 닫으면 getSectionInfo가 null이라, 블록이 그릴 때(info·source) 그대로인 경우에만 그 자리에 씀
function makeSaver(plugin, el, ctx, data, info, source) {
  return async () => {
    const live = ctx.getSectionInfo(el);
    const sec = live ?? info;
    const file = plugin.app.vault.getAbstractFileByPath(ctx.sourcePath);
    if (!sec || !file) return;
    const body = serialize(data);
    await plugin.app.vault.process(file, (text) => {
      const lines = text.split("\n");
      // 연속 클릭으로 블록 길이가 바뀌어도 맞게: 여는 줄 확인 후 닫는 줄을 다시 찾음
      const open = /^\s*(`{3,}|~{3,})\s*hab+it\b/.exec(lines[sec.lineStart] ?? "");
      if (!open) return text;
      const fence = open[1];
      let end = -1;
      for (let i = sec.lineStart + 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t.startsWith(fence[0].repeat(fence.length)) && /^(`+|~+)$/.test(t)) {
          end = i;
          break;
        }
      }
      if (end === -1) return text;
      if (!live && lines.slice(sec.lineStart + 1, end).join("\n").trimEnd() !== source.trimEnd()) return text;
      lines.splice(sec.lineStart + 1, end - sec.lineStart - 1, ...(body ? body.split("\n") : []));
      return lines.join("\n");
    });
  };
}

// ─────────────────────────────── 히트맵 공통
const HEAT_MAX_WEEKS = 53; // '최근' 보기의 최대 주 수 (이번 주 + 지난 52주)
const HEAT_MIN_WEEKS = 8;
const HEAT_CELL = 10; // 칸 크기(px). styles.css .habit-heat-grid 의 --habit-heat-cell 과 같게
const HEAT_GAP = 3; // styles.css .habit-heat-grid gap 과 같게
const HEAT_DOW_W = 18; // 요일 이름 열 폭(대략)

// '최근' 보기: 블록 안쪽 폭에 들어가는 주 수
function heatWeeksFor(width) {
  const n = Math.floor((width - HEAT_DOW_W + HEAT_GAP) / (HEAT_CELL + HEAT_GAP));
  return Math.max(HEAT_MIN_WEEKS, Math.min(HEAT_MAX_WEEKS, n));
}
const HEAT_MIN = 20; // 전체보기에서 가장 연한 색의 진하기(%)

// 히트맵 기간: year가 null이면 최근 weeks주(폭에 맞춤), 아니면 그 해 1월 1일 ~ 12월 31일
function heatRange(year, weekStart, weeks) {
  const t = new Date();
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  let from, to, label;
  if (year == null) {
    const lead = (today.getDay() - weekStart + 7) % 7;
    from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - lead - (weeks - 1) * 7);
    to = today;
    label = "최근";
  } else {
    from = new Date(year, 0, 1);
    to = new Date(year, 11, 31);
    label = `${year}년`;
  }
  return { year, from, to, today, label, fromKey: dateKey(from), toKey: dateKey(to) };
}

// ─────────────────────────────── 습관별 보기 공통 (한 줄 = 습관, 한 칸 = 하루)
const ROWS_CELL = 12; // styles.css .habit-rows-grid 의 --habit-heat-cell 과 같게
const ROWS_MIN_DAYS = 14;
const ROWS_DEFAULT_DAYS = 40; // 아직 폭을 모를 때
const rowsLabelWidth = (width) => (width < 420 ? 92 : 128); // 왼쪽 습관 목록 폭

// '최근' 보기: 블록 안쪽 폭에 들어가는 날 수
function rowsDaysFor(width) {
  return Math.max(ROWS_MIN_DAYS, Math.floor((width - rowsLabelWidth(width)) / (ROWS_CELL + HEAT_GAP)));
}

// 히트맵 기간과 같되, 최근은 days일
function rowsRange(year, days) {
  const range = heatRange(year, 0, 1);
  const { today } = range;
  if (year == null) range.from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1);
  return { ...range, fromKey: dateKey(range.from) };
}

// 가로 스크롤 첫 위치. 연도 보기에서 오늘이 있으면 오늘 칸이 오른쪽 끝에 딱 맞게, 아니면 기간의 끝
// 체크해서 다시 그려질 때는 보던 자리를 유지 (다른 보기·기간으로 넘어가면 다시 첫 위치)
function initScroll(scroll, state, view, year) {
  const id = `${view}:${year}`;
  const so = new ResizeObserver(() => {
    if (!scroll.clientWidth) return; // 아직 화면에 안 붙음
    so.disconnect();
    const today = scroll.querySelector(".habit-heat-cell.is-today");
    if (year != null && state.scroll?.id === id) scroll.scrollLeft = state.scroll.left;
    else if (year != null && today) {
      // 오른쪽 여유(padding)만큼 안쪽이 블록의 실제 끝. 연초라 스크롤이 모자라면 맨 앞(0)에 머묾
      const edge = scroll.getBoundingClientRect().right - parseFloat(getComputedStyle(scroll).paddingRight || 0);
      scroll.scrollLeft += today.getBoundingClientRect().right - edge;
    } else scroll.scrollLeft = scroll.scrollWidth;
    state.keepScroll = () => {
      if (scroll.isConnected) state.scroll = { id, left: scroll.scrollLeft };
    };
    state.keepScroll();
    scroll.addEventListener("scroll", state.keepScroll);
  });
  so.observe(scroll);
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

// 기간의 잔디 격자를 그림. decorate(cell, k, date)로 칸을 꾸밈
// 기간 밖 칸은 자리만 차지하고, 오늘 이후 칸은 빈 칸(클릭 안 됨)
function buildHeatGrid(parent, weekStart, range, state, decorate) {
  const { from, to, today } = range;
  const tKey = todayKey();
  const lead = (from.getDay() - weekStart + 7) % 7;
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate() - lead);
  const dayAt = (i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
  const days = Math.round((to - start) / 86400000) + 1;
  const weeks = Math.ceil(days / 7);

  const scroll = parent.createDiv({ cls: "habit-heat-scroll" });
  const grid = scroll.createDiv({ cls: "habit-heat-grid" });
  grid.style.setProperty("--habit-heat-weeks", String(weeks));

  // 요일 이름 (월·수·금만)
  for (let r = 0; r < 7; r++) {
    const dow = (weekStart + r) % 7;
    const lb = grid.createDiv({ cls: "habit-heat-dow", text: dow % 2 === 1 ? DOW_NAMES[dow] : "" });
    lb.style.gridRow = String(r + 2);
  }
  // 월 이름: 1일이 들어 있는 주 위에 ('최근'에서는 1월 대신 연도)
  const labels = [];
  for (let c = 0; c < weeks; c++) {
    for (let r = 0; r < 7; r++) {
      const d = dayAt(c * 7 + r);
      if (d.getDate() === 1 && d >= from && d <= to) labels.push([c, d]);
    }
  }
  if (!labels.length || labels[0][0] >= 3) labels.unshift([0, from]);
  for (const [c, d] of labels) {
    const text = range.year == null && d.getMonth() === 0 ? `${d.getFullYear()}` : `${d.getMonth() + 1}월`;
    grid.createDiv({ cls: "habit-heat-month", text }).style.gridColumn = String(c + 2);
  }
  // 칸
  for (let c = 0; c < weeks; c++) {
    for (let r = 0; r < 7; r++) {
      const d = dayAt(c * 7 + r);
      const k = dateKey(d);
      const cell = grid.createDiv({ cls: "habit-heat-cell" });
      cell.style.gridColumn = String(c + 2);
      cell.style.gridRow = String(r + 2);
      if (d < from || d > to) {
        cell.addClass("is-out");
        continue;
      }
      if (k > tKey) {
        cell.addClass("is-upcoming");
        continue;
      }
      cell.dataset.k = k;
      if (k === tKey) cell.addClass("is-today");
      decorate(cell, k, d);
    }
  }
  initScroll(scroll, state, "heatmap", range.year);
  dragToScroll(scroll);
  return grid;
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

// ─────────────────────────────── 렌더링
function render(plugin, el, source, ctx) {
  const data = parseSource(source);
  const info = ctx.getSectionInfo(el);
  const sKey = `${ctx.sourcePath}:${info ? info.lineStart : "?"}`;
  const now = new Date();
  const state = viewState.get(sKey) ?? { y: now.getFullYear(), m: now.getMonth(), filter: ALL };
  viewState.set(sKey, state);
  if (state.filter !== ALL && !data.habits.some((h) => h.name === state.filter)) state.filter = ALL;

  const root = el.createDiv({ cls: "habit-cal" });
  // 블록 안쪽 폭 (padding 제외). 아직 화면에 안 붙었으면 0
  const innerWidth = () => {
    const cs = getComputedStyle(root);
    return root.clientWidth - parseFloat(cs.paddingLeft || 0) - parseFloat(cs.paddingRight || 0);
  };
  // '최근' 보기: 폭이 바뀌어 들어가는 주 수가 달라지면 다시 그림
  const ro = new ResizeObserver(() => {
    if (!root.isConnected) return ro.disconnect();
    const w = innerWidth();
    if (w <= 0) return;
    const weeks = heatWeeksFor(w);
    const days = rowsDaysFor(w);
    const changed =
      (data.view === "heatmap" && weeks !== state.heatWeeks) || (data.view === "habits" && days !== state.rowsDays);
    state.heatWeeks = weeks;
    state.rowsDays = days;
    if (changed && state.heatYear == null) draw();
  });
  ro.observe(root);
  // 라이브 프리뷰에서 클릭 시 소스 편집으로 전환되지 않도록
  root.addEventListener("mousedown", (e) => e.stopPropagation());
  root.addEventListener("click", (e) => e.stopPropagation());

  // 블록이 다시 그려지거나 노트를 닫으면, 매달린 월 선택기도 닫음
  const closePicker = () => picker && root.contains(picker.anchor) && picker.close();
  const child = new MarkdownRenderChild(el);
  child.onunload = closePicker;
  ctx.addChild(child);

  const editable = !!info;
  const save = makeSaver(plugin, el, ctx, data, info, source);

  function draw() {
    state.keepScroll?.();
    closePicker();
    root.empty();
    const heat = data.view === "heatmap";
    const rows = data.view === "habits";
    const byYear = heat || rows; // 기간을 '최근'·연도로 넘기는 보기 (달력은 달)
    root.toggleClass("is-heatmap", byYear);
    const { y, m } = state;
    const single = rows || state.filter === ALL ? null : data.habits.find((h) => h.name === state.filter);
    const visible = data.habits.filter((h) => !h.hidden); // 전체보기에 나오는 습관
    // 칩·통계 숫자: 달력은 보고 있는 달, 나머지는 보고 있는 기간
    const ymPrefix = `${y}-${pad(m + 1)}-`;
    // '최근' 길이: 지금 폭으로 계산 (아직 화면에 안 붙었으면 지난 값, 없으면 최대)
    const w = innerWidth();
    if (w > 0) {
      state.heatWeeks = heatWeeksFor(w);
      state.rowsDays = rowsDaysFor(w);
    }
    const range = rows
      ? rowsRange(state.heatYear ?? null, state.rowsDays ?? ROWS_DEFAULT_DAYS)
      : heatRange(state.heatYear ?? null, data.weekStart, state.heatWeeks ?? HEAT_MAX_WEEKS);
    const periodCount = (h) =>
      byYear
        ? [...h.dates].filter((k) => k >= range.fromKey && k <= range.toKey).length
        : [...h.dates].filter((k) => k.startsWith(ymPrefix)).length;

    // ── 헤더
    const head = root.createDiv({ cls: "habit-cal-head" });
    const nav = head.createDiv({ cls: "habit-cal-nav" });
    const btn = (icon, label, fn) => {
      const b = nav.createEl("button", { cls: "habit-cal-btn clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.addEventListener("click", fn);
      return b;
    };
    if (byYear) {
      // 이전 연도들 < 올해 < 최근 (기록이 있는 가장 이른 해까지)
      const thisYear = now.getFullYear();
      let minYear = thisYear;
      for (const h of data.habits) for (const k of h.dates) minYear = Math.min(minYear, +k.slice(0, 4));
      const hy = state.heatYear ?? null;
      const prev = btn("chevron-left", "이전", () => {
        state.heatYear = hy == null ? thisYear : hy - 1;
        draw();
      });
      if (hy != null && hy <= minYear) prev.addClass("is-invisible");
      nav.createSpan({ cls: "habit-cal-title is-heat", text: range.label });
      const next = btn("chevron-right", "다음", () => {
        state.heatYear = hy == null || hy >= thisYear ? null : hy + 1;
        draw();
      });
      if (hy == null) next.addClass("is-invisible");
    } else {
      btn("chevron-left", "이전 달", () => {
        state.m--;
        if (state.m < 0) (state.m = 11), state.y--;
        draw();
      });
      // 누르면 월 선택기로 한 번에 이동
      const title = nav.createEl("button", {
        cls: "habit-cal-title",
        text: `${y}년 ${m + 1}월`,
        attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" },
      });
      title.addEventListener("click", () => {
        if (picker?.anchor === title) return picker.close(true);
        closePopover();
        openMonthPicker(title, {
          label: "이동할 월",
          value: y * 12 + m,
          onPick: (month) => {
            state.y = Math.floor(month / 12);
            state.m = month % 12;
            draw();
          },
        });
      });
      btn("chevron-right", "다음 달", () => {
        state.m++;
        if (state.m > 11) (state.m = 0), state.y++;
        draw();
      });
      if (y !== now.getFullYear() || m !== now.getMonth()) {
        const t = nav.createEl("button", { cls: "habit-cal-today-btn", text: "오늘" });
        t.addEventListener("click", () => {
          state.y = now.getFullYear();
          state.m = now.getMonth();
          draw();
        });
      }
    }

    const right = head.createDiv({ cls: "habit-cal-right" });
    // 달력 | 히트맵 | 습관별 전환 (블록에 `view: heatmap` 처럼 저장돼 다음에 열어도 유지)
    const seg = right.createDiv({ cls: "habit-cal-seg" });
    for (const [v, icon, label] of [
      ["calendar", "calendar-days", "달력"],
      ["heatmap", "layout-grid", "히트맵"],
      ["habits", "list", "습관별"],
    ]) {
      const b = seg.createEl("button", { cls: "habit-cal-seg-btn clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      const on = data.view === v;
      b.toggleClass("is-active", on);
      b.setAttribute("aria-pressed", String(on));
      b.addEventListener("click", () => {
        if (on) return;
        closePopover();
        data.view = v;
        draw();
        if (editable) save();
      });
    }
    if (editable) {
      const add = right.createEl("button", { cls: "habit-cal-add", text: "+ 새 습관" });
      add.addEventListener("click", () =>
        new HabitModal(
          plugin.app,
          { title: "새 습관", okText: "추가", color: suggestColor(data), existing: data.habits.map((h) => h.name) },
          (name, color) => {
            data.habits.push({ name, color, hidden: false, dates: new Set(), memos: new Map(), hiddenMemos: new Map() });
            recolor(data);
            draw();
            save();
          }
        ).open()
      );
    }

    if (!data.habits.length) {
      root.createDiv({ cls: "habit-cal-empty", text: "습관이 없어요. 블록 안에 `운동하기:` 처럼 한 줄씩 적어주세요." });
      return;
    }
    // 습관별 보기는 왼쪽 목록이 칩을 대신함
    if (rows) {
      if (visible.length) drawRows(visible, range, periodCount);
      else root.createDiv({ cls: "habit-cal-empty", text: "모든 습관을 숨겼어요. 달력이나 히트맵 보기에서 숨긴 습관을 고를 수 있어요." });
      return;
    }
    // ── 습관 칩: 라디오처럼 하나를 고름 ([전체] 또는 습관 하나)
    const hidden = data.habits.filter((h) => h.hidden);
    if (single?.hidden) state.showHidden = true;
    if (!hidden.length) state.showHidden = false;
    const chips = root.createDiv({ cls: "habit-cal-chips", attr: { role: "radiogroup" } });
    const chipHabit = new Map(); // 칩 요소 → 습관
    const chip = (h) => {
      const on = h ? single === h : !single;
      const c = chips.createEl("button", { cls: "habit-cal-chip", attr: { role: "radio", "aria-checked": String(on) } });
      c.toggleClass("is-active", on);
      if (h) {
        c.addClass("is-habit");
        chipHabit.set(c, h);
        c.style.setProperty("--habit-cal-color", h.dot);
        c.toggleClass("is-hidden", h.hidden);
        c.createSpan({ cls: "habit-cal-dot" }).style.background = h.dot;
        c.createSpan({ text: h.name });
        c.createSpan({ cls: "habit-cal-legend-count", text: String(periodCount(h)) });
      } else {
        c.createSpan({ text: "전체" });
      }
      c.addEventListener("click", () => {
        if (on || dragJustEnded) return;
        closePopover();
        state.filter = h ? h.name : ALL;
        draw();
      });
      if (h && editable) dragChip(c, chips, chipHabit);
    };
    chip(null);
    for (const h of visible) chip(h);
    if (state.showHidden) for (const h of hidden) chip(h);
    if (hidden.length) {
      const t = chips.createEl("button", {
        cls: "habit-cal-chip is-toggle",
        attr: { "aria-label": state.showHidden ? "숨긴 습관 감추기" : "숨긴 습관 보기" },
      });
      setIcon(t.createSpan({ cls: "habit-cal-chip-icon" }), state.showHidden ? "eye-off" : "eye");
      t.createSpan({ text: state.showHidden ? "감추기" : `숨김 ${hidden.length}` });
      t.addEventListener("click", () => {
        state.showHidden = !state.showHidden;
        draw();
      });
    }

    // ── 고른 습관 통계 + 수정(연필)
    if (single) {
      const st = root.createDiv({ cls: "habit-cal-stats" });
      st.createSpan({ text: `${heat ? range.label : "이번 달"} ${periodCount(single)}일` });
      st.createSpan({ text: `연속 ${streak(single)}일` });
      st.createSpan({ text: `누적 ${single.dates.size}일` });
      if (single.hidden) st.createSpan({ cls: "habit-cal-badge", text: "숨김" });
      if (editable) {
        const pen = st.createEl("button", { cls: "habit-cal-edit clickable-icon", attr: { "aria-label": "습관 수정" } });
        setIcon(pen, "pencil");
        pen.addEventListener("click", () => openEdit(single));
      }
    }

    if (!single && !visible.length) {
      root.createDiv({ cls: "habit-cal-empty", text: "모든 습관을 숨겼어요. '숨김' 칩을 누르면 숨긴 습관을 고를 수 있어요." });
      return;
    }

    if (heat) drawHeatmap(single, visible, range);
    else drawCalendar(single, visible);
  }

  // ── 칩 드래그로 습관 순서 바꾸기
  // 마우스: 4px 넘게 움직이면 시작 / 터치: 0.35초 꾹 누른 뒤 시작 (그 전에 움직이면 스크롤)
  let dragJustEnded = false;
  function dragChip(c, chips, chipHabit) {
    c.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const touch = e.pointerType !== "mouse";
      const sx = e.clientX, sy = e.clientY;
      let drag = null;
      let holdTimer = null;

      const begin = (x, y) => {
        const r = c.getBoundingClientRect();
        const ghost = document.body.createDiv({ cls: "habit-cal-chip-ghost" });
        ghost.appendChild(c.cloneNode(true));
        ghost.style.width = `${r.width}px`;
        drag = { ghost, dx: x - r.left, dy: y - r.top, start: [...chips.children].indexOf(c) };
        c.addClass("is-placeholder");
        root.addClass("is-chip-dragging");
        moveGhost(x, y);
      };
      const moveGhost = (x, y) => {
        drag.ghost.style.transform = `translate3d(${x - drag.dx}px, ${y - drag.dy}px, 0)`;
        // 포인터가 올라간 칩의 가운데를 기준으로 앞·뒤에 자리를 옮김 (습관 칩끼리만)
        for (const o of chips.querySelectorAll(".habit-cal-chip.is-habit")) {
          if (o === c) continue;
          const r = o.getBoundingClientRect();
          if (x < r.left || x > r.right || y < r.top - 2 || y > r.bottom + 2) continue;
          const before = x < r.left + r.width / 2;
          if (before && o.previousElementSibling !== c) chips.insertBefore(c, o);
          else if (!before && o.nextElementSibling !== c) chips.insertBefore(c, o.nextElementSibling);
          break;
        }
      };
      const onMove = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        if (!drag) {
          const far = Math.hypot(ev.clientX - sx, ev.clientY - sy) > 4;
          if (!far) return;
          if (touch) return cleanup(); // 꾹 누르기 전에 움직였으면 스크롤로 넘김
          begin(ev.clientX, ev.clientY);
          return;
        }
        ev.preventDefault();
        moveGhost(ev.clientX, ev.clientY);
      };
      const onTouchMove = (ev) => {
        if (drag) ev.preventDefault(); // 드래그 중에는 화면 스크롤 막기
      };
      const onUp = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        const was = drag;
        cleanup();
        if (!was) return;
        // 클릭(보기 전환)으로 처리되지 않게
        dragJustEnded = true;
        setTimeout(() => (dragJustEnded = false), 0);
        const order = [...chips.querySelectorAll(".habit-cal-chip.is-habit")].map((el) => chipHabit.get(el));
        reorder(order);
      };
      const cleanup = () => {
        clearTimeout(holdTimer);
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", onUp, true);
        document.removeEventListener("pointercancel", onUp, true);
        document.removeEventListener("touchmove", onTouchMove, { capture: true });
        if (drag) {
          drag.ghost.remove();
          c.removeClass("is-placeholder");
          root.removeClass("is-chip-dragging");
        }
      };
      document.addEventListener("pointermove", onMove, true);
      document.addEventListener("pointerup", onUp, true);
      document.addEventListener("pointercancel", onUp, true);
      document.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
      if (touch) holdTimer = setTimeout(() => begin(sx, sy), 350);
    });
  }

  // 칩에 보이는 습관들의 새 순서를 data.habits에 반영 (안 보이는 숨긴 습관은 제자리)
  function reorder(order) {
    const slots = [];
    data.habits.forEach((h, i) => order.includes(h) && slots.push(i));
    if (order.every((h, i) => data.habits[slots[i]] === h)) return draw();
    // 자동 색은 순서를 따라가므로, 순서를 바꿔도 색이 그대로이게 지금 색을 고정
    for (const h of data.habits) if (!h.color) h.color = h.dot;
    slots.forEach((idx, i) => (data.habits[idx] = order[i]));
    recolor(data);
    draw();
    save();
  }

  // 날짜 칸 클릭: 체크와 메모 팝오버. single이 있으면 그 습관만, 없으면 보이는 습관 전부
  function onDayClick(cell, k, label, single) {
    const wasOpen = isActive(k, single);
    closePopover();
    if (!wasOpen) openPopover(cell, k, label, single);
  }
  const isActive = (k, h) => !!pop && pop.key === k && pop.habit === (h ?? null) && pop.owner === root;

  // 히트맵·습관별 보기에서 메모가 있는 날: 칸 오른쪽 위 모서리에 작은 표시 (달력은 습관 이름 옆 아이콘)
  const markMemo = (cell, k, habits) => cell.toggleClass("has-memo", habits.some((h) => h.memos.has(k)));

  // ── 달력
  function drawCalendar(single, visible) {
    const { y, m } = state;
    const grid = root.createDiv({ cls: "habit-cal-grid" });
    if (single) grid.style.setProperty("--habit-cal-color", single.dot);
    for (let i = 0; i < 7; i++) {
      const dow = (data.weekStart + i) % 7;
      grid.createDiv({ cls: `habit-cal-dow dow-${dow}`, text: DOW_NAMES[dow] });
    }
    const lead = (new Date(y, m, 1).getDay() - data.weekStart + 7) % 7;
    for (let i = 0; i < lead; i++) grid.createDiv({ cls: "habit-cal-cell is-blank" });

    const tKey = todayKey();
    const last = new Date(y, m + 1, 0).getDate();
    for (let d = 1; d <= last; d++) {
      const k = keyOf(y, m, d);
      const cell = grid.createDiv({ cls: `habit-cal-cell dow-${new Date(y, m, d).getDay()}` });
      if (k === tKey) cell.addClass("is-today");
      if (k > tKey) cell.addClass("is-future");
      cell.createDiv({ cls: "habit-cal-num", text: String(d) });

      if (single?.dates.has(k)) cell.addClass("is-done");
      // 한 습관에 한 줄: 색 점 + 이름 + 메모가 있으면 아이콘
      for (const h of single ? [single] : visible) {
        if (!h.dates.has(k)) continue;
        const line = cell.createDiv({ cls: "habit-cal-line" });
        line.createSpan({ cls: "habit-cal-dot" }).style.background = h.dot;
        line.createSpan({ cls: "habit-cal-line-name", text: h.name });
        if (h.memos.has(k)) setIcon(line.createSpan({ cls: "habit-cal-line-memo", attr: { role: "img", "aria-label": "메모 있음" } }), "file-text");
      }

      if (!editable) continue;
      cell.addClass("is-clickable");
      if (isActive(k, single)) cell.addClass("is-active");
      cell.addEventListener("click", () => onDayClick(cell, k, `${m + 1}월 ${d}일`, single));
    }
  }

  // ── 히트맵: 단일 습관은 습관 색, 전체보기는 그날 한 습관 수만큼 진한 파란색
  function drawHeatmap(single, visible, range) {
    const wrap = root.createDiv({ cls: "habit-heat" });
    if (single) wrap.style.setProperty("--habit-cal-color", single.dot);
    else wrap.addClass("is-all");
    const n = visible.length;
    // 진하기 기준: 이 기간에 보이는 칸 중 가장 많이 한 날 = 가장 진한 색
    const perDay = new Map();
    for (const h of visible)
      for (const k of h.dates) if (k >= range.fromKey && k <= range.toKey) perDay.set(k, (perDay.get(k) ?? 0) + 1);
    const max = Math.max(1, ...perDay.values());
    const grid = buildHeatGrid(wrap, data.weekStart, range, state, (cell, k, d) => {
      const date = `${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW_NAMES[d.getDay()]})`;
      if (single) {
        if (single.dates.has(k)) cell.addClass("is-done");
        cell.setAttribute("aria-label", date);
      } else {
        const c = perDay.get(k) ?? 0;
        if (c) {
          // 1개 = 가장 연하게, 최대 = 가장 진하게, 그 사이는 개수마다 고르게
          const pct = max === 1 ? 100 : HEAT_MIN + ((c - 1) / (max - 1)) * (100 - HEAT_MIN);
          cell.addClass("is-lv");
          cell.style.setProperty("--habit-heat-lv", `${Math.round(pct)}%`);
        }
        cell.setAttribute("aria-label", `${date} · ${c}/${n}`);
      }
      markMemo(cell, k, single ? [single] : visible);
      if (!editable) return;
      cell.addClass("is-clickable");
      if (isActive(k, single)) cell.addClass("is-active");
    });
    if (editable) {
      grid.addEventListener("click", (e) => {
        const cell = e.target.closest?.(".habit-heat-cell[data-k]");
        if (!cell) return;
        const k = cell.dataset.k;
        const [, mm, dd] = k.split("-").map(Number);
        onDayClick(cell, k, `${mm}월 ${dd}일`, single);
      });
    }
  }

  // ── 습관별: 줄 = 습관(기간 안에서 많이 한 순), 칸 = 날짜. 한 날은 습관 색으로 칠함
  function drawRows(visible, range, periodCount) {
    const list = visible.map((h) => ({ h, n: periodCount(h) })).sort((a, b) => b.n - a.n); // 같으면 원래 순서
    const { from, to } = range;
    const days = [];
    for (let d = from; d <= to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) days.push(d);
    const tKey = todayKey();

    const scroll = root.createDiv({ cls: "habit-heat-scroll habit-rows-scroll" });
    const grid = scroll.createDiv({ cls: "habit-heat-grid habit-rows-grid" });
    grid.style.setProperty("--habit-rows-days", String(days.length));
    grid.style.setProperty("--habit-rows-label", `${rowsLabelWidth(innerWidth() || Infinity)}px`);
    grid.createDiv({ cls: "habit-rows-corner" });

    // 날짜 축: 첫 줄은 월(1일 위), 둘째 줄은 한 주가 시작하는 날의 일
    const firsts = days.flatMap((d, i) => (d.getDate() === 1 ? [i] : []));
    if (!firsts.length || firsts[0] >= 3) firsts.unshift(0);
    for (const i of firsts) {
      const d = days[i];
      const text = range.year == null && d.getMonth() === 0 && d.getDate() === 1 ? `${d.getFullYear()}` : `${d.getMonth() + 1}월`;
      grid.createDiv({ cls: "habit-heat-month", text }).style.gridColumn = String(i + 2);
    }
    days.forEach((d, i) => {
      if (d.getDay() !== data.weekStart) return;
      grid.createDiv({ cls: "habit-rows-day", text: String(d.getDate()) }).style.gridColumn = String(i + 2);
    });

    list.forEach(({ h, n }, r) => {
      const row = String(r + 3);
      const lb = grid.createDiv({ cls: "habit-rows-label" });
      lb.style.gridRow = row;
      lb.createSpan({ cls: "habit-cal-dot" }).style.background = h.dot;
      lb.createSpan({ cls: "habit-rows-name", text: h.name });
      lb.createSpan({ cls: "habit-cal-legend-count", text: String(n) });
      if (editable) {
        lb.addClass("is-clickable");
        lb.setAttribute("aria-label", `${h.name} 수정`);
        lb.addEventListener("click", () => openEdit(h));
      }
      days.forEach((d, i) => {
        const k = dateKey(d);
        const cell = grid.createDiv({ cls: "habit-heat-cell" });
        cell.style.gridRow = row;
        cell.style.gridColumn = String(i + 2);
        if (k > tKey) {
          cell.addClass("is-upcoming");
          return;
        }
        cell.dataset.k = k;
        cell.dataset.row = String(r);
        cell.setAttribute("aria-label", `${h.name} · ${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW_NAMES[d.getDay()]})`);
        if (k === tKey) cell.addClass("is-today");
        if (h.dates.has(k)) {
          cell.addClass("is-done");
          cell.style.setProperty("--habit-cal-color", h.dot);
        }
        markMemo(cell, k, [h]);
        if (editable) cell.addClass("is-clickable");
        if (isActive(k, h)) cell.addClass("is-active");
      });
    });

    // 오늘 표시: 칸마다가 아니라 오늘 열 전체를 테두리 하나로 감쌈
    const ti = days.findIndex((d) => dateKey(d) === tKey);
    if (ti >= 0 && list.length) {
      const frame = grid.createDiv({ cls: "habit-rows-today" });
      frame.style.gridColumn = String(ti + 2);
      frame.style.gridRow = `3 / span ${list.length}`;
    }
    if (editable) {
      grid.addEventListener("click", (e) => {
        const cell = e.target.closest?.(".habit-heat-cell[data-k]");
        if (!cell) return;
        const k = cell.dataset.k;
        const [, mm, dd] = k.split("-").map(Number);
        onDayClick(cell, k, `${mm}월 ${dd}일`, list[+cell.dataset.row].h);
      });
    }

    initScroll(scroll, state, "habits", range.year);
    dragToScroll(scroll);
  }

  // 체크 + 메모 팝오버: 바꿀 때마다 화면에 바로 반영, 닫을 때 한 번만 저장
  // 메모는 한 날(체크한 날)에만 붙음. 습관이 하나면 메모 칸을 늘 보여주고, 적기 시작하면 저절로 체크됨
  function openPopover(cell, k, label, single) {
    let changed = false;
    const el = document.body.createDiv({ cls: "habit-cal-pop" });
    el.addEventListener("mousedown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => e.stopPropagation());

    const head = el.createDiv({ cls: "habit-cal-pop-head" });
    head.createSpan({ cls: "habit-cal-pop-title", text: label });
    const x = head.createEl("button", { cls: "habit-cal-pop-close clickable-icon", attr: { "aria-label": "닫기" } });
    setIcon(x, "x");
    x.addEventListener("click", () => closePopover());

    const habits = single ? [single] : data.habits.filter((h) => !h.hidden);
    const list = el.createDiv({ cls: "habit-cal-pop-list" });
    const memos = el.createDiv({ cls: "habit-cal-pop-memos" });
    const fits = []; // 메모 칸 높이 맞추기
    for (const h of habits) {
      const row = list.createDiv({ cls: "habit-cal-pop-item", attr: { role: "checkbox", tabindex: "0" } });
      row.style.setProperty("--habit-cal-color", h.dot);
      row.createSpan({ cls: "habit-cal-check" });
      row.createSpan({ cls: "habit-cal-pop-name", text: h.name });

      const field = memos.createDiv({ cls: "habit-cal-memo" });
      if (!single) {
        const lb = field.createDiv({ cls: "habit-cal-memo-label" });
        lb.createSpan({ cls: "habit-cal-dot" }).style.background = h.dot;
        lb.createSpan({ text: h.name });
      }
      const badges = field.createDiv({ cls: "habit-cal-freq" });
      const input = field.createEl("textarea", {
        cls: "habit-cal-memo-input",
        attr: { rows: single ? "3" : "1", placeholder: "메모를 입력하세요", "aria-label": `${h.name} 메모` },
      });
      let draft = h.memos.get(k) ?? ""; // 체크를 껐다 켜도 팝오버가 열려 있는 동안은 메모를 기억
      input.value = draft;

      const fit = () => {
        input.style.height = "auto";
        // scrollHeight에는 테두리가 빠져 있어 더해줌
        if (input.scrollHeight) input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
      };
      fits.push(fit);
      const sync = () => {
        const on = h.dates.has(k);
        row.toggleClass("is-checked", on);
        row.setAttribute("aria-checked", String(on));
        field.toggleClass("is-off", !single && !on);
      };
      sync();
      // 체크·메모를 데이터에 넣고 칸을 다시 그림 (팝오버는 body에 있어 유지됨)
      const apply = (on) => {
        const memo = on ? cleanMemo(draft) : "";
        const redraw = on !== h.dates.has(k) || !!memo !== h.memos.has(k);
        on ? h.dates.add(k) : h.dates.delete(k);
        memo ? h.memos.set(k, memo) : h.memos.delete(k);
        changed = true;
        if (!redraw) return;
        sync();
        draw();
      };
      const flip = () => {
        const on = !h.dates.has(k);
        input.value = on ? draft : "";
        apply(on);
        fit();
        place();
      };
      row.addEventListener("click", flip);
      row.addEventListener("keydown", (e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          flip();
        }
      });
      const edited = () => {
        draft = input.value;
        apply(h.dates.has(k) || !!cleanMemo(draft));
        fit();
        place();
      };
      input.addEventListener("input", edited);

      // 자주 쓰는 메모 배지: 누르면 채우고, x는 숨김. 목록은 열 때 정해 입력 중에 바뀌지 않음
      const freq = frequentMemos(h);
      for (const memo of freq) {
        const badge = badges.createDiv({ cls: "habit-cal-freq-badge" });
        const use = badge.createEl("button", { cls: "habit-cal-freq-use", text: memo, attr: { type: "button" } });
        use.addEventListener("click", () => {
          const now = cleanMemo(input.value);
          if (now.split("\n").includes(memo)) return;
          // 비었거나 다른 배지로 채운 상태면 바꾸고, 직접 적은 글이 있으면 지우지 않고 아랫줄에 덧붙임
          input.value = !now || freq.includes(now) ? memo : `${now}\n${memo}`;
          edited();
        });
        const hide = badge.createEl("button", {
          cls: "habit-cal-freq-hide",
          attr: { type: "button", "aria-label": `'${memo}' 숨기기` },
        });
        setIcon(hide, "x");
        hide.addEventListener("click", () => {
          h.hiddenMemos.set(memo, memoCount(h, memo));
          changed = true;
          badge.remove();
          place();
        });
      }
    }

    // 위치: 칸 아래, 화면 밖이면 위로 / 좌우는 화면 안으로. 키보드가 올라오면 보이는 영역 안으로
    const r = cell.getBoundingClientRect();
    const vv = window.visualViewport;
    let above = null; // 열 때 정한 방향을 유지 (메모가 길어져도 위아래로 튀지 않게)
    const place = () => {
      const vh = Math.min(window.innerHeight, vv?.height ?? Infinity);
      el.style.maxHeight = `${vh - 16}px`;
      const pw = el.offsetWidth, ph = el.offsetHeight;
      const left = Math.max(8, Math.min(r.left + r.width / 2 - pw / 2, window.innerWidth - pw - 8));
      above ??= r.bottom + 6 + ph > vh - 8;
      const top = Math.max(8, Math.min(above ? r.top - ph - 6 : r.bottom + 6, vh - ph - 8));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    fits.forEach((fit) => fit());
    place();

    const onDown = (e) => {
      if (el.contains(e.target)) return;
      // 같은 칸을 다시 누르면 클릭 핸들러가 닫음 (여기서 닫으면 다시 열려버림)
      if (root.contains(e.target) && e.target.closest?.(".is-active")) return;
      // 터치: 저장하면 블록이 새로 그려지므로, 이어지는 클릭이 곧 사라질 블록에 팝오버를 열지 않게 막음
      if (changed && e.type === "touchstart" && root.contains(e.target)) {
        const block = (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        root.addEventListener("click", block, { capture: true, once: true });
        setTimeout(() => root.removeEventListener("click", block, { capture: true }), 600);
      }
      closePopover();
    };
    const onKey = (e) => {
      if (e.key === "Escape" && !e.isComposing) closePopover();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("touchstart", onDown, true);
    document.addEventListener("keydown", onKey, true);
    vv?.addEventListener("resize", place);

    pop = {
      key: k,
      habit: single ?? null,
      owner: root,
      close: () => {
        document.removeEventListener("mousedown", onDown, true);
        document.removeEventListener("touchstart", onDown, true);
        document.removeEventListener("keydown", onKey, true);
        vv?.removeEventListener("resize", place);
        el.remove();
        pop = null;
        draw();
        if (changed) save();
      },
    };
    draw(); // 선택된 칸 강조
  }

  // 연필 버튼 → 이름·색상·숨기기 수정
  function openEdit(h) {
    new HabitModal(
      plugin.app,
      {
        title: "습관 수정",
        okText: "저장",
        name: h.name,
        color: h.dot, // 자동 색이었어도 지금 보이는 색을 선택해 둠
        hidden: h.hidden,
        existing: data.habits.filter((x) => x !== h).map((x) => x.name),
        count: h.dates.size,
        onDelete: () => {
          data.habits.splice(data.habits.indexOf(h), 1);
          if (state.filter === h.name) state.filter = ALL;
          recolor(data);
          draw();
          save();
        },
      },
      (name, color, hidden) => {
        if (state.filter === h.name) state.filter = name;
        h.name = name;
        h.color = color;
        h.hidden = hidden;
        recolor(data);
        draw();
        save();
      }
    ).open();
  }

  draw();
}

// ─────────────────────────────── 습관 추가·수정 다이얼로그 (이름 + 색상)
// opts: { title, okText, name?, color(선택된 색), hidden?, existing[], count?, onDelete? }
class HabitModal extends Modal {
  constructor(app, opts, onSubmit) {
    super(app);
    this.opts = opts;
    this.onSubmit = onSubmit;
  }
  onOpen() {
    const o = this.opts;
    let color = o.color.toLowerCase();
    this.titleEl.setText(o.title);
    this.modalEl.addClass("habit-cal-dialog");
    this.containerEl.addClass("habit-cal-dialog-wrap");
    // X 버튼 커서: CSS로는 적용되지 않아 요소에 직접 지정 (인라인 !important는 모든 스타일시트보다 우선)
    this.containerEl.querySelectorAll(".modal-close-button, .modal-close-button *").forEach((x) => {
      x.style.setProperty("cursor", "pointer", "important");
    });
    const c = this.contentEl;
    c.addClass("habit-cal-modal");

    c.createDiv({ cls: "habit-cal-field-label", text: "이름" });
    const input = c.createEl("input", {
      cls: "habit-cal-input",
      attr: { type: "text", placeholder: "예: 운동하기" },
    });
    input.value = o.name ?? "";

    c.createDiv({ cls: "habit-cal-field-label", text: "색상" });
    const sw = c.createDiv({ cls: "habit-cal-swatches" });
    const items = [];
    const mk = (value, bg, label) => {
      const b = sw.createEl("button", { cls: "habit-cal-swatch", attr: { "aria-label": label, type: "button" } });
      b.style.background = bg;
      b.addEventListener("click", () => {
        color = value;
        mark();
      });
      items.push([b, value]);
      return b;
    };
    for (const p of PALETTE) mk(p, p, p);

    // 직접 고르기
    const custom = sw.createEl("label", { cls: "habit-cal-swatch is-custom", attr: { "aria-label": "직접 고르기" } });
    const picker = custom.createEl("input", { attr: { type: "color" } });
    picker.value = color;
    picker.addEventListener("input", () => {
      color = picker.value.toLowerCase();
      mark();
    });

    const mark = () => {
      for (const [b, v] of items) b.toggleClass("is-selected", v === color);
      const isCustom = color != null && !PALETTE.includes(color);
      custom.toggleClass("is-selected", isCustom);
      custom.style.background = isCustom ? color : "";
    };
    mark();

    let hidden = !!o.hidden;
    if (o.onDelete) {
      // 수정할 때만: 더 이상 기록하지 않는 습관 숨기기
      const lb = c.createEl("label", { cls: "habit-cal-hide" });
      const cb = lb.createEl("input", { attr: { type: "checkbox" } });
      cb.checked = hidden;
      cb.addEventListener("change", () => (hidden = cb.checked));
      const tx = lb.createDiv();
      tx.createDiv({ text: "숨기기" });
      tx.createDiv({ cls: "habit-cal-hide-desc", text: "더 이상 기록하지 않는 습관을 전체보기에서 뺍니다. 기록은 남아요." });
    }

    const err = c.createDiv({ cls: "habit-cal-error" });
    const btns = c.createDiv({ cls: "modal-button-container habit-cal-buttons" });
    if (o.onDelete) {
      const del = btns.createEl("button", { cls: "habit-cal-delete", text: "삭제" });
      del.addEventListener("click", () => this.confirmDelete());
    }
    const cancel = btns.createEl("button", { text: "취소" });
    const ok = btns.createEl("button", { cls: "mod-cta", text: o.okText });

    const submit = () => {
      const name = input.value.trim();
      if (!name) return (err.textContent = "이름을 입력해주세요.");
      if (name.includes(":")) return (err.textContent = "이름에 ':' 는 쓸 수 없어요.");
      if (/\s#[0-9a-fA-F]{3,8}$/.test(name)) return (err.textContent = "이름 끝에 '#색상' 형태는 쓸 수 없어요.");
      if (/\shidden$/i.test(name)) return (err.textContent = "이름 끝에 ' hidden' 은 쓸 수 없어요.");
      if (/^\d{4}-\d{1,2}$/.test(name) || /^(week-start|view)$/i.test(name)) return (err.textContent = "쓸 수 없는 이름이에요.");
      if (o.existing.includes(name)) return (err.textContent = "이미 있는 습관이에요.");
      this.close();
      this.onSubmit(name, color, hidden);
    };
    ok.addEventListener("click", submit);
    cancel.addEventListener("click", () => this.close());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    input.addEventListener("input", () => (err.textContent = ""));
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }
  // 삭제 확인: 같은 다이얼로그 안에서 경고로 전환
  confirmDelete() {
    const o = this.opts;
    const c = this.contentEl;
    c.empty();
    this.titleEl.setText("습관 삭제");
    const warn = c.createDiv({ cls: "habit-cal-warning" });
    warn.createEl("p", { text: `'${o.name}' 습관을 삭제할까요?` });
    warn.createEl("p", {
      text: o.count
        ? `기록된 ${o.count}일의 체크 데이터가 모두 함께 삭제되며, 되돌릴 수 없어요.`
        : "이 습관은 기록이 없어요. 삭제 후에는 되돌릴 수 없어요.",
    });
    const btns = c.createDiv({ cls: "modal-button-container habit-cal-buttons" });
    const cancel = btns.createEl("button", { text: "취소" });
    const del = btns.createEl("button", { cls: "mod-warning", text: "삭제" });
    del.addEventListener("click", () => {
      this.close();
      o.onDelete();
    });
    cancel.addEventListener("click", () => {
      c.empty();
      this.onOpen();
    });
    setTimeout(() => cancel.focus(), 0);
  }
  onClose() {
    this.contentEl.empty();
  }
}

module.exports = class HabitCalendarPlugin extends Plugin {
  onload() {
    const proc = (source, el, ctx) => render(this, el, source, ctx);
    this.registerMarkdownCodeBlockProcessor("habbit", proc);
    this.registerMarkdownCodeBlockProcessor("habit", proc);
  }
  onunload() {
    closePopover();
    picker?.close();
  }
};

// 테스트용
module.exports.parseSource = parseSource;
module.exports.serialize = serialize;
module.exports.render = render;

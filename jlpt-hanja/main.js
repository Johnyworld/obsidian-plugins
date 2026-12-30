const { Plugin, MarkdownRenderChild, Notice, TFile, setIcon } = require("obsidian");

// ─────────────────────────────── 상수
const HAN_PATH = "resource/jlpt-han/han.csv"; // 정답. id,한자,발음,뜻 (여러 개면 / 로 나눔. 발음에 | 가 있으면 그 앞이 대표 발음)
const PROGRESS_PATH = "resource/jlpt-han/progress.csv"; // 한자마다의 단계. han.csv 와 id 로 이어짐
const SESSIONS_PATH = "resource/jlpt-han/sessions.csv"; // 날짜마다의 퀴즈 결과
const PROGRESS_HEAD = "id,단계,출제일,배운 날";
const SESSIONS_HEAD = "날짜,맞힘,틀림,완료,새 한자";
const NEW_PER_DAY = 10; // 새 한자 수를 고르지 않았을 때
const MIN_PER_DAY = 5; // 시작할 때 고를 수 있는 새 한자 수. 남은 한자가 적으면 남은 만큼
const MAX_PER_DAY = 50;
const COUNT_STEP = 5; // 새 한자 수를 화살표로 바꾸는 단위
const OPTION_COUNT = 8;
const LAST_STAGE = 7;
const DONE_STAGE = LAST_STAGE + 1; // 7번 맞혀 다 외운 한자
const INTERVALS = [0, 1, 1, 3, 5, 7, 14, 30]; // 그 단계가 된 날부터 출제까지의 날 수. [0] 은 안 씀

// ─────────────────────────────── 날짜: 기기의 시간대와 상관없이 한국 시간. "2026-12-01" 글자
const todayKst = (now = Date.now()) => new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
const plusDays = (key, n) => new Date(Date.parse(key) + n * 86400 * 1000).toISOString().slice(0, 10);
const dayText = (key) => `${+key.slice(5, 7)}월 ${+key.slice(8)}일`;

// ─────────────────────────────── CSV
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

const rowsOf = (text) => parseCsv(text.replace(/^\uFEFF/, ""), ",");
const splitTerms = (v) => v.split("/").map((s) => s.trim()).filter(Boolean);
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v ?? "") && !Number.isNaN(Date.parse(v));

// → [{ id, char, readings, main, meanings }]. main: 크게 보여줄 대표 발음. 칸이 비었거나 id 가 겹치는 줄은 뺌
function parseHan(text) {
  const seen = new Set();
  const out = [];
  for (const [id, char, reading, meaning] of rowsOf(text)) {
    if (!/^\d+$/.test(id) || seen.has(+id) || !char) continue;
    const [main, rest] = (reading ?? "").split("|").map((v) => splitTerms(v).map(toHiragana));
    const readings = [...main, ...(rest ?? [])];
    const meanings = splitTerms(meaning ?? "");
    if (!readings.length || !meanings.length) continue;
    seen.add(+id);
    out.push({ id: +id, char, readings, main: main.length ? main : readings, meanings });
  }
  return out;
}

// → Map(id → { stage, due, learned }). stage 0: 1단계에서 틀려 새 한자로 돌아간 것, 8: 다 외운 것
function parseProgress(text) {
  const out = new Map();
  for (const [id, stage, due, learned] of rowsOf(text)) {
    if (!/^\d+$/.test(id) || !/^[0-8]$/.test(stage ?? "")) continue;
    if (+stage < DONE_STAGE && !isDay(due)) continue;
    out.set(+id, { stage: +stage, due: due ?? "", learned: learned ?? "" });
  }
  return out;
}

// → Map(날짜 → { right, wrong, done, goal }). goal: 그날 배우기로 한 새 한자 수. 안 적혀 있으면 null
function parseSessions(text) {
  const out = new Map();
  for (const [day, right, wrong, done, goal] of rowsOf(text)) {
    if (isDay(day)) out.set(day, { right: +right || 0, wrong: +wrong || 0, done: done === "O", goal: /^\d+$/.test(goal ?? "") ? +goal : null });
  }
  return out;
}

// 첫 칸이 key 인 줄을 바꾸거나 맨 끝에 덧붙임. 다른 줄은 그대로 둠
function putRow(text, head, cells) {
  const lines = (text.trim() ? text.replace(/\s+$/, "") : head).split(/\r?\n/);
  const line = cells.join(",");
  const at = lines.findIndex((l) => rowsOf(l)[0]?.[0] === String(cells[0]));
  if (rowsOf(lines[0])[0]?.[0] === head.split(",")[0]) lines[0] = head; // 열이 늘어난 버전이면 제목 줄도 맞춤
  if (at < 0) lines.push(line);
  else lines[at] = line;
  return `${lines.join("\n")}\n`;
}

// ─────────────────────────────── 단계와 출제일
const isNew = (rec) => !rec || rec.stage === 0;
// day 에 풀 수 있는지. 아직 배우지 않았으면 언제나 풀 수 있음
const isDue = (rec, day) => !rec || (rec.stage < DONE_STAGE && rec.due <= day);

// 답한 뒤의 기록
function answered(rec, correct, day) {
  const stage = isNew(rec) ? 1 : rec.stage;
  const learned = isNew(rec) ? day : rec.learned;
  if (!correct && stage === 1) return { stage: 0, due: plusDays(day, 1), learned }; // 내일의 새 한자에 다시 들어감
  const next = correct ? stage + 1 : stage - 1;
  return { stage: next, due: next === DONE_STAGE ? "" : plusDays(day, INTERVALS[next]), learned };
}

const learnedOn = (progress, day) => [...progress.values()].filter((r) => r.learned === day).length;

// day 에 풀 한자들. 복습은 언제나 전부, 새 한자는 그날 이미 배운 것을 포함해 newCount 개까지
// max: 고를 수 있는 가장 많은 새 한자 수
function planDay(han, progress, day, newCount) {
  const due = han.filter((h) => isDue(progress.get(h.id), day));
  // 새 한자는 틀려서 돌아온 것 먼저, 그다음 목록 순서대로
  const fresh = [...due.filter((h) => progress.get(h.id)?.stage === 0), ...due.filter((h) => !progress.has(h.id))];
  const learnedToday = learnedOn(progress, day);
  return {
    review: due.filter((h) => !isNew(progress.get(h.id))),
    learn: fresh.slice(0, Math.max(0, (newCount ?? NEW_PER_DAY) - learnedToday)),
    max: learnedToday + fresh.length,
  };
}

// 단계마다의 한자 수. [0] 은 새 한자, [8] 은 다 외운 한자
function countStages(han, progress) {
  const out = Array(DONE_STAGE + 1).fill(0);
  for (const h of han) out[progress.get(h.id)?.stage ?? 0]++;
  return out;
}

// ─────────────────────────────── 퀴즈
function toHiragana(text) {
  return text.normalize("NFKC").replace(/\s+/g, "").replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 96));
}
// 맞혀야 하는 발음 수: 대표 발음이 여럿이면 서로 다른 2개
const readingsNeeded = (h) => Math.min(2, h.main.length);
const isHiragana = (text) => /^[ぁ-ゖー]+$/.test(text);

function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const meaningText = (h) => h.meanings.join(", ");
// "생각하다(느낌)" → "생각". 뜻이 겹치는지 볼 때만 씀
const meaningKeys = (h) => h.meanings.map((m) => m.replace(/\(.*?\)/g, "").replace(/하다$/, "").trim());

// 정답과 뜻이 겹치지 않는 보기를 섞어 돌려줌
function pickOptions(answer, han) {
  const used = new Set(meaningKeys(answer));
  const out = [answer];
  for (const h of shuffle(han)) {
    if (out.length === OPTION_COUNT) break;
    const keys = meaningKeys(h);
    if (keys.some((k) => used.has(k))) continue;
    keys.forEach((k) => used.add(k));
    out.push(h);
  }
  return shuffle(out);
}

// ─────────────────────────────── 파일
async function readText(app, path) {
  const file = app.vault.getAbstractFileByPath(path);
  return file instanceof TFile ? app.vault.read(file) : null;
}

// 파일의 최신 내용에 edit 을 적용. 없으면 만듦
async function editFile(app, path, edit) {
  const file = app.vault.getAbstractFileByPath(path);
  if (file instanceof TFile) return void (await app.vault.process(file, edit));
  await makeFolder(app, path);
  await app.vault.create(path, edit(""));
}

async function load(app) {
  const [han, progress, sessions] = await Promise.all([HAN_PATH, PROGRESS_PATH, SESSIONS_PATH].map((p) => readText(app, p)));
  return { han: parseHan(han ?? DEFAULT_HAN), progress: parseProgress(progress ?? ""), sessions: parseSessions(sessions ?? "") };
}

// 답 하나를 저장하고 새 기록을 돌려줌. 그사이 다른 기기에서 이미 푼 한자면 그 기록을 그대로 둠
// more: 마친 뒤 더 하는 중. 첫 답부터 그날을 안 마친 것으로 되돌려, 하다 말아도 이어서 할 수 있게 함
async function saveAnswer(app, id, correct, day, done, goal, more) {
  let rec, applied;
  await editFile(app, PROGRESS_PATH, (text) => {
    const old = parseProgress(text).get(id);
    applied = isDue(old, day);
    rec = applied ? answered(old, correct, day) : old;
    return applied ? putRow(text, PROGRESS_HEAD, [id, rec.stage, rec.due, rec.learned]) : text;
  });
  if (applied || done) {
    await editFile(app, SESSIONS_PATH, (text) => {
      const s = parseSessions(text).get(day) ?? { right: 0, wrong: 0, done: false, goal };
      if (more) Object.assign(s, { done: false, goal });
      if (applied) s[correct ? "right" : "wrong"]++;
      return putRow(text, SESSIONS_HEAD, [day, s.right, s.wrong, done || s.done ? "O" : "", s.goal ?? goal]);
    });
  }
  return rec;
}

// ─────────────────────────────── 화면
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

const OPTION_COLS = 2; // 뜻 보기의 열 수. styles.css 의 .jlpt-hanja-options 와 같아야 함
const stageName = (stage) => (stage === 0 ? "새 한자" : stage === DONE_STAGE ? "외움" : `${stage}단계`);

// 진행 중인 퀴즈는 plugin.session 에 둠. 스크롤하거나 노트를 옮겨 블록이 다시 그려져도 이어짐
//   { day, goal, han, learn, learnAt, quiz, at, q, right, wrongCount, wrong }
//   right, wrongCount: 오늘 맞히고 틀린 개수. wrong: 앱을 켠 뒤 틀린 한자
//   q: 지금 문제 { reading: 입력 중이거나 틀린 발음, typed: 맞힌 발음들, readingOk, options, pick, ok, rec }
class HanjaView extends MarkdownRenderChild {
  constructor(el, plugin) {
    super(el);
    this.plugin = plugin;
    this.app = plugin.app;
  }

  onload() {
    this.root = this.containerEl.createDiv({ cls: "jlpt-hanja", attr: { tabindex: "-1" } });
    ownTaps(this.root, {});
    // 라이브 프리뷰에서 클릭과 입력이 노트 편집기로 넘어가지 않도록
    for (const t of ["mousedown", "click", "keypress", "keyup", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"]) {
      this.root.addEventListener(t, (e) => e.stopPropagation());
    }
    this.root.addEventListener("keydown", (e) => {
      if ((!e.metaKey && !e.ctrlKey) || e.target.matches("input, [contenteditable]")) e.stopPropagation();
      // Enter 를 누르고 있어도 다음 화면의 버튼까지 눌리지 않게
      if (e.key === "Enter" && e.repeat) return e.preventDefault();
      const q = this.plugin.session?.q;
      if (e.metaKey || e.ctrlKey || e.altKey || q?.readingOk == null || q.pick) return;
      // 뜻 고르기: 화살표로 옮기고 Enter 로 고름 (Enter 는 버튼의 기본 동작). 숫자는 바로 고름
      const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -OPTION_COLS, ArrowDown: OPTION_COLS }[e.key];
      if (move) {
        e.preventDefault();
        const buttons = [...this.root.querySelectorAll(".jlpt-hanja-options button")];
        const now = buttons.indexOf(e.target);
        (now < 0 ? buttons[0] : buttons[now + move])?.focus({ preventScroll: true });
      } else if (!e.repeat && /^[1-8]$/.test(e.key)) {
        e.preventDefault();
        if (q.options[e.key - 1]) this.pick(q.options[e.key - 1]);
      }
    });
    this.plugin.views.add(this);
    this.draw();
  }

  onunload() {
    this.plugin.views.delete(this);
  }

  // 모든 블록을 다시 그림. 포커스는 조작한 블록에만 줌
  update() {
    for (const v of this.plugin.views) v.draw(v === this);
  }

  button(parent, text, fn, cls = "") {
    const b = parent.createEl("button", { text, cls, attr: { type: "button" } });
    b.addEventListener("click", fn);
    return b;
  }

  draw(focus = false) {
    const s = this.plugin.session;
    if (!s) return void this.drawHome();
    this.root.empty();
    if (s.learnAt < s.learn.length) this.drawLearn(s, focus);
    else if (s.at < s.quiz.length) this.drawQuiz(s, focus);
    else this.drawResult(s);
  }

  // ───────── 첫 화면
  async drawHome() {
    const turn = (this.homeTurn = {}); // 읽는 동안 다시 그려졌으면 나중 것만 씀
    let data;
    try {
      data = await load(this.app);
    } catch (e) {
      console.error("jlpt-hanja", e);
    }
    if (turn !== this.homeTurn || this.plugin.session) return;
    this.root.empty();
    if (!data?.han.length) return void this.root.createDiv({ cls: "jlpt-hanja-note", text: `${HAN_PATH} 파일을 읽지 못했어요.` });

    const day = todayKst();
    const { han, progress, sessions } = data;
    const today = sessions.get(day);
    const counts = countStages(han, progress);

    const head = this.root.createDiv({ cls: "jlpt-hanja-head" });
    head.createSpan({ cls: "jlpt-hanja-title", text: "JLPT 한자" });
    this.stageBar(counts, han.length);

    if (today?.done) return this.drawMore(today, planDay(han, progress, day, 0), learnedOn(progress, day), day);
    const foot = this.root.createDiv({ cls: "jlpt-hanja-foot" });
    const note = foot.createDiv({ cls: "jlpt-hanja-note" });
    const newCount = this.newCount(today, day);
    const { learn, review, max } = planDay(han, progress, day, newCount);
    // 하다 만 퀴즈는 처음에 정한 새 한자 수를 그대로 따름
    if (today) note.setText(`새 한자 ${learn.length}개, 복습 ${review.length}개`);
    else if (!max && !review.length) note.setText("오늘은 풀 한자가 없어요.");
    else {
      note.setText("새 한자");
      const most = Math.min(MAX_PER_DAY, max);
      this.stepper(foot, "오늘 배울 새 한자 수", Math.min(newCount, most), Math.min(MIN_PER_DAY, most), most, (n) => {
        start.disabled = n == null;
        if (n != null) this.plugin.goal = { day, count: n };
      }, COUNT_STEP);
      foot.createDiv({ cls: "jlpt-hanja-note jlpt-hanja-review", text: `복습 ${review.length}개` });
    }
    const start = this.button(foot, today ? "이어서 하기" : "퀴즈 시작", () => this.start(start), "mod-cta");
    start.disabled = !(learn.length + review.length);
  }

  // 오늘 퀴즈를 마친 뒤: 결과와, 새 한자를 더 배우는 버튼
  drawMore(today, { review, max }, learned, day) {
    this.root.createDiv({ cls: "jlpt-hanja-note jlpt-hanja-today", text: `오늘 퀴즈를 마쳤어요. 맞힘 ${today.right}개, 틀림 ${today.wrong}개` });
    const left = max - learned; // 더 배울 수 있는 새 한자
    const count = Math.min(this.moreCount(day), left);
    const foot = this.root.createDiv({ cls: "jlpt-hanja-foot" });
    if (left) {
      foot.createDiv({ cls: "jlpt-hanja-note", text: "새 한자 더 풀기" });
      this.stepper(foot, "더 풀 새 한자 수", count, 0, left, (n) => {
        if (n != null) this.plugin.more = { day, count: n };
        sync(n);
      }, COUNT_STEP);
    }
    if (review.length) foot.createDiv({ cls: "jlpt-hanja-note jlpt-hanja-review", text: `복습 ${review.length}개` });
    const start = this.button(foot, "", () => this.start(start, true), "mod-cta");
    // 더 풀 것이 없으면 꺼 둠. 두 글은 폭이 같아 버튼 크기가 그대로임
    const sync = (n) => {
      start.disabled = !(n == null ? 0 : n + review.length);
      start.setText(start.disabled ? "내일 또 봐요" : "퀴즈 더 풀기");
    };
    sync(count);
  }

  moreCount(day) {
    return this.plugin.more?.day === day ? this.plugin.more.count : 0;
  }

  // 오늘의 새 한자 수: 하다 만 퀴즈에서 정한 수, 첫 화면에서 고른 수, 기본값 순서
  newCount(today, day) {
    return today?.goal ?? (this.plugin.goal?.day === day ? this.plugin.goal.count : NEW_PER_DAY);
  }

  // 한 줄 막대: 왼쪽부터 1단계 … 7단계, 외움, 나머지(아직 안 배웠거나 새 한자로 돌아간 것)는 회색. 폭은 한자 수의 비율. 아래에 범례
  stageBar(counts, total) {
    const percent = (n) => `${Math.round((n / total) * 1000) / 10}%`;
    const text = (stage) => `${stageName(stage)} ${counts[stage]}개 (${percent(counts[stage])})`;
    const color = (stage) => `var(--jlpt-stage-${stage})`;
    const stages = counts.map((_, i) => i).sort((a, b) => (a || 99) - (b || 99));
    const bar = this.root.createDiv({ cls: "jlpt-hanja-stages", attr: { role: "group", "aria-label": "단계별 한자 수" } });
    for (const stage of stages.filter((i) => counts[i])) {
      const part = bar.createDiv({ attr: { role: "img", "aria-label": text(stage) } });
      part.style.flexGrow = String(counts[stage]);
      if (stage) part.style.background = color(stage); // 새 한자는 바의 바탕색 그대로
    }
    const legend = this.root.createDiv({ cls: "jlpt-hanja-legend" });
    for (const stage of stages) badge(legend, { text: `${stageName(stage)} ${counts[stage]}`, dot: color(stage) });
  }

  // ‹ 10 › : 새 한자 수. min 부터 max 까지. onChange(수), 잘못된 값을 입력하는 동안은 onChange(null)
  // step: 화살표로 바꾸는 단위. 그 배수로 맞춤 (7 에서 5 단위로 늘리면 10)
  stepper(parent, label, value, min, max, onChange, step = 1) {
    const box = parent.createDiv({ cls: "rotein-stepper" });
    let count = value;
    const arrow = (icon, label, next) => {
      const b = box.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label, type: "button" } });
      setIcon(b, icon);
      b.addEventListener("click", () => set(next()));
      return b;
    };
    const dec = arrow("chevron-left", `새 한자 ${step}개 줄이기`, () => (Math.ceil(count / step) - 1) * step);
    const input = ghostField(box, { label, value: String(value), integer: true, onCancel: () => set(count) });
    const inc = arrow("chevron-right", `새 한자 ${step}개 늘리기`, () => (Math.floor(count / step) + 1) * step);
    const sync = () => {
      dec.disabled = count <= min;
      inc.disabled = count >= max;
    };
    const set = (n) => {
      count = Math.min(max, Math.max(min, n));
      input.value = String(count);
      input.removeClass("is-invalid");
      sync();
      onChange(count);
    };
    input.addEventListener("input", () => {
      const n = /^\d+$/.test(input.value) ? +input.value : -1;
      const ok = n >= min && n <= max;
      input.toggleClass("is-invalid", !ok);
      if (ok) count = n;
      sync();
      onChange(ok ? n : null);
    });
    // 너무 큰 수는 풀 수 있는 만큼으로, 빈칸은 마지막 값으로
    input.addEventListener("blur", () => set(/^\d+$/.test(input.value) ? +input.value : count));
    // ownTaps 는 <input> 만 입력칸으로 보므로, 탭이 막혀 포커스를 못 받는 일이 없게 넘기지 않음
    for (const t of ["touchstart", "touchend"]) input.addEventListener(t, (e) => e.stopPropagation());
    sync();
  }

  bar(n, total) {
    const bar = this.root.createDiv({ cls: "jlpt-hanja-bar" });
    bar.createDiv().style.width = `${total ? (n / total) * 100 : 0}%`;
  }

  // more: 오늘 퀴즈를 마친 뒤 더 하기
  async start(button, more = false) {
    button.disabled = true;
    try {
      if (!(await this.app.vault.adapter.exists(HAN_PATH))) await editFile(this.app, HAN_PATH, () => DEFAULT_HAN);
      // 첫 화면을 띄워 둔 사이 날이 바뀌거나 다른 기기에서 풀었을 수 있으므로 다시 읽음
      const { han, progress, sessions } = await load(this.app);
      const day = todayKst();
      const today = sessions.get(day);
      const goal = more ? learnedOn(progress, day) + this.moreCount(day) : this.newCount(today, day);
      const { learn, review } = planDay(han, progress, day, goal);
      const right = today?.right ?? 0, wrongCount = today?.wrong ?? 0; // 하다 만 퀴즈면 그때까지의 개수
      if (!this.plugin.session && !!today?.done === more && learn.length + review.length) {
        const quiz = shuffle([...learn, ...review]).map((h) => ({ ...h, stage: progress.get(h.id)?.stage ?? 0 }));
        this.plugin.session = { day, goal, more, han, learn, learnAt: 0, quiz, at: 0, q: null, right, wrongCount, wrong: [] };
      }
    } catch (e) {
      console.error("jlpt-hanja", e);
      new Notice("퀴즈를 시작하지 못했어요. 다시 시도해주세요.");
    }
    this.update();
  }

  // ───────── 새 한자 알려주기
  // 첫 화면으로. 남은 한자는 오늘 이어서 풀 수 있음
  leave() {
    this.plugin.session = null;
    this.update();
  }

  progressHead(left, right, n, total) {
    const head = this.root.createDiv({ cls: "jlpt-hanja-head" });
    head.createSpan({ cls: "jlpt-hanja-title", text: left });
    head.createSpan({ cls: "jlpt-hanja-muted", text: right });
    // 퀴즈 중에는 첫 화면으로 나가는 버튼. 답한 것까지는 이미 저장되어 있음
    if (this.plugin.session.at < this.plugin.session.quiz.length) {
      const exit = head.createEl("button", { cls: "clickable-icon jlpt-hanja-exit", attr: { "aria-label": "첫 화면으로 나가기", type: "button" } });
      setIcon(exit, "x");
      exit.addEventListener("click", () => this.leave());
    }
    this.bar(n, total);
  }

  card(h) {
    this.root.createDiv({ cls: "jlpt-hanja-char", text: h.char, attr: { lang: "ja" } });
  }

  // q: 채점한 문제. 있으면 맞힌 발음마다 ○, 뜻에는 ○ 나 × 를 붙임. 못 맞힌 발음에는 표시하지 않음
  answer(h, q) {
    const box = this.root.createDiv({ cls: "jlpt-hanja-answer" });
    const readings = (cls, list) => {
      const line = box.createDiv({ cls, attr: { lang: "ja" } });
      list.forEach((r, i) => {
        if (i) line.createSpan({ text: "、" });
        const one = line.createSpan({ text: r });
        if (q?.typed.includes(r)) this.mark(one, true, "맞힌 발음");
      });
    };
    readings("jlpt-hanja-reading", h.main);
    const rest = h.readings.filter((r) => !h.main.includes(r));
    if (rest.length) readings("jlpt-hanja-rest", rest);
    const meaning = box.createDiv({ cls: "jlpt-hanja-meaning", text: meaningText(h) });
    const ok = q?.pick.id === h.id;
    if (q) this.mark(meaning, ok, ok ? "뜻 맞음" : "뜻 틀림");
  }

  mark(parent, ok, label) {
    const el = parent.createSpan({ cls: `jlpt-hanja-mark ${ok ? "is-right" : "is-wrong"}`, attr: { role: "img", "aria-label": label } });
    setIcon(el, ok ? "circle" : "x");
  }

  drawLearn(s, focus) {
    const h = s.learn[s.learnAt];
    this.progressHead("새 한자", `${s.learnAt + 1} / ${s.learn.length}`, s.learnAt + 1, s.learn.length);
    this.card(h);
    this.answer(h);
    const foot = this.root.createDiv({ cls: "jlpt-hanja-foot" });
    const go = (d) => () => {
      s.learnAt += d;
      this.update();
    };
    if (s.learnAt) this.button(foot, "이전", go(-1));
    const next = this.button(foot, s.learnAt + 1 < s.learn.length ? "다음" : "외웠어요, 퀴즈 풀기", go(1), "mod-cta");
    if (focus) next.focus({ preventScroll: true });
  }

  // ───────── 문제
  drawQuiz(s, focus) {
    const h = s.quiz[s.at];
    const q = (s.q ??= { reading: "", typed: [], readingOk: null, options: pickOptions(h, s.han), pick: null, ok: null, rec: null });
    this.progressHead(stageName(h.stage), `${s.at + 1} / ${s.quiz.length}`, s.at + (q.rec ? 1 : 0), s.quiz.length);
    this.card(h);
    if (q.readingOk == null) this.drawReading(s, q, h, focus);
    else if (!q.rec) this.drawMeaning(q, h, focus);
    else this.drawFeedback(s, q, h, focus);
  }

  drawReading(s, q, h, focus) {
    const need = readingsNeeded(h);
    const found = need > 1 && this.root.createDiv({ cls: "jlpt-hanja-found" });
    const drawFound = () => {
      if (!found) return;
      found.empty();
      if (!q.typed.length) return found.setText(`발음 ${need}개를 맞혀주세요`);
      found.createSpan({ cls: "is-right", text: q.typed.join("、"), attr: { lang: "ja" } });
      found.createSpan({ text: ` ${need - q.typed.length}개 더 맞혀주세요` });
    };
    drawFound();
    const row = this.root.createDiv({ cls: "jlpt-hanja-input" });
    const input = row.createEl("input", {
      attr: { type: "text", lang: "ja", placeholder: "발음을 히라가나로", "aria-label": `${h.char} 발음`, autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: "false", enterkeyhint: "done" },
    });
    input.value = q.reading;
    const err = this.root.createDiv({ cls: "jlpt-hanja-error", attr: { role: "alert" } });
    const submit = () => {
      const text = toHiragana(input.value);
      if (!isHiragana(text)) {
        err.setText(text ? "히라가나로 입력해주세요." : "발음을 입력해주세요.");
        return input.focus();
      }
      if (q.typed.includes(text)) {
        err.setText("이미 맞힌 발음이에요. 다른 발음을 입력해주세요.");
        return input.select();
      }
      const ok = h.readings.includes(text);
      if (ok) q.typed.push(text);
      if (ok && q.typed.length < need) {
        // 모바일에서 키보드가 내려가지 않게, 이 블록은 입력칸을 그대로 두고 비우기만 함
        q.reading = input.value = "";
        drawFound();
        for (const v of this.plugin.views) if (v !== this) v.draw();
        return input.focus();
      }
      q.reading = ok ? "" : text;
      q.readingOk = ok;
      this.update();
    };
    input.addEventListener("input", () => {
      q.reading = input.value;
      err.setText("");
    });
    input.addEventListener("keydown", (e) => {
      // 한자 변환을 끝내는 Enter 는 제출이 아님
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.repeat) return;
      e.preventDefault();
      submit();
    });
    this.button(row, "확인", submit, "mod-cta");
    const foot = this.root.createDiv({ cls: "jlpt-hanja-foot" });
    this.button(foot, "모르겠어요", () => {
      q.reading = "";
      q.readingOk = false;
      this.update();
    });
    if (focus) input.focus({ preventScroll: true });
  }

  // 발음 채점 결과. 틀렸으면 입력한 발음도 보여줌
  readingLine(q, h) {
    const line = this.root.createDiv({ cls: `jlpt-hanja-check ${q.readingOk ? "is-right" : "is-wrong"}` });
    line.createSpan({ text: q.readingOk ? "발음 맞음 " : "발음 틀림 " });
    const typed = q.readingOk ? q.typed.join("、") : q.reading;
    if (typed) line.createSpan({ cls: "jlpt-hanja-typed", text: typed, attr: { lang: "ja" } });
    if (!q.readingOk) line.createSpan({ text: `${q.reading ? " → " : ""}${h.main.join("、")}`, attr: { lang: "ja" } });
  }

  drawMeaning(q, h, focus) {
    this.readingLine(q, h);
    const box = this.root.createDiv({ cls: "jlpt-hanja-options" });
    q.options.forEach((o, i) => {
      const b = this.button(box, "", () => this.pick(o));
      b.createSpan({ cls: "jlpt-hanja-key", text: String(i + 1) });
      b.createSpan({ text: meaningText(o) });
    });
    if (focus) box.firstChild.focus({ preventScroll: true }); // 키보드로 고를 수 있게 1번부터
  }

  async pick(option) {
    const s = this.plugin.session;
    const { q } = s;
    if (q.pick) return; // 저장하는 중
    const h = s.quiz[s.at];
    q.pick = option;
    q.ok = q.readingOk && option.id === h.id;
    try {
      q.rec = await saveAnswer(this.app, h.id, q.ok, s.day, s.at === s.quiz.length - 1, s.goal, s.more);
      this.plugin.more = null; // 답하기 전에 나가면 고른 수가 그대로 남음
      if (q.ok) s.right++;
      else {
        s.wrongCount++;
        s.wrong.push(h);
      }
    } catch (e) {
      console.error("jlpt-hanja", e);
      q.pick = null;
      new Notice("결과를 저장하지 못했어요. 다시 골라주세요.");
    }
    this.update();
  }

  drawFeedback(s, q, h, focus) {
    this.root.createDiv({ cls: `jlpt-hanja-verdict ${q.ok ? "is-right" : "is-wrong"}`, text: q.ok ? "맞았어요" : "틀렸어요", attr: { role: "status" } });
    this.answer(h, q);
    if (!q.readingOk && q.reading) this.root.createDiv({ cls: "jlpt-hanja-note", text: `입력한 발음: ${q.reading}` });
    if (q.pick.id !== h.id) this.root.createDiv({ cls: "jlpt-hanja-note", text: `고른 뜻: ${meaningText(q.pick)}` });
    const { stage, due } = q.rec;
    let text = `${stageName(stage)}, ${due && dayText(due)}에 다시 나와요.`;
    if (stage === DONE_STAGE) text = "7번 맞혀서 다 외웠어요.";
    else if (stage === 0) text = "새 한자로 돌아가 내일부터 다시 배워요.";
    this.root.createDiv({ cls: "jlpt-hanja-note", text });
    const foot = this.root.createDiv({ cls: "jlpt-hanja-foot" });
    const next = this.button(foot, s.at + 1 < s.quiz.length ? "다음" : "결과 보기", () => {
      s.at++;
      s.q = null;
      this.update();
    }, "mod-cta");
    if (focus) next.focus({ preventScroll: true });
  }

  // ───────── 끝
  drawResult(s) {
    this.progressHead("오늘 퀴즈 끝", `맞힘 ${s.right}개, 틀림 ${s.wrongCount}개`, s.right, s.right + s.wrongCount);
    if (s.wrong.length) {
      const list = this.root.createDiv({ cls: "jlpt-hanja-wrong" });
      for (const h of s.wrong) {
        const row = list.createDiv();
        this.mark(row, false, "틀림");
        row.createSpan({ cls: "jlpt-hanja-wrong-char", text: h.char, attr: { lang: "ja" } });
        row.createSpan({ text: h.main.join("、"), attr: { lang: "ja" } });
        row.createSpan({ cls: "jlpt-hanja-muted", text: meaningText(h) });
      }
    } else this.root.createDiv({ cls: "jlpt-hanja-note", text: s.wrongCount ? "이어서 푼 한자는 모두 맞혔어요." : "모두 맞혔어요." });
    const foot = this.root.createDiv({ cls: "jlpt-hanja-foot" });
    this.button(foot, "첫 화면으로", () => this.leave(), "mod-cta");
  }
}

module.exports = class JlptHanjaPlugin extends Plugin {
  onload() {
    this.session = null;
    this.goal = null; // 첫 화면에서 고른 새 한자 수 { day, count }
    this.more = null; // 오늘 퀴즈를 마친 뒤 더 배우려고 고른 수 { day, count }
    this.views = new Set();
    guardEditorFocus(this, ".jlpt-hanja");
    this.registerMarkdownCodeBlockProcessor("jlpt-hanja", (_, el, ctx) => {
      // 어제 하다 만 퀴즈는 버림. 푼 것까지는 저장되어 있고 나머지는 오늘 다시 나옴
      if (this.session && this.session.day !== todayKst()) this.session = null;
      ctx.addChild(new HanjaView(el, this));
    });
    // 다른 기기에서 동기화되거나 CSV 를 고치면 첫 화면을 다시 그림
    const refresh = (file) => {
      if (!this.session && [HAN_PATH, PROGRESS_PATH, SESSIONS_PATH].includes(file.path)) for (const v of this.views) v.draw();
    };
    this.app.workspace.onLayoutReady(() => {
      for (const v of this.views) v.draw(); // 시작 직후에는 파일 목록이 아직 없을 수 있음
      for (const t of ["create", "modify", "delete"]) this.registerEvent(this.app.vault.on(t, refresh));
    });
  }
};

// 테스트용
Object.assign(module.exports, { todayKst, plusDays, parseHan, parseProgress, parseSessions, putRow, answered, planDay, countStages, toHiragana, isHiragana, readingsNeeded, pickOptions, meaningKeys, saveAnswer, load });

// ─────────────────────────────── 기본 한자 목록 (JLPT N5 80자, N4 167자, N3 370자, N2 368자, N1 1235자)
// CSV 가 없을 때 이 내용으로 만듭니다. 이후에는 볼트의 CSV 만 읽습니다.
const DEFAULT_HAN = `id,한자,발음,뜻
1,一,いち/ひとつ|いつ/ひと,하나
2,七,しち/なな/ななつ|なの,일곱
3,万,まん/ばん,만(10000)
4,三,さん/みっつ|み/みつ,셋
5,上,じょう/うえ/あがる|うわ/かみ/あげる/のぼる,위/오르다
6,下,か/げ/した|しも/もと/さげる/さがる/くだる/くだす/くださる/おろす/おりる,아래/내리다
7,中,ちゅう/じゅう/なか,가운데/안
8,九,きゅう/く/ここのつ|ここの,아홉
9,二,に/ふた/ふたつ,둘
10,五,ご/いつ/いつつ,다섯
11,人,じん/にん/ひと,사람
12,今,こん/きん/いま,지금
13,休,きゅう/やすむ|やすまる/やすめる,쉬다
14,何,か/なに/なん,무엇
15,先,せん/さき,먼저
16,入,にゅう/いれる/はいる|いる,들어가다
17,八,はち/やっつ|や/やつ/よう,여덟
18,六,ろく/むっつ|む/むつ/むい,여섯
19,円,えん/まるい,엔(일본 돈)/둥글다
20,出,しゅつ/でる/だす|すい,나가다
21,分,ぶん/ふん/わかる|ぶ/わける/わかれる/わかつ,나누다/분(시간)
22,前,ぜん/まえ,앞
23,北,ほく/きた,북쪽
24,十,じゅう/とお|じっ/と/じゅっ,열(10)
25,千,せん/ち,천(1000)
26,午,ご,정오
27,半,はん/なかば,절반
28,南,なん/な/みなみ,남쪽
29,友,ゆう/とも,친구
30,右,う/ゆう/みぎ,오른쪽
31,名,めい/みょう/な,이름
32,四,し/よん/よっつ|よ/よつ,넷
33,国,こく/くに,나라
34,土,ど/と/つち,흙
35,外,がい/そと/ほか|げ/はずす/はずれる,바깥
36,大,だい/たい/おおきい|おお/おおいに,크다
37,天,てん/あま/あめ,하늘
38,女,じょ/おんな|にょ/にょう/め,여자
39,子,し/す/こ,아이
40,学,がく/まなぶ,배우다
41,小,しょう/ちいさい|こ/お,작다
42,山,さん/やま,산
43,川,せん/かわ,강
44,左,さ/ひだり,왼쪽
45,年,ねん/とし,해(년)
46,後,ご/うしろ/あと|こう/のち/おくれる,뒤/나중
47,日,にち/じつ/ひ|か,날/해(태양)
48,時,じ/とき,때/시(시간)
49,書,しょ/かく,쓰다(글)/책
50,月,げつ/がつ/つき,달
51,木,もく/ぼく/き|こ,나무
52,本,ほん/もと,책/근본
53,来,らい/くる|きたる/きたす,오다
54,東,とう/ひがし,동쪽
55,校,こう,학교
56,母,ぼ/はは,어머니
57,毎,まい,매번/마다
58,気,き/け,기운/기분
59,水,すい/みず,물
60,火,か/ひ/ほ,불
61,父,ふ/ちち,아버지
62,生,せい/いきる/うまれる|しょう/いかす/いける/うむ/おう/はえる/はやす/き/なま,살다/태어나다
63,男,だん/なん/おとこ,남자
64,白,はく/しろ/しろい|びゃく/しら,하얗다
65,百,ひゃく,백(100)
66,聞,ぶん/きく|もん/きこえる,듣다
67,行,こう/ぎょう/いく|あん/ゆく/おこなう,가다/행하다
68,西,せい/さい/にし,서쪽
69,見,けん/みる|みえる/みせる,보다
70,話,わ/はなす/はなし,이야기하다
71,語,ご/かたる/かたらう,말/언어
72,読,どく/よむ|とく/とう,읽다
73,車,しゃ/くるま,자동차/수레
74,金,きん/かね|こん/かな,돈/금
75,長,ちょう/ながい,길다/우두머리
76,間,かん/あいだ/ま|けん,사이
77,雨,う/あめ/あま,비(날씨)
78,電,でん,전기
79,食,しょく/たべる|じき/くう/くらう,먹다
80,高,こう/たかい|たか/たかまる/たかめる,높다/비싸다
81,不,ふ/ぶ,아니다(부정)
82,世,せい/せ/よ,세상/세대
83,主,しゅ/おも/ぬし|す,주인/주되다
84,事,じ/ず/こと,일(사건)
85,京,きょう/けい,서울(수도)
86,仕,し/じ/つかえる,섬기다/일하다
87,代,だい/かわる|たい/かえる/よ/しろ,대신하다/시대
88,以,い,~로써/~부터(기준)
89,会,かい/え/あう,만나다/모임
90,住,じゅう/すむ/すまう,살다(거주)
91,体,たい/てい/からだ,몸
92,作,さく/さ/つくる,만들다
93,使,し/つかう,사용하다
94,借,しゃく/かりる,빌리다
95,元,げん/がん/もと,으뜸/근원
96,兄,けい/きょう/あに,형/오빠
97,公,こう/おおやけ,공공/공평하다
98,写,しゃ/うつす/うつる,베끼다/사진 찍다
99,冬,とう/ふゆ,겨울
100,切,せつ/きる|さい/きれる,자르다
101,別,べつ/わかれる,헤어지다/다르다
102,力,りょく/りき/ちから,힘
103,勉,べん,힘쓰다
104,動,どう/うごく/うごかす,움직이다
105,医,い,의사/의학
106,去,きょ/こ/さる,떠나다/지나가다
107,口,こう/く/くち,입
108,古,こ/ふるい/ふるす,낡다/오래되다
109,台,だい/たい,받침대/대(기계)
110,同,どう/おなじ,같다
111,味,み/あじ/あじわう,맛
112,品,ひん/しな,물건/품질
113,員,いん,인원/구성원
114,問,もん/とう|とい/とん,묻다/문제
115,図,ず/と/はかる,그림/꾀하다
116,地,ち/じ,땅
117,堂,どう,집(큰 건물)/당당하다
118,場,じょう/ば,장소
119,売,ばい/うる/うれる,팔다
120,夏,か/げ/なつ,여름
121,夕,せき/ゆう,저녁
122,多,た/おおい,많다
123,夜,や/よ/よる,밤
124,妹,まい/いもうと,여동생
125,姉,し/あね,누나/언니
126,始,し/はじめる/はじまる,시작하다
127,字,じ/あざ,글자
128,安,あん/やすい,편안하다/싸다
129,室,しつ/むろ,방
130,家,か/いえ/や|け,집
131,少,しょう/すくない/すこし,적다/조금
132,屋,おく/や,가게/지붕
133,工,こう/く,공작/장인
134,帰,き/かえる/かえす,돌아가다
135,広,こう/ひろい|ひろまる/ひろめる/ひろがる/ひろげる,넓다
136,店,てん/みせ,가게
137,度,ど/たび|と/たく,정도/횟수
138,建,けん/たてる|こん/たつ,세우다(건물)
139,弟,だい/てい/おとうと|で,남동생
140,強,きょう/つよい|ごう/つよまる/つよめる/しいる,강하다
141,待,たい/まつ,기다리다
142,心,しん/こころ,마음
143,思,し/おもう,생각하다
144,急,きゅう/いそぐ,서두르다/급하다
145,悪,あく/お/わるい,나쁘다
146,意,い,뜻/의지
147,手,しゅ/て/た,손
148,持,じ/もつ,가지다/들다
149,教,きょう/おしえる/おそわる,가르치다
150,文,ぶん/もん/ふみ,글/문장
151,料,りょう,재료/요금
152,新,しん/あたらしい|あらた/にい,새롭다
153,方,ほう/かた,방향/방법
154,旅,りょ/たび,여행
155,族,ぞく,겨레/무리
156,早,そう/はやい|さっ/はやまる/はやめる,이르다(시간)
157,明,めい/あかるい/あける|みょう/あかり/あかるむ/あからむ/あきらか/あく/あくる/あかす,밝다
158,映,えい/うつる|うつす/はえる,비치다/비추다
159,春,しゅん/はる,봄
160,昼,ちゅう/ひる,낮
161,曜,よう,요일
162,有,ゆう/う/ある,있다/소유하다
163,服,ふく,옷
164,朝,ちょう/あさ,아침
165,業,ぎょう/ごう/わざ,직업/업
166,楽,がく/らく/たのしい|たのしむ,즐겁다/음악
167,歌,か/うた/うたう,노래
168,止,し/とまる/とめる|やめる,멈추다
169,正,せい/しょう/ただしい|ただす/まさ,바르다
170,歩,ほ/あるく|ぶ/ふ/あゆむ,걷다
171,死,し/しぬ,죽다
172,注,ちゅう/そそぐ,붓다(액체)/주의하다
173,洋,よう,큰 바다/서양
174,海,かい/うみ,바다
175,漢,かん,한나라/한자
176,牛,ぎゅう/うし,소
177,物,ぶつ/もつ/もの,물건
178,特,とく,특별하다
179,犬,けん/いぬ,개
180,理,り,이치/다스리다
181,用,よう/もちいる,쓰다(사용)/용도
182,田,でん/た,논/밭
183,町,ちょう/まち,마을/동네
184,画,が/かく,그림/획
185,界,かい,경계/세계
186,病,びょう/やむ|へい/やまい,병(질병)
187,発,はつ/ほつ,출발하다/피어나다
188,的,てき/まと,과녁/~적인
189,目,もく/め|ぼく/ま,눈(신체)
190,真,しん/ま/まこと,참/진짜
191,着,ちゃく/きる/つく|じゃく/きせる/つける,입다/도착하다
192,知,ち/しる,알다
193,研,けん/とぐ,갈다(연마)/연구하다
194,社,しゃ/やしろ,회사/신사(일본 사당)
195,私,し/わたくし/わたし,나/사사롭다
196,秋,しゅう/あき,가을
197,究,きゅう/きわめる,깊이 연구하다/끝까지 파고들다
198,空,くう/そら/あく|あける/から,하늘/비다
199,立,りつ/たつ|りゅう/たてる,서다
200,答,とう/こたえる/こたえ,대답하다
201,紙,し/かみ,종이
202,終,しゅう/おわる/おえる,끝나다
203,習,しゅう/ならう,익히다/배우다
204,考,こう/かんがえる,생각하다/고려하다
205,者,しゃ/もの,사람(~하는 자)
206,肉,にく,고기
207,自,じ/し/みずから,스스로
208,色,しょく/しき/いろ,색깔
209,花,か/はな,꽃
210,英,えい,영국/뛰어나다
211,茶,ちゃ/さ,차(음료)
212,親,しん/おや/したしい|したしむ,부모/친하다
213,言,げん/ごん/いう|こと,말하다
214,計,けい/はかる/はからう,재다/계산하다
215,試,し/こころみる/ためす,시험하다
216,買,ばい/かう,사다
217,貸,たい/かす,빌려주다
218,質,しつ/しち/ち,바탕/성질
219,赤,せき/あか/あかい|しゃく/あからむ/あからめる,빨갛다
220,走,そう/はしる,달리다
221,起,き/おきる/おこす|おこる,일어나다
222,足,そく/あし/たりる|たる/たす,발/충분하다
223,転,てん/ころぶ|ころがる/ころげる/ころがす,구르다/넘어지다
224,近,きん/ちかい,가깝다
225,送,そう/おくる,보내다
226,通,つう/とおる/かよう|つ/とおす,통하다/다니다
227,週,しゅう,주(7일)
228,運,うん/はこぶ,운반하다/운
229,道,どう/とう/みち,길/도리
230,重,じゅう/おもい/かさねる|ちょう/え/かさなる,무겁다/겹치다
231,野,や/の,들판
232,銀,ぎん,은
233,開,かい/ひらく/あける|ひらける/あく,열다
234,院,いん,기관(병원·학원)
235,集,しゅう/あつまる/あつめる|つどう,모으다
236,青,せい/あお/あおい|しょう,파랗다
237,音,おん/おと|いん/ね,소리
238,題,だい,제목/문제
239,風,ふう/かぜ|ふ/かざ,바람(날씨)
240,飯,はん/めし,밥
241,飲,いん/のむ,마시다
242,館,かん/やかた,큰 건물/회관
243,駅,えき,역(기차)
244,験,けん/げん,시험하다/효과
245,魚,ぎょ/うお/さかな,물고기
246,鳥,ちょう/とり,새
247,黒,こく/くろ/くろい,검다
248,与,よ/あたえる,주다/관여하다
249,両,りょう,둘 다/양쪽
250,乗,じょう/のる/のせる,타다(탈것)
251,予,よ,미리
252,争,そう/あらそう,다투다
253,互,ご/たがい,서로
254,亡,ぼう/もう/ない,죽다/망하다
255,交,こう/まじる/まぜる|まじわる/まじえる/まざる/かう/かわす,섞이다/교차하다
256,他,た/ほか,다르다(남)
257,付,ふ/つける/つく,붙이다
258,件,けん,건(사항)
259,任,にん/まかせる/まかす,맡기다
260,伝,でん/つたえる|つたわる/つたう,전하다
261,似,じ/にる,닮다
262,位,い/くらい,자리/지위
263,余,よ/あまる/あます,남다
264,例,れい/たとえる,예(보기)
265,供,きょう/とも/そなえる|く,바치다/제공하다
266,便,べん/びん/たより,편리하다/소식
267,係,けい/かかる/かかり,관계되다/담당
268,信,しん,믿다
269,倒,とう/たおれる/たおす,쓰러지다
270,候,こう/そうろう,기후/살피다
271,値,ち/ね/あたい,값
272,偉,い/えらい,훌륭하다/위대하다
273,側,そく/がわ|そば/かわ,곁/옆면
274,偶,ぐう,우연/짝수
275,備,び/そなえる/そなわる,갖추다/대비하다
276,働,どう/はたらく,일하다
277,優,ゆう/やさしい/すぐれる,상냥하다/뛰어나다
278,光,こう/ひかる/ひかり,빛
279,全,ぜん/まったく/すべて,전부
280,共,きょう/とも,함께
281,具,ぐ,도구/갖추다
282,内,ない/だい/うち,안/속
283,冷,れい/つめたい/ひえる|ひや/ひやす/ひやかす/さめる/さます,차갑다/식다
284,処,しょ/ところ,곳/처리하다
285,列,れつ,줄(행렬)
286,初,しょ/はじめて/はつ|はじめ/うい/そめる,처음
287,判,はん/ばん,판단하다/도장
288,利,り/きく,이롭다/이익
289,到,とう,이르다(도달)
290,制,せい,억제하다/제도
291,刻,こく/きざむ,새기다/시각
292,割,わり/わる/かつ|われる/さく,쪼개다/비율
293,加,か/くわえる/くわわる,더하다
294,助,じょ/たすける|たすかる/すけ,돕다
295,努,ど/つとめる,노력하다
296,労,ろう,수고하다/노동
297,務,む/つとめる/つとまる,임무/힘쓰다
298,勝,しょう/かつ/まさる,이기다
299,勤,きん/つとめる|ごん/つとまる,근무하다/부지런하다
300,化,か/ばける|け/ばかす,되다(변화)/둔갑하다
301,単,たん,홑/단순하다
302,危,き/あぶない|あやうい/あやぶむ,위험하다
303,原,げん/はら,근원/벌판
304,参,さん/まいる,참가하다/가다(겸양)
305,反,はん/そる|ほん/たん/そらす,반대하다/되돌리다
306,収,しゅう/おさめる/おさまる,거두다
307,取,しゅ/とる,취하다/잡다
308,受,じゅ/うける/うかる,받다
309,可,か,옳다/가능하다
310,号,ごう,번호/부르짖다
311,合,ごう/あう|がっ/かっ/あわす/あわせる,합하다/맞다
312,向,こう/むく/むかう|むける/むこう,향하다
313,君,くん/きみ,너/임금
314,否,ひ/いな,아니다/거부하다
315,吸,きゅう/すう,들이마시다
316,吹,すい/ふく,불다
317,告,こく/つげる,알리다
318,呼,こ/よぶ,부르다
319,命,めい/みょう/いのち,목숨/명령
320,和,わ/やわらぐ|お/やわらげる/なごむ/なごやか,화목하다/일본풍
321,商,しょう/あきなう,장사하다
322,喜,き/よろこぶ,기뻐하다
323,回,かい/まわる|え/まわす,돌다/횟수
324,因,いん/よる,원인
325,困,こん/こまる,곤란하다
326,園,えん/その,동산/공원
327,在,ざい/ある,있다/존재하다
328,報,ほう/むくいる,알리다/갚다
329,増,ぞう/ふえる/ます|ふやす,늘다
330,声,せい/こえ|しょう/こわ,목소리
331,変,へん/かわる/かえる,변하다/이상하다
332,夢,む/ゆめ,꿈
333,太,たい/ふとい|た/ふとる,굵다/살찌다
334,夫,ふ/ふう/おっと,남편
335,失,しつ/うしなう,잃다
336,好,こう/すき/このむ|すく,좋아하다
337,妻,さい/つま,아내
338,娘,むすめ/じょう,딸/아가씨
339,婚,こん,결혼하다
340,婦,ふ,부인/여성
341,存,そん/ぞん,존재하다/보존하다
342,宅,たく,집/주택
343,守,しゅ/まもる|す/もり,지키다
344,完,かん,완전하다/끝내다
345,官,かん,관청/벼슬
346,定,てい/じょう/さだめる|さだまる/さだか,정하다
347,実,じつ/み/みのる,열매/실제
348,客,きゃく/かく,손님
349,害,がい,해치다/해로움
350,容,よう,담다/모습
351,宿,しゅく/やど|やどる/やどす,묵다/숙소
352,寄,き/よる/よせる,다가가다/들르다
353,富,ふ/とむ|ふう/とみ,풍부하다/부유하다
354,寒,かん/さむい,춥다
355,寝,しん/ねる/ねかす,눕다/자다
356,察,さつ,살피다/헤아리다
357,対,たい/つい,마주하다/상대
358,局,きょく,국(부서)/판국
359,居,きょ/いる,있다(사람)/거주하다
360,差,さ/さす,차이/꽂다
361,市,し/いち,시장/시(도시)
362,師,し,스승
363,席,せき,좌석
364,常,じょう/つね/とこ,항상/보통
365,平,へい/びょう/ひら|たいら,평평하다/평범하다
366,幸,こう/しあわせ/さいわい|さち,행복
367,幾,き/いく/いくつ,몇/얼마
368,座,ざ/すわる,앉다
369,庭,てい/にわ,뜰/정원
370,式,しき,의식/방식
371,引,いん/ひく/ひける,끌다/당기다
372,当,とう/あたる/あてる,맞다/당하다
373,形,けい/かたち|ぎょう/かた,모양
374,役,やく/えき,역할/직무
375,彼,ひ/かれ/かの,그(남자)
376,徒,と,무리/걸어가다
377,得,とく/える/うる,얻다
378,御,ご/お/ぎょ|おん,존경 접두어/다스리다
379,必,ひつ/かならず,반드시
380,忘,ぼう/わすれる,잊다
381,忙,ぼう/いそがしい,바쁘다
382,念,ねん,생각/염원
383,怒,ど/いかる/おこる,화내다
384,怖,ふ/こわい,무섭다
385,性,せい/しょう,성질/성별
386,恐,きょう/おそれる/おそろしい,두려워하다
387,恥,ち/はじ/はずかしい|はじる/はじらう,부끄러워하다
388,息,そく/いき,숨(호흡)
389,悲,ひ/かなしい/かなしむ,슬프다
390,情,じょう/せい/なさけ,정(감정)/사정
391,想,そう/そ/おもう,상상하다/생각하다
392,愛,あい,사랑
393,感,かん,느끼다
394,慣,かん/なれる/ならす,익숙해지다
395,成,せい/なる|じょう/なす,이루다/되다
396,戦,せん/いくさ/たたかう,싸우다
397,戻,れい/もどす/もどる,되돌아가다/되돌리다
398,所,しょ/ところ,곳/장소
399,才,さい,재능
400,打,だ/うつ,치다/때리다
401,払,ふつ/はらう,지불하다/털어내다
402,投,とう/なげる,던지다
403,折,せつ/おる|おり/おれる,꺾다/접다
404,抜,ばつ/ぬく|ぬける/ぬかす/ぬかる,뽑다/빠지다
405,抱,ほう/だく/かかえる|いだく,안다(포옹)
406,押,おう/おす/おさえる,밀다/누르다
407,招,しょう/まねく,초대하다
408,指,し/ゆび/さす,손가락/가리키다
409,捕,ほ/つかまえる/とらえる|とらわれる/とる/つかまる,붙잡다
410,掛,かける/かかる/かかり,걸다
411,探,たん/さぐる/さがす,찾다
412,支,し/ささえる,지탱하다/갈라지다
413,放,ほう/はなす|はなつ/はなれる/ほうる,놓아주다/내보내다
414,政,せい/しょう/まつりごと,정치
415,敗,はい/やぶれる,지다(패배)
416,散,さん/ちる|ちらす/ちらかす/ちらかる,흩어지다
417,数,すう/かず/かぞえる|す,숫자/세다
418,断,だん/たつ/ことわる,끊다/거절하다
419,易,えき/い/やさしい,쉽다/바꾸다
420,昔,せき/しゃく/むかし,옛날
421,昨,さく,어제/지난
422,晩,ばん,저녁때/늦다
423,景,けい,경치
424,晴,せい/はれる/はらす,맑다/개다(날씨)
425,暗,あん/くらい,어둡다
426,暮,ぼ/くれる/くらす,저물다/생활하다
427,曲,きょく/まがる/まげる,굽다/악곡
428,更,こう/さら|ふける/ふかす,다시/고치다
429,最,さい/もっとも,가장
430,望,ぼう/もう/のぞむ,바라다
431,期,き/ご,기간/기대하다
432,未,み,아직 ~않다
433,末,まつ/ばつ/すえ,끝(마지막)
434,束,そく/たば,묶음/다발
435,杯,はい/さかずき,잔(술잔)
436,果,か/はたす|はてる/はて,과일/결과
437,格,かく/こう,격식/자격
438,構,こう/かまえる/かまう,짜다(구조)/상관하다
439,様,よう/さま,모습/~님
440,権,けん/ごん,권리/권력
441,横,おう/よこ,옆/가로
442,機,き/はた,기계/기회
443,欠,けつ/かける/かく,빠지다(부족)/모자라다
444,次,じ/つぎ/つぐ|し,다음
445,欲,よく/ほっする/ほしい,욕심/원하다
446,歯,し/は,이(치아)
447,歳,さい/せい,나이/세월
448,残,ざん/のこる/のこす,남다/남기다
449,段,だん,계단/단계
450,殺,さつ/ころす|さい/せつ,죽이다
451,民,みん/たみ,백성
452,求,きゅう/もとめる,구하다(요구)
453,決,けつ/きめる/きまる,결정하다
454,治,じ/ち/なおる|おさめる/おさまる/なおす,다스리다/치료하다
455,法,ほう/はっ/ほっ,법
456,泳,えい/およぐ,헤엄치다
457,洗,せん/あらう,씻다
458,活,かつ,활발하다/생활하다
459,流,りゅう/ながれる|る/ながす,흐르다
460,浮,ふ/うく|うかれる/うかぶ/うかべる,뜨다(물 위)
461,消,しょう/きえる/けす,사라지다/끄다
462,深,しん/ふかい|ふかまる/ふかめる,깊다
463,済,さい/すむ/すます,끝나다/구제하다
464,渡,と/わたる/わたす,건너다/건네다
465,港,こう/みなと,항구
466,満,まん/みちる/みたす,가득 차다
467,演,えん,공연하다/펼치다
468,点,てん,점/점수
469,然,ぜん/ねん,그러하다/자연스럽다
470,煙,えん/けむり|けむる/けむい,연기(불)
471,熱,ねつ/あつい,뜨겁다/열(온도)
472,犯,はん/おかす,범하다(죄)
473,状,じょう,상태/문서
474,猫,びょう/ねこ,고양이
475,王,おう,임금/왕
476,現,げん/あらわれる/あらわす,나타나다/현재
477,球,きゅう/たま,공(구슬)
478,産,さん/うむ|うまれる/うぶ,낳다/생산하다
479,由,ゆう/ゆ/よし|ゆい,말미암다/이유
480,申,しん/もうす,아뢰다/말씀드리다
481,留,りゅう/る/とめる|とまる,머무르다
482,番,ばん,차례/번호
483,疑,ぎ/うたがう,의심하다
484,疲,ひ/つかれる,지치다
485,痛,つう/いたい|いたむ/いためる,아프다
486,登,とう/と/のぼる,오르다
487,皆,かい/みな/みんな,모두
488,盗,とう/ぬすむ,훔치다
489,直,ちょく/なおす|じき/ただちに/なおる,곧다/고치다
490,相,そう/しょう/あい,서로/모습
491,眠,みん/ねむる/ねむい,잠들다/졸리다
492,石,せき/いし|しゃく/こく,돌
493,破,は/やぶる/やぶれる,찢다/깨뜨리다
494,確,かく/たしか/たしかめる,확실하다/확인하다
495,示,じ/し/しめす,나타내 보이다
496,礼,れい/らい,예의/감사 인사
497,祖,そ,조상
498,神,しん/じん/かみ|かん/こう,신(하느님)
499,福,ふく,복(행운)
500,科,か,과목/분과
501,程,てい/ほど,정도/과정
502,種,しゅ/たね,씨앗/종류
503,積,せき/つむ/つもる,쌓다
504,突,とつ/つく,찌르다/갑자기
505,窓,そう/まど,창문
506,笑,しょう/わらう/えむ,웃다
507,等,とう/ひとしい/など,같다/등급
508,箱,はこ,상자
509,米,べい/まい/こめ,쌀/미국
510,精,せい/しょう,정밀하다/정신
511,約,やく,약속하다/대략
512,組,そ/くむ/くみ,짜다(조직)/조(그룹)
513,経,けい/きょう/へる,지나다/경영하다
514,給,きゅう,주다(공급)
515,絵,かい/え,그림
516,絶,ぜつ/たえる|たやす/たつ,끊어지다
517,続,ぞく/つづく/つづける,계속하다
518,緒,しょ/ちょ/お,끈/실마리
519,罪,ざい/つみ,죄
520,置,ち/おく,놓다/두다
521,美,び/うつくしい,아름답다
522,老,ろう/おいる/ふける,늙다
523,耳,じ/みみ,귀
524,職,しょく,직업/직무
525,育,いく/そだてる|そだつ/はぐくむ,기르다/자라다
526,背,はい/せ|せい/そむく/そむける,등(신체)/배반하다
527,能,のう,능력
528,腹,ふく/はら,배(신체)
529,舞,ぶ/まう/まい,춤추다
530,船,せん/ふね/ふな,배(탈것)
531,良,りょう/よい,좋다
532,若,じゃく/わかい|にゃく/もしくは,젊다
533,苦,く/くるしい/にがい|くるしむ/くるしめる/にがる,괴롭다/쓰다(맛)
534,草,そう/くさ,풀
535,落,らく/おちる/おとす,떨어지다
536,葉,よう/は,잎
537,薬,やく/くすり,약(의약품)
538,術,じゅつ,기술/재주
539,表,ひょう/おもて/あらわす|あらわれる,겉/나타내다
540,要,よう/かなめ/いる,필요하다/중요하다
541,規,き,규칙
542,覚,かく/おぼえる/さめる|さます,외우다/깨닫다
543,観,かん/みる,관찰하다/보다
544,解,かい/とく/とける|げ/とかす,풀다(해결)
545,記,き/しるす,기록하다
546,訪,ほう/おとずれる/たずねる,방문하다
547,許,きょ/ゆるす/もと,허락하다/용서하다
548,認,にん/みとめる,인정하다
549,誤,ご/あやまる,틀리다(실수)
550,説,せつ/ぜい/とく,설명하다
551,調,ちょう/しらべる|ととのう/ととのえる,조사하다/고르다(조절)
552,談,だん,이야기하다/상의하다
553,論,ろん,논하다
554,識,しき,알다/지식
555,警,けい,경계하다/경찰
556,議,ぎ,의논하다
557,負,ふ/まける/おう|まかす,지다(패배)/짊어지다
558,財,ざい/さい,재산
559,貧,ひん/びん/まずしい,가난하다
560,責,せき/せめる,꾸짖다/책임
561,費,ひ/ついやす/ついえる,비용/소비하다
562,資,し,자본/자원
563,賛,さん,찬성하다/칭찬하다
564,越,えつ/こす/こえる,넘다
565,路,ろ/じ/みち,길/도로
566,身,しん/み,몸/자신
567,辞,じ/やめる,그만두다/말(단어)
568,込,こむ/こめる,붐비다/담다
569,迎,げい/むかえる,맞이하다
570,返,へん/かえす/かえる,돌려주다
571,迷,めい/まよう,헤매다
572,追,つい/おう,쫓다
573,退,たい/しりぞく/しりぞける,물러나다
574,逃,とう/にげる|にがす/のがす/のがれる,도망치다
575,途,と/みち,도중/길
576,速,そく/はやい|はやめる/はやまる/すみやか,빠르다
577,連,れん/つれる|つらなる/つらねる,잇다/데리고 가다
578,進,しん/すすむ/すすめる,나아가다
579,遅,ち/おそい/おくれる|おくらす,늦다/느리다
580,遊,ゆう/ゆ/あそぶ,놀다
581,過,か/すぎる/すごす|あやまつ/あやまち,지나다/지나치다
582,達,たつ/たち,도달하다/~들(복수)
583,違,い/ちがう/ちがえる,다르다/어긋나다
584,遠,えん/おん/とおい,멀다
585,適,てき,알맞다
586,選,せん/えらぶ,고르다(선택)
587,部,ぶ,부분/부서
588,都,と/つ/みやこ,수도/도시
589,配,はい/くばる,나누어 주다/배치하다
590,酒,しゅ/さけ/さか,술
591,閉,へい/とじる/しめる|とざす/しまる,닫다
592,関,かん/せき/かかわる,관계하다/관문
593,阪,はん/さか,언덕/오사카(지명)
594,降,こう/おりる/ふる|おろす,내리다(비·탈것)
595,限,げん/かぎる,한정하다
596,除,じょ/じ/のぞく,제거하다/제외하다
597,険,けん/けわしい,험하다
598,陽,よう,햇볕/태양
599,際,さい/きわ,즈음/가장자리
600,雑,ざつ/ぞう,뒤섞이다/잡다하다
601,難,なん/かたい/むずかしい,어렵다
602,雪,せつ/ゆき,눈(날씨)
603,静,せい/しずか|じょう/しず/しずまる/しずめる,조용하다
604,非,ひ,아니다/그르다
605,面,めん/おもて|おも/つら,얼굴/표면
606,靴,か/くつ,신발
607,頂,ちょう/いただく/いただき,꼭대기/받다(겸양)
608,頭,とう/ず/あたま|と/かしら,머리
609,頼,らい/たのむ/たよる|たのもしい,부탁하다/의지하다
610,顔,がん/かお,얼굴
611,願,がん/ねがう,바라다/부탁하다
612,類,るい/たぐい,종류/무리
613,飛,ひ/とぶ/とばす,날다
614,首,しゅ/くび,목/우두머리
615,馬,ば/うま/ま,말(동물)
616,髪,はつ/かみ,머리카락
617,鳴,めい/なく/なる|ならす,울다(동물)/소리 나다
618,並,へい/ならぶ/なみ|ほう/ならべる/ならびに,늘어서다/보통
619,丸,がん/まる/まるい|まるめる,둥글다/동그라미
620,久,きゅう/く/ひさしい,오래되다(시간)
621,乱,らん/みだれる|ろん/みだる/みだす/みだ/おさめる/わたる,어지럽다/흐트러지다
622,乳,にゅう/ちち|ち,젖/우유
623,乾,かん/かわく|けん/かわかす/ほす/ひる/いぬい,마르다(건조)
624,了,りょう,마치다/이해하다
625,介,かい,끼이다/중개하다
626,仏,ぶつ/ほとけ|ふつ,부처/프랑스
627,令,れい,명령/법령
628,仲,ちゅう/なか,사이(관계)
629,伸,しん/のびる/のばす|のべる/のす,늘어나다/펴다
630,伺,し/うかがう,여쭙다/찾아뵙다
631,低,てい/ひくい|ひくめる/ひくまる,낮다
632,依,い/え/よる,의지하다/의뢰하다
633,個,こ|か,낱개/개인
634,倍,ばい,곱절/배(2배)
635,停,てい/とまる|とめる,멈추다/머무르다
636,傾,けい/かたむく|かたむける/かたぶく/かたげる/かしげる,기울다
637,像,ぞう,형상/동상
638,億,おく,억(숫자)
639,兆,ちょう/きざす|きざし,조(숫자)/조짐
640,児,じ/に|げい/こ,아이/아동
641,党,とう|なかま/むら,무리/정당
642,兵,へい/ひょう|つわもの,병사
643,冊,さつ/さく|ふみ,권(책 세는 단위)/책
644,再,さい/ふたたび|さ,다시/두 번
645,凍,とう/こおる/こごえる|こごる/いてる/しみる,얼다
646,刊,かん,간행하다/출판하다
647,刷,さつ/する|はく,인쇄하다/쇄신하다
648,券,けん,표(티켓)/증서
649,刺,し/さす/ささる|さし/とげ,찌르다/가시
650,則,そく|のっとる/のり/すなわち,법칙/규칙
651,副,ふく,버금/부차적
652,劇,げき,연극/심하다
653,効,こう/きく|ききめ/ならう,효과가 있다
654,勇,ゆう/いさむ,용감하다
655,募,ぼ/つのる,모집하다
656,勢,せい/いきおい|ぜい/はずみ,기세/세력
657,包,ほう/つつむ|くるむ,싸다(포장)
658,匹,ひつ/ひき,마리(동물 세는 단위)/필적하다
659,区,く|おう/こう,구역/구분하다
660,卒,そつ|しゅつ/そっする/おえる/おわる/ついに/にわか,졸업하다/병졸
661,協,きょう,협력하다
662,占,せん/うらなう/しめる,점치다/차지하다
663,印,いん/しるし|しるす,도장/표시
664,卵,らん/たまご,알/달걀
665,厚,こう/あつい|あか,두껍다
666,双,そう/ふた|たぐい/ならぶ/ふたつ,쌍(둘)
667,叫,きょう/さけぶ,외치다
668,召,しょう/めす,부르시다(높임)/소집하다
669,史,し,역사
670,各,かく/おのおの,각각
671,含,がん/ふくむ/ふくめる,머금다/포함하다
672,周,しゅう/まわり,둘레/주위
673,咲,しょう/さく,꽃이 피다
674,喫,きつ|のむ,마시다/피우다(담배)
675,営,えい/いとなむ|いとなみ,경영하다
676,団,だん/とん|かたまり/まるい,단체/둥글다
677,囲,い/かこむ|かこう/かこい,둘러싸다
678,固,こ/かたい/かためる|かたまる/かたまり,굳다/단단하다
679,圧,あつ|えん/おう/おす/へす/おさえる,누르다/압력
680,坂,はん/さか,비탈길/언덕
681,均,きん|ならす,고르다(균등)
682,型,けい/かた,틀/본보기
683,埋,まい/うめる/うまる|うもれる/うずめる/うずまる/いける,묻다(파묻다)/메우다
684,城,じょう/しろ|せい,성(건축)
685,域,いき,지역/구역
686,塔,とう,탑
687,塗,と/ぬる|ぬり/まみれる,칠하다/바르다(칠)
688,塩,えん/しお,소금
689,境,きょう/けい/さかい,경계/처지
690,央,おう,한가운데
691,奥,おう/おく|おくまる/くま,속(깊은 곳)/안쪽
692,姓,せい/しょう,성씨
693,委,い/ゆだねる,맡기다/위임하다
694,季,き,계절
695,孫,そん/まご,손자
696,宇,う,집/우주
697,宝,ほう/たから,보물
698,寺,じ/てら,절(사찰)
699,封,ふう/ほう,봉하다/밀봉하다
700,専,せん/もっぱら,오로지/전문
701,将,しょう|そう/まさに/はた/まさ/ひきいる/もって,장수/장차
702,尊,そん/とうとい|たっとい/たっとぶ/とうとぶ,존경하다/귀하다
703,導,どう/みちびく,이끌다/인도하다
704,届,とどく/とどける|かい,닿다/신고하다
705,層,そう,층(겹)
706,岩,がん/いわ,바위
707,岸,がん/きし,물가/해안
708,島,とう/しま,섬
709,州,しゅう/す,주(행정 구역)/모래톱
710,巨,きょ,거대하다
711,巻,かん/まく/まき|けん,말다(감다)/두루마리
712,布,ふ/ぬの|ほ/しく/きれ,천(옷감)/널리 펴다
713,希,き/け|まれ/こいねがう,바라다/드물다
714,帯,たい/おび/おびる,띠/허리띠
715,帽,ぼう|もう/ずきん/おおう,모자
716,幅,ふく/はば,폭/너비
717,干,かん/ほす/ひる,말리다/방패
718,幼,よう/おさない,어리다
719,庁,ちょう|てい/やくしょ,관청
720,床,しょう/ゆか/とこ,마루/잠자리
721,底,てい/そこ,바닥/밑
722,府,ふ,관청/부(행정 구역)
723,庫,こ/く|くら,창고
724,延,えん/のびる/のばす|のべる/のべ,늘이다/연기하다
725,弱,じゃく/よわい|よわる/よわまる/よわめる,약하다
726,律,りつ/りち|れつ,법률/음률
727,復,ふく|また,돌아오다/반복하다
728,快,かい/こころよい,상쾌하다/기분 좋다
729,恋,れん/こい/こいしい|こう,연애/사랑
730,患,かん/わずらう,병을 앓다/환자
731,悩,のう/なやむ|なやます/なやましい/なやみ,고민하다/괴로워하다
732,憎,ぞう/にくむ/にくい|にくらしい/にくしみ,미워하다
733,戸,こ/と,문/집(호)
734,承,しょう/うけたまわる|じょう/うける,받들다/승낙하다
735,技,ぎ/わざ,기술/재주
736,担,たん/かつぐ/になう,메다/담당하다
737,拝,はい/おがむ|おろがむ,절하다/공손히 빌다
738,拾,しゅう/じゅう/ひろう,줍다/열(숫자)
739,挟,きょう/はさむ/はさまる|しょう/わきばさむ/さしはさむ,끼우다/집다
740,捜,そう/さがす|しゅ/しゅう,찾다/수색하다
741,捨,しゃ/すてる,버리다
742,掃,そう/はく|しゅ,쓸다/청소하다
743,掘,くつ/ほる,파다(땅)
744,採,さい/とる,캐다/채집하다
745,接,せつ/つぐ|しょう,잇다/접촉하다
746,換,かん/かえる/かわる,바꾸다/교환하다
747,損,そん/そこなう|そこねる,손해/해치다
748,改,かい/あらためる|あらたまる,고치다/새롭게 하다
749,敬,けい/うやまう|きょう,공경하다
750,旧,きゅう|ふるい/もと,옛날/오래되다
751,昇,しょう/のぼる,오르다/떠오르다
752,星,せい/しょう/ほし,별
753,普,ふ|あまねく/あまねし,널리/보통
754,暴,ぼう/ばく/あばれる|あばく,난폭하다/사납다
755,曇,どん/くもる,흐리다(날씨)
756,替,たい/かえる/かわる,바꾸다/교체하다
757,札,さつ/ふだ,지폐/패(표)
758,机,き/つくえ,책상
759,材,ざい,재료/재목
760,村,そん/むら,마을(시골)
761,板,はん/ばん/いた,널빤지/판자
762,林,りん/はやし,숲(수풀)
763,枚,まい|ばい,장(종이 세는 단위)
764,枝,し/えだ,나뭇가지
765,枯,こ/かれる|からす,시들다/마르다(나무)
766,柔,じゅう/にゅう/やわらかい|やわらか/やわ/やわら,부드럽다
767,柱,ちゅう/はしら,기둥
768,査,さ,조사하다
769,栄,えい/さかえる|よう/はえ/はえる/え,번영하다/영화롭다
770,根,こん/ね,뿌리
771,械,かい|かせ,기계
772,棒,ぼう,막대기
773,森,しん/もり,숲(울창한)
774,植,しょく/うえる|うわる,심다
775,極,きょく/ごく/きわめる|きわまる/きわまり/きわみ/きめる/きまる,다하다/지극하다
776,橋,きょう/はし,다리(건너는)
777,欧,おう|うたう/はく,유럽
778,武,ぶ/む|たけ/たけし,무사/군사
779,歴,れき|れっき,지내다/경력
780,殿,でん/てん/との,궁전/주군
781,毒,どく,독
782,比,ひ/くらべる,비교하다
783,毛,もう/け,털
784,氷,ひょう/こおり|ひ/こおる,얼음
785,永,えい/ながい,영원하다/길다(시간)
786,汗,かん/あせ,땀
787,汚,お/きたない/よごれる|けがす/けがれる/けがらわしい/よごす,더럽다
788,池,ち/いけ,연못
789,沈,ちん/しずむ|じん/しずめる,가라앉다/잠기다
790,河,か/かわ,큰 강
791,沸,ふつ/わく/わかす,끓다
792,油,ゆ/あぶら|ゆう,기름
793,況,きょう|まして/いわんや/おもむき,상황/형편
794,泉,せん/いずみ,샘
795,泊,はく/とまる|とめる,묵다/숙박하다
796,波,は/なみ,파도/물결
797,泥,でい/どろ|ない/で/に/なずむ,진흙
798,浅,せん/あさい,얕다
799,浴,よく/あびる|あびせる,목욕하다/뒤집어쓰다
800,涙,るい/なみだ|れい,눈물
801,液,えき,액체/진액
802,涼,りょう/すずしい|すずむ/すずやか/うすい/ひやす/まことに,시원하다/서늘하다
803,混,こん/まぜる/まざる|まじる/こむ,섞다/뒤섞이다
804,清,せい/しょう/きよい|しん/きよまる/きよめる,맑다/깨끗하다
805,減,げん/へる/へらす,줄다/감소하다
806,温,おん/あたたかい|あたたか/あたたまる/あたためる/ぬく,따뜻하다/온화하다
807,測,そく/はかる,재다(측정)
808,湖,こ/みずうみ,호수
809,湯,とう/ゆ,뜨거운 물/목욕탕
810,湾,わん|いりえ,만(바다)
811,湿,しつ/しめる|しゅう/しめす/うるおう/うるおす,축축하다/습하다
812,準,じゅん|じゅんじる/じゅんずる/なぞらえる/のり/ひとしい/みずもり,기준/준하다
813,溶,よう/とける/とかす|とく,녹다
814,滴,てき/しずく/したたる,물방울
815,漁,ぎょ/りょう/あさる,고기잡이
816,濃,のう/こい,짙다/진하다
817,濯,たく|すすぐ/ゆすぐ,씻다/빨래하다
818,灯,とう/ひ|ともしび/ともす/あかり,등불
819,灰,かい/はい,재(불탄 것)/회색
820,炭,たん/すみ,숯/석탄
821,無,む/ぶ/ない,없다
822,焼,しょう/やく/やける|やき,굽다/태우다
823,照,しょう/てる/てらす|てれる,비추다/빛나다
824,燃,ねん/もえる/もやす|もす,불타다
825,燥,そう|はしゃぐ,마르다(건조)/초조하다
826,爆,ばく|はぜる,터지다/폭발하다
827,片,へん/かた,조각/한쪽
828,版,はん,인쇄판/판(출판)
829,玉,ぎょく/たま,구슬/옥
830,珍,ちん/めずらしい|たから,드물다/희귀하다
831,瓶,びん|へい/かめ,병(유리)
832,甘,かん/あまい|あまえる/あまやかす/うまい,달다(맛)/응석 부리다
833,畜,ちく,가축/기르다
834,略,りゃく|ほぼ/はぶく/おかす/おさめる/はかりごと/はかる,생략하다/대략
835,畳,じょう/たたむ/たたみ|ちょう/かさなる,다다미/접다
836,療,りょう,치료하다/병을 고치다
837,皮,ひ/かわ,가죽/껍질
838,皿,べい/さら,접시
839,省,せい/しょう/はぶく|かえりみる,살피다/덜다(생략)
840,県,けん|かける,현(일본 행정 구역)
841,短,たん/みじかい,짧다
842,砂,さ/しゃ/すな,모래
843,硬,こう/かたい,단단하다/딱딱하다
844,磨,ま/みがく|する,갈다(닦다)/연마하다
845,祈,き/いのる,기도하다/빌다
846,祝,しゅく/しゅう/いわう,축하하다
847,祭,さい/まつる/まつり,제사/축제
848,禁,きん,금지하다
849,秒,びょう,초(시간)
850,移,い/うつる/うつす,옮기다
851,税,ぜい,세금
852,章,しょう,글의 장/휘장
853,童,どう/わらべ,어린아이
854,競,きょう/けい/きそう|せる/くらべる,겨루다/경쟁하다
855,竹,ちく/たけ,대나무
856,符,ふ,부호/부적
857,筆,ひつ/ふで,붓
858,筒,とう/つつ,통(원통)
859,算,さん|そろ,셈하다/계산
860,管,かん/くだ,대롱/관리하다
861,築,ちく/きずく,쌓다/건축하다
862,簡,かん|けん/えらぶ/ふだ,간단하다/편지
863,籍,せき,문서/호적
864,粉,ふん/こな/こ,가루
865,粒,りゅう/つぶ,낟알/알갱이
866,糸,し/いと,실(바느질)
867,紅,こう/べに/くれない|く/あかい,붉다/다홍색
868,純,じゅん,순수하다
869,細,さい/ほそい/こまかい|ほそる/こまか,가늘다/자잘하다
870,紹,しょう,소개하다/잇다
871,絡,らく/からむ|からまる,얽히다/연락하다
872,綿,めん/わた,솜/면(목화)
873,総,そう|すべて/ふさ,모두/총괄하다
874,緑,りょく/ろく/みどり,녹색/초록
875,線,せん|すじ,선(줄)
876,編,へん/あむ,엮다/뜨개질하다
877,練,れん/ねる|ねり,단련하다/반죽하다
878,績,せき,실적/실을 잣다
879,缶,かん|かま,깡통
880,署,しょ,관청(부서)/서명하다
881,群,ぐん/むれ/むれる|むら/むらがる,무리/떼
882,羽,う/はね/は|わ,깃털/날개
883,翌,よく,다음(날·해)
884,耕,こう/たがやす,밭을 갈다
885,肌,はだ|き,살갗/피부
886,肩,けん/かた,어깨
887,肯,こう|がえんじる,긍정하다/수긍하다
888,胃,い,위(신체)/위장
889,胸,きょう/むね,가슴
890,脂,し/あぶら,지방(기름)
891,脳,のう|どう/のうずる,뇌/머릿골
892,腕,わん/うで,팔/솜씨
893,腰,よう/こし,허리
894,膚,ふ|はだ,살갗/피부
895,臓,ぞう|はらわた,내장/장기
896,臣,しん/じん,신하
897,舟,しゅう/ふね/ふな,작은 배
898,航,こう,항해하다
899,般,はん,일반/종류
900,芸,げい|うん/うえる/のり/わざ,재주/예술
901,荒,こう/あらい/あれる|あらす/すさぶ/すさむ/あらし,거칠다/황폐하다
902,荷,か/に,짐
903,菓,か,과자
904,菜,さい/な,나물/채소
905,著,ちょ/あらわす/いちじるしい|ちゃく,저술하다/뚜렷하다
906,蒸,じょう/むす/むれる|せい/むらす,찌다/김이 오르다
907,蔵,ぞう/くら|そう/おさめる/かくれる,곳간/간직하다
908,薄,はく/うすい|うすめる/うすまる/うすらぐ/うすれる/すすき,얇다/엷다
909,虫,ちゅう/むし|き,벌레
910,血,けつ/ち,피(혈액)
911,衣,い/ころも|え/きぬ,옷/의복
912,袋,たい/ふくろ|だい,자루/봉지
913,被,ひ/こうむる|おおう/かぶる/かぶせる,입다(피해)/뒤집어쓰다
914,装,そう/しょう/よそおう|よそおい,꾸미다/차려입다
915,裏,り/うら,뒤쪽/속(안쪽)
916,補,ほ/おぎなう,보충하다/깁다
917,複,ふく,겹치다/복잡하다
918,角,かく/かど/つの,뿔/모서리
919,触,しょく/ふれる/さわる|さわ,닿다/만지다
920,訓,くん|きん/おしえる/よむ/くんずる,가르치다/훈독
921,設,せつ/もうける,설치하다/베풀다
922,詞,し|ことば,말(낱말)/가사
923,詰,きつ/つめる/つまる|きち/つめ/つむ,채우다/막히다
924,誌,し,잡지/기록하다
925,課,か,부과하다/과(부서)
926,諸,しょ|もろ,여러/모든
927,講,こう,강의하다/풀이하다
928,谷,こく/たに/や|きわまる,골짜기
929,豊,ほう/ゆたか|ぶ/とよ,풍부하다/넉넉하다
930,象,しょう/ぞう|かたどる,코끼리/모양
931,貝,かい|ばい,조개
932,貨,か|たから,재화/화물
933,販,はん,팔다/판매하다
934,貯,ちょ|ためる/たくわえる,저축하다/모으다
935,貿,ぼう,무역하다
936,賞,しょう|ほめる,상(칭찬)
937,賢,けん/かしこい,현명하다/똑똑하다
938,贈,ぞう/そう/おくる,선물하다/주다
939,超,ちょう/こえる/こす,뛰어넘다/초과하다
940,跡,せき/あと,자취/흔적
941,踊,よう/おどる/おどり,춤추다
942,軍,ぐん|いくさ,군대
943,軒,けん/のき,처마/채(집 세는 단위)
944,軟,なん/やわらかい|やわらか,부드럽다/연하다
945,軽,けい/かるい|きょう/きん/かろやか/かろんじる,가볍다
946,輪,りん/わ,바퀴/고리
947,輸,ゆ|しゅ,나르다/수송하다
948,辛,しん/からい/つらい|かのと,맵다/괴롭다
949,農,のう,농사
950,辺,へん/あたり|ほとり,주변/근처
951,述,じゅつ/のべる,말하다/서술하다
952,逆,ぎゃく/さか/さからう|げき/さかさ,거스르다/반대
953,造,ぞう/つくる|つくり,만들다/제조하다
954,郊,こう,교외/도시 변두리
955,郵,ゆう,우편
956,量,りょう/はかる,헤아리다/분량
957,針,しん/はり,바늘
958,鈍,どん/にぶい|にぶる/なまる/なまくら,둔하다/무디다
959,鉄,てつ|くろがね,쇠/철
960,鉱,こう|あらがね,광석/광물
961,銅,どう|あかがね,구리
962,鋭,えい/するどい,날카롭다
963,録,ろく|しるす/とる,기록하다/녹음하다
964,門,もん/かど|と,문(대문)
965,防,ぼう/ふせぐ,막다/방어하다
966,陸,りく|ろく/おか,뭍/육지
967,隅,ぐう/すみ,구석
968,階,かい|きざはし,계단/층
969,隻,せき,척(배 세는 단위)/외짝
970,雇,こ/やとう,고용하다
971,雲,うん/くも,구름
972,零,れい|ぜろ/こぼす/こぼれる,영(0)/떨어지다
973,震,しん/ふるえる/ふるう|ふるわせる/ふるわす,떨다/지진
974,革,かく/かわ,가죽/개혁하다
975,順,じゅん,순서/따르다
976,預,よ/あずける/あずかる,맡기다/보관하다
977,領,りょう|えり,거느리다/영토
978,額,がく/ひたい,이마/금액
979,香,こう/きょう/かおり|か/かおる,향기
980,駐,ちゅう,머무르다/주차하다
981,骨,こつ/ほね,뼈
982,麦,ばく/むぎ,보리/밀
983,黄,こう/おう/き,노란색
984,鼻,び/はな,코
985,齢,れい|よわい/とし,나이/연령
986,丁,ちょう/てい|ちん/とう/ち/ひのと,장정/정중하다
987,丑,ちゅう/うし,소(십이지)
988,且,しょ/かつ|そ/しょう,또한
989,丘,きゅう/おか,언덕
990,丙,へい|ひのえ,셋째 천간(병)
991,丞,じょう/しょう|すくう/たすける,돕다/보좌하다
992,丹,たん/に,붉은색/단약
993,乃,ない/だい/の|あい/すなわち/なんじ,이에(곧)
994,之,し/の/これ|ゆく/この,가다/이것
995,乏,ぼう/とぼしい|ともしい,모자라다/가난하다
996,乙,おつ/いつ|きのと,둘째 천간(을)/새
997,也,や/なり|え/か/また,~이다(어조사)
998,亀,き/かめ|きゅう/きん,거북이
999,井,せい/しょう/い,우물
1000,亘,こう/せん/わたる|かん/もとめる,걸치다(범위)/뻗치다
1001,亜,あ|つぐ,버금가다/아시아
1002,亥,がい/い|かい,돼지(십이지)
1003,亦,えき/また|やく,또/역시
1004,亨,こう/きょう/とおる|ほう,형통하다
1005,享,きょう/うける|こう,누리다/받다
1006,亭,てい/ちん,정자
1007,亮,りょう/あきらか,밝다/환하다
1008,仁,じん/に|にん,어질다/인자하다
1009,仙,せん|せんと,신선
1010,仮,か/け/かり,거짓/임시
1011,仰,ぎょう/こう/あおぐ|おおせ/おっしゃる,우러러보다/분부하시다
1012,企,き/くわだてる|たくらむ,꾀하다/기획하다
1013,伊,い|かれ,저(그)/이탈리아
1014,伍,ご|いつつ,다섯 사람/대열
1015,伎,ぎ/き|わざ/わざおぎ,재주/광대
1016,伏,ふく/ふせる|ふす,엎드리다/숨기다
1017,伐,ばつ/きる|はつ/か/ぼち/そむく/うつ,베다/치다(정벌)
1018,伯,はく,맏이/백작
1019,伴,はん/ばん/ともなう,동반하다/짝
1020,伶,れい/わざおぎ|りょう,영리하다/배우(광대)
1021,伽,か/が/とぎ|きゃ/ぎゃ,절(가람)/말동무
1022,但,たん/ただし,다만
1023,佐,さ,돕다/보좌하다
1024,佑,ゆう/たすける|う,돕다(신의 도움)
1025,佳,か,아름답다/좋다
1026,併,へい/あわせる,아우르다/합치다
1027,侃,かん/つよい,굳세다/강직하다
1028,侍,じ/さむらい|し/はべる,무사/모시다
1029,侑,ゆう/すすめる|う/たすける,권하다/돕다
1030,価,か/あたい|け,값/가치
1031,侮,ぶ/あなどる|あなずる,업신여기다/깔보다
1032,侯,こう,제후/후작
1033,侵,しん/おかす,침범하다
1034,促,そく/うながす,재촉하다
1035,俊,しゅん,뛰어나다/준수하다
1036,俗,ぞく,풍속/속되다
1037,保,ほ/たもつ|ほう,지키다/보전하다
1038,修,しゅう/しゅ/おさめる|おさまる,닦다(학문)/수리하다
1039,俳,はい,배우/하이쿠
1040,俵,ひょう/たわら,섬(볏섬)/가마니
1041,俸,ほう,봉급
1042,倉,そう/くら,곳집/창고
1043,倖,こう/さいわい|しあわせ,요행/행운
1044,倣,ほう/ならう,본뜨다/모방하다
1045,倫,りん,윤리/인륜
1046,倭,わ/やまと|い/したがう,왜국(옛 일본)
1047,倹,けん|つましい/つづまやか,검소하다
1048,偏,へん/かたよる,치우치다
1049,健,けん/すこやか,튼튼하다/건강하다
1050,偲,し/しのぶ|さい,그리워하다/추억하다
1051,偵,てい,엿보다/정탐하다
1052,偽,ぎ/いつわる/にせ|か/いつわり,거짓/속이다
1053,傍,ぼう/かたわら|わき/はた/そば,곁/옆
1054,傑,けつ|すぐれる,뛰어나다/호걸
1055,傘,さん/かさ,우산
1056,催,さい/もよおす|もようす,개최하다/재촉하다
1057,債,さい,빚
1058,傷,しょう/きず/いたむ|いためる,상처/다치다
1059,僕,ぼく|しもべ,나(남자)/종(하인)
1060,僚,りょう,동료/관리
1061,僧,そう,승려/스님
1062,儀,ぎ,의식/거동
1063,儒,じゅ,유학/선비
1064,償,しょう/つぐなう,갚다/보상하다
1065,允,いん/ゆるす|じょう/まことに,진실로/허락하다
1066,充,じゅう/あてる|みたす,채우다/충당하다
1067,克,こく/かつ,이기다/극복하다
1068,免,めん/まぬかれる|まぬがれる,면하다/면제하다
1069,典,てん|でん/ふみ/のり,법전/의식
1070,兼,けん/かねる,겸하다
1071,冒,ぼう/おかす,무릅쓰다
1072,冗,じょう,쓸데없다/군더더기
1073,冠,かん/かんむり,갓/왕관
1074,冴,ご/さえる|こ/こおる/ひえる,맑고 차다/선명하다
1075,冶,や|いる,쇠를 불리다/야금
1076,准,じゅん,준하다/비준하다
1077,凌,りょう/しのぐ,견디다/능가하다
1078,凜,りん|きびしい,늠름하다/차다(추위)
1079,凝,ぎょう/こる|こらす/こごらす/こごらせる/こごる,엉기다/열중하다
1080,凡,ぼん/はん|およそ/おうよそ/すべて,평범하다/무릇
1081,凪,なぎ/なぐ,바람이 자다/잔잔한 바다
1082,凱,がい/かい|かちどき/やわらぐ,개선하다(승리)
1083,凶,きょう,흉하다/흉년
1084,凸,とつ/でこ,볼록하다
1085,凹,おう/くぼむ/へこむ|ぼこ,오목하다
1086,刀,とう/かたな|そり,칼
1087,刃,じん/は|にん/やいば/きる,칼날
1088,刈,かい/かる|がい,베다(풀)/깎다
1089,刑,けい,형벌
1090,削,さく/けずる|はつる/そぐ,깎다/삭제하다
1091,剖,ぼう,쪼개다/해부하다
1092,剛,ごう,굳세다/단단하다
1093,剣,けん/つるぎ,검(양날 칼)
1094,剤,ざい|すい/せい/かる/けずる,약제/조제한 약
1095,剰,じょう/あまる|あまつさえ/あまり,남다/나머지
1096,創,そう/つくる|しょう/はじめる/きず/けずしける,창조하다/비롯하다
1097,功,こう/く|いさお,공로
1098,劣,れつ/おとる,못하다/뒤떨어지다
1099,励,れい/はげむ/はげます,힘쓰다/격려하다
1100,劾,がい,탄핵하다/캐묻다
1101,勁,けい/つよい,굳세다/강인하다
1102,勅,ちょく|いましめる/みことのり,칙령/임금의 명령
1103,勘,かん,헤아리다/육감
1104,勧,かん/すすめる|けん,권하다
1105,勲,くん/いさお,공훈
1106,勺,しゃく,작(부피 단위)/구기
1107,匁,もんめ|め,몬메(무게 단위)
1108,匠,しょう/たくみ,장인
1109,匡,きょう/ただす|おう/すくう,바로잡다
1110,匿,とく/かくまう,숨기다/감추다
1111,升,しょう/ます,되(부피)/말통
1112,卑,ひ/いやしい|いやしむ/いやしめる,천하다/비열하다
1113,卓,たく,탁자/뛰어나다
1114,博,はく/ばく,넓다(학식)/박사
1115,卯,ぼう/う|もう,토끼(십이지)
1116,即,そく/すなわち|つく/つける,곧(즉시)
1117,却,きゃく/かえって|しりぞく/しりぞける,물리치다/도리어
1118,卸,しゃ/おろす/おろし,도매하다/내리다
1119,厄,やく,재앙/액운
1120,厘,りん,리(작은 단위)
1121,厳,げん/ごん/きびしい|おごそか/いかめしい/いつくし,엄하다/엄숙하다
1122,又,ゆう/また,또
1123,及,きゅう/およぶ/および|およぼす,미치다(도달)/및
1124,叔,しゅく,아저씨/숙부
1125,叙,じょ|ついず/ついで,서술하다/차례
1126,叡,えい/あきらか,밝다(지혜)/슬기롭다
1127,句,く,글귀/구절
1128,只,し/ただ,다만/단지
1129,叶,きょう/かなう/かなえる,이루어지다(소원)
1130,司,し/つかさどる,맡다/관장하다
1131,吉,きち/きつ/よし,길하다/좋다(운)
1132,后,こう/きさき|ご,황후/왕비
1133,吏,り,벼슬아치/관리
1134,吐,と/はく|つく,토하다/뱉다
1135,吟,ぎん,읊다
1136,呂,ろ/りょ|せぼね,음률/등뼈
1137,呈,てい,드리다/나타내다
1138,呉,ご/くれる|くれ,오나라/주다
1139,哀,あい/あわれ/あわれむ|かなしい,슬프다/가엾다
1140,哉,さい/かな|や,어조사(감탄)/비로소
1141,哲,てつ|さとい/あきらか,밝다(사리)/철학
1142,唄,ばい/うた|うたう,노래(민요)
1143,唆,さ/そそのかす|そそる,부추기다
1144,唇,しん/くちびる,입술
1145,唯,ゆい/い/ただ,오직
1146,唱,しょう/となえる,부르다(노래)/주창하다
1147,啄,たく/ついばむ|つく/とく/つつく,쪼다(부리)
1148,啓,けい|ひらく/さとす,열다(깨우침)/여쭈다
1149,善,ぜん/よい|いい/よく/よしとする,착하다/좋다
1150,喚,かん/わめく,부르다/소리치다
1151,喝,かつ,꾸짖다/고함치다
1152,喪,そう/も,잃다/초상(상복)
1153,喬,きょう/たかい,높다(나무)
1154,嗣,し,잇다(대를 이음)
1155,嘆,たん/なげく|なげかわしい,탄식하다
1156,嘉,か/よみする|よい,아름답다/기리다
1157,嘱,しょく|しょくする/たのむ,부탁하다/맡기다
1158,器,き/うつわ,그릇/도구
1159,噴,ふん/ふく,뿜다
1160,嚇,かく/おどす,으르다/위협하다
1161,囚,しゅう/とらわれる,가두다/죄수
1162,圏,けん|かこい,범위/테두리
1163,圭,けい|け,홀(옥으로 만든 패)/서옥
1164,坑,こう,구덩이/갱도
1165,坪,へい/つぼ,평(넓이 단위)
1166,垂,すい/たれる/たらす|たれ/なんなんとす,드리우다/늘어지다
1167,垣,えん/かき,담/울타리
1168,執,しつ/しゅう/とる,잡다/집행하다
1169,培,ばい/つちかう,북돋우다/기르다
1170,基,き/もと/もとい,기초/터
1171,堀,くつ/ほり,해자(성 둘레 못)/도랑
1172,堅,けん/かたい,굳다/견고하다
1173,堕,だ/おちる|くずす/くずれる,떨어지다/타락하다
1174,堤,てい/つつみ,둑/제방
1175,堪,かん/たえる|たん/たまる/こらえる/こたえる,견디다/감당하다
1176,塀,へい|べい,담(집 둘레)
1177,塁,るい|らい/すい/とりで,보루/베이스(야구)
1178,塊,かい/かたまり|け/つちくれ,덩어리
1179,塑,そ|でく,흙으로 빚다/소조
1180,塚,ちょう/つか,무덤/흙무더기
1181,塾,じゅく,글방/학원
1182,墓,ぼ/はか,무덤/묘
1183,墜,つい/おちる|おつ,떨어지다/추락하다
1184,墨,ぼく/すみ,먹(글씨)
1185,墳,ふん,봉분/무덤
1186,墾,こん|はる/ひらく,개간하다
1187,壁,へき/かべ,벽
1188,壇,だん/たん,단(제단)/강단
1189,壊,かい/こわす/こわれる|え/やぶる,무너지다/부수다
1190,壌,じょう|つち,흙덩이/토양
1191,士,し/さむらい,선비/사내
1192,壮,そう|さかん,씩씩하다/장하다
1193,壱,いち/いつ|ひとつ,하나(갖은자)
1194,奇,き|くしき/あやしい/くし/めずらしい,기이하다/이상하다
1195,奈,な/だい|ない/いかん/からなし,어찌/나라(지명 나라현)
1196,奉,ほう/ぶ/たてまつる|まつる/ほうずる,받들다/바치다
1197,奎,けい|き,별 이름(규성)
1198,奏,そう/かなでる,연주하다/아뢰다
1199,契,けい/ちぎる,맺다/계약하다
1200,奔,ほん/はしる,달아나다/분주하다
1201,奨,しょう|そう/すすめる,장려하다
1202,奪,だつ/うばう,빼앗다
1203,奮,ふん/ふるう,떨치다/분발하다
1204,奴,ど/やつ|やっこ,종(노예)/놈
1205,如,じょ/にょ/ごとし,같다/~처럼
1206,妃,ひ/きさき,왕비
1207,妄,もう/ぼう|みだりに,망령되다/함부로
1208,妊,にん/はらむ|じん/みごもる,아이를 배다/임신하다
1209,妙,みょう|びょう/たえ,묘하다/젊다
1210,妥,だ,온당하다/타협하다
1211,妨,ぼう/さまたげる,방해하다
1212,姫,き/ひめ,공주/아가씨
1213,姻,いん,혼인
1214,姿,し/すがた,모습/자태
1215,威,い/おどす|おどし/おどかす,위엄/으르다
1216,娠,しん,아이를 배다/임신하다
1217,娯,ご,즐거워하다/오락
1218,婆,ば|ばば/ばあ,할머니
1219,婿,せい/むこ,사위
1220,媒,ばい/なこうど,중매하다/매개
1221,媛,えん/ひめ,미인/아가씨
1222,嫁,か/よめ/とつぐ|いく/ゆく,며느리/시집가다
1223,嫌,けん/きらう/いや|げん/きらい,싫어하다
1224,嫡,ちゃく|てき,정실(본처)/적자
1225,嬉,き/うれしい|たのしむ,기쁘다
1226,嬢,じょう/むすめ,아가씨/딸
1227,孔,こう/く/あな,구멍/공자
1228,孝,こう|きょう,효도하다
1229,孟,もう|ぼう/みょう/かしら,맏이/맹자
1230,孤,こ,외롭다/고아
1231,宏,こう/ひろい,크다/넓다
1232,宗,しゅう/そう/むね,종교의 갈래/으뜸
1233,宙,ちゅう,하늘/공중
1234,宜,ぎ/よろしい|よろしく,마땅하다/알맞다
1235,宣,せん/のたまう,널리 알리다/베풀다
1236,宥,ゆう/なだめる|ゆるす,용서하다/달래다
1237,宮,きゅう/ぐう/みや|く/くう,궁궐
1238,宰,さい,재상/주관하다
1239,宴,えん/うたげ,잔치
1240,宵,しょう/よい,초저녁/밤
1241,寂,じゃく/せき/さびしい|さび/さびれる/さみしい,쓸쓸하다/고요하다
1242,寅,いん/とら,범(십이지)
1243,密,みつ/ひそか,빽빽하다/비밀
1244,寛,かん/くつろぐ|ひろい/ゆるやか,너그럽다/느긋하다
1245,寡,か,적다/과부
1246,寧,ねい/むしろ,편안하다/차라리
1247,審,しん|つまびらか/つぶさに,살피다/심사하다
1248,寮,りょう,기숙사
1249,寸,すん,치(길이 단위)/아주 짧다
1250,射,しゃ/いる|さす/うつ,쏘다
1251,尉,い/じょう,벼슬 이름(위)/위관
1252,尋,じん/たずねる|ひろ,찾다/묻다(질문)
1253,尚,しょう/なお,오히려/숭상하다
1254,尭,ぎょう/たかい,높다/요임금
1255,就,しゅう/じゅ/つく|つける,나아가다/취직하다
1256,尺,しゃく|せき/さし,자(길이 단위)
1257,尼,に/あま,여승(비구니)
1258,尽,じん/つくす/つきる|さん/つかす/ことごとく,다하다/바닥나다
1259,尾,び/お,꼬리
1260,尿,にょう/しと|ゆばり/いばり,오줌
1261,屈,くつ/かがむ|かがめる,굽히다/굴복하다
1262,展,てん,펴다/전시하다
1263,属,ぞく/しょく|さかん/つく/やから,속하다/붙다
1264,履,り/はく,신다/밟다(이행)
1265,屯,とん/たむろ,진을 치다/모이다
1266,岐,き/ぎ,갈림길
1267,岡,こう/おか,언덕/산등성이
1268,岬,こう/みさき,곶(바다로 나온 땅)
1269,岳,がく/たけ,큰 산
1270,峠,とうげ,고개(산길)
1271,峡,きょう/はざま|こう,골짜기/협곡
1272,峰,ほう/みね|ね,봉우리
1273,峻,しゅん/けわしい|たかい,높고 험하다/준엄하다
1274,崇,すう/あがめる,높이다/숭배하다
1275,崎,き/さき|さい/みさき,험하다/곶(지명)
1276,崚,りょう,산이 높고 험하다
1277,崩,ほう/くずれる/くずす,무너지다
1278,嵐,らん/あらし,폭풍우
1279,嵩,すう/かさ/たかい|しゅう/かさむ,높은 산/부피
1280,嵯,さ|し,산이 울쑥불쑥하다
1281,嶺,れい/みね|りょう,산마루/고개
1282,巌,がん/いわお|いわ/けわしい,큰 바위
1283,巡,じゅん/めぐる|めぐり,돌다/순찰하다
1284,巣,そう/す|すくう,둥지/보금자리
1285,巧,こう/たくみ|たくむ/うまい,솜씨 좋다/공교하다
1286,己,こ/き/おのれ|つちのと/な,자기/몸
1287,巳,し/み,뱀(십이지)
1288,巴,は/ともえ|うずまき,소용돌이 무늬/땅 이름(파)
1289,巽,そん/たつみ,부드럽다/동남쪽
1290,帆,はん/ほ,돛
1291,帝,てい/みかど,임금/황제
1292,帥,すい,장수/거느리다
1293,帳,ちょう/とばり,장막/장부
1294,幕,まく/ばく|とばり,막(커튼)/막부
1295,幣,へい/ぬさ,비단/화폐
1296,幹,かん/みき,줄기/주요하다
1297,幻,げん/まぼろし,환상/허깨비
1298,幽,ゆう|ふかい/かすか/くらい/しろい,그윽하다/유령
1299,庄,しょう/そう|そ/ほう,시골집/영지
1300,序,じょ|ついで,차례/머리말
1301,庶,しょ,여러/서민
1302,康,こう,편안하다/건강하다
1303,庸,よう,떳떳하다/보통
1304,廃,はい/すたれる|すたる,폐하다/쓸모없게 되다
1305,廉,れん,청렴하다/값싸다
1306,廊,ろう,복도/행랑
1307,廷,てい,조정/법정
1308,弁,べん|へん/かんむり/わきまえる/わける/はなびら/あらそう,말 잘하다/분별하다
1309,弊,へい,해지다/폐단
1310,弐,に|じ/ふたつ/そえ,둘(갖은자)
1311,弓,きゅう/ゆみ,활
1312,弔,ちょう/とむらう|とぶらう,조상하다/애도하다
1313,弘,こう/ぐ/ひろい,넓다/널리 펴다
1314,弥,び/み/や|いや/いよいよ/わたる,더욱/두루
1315,弦,げん/つる,활시위/악기 줄
1316,弧,こ,활 모양/원호
1317,張,ちょう/はる,당기다/펼치다
1318,弾,だん/ひく/たま|たん/はずむ/はじく/はじける/ただす/はじきゆみ,탄알/튕기다(연주)
1319,彗,すい/ほうき|え/けい/せい,빗자루/혜성
1320,彦,げん/ひこ,선비/훌륭한 남자
1321,彩,さい/いろどる,채색하다/무늬
1322,彪,ひょう|ひゅう/あや,범 무늬/빛나다
1323,彫,ちょう/ほる,새기다/조각하다
1324,彬,ひん/あきらか|ふん/うるわしい,빛나다(겉과 속)
1325,彰,しょう,드러내다/밝히다
1326,影,えい/かげ,그림자
1327,往,おう/ゆく|いく/いにしえ/さきに,가다/옛적
1328,征,せい,치다(정벌)
1329,径,けい/みち|こみち/さしわたし/ただちに,지름길/지름
1330,徐,じょ/おもむろに,천천히
1331,従,じゅう/しょう/したがう|じゅ/したがえる/より,따르다/좇다
1332,循,じゅん,돌다/좇다
1333,微,び/かすか,작다/미세하다
1334,徳,とく,덕(인격)
1335,徴,ちょう/しるし|ち,부르다(징집)/조짐
1336,徹,てつ,통하다/꿰뚫다
1337,忌,き/いむ/いまわしい|いみ,꺼리다/기일
1338,忍,にん/しのぶ|しのばせる,참다/숨다
1339,志,し/こころざす/こころざし,뜻(포부)/의지
1340,応,おう/こたえる|よう/のう/あたる/まさに,응하다/대답하다
1341,忠,ちゅう,충성
1342,怜,れい/さとい|れん/りょう/あわれむ,영리하다
1343,怠,たい/なまける/おこたる,게으르다
1344,怪,かい/あやしい|け/あやしむ,괴이하다/수상하다
1345,恒,こう/つね|つねに,항상/변함없다
1346,恕,じょ/ゆるす|しょ,용서하다/어질다
1347,恨,こん/うらむ/うらめしい,원망하다/한
1348,恩,おん,은혜
1349,恭,きょう/うやうやしい,공손하다
1350,恵,けい/え/めぐむ|めぐみ,은혜/베풀다
1351,悌,てい|だい,공경하다(형제)
1352,悔,かい/くやむ/くやしい|くいる,뉘우치다/분하다
1353,悟,ご/さとる,깨닫다
1354,悠,ゆう,멀다/느긋하다
1355,悦,えつ/よろこぶ|よろこばす,기쁘다
1356,悼,とう/いたむ,슬퍼하다/애도하다
1357,惇,とん/じゅん/あつい|しゅん,도탑다/정이 두텁다
1358,惑,わく/まどう,미혹되다/헷갈리다
1359,惜,せき/おしい/おしむ,아깝다/아끼다
1360,惟,い/ゆい/おもう|おもんみる/これ/おもうに,생각하다/오직
1361,惣,そう/すべて,모두/거느리다
1362,惨,さん/ざん/みじめ|いたむ/むごい,참혹하다/비참하다
1363,惰,だ,게으르다/타성
1364,愁,しゅう/うれえる/うれい,근심/시름
1365,愉,ゆ/たのしい|たのしむ,즐겁다/유쾌하다
1366,愚,ぐ/おろか,어리석다
1367,慈,じ/いつくしむ,사랑하다/자비
1368,態,たい|わざと,모양/태도
1369,慎,しん/つつしむ|つつましい/つつし/つつしみ,삼가다/신중하다
1370,慕,ぼ/したう,그리워하다/사모하다
1371,慢,まん,게으르다/거만하다
1372,慧,え/けい/さとい,슬기롭다/지혜
1373,慨,がい|なげく,분개하다/탄식하다
1374,慮,りょ/おもんぱかる|おもんぱくる,헤아리다/염려하다
1375,慰,い/なぐさめる|なぐさむ,위로하다
1376,慶,けい/よろこび,경사/축하하다
1377,憂,ゆう/うれえる/うい|うれい/うき,근심하다/걱정
1378,憤,ふん/いきどおる,분하다/성내다
1379,憧,しょう/どう/あこがれる|とう,동경하다
1380,憩,けい/いこい/いこう,쉬다/휴식
1381,憲,けん,법/헌법
1382,憶,おく,기억하다/생각하다
1383,憾,かん/うらむ,섭섭하다/유감
1384,懇,こん/ねんごろ,간절하다/친절하다
1385,懐,かい/ふところ/なつかしい|え/なつかしむ/なつく/なつける/なずける/いだく/おもう,품다/그립다
1386,懲,ちょう/こりる/こらしめる|こらす,징계하다/질리다
1387,懸,けん/け/かける|かかる,매달다/걸다
1388,我,が/われ/わが|わ,나(자신)/우리
1389,戒,かい/いましめる,경계하다/훈계하다
1390,戯,ぎ/たわむれる|げ/ざれる/じゃれる,놀이하다/희롱하다
1391,房,ぼう/ふさ,방/송이(술)
1392,扇,せん/おうぎ,부채
1393,扉,ひ/とびら,문짝
1394,扱,そう/あつかう|きゅう/あつかい/あつかる/こく,다루다/취급하다
1395,扶,ふ/たすける,돕다/부양하다
1396,批,ひ,비평하다/비판하다
1397,抄,しょう,베끼다/뽑아 적다
1398,把,は|わ,잡다/쥐다
1399,抑,よく/おさえる,누르다/억제하다
1400,抗,こう/あらがう,막다/저항하다
1401,択,たく/えらぶ,가리다/고르다(선택)
1402,披,ひ,헤치다/펴다
1403,抵,てい,막다/거스르다
1404,抹,まつ,바르다(칠)/지우다
1405,抽,ちゅう,뽑다/추출하다
1406,拍,はく/ひょう,치다(손뼉)/박자
1407,拐,かい,꾀어내다/속이다
1408,拒,きょ/こばむ|ご,거절하다/막다
1409,拓,たく/ひらく,넓히다/개척하다
1410,拘,こう/かかわる,잡다/구속하다
1411,拙,せつ/つたない,서투르다
1412,拠,きょ/こ/よる,의거하다/근거
1413,拡,かく/ひろがる/ひろげる|こう/ひろめる,넓히다/확대하다
1414,括,かつ/くくる,묶다/총괄하다
1415,拳,けん/こぶし|げん,주먹
1416,拷,ごう,치다(고문)/고문하다
1417,挑,ちょう/いどむ,도전하다/돋우다
1418,挙,きょ/あげる/あがる|こぞる,들다/올리다
1419,振,しん/ふる/ふるう|ふれる,흔들다/떨치다
1420,挿,そう/さす|はさむ,꽂다/끼워 넣다
1421,据,きょ/すえる/すわる,놓다/자리 잡다
1422,捷,しょう/はやい|そう,빠르다/이기다
1423,捺,なつ/おす|だつ/さす,누르다(도장)/찍다
1424,授,じゅ/さずける/さずかる,주다/전수하다
1425,掌,しょう/てのひら/つかさどる|たなごころ,손바닥/맡다
1426,排,はい,물리치다/밀어내다
1427,控,こう/ひかえる|ひかえ,삼가다/당기다
1428,推,すい/おす,밀다/추측하다
1429,措,そ/おく,두다/조치하다
1430,掲,けい/かかげる,높이 들다/내걸다
1431,描,びょう/えがく/かく,그리다(그림)
1432,提,てい/さげる|ちょう/だい,들다/제시하다
1433,揚,よう/あげる/あがる,날리다/튀기다(요리)
1434,握,あく/にぎる,쥐다/잡다
1435,揮,き/ふるう,휘두르다/지휘하다
1436,援,えん,돕다/원조하다
1437,揺,よう/ゆれる/ゆらす|ゆる/ゆらぐ/ゆるぐ/ゆする/ゆさぶる/ゆすぶる/うごく,흔들리다
1438,搬,はん,옮기다/운반하다
1439,搭,とう,타다(탑승)/싣다
1440,携,けい/たずさえる|たずさわる,지니다/휴대하다
1441,搾,さく/しぼる,짜다(즙)
1442,摂,せつ/とる|しょう/おさめる/かねる,끌어 잡다/섭취하다
1443,摘,てき/つむ,따다(꽃·열매)/들추다
1444,摩,ま/さする|まする/する,문지르다/비비다
1445,撃,げき/うつ,치다(공격)/쏘다
1446,撤,てつ,거두다/철수하다
1447,撮,さつ/とる|つまむ,찍다(사진)
1448,撲,ぼく,치다/때리다
1449,擁,よう,껴안다/옹호하다
1450,操,そう/あやつる/みさお|さん,부리다/조종하다
1451,擦,さつ/こする/する|すれる/こすれる,문지르다/비비다
1452,擬,ぎ/なぞらえる|まがい/もどき,흉내 내다/견주다
1453,攻,こう/せめる,공격하다/닦다(전공)
1454,故,こ/ゆえ|ふるい/もと,연고/옛
1455,敏,びん/さとい,민첩하다/재빠르다
1456,救,きゅう/すくう,구하다(구원)
1457,敢,かん/あえて|あえない/あえず,감히/용감하다
1458,敦,とん/あつい|たい/だん/ちょう,도탑다/정성스럽다
1459,整,せい/ととのえる/ととのう,가지런하다/정돈하다
1460,敵,てき/かたき|あだ/かなう,적(원수)/맞서다
1461,敷,ふ/しく,깔다/펴다
1462,斉,せい/さい/ひとしい|そろう/ひとしく/あたる/はやい,가지런하다/일제히
1463,斎,さい|とき/つつしむ/ものいみ/いむ/いわう/いつく,재계하다/서재
1464,斐,ひ|い,문채 나다/아름답다
1465,斗,と/とう,말(부피 단위)/북두칠성
1466,斜,しゃ/ななめ|はす,비스듬하다/기울다
1467,斤,きん,근(무게 단위)/도끼
1468,斥,せき/しりぞける,물리치다/내치다
1469,於,お/おいて|よ/おける/ああ/より,~에서(어조사)
1470,施,し/せ/ほどこす,베풀다/시행하다
1471,旋,せん|めぐる/いばり,돌다/빙빙 돌다
1472,旗,き/はた,깃발
1473,既,き/すでに,이미
1474,旦,たん/だん/あさ|あきらか/あきら/ただし/あした,아침/설날(원단)
1475,旨,し/むね/うまい,뜻(취지)/맛있다
1476,旬,じゅん/しゅん,열흘/제철
1477,旭,きょく/あさひ,아침 해
1478,旺,おう/さかん,왕성하다
1479,昂,こう/たかぶる|ごう/あがる/たかい,오르다/흥분하다
1480,昆,こん,맏이/벌레
1481,昌,しょう/さかん,창성하다/번창하다
1482,昭,しょう,밝다/환하다
1483,是,ぜ/これ|し/この/ここ,옳다/이것
1484,昴,ぼう/すばる|こう,별 이름(묘성)
1485,晃,こう/あきらか,밝다/빛나다
1486,晋,しん/すすむ,나아가다/진나라
1487,晏,あん/おそい,늦다/편안하다
1488,晟,せい/あきらか|じょう,밝다/환하다
1489,晨,しん/あした|とき/あさ,새벽/아침
1490,晶,しょう,맑다/수정
1491,智,ち,슬기/지혜
1492,暁,ぎょう/あかつき|きょう/さとる,새벽/깨닫다
1493,暇,か/ひま/いとま,한가하다/겨를
1494,暉,き/かがやく,빛/빛나다
1495,暑,しょ/あつい,덥다
1496,暖,だん/あたたかい|のん/あたたか/あたたまる/あたためる,따뜻하다
1497,暢,ちょう/のびる,화창하다/막힘없다
1498,暦,れき/こよみ|りゃく,달력/책력
1499,暫,ざん/しばらく,잠시/잠깐
1500,曙,しょ/あけぼの,새벽/동틀 무렵
1501,曹,そう|ぞう,무리/관청
1502,朋,ほう/とも,벗/친구
1503,朔,さく/ついたち,초하루/북쪽
1504,朕,ちん,나(임금)/짐
1505,朗,ろう/ほがらか|あきらか,밝다/명랑하다
1506,朱,しゅ/あけ,붉다/주홍색
1507,朴,ぼく/ほお|ほう/えのき,순박하다/나무 이름(박)
1508,朽,きゅう/くちる,썩다
1509,杉,さん/すぎ,삼나무
1510,李,り/すもも,자두나무
1511,杏,きょう/あんず|あん/こう,살구나무
1512,杜,と/もり|とう/ず/ふさぐ/やまなし,막다(두절)/팥배나무
1513,条,じょう|ちょう/でき/えだ/すじ,가지/조목
1514,松,しょう/まつ,소나무
1515,析,せき,쪼개다/분석하다
1516,枠,わく,테두리/틀
1517,枢,すう|しゅ/とぼそ/からくり,지도리/중요한 곳
1518,架,か/かける/かかる,시렁/가설하다
1519,柄,へい/がら/え|つか,자루(손잡이)/무늬
1520,柊,しゅう/ひいらぎ|しゅ,호랑가시나무
1521,某,ぼう/それがし|なにがし,아무개/어느
1522,染,せん/そめる/しみる|そまる/しみ,물들이다/염색하다
1523,柚,ゆう/ゆ/ゆず|じく,유자나무
1524,柳,りゅう/やなぎ,버드나무
1525,柾,まさ/まさき|まさめ,곧은 나뭇결/사철나무
1526,栓,せん,마개
1527,栗,りつ/くり|り/おののく,밤나무/밤(열매)
1528,栞,かん/しおり,책갈피
1529,株,しゅ/かぶ,그루터기/주식
1530,核,かく,씨(핵심)/핵
1531,栽,さい,심다/가꾸다
1532,桂,けい/かつら,계수나무
1533,桃,とう/もも,복숭아
1534,案,あん|つくえ,책상/생각(안건)
1535,桐,とう/きり|どう,오동나무
1536,桑,そう/くわ,뽕나무
1537,桜,おう/さくら|よう,벚나무/벚꽃
1538,桟,さん/かけはし|せん,사다리/선반
1539,梅,ばい/うめ,매화나무/매실
1540,梓,し/あずさ,가래나무
1541,梢,しょう/こずえ|くすのき,나무 끝/가지 끝
1542,梧,ご/あおぎり,벽오동나무
1543,梨,り/なし,배(과일)
1544,棄,き/すてる,버리다/포기하다
1545,棋,き/ご,바둑/장기
1546,棚,ほう/たな,선반
1547,棟,とう/むね/むな,용마루/동(건물 세는 단위)
1548,棺,かん/ひつぎ,관(장례)
1549,椋,りょう/むく,푸조나무
1550,椎,つい/しい|すい/つち/うつ,등뼈/모밀잣밤나무
1551,検,けん/しらべる,검사하다/조사하다
1552,椰,や/やし,야자나무
1553,椿,ちん/つばき|ちゅん,동백나무
1554,楊,よう/やなぎ,버들
1555,楓,ふう/かえで,단풍나무
1556,楠,なん/くすのき|だん/ぜん/ねん/くす,녹나무
1557,楼,ろう/たかどの,다락/누각
1558,概,がい/おおむね,대개/대략
1559,榛,しん/はん/はしばみ|はり,개암나무
1560,槙,てん/まき|しん/こずえ,나무 이름(나한송)
1561,槻,き/つき,느티나무(일본산)
1562,槽,そう/ふね,구유/물통
1563,標,ひょう/しるし|しるべ,표시/목표
1564,模,も/ぼ,본뜨다/모범
1565,樹,じゅ/き,나무(서 있는)/세우다
1566,樺,か/かば|かんば,자작나무
1567,橘,きつ/たちばな,귤나무
1568,檀,だん/まゆみ|たん,박달나무
1569,欄,らん/てすり,난간/란(지면)
1570,欣,きん/よろこぶ|ごん/こん/よろこび,기뻐하다
1571,欺,ぎ/あざむく,속이다
1572,欽,きん/つつしむ|こん,공경하다/삼가다
1573,款,かん,조항/정성
1574,歓,かん/よろこぶ,기뻐하다/환영하다
1575,殉,じゅん,따라 죽다/목숨을 바치다
1576,殊,しゅ/こと,다르다/특히
1577,殖,しょく/ふえる/ふやす,불어나다/늘리다
1578,殴,おう/なぐる,때리다
1579,殻,かく/から|こく/ばい/がら,껍데기
1580,毅,き/つよい|ぎ,굳세다/의연하다
1581,毬,きゅう/まり/いが,공/밤송이
1582,氏,し/うじ,성씨/~씨
1583,汁,じゅう/しる|つゆ,즙/국물
1584,汐,せき/しお|うしお/せい,저녁 조수
1585,江,こう/え,강/물가 후미
1586,汰,た|たい/おごる/にごる/よなげる,일다(쌀)/도태하다
1587,汽,き,김(증기)
1588,沖,ちゅう/おき|おきつ/ちゅうする/わく,앞바다/화하다
1589,沙,さ/しゃ/すな|よなげる,모래
1590,没,ぼつ|もつ/おぼれる/しずむ/ない,빠지다(물)/없어지다
1591,沢,たく/さわ|うるおい/うるおす/つや,못(습지)/윤택하다
1592,沼,しょう/ぬま,늪
1593,沿,えん/そう,물 따라가다/따르다
1594,泌,ひつ/ひ,스며 나오다/분비하다
1595,泡,ほう/あわ,거품
1596,泣,きゅう/なく,울다
1597,泰,たい,크다/태평하다
1598,洞,どう/ほら,동굴/꿰뚫다
1599,津,しん/つ,나루/항구
1600,洪,こう,큰물/홍수
1601,洲,しゅう/す|しま,물가/대륙
1602,洵,じゅん/まことに|しゅん/のぶ,참으로/진실
1603,洸,こう,물이 용솟음치다/물빛
1604,派,は,갈래/파벌
1605,浄,じょう/きよめる|せい/きよい,깨끗하다
1606,浜,ひん/はま,바닷가/물가
1607,浦,ほ/うら,포구/물가
1608,浩,こう/ひろい|おおきい,넓고 크다/호탕하다
1609,浪,ろう,물결/떠돌다
1610,浸,しん/ひたす/ひたる|つかる,담그다/스며들다
1611,涯,がい/はて,물가/끝(한계)
1612,淑,しゅく/しとやか,얌전하다/정숙하다
1613,淡,たん/あわい,묽다/담백하다
1614,淳,じゅん/あつい|しゅん,순박하다/도탑다
1615,添,てん/そえる/そう,더하다/곁들이다
1616,渇,かつ/かわく,목마르다/갈증
1617,渉,しょう/わたる,건너다/교섭하다
1618,渋,じゅう/しぶい/しぶる|しゅう/しぶ,떫다/꺼리다
1619,渓,けい/たに|たにがわ,시내/계곡
1620,渚,しょ/なぎさ,물가/바닷가
1621,渥,あく/あつい|うるおう,두텁다/젖다
1622,渦,か/うず,소용돌이
1623,湧,ゆう/わく|よう/ゆ,솟아나다(물)
1624,源,げん/みなもと,근원/수원
1625,溝,こう/みぞ,도랑/개천
1626,滅,めつ/ほろびる/ほろぼす|ほろぶ,멸망하다/꺼지다
1627,滉,こう/ひろい,물이 깊고 넓다
1628,滋,じ|し,붇다/자양분
1629,滑,かつ/すべる/なめらか|こつ,미끄럽다/미끄러지다
1630,滝,ろう/たき|そう,폭포
1631,滞,たい/とどこおる|てい,막히다/머무르다
1632,漂,ひょう/ただよう,떠돌다/표류하다
1633,漆,しつ/うるし,옻/옻칠
1634,漏,ろう/もれる/もらす|もる,새다(물·비밀)
1635,漠,ばく,사막/아득하다
1636,漫,まん|みだりに/そぞろ,흩어지다/질펀하다
1637,漬,し/つける/つかる,담그다/절이다
1638,漱,そう/すすぐ/くちすすぐ|しゅう/す/くちそそぐ/うがい,양치질하다
1639,漸,ぜん/ようやく|やや/ようよう/すすむ,점점/차츰
1640,潔,けつ/いさぎよい,깨끗하다/결백하다
1641,潜,せん/ひそむ/もぐる|かくれる/くぐる/ひそめる,잠기다/잠수하다
1642,潟,せき/かた,개펄/석호
1643,潤,じゅん/うるおう/うるむ|うるおす,젖다/윤택하다
1644,潮,ちょう/しお|うしお,밀물/조수
1645,澄,ちょう/すむ/すます,맑다/맑아지다
1646,澪,れい/みお,물길(뱃길)
1647,激,げき/はげしい,격렬하다/세차다
1648,濁,だく/にごる/にごす|じょく,흐리다(물)/탁하다
1649,濫,らん/みだりに|みだりがましい,넘치다/함부로
1650,瀬,らい/せ,여울/얕은 물
1651,災,さい/わざわい,재앙
1652,炉,ろ|いろり,화로/난로
1653,炊,すい/たく,밥을 짓다
1654,炎,えん/ほのお,불꽃/염증
1655,為,い/ため/なす|なる/する/たり/つくる/なり,하다/위하다
1656,烈,れつ/はげしい,세차다/맹렬하다
1657,焦,しょう/こげる/あせる|こがす/こがれる/じれる/じらす,타다(눌음)/초조하다
1658,煩,はん/ぼん/わずらう|わずらわす/うるさがる/うるさい,번거롭다/괴로워하다
1659,煮,しゃ/にる/にえる|にやす,삶다/끓이다
1660,熊,ゆう/くま,곰
1661,熙,き/ひかる|たのしむ/ひろい/よろこぶ/かわく/あきらか/ひろめる/ひろまる,빛나다/화락하다
1662,熟,じゅく/うれる,익다(열매)/무르익다
1663,燎,りょう/かがりび,횃불/불 놓다
1664,燦,さん/あきらか|さんたる/きらめく,찬란하다/빛나다
1665,燿,よう/かがやく|ひかり,빛나다/비치다
1666,爵,しゃく,벼슬/작위
1667,爽,そう/さわやか|あきらか/たがう,시원하다/상쾌하다
1668,爾,じ/に/なんじ|しかり/その/のみ/おれ/しか,너/그러하다
1669,牧,ぼく/まき,가축을 치다/목장
1670,牲,せい,희생/제물
1671,犠,ぎ/いけにえ|き,희생/제물
1672,狂,きょう/くるう/くるおしい,미치다(정신)
1673,狙,そ/ねらう|しょ/ねらい,노리다/겨냥하다
1674,狩,しゅ/かる/かり,사냥하다
1675,独,どく/ひとり|とく,홀로/독일
1676,狭,きょう/せまい|こう/せばめる/せばまる/さ,좁다
1677,猛,もう,사납다/맹렬하다
1678,猟,りょう/かり|かる,사냥하다
1679,猪,ちょ/いのしし|い,멧돼지
1680,献,けん/こん/たてまつる,바치다/드리다
1681,猶,ゆう/なお|ゆ,오히려/망설이다
1682,猿,えん/さる,원숭이
1683,獄,ごく,감옥
1684,獣,じゅう/けもの|けだもの,짐승
1685,獲,かく/える,얻다/잡다(사냥)
1686,玄,げん/くろ|くろい,검다/현관
1687,率,そつ/りつ/ひきいる|しゅつ,거느리다/비율
1688,玖,きゅう/く,검은 옥돌/아홉(갖은자)
1689,玲,れい,옥 소리/영롱하다
1690,珠,しゅ/たま,구슬/진주
1691,班,はん,나누다/반(조직)
1692,琉,りゅう/る,유리/류큐(오키나와)
1693,琢,たく/みがく,쪼다(옥)/다듬다
1694,琳,りん,아름다운 옥
1695,琴,きん/こと|ごん,거문고
1696,瑚,こ/ご,산호
1697,瑛,えい,옥빛/수정
1698,瑞,ずい/みず/しるし|すい,상서롭다/싱싱하다
1699,瑠,る/りゅう,유리/청금석
1700,瑳,さ/みがく,갈다(옥)/곱다
1701,瑶,よう/たま,아름다운 옥
1702,璃,り,유리(보석)
1703,環,かん/わ,고리/돌다
1704,甚,じん/はなはだ/はなはだしい,심하다/몹시
1705,甫,ほ/はじめて|ふ,크다/비로소
1706,甲,こう/かん/きのえ,첫째 천간(갑)/갑옷
1707,畔,はん/あぜ/くろ|ほとり,밭두둑/물가
1708,畝,ほ/せ/うね|ぼう/も/む,이랑(밭)
1709,異,い/こと/ことなる|け,다르다/기이하다
1710,疎,そ/うとい/うとむ|しょ/まばら,성기다/소홀하다
1711,疫,えき/やく,전염병
1712,疾,しつ/はやい,병(질병)/빠르다
1713,症,しょう,증세
1714,痘,とう,천연두/마마
1715,痢,り,설사
1716,痴,ち/おろか|しれる,어리석다
1717,癒,ゆ/いえる/いやす,병이 낫다/치유하다
1718,癖,へき/くせ|くせに,버릇
1719,皇,こう/おう,임금/황제
1720,皐,こう/さつき,못(물가)/음력 오월
1721,皓,こう/しろい|ひかる,희다/밝다
1722,盆,ぼん,쟁반/오봉(명절)
1723,益,えき/やく/ます,더하다/이익
1724,盛,せい/もる/さかん|じょう/さかる,성하다/담다(그릇)
1725,盟,めい,맹세하다/동맹
1726,監,かん,보다(감시)/감독하다
1727,盤,ばん,쟁반/판(받침)
1728,盲,もう/めくら,눈이 멀다/맹인
1729,盾,じゅん/たて,방패
1730,眉,び/み/まゆ,눈썹
1731,看,かん/みる,보다/간호하다
1732,眸,ぼう/ひとみ|む,눈동자
1733,眺,ちょう/ながめる,바라보다/전망
1734,眼,がん/げん/まなこ|め,눈(신체)
1735,睡,すい/ねむる|ねむい,졸다/자다
1736,督,とく,감독하다/재촉하다
1737,睦,ぼく/むつまじい|もく/むつむ/むつぶ,화목하다
1738,瞬,しゅん/またたく|まじろぐ,눈 깜짝이다/순간
1739,瞭,りょう/あきらか,밝다/뚜렷하다
1740,瞳,どう/ひとみ|とう,눈동자
1741,矛,む/ほこ|ぼう,창(무기)
1742,矢,し/や,화살
1743,矯,きょう/ためる,바로잡다/교정하다
1744,砕,さい/くだく/くだける,부수다
1745,砲,ほう,대포
1746,硝,しょう,초석/화약
1747,硫,りゅう,유황
1748,碁,ご,바둑
1749,碑,ひ/いしぶみ,비석
1750,碧,へき/あお/みどり|ひゃく,푸르다/푸른 옥돌
1751,碩,せき/おおきい,크다/학식이 높다
1752,磁,じ,자석/자기(그릇)
1753,磯,き/いそ,물가/바위 해안
1754,礁,しょう,암초
1755,礎,そ/いしずえ,주춧돌/기초
1756,祉,し,복(행복)
1757,祐,ゆう/たすける|う,돕다(신의 도움)
1758,祥,しょう/さいわい|きざし/よい/つまびらか,상서롭다/조짐
1759,票,ひょう,표(투표)/쪽지
1760,禄,ろく/さいわい|ふち,녹봉/복
1761,禅,ぜん/せん|しずか/ゆずる,선(불교)/참선
1762,禍,か/わざわい,재앙/화
1763,禎,てい/さいわい,상서롭다/복
1764,秀,しゅう/ひいでる,빼어나다
1765,秘,ひ/ひめる|ひそか/かくす,숨기다/신비하다
1766,租,そ,세금/빌리다
1767,秦,しん/はた,진나라
1768,秩,ちつ,차례/질서
1769,称,しょう/となえる/たたえる|あげる/かなう/はかり/はかる/ほめる,일컫다/칭찬하다
1770,稀,き/け/まれ|まばら,드물다
1771,稔,ねん/みのる|じん/にん/みのり,곡식이 여물다/해(년)
1772,稚,ち/いとけない|じ/おさない/おくて/おでる,어리다/유치하다
1773,稜,りょう|ろう/いつ/かど,모서리/모나다
1774,稲,とう/いね/いな|て,벼
1775,稼,か/かせぐ,돈을 벌다/심다
1776,稿,こう|わら/したがき,원고/볏짚
1777,穀,こく,곡식
1778,穂,すい/ほ,이삭
1779,穏,おん/おだやか,온화하다/평온하다
1780,穣,じょう/ゆたか|わら,풍년/넉넉하다
1781,穫,かく,거두다(곡식)
1782,穴,けつ/あな,구멍/굴
1783,窃,せつ/ぬすむ|ひそか,훔치다/몰래
1784,窒,ちつ,막히다/질소
1785,窮,きゅう/きわめる/きわまる|きょう/きわまり/きわみ,다하다/궁하다
1786,窯,よう/かま,가마(도자기)
1787,竜,りゅう/りょう/たつ|ろう/いせ,용(동물)
1788,竣,しゅん/おわる|どう/わらわ/わらべ,마치다(공사)/준공하다
1789,端,たん/はし/は|はた/はな,끝/단정하다
1790,笙,しょう|そう/ふえ,생황(악기)
1791,笛,てき/ふえ,피리
1792,第,だい/てい,차례(제~)/집
1793,笹,ささ,조릿대
1794,筋,きん/すじ,힘줄/줄거리
1795,策,さく,꾀/대책
1796,箇,か/こ,낱개
1797,節,せつ/せち/ふし|のっと,마디/절약하다
1798,範,はん,법/본보기
1799,篤,とく/あつい,도탑다/위독하다
1800,簿,ぼ,장부
1801,粋,すい/いき,순수하다/세련되다
1802,粗,そ/あらい,거칠다/조잡하다
1803,粘,ねん/ねばる,끈끈하다/끈기
1804,粛,しゅく/つつしむ|すく,엄숙하다/삼가다
1805,糖,とう,사탕/설탕
1806,糧,りょう/ろう/かて,양식
1807,系,けい,잇다/계통
1808,糾,きゅう/ただす,얽히다/규명하다
1809,紀,き,벼리/적다(기록)
1810,紋,もん,무늬/가문의 문장
1811,納,のう/なっ/おさめる|な/なん/とう/おさまる,바치다/넣다
1812,紗,さ/しゃ|うすぎぬ,비단(얇은)
1813,紘,こう|おおづな/つな/つなぐ,갓끈/넓다
1814,級,きゅう,등급/학급
1815,紛,ふん/まぎれる/まぎらわしい|まぎらす/まぎらわす,어지럽다/헷갈리다
1816,素,そ/す/もと,본디/바탕
1817,紡,ぼう/つむぐ,실을 잣다/방적
1818,索,さく,찾다/동아줄
1819,紫,し/むらさき,자주색/보라색
1820,紬,ちゅう/つむぎ|つむぐ,명주
1821,累,るい,포개다/여러
1822,紳,しん,신사/큰 띠
1823,紺,こん,감색(짙은 남색)
1824,絃,げん/いと,악기 줄
1825,結,けつ/むすぶ/ゆう|けち/ゆわえる,맺다/묶다
1826,絞,こう/しぼる/しめる|しまる,목매다/쥐어짜다
1827,絢,けん/あや,무늬 곱다/눈부시다
1828,統,とう/すべる,거느리다/합치다
1829,絹,けん/きぬ,비단/명주
1830,継,けい/つぐ,잇다/계승하다
1831,綜,そう/すべる|おさめる,모으다/통합하다
1832,維,い,매다/유지하다
1833,綱,こう/つな,밧줄/벼리
1834,網,もう/あみ,그물
1835,綸,りん/いと|かん,낚싯줄/다스리다
1836,綺,き/あや,비단(무늬)/아름답다
1837,綾,りょう/あや|りん,무늬 비단
1838,緊,きん|しめる/しまる,팽팽하다/긴급하다
1839,緋,ひ/あか|あけ,붉은 비단/주홍빛
1840,締,てい/しめる/しまる|しまり,졸라매다/체결하다
1841,緩,かん/ゆるい/ゆるめる|ゆるやか/ゆるむ,느슨하다/느리다
1842,緯,い|よこいと/ぬき,씨줄/위도
1843,縁,えん/ふち|ねん/ふちどる/ゆかり/よすが/へり/えにし,인연/가장자리
1844,縄,じょう/なわ|ただす,새끼줄
1845,縛,ばく/しばる,묶다/얽매다
1846,縦,じゅう/たて,세로/멋대로
1847,縫,ほう/ぬう,꿰매다
1848,縮,しゅく/ちぢむ/ちぢめる|ちぢまる/ちぢれる/ちぢらす,줄어들다/오그라들다
1849,繁,はん/しげる|しげく,번성하다/잦다
1850,繊,せん,가늘다/섬유
1851,織,しょく/しき/おる|おり,짜다(직물)
1852,繕,ぜん/つくろう,깁다/수선하다
1853,繭,けん/まゆ|きぬ,누에고치
1854,繰,そう/くる,실을 켜다/되풀이하다
1855,罰,ばつ/ばち|はつ/ばっする,벌(처벌)
1856,罷,ひ/やめる,그만두다/파하다
1857,羅,ら/うすもの,벌이다/얇은 비단
1858,羊,よう/ひつじ,양(동물)
1859,義,ぎ,옳다/의리
1860,翁,おう/おきな,할아버지/노인
1861,翔,しょう/かける/とぶ,높이 날다
1862,翠,すい/みどり|かわせみ,비취색/물총새
1863,翻,ほん/ひるがえる|はん/ひるがえす,뒤집다/번역하다
1864,翼,よく/つばさ,날개
1865,耀,よう/かがやく|ひかり,빛나다
1866,耐,たい/たえる,견디다/참다
1867,耗,もう/こう,줄다/소모하다
1868,耶,や/か|じゃ,어조사(의문)
1869,聖,せい/ひじり|しょう,성인/거룩하다
1870,聡,そう/さとい|みみざとい,총명하다/귀 밝다
1871,聴,ちょう/きく|てい/ゆるす,듣다(귀 기울이다)
1872,肇,ちょう/はじめる|じょう/とう/はじめ,시작하다/비롯하다
1873,肖,しょう/あやかる,닮다
1874,肝,かん/きも,간(신체)
1875,肢,し,팔다리
1876,肥,ひ/こえる/こやす|こえ/こやし/ふとる,살찌다/거름
1877,肪,ぼう,기름(비계)
1878,肺,はい,폐/허파
1879,胆,たん/きも,쓸개/담력
1880,胎,たい,아이를 배다/태아
1881,胞,ほう,세포/태보
1882,胡,こ/ご|う/なんぞ,오랑캐/함부로
1883,胤,いん/たね,자손/핏줄
1884,胴,どう,몸통
1885,脅,きょう/おどす/おびやかす|おどかす,위협하다/으르다
1886,脈,みゃく/すじ,맥/줄기
1887,脚,きゃく/きゃ/あし|かく,다리(신체)
1888,脩,しゅう/おさめる|ながい/ほじし,닦다/말린 고기
1889,脱,だつ/ぬぐ/ぬげる,벗다/벗어나다
1890,脹,ちょう/ふくれる|はれる/ふくらむ,부풀다/배부르다
1891,腐,ふ/くさる|くされる/くされ/くさらす/くさす,썩다
1892,腸,ちょう/はらわた|わた,창자/장
1893,膜,まく,꺼풀/막(얇은)
1894,膨,ぼう/ふくらむ/ふくれる,부풀다/불룩하다
1895,臨,りん/のぞむ,임하다/내려다보다
1896,臭,しゅう/くさい/におう|におい,냄새/구리다
1897,至,し/いたる,이르다(도달)/지극하다
1898,致,ち/いたす,이르게 하다/하다(겸양)
1899,興,こう/きょう/おこる|おこす,일어나다/흥겹다
1900,舌,ぜつ/した,혀
1901,舎,しゃ/せき|やどる,집/건물
1902,舗,ほ,가게/펴다
1903,舜,しゅん,순임금/무궁화
1904,舶,はく,큰 배
1905,艇,てい,거룻배/보트
1906,艦,かん,싸움배/군함
1907,艶,えん/つや|なまめかしい/あでやか/つやめく/なまめく,곱다/윤기
1908,芋,う/いも,토란/고구마
1909,芙,ふ,연꽃/부용
1910,芝,し/しば,잔디/지초
1911,芳,ほう/かんばしい,꽃답다/향기롭다
1912,芹,きん/せり,미나리
1913,芽,が/め,싹
1914,苑,えん/おん/その|うつ,동산/뜰
1915,苗,びょう/なえ/なわ|みょう,모종
1916,茂,も/しげる,무성하다/우거지다
1917,茄,か/なす,가지(채소)
1918,茅,ぼう/かや/ちがや|みょう,띠(풀 이름)
1919,茉,まつ/ま|ばつ,말리꽃(재스민)
1920,茎,けい/くき|きょう,줄기(풀)
1921,茜,せん/あかね,꼭두서니/검붉다
1922,荘,そう/しょう|ちゃん/ほうき/おごそか,엄숙하다/별장
1923,莉,り/らい|れい,말리꽃(재스민)
1924,莞,かん/い,왕골/빙그레 웃다
1925,菊,きく,국화
1926,菌,きん,버섯/세균
1927,菖,しょう,창포
1928,菫,きん/すみれ,제비꽃
1929,華,か/け/はな,빛나다/화려하다
1930,萌,ぼう/もえる/きざす|ほう/めばえ/きざし,싹트다
1931,萩,しゅう/はぎ,싸리
1932,葬,そう/ほうむる,장사 지내다
1933,葵,き/あおい,해바라기/접시꽃
1934,蒔,し/じ/まく|うえる,씨를 뿌리다/모종 내다
1935,蒼,そう/あお/あおい,푸르다/창백하다
1936,蓄,ちく/たくわえる,쌓다/모으다
1937,蓉,よう,연꽃/부용
1938,蓮,れん/はす|はちす,연꽃/연밥
1939,蔦,ちょう/つた,담쟁이덩굴
1940,蕉,しょう,파초
1941,蕗,ろ/ふき|る,머위
1942,薦,せん/すすめる/こも,천거하다/추천하다
1943,薪,しん/たきぎ/まき,땔나무/장작
1944,薫,くん/かおる,향기롭다/훈훈하다
1945,藍,らん/あい,쪽(식물)/남색
1946,藤,とう/ふじ|どう,등나무
1947,藩,はん,울타리/번(에도 시대 영지)
1948,藻,そう/も,바닷말/수초
1949,蘭,らん/あららぎ|ら,난초/네덜란드
1950,虎,こ/とら,범/호랑이
1951,虐,ぎゃく/しいたげる,모질다/학대하다
1952,虚,きょ/こ/むなしい|うつろ,비다/헛되다
1953,虜,りょ/とりこ|ろ/とりく,사로잡다/포로
1954,虞,ぐ/おそれ|おもんぱかる/はかる/うれえる/あざむく/あやまる/のぞむ/たのしむ,염려하다/우려
1955,虹,こう/にじ,무지개
1956,蚊,ぶん/か,모기
1957,蚕,さん/かいこ|てん/こ,누에
1958,蛇,じゃ/だ/へび|い/や,뱀
1959,蛍,けい/ほたる,반딧불이
1960,蛮,ばん/えびす,오랑캐/야만스럽다
1961,蝶,ちょう,나비
1962,融,ゆう/とける|とかす,녹다/화합하다
1963,衆,しゅう/しゅ|おおい,무리/많은 사람
1964,街,がい/かい/まち,거리/길거리
1965,衛,えい|え,지키다/호위하다
1966,衝,しょう/つく,찌르다/부딪치다
1967,衡,こう/はかり,저울대/균형
1968,衰,すい/おとろえる,쇠하다/약해지다
1969,衷,ちゅう,속마음/정성
1970,衿,きん/えり|こん,옷깃
1971,袈,け/か,가사(승려의 옷)
1972,裁,さい/たつ/さばく,마르다(옷감)/재판하다
1973,裂,れつ/さく/さける,찢어지다/갈라지다
1974,裕,ゆう,넉넉하다/여유
1975,裟,さ|しゃ,가사(승려의 옷)
1976,裸,ら/はだか,벌거벗다/알몸
1977,製,せい,짓다(제조)/만들다
1978,褐,かつ,갈색/베옷
1979,褒,ほう/ほめる,칭찬하다/기리다
1980,襟,きん/えり,옷깃/가슴속
1981,襲,しゅう/おそう/かさね,습격하다/물려받다
1982,覆,ふく/おおう/くつがえす|くつがえる,덮다/뒤집히다
1983,覇,は/はたがしら|はく,으뜸(패권)/두목
1984,視,し/みる,보다/살피다
1985,覧,らん/みる,두루 보다
1986,訂,てい|ただす,바로잡다/정정하다
1987,討,とう/うつ,치다(정벌)/따지다
1988,託,たく/かこつける|かこつ,맡기다/부탁하다
1989,訟,しょう,송사하다/다투다
1990,訳,やく/わけ,번역하다/까닭
1991,訴,そ/うったえる,호소하다/고소하다
1992,診,しん/みる,진찰하다
1993,証,しょう/あかし,증거/증명하다
1994,詐,さ/いつわる,속이다
1995,詔,しょう/みことのり,조서/임금의 말씀
1996,評,ひょう,평가하다/평론하다
1997,詠,えい/よむ/うたう,읊다/노래하다(시)
1998,詢,じゅん/はかる|しゅん/まこと,묻다/자문하다
1999,詩,し/うた,시(문학)
2000,該,がい,갖추다/그(해당)
2001,詳,しょう/くわしい|つまびらか,자세하다
2002,誇,こ/ほこる,자랑하다
2003,誉,よ/ほまれ|ほめる,명예/기리다
2004,誓,せい/ちかう,맹세하다
2005,誕,たん,태어나다/탄생하다
2006,誘,ゆう/さそう|いざなう,꾀다/권유하다
2007,誠,せい/まこと,정성/참되다
2008,誼,ぎ/よしみ|よい,정(친분)/옳다
2009,諄,じゅん/しゅん|ひちくどい/くどい/くどくど/ねんごろ,타이르다/정성스럽다
2010,請,せい/しん/こう|しょう/うける,청하다/부탁하다
2011,諒,りょう/まことに|あきらか,살펴 알다/믿다
2012,諭,ゆ/さとす,깨우치다/타이르다
2013,諮,し/はかる,묻다/자문하다
2014,諾,だく,허락하다/대답하다
2015,謀,ぼう/む/はかる|たばかる/はかりごと,꾀하다/음모
2016,謁,えつ,뵙다/알현하다
2017,謄,とう,베끼다/등사하다
2018,謙,けん/へりくだる,겸손하다
2019,謝,しゃ/あやまる,사례하다/사과하다
2020,謡,よう/うたい/うたう,노래/민요
2021,謹,きん/つつしむ,삼가다/정중하다
2022,譜,ふ,족보/악보
2023,譲,じょう/ゆずる,양보하다/사양하다
2024,護,ご/まもる,보호하다/지키다
2025,豆,とう/ず/まめ,콩
2026,豚,とん/ぶた,돼지
2027,豪,ごう/えらい,호걸/뛰어나다
2028,貞,てい/さだ|じょう/ただしい,곧다/정조
2029,貢,こう/く/みつぐ,바치다/공물
2030,貫,かん/つらぬく|ぬく/ぬき,꿰다/꿰뚫다
2031,貴,き/とうとい/たっとい|たっとぶ/とうとぶ,귀하다
2032,賀,が,하례하다/축하하다
2033,賃,ちん,품삯/임대하다
2034,賄,わい/まかなう,뇌물/조달하다
2035,賊,ぞく,도둑/반역자
2036,賓,ひん|まろうど/したがう,손님
2037,賜,し/たまわる|たまう/たもう,내려주다/하사하다
2038,賠,ばい,물어주다/배상하다
2039,賦,ふ|ぶ,구실(세금)/나누어 주다
2040,購,こう/あがなう,사다/구매하다
2041,赦,しゃ|ゆるす,용서하다/사면하다
2042,赳,きゅう,헌걸차다/용맹하다
2043,赴,ふ/おもむく,다다르다/부임하다
2044,趣,しゅ/おもむき|おもむく,뜻(취지)/풍취
2045,距,きょ/へだたる|けづめ,떨어지다(거리)/막다
2046,跳,ちょう/はねる/とぶ,뛰다/뛰어오르다
2047,践,せん/ふむ,밟다/실천하다
2048,踏,とう/ふむ/ふまえる,밟다/디디다
2049,躍,やく/おどる,뛰다/뛰어오르다
2050,軌,き,바큇자국/궤도
2051,軸,じく,굴대/축(중심)
2052,較,かく/くらべる|こう,견주다/비교하다
2053,載,さい/のせる/のる,싣다/실리다
2054,輔,ほ/ふ/たすける,돕다/도움
2055,輝,き/かがやく,빛나다/반짝이다
2056,輩,はい/やから|やかい/ともがら,무리/동료
2057,轄,かつ|くさび,관할하다/비녀장
2058,辰,しん/じん/たつ,용(십이지)/별
2059,辱,じょく/はずかしめる,욕되다/모욕하다
2060,迅,じん,빠르다/신속하다
2061,迪,てき/みち|みちびく/すすむ/いたる,나아가다/이끌다
2062,迫,はく/せまる,닥치다/다가오다
2063,迭,てつ,갈마들다/교체하다
2064,透,とう/すく/すける|すかす/とうる/とうす,비치다(투명)/통하다
2065,逐,ちく,쫓다/하나하나
2066,逓,てい|かわる/たがいに,번갈아/차례로 전하다
2067,逝,せい/ゆく/いく,가다(죽음)/서거하다
2068,逮,たい,잡다(체포)/미치다
2069,逸,いつ/そらす/それる|はぐれる,달아나다/빗나가다
2070,遂,すい/とげる|ついに,이루다/마침내
2071,遇,ぐう/あう,만나다/대우하다
2072,遍,へん/あまねく,두루/번(횟수)
2073,遣,けん/つかう/つかわす|やる,보내다/파견하다
2074,遥,よう/はるか,멀다/아득하다
2075,遭,そう/あう|あわせる,만나다(재난)/당하다
2076,遮,しゃ/さえぎる,가로막다/차단하다
2077,遵,じゅん,좇다/지키다(법)
2078,遷,せん/うつる|うつす/みやこがえ,옮기다/바뀌다
2079,遺,い/ゆい/のこす,남기다/끼치다
2080,遼,りょう/はるか,멀다/요나라
2081,避,ひ/さける/よける,피하다
2082,還,かん/かえる,돌아오다/돌려보내다
2083,邑,ゆう/むら,고을/마을
2084,那,な/なに|だ/なんぞ/いかん,어찌/저(그)
2085,邦,ほう/くに,나라/우리나라
2086,邪,じゃ/よこしま,간사하다/사악하다
2087,邸,てい/やしき,저택/큰 집
2088,郁,いく,향기롭다/성하다
2089,郎,ろう/おとこ|りょう,사내/젊은이
2090,郡,ぐん/こおり,고을/군(행정 구역)
2091,郭,かく/くるわ,둘레/성곽
2092,郷,きょう/ごう/さと,시골/고향
2093,酉,ゆう/とり,닭(십이지)
2094,酌,しゃく/くむ,술을 따르다/참작하다
2095,酔,すい/よう|よい/よ,취하다(술)
2096,酢,さく/す,식초
2097,酪,らく,유제품/쇠젖
2098,酬,しゅう/むくいる|しゅ/とう,갚다/보답하다
2099,酵,こう,삭히다/발효하다
2100,酷,こく/ひどい,심하다/독하다
2101,酸,さん/すい,시다(맛)/산소
2102,醜,しゅう/みにくい|しこ,추하다/못생기다
2103,醸,じょう/かもす,술을 빚다/자아내다
2104,采,さい/とる|いろどり,캐다/풍채
2105,釈,しゃく/せき|とく/すてる/ゆるす,풀다(해석)/석방하다
2106,釣,ちょう/つる|つり,낚시하다/낚다
2107,鈴,れい/りん/すず,방울
2108,鉛,えん/なまり,납(금속)
2109,鉢,はち/はつ,바리때/화분
2110,銃,じゅう/つつ,총
2111,銑,せん,무쇠/선철
2112,銘,めい,새기다(비문)/명품
2113,銭,せん/ぜに|ぜん/すき,돈/동전
2114,鋳,ちゅう/いる|い/しゅ/しゅう,쇠를 부어 만들다/주조하다
2115,鋼,こう/はがね,강철
2116,錘,すい/つむ/おもり,저울추/물렛가락
2117,錠,じょう,자물쇠/알약
2118,錦,きん/にしき,비단(색실)
2119,錬,れん/ねる,불리다(쇠)/단련하다
2120,錯,さく|しゃく,섞이다/어긋나다
2121,鍛,たん/きたえる,단련하다/벼리다
2122,鎌,れん/かま|けん,낫(농기구)
2123,鎖,さ/くさり/とざす,쇠사슬/잠그다
2124,鎮,ちん/しずめる/しずまる|おさえ,누르다/진압하다
2125,鏡,きょう/かがみ|けい,거울
2126,鐘,しょう/かね,종(쇠북)
2127,鑑,かん/かんがみる|かがみ,본보기/감정하다
2128,閑,かん,한가하다/조용하다
2129,閣,かく,누각/내각
2130,閥,ばつ,문벌/파벌
2131,閲,えつ|けみする,살펴보다/검열하다
2132,闘,とう/たたかう|あらそう,싸우다/투쟁하다
2133,阻,そ/はばむ,막다/험하다
2134,阿,あ/おもねる|お/くま,언덕/아첨하다
2135,附,ふ/つく/つける,붙다/딸리다
2136,陛,へい,섬돌/폐하
2137,陣,じん,진지/진을 치다
2138,陥,かん/おちいる/おとしいれる,빠지다/무너지다
2139,陪,ばい,모시다/곁에서 돕다
2140,陰,いん/かげ/かげる,그늘/음(음양)
2141,陳,ちん/のべる|ひねる,늘어놓다/묵다(오래됨)
2142,陵,りょう/みささぎ,언덕/왕릉
2143,陶,とう/すえ,질그릇/도자기
2144,隆,りゅう,높다/번창하다
2145,隊,たい,무리/군대
2146,随,ずい/したがう|まにまに,따르다/수행하다
2147,隔,かく/へだてる/へだたる,사이 뜨다/가로막다
2148,障,しょう/さわる,막히다/지장
2149,隠,いん/かくす/かくれる|おん/かくし/よる,숨다/감추다
2150,隣,りん/となり/となる,이웃/옆
2151,隷,れい/しもべ|したがう,종(노예)/예속되다
2152,隼,しゅん/はやぶさ|じゅん,송골매
2153,雄,ゆう/おす/お|おん,수컷/뛰어나다
2154,雅,が/みやび,우아하다/맑다
2155,雌,し/めす/め|めん,암컷
2156,雛,すう/ひな|す/じゅ/ひよこ,병아리/새끼 새
2157,離,り/はなれる/はなす,떨어지다(거리)/헤어지다
2158,雰,ふん,안개/분위기
2159,雷,らい/かみなり/いかずち|いかづち,천둥/우레
2160,需,じゅ,구하다(수요)/쓰이다
2161,霊,れい/りょう/たま,신령/영혼
2162,霜,そう/しも,서리
2163,霞,か/かすみ/かすむ|げ,노을/안개(봄)
2164,霧,む/きり|ぼう/ぶ,안개
2165,露,ろ/ろう/つゆ,이슬/드러나다
2166,靖,せい/やすんじる|じょう,편안하다/다스리다
2167,鞠,きく/まり|きゅう,공(가죽)/기르다
2168,韻,いん,운(시)/울림
2169,響,きょう/ひびく,울리다/메아리
2170,項,こう/うなじ,항목/목덜미
2171,須,す/しゅ/すべからく|すべし/ひげ/まつ/もちいる/もとめる,모름지기/반드시
2172,頌,しょう/じゅ|よう/かたち/たたえる/ほめる,기리다/칭송하다
2173,頑,がん/かたくな,완고하다/고집스럽다
2174,頒,はん/わかつ|わける,나누다/널리 퍼뜨리다
2175,頻,ひん/しきりに,자주/빈번하다
2176,顕,けん/あきらか/あらわれる,나타나다/뚜렷하다
2177,顧,こ/かえりみる,돌아보다
2178,颯,さつ|そう/さっと,바람 소리/씩씩하다
2179,飢,き/うえる,굶주리다
2180,飼,し/かう,먹이다/사육하다
2181,飽,ほう/あきる/あかす|あく,배부르다/싫증 나다
2182,飾,しょく/かざる/かざり,꾸미다/장식하다
2183,養,よう/やしなう|りょう,기르다/양육하다
2184,餓,が/うえる,굶주리다/배고프다
2185,馨,けい/かおる|きょう/かおり,향기/향내 나다
2186,駄,だ/た,짐을 싣다/쓸모없다
2187,駆,く/かける/かる,달리다(말)/몰다
2188,駒,く/こま,망아지/장기 말
2189,駿,しゅん/すぐれる|すん,준마/뛰어나다
2190,騎,き,말을 타다/기병
2191,騒,そう/さわぐ/さわがしい|うれい,시끄럽다/떠들다
2192,騰,とう/あがる|のぼる,오르다(값)/솟구치다
2193,驚,きょう/おどろく/おどろかす,놀라다
2194,髄,ずい,골수/핵심
2195,鬼,き/おに,귀신/도깨비
2196,魁,かい/さきがけ|かしら,우두머리/선구
2197,魂,こん/たましい|たま,넋/영혼
2198,魅,み,홀리다/매혹하다
2199,魔,ま,마귀/악마
2200,鮎,でん/あゆ|ねん/なまず,은어
2201,鮮,せん/あざやか,신선하다/선명하다
2202,鯉,り/こい,잉어
2203,鯛,ちょう/たい,도미
2204,鯨,げい/くじら,고래
2205,鳩,きゅう/はと|く/あつめる,비둘기
2206,鳳,ほう/おおとり|ふう,봉황새(수컷)
2207,鴻,こう/おおとり|ごう/ひしくい/おおがり,큰 기러기
2208,鵬,ほう/おおとり,붕새(상상의 큰 새)
2209,鶏,けい/にわとり/とり,닭
2210,鶴,かく/つる,학/두루미
2211,鷹,よう/たか|おう,매(새)
2212,鹿,ろく/しか/か,사슴
2213,麗,れい/うるわしい/うららか,곱다/화창하다
2214,麟,りん,기린(상상의 동물)
2215,麻,ま/あさ|まあ,삼(식물)/마비되다
2216,麿,まろ,나(옛말)/마로(이름)
2217,黎,れい/くろい|り,검다/동틀 무렵
2218,黙,もく/だまる/もだす|ぼく,잠잠하다/침묵하다
2219,黛,たい/まゆずみ,눈썹먹
2220,鼓,こ/つづみ,북(악기)
`;

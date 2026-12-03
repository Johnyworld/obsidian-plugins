const { Plugin, EditorSuggest, editorLivePreviewField, editorInfoField } = require("obsidian");
const { ViewPlugin, Decoration, WidgetType } = require("@codemirror/view");
const { RangeSetBuilder } = require("@codemirror/state");
const { syntaxTree } = require("@codemirror/language");

// ─────────────────────────────── 아이콘 정의
// 사용법: ::이름::  또는  ::이름#rrggbb::  (색 없으면 텍스트 색)
// 새 아이콘은 여기에 추가 — body 에 <svg> 안쪽 내용(Lucide 페이지에서 복사)만 넣으면 됨.
// 크기(20x20)·위치 보정(translateY 4px)은 공통 클래스 .inline-icon 에서 일괄 적용.
const ICONS = {
  // https://lucide.dev/icons/circle-check-big
  check: '<path d="M21.801 10A10 10 0 1 1 17 3.335"/><path d="m9 11 3 3L22 4"/>',
  // https://lucide.dev/icons/loader
  loader:
    '<path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="m16.2 16.2 2.9 2.9"/>' +
    '<path d="M12 18v4"/><path d="m4.9 19.1 2.9-2.9"/><path d="M2 12h4"/><path d="m4.9 4.9 2.9 2.9"/>',
  // https://lucide.dev/icons/play
  play: '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
  // https://lucide.dev/icons/lightbulb
  lightbulb:
    '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/>' +
    '<path d="M9 18h6"/><path d="M10 22h4"/>',
  // https://lucide.dev/icons/rocket
  rocket:
    '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/>' +
    '<path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/>' +
    '<path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
};

// ─────────────────────────────── 색상 기본 세트 (Tailwind 500)
const PALETTE = [
  ["slate", "#64748b"],
  ["gray", "#6b7280"],
  ["red", "#ef4444"],
  ["orange", "#f97316"],
  ["amber", "#f59e0b"],
  ["yellow", "#eab308"],
  ["lime", "#84cc16"],
  ["green", "#22c55e"],
  ["emerald", "#10b981"],
  ["teal", "#14b8a6"],
  ["cyan", "#06b6d4"],
  ["sky", "#0ea5e9"],
  ["blue", "#3b82f6"],
  ["indigo", "#6366f1"],
  ["violet", "#8b5cf6"],
  ["purple", "#a855f7"],
  ["fuchsia", "#d946ef"],
  ["pink", "#ec4899"],
  ["rose", "#f43f5e"],
];

// ─────────────────────────────── 정규식
const HEX = "[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3}";
const HEX_RE = new RegExp(`^#?(${HEX})$`);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const COLOR_NAMES = Object.fromEntries(PALETTE); // { red: "#ef4444", ... }
const NAMES_RE = Object.keys(COLOR_NAMES)
  .sort((a, b) => b.length - a.length)
  .map(escapeRe)
  .join("|");
// m[1] = 아이콘 이름, m[2] = 색(# 뒤 — hex 또는 컬러명, 없으면 undefined)
const makeRegex = () =>
  new RegExp(`::(${Object.keys(ICONS).map(escapeRe).join("|")})(?:#(${HEX}|${NAMES_RE}))?::`, "g");

// "red" → "#ef4444", "45be4c" → "#45be4c", 없으면 텍스트 색
const resolveColor = (c) => (!c ? "currentColor" : COLOR_NAMES[c] || `#${c}`);
// 커스텀 입력값 검증: hex 또는 컬러명 → 토큰에 들어갈 값(없으면 null)
function parseColorInput(v) {
  v = v.trim().replace(/^#/, "").toLowerCase();
  if (COLOR_NAMES[v]) return v;
  return HEX_RE.test(v) ? v : null;
}

// ─────────────────────────────── 아이콘 DOM 생성
// plain = true 면 위치 보정 없이 — 목록/미리보기용
function makeIcon(name, color, plain = false) {
  const stroke = resolveColor(color);
  const wrap = document.createElement("span");
  wrap.className = `inline-icon inline-icon-${name}${plain ? " inline-icon-plain" : ""}`;
  wrap.setAttribute("aria-label", name);

  const src =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  wrap.appendChild(document.importNode(new DOMParser().parseFromString(src, "image/svg+xml").documentElement, true));
  return wrap;
}

// ─────────────────────────────── 읽기 모드
function processReading(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const targets = [];
  const test = makeRegex();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement && node.parentElement.closest("code, pre")) continue;
    test.lastIndex = 0;
    if (test.test(node.data)) targets.push(node);
  }
  for (const node of targets) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of node.data.matchAll(makeRegex())) {
      frag.append(node.data.slice(last, m.index));
      frag.append(makeIcon(m[1], m[2]));
      last = m.index + m[0].length;
    }
    frag.append(node.data.slice(last));
    node.replaceWith(frag);
  }
}

// ─────────────────────────────── 라이브 프리뷰
class IconWidget extends WidgetType {
  constructor(name, color, len) {
    super();
    this.name = name;
    this.color = color;
    this.len = len;
  }
  eq(o) {
    return o.name === this.name && o.color === this.color && o.len === this.len;
  }
  toDOM(view) {
    const el = makeIcon(this.name, this.color);
    el.style.cursor = "pointer";
    // 클릭하면 토큰 텍스트 전체를 선택
    // 클릭 → 토큰 텍스트 전체 선택 + 아이콘/색상 드롭다운 다시 진행
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (!el.isConnected) return;
      const from = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: from, head: from + this.len } });
      view.focus();
      const info = view.state.field(editorInfoField, false);
      const editor = info && info.editor;
      if (!editor) return;
      const pos = editor.offsetToPos(from);
      setTimeout(() => new IconPopup(editor, pos, this.name, this.color || null, this.len).open(), 0);
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

function inCode(view, pos) {
  for (let node = syntaxTree(view.state).resolveInner(pos, 1); node; node = node.parent) {
    if (/code|math/i.test(node.type.name)) return true;
  }
  return false;
}

function buildDecorations(view) {
  const builder = new RangeSetBuilder();
  if (!view.state.field(editorLivePreviewField, false)) return builder.finish(); // 소스 모드는 원문

  const sel = view.state.selection.ranges;
  const re = makeRegex();
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const start = from + m.index;
      const end = start + m[0].length;
      if (sel.some((r) => r.from <= end && r.to >= start)) continue; // 커서 위에선 원문
      if (inCode(view, start)) continue;
      builder.add(start, end, Decoration.replace({ widget: new IconWidget(m[1], m[2], m[0].length) }));
    }
  }
  return builder.finish();
}

const iconViewPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildDecorations(view);
    }
    update(u) {
      const modeChanged =
        u.startState.field(editorLivePreviewField, false) !== u.state.field(editorLivePreviewField, false);
      if (u.docChanged || u.viewportChanged || u.selectionSet || modeChanged) {
        this.decorations = buildDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations }
);

// ─────────────────────────────── 팝업 공통
function closePopups() {
  if (ColorPopup.current) ColorPopup.current.close();
  if (IconPopup.current) IconPopup.current.close();
}

function positionPopup(el, editor, pos) {
  const cm = editor.cm;
  const rect = cm && cm.coordsAtPos(editor.posToOffset(pos));
  const r = el.getBoundingClientRect();
  let top = rect ? rect.bottom + 4 : window.innerHeight / 3;
  let left = rect ? rect.left : (window.innerWidth - r.width) / 2;
  if (rect && top + r.height > window.innerHeight - 8) top = rect.top - r.height - 4;
  left = Math.max(8, Math.min(left, window.innerWidth - r.width - 8));
  el.style.top = `${Math.max(8, top)}px`;
  el.style.left = `${left}px`;
}

// ─────────────────────────────── 아이콘 선택 팝업 (아이콘 클릭으로 수정할 때)
//   현재 아이콘이 맨 위 · 타이핑으로 필터 · ↑↓ · Enter/Tab 선택 → 색상 단계 · Esc 닫기(변경 없음)
class IconPopup {
  static current = null;

  constructor(editor, pos, name, color, len) {
    this.editor = editor;
    this.pos = pos;
    this.name = name; // 현재 아이콘
    this.color = color; // 현재 색 (없으면 null)
    this.token = editor.getRange(pos, { line: pos.line, ch: pos.ch + len });
    this.filter = "";
    this.idx = 0;
  }

  open() {
    closePopups();
    IconPopup.current = this;
    this.el = document.body.createDiv({ cls: "inline-icon-color-popup" });
    this.onKey = (e) => this.handleKey(e);
    this.onDown = (e) => {
      if (!this.el.contains(e.target)) this.close();
    };
    window.addEventListener("keydown", this.onKey, true);
    document.addEventListener("mousedown", this.onDown, true);
    this.render();
    positionPopup(this.el, this.editor, this.pos);
  }

  close() {
    if (!this.el) return;
    window.removeEventListener("keydown", this.onKey, true);
    document.removeEventListener("mousedown", this.onDown, true);
    this.el.remove();
    this.el = null;
    if (IconPopup.current === this) IconPopup.current = null;
  }

  names() {
    const all = Object.keys(ICONS);
    const q = this.filter;
    if (!q) return [this.name, ...all.filter((n) => n !== this.name)];
    return [...all.filter((n) => n.startsWith(q)), ...all.filter((n) => !n.startsWith(q) && n.includes(q))];
  }

  render() {
    this.el.empty();
    if (this.filter) this.el.createDiv({ cls: "inline-icon-color-hint", text: `검색: ${this.filter}` });
    this.list = this.names();
    if (!this.list.length) {
      this.rows = [];
      this.el.createDiv({ cls: "inline-icon-color-hint", text: "일치하는 아이콘 없음" });
      return;
    }
    this.rows = this.list.map((n, i) => {
      const row = this.el.createDiv({ cls: "inline-icon-color-item" });
      row.appendChild(makeIcon(n, this.color, true));
      row.createSpan({ text: n });
      if (n === this.name) row.createSpan({ text: "현재", cls: "inline-icon-color-hex" });
      row.addEventListener("mousemove", () => this.select(i));
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.select(i);
        this.choose();
      });
      return row;
    });
    this.select(Math.min(this.idx, this.list.length - 1));
  }

  select(i) {
    if (!this.rows.length) return;
    this.idx = (i + this.rows.length) % this.rows.length;
    this.rows.forEach((r, j) => r.toggleClass("is-selected", j === this.idx));
    this.rows[this.idx].scrollIntoView({ block: "nearest" });
  }

  handleKey(e) {
    const stop = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowDown") return stop(), this.select(this.idx + 1);
    if (e.key === "ArrowUp") return stop(), this.select(this.idx - 1);
    if (e.key === "Enter" || e.key === "Tab") return stop(), this.choose();
    if (e.key === "Escape") return stop(), this.close();
    if (e.key === "Backspace") {
      stop();
      this.filter = this.filter.slice(0, -1);
      this.idx = 0;
      return this.render();
    }
    if (/^[a-z0-9-]$/i.test(e.key)) {
      stop();
      this.filter += e.key.toLowerCase();
      this.idx = 0;
      return this.render();
    }
    if (e.key.length > 1) return; // Shift 등 보조키·기타 특수키는 무시
    this.close(); // 그 외 문자 → 팝업 닫고 에디터로 통과
  }

  choose() {
    const name = this.list && this.list[this.idx];
    if (!name) return;
    const { editor, pos, token } = this;
    const end = { line: pos.line, ch: pos.ch + token.length };
    this.close();
    if (editor.getRange(pos, end) !== token) return; // 그 사이 바뀌었으면 무시
    const text = `::${name}#`;
    editor.replaceRange(text, pos, end);
    editor.setCursor({ line: pos.line, ch: pos.ch + text.length });
    editor.focus();
    new ColorPopup(editor, pos, name, { original: this.color }).open();
  }
}

// ─────────────────────────────── 색상 선택 팝업
// 아이콘 선택 후 에디터엔 "::check#" 까지만 들어가 있고, 이어서 타이핑하면 색상 필터링.
//   ↑↓ 이동 · Enter/Tab 선택(:: 로 닫힘) · Esc 색 없이 닫힘(::check::)
class ColorPopup {
  static current = null;

  // opts.original: 수정 모드일 때 기존 색 (null = 텍스트 색). 맨 위에 "현재" 로 표시, Esc 시 유지.
  constructor(editor, pos, name, opts = {}) {
    this.editing = "original" in opts;
    this.original = opts.original || null;
    this.editor = editor;
    this.pos = pos; // 토큰 시작 위치 {line, ch}
    this.name = name;
    this.prefix = `::${name}#`;
    this.query = null;
    this.idx = 0;
    this.mode = "list";
  }

  open() {
    closePopups();
    ColorPopup.current = this;
    this.el = document.body.createDiv({ cls: "inline-icon-color-popup" });

    this.onKey = (e) => this.handleKey(e);
    this.onDown = (e) => {
      if (!this.el.contains(e.target)) this.finish(this.original); // 바깥 클릭 = 선택 없이 닫기
    };
    window.addEventListener("keydown", this.onKey, true);
    document.addEventListener("mousedown", this.onDown, true);

    this.refresh();
    if (this.el) positionPopup(this.el, this.editor, this.pos);
  }

  close() {
    if (!this.el) return;
    window.removeEventListener("keydown", this.onKey, true);
    document.removeEventListener("mousedown", this.onDown, true);
    this.el.remove();
    this.el = null;
    if (ColorPopup.current === this) ColorPopup.current = null;
  }

  // 에디터에서 현재 토큰 상태 읽기
  readToken() {
    const { line, ch } = this.pos;
    const text = this.editor.getLine(line);
    if (text.slice(ch, ch + this.prefix.length) !== this.prefix) return null;
    const rest = text.slice(ch + this.prefix.length);
    const q = /^[a-z0-9]*/i.exec(rest)[0];
    return {
      query: q.toLowerCase(),
      end: { line, ch: ch + this.prefix.length + q.length },
      closed: rest.slice(q.length).startsWith("::"),
    };
  }

  // 에디터 내용 기준으로 목록 갱신 (토큰이 깨지거나 커서가 벗어나면 닫음)
  refresh() {
    if (!this.el || this.mode !== "list") return;
    const tok = this.readToken();
    const cur = this.editor.getCursor();
    const qStart = this.pos.ch + this.prefix.length;
    if (!tok || tok.closed || cur.line !== this.pos.line || cur.ch < qStart || cur.ch > tok.end.ch) {
      this.close();
      return;
    }
    if (tok.query !== this.query) {
      this.query = tok.query;
      this.idx = 0;
      this.renderList();
    }
  }

  buildItems(q) {
    const items = [];
    if (!q && this.editing) {
      const o = this.original;
      items.push({ label: `현재: ${o ? (COLOR_NAMES[o] ? o : `#${o}`) : "기본"}`, color: o, hex: o && COLOR_NAMES[o] });
    }
    if (!q && (!this.editing || this.original)) items.push({ label: "기본 (텍스트 색)", color: null });
    if (q && HEX_RE.test(q) && !COLOR_NAMES[q]) items.push({ label: `#${q}`, color: q });
    const starts = PALETTE.filter(([n]) => n.startsWith(q));
    const contains = PALETTE.filter(([n]) => !n.startsWith(q) && n.includes(q));
    for (const [label, hex] of [...starts, ...contains]) items.push({ label, color: label, hex });
    items.push({ label: "커스텀…", custom: true });
    return items;
  }

  // ── 목록 모드
  renderList() {
    this.mode = "list";
    this.items = this.buildItems(this.query || "");
    this.el.empty();
    this.rows = this.items.map((item, i) => {
      const row = this.el.createDiv({ cls: "inline-icon-color-item" });
      if (item.custom) row.createSpan({ cls: "inline-icon-color-custom-swatch" });
      else row.appendChild(makeIcon(this.name, item.color, true));
      row.createSpan({ text: item.label });
      if (item.hex) row.createSpan({ text: item.hex, cls: "inline-icon-color-hex" });
      row.addEventListener("mousemove", () => this.select(i));
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.select(i);
        this.choose();
      });
      return row;
    });
    this.select(Math.min(this.idx, this.items.length - 1));
  }

  select(i) {
    this.idx = (i + this.items.length) % this.items.length;
    this.rows.forEach((r, j) => r.toggleClass("is-selected", j === this.idx));
    this.rows[this.idx].scrollIntoView({ block: "nearest" });
  }

  choose() {
    const item = this.items[this.idx];
    if (item.custom) this.renderCustom();
    else this.finish(item.color);
  }

  // ── 커스텀 모드
  renderCustom() {
    this.mode = "custom";
    this.el.empty();
    const row = this.el.createDiv({ cls: "inline-icon-custom" });
    const preview = row.createSpan({ cls: "inline-icon-custom-preview" });
    const picker = row.createEl("input", { type: "color" });
    const text = row.createEl("input", { type: "text", cls: "inline-icon-custom-text" });
    this.el.createDiv({ cls: "inline-icon-color-hint", text: "Enter 적용 · Esc 뒤로" });

    const q = this.query && HEX_RE.test(this.query) ? this.query : null;
    const init = q || ColorPopup.lastCustom || "3b82f6";
    text.value = `#${init}`;
    text.placeholder = "#rrggbb 또는 red";
    if (init.length === 6) picker.value = `#${init}`;

    const refresh = () => {
      const c = parseColorInput(text.value);
      text.toggleClass("is-invalid", !c);
      preview.empty();
      preview.appendChild(makeIcon(this.name, c, true));
    };
    picker.addEventListener("input", () => {
      text.value = picker.value;
      refresh();
    });
    text.addEventListener("input", () => {
      const c = parseColorInput(text.value);
      const hex = c && (COLOR_NAMES[c] || `#${c}`);
      if (hex && hex.length === 7) picker.value = hex;
      refresh();
    });
    refresh();
    this.textInput = text;
    text.focus();
    text.select();
  }

  // ── 키보드
  handleKey(e) {
    const stop = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    if (this.mode === "custom") {
      if (e.key === "Escape") {
        stop();
        this.editor.focus();
        this.query = null; // 목록 다시 그리기
        this.mode = "list";
        this.refresh();
      } else if (e.key === "Enter") {
        stop();
        const c = parseColorInput(this.textInput.value);
        if (c) {
          if (!COLOR_NAMES[c]) ColorPopup.lastCustom = c;
          this.finish(c);
        }
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        stop();
        this.select(this.idx + 1);
        return;
      case "ArrowUp":
        stop();
        this.select(this.idx - 1);
        return;
      case "Enter":
      case "Tab":
        stop();
        this.choose();
        return;
      case "Escape":
        stop();
        this.finish(this.original); // 새로 넣는 중이면 색 없음, 수정 중이면 기존 색 유지
        return;
    }
    // 그 외(타이핑·백스페이스·좌우 이동)는 에디터로 통과 → 반영된 뒤 목록 갱신
    setTimeout(() => this.refresh(), 0);
  }

  // ── 토큰 완성: ::name#color:: 또는 ::name::
  finish(color) {
    const tok = this.readToken();
    this.close();
    if (!tok) return;
    const text = color ? `${this.prefix}${color}::` : `::${this.name}::`;
    const end = tok.closed ? { line: tok.end.line, ch: tok.end.ch + 2 } : tok.end;
    this.editor.replaceRange(text, this.pos, end);
    this.editor.setCursor({ line: this.pos.line, ch: this.pos.ch + text.length });
    this.editor.focus();
  }
}

// ─────────────────────────────── 자동완성 (:: 입력 시 아이콘 드롭다운)
class IconSuggest extends EditorSuggest {
  onTrigger(cursor, editor) {
    const before = editor.getLine(cursor.line).slice(0, cursor.ch);
    // 이미 완성된 토큰은 지우고 판단 (닫는 :: 에서 다시 뜨지 않게)
    const stripped = before.replace(makeRegex(), (m) => " ".repeat(m.length));

    // "::아이콘#..." 을 직접 타이핑한 경우 → 색상 팝업
    const c = /::([a-z0-9-]+)#([a-z0-9]*)$/i.exec(stripped);
    if (c) {
      if (ICONS[c[1]] && !ColorPopup.current) {
        const pos = { line: cursor.line, ch: cursor.ch - c[0].length };
        setTimeout(() => {
          if (!ColorPopup.current) new ColorPopup(editor, pos, c[1]).open();
        }, 0);
      }
      return null;
    }

    const m = /::([a-z0-9-]*)$/i.exec(stripped);
    if (!m) return null;
    return {
      start: { line: cursor.line, ch: cursor.ch - m[0].length },
      end: cursor,
      query: m[1].toLowerCase(),
    };
  }

  getSuggestions(ctx) {
    const q = ctx.query;
    const names = Object.keys(ICONS);
    return [
      ...names.filter((n) => n.startsWith(q)),
      ...names.filter((n) => !n.startsWith(q) && n.includes(q)),
    ];
  }

  renderSuggestion(name, el) {
    el.addClass("inline-icon-suggestion");
    el.appendChild(makeIcon(name, null, true));
    el.createSpan({ text: name });
  }

  selectSuggestion(name) {
    const ctx = this.context;
    if (!ctx) return;
    const { editor, start, end } = ctx;
    // 커서 뒤에 남은 이름/색/닫는 :: 조각은 함께 덮어씀
    const after = editor.getLine(end.line).slice(end.ch);
    const tail = /^[a-z0-9-]*(?:#[a-z0-9]*)?(?:::)?/i.exec(after)[0];
    const to = { line: end.line, ch: end.ch + tail.length };
    // 닫지 않고 "::name#" 까지만 → 이어서 색상 선택
    const text = `::${name}#`;
    editor.replaceRange(text, start, to);
    editor.setCursor({ line: start.line, ch: start.ch + text.length });
    const pos = { line: start.line, ch: start.ch };
    setTimeout(() => {
      if (!ColorPopup.current) new ColorPopup(editor, pos, name).open();
    }, 0);
  }
}

// ─────────────────────────────── 플러그인
module.exports = class InlineIconPlugin extends Plugin {
  async onload() {
    this.registerMarkdownPostProcessor(processReading);
    this.registerEditorExtension(iconViewPlugin);
    this.registerEditorSuggest(new IconSuggest(this.app));
  }
  onunload() {
    closePopups();
  }
};

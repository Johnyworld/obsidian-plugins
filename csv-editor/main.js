"use strict";
const { Plugin, TextFileView, Menu, Notice, PluginSettingTab, Setting, TFolder, Scope, setIcon, setTooltip, normalizePath } = require("obsidian");

const VIEW_TYPE = "csv";
const EXTENSIONS = ["csv", "tsv"];
const HISTORY_LIMIT = 200;
const DEFAULT_SETTINGS = { headerByDefault: true, headerFiles: {} };
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// ─────────────────────────────── CSV 읽기·쓰기 (RFC 4180)

function parseCsv(text, delim) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let pending = false; // 마지막 줄바꿈 뒤에 읽은 글자가 있는지
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      pending = true;
    } else if (ch === delim) {
      row.push(field);
      field = "";
      pending = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      pending = false;
    } else {
      field += ch;
      pending = true;
    }
  }
  if (pending) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function quoteField(v, delim) {
  if (v.includes(delim) || v.includes('"') || v.includes("\n") || v.includes("\r")) {
    return '"' + v.replace(/"/g, '""') + '"';
  }
  return v;
}

function serializeCsv(rows, delim, eol, trailingEol) {
  const out = rows.map((r) => r.map((v) => quoteField(v, delim)).join(delim)).join(eol);
  return rows.length && trailingEol ? out + eol : out;
}

// .tsv 는 탭. .csv 는 첫 줄에서 쉼표·세미콜론·탭 중 많은 쪽
function detectDelimiter(text, ext) {
  if (ext === "tsv") return "\t";
  const line = text.split(/\r?\n/, 1)[0] || "";
  const count = (ch) => line.split(ch).length - 1;
  const comma = count(","), semi = count(";"), tab = count("\t");
  if (tab > comma && tab >= semi) return "\t";
  if (semi > comma) return ";";
  return ",";
}

// 0 → A, 25 → Z, 26 → AA
function colName(i) {
  let s = "";
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}

// ─────────────────────────────── 표 화면

class CsvView extends TextFileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.rows = [];
    this.delim = ",";
    this.eol = "\n";
    this.trailingEol = true;
    this.bom = false;
    this.headerMode = plugin.settings.headerByDefault;
    this.sourceMode = false;
    this.nCols = 1;
    this.anchor = { r: 0, c: 0 }; // 활성 셀 (편집 대상)
    this.focusCell = { r: 0, c: 0 }; // 범위 선택의 반대쪽 끝
    this.cellEls = [];
    this.marked = [];
    this.editing = false;
    this.composing = false;
    this.editCell = null;
    this.editOriginal = "";
    this.dragging = null;
    this.colDrag = null; // 머리글을 끌어 열 옮기기
    // 보기 정렬: 파일의 행 순서는 그대로 두고 보이는 순서만 바꿈.
    // view[보이는 행] = 파일의 행. null 이면 파일 순서 그대로
    this.sort = null; // { col, dir: 1 | -1 }
    this.view = null;
    this.sortTimer = null;
    this.undoStack = [];
    this.redoStack = [];
    this.search = null; // 찾기 막대 { matches, idx, ... }
    this.buildDom();
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getIcon() {
    return "table";
  }

  canAcceptExtension(ext) {
    return EXTENSIONS.includes(ext);
  }

  onload() {
    super.onload();
    this.sourceAction = this.addAction("file-code-2", "원본 텍스트로 편집", () => this.toggleSource());
    this.headerAction = this.addAction("heading", "첫 행을 머리글로", () => this.toggleHeader());
    // 보이는 순서가 파일과 다를 때(정렬 중)만 보이는 글자 버튼. 다른 버튼들 왼쪽에 둠
    if (this.actionsEl) {
      // <button> 은 Obsidian 기본 버튼 배경·그림자가 덮어써서, 글자만 있는 div 로 만듦
      this.saveOrderEl = this.actionsEl.createDiv({
        cls: "csv-editor-save-order",
        text: "이 정렬 순서로 파일에 저장",
        attr: { role: "button", tabindex: "0", "aria-label": "지금 보이는 행 순서대로 파일에 저장" },
      });
      this.actionsEl.prepend(this.saveOrderEl);
      this.registerDomEvent(this.saveOrderEl, "click", () => this.applySortToFile());
      this.registerDomEvent(this.saveOrderEl, "keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          this.applySortToFile();
        }
      });
    }
    this.updateActions();
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        this.setSearchScope(leaf === this.leaf);
        if (leaf !== this.leaf) return;
        window.setTimeout(() => {
          if (!(this.searchEl && this.searchEl.contains(this.searchEl.ownerDocument.activeElement))) this.focusInput();
        }, 0);
      })
    );
    this.register(() => {
      this.setSearchScope(false);
      this.clearSearchHighlights();
    });
  }

  // ── DOM

  buildDom() {
    const el = this.contentEl;
    el.addClass("csv-editor");
    this.scrollEl = el.createDiv("csv-editor-scroller");
    this.wrapEl = this.scrollEl.createDiv("csv-editor-wrap");
    this.tableEl = this.wrapEl.createEl("table", { cls: "csv-editor-table" });
    this.inputEl = this.wrapEl.createEl("textarea", {
      cls: "csv-editor-input",
      attr: { spellcheck: "false", rows: "1", "aria-label": "셀 편집" },
    });
    this.addRowEl = this.wrapEl.createDiv({ cls: "csv-editor-add-row" });
    setIcon(this.addRowEl.createSpan("csv-editor-add-icon"), "plus");
    this.addRowEl.createSpan({ text: "새 행" });

    this.sourceEl = el.createEl("textarea", { cls: "csv-editor-source", attr: { spellcheck: "false" } });
    this.sourceEl.hide();

    const doc = el.ownerDocument;
    this.registerDomEvent(this.scrollEl, "mousedown", (e) => this.onMouseDown(e));
    this.registerDomEvent(this.scrollEl, "dblclick", (e) => this.onDblClick(e));
    this.registerDomEvent(this.scrollEl, "contextmenu", (e) => this.onContextMenu(e));
    this.registerDomEvent(doc, "mousemove", (e) => this.onMouseMove(e));
    this.registerDomEvent(doc, "mouseup", (e) => this.onMouseUp(e));
    this.registerDomEvent(this.addRowEl, "click", () => this.appendRow());

    const input = this.inputEl;
    this.registerDomEvent(input, "keydown", (e) => this.onKeyDown(e));
    this.registerDomEvent(input, "input", () => {
      if (!this.editing) {
        if (input.value) this.startEdit(false);
      } else this.placeOverlays();
    });
    this.registerDomEvent(input, "compositionstart", () => {
      this.composing = true;
      if (!this.editing) this.startEdit(false);
    });
    this.registerDomEvent(input, "compositionend", () => {
      this.composing = false;
      this.placeOverlays();
    });
    this.registerDomEvent(input, "blur", () => this.commitEdit());
    this.registerDomEvent(input, "copy", (e) => this.onCopy(e, false));
    this.registerDomEvent(input, "cut", (e) => this.onCopy(e, true));
    this.registerDomEvent(input, "paste", (e) => this.onPaste(e));
    this.registerDomEvent(this.sourceEl, "input", () => this.requestSave());
  }

  updateActions() {
    if (this.headerAction) {
      this.headerAction.toggleClass("is-active", this.headerMode);
      this.headerAction.setAttr("aria-label", this.headerMode ? "첫 행을 머리글로 쓰지 않기" : "첫 행을 머리글로");
    }
    if (this.sourceAction) {
      setIcon(this.sourceAction, this.sourceMode ? "table" : "file-code-2");
      this.sourceAction.setAttr("aria-label", this.sourceMode ? "표로 보기" : "원본 텍스트로 편집");
    }
    this.updateSaveOrder();
  }

  updateSaveOrder() {
    if (this.saveOrderEl) this.saveOrderEl.toggle(!this.sourceMode && this.viewReordered());
  }

  // ── 파일 읽기·쓰기

  loadText(text) {
    this.bom = text.charCodeAt(0) === 0xfeff;
    if (this.bom) text = text.slice(1);
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    this.trailingEol = text === "" || /[\r\n]$/.test(text);
    this.delim = detectDelimiter(text, this.file && this.file.extension);
    this.rows = parseCsv(text, this.delim);
  }

  serialize() {
    return serializeCsv(this.rows, this.delim, this.eol, this.trailingEol);
  }

  getViewData() {
    return (this.bom ? "﻿" : "") + (this.sourceMode ? this.sourceEl.value : this.serialize());
  }

  setViewData(data, clear) {
    this.endEdit();
    if (clear) {
      this.hideSearch(false);
      this.undoStack = [];
      this.redoStack = [];
      this.sort = null;
      this.anchor = { r: 0, c: 0 };
      this.focusCell = { r: 0, c: 0 };
      if (this.file) this.headerMode = this.plugin.getHeader(this.file.path);
      this.updateActions();
    }
    this.loadText(data);
    this.buildView(); // 밖에서 파일이 바뀌어도 정렬은 유지
    if (this.sourceMode) this.sourceEl.value = this.serialize();
    this.render();
  }

  clear() {
    this.rows = [];
    this.sort = null;
    this.view = null;
    this.undoStack = [];
    this.redoStack = [];
  }

  async onUnloadFile(file) {
    this.commitEdit();
    return super.onUnloadFile(file);
  }

  onResize() {
    this.placeOverlays();
  }

  // ── 데이터

  numRows() {
    return Math.max(this.rows.length, 1);
  }

  computeCols() {
    let n = 1;
    for (const r of this.rows) if (r.length > n) n = r.length;
    return n;
  }

  // 화면의 행 번호 → 파일의 행 번호. 선택·편집·복사는 모두 화면 번호로 다룸
  dataRow(r) {
    return this.view && r < this.view.length ? this.view[r] : r;
  }

  // 정렬 기준대로 보기 순서를 새로 만듦. 빈 칸은 방향과 상관없이 늘 끝으로
  buildView() {
    const start = this.firstDataRow();
    if (!this.sort || this.rows.length - start < 2) {
      this.view = null;
      return;
    }
    const { col, dir } = this.sort;
    const body = [];
    for (let i = start; i < this.rows.length; i++) body.push(i);
    body.sort((a, b) => {
      const x = this.rows[a][col] || "", y = this.rows[b][col] || "";
      if (!x || !y) return x ? -1 : y ? 1 : 0;
      return dir * collator.compare(x, y) || a - b;
    });
    this.view = [];
    for (let i = 0; i < start; i++) this.view.push(i);
    this.view.push(...body);
  }

  // 붙여넣기 등으로 파일 끝에 행이 늘면 보기 끝에도 이어 붙임
  syncView() {
    if (!this.view) return;
    for (let i = this.view.length; i < this.rows.length; i++) this.view.push(i);
  }

  // 보이는 순서가 파일 순서와 다른지
  viewReordered() {
    return !!this.view && this.view.some((d, i) => d !== i);
  }

  getCell(r, c) {
    const row = this.rows[this.dataRow(r)];
    return row && row[c] != null ? row[c] : "";
  }

  // 빈 값은 줄 끝을 늘리지 않아서, 열 개수가 들쭉날쭉한 파일도 그대로 저장됨
  setCell(r, c, v) {
    r = this.dataRow(r);
    if (r >= this.rows.length) {
      if (v === "") return;
      while (this.rows.length <= r) this.rows.push([]);
      this.syncView();
    }
    const row = this.rows[r];
    if (c >= row.length) {
      if (v === "") return;
      while (row.length < c) row.push("");
      row.push(v);
    } else row[c] = v;
  }

  firstDataRow() {
    return this.headerMode ? 1 : 0;
  }

  // ── 그리기

  render() {
    if (this.sourceMode) return;
    this.syncView();
    const nR = this.numRows();
    const nC = (this.nCols = this.computeCols());
    const table = this.tableEl;
    table.empty();
    this.cellEls = [];
    this.marked = [];
    this.colHeadEls = [];

    const thead = table.createEl("thead");
    const headTr = thead.createEl("tr");
    if (this.headerMode) {
      this.cellEls[0] = [];
      for (let c = 0; c < nC; c++) this.cellEls[0][c] = this.makeCell(headTr, "th", 0, c);
    } else {
      for (let c = 0; c < nC; c++) {
        const th = headTr.createEl("th", { cls: "csv-editor-colhead" });
        th.createDiv({ cls: "csv-editor-text", text: colName(c) });
        th.dataset.col = String(c);
        this.colHeadEls[c] = th;
      }
    }
    // 정렬한 열 머리글에 방향 표시
    if (this.sort && this.sort.col < nC) {
      const h = this.headEl(this.sort.col);
      h.addClass("is-sorted");
      setIcon(h.createSpan({ cls: "csv-editor-sort-icon" }), this.sort.dir > 0 ? "arrow-up" : "arrow-down");
    }
    const addCol = headTr.createEl("th", { cls: "csv-editor-filler" });
    const addColBtn = addCol.createDiv({ cls: "csv-editor-add-col clickable-icon", attr: { "aria-label": "열 추가" } });
    setIcon(addColBtn, "plus");
    addColBtn.addEventListener("click", () => this.insertCols(this.nCols, 1));

    const tbody = table.createEl("tbody");
    for (let r = this.firstDataRow(); r < nR; r++) {
      const tr = tbody.createEl("tr");
      this.cellEls[r] = [];
      for (let c = 0; c < nC; c++) this.cellEls[r][c] = this.makeCell(tr, "td", r, c);
      tr.createEl("td", { cls: "csv-editor-filler" });
    }

    this.clampSelection();
    this.updateSelection(false);
    this.updateSaveOrder();
    this.refreshSearch();
  }

  makeCell(tr, tag, r, c) {
    const el = tr.createEl(tag, { cls: "csv-editor-cell" });
    el.dataset.r = String(r);
    el.dataset.c = String(c);
    el.createDiv({ cls: "csv-editor-text", text: this.getCell(r, c) });
    return el;
  }

  refreshCell(r, c) {
    const el = this.cellEls[r] && this.cellEls[r][c];
    if (el) el.firstChild.textContent = this.getCell(r, c);
    this.queueSearchRefresh();
  }

  // ── 선택

  range() {
    const a = this.anchor, f = this.focusCell;
    return {
      r1: Math.min(a.r, f.r), r2: Math.max(a.r, f.r),
      c1: Math.min(a.c, f.c), c2: Math.max(a.c, f.c),
    };
  }

  clampSelection() {
    const maxR = this.numRows() - 1, maxC = this.nCols - 1;
    for (const p of [this.anchor, this.focusCell]) {
      p.r = Math.max(0, Math.min(p.r, maxR));
      p.c = Math.max(0, Math.min(p.c, maxC));
    }
  }

  select(r, c, extend) {
    if (extend) this.focusCell = { r, c };
    else {
      this.anchor = { r, c };
      this.focusCell = { r, c };
    }
    this.updateSelection(true);
  }

  selectCols(c, extend) {
    const last = this.numRows() - 1;
    const top = Math.min(this.firstDataRow(), last);
    if (extend) {
      this.anchor = { r: top, c: this.anchor.c };
      this.focusCell = { r: last, c };
    } else {
      this.anchor = { r: top, c };
      this.focusCell = { r: last, c };
    }
    this.updateSelection(false);
  }

  selectAll() {
    this.anchor = { r: 0, c: 0 };
    this.focusCell = { r: this.numRows() - 1, c: this.nCols - 1 };
    this.updateSelection(false);
  }

  inRange(r, c) {
    const g = this.range();
    return r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2;
  }

  move(dr, dc, extend, jump) {
    const base = extend ? this.focusCell : this.anchor;
    const maxR = this.numRows() - 1, maxC = this.nCols - 1;
    let r = jump ? (dr < 0 ? 0 : dr > 0 ? maxR : base.r) : base.r + dr;
    let c = jump ? (dc < 0 ? 0 : dc > 0 ? maxC : base.c) : base.c + dc;
    r = Math.max(0, Math.min(r, maxR));
    c = Math.max(0, Math.min(c, maxC));
    this.select(r, c, extend);
  }

  updateSelection(scroll) {
    this.markSelection();
    this.placeOverlays();
    if (scroll) {
      const el = this.cellEls[this.focusCell.r] && this.cellEls[this.focusCell.r][this.focusCell.c];
      if (el && this.headerMode && this.focusCell.r === 0) {
        // 머리글은 위에 고정돼 늘 보이는데, scrollIntoView 는 scroll-padding-top 때문에
        // 가려졌다고 보고 한 칸씩 위로 스크롤함. 그래서 가로로만 맞춤
        const s = this.scrollEl.getBoundingClientRect();
        const b = el.getBoundingClientRect();
        if (b.left < s.left) this.scrollEl.scrollLeft -= s.left - b.left;
        else if (b.right > s.left + this.scrollEl.clientWidth) this.scrollEl.scrollLeft += b.right - s.left - this.scrollEl.clientWidth;
      } else if (el) el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  rectOf(r, c) {
    const el = this.cellEls[r] && this.cellEls[r][c];
    if (!el) return null;
    const w = this.wrapEl.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return { left: b.left - w.left, top: b.top - w.top, width: b.width, height: b.height };
  }

  // 선택 표시는 셀 자체에 그려서, 스크롤하면 고정된 머리글 아래로 들어가게 함
  markSelection() {
    for (const el of this.marked) el.removeClass("is-selected", "is-active");
    this.marked = [];
    const g = this.range();
    if (g.r1 !== g.r2 || g.c1 !== g.c2) {
      for (let r = g.r1; r <= g.r2; r++) {
        const row = this.cellEls[r];
        if (!row) continue;
        for (let c = g.c1; c <= g.c2; c++) {
          if (!row[c]) continue;
          row[c].addClass("is-selected");
          this.marked.push(row[c]);
        }
      }
    }
    const a = this.cellEls[this.anchor.r] && this.cellEls[this.anchor.r][this.anchor.c];
    if (a) {
      a.addClass("is-active");
      this.marked.push(a);
    }
  }

  // 편집 입력창을 활성 셀 위에 맞춤
  placeOverlays() {
    const a = this.rectOf(this.anchor.r, this.anchor.c);
    if (!a) return;
    const s = this.inputEl.style;
    s.left = a.left + "px";
    s.top = a.top + "px";
    if (this.editing) {
      s.width = Math.max(a.width, 200) + "px";
      s.height = "auto";
      s.height = Math.max(a.height, this.inputEl.scrollHeight) + "px";
    } else {
      s.width = a.width + "px";
      s.height = a.height + "px";
    }
  }

  focusInput() {
    if (!this.sourceMode && this.containerEl.isShown()) this.inputEl.focus({ preventScroll: true });
  }

  // ── 편집

  startEdit(keepValue) {
    if (this.editing || this.sourceMode) return;
    this.editing = true;
    this.editCell = { ...this.anchor };
    this.editOriginal = this.getCell(this.anchor.r, this.anchor.c);
    if (keepValue) this.inputEl.value = this.editOriginal;
    this.inputEl.addClass("is-editing");
    this.contentEl.addClass("is-editing");
    this.placeOverlays();
    if (keepValue) {
      const n = this.inputEl.value.length;
      this.inputEl.setSelectionRange(n, n);
    }
    this.inputEl.focus({ preventScroll: true });
  }

  endEdit() {
    if (!this.editing) return;
    this.editing = false;
    this.composing = false;
    this.inputEl.removeClass("is-editing");
    this.contentEl.removeClass("is-editing");
    this.inputEl.value = "";
    this.placeOverlays();
  }

  commitEdit() {
    if (!this.editing) return;
    const v = this.inputEl.value;
    const { r, c } = this.editCell;
    this.endEdit();
    if (v === this.editOriginal) return;
    this.pushHistory();
    this.setCell(r, c, v);
    this.refreshCell(r, c);
    this.placeOverlays();
    this.requestSave();
  }

  clearRange() {
    const g = this.range();
    let any = false;
    for (let r = g.r1; r <= g.r2 && !any; r++) for (let c = g.c1; c <= g.c2; c++) if (this.getCell(r, c)) any = true;
    if (!any) return;
    this.pushHistory();
    for (let r = g.r1; r <= g.r2; r++) {
      for (let c = g.c1; c <= g.c2; c++) {
        this.setCell(r, c, "");
        this.refreshCell(r, c);
      }
    }
    this.placeOverlays();
    this.requestSave();
  }

  // ── 키보드

  onKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    const k = e.key;
    if (this.colDrag) {
      if (k === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const started = this.colDrag.started;
        this.endColDrag();
        if (started) this.render();
      }
      return;
    }
    if (this.editing) {
      if (k === "Enter" && e.altKey) {
        e.preventDefault();
        this.inputEl.setRangeText("\n", this.inputEl.selectionStart, this.inputEl.selectionEnd, "end");
        this.placeOverlays();
      } else if (k === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.commitEdit();
        this.move(1, 0, false, false);
      } else if (k === "Tab") {
        e.preventDefault();
        this.commitEdit();
        this.move(0, e.shiftKey ? -1 : 1, false, false);
      } else if (k === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.endEdit();
      }
      return;
    }

    const mod = e.metaKey || e.ctrlKey;
    let handled = true;
    if (mod && !e.altKey && k.toLowerCase() === "z") e.shiftKey ? this.redo() : this.undo();
    else if (mod && k.toLowerCase() === "y") this.redo();
    else if (mod && k.toLowerCase() === "a") this.selectAll();
    else if (k === "ArrowUp") this.move(-1, 0, e.shiftKey, mod);
    else if (k === "ArrowDown") this.move(1, 0, e.shiftKey, mod);
    else if (k === "ArrowLeft") this.move(0, -1, e.shiftKey, mod);
    else if (k === "ArrowRight") this.move(0, 1, e.shiftKey, mod);
    else if (k === "Tab") this.move(0, e.shiftKey ? -1 : 1, false, false);
    else if (k === "Enter" || k === "F2") this.startEdit(true);
    else if (k === "Backspace" || k === "Delete") this.clearRange();
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // ── 마우스

  hitTest(target) {
    if (!target || !target.closest) return null;
    const cell = target.closest(".csv-editor-cell");
    if (cell && this.tableEl.contains(cell)) return { r: +cell.dataset.r, c: +cell.dataset.c };
    const col = target.closest(".csv-editor-colhead");
    if (col && this.tableEl.contains(col)) return { col: +col.dataset.col };
    return null;
  }

  onMouseDown(e) {
    if (this.sourceMode || e.target === this.inputEl) return;
    if (e.target.closest && e.target.closest(".csv-editor-add-col, .csv-editor-add-row")) return;
    const hit = this.hitTest(e.target);
    if (!hit) {
      this.commitEdit();
      this.focusInput();
      return;
    }
    if (e.button !== 0 && e.button !== 2) return;
    e.preventDefault();
    this.commitEdit();
    const extend = e.shiftKey && e.button === 0;
    const g = this.range();
    const whole = g.r1 <= this.firstDataRow() && g.r2 === this.numRows() - 1;

    // 머리글: 클릭은 정렬, 끌면 열 옮기기, Shift+클릭·우클릭은 열 선택, 더블클릭은 이름 바꾸기.
    // 이미 고른 여러 열 안을 누르고 끌면 그 열들을 함께 옮김
    const headCol = hit.col != null ? hit.col : this.headerMode && hit.r === 0 ? hit.c : null;
    this.menuHeadCol = e.button === 2 ? headCol : null;
    if (headCol != null && e.button === 0 && !e.shiftKey) {
      const inBlock = whole && g.c1 !== g.c2 && headCol >= g.c1 && headCol <= g.c2;
      this.colDrag = {
        x: e.clientX,
        y: e.clientY,
        c1: inBlock ? g.c1 : headCol,
        c2: inBlock ? g.c2 : headCol,
        started: false,
        onClick: () => this.headerClicked(headCol),
      };
      this.focusInput();
      return;
    }
    if (headCol != null) {
      if (!(e.button === 2 && whole && headCol >= g.c1 && headCol <= g.c2)) this.selectCols(headCol, extend);
      if (e.button === 0) this.dragging = "col";
      this.focusInput();
      return;
    }

    if (hit.col != null) {
      if (!(e.button === 2 && whole && hit.col >= g.c1 && hit.col <= g.c2)) this.selectCols(hit.col, extend);
      if (e.button === 0) this.dragging = "col";
    } else {
      if (!(e.button === 2 && this.inRange(hit.r, hit.c))) this.select(hit.r, hit.c, extend);
      if (e.button === 0) this.dragging = "cell";
    }
    this.focusInput();
  }

  onMouseUp(e) {
    this.dragging = null;
    const d = this.colDrag;
    if (!d) return;
    if (!d.started) {
      this.colDrag = null;
      // 더블클릭의 두 번째 클릭은 정렬로 치지 않음
      if (d.onClick && !(e && e.detail >= 2)) d.onClick();
      return;
    }
    const at = d.at;
    this.endColDrag();
    // at 은 옮길 열을 뺀 나머지 사이에서의 자리라, moveCols 가 받는 원래 기준 열 사이 번호로 바꿈
    if (at !== d.c1) this.moveCols(d.c1, d.c2, at < d.c1 ? at : at + (d.c2 - d.c1 + 1));
    else this.render();
    this.focusInput();
  }

  // ── 열 끌어 옮기기
  // 끄는 동안엔 데이터는 그대로 두고 칸(DOM)만 옮겨 보여 주고, 놓을 때 데이터를 옮김

  headEl(c) {
    return this.headerMode ? this.cellEls[0] && this.cellEls[0][c] : this.colHeadEls[c];
  }

  startColDrag(e) {
    const d = this.colDrag;
    d.started = true;
    d.at = d.c1;
    d.rest = [];
    for (let c = 0; c < this.nCols; c++) if (c < d.c1 || c > d.c2) d.rest.push(c);
    // 열마다 그 열의 칸들(머리글 포함)과, 끌기 시작할 때의 자리·폭
    d.colCells = [];
    d.left = [];
    d.width = [];
    d.shift = [];
    for (let c = 0; c < this.nCols; c++) {
      const h = this.headEl(c);
      d.left.push(h ? h.offsetLeft : 0);
      d.width.push(h ? h.offsetWidth : 0);
      d.shift.push(0);
      const cells = [];
      if (this.colHeadEls[c]) cells.push(this.colHeadEls[c]);
      for (const row of this.cellEls) if (row && row[c]) cells.push(row[c]);
      d.colCells.push(cells);
    }
    d.blockW = 0;
    for (let c = d.c1; c <= d.c2; c++) d.blockW += d.width[c];
    for (let c = d.c1; c <= d.c2; c++) for (const el of d.colCells[c]) el.addClass("is-col-dragging");
    this.contentEl.addClass("is-col-dragging");

    // 고스트: 끄는 열의 머리글을 그대로 본뜬 띠
    const first = this.headEl(d.c1).getBoundingClientRect();
    d.grabX = d.x - first.left;
    const ghost = (d.ghost = this.contentEl.ownerDocument.body.createDiv("csv-editor-col-ghost"));
    for (let c = d.c1; c <= d.c2; c++) {
      ghost.createDiv({ cls: "csv-editor-col-ghost-cell", text: this.headEl(c).textContent }).style.width = d.width[c] + "px";
    }
    ghost.style.left = "0";
    ghost.style.top = first.top + "px";
    ghost.style.height = first.height + "px";
    d.ghostW = ghost.offsetWidth;
    d.lastX = d.x;
    d.dir = e.clientX >= d.x ? 1 : -1;
  }

  // 고스트의 앞쪽 끝(오른쪽으로 끌면 오른쪽 끝)이 옆 열 안으로 1/4 들어가면 그 열이 비켜남.
  // 열의 자리는 지금 비켜나 있는 목표 자리로 셈 (움직이는 중간 자리가 아님)
  colAtX(clientX) {
    const d = this.colDrag;
    // 방향은 4px 넘게 움직였을 때만 바꿔서, 손떨림으로 열이 왔다 갔다 하지 않게 함
    if (Math.abs(clientX - d.lastX) >= 4) {
      d.dir = clientX > d.lastX ? 1 : -1;
      d.lastX = clientX;
    }
    const left = clientX - d.grabX - this.wrapEl.getBoundingClientRect().left;
    const x = d.dir > 0 ? left + d.ghostW : left;
    let at = 0;
    const f = d.dir > 0 ? 0.25 : 0.75;
    for (const c of d.rest) if (d.left[c] + d.shift[c] + d.width[c] * f < x) at++;
    return at;
  }

  // 칸을 옮기지 않고 transform 으로 비켜 보이게만 함. 끼어든 자리 사이의 열은 끄는 열 폭만큼,
  // 끄는 열(빈 칸)은 지나친 열 폭만큼 밀림. CSS transition 이 지금 위치에서 새 목표로 이어 주므로
  // 빠르게 끌어도 열이 처음부터 다시 움직이거나 엉키지 않음
  placeColDrag(at) {
    const d = this.colDrag;
    if (at === d.at) return;
    d.at = at;
    const next = d.shift.slice();
    let passed = 0;
    d.rest.forEach((c, i) => {
      // i: 나머지 열 사이의 순서. 끄는 열 앞(c < c1)은 i === c, 뒤는 i === c - n
      let s = 0;
      if (c < d.c1 && i >= at) {
        s = d.blockW;
        passed -= d.width[c];
      } else if (c > d.c2 && i < at) {
        s = -d.blockW;
        passed += d.width[c];
      }
      next[c] = s;
    });
    for (let c = d.c1; c <= d.c2; c++) next[c] = passed;
    for (let c = 0; c < this.nCols; c++) {
      if (next[c] === d.shift[c]) continue;
      d.shift[c] = next[c];
      const t = next[c] ? `translateX(${next[c]}px)` : "";
      for (const el of d.colCells[c]) el.style.transform = t;
    }
  }

  updateColDrag(e) {
    const d = this.colDrag;
    if (!d.started) {
      if (Math.abs(e.clientX - d.x) < 4 && Math.abs(e.clientY - d.y) < 4) return;
      this.startColDrag(e);
    }
    d.ghost.style.transform = `translate3d(${e.clientX - d.grabX}px, 0, 0)`;

    // 가장자리에 가까우면 옆으로 스크롤
    const s = this.scrollEl.getBoundingClientRect();
    const edge = 40;
    if (e.clientX < s.left + edge) this.scrollEl.scrollLeft -= 20;
    else if (e.clientX > s.right - edge) this.scrollEl.scrollLeft += 20;

    this.placeColDrag(this.colAtX(e.clientX));
  }

  // 끝내기만 함. 화면을 원래대로 돌리거나 옮긴 결과를 그리는 건 부르는 쪽에서 render 로
  endColDrag() {
    const d = this.colDrag;
    if (!d) return;
    if (d.ghost) d.ghost.remove();
    this.contentEl.removeClass("is-col-dragging");
    this.colDrag = null;
  }

  // c1~c2 열을 gap 자리(옮기기 전 기준 열 사이 번호)로 옮김
  moveCols(c1, c2, gap) {
    this.commitEdit();
    this.pushHistory();
    const n = c2 - c1 + 1;
    const at = gap > c2 ? gap - n : gap;
    for (const row of this.rows) {
      const len = row.length;
      while (row.length < Math.max(c2 + 1, gap)) row.push("");
      row.splice(at, 0, ...row.splice(c1, n));
      // 원래 없던 끝쪽 빈 칸은 다시 덜어내서 저장 모양을 바꾸지 않음
      while (row.length > len && row[row.length - 1] === "") row.pop();
    }
    if (this.sort) {
      const order = [];
      for (let c = 0; c < Math.max(this.nCols, gap); c++) order.push(c);
      order.splice(at, 0, ...order.splice(c1, n));
      this.sort.col = order.indexOf(this.sort.col);
    }
    const last = this.numRows() - 1;
    this.anchor = { r: Math.min(this.firstDataRow(), last), c: at };
    this.focusCell = { r: last, c: at + n - 1 };
    this.render(); // 놓은 자리는 이미 보이므로 스크롤하지 않음
    this.requestSave();
  }

  onMouseMove(e) {
    if (this.colDrag) {
      this.updateColDrag(e);
      return;
    }
    if (!this.dragging) return;
    const hit = this.hitTest(e.target);
    if (!hit) return;
    if (this.dragging === "cell" && hit.r != null) {
      if (hit.r !== this.focusCell.r || hit.c !== this.focusCell.c) this.select(hit.r, hit.c, true);
    } else if (this.dragging === "col") {
      const c = hit.col != null ? hit.col : this.headerMode && hit.r === 0 ? hit.c : null;
      if (c != null && c !== this.focusCell.c) this.selectCols(c, true);
    }
  }

  onDblClick(e) {
    window.clearTimeout(this.sortTimer);
    const hit = this.hitTest(e.target);
    if (hit && hit.r != null) {
      this.select(hit.r, hit.c, false);
      this.startEdit(true);
    }
  }

  onContextMenu(e) {
    if (this.sourceMode || !this.hitTest(e.target)) return;
    e.preventDefault();
    this.showMenu(e);
  }

  showMenu(e) {
    const g = this.range();
    const nr = g.r2 - g.r1 + 1, nc = g.c2 - g.c1 + 1;
    const menu = new Menu();
    const add = (title, icon, fn) => menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(fn));
    const onlyHeader = this.headerMode && g.r2 === 0;
    if (!onlyHeader) {
      add("위에 행 삽입", "arrow-up-to-line", () => this.insertRows(Math.max(g.r1, this.firstDataRow()), nr));
      add("아래에 행 삽입", "arrow-down-to-line", () => this.insertRows(g.r2 + 1, nr));
    }
    add("왼쪽에 열 삽입", "arrow-left-to-line", () => this.insertCols(g.c1, nc));
    add("오른쪽에 열 삽입", "arrow-right-to-line", () => this.insertCols(g.c2 + 1, nc));
    const hc = this.menuHeadCol;
    if (hc != null && this.headerMode) {
      add("이름 바꾸기", "pencil", () => {
        this.select(0, hc, false);
        this.startEdit(true);
      });
    }
    menu.addSeparator();
    const sc = hc != null ? hc : this.anchor.c;
    const name = this.headerMode ? `'${this.getCell(0, sc) || colName(sc)}' ` : "";
    add(`${name}오름차순 정렬`, "arrow-up-narrow-wide", () => this.setSort(sc, 1));
    add(`${name}내림차순 정렬`, "arrow-down-wide-narrow", () => this.setSort(sc, -1));
    if (this.sort) add("정렬 해제", "x", () => this.setSort(null));
    if (this.viewReordered()) add("이 정렬 순서로 파일에 저장", "save", () => this.applySortToFile());
    menu.addSeparator();
    add("복사", "copy", () => navigator.clipboard.writeText(this.rangeText()));
    add("내용 지우기", "eraser", () => this.clearRange());
    menu.addSeparator();
    if (!onlyHeader) {
      menu.addItem((i) =>
        i.setTitle(nr > 1 ? `행 ${nr}개 삭제` : "행 삭제").setIcon("trash-2").setWarning(true)
          .onClick(() => this.deleteRows(g.r1, g.r2))
      );
    }
    menu.addItem((i) =>
      i.setTitle(nc > 1 ? `열 ${nc}개 삭제` : "열 삭제").setIcon("trash-2").setWarning(true)
        .onClick(() => this.deleteCols(g.c1, g.c2))
    );
    menu.onHide(() => this.focusInput());
    menu.showAtMouseEvent(e);
  }

  // ── 클립보드 (스프레드시트와 주고받기 쉽게 탭 구분)

  rangeText() {
    const g = this.range();
    if (g.r1 === g.r2 && g.c1 === g.c2) return this.getCell(g.r1, g.c1);
    const lines = [];
    for (let r = g.r1; r <= g.r2; r++) {
      const cells = [];
      for (let c = g.c1; c <= g.c2; c++) cells.push(quoteField(this.getCell(r, c), "\t"));
      lines.push(cells.join("\t"));
    }
    return lines.join("\n");
  }

  onCopy(e, cut) {
    if (this.editing) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", this.rangeText());
    if (cut) this.clearRange();
  }

  onPaste(e) {
    if (this.editing) return;
    e.preventDefault();
    const text = e.clipboardData && e.clipboardData.getData("text/plain");
    if (!text) return;
    const block = /[\t\n\r]/.test(text) ? parseCsv(text, "\t") : [[text]];
    if (!block.length) return;
    this.pushHistory();
    const g = this.range();
    const single = block.length === 1 && block[0].length === 1;
    if (single && (g.r1 !== g.r2 || g.c1 !== g.c2)) {
      for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) this.setCell(r, c, block[0][0]);
    } else {
      const { r: r0, c: c0 } = this.anchor;
      let w = 1;
      block.forEach((row, i) => {
        w = Math.max(w, row.length);
        row.forEach((v, j) => this.setCell(r0 + i, c0 + j, v));
      });
      this.anchor = { r: r0, c: c0 };
      this.focusCell = { r: r0 + block.length - 1, c: c0 + w - 1 };
    }
    this.render();
    this.requestSave();
  }

  // ── 행·열 바꾸기

  insertRows(at, n) {
    this.pushHistory();
    const fresh = Array.from({ length: n }, () => new Array(this.nCols).fill(""));
    if (this.view) {
      // 정렬 중엔 파일 끝에 붙이고, 보기에서만 그 자리에 끼워 넣음
      const first = this.rows.length;
      this.rows.push(...fresh);
      this.view.splice(at, 0, ...fresh.map((_, i) => first + i));
    } else {
      while (this.rows.length < at) this.rows.push(new Array(this.nCols).fill(""));
      this.rows.splice(at, 0, ...fresh);
    }
    this.anchor = { r: at, c: this.anchor.c };
    this.focusCell = { r: at + n - 1, c: this.anchor.c };
    this.render();
    this.requestSave();
  }

  appendRow() {
    this.commitEdit();
    const at = Math.max(this.rows.length, this.firstDataRow());
    this.insertRows(at, 1);
    this.select(at, 0, false);
    this.focusInput();
  }

  deleteRows(r1, r2) {
    this.pushHistory();
    if (this.view) {
      const gone = new Set(this.view.slice(r1, r2 + 1));
      const map = [];
      let k = 0;
      this.rows = this.rows.filter((row, i) => {
        if (gone.has(i)) return false;
        map[i] = k++;
        return true;
      });
      this.view = this.view.filter((i) => !gone.has(i)).map((i) => map[i]);
    } else this.rows.splice(r1, r2 - r1 + 1);
    this.focusCell = { ...this.anchor };
    this.render();
    this.requestSave();
  }

  insertCols(at, n) {
    this.commitEdit();
    this.pushHistory();
    if (!this.rows.length) this.rows.push([]);
    for (const row of this.rows) {
      while (row.length < at) row.push("");
      row.splice(at, 0, ...new Array(n).fill(""));
    }
    if (this.sort && this.sort.col >= at) this.sort.col += n;
    this.anchor = { r: this.anchor.r, c: at };
    this.focusCell = { r: this.anchor.r, c: at + n - 1 };
    this.render();
    this.requestSave();
    this.updateSelection(true);
    this.focusInput();
  }

  deleteCols(c1, c2) {
    this.pushHistory();
    for (const row of this.rows) if (c1 < row.length) row.splice(c1, c2 - c1 + 1);
    if (this.sort) {
      if (this.sort.col > c2) this.sort.col -= c2 - c1 + 1;
      else if (this.sort.col >= c1) {
        this.sort = null; // 정렬한 열이 지워지면 파일 순서로
        this.view = null;
      }
    }
    this.focusCell = { ...this.anchor };
    this.render();
    this.requestSave();
  }

  // ── 보기 정렬 (파일은 그대로)

  // 머리글 클릭: 오름차순 → 내림차순 → 해제. 머리글 모드에선 더블클릭(이름 바꾸기)과 구분하려고 잠깐 기다림
  headerClicked(c) {
    window.clearTimeout(this.sortTimer);
    const toggle = () => {
      const s = this.sort;
      if (!s || s.col !== c) this.setSort(c, 1);
      else if (s.dir > 0) this.setSort(c, -1);
      else this.setSort(null);
    };
    if (this.headerMode) this.sortTimer = window.setTimeout(toggle, 220);
    else toggle();
  }

  setSort(c, dir) {
    this.commitEdit();
    this.sort = c == null ? null : { col: c, dir };
    this.buildView();
    this.render();
    this.focusInput();
  }

  // 지금 보이는 순서를 파일 행 순서로 저장
  applySortToFile() {
    if (!this.view) return;
    this.commitEdit();
    this.pushHistory();
    this.rows = this.view.map((i) => this.rows[i]);
    this.view = null;
    this.buildView(); // 이미 정렬된 순서라 표시만 남음
    this.render();
    this.requestSave();
  }

  // ── 되돌리기

  snapshot() {
    return {
      rows: this.rows.map((r) => r.slice()),
      anchor: { ...this.anchor },
      focus: { ...this.focusCell },
      sort: this.sort && { ...this.sort },
      view: this.view && this.view.slice(),
    };
  }

  pushHistory() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  restore(s) {
    this.rows = s.rows;
    this.sort = s.sort;
    this.view = s.view;
    this.anchor = s.anchor;
    this.focusCell = s.focus;
    this.render();
    this.updateSelection(true);
    this.requestSave();
  }

  undo() {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.snapshot());
    this.restore(s);
  }

  redo() {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.snapshot());
    this.restore(s);
  }

  // ── 찾기 (Cmd+F)
  // Obsidian 의 '현재 파일에서 찾기' 명령은 활성 뷰에 showSearch 가 있으면 그걸 부름.
  // 그래서 사용자가 바꾼 단축키도 그대로 따라감. 모양·키는 마크다운 편집기의 찾기 막대와 같게 맞춤

  showSearch() {
    if (this.sourceMode) return;
    if (!this.search) this.buildSearch();
    const s = this.search;
    // 셀을 고치는 중에 고른 글자가 있으면 그걸로 찾음
    const inp = this.inputEl;
    const picked = this.editing && inp.selectionStart !== inp.selectionEnd ? inp.value.slice(inp.selectionStart, inp.selectionEnd) : "";
    this.commitEdit();
    if (!s.open) {
      s.open = true;
      this.contentEl.prepend(this.searchEl);
      this.setSearchScope(true);
    }
    if (picked && !picked.includes("\n")) s.input.value = picked;
    s.input.focus();
    s.input.select();
    this.onSearchInput();
  }

  buildSearch() {
    const container = (this.searchEl = createDiv("document-search-container"));
    const bar = container.createDiv("document-search");
    const box = bar.createDiv("search-input-container document-search-input");
    const input = box.createEl("input", { type: "text", attr: { placeholder: "찾기…", spellcheck: "false" } });
    const countEl = box.createDiv("document-search-count");
    const buttons = bar.createDiv("document-search-buttons");
    const button = (icon, tip, fn) => {
      const b = buttons.createEl("button", { cls: "clickable-icon document-search-button" });
      setIcon(b, icon);
      if (setTooltip) setTooltip(b, tip, { placement: "top" });
      else b.setAttr("aria-label", tip);
      b.addEventListener("mousedown", (e) => e.preventDefault()); // 찾기 칸의 포커스를 뺏지 않음
      b.addEventListener("click", (e) => {
        e.preventDefault();
        fn();
      });
      return b;
    };
    button("arrow-up", "이전\nShift+F3", () => this.findStep(-1));
    button("arrow-down", "다음\nF3", () => this.findStep(1));
    const close = bar.createDiv("clickable-icon document-search-close-button");
    setIcon(close, "x");
    if (setTooltip) setTooltip(close, "찾기 닫기", { placement: "top" });
    close.addEventListener("click", (e) => {
      e.preventDefault();
      this.hideSearch(true);
    });

    this.registerDomEvent(input, "input", () => this.onSearchInput());
    this.registerDomEvent(input, "keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        this.findStep(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.hideSearch(true);
      }
    });

    // 찾기 막대가 열린 동안만 켜지는 단축키. 표에 포커스가 있어도 동작함
    const scope = new Scope(this.app.scope);
    const next = () => (this.findStep(1), false);
    const prev = () => (this.findStep(-1), false);
    scope.register([], "F3", next);
    scope.register(["Mod"], "G", next);
    scope.register(["Shift"], "F3", prev);
    scope.register(["Mod", "Shift"], "G", prev);
    scope.register([], "Escape", (e) => {
      // 셀을 고치던 중이면 Esc 는 편집 취소에만 씀
      if (e.defaultPrevented || this.editing) return true;
      this.hideSearch(true);
      return false;
    });

    this.search = { open: false, input, countEl, scope, scopeOn: false, matches: [], idx: -1, ranges: [], timer: 0 };
  }

  setSearchScope(on) {
    const s = this.search;
    if (!s) return;
    on = on && s.open;
    if (on === s.scopeOn) return;
    s.scopeOn = on;
    if (on) this.app.keymap.pushScope(s.scope);
    else this.app.keymap.popScope(s.scope);
  }

  hideSearch(focus) {
    const s = this.search;
    if (!s || !s.open) return;
    s.open = false;
    this.searchEl.detach();
    s.input.value = "";
    s.input.removeClass("mod-no-match");
    s.matches = [];
    s.idx = -1;
    this.clearSearchHighlights();
    this.setSearchScope(false);
    if (focus) this.focusInput();
  }

  // 대소문자 구분 없이, 보이는 순서(행 → 열)대로. 한 칸에 여러 번 나오면 각각 셈
  findMatches(q) {
    const out = [];
    if (!q) return out;
    const nR = this.numRows();
    for (let r = 0; r < nR; r++) {
      for (let c = 0; c < this.nCols; c++) {
        const text = this.getCell(r, c);
        if (!text) continue;
        const low = text.toLowerCase();
        for (let i = low.indexOf(q); i !== -1; i = low.indexOf(q, i + q.length)) {
          out.push({ r, c, start: i, end: Math.min(i + q.length, text.length) });
        }
      }
    }
    return out;
  }

  // 활성 셀부터(그 칸 포함) 처음 나오는 결과
  matchFrom(r, c, start) {
    const m = this.search.matches;
    for (let i = 0; i < m.length; i++) {
      const x = m[i];
      if (x.r > r || (x.r === r && (x.c > c || (x.c === c && x.start >= start)))) return i;
    }
    return m.length ? 0 : -1;
  }

  onSearchInput() {
    const s = this.search;
    const q = s.input.value.toLowerCase();
    s.matches = this.findMatches(q);
    s.input.toggleClass("mod-no-match", !!q && !s.matches.length);
    s.idx = -1;
    if (s.matches.length) this.selectMatch(this.matchFrom(this.anchor.r, this.anchor.c, 0));
    else {
      this.paintSearch();
      this.updateSearchCount();
    }
  }

  findStep(d) {
    const s = this.search;
    if (!s || !s.open || !s.matches.length) return;
    this.commitEdit();
    let i = s.idx;
    if (i < 0) i = d > 0 ? this.matchFrom(this.anchor.r, this.anchor.c, 0) : this.matchFrom(this.anchor.r, this.anchor.c, 0) - 1;
    else i += d;
    this.selectMatch(i);
  }

  selectMatch(i) {
    const s = this.search;
    const n = s.matches.length;
    if (!n) return;
    s.idx = ((i % n) + n) % n;
    const m = s.matches[s.idx];
    this.anchor = { r: m.r, c: m.c };
    this.focusCell = { r: m.r, c: m.c };
    this.updateSelection(false);
    this.centerCell(m.r, m.c);
    this.paintSearch();
    this.updateSearchCount();
  }

  // 셀을 스크롤 영역 가운데로. 위에 고정된 머리글 높이는 빼고 남은 영역의 가운데에 맞춤.
  // 머리글 행은 늘 보이므로 가로로만 맞춤
  centerCell(r, c) {
    const el = this.cellEls[r] && this.cellEls[r][c];
    if (!el) return;
    const sc = this.scrollEl;
    const s = sc.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    sc.scrollLeft += b.left + b.width / 2 - (s.left + sc.clientWidth / 2);
    if (this.headerMode && r === 0) return;
    const head = this.tableEl.tHead;
    const headH = head ? head.offsetHeight : 0;
    sc.scrollTop += b.top + b.height / 2 - (s.top + headH + (sc.clientHeight - headH) / 2);
  }

  updateSearchCount() {
    const s = this.search;
    s.countEl.toggle(!!s.input.value);
    s.countEl.setText(`${s.idx + 1} / ${s.matches.length}`);
  }

  // 표를 다시 그리거나 값이 바뀌면 결과를 다시 셈. 지금 결과 자리는 그대로 두고 선택은 옮기지 않음
  refreshSearch() {
    const s = this.search;
    if (!s || !s.open) return;
    window.cancelAnimationFrame(s.timer);
    const cur = s.matches[s.idx];
    s.matches = this.findMatches(s.input.value.toLowerCase());
    s.input.toggleClass("mod-no-match", !!s.input.value && !s.matches.length);
    if (!cur || !s.matches.length) s.idx = -1;
    else {
      const same = s.matches.findIndex((x) => x.r === cur.r && x.c === cur.c && x.start === cur.start);
      s.idx = same !== -1 ? same : -1;
    }
    this.paintSearch();
    this.updateSearchCount();
  }

  queueSearchRefresh() {
    const s = this.search;
    if (!s || !s.open) return;
    window.cancelAnimationFrame(s.timer);
    s.timer = window.requestAnimationFrame(() => this.refreshSearch());
  }

  // 글자 위에만 칠함 (CSS Custom Highlight). 셀 DOM 은 건드리지 않음.
  // 하이라이트는 창마다 하나를 여러 CSV 화면이 같이 쓰므로, 내가 넣은 범위만 넣고 뺌
  searchHighlights() {
    const win = this.contentEl.ownerDocument.defaultView;
    const reg = win.CSS && win.CSS.highlights;
    if (!reg || !win.Highlight) return null;
    for (const name of ["csv-editor-search", "csv-editor-search-current"]) if (!reg.has(name)) reg.set(name, new win.Highlight());
    return { all: reg.get("csv-editor-search"), cur: reg.get("csv-editor-search-current") };
  }

  clearSearchHighlights() {
    const s = this.search;
    if (!s || !s.ranges.length) return;
    const h = this.searchHighlights();
    if (h) for (const r of s.ranges) {
      h.all.delete(r);
      h.cur.delete(r);
    }
    s.ranges = [];
  }

  paintSearch() {
    this.clearSearchHighlights();
    const s = this.search;
    const h = this.searchHighlights();
    if (!h) return;
    const doc = this.contentEl.ownerDocument;
    s.matches.forEach((m, i) => {
      const el = this.cellEls[m.r] && this.cellEls[m.r][m.c];
      const node = el && el.firstChild && el.firstChild.firstChild;
      if (!node || node.nodeType !== 3 || m.end > node.length) return;
      const range = doc.createRange();
      range.setStart(node, m.start);
      range.setEnd(node, m.end);
      (i === s.idx ? h.cur : h.all).add(range);
      s.ranges.push(range);
    });
  }

  // ── 보기 전환

  toggleHeader() {
    this.commitEdit();
    this.headerMode = !this.headerMode;
    if (this.file) this.plugin.setHeader(this.file.path, this.headerMode);
    this.updateActions();
    this.buildView();
    this.render();
    this.focusInput();
  }

  toggleSource() {
    this.commitEdit();
    if (!this.sourceMode) {
      this.hideSearch(false);
      this.sourceMode = true;
      this.sourceEl.value = this.serialize();
      this.scrollEl.hide();
      this.sourceEl.show();
      this.sourceEl.focus();
    } else {
      const text = this.sourceEl.value;
      if (text !== this.serialize()) {
        this.pushHistory();
        const bom = this.bom;
        this.loadText(text);
        this.bom = bom;
        this.buildView();
      }
      this.sourceMode = false;
      this.sourceEl.hide();
      this.scrollEl.show();
      this.render();
      this.focusInput();
    }
    this.updateActions();
  }
}

// ─────────────────────────────── 플러그인

module.exports = class CsvEditorPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.headerFiles = Object.assign({}, this.settings.headerFiles);

    try {
      this.registerView(VIEW_TYPE, (leaf) => new CsvView(leaf, this));
      this.registerExtensions(EXTENSIONS, VIEW_TYPE);
    } catch (err) {
      console.error("[csv-editor]", err);
      new Notice("CSV Editor: 다른 플러그인이 이미 CSV 파일을 맡고 있습니다. 예전 CSV 플러그인을 끄고 이 플러그인을 다시 켜 주세요.", 10000);
      return;
    }

    this.addCommand({
      id: "new-csv",
      name: "새 CSV 파일",
      callback: () => {
        const active = this.app.workspace.getActiveFile();
        this.createCsv(active ? active.parent : this.app.vault.getRoot());
      },
    });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFolder)) return;
        menu.addItem((i) => i.setSection("action-primary").setTitle("새 CSV 파일").setIcon("table").onClick(() => this.createCsv(file)));
      })
    );

    // 머리글 설정은 파일 경로로 기억하므로 이름 바꾸기·삭제를 따라감
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        const map = this.settings.headerFiles;
        if (oldPath in map) {
          map[file.path] = map[oldPath];
          delete map[oldPath];
          this.saveData(this.settings);
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file.path in this.settings.headerFiles) {
          delete this.settings.headerFiles[file.path];
          this.saveData(this.settings);
        }
      })
    );

    this.addSettingTab(new CsvEditorSettingTab(this.app, this));
  }

  getHeader(path) {
    const map = this.settings.headerFiles;
    return path in map ? map[path] : this.settings.headerByDefault;
  }

  setHeader(path, value) {
    if (value === this.settings.headerByDefault) delete this.settings.headerFiles[path];
    else this.settings.headerFiles[path] = value;
    this.saveData(this.settings);
  }

  async createCsv(folder) {
    const base = !folder || folder.isRoot() ? "" : folder.path + "/";
    let path;
    for (let i = 1; ; i++) {
      path = normalizePath(`${base}제목 없음${i > 1 ? " " + i : ""}.csv`);
      if (!this.app.vault.getAbstractFileByPath(path)) break;
    }
    const file = await this.app.vault.create(path, "이름,값\n,\n");
    await this.app.workspace.getLeaf(false).openFile(file);
  }
};

class CsvEditorSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName("첫 행을 머리글로 보기")
      .setDesc("새로 여는 CSV 파일의 기본값입니다. 파일마다 화면 오른쪽 위의 머리글 버튼으로 바꿀 수 있고, 바꾼 값은 파일별로 기억합니다.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.headerByDefault).onChange(async (v) => {
          this.plugin.settings.headerByDefault = v;
          await this.plugin.saveData(this.plugin.settings);
        })
      );
  }
}

module.exports.parseCsv = parseCsv;
module.exports.serializeCsv = serializeCsv;
module.exports.detectDelimiter = detectDelimiter;

const { Plugin, Modal, Menu, setIcon } = require("obsidian");

// ─────────────────────────────── 상수
const PALETTE = ["#e5484d", "#3b82f6", "#30a46c", "#f5a524", "#8e4ec6", "#12a594", "#e93d82", "#f76b15"];
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const DOW_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const ALL = "__all__";

// ─────────────────────────────── 날짜 유틸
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

// ─────────────────────────────── 파싱
// 지원 형식 (섞어 써도 됨)
//   운동하기: 2026-01-02, 2026-01-04
//   운동하기 #e5484d:
//     2026-01: 2, 4, 10-12
//     2026-02: 1
//   week-start: 일
const HABIT_RE = /^([^:]+?)(?:\s+(#[0-9a-fA-F]{3,8}))?\s*:\s*(.*)$/;
const MONTH_RE = /^\s*(\d{4})-(\d{1,2})\s*:\s*(.*)$/;
const FULL_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

function parseDays(text, y, m, out) {
  for (const tok of text.split(/[\s,]+/)) {
    if (!tok) continue;
    const r = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(tok);
    if (r) {
      const a = +r[1], b = r[2] ? +r[2] : a;
      for (let d = Math.min(a, b); d <= Math.max(a, b); d++) if (validDate(y, m, d)) out.add(keyOf(y, m, d));
      continue;
    }
    const f = FULL_RE.exec(tok);
    if (f && validDate(+f[1], +f[2] - 1, +f[3])) out.add(keyOf(+f[1], +f[2] - 1, +f[3]));
  }
}

function parseDates(text, out) {
  // "2026-01: 2, 4; 2026-02: 1" 처럼 한 줄에 월 묶음을 여러 개 써도 됨
  for (const seg of text.split(";")) {
    const mm = MONTH_RE.exec(seg);
    if (mm) parseDays(mm[3], +mm[1], +mm[2] - 1, out);
    else parseDays(seg, NaN, NaN, out); // 전체 날짜만 인식
  }
}

function parseSource(source) {
  const data = { habits: [], weekStart: 1, weekStartRaw: null };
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
    if (cur && (MONTH_RE.test(line) || /^\s+/.test(line))) {
      parseDates(line, cur.dates);
      continue;
    }
    const h = HABIT_RE.exec(line.trim());
    if (!h) continue;
    cur = { name: h[1].trim(), color: h[2] || null, dates: new Set() };
    data.habits.push(cur);
    parseDates(h[3], cur.dates);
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
  for (const h of data.habits) {
    out.push(`${h.name}${h.color ? " " + h.color : ""}:`);
    const byMonth = new Map();
    for (const k of [...h.dates].sort()) {
      const ym = k.slice(0, 7);
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      byMonth.get(ym).push(+k.slice(8));
    }
    for (const [ym, days] of byMonth) out.push(`  ${ym}: ${days.join(", ")}`);
  }
  return out.join("\n");
}

// ─────────────────────────────── 열린 팝오버 (한 번에 하나)
let pop = null;
function closePopover() {
  pop?.close();
}

// ─────────────────────────────── 블록 상태 (다시 그려져도 월/필터 유지)
const viewState = new Map(); // `${path}:${lineStart}` → { y, m, filter }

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
  // 라이브 프리뷰에서 클릭 시 소스 편집으로 전환되지 않도록
  root.addEventListener("mousedown", (e) => e.stopPropagation());
  root.addEventListener("click", (e) => e.stopPropagation());

  const editable = !!info;

  const save = async () => {
    const sec = ctx.getSectionInfo(el);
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
      lines.splice(sec.lineStart + 1, end - sec.lineStart - 1, ...(body ? body.split("\n") : []));
      return lines.join("\n");
    });
  };

  const toggle = (h, k) => {
    h.dates.has(k) ? h.dates.delete(k) : h.dates.add(k);
    draw();
    save();
  };

  function draw() {
    root.empty();
    const { y, m } = state;
    const single = state.filter === ALL ? null : data.habits.find((h) => h.name === state.filter);
    const ymPrefix = `${y}-${pad(m + 1)}-`;
    const monthCount = (h) => [...h.dates].filter((k) => k.startsWith(ymPrefix)).length;

    // ── 헤더
    const head = root.createDiv({ cls: "habit-cal-head" });
    const nav = head.createDiv({ cls: "habit-cal-nav" });
    const btn = (icon, label, fn) => {
      const b = nav.createEl("button", { cls: "habit-cal-btn clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.addEventListener("click", fn);
    };
    btn("chevron-left", "이전 달", () => {
      state.m--;
      if (state.m < 0) (state.m = 11), state.y--;
      draw();
    });
    nav.createSpan({ cls: "habit-cal-title", text: `${y}년 ${m + 1}월` });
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

    const right = head.createDiv({ cls: "habit-cal-right" });
    // 보기 선택: native select 대신 테마 버튼 + Obsidian 메뉴 (버튼 스타일을 [+ 새 습관]과 똑같이 테마에 맡김)
    const filterBtn = right.createEl("button", { cls: "habit-cal-filter" });
    filterBtn.createSpan({ cls: "habit-cal-filter-label", text: single ? single.name : "전체보기" });
    setIcon(filterBtn.createSpan({ cls: "habit-cal-filter-icon" }), "chevron-down");
    filterBtn.addEventListener("click", (e) => {
      const menu = new Menu();
      const pick = (v) => {
        state.filter = v;
        draw();
      };
      menu.addItem((i) => i.setTitle("전체보기").setChecked(state.filter === ALL).onClick(() => pick(ALL)));
      if (data.habits.length) menu.addSeparator();
      for (const h of data.habits) {
        menu.addItem((i) => i.setTitle(h.name).setChecked(state.filter === h.name).onClick(() => pick(h.name)));
      }
      const r = filterBtn.getBoundingClientRect();
      menu.showAtPosition({ x: r.left, y: r.bottom + 4 });
    });
    if (editable) {
      const add = right.createEl("button", { cls: "habit-cal-add", text: "+ 새 습관" });
      add.addEventListener("click", () =>
        new HabitModal(
          plugin.app,
          { title: "새 습관", okText: "추가", color: suggestColor(data), existing: data.habits.map((h) => h.name) },
          (name, color) => {
            data.habits.push({ name, color, dates: new Set() });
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

    // ── 범례 (전체보기) / 통계 (단일 습관)
    if (!single) {
      const lg = root.createDiv({ cls: "habit-cal-legend" });
      for (const h of data.habits) {
        const it = lg.createSpan({ cls: "habit-cal-legend-item" });
        editOnClick(it, h);
        it.createSpan({ cls: "habit-cal-dot" }).style.background = h.dot;
        it.createSpan({ text: h.name });
        it.createSpan({ cls: "habit-cal-legend-count", text: String(monthCount(h)) });
      }
    } else {
      const st = root.createDiv({ cls: "habit-cal-legend" });
      const it = st.createSpan({ cls: "habit-cal-legend-item" });
      editOnClick(it, single);
      it.createSpan({ cls: "habit-cal-dot" }).style.background = single.dot;
      it.createSpan({ text: `이번 달 ${monthCount(single)}일` });
      st.createSpan({ cls: "habit-cal-legend-item", text: `연속 ${streak(single)}일` });
      st.createSpan({ cls: "habit-cal-legend-item", text: `누적 ${single.dates.size}일` });
    }

    // ── 달력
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

      if (single) {
        if (single.dates.has(k)) cell.addClass("is-done");
      } else {
        const dots = cell.createDiv({ cls: "habit-cal-dots" });
        for (const h of data.habits) {
          if (!h.dates.has(k)) continue;
          const dot = dots.createSpan({ cls: "habit-cal-dot", attr: { "aria-label": h.name } });
          dot.style.background = h.dot;
        }
      }

      if (!editable) continue;
      cell.addClass("is-clickable");
      if (pop && pop.key === k && pop.owner === root) cell.addClass("is-active");
      cell.addEventListener("click", () => {
        if (single) return toggle(single, k);
        const wasOpen = pop && pop.key === k && pop.owner === root;
        closePopover();
        if (!wasOpen) openPopover(cell, k, `${m + 1}월 ${d}일`);
      });
    }
  }

  // 여러 습관 체크 팝오버: 체크할 때마다 달력에 바로 반영, 닫을 때 한 번만 저장
  function openPopover(cell, k, label) {
    let changed = false;
    const el = document.body.createDiv({ cls: "habit-cal-pop" });
    el.addEventListener("mousedown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => e.stopPropagation());

    const head = el.createDiv({ cls: "habit-cal-pop-head" });
    head.createSpan({ cls: "habit-cal-pop-title", text: label });
    const x = head.createEl("button", { cls: "habit-cal-pop-close clickable-icon", attr: { "aria-label": "닫기" } });
    setIcon(x, "x");
    x.addEventListener("click", () => closePopover());

    const list = el.createDiv({ cls: "habit-cal-pop-list" });
    for (const h of data.habits) {
      const row = list.createDiv({ cls: "habit-cal-pop-item", attr: { role: "checkbox", tabindex: "0" } });
      row.style.setProperty("--habit-cal-color", h.dot);
      row.createSpan({ cls: "habit-cal-check" });
      row.createSpan({ cls: "habit-cal-pop-name", text: h.name });
      const sync = () => {
        const on = h.dates.has(k);
        row.toggleClass("is-checked", on);
        row.setAttribute("aria-checked", String(on));
      };
      sync();
      const flip = () => {
        h.dates.has(k) ? h.dates.delete(k) : h.dates.add(k);
        changed = true;
        sync();
        draw(); // 달력 점 즉시 갱신 (팝오버는 body에 있어 유지됨)
      };
      row.addEventListener("click", flip);
      row.addEventListener("keydown", (e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          flip();
        }
      });
    }

    // 위치: 칸 아래, 화면 밖이면 위로 / 좌우는 화면 안으로
    const r = cell.getBoundingClientRect();
    const pw = el.offsetWidth, ph = el.offsetHeight;
    let left = Math.min(Math.max(8, r.left + r.width / 2 - pw / 2), window.innerWidth - pw - 8);
    let top = r.bottom + 6;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;

    const onDown = (e) => {
      if (el.contains(e.target)) return;
      // 같은 날짜를 다시 누르면 클릭 핸들러가 닫음 (여기서 닫으면 다시 열려버림)
      if (root.contains(e.target) && e.target.closest?.(".habit-cal-cell.is-active")) return;
      closePopover();
    };
    const onKey = (e) => {
      if (e.key === "Escape") closePopover();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("touchstart", onDown, true);
    document.addEventListener("keydown", onKey, true);

    pop = {
      key: k,
      owner: root,
      close: () => {
        document.removeEventListener("mousedown", onDown, true);
        document.removeEventListener("touchstart", onDown, true);
        document.removeEventListener("keydown", onKey, true);
        el.remove();
        pop = null;
        draw();
        if (changed) save();
      },
    };
    draw(); // 선택된 칸 강조
  }

  // 범례 항목 클릭 → 이름·색상 수정
  function editOnClick(it, h) {
    if (!editable) return;
    it.addClass("is-editable");
    it.setAttribute("aria-label", "클릭해서 이름·색상 수정");
    it.addEventListener("click", () => {
      new HabitModal(
        plugin.app,
        {
          title: "습관 수정",
          okText: "저장",
          name: h.name,
          color: h.dot, // 자동 색이었어도 지금 보이는 색을 선택해 둠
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
        (name, color) => {
          if (state.filter === h.name) state.filter = name;
          h.name = name;
          h.color = color;
          recolor(data);
          draw();
          save();
        }
      ).open();
    });
  }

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

  draw();
}

// ─────────────────────────────── 습관 추가·수정 다이얼로그 (이름 + 색상)
// opts: { title, okText, name?, color(선택된 색), existing[], count?, onDelete? }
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
      if (/^\d{4}-\d{1,2}$/.test(name) || /^week-start$/i.test(name)) return (err.textContent = "쓸 수 없는 이름이에요.");
      if (o.existing.includes(name)) return (err.textContent = "이미 있는 습관이에요.");
      this.close();
      this.onSubmit(name, color);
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
  }
};

// 테스트용
module.exports.parseSource = parseSource;
module.exports.serialize = serialize;

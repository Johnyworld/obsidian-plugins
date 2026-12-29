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

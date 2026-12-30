// dates.js 와 month-picker.js 를 씀. 모양은 date-picker.css
// ─────────────────────────────── 날짜 선택기: 한 달 달력. 제목을 누르면 월 선택기로 바뀌고, 월을 고르면 돌아옴
const WEEK_DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const monthNum = (key) => +key.slice(0, 4) * 12 + +key.slice(5, 7) - 1;
const inRange = (key) => /^[1-9]\d{3}-/.test(key); // 1000년 ~ 9999년
const shiftDay = (key, by) => {
  const [y, m, d] = key.split("-").map(Number);
  return dateKey(new Date(y, m - 1, d + by));
};
// 같은 날짜로 by 달 옮김. 그 달에 없는 날(31일 등)이면 마지막 날로
const shiftMonth = (key, by) => {
  const [y, m, d] = key.split("-").map(Number);
  return dateKey(new Date(y, m - 1 + by, Math.min(d, new Date(y, m + by, 0).getDate())));
};

// opts: { label, value(지금 날짜 "2026-12-01", 없으면 null), cursor?(처음 보여줄 날짜), weekStart, owner?, app?, clear?(지우기 버튼의 글. 누르면 onPick("")), onPick }
function openDatePicker(anchor, opts) {
  const today = todayKey();
  let cursor = opts.cursor ?? opts.value; // 방향키로 움직이는 자리

  const { head, grid, foot, nav, close, place } = openGridPicker(anchor, {
    label: opts.label,
    owner: opts.owner,
    app: opts.app,
    cls: "is-days",
    keys: { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, PageUp: "prev", PageDown: "next" },
    onMove: (by) => move(by === "prev" ? shiftMonth(cursor, -1) : by === "next" ? shiftMonth(cursor, 1) : shiftDay(cursor, by), true),
  });
  const pick = (key) => {
    close(true);
    opts.onPick(key);
  };
  nav("chevron-left", "이전 달", () => move(shiftMonth(cursor, -1)));
  const title = head.createEl("button", { cls: "rotein-picker-year", attr: { type: "button" } });
  title.addEventListener("click", () => {
    const month = monthNum(cursor);
    openMonthPicker(anchor, {
      label: "월",
      value: month,
      owner: opts.owner,
      app: opts.app,
      onPick: (m) => openDatePicker(anchor, { ...opts, cursor: shiftMonth(cursor, m - month) }),
    });
  });
  nav("chevron-right", "다음 달", () => move(shiftMonth(cursor, 1)));

  function draw(focus) {
    const [y, m] = cursor.split("-").map(Number);
    title.setText(`${y}년 ${m}월`);
    title.setAttribute("aria-label", `${y}년 ${m}월, 월 선택`);
    grid.empty();
    for (let i = 0; i < 7; i++) {
      const dow = (opts.weekStart + i) % 7;
      grid.createDiv({ cls: `rotein-picker-dow dow-${dow}`, text: WEEK_DAYS[dow] });
    }
    const lead = (new Date(y, m - 1, 1).getDay() - opts.weekStart + 7) % 7;
    // 늘 여섯 주. 빈칸은 앞뒤 달의 날짜로 채움 (고를 수 있음)
    for (let i = 0; i < 42; i++) {
      const date = new Date(y, m - 1, 1 - lead + i);
      const key = dateKey(date);
      if (!inRange(key)) {
        grid.createDiv();
        continue;
      }
      const [dow, month, d] = [date.getDay(), date.getMonth() + 1, date.getDate()];
      const b = grid.createEl("button", {
        cls: `dow-${dow}`,
        text: String(d),
        attr: { type: "button", "aria-label": `${date.getFullYear()}년 ${month}월 ${d}일 (${WEEK_DAYS[dow]})`, "aria-pressed": String(key === opts.value), tabindex: key === cursor ? "0" : "-1" },
      });
      b.toggleClass("is-outside", month !== m);
      b.toggleClass("is-selected", key === opts.value);
      b.toggleClass("is-current", key === today);
      b.addEventListener("click", () => pick(key));
      if (focus && key === cursor) b.focus({ preventScroll: true });
    }
  }
  function move(to, focus) {
    if (inRange(to)) cursor = to;
    draw(focus);
  }

  if (opts.clear && opts.value) foot.createEl("button", { text: opts.clear, attr: { type: "button" } }).addEventListener("click", () => pick(""));
  if (opts.value !== today) foot.createEl("button", { text: "오늘", attr: { type: "button" } }).addEventListener("click", () => pick(today));
  move(cursor);
  place();
  move(cursor, true);
}

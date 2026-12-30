const { Plugin, MarkdownRenderChild, Keymap, Platform, debounce, setIcon } = require("obsidian");

// ─────────────────────────────── 분류
// 데이터는 .base 파일이 아니라 폴더 안 노트의 속성(Status, Completed, Read Date …)에서 읽음
const CATEGORIES = [
  {
    key: "book", name: "독서", folder: "area/book", unit: "권",
    nowLabel: "읽고 있는 책", ongoingLabel: "틈틈이 읽는 책", pendingLabel: "읽다가 멈춘 책", doneLabel: "읽은 책", dateProp: "Completed",
    meta: ["Author", "Platform"],
  },
  {
    key: "watch", name: "영화·드라마", folder: "area/watch", unit: "편",
    nowLabel: "보고 있는 작품", ongoingLabel: "틈틈이 보는 작품", pendingLabel: "보다가 멈춘 작품", doneLabel: "본 작품", dateProp: "Completed",
    meta: ["Platform"],
  },
  {
    // 성경은 Status 가 없고, 읽을 때마다 Read Date 목록에 날짜가 하나씩 늘어남
    key: "bible", name: "성경", folder: "area/bible", unit: "권",
    nowLabel: "읽고 있는 성경", ongoingLabel: "틈틈이 읽는 성경", pendingLabel: "읽다가 멈춘 성경", doneLabel: "읽은 성경", dateProp: "Read Date",
    lastLabel: "최근 읽은 성경", repeats: true, meta: ["Bible Category"],
  },
  {
    key: "game", name: "게임", folder: "area/game", unit: "개",
    nowLabel: "하고 있는 게임", ongoingLabel: "틈틈이 하는 게임", pendingLabel: "포기한 게임", doneLabel: "클리어한 게임", dateProp: "Completed",
    meta: ["Platform", "Rate"],
  },
];
const NAME_ALIAS = {
  독서: "book", 책: "book", book: "book",
  영화: "watch", 드라마: "watch", "영화·드라마": "watch", "영화 드라마": "watch", watch: "watch",
  성경: "bible", bible: "bible",
  게임: "game", game: "game",
};
const RECENT = "recent";

// ─────────────────────────────── 날짜 유틸 (모두 "YYYY-MM-DD" 문자열로 비교)
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (dt) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
const shortDate = (k) => `${+k.slice(5, 7)}월 ${+k.slice(8)}일`;

// "2025-08-06", "2025. 8. 6.", "2025. 8. 6" → "2025-08-06"
function parseDate(value) {
  const m = /^\s*(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/.exec(String(value ?? ""));
  if (!m) return null;
  const dt = new Date(+m[1], +m[2] - 1, +m[3]);
  return dt.getMonth() === +m[2] - 1 && dt.getDate() === +m[3] ? keyOf(dt) : null;
}

// 1년 전 같은 날의 다음 날 (2/29 는 3/1)
function yearBefore(key) {
  if (key.endsWith("-02-29")) return `${+key.slice(0, 4) - 1}-03-01`;
  return keyOf(new Date(+key.slice(0, 4) - 1, +key.slice(5, 7) - 1, +key.slice(8) + 1));
}
function dayBefore(key) {
  return keyOf(new Date(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8) - 1));
}

// 양 끝을 포함하는 기간
function rangeOf(period, today) {
  if (period !== RECENT) {
    return {
      from: `${period}-01-01`, to: `${period}-12-31`, title: `${period}년`,
      prev: { from: `${period - 1}-01-01`, to: `${period - 1}-12-31`, title: `${period - 1}년` },
    };
  }
  const from = yearBefore(today);
  const prevTo = dayBefore(from);
  return { from, to: today, title: "최근 1년", prev: { from: yearBefore(prevTo), to: prevTo, title: "그 전 1년" } };
}

function monthsOf(range) {
  const out = [];
  let y = +range.from.slice(0, 4), m = +range.from.slice(5, 7);
  for (;;) {
    const k = `${y}-${pad(m)}`;
    if (k > range.to.slice(0, 7)) return out;
    out.push(k);
    if (++m > 12) { m = 1; y++; }
  }
}

// ─────────────────────────────── 블록 파싱
//   period: 2026            ← 처음 보여줄 기간 (없으면 최근 1년)
//   show: 독서, 게임         ← 보여줄 분류 (없으면 전부)
//   독서: area/book         ← 폴더 바꾸기
function parseSource(source) {
  const cfg = { period: RECENT, categories: CATEGORIES, errors: [] };
  const folders = {};
  let show = null;
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("//")) continue;
    const m = /^([^:]+?)\s*:\s*(.+)$/.exec(line);
    const key = m?.[1].toLowerCase();
    const value = m?.[2].trim();
    if (key === "period" || key === "기간") {
      const year = /^(\d{4})년?$/.exec(value);
      if (year) cfg.period = +year[1];
      else if (!/^(recent|최근|최근 1년)$/i.test(value)) cfg.errors.push(line);
    } else if (key === "show" || key === "표시") {
      const names = value.split(",").map((s) => s.trim()).filter(Boolean);
      const keys = names.map((s) => NAME_ALIAS[s.toLowerCase()]);
      if (keys.length && keys.every(Boolean)) show = keys;
      else cfg.errors.push(line);
    } else if (key && Object.hasOwn(NAME_ALIAS, key)) {
      folders[NAME_ALIAS[key]] = value.replace(/^\/+|\/+$/g, "");
    } else cfg.errors.push(line);
  }
  cfg.categories = CATEGORIES.filter((c) => !show || show.includes(c.key)).map((c) => ({
    ...c, folder: folders[c.key] || c.folder,
  }));
  return cfg;
}

// ─────────────────────────────── 데이터
const listOf = (v) => (Array.isArray(v) ? v : [v]).filter((x) => x != null && String(x).trim() !== "").map(String);

function readItem(cat, file, fm) {
  return {
    path: file.path,
    title: file.basename,
    status: listOf(fm.Status)[0]?.trim().toLowerCase() ?? "",
    dates: [...new Set(listOf(fm[cat.dateProp]).map(parseDate).filter(Boolean))].sort(),
    meta: cat.meta.map((p) => listOf(fm[p]).join(", ")).filter(Boolean).join(" · "),
    chapters: parseInt(listOf(fm["Chapters Count"])[0], 10) || 0,
  };
}

function collect(app, categories) {
  const files = app.vault.getMarkdownFiles();
  return categories.map((cat) => {
    const items = files
      .filter((f) => f.path.startsWith(cat.folder + "/"))
      .map((f) => readItem(cat, f, app.metadataCache.getFileCache(f)?.frontmatter ?? {}))
      .sort((a, b) => a.title.localeCompare(b.title, "ko"));
    // 완료 기록. 성경은 읽은 날짜마다 하나, 나머지는 Status 가 Done 인 것만
    const records = [];
    for (const item of items) {
      if (!cat.repeats && item.status !== "done") continue;
      for (const date of item.dates) records.push({ cat, item, date });
    }
    return {
      cat, items, records,
      now: items.filter((i) => i.status === "in progress"),
      ongoing: items.filter((i) => i.status === "ongoing"),
      pending: items.filter((i) => i.status === "pending"),
    };
  });
}

const within = (records, r) => records.filter((x) => x.date >= r.from && x.date <= r.to);

// ─────────────────────────────── 화면
class DashboardBlock extends MarkdownRenderChild {
  constructor(el, app, source, sourcePath) {
    super(el);
    this.app = app;
    this.sourcePath = sourcePath;
    this.cfg = parseSource(source);
    this.period = this.cfg.period;
    this.only = null; // 누른 분류만 보기
    this.signature = null;
    this.tab = "now"; // now | paused
    this.popover = null; // 열린 달 목록
  }

  onload() {
    this.root = this.containerEl.createDiv({ cls: "rdash" });
    this.refresh();
    const later = debounce(() => this.refresh(), 300, true);
    const { vault, metadataCache } = this.app;
    const mine = (path) => this.cfg.categories.some((c) => path.startsWith(c.folder + "/"));
    this.registerEvent(metadataCache.on("changed", (f) => mine(f.path) && later()));
    this.registerEvent(metadataCache.on("resolved", later)); // 앱을 막 켜서 색인이 덜 끝났을 때
    this.registerEvent(vault.on("delete", later));
    this.registerEvent(vault.on("rename", later));
    this.register(() => later.cancel());
    this.register(() => this.popover?.close());
  }

  // 보여줄 내용이 그대로면 다시 그리지 않음
  refresh() {
    const today = keyOf(new Date());
    const data = collect(this.app, this.cfg.categories);
    const signature = JSON.stringify([today, data.map((d) => d.items)]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.today = today;
    this.data = data;
    this.draw();
  }

  draw() {
    this.popover?.close();
    const focused = this.root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const old = this.root.querySelector(".rdash-list");
    const scrolled = old && { key: old.dataset.list, top: old.scrollTop };
    this.root.empty();
    this.drawNow();
    this.drawPeriod();
    // 같은 목록을 다시 그렸으면 보던 자리로
    const list = this.root.querySelector(".rdash-list");
    if (list && scrolled?.key === list.dataset.list) list.scrollTop = scrolled.top;
    for (const line of this.cfg.errors) this.root.createDiv({ cls: "rdash-error", text: `알 수 없는 설정: ${line}` });
    if (focused) this.root.querySelector(`[data-key="${focused}"]`)?.focus();
  }

  link(parent, path, text, cls = "") {
    const a = parent.createEl("a", { cls: `rdash-link ${cls}`, text, href: path });
    // Obsidian 기본 링크 처리와 겹쳐 두 번 열리지 않도록 여기서 끝냄
    const open = (e) => {
      if (e.type === "auxclick" && e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      this.app.workspace.openLinkText(path, this.sourcePath, Keymap.isModEvent(e));
    };
    a.addEventListener("click", open);
    a.addEventListener("auxclick", open);
    return a;
  }

  // 진행중 / 멈춤 탭: 기간 선택과 상관없이 항상 현재 상태
  drawNow() {
    const sec = this.root.createDiv({ cls: "rdash-now" });
    const tabs = sec.createDiv({ cls: "rdash-tabs", attr: { role: "tablist" } });
    for (const [key, text] of [["now", "진행중"], ["paused", "멈춤"]]) {
      const on = this.tab === key;
      const tab = tabs.createEl("button", {
        cls: "rdash-title rdash-tab", text,
        attr: { type: "button", role: "tab", "aria-selected": String(on), tabindex: on ? "0" : "-1", "data-key": `tab-${key}` },
      });
      const pick = (next) => {
        if (this.tab === next) return;
        this.tab = next;
        this.draw();
      };
      tab.addEventListener("click", () => pick(key));
      tab.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        pick(key === "now" ? "paused" : "now");
        this.root.querySelector('.rdash-tab[aria-selected="true"]').focus();
      });
    }
    const panel = sec.createDiv({ attr: { role: "tabpanel" } });
    let rows = 0;
    const row = (cat, label, items, detail, cls = "") => {
      if (!items.length) return;
      rows++;
      const r = panel.createDiv({ cls: `rdash-now-row ${cls}` });
      const head = r.createDiv({ cls: "rdash-now-label" });
      head.createSpan({ cls: `rdash-dot is-${cat.key}` });
      head.createSpan({ text: label });
      const list = r.createDiv({ cls: "rdash-now-items" });
      for (const item of items) {
        const it = list.createDiv({ cls: "rdash-now-item" });
        this.link(it, item.path, item.title);
        const text = detail(item);
        if (text) it.createSpan({ cls: "rdash-meta", text });
      }
    };
    if (this.tab === "paused") {
      for (const { cat, pending } of this.data) row(cat, cat.pendingLabel, pending, () => "", "is-compact is-paused");
      if (!rows) panel.createDiv({ cls: "rdash-empty", text: "멈춘 것이 없습니다." });
      return;
    }
    for (const { cat, now, records } of this.data) {
      row(cat, cat.nowLabel, now, (i) => i.meta);
      if (cat.lastLabel && !now.length && records.length) {
        const last = records.reduce((a, b) => (b.date > a.date ? b : a)).date;
        const items = records.filter((r) => r.date === last).map((r) => r.item);
        const year = last.slice(0, 4) === this.today.slice(0, 4) ? "" : `${last.slice(0, 4)}년 `;
        row(cat, cat.lastLabel, items, () => year + shortDate(last));
      }
    }
    // Ongoing: 끝이 따로 없는 것 (문명, 림월드 …)
    for (const { cat, ongoing } of this.data) row(cat, cat.ongoingLabel, ongoing, () => "", "is-compact");
    if (!rows) panel.createDiv({ cls: "rdash-empty", text: "진행중인 것이 없습니다." });
  }

  drawPeriod() {
    const range = rangeOf(this.period, this.today);
    const all = this.data.flatMap((d) => d.records);
    const thisYear = +this.today.slice(0, 4);

    const head = this.root.createDiv({ cls: "rdash-head" });
    head.createDiv({ cls: "rdash-title", text: `${range.title} 기록` });
    const select = head.createEl("select", { cls: "dropdown", attr: { "aria-label": "기간", "data-key": "period" } });
    select.createEl("option", { text: "최근 1년", value: RECENT });
    const years = all.map((r) => +r.date.slice(0, 4)).concat(thisYear);
    if (this.period !== RECENT) years.push(this.period);
    if (this.cfg.period !== RECENT) years.push(this.cfg.period);
    for (let y = Math.max(...years); y >= Math.min(...years); y--) {
      select.createEl("option", { text: `${y}년`, value: String(y) });
    }
    select.value = String(this.period);
    select.addEventListener("change", () => {
      this.period = select.value === RECENT ? RECENT : +select.value;
      this.draw();
    });

    const tiles = this.root.createDiv({ cls: "rdash-tiles" });
    for (const { cat, records } of this.data) {
      const cur = within(records, range);
      const tile = tiles.createEl("button", {
        cls: "rdash-tile",
        attr: { type: "button", "data-key": cat.key, "aria-pressed": String(this.only === cat.key) },
      });
      const label = tile.createDiv({ cls: "rdash-tile-label" });
      label.createSpan({ cls: `rdash-dot is-${cat.key}` });
      label.createSpan({ text: cat.doneLabel });
      const value = tile.createDiv({ cls: "rdash-tile-value", text: String(cur.length) });
      value.createSpan({ text: cat.unit });
      const subs = [`${range.prev.title} ${within(records, range.prev).length}${cat.unit}`];
      const chapters = cur.reduce((n, r) => n + r.item.chapters, 0);
      if (chapters) subs.unshift(`${chapters}장`);
      tile.createDiv({ cls: "rdash-tile-sub", text: subs.join(" · ") });
      tile.addEventListener("click", () => {
        this.only = this.only === cat.key ? null : cat.key;
        this.draw();
      });
    }

    const shown = within(all, range).filter((r) => !this.only || r.cat.key === this.only);
    if (!shown.length) {
      this.root.createDiv({ cls: "rdash-empty", text: "이 기간에 완료한 기록이 없습니다." });
    } else if (this.only) {
      this.drawList(shown);
    } else {
      this.drawChart(shown, range);
    }
  }

  // 완료한 것 한 줄 (달 목록과 분류 목록이 같이 씀)
  drawItem(parent, { cat, item, date }) {
    const row = this.link(parent, item.path, "", "rdash-pop-item");
    row.createSpan({ cls: "rdash-day", text: `${+date.slice(8)}일` });
    row.createSpan({ cls: `rdash-dot is-${cat.key}` });
    const body = row.createSpan({ cls: "rdash-pop-body" });
    body.createSpan({ cls: "rdash-pop-name", text: item.title });
    if (item.meta) body.createSpan({ cls: "rdash-meta", text: item.meta });
    return row;
  }

  // 분류 하나만 볼 때: 막대 대신 최근 것부터 달별 목록
  drawList(records) {
    const list = this.root.createDiv({ cls: "rdash-list rdash-pop-list", attr: { "data-list": `${this.period}-${this.only}` } });
    const sorted = [...records].sort((a, b) => b.date.localeCompare(a.date) || a.item.title.localeCompare(b.item.title, "ko"));
    let month = null;
    for (const r of sorted) {
      const m = r.date.slice(0, 7);
      if (m !== month) list.createDiv({ cls: "rdash-list-month", text: `${m.slice(0, 4)}년 ${+m.slice(5)}월` });
      month = m;
      this.drawItem(list, r);
    }
  }

  drawChart(records, range) {
    const months = monthsOf(range);
    const byMonth = new Map(months.map((m) => [m, []]));
    for (const r of records) byMonth.get(r.date.slice(0, 7)).push(r);
    const max = Math.max(...[...byMonth.values()].map((l) => l.length));
    const chart = this.root.createDiv({ cls: "rdash-chart" });
    months.forEach((m, i) => {
      const list = byMonth.get(m);
      const counts = this.data
        .map(({ cat }) => ({ cat, n: list.filter((r) => r.cat.key === cat.key).length }))
        .filter((c) => c.n);
      const desc = counts.map((c) => `${c.cat.name} ${c.n}${c.cat.unit}`).join(", ") || "기록 없음";
      const label = `${m.slice(0, 4)}년 ${+m.slice(5)}월: ${desc}`;
      const col = list.length
        ? chart.createEl("button", {
            cls: "rdash-col",
            attr: { type: "button", "aria-label": label, "aria-haspopup": "dialog", "aria-expanded": "false", "data-key": m },
          })
        : chart.createDiv({ cls: "rdash-col", attr: { role: "img", "aria-label": label } });
      if (list.length) {
        col.addEventListener("click", () => {
          const same = this.popover?.col === col;
          this.popover?.close();
          if (!same) this.openMonth(col, m, list);
        });
      }
      const plot = col.createDiv({ cls: "rdash-plot" });
      if (list.length) {
        plot.createDiv({ cls: "rdash-count", text: String(list.length) });
        const bar = plot.createDiv({ cls: "rdash-bar" });
        bar.style.setProperty("--h", String(list.length / max));
        // 먼저 오는 분류가 바닥에 (CSS 에서 아래부터 쌓음)
        for (const c of counts) bar.createDiv({ cls: `rdash-seg is-${c.cat.key}` }).style.flexGrow = String(c.n);
      }
      col.createDiv({ cls: "rdash-month", text: String(+m.slice(5)) });
      // 연도가 걸쳐 있을 때만 첫 칸과 1월 아래에 연도 표시
      if (months[0].slice(0, 4) !== months.at(-1).slice(0, 4)) {
        const mark = i === 0 || m.endsWith("-01");
        col.createDiv({ cls: "rdash-year", text: mark ? `’${m.slice(2, 4)}` : "" });
      }
    });
  }

  // 누른 달의 목록. 폰에서는 화면 아래에서 올라오는 시트로
  openMonth(col, month, records) {
    const doc = this.root.ownerDocument;
    const win = doc.defaultView;
    const sheet = Platform.isPhone || win.innerWidth <= 480;
    const title = `${month.slice(0, 4)}년 ${+month.slice(5)}월`;
    const backdrop = sheet ? doc.body.createDiv({ cls: "rdash-backdrop" }) : null;
    const el = doc.body.createDiv({
      cls: `rdash-pop ${sheet ? "is-sheet" : ""}`,
      attr: { role: "dialog", "aria-label": `${title} 목록`, tabindex: "-1" },
    });

    const head = el.createDiv({ cls: "rdash-pop-head" });
    head.createSpan({ cls: "rdash-pop-title", text: title });
    const summary = this.data
      .map(({ cat }) => ({ cat, n: records.filter((x) => x.cat.key === cat.key).length }))
      .filter((c) => c.n)
      .map((c) => `${c.cat.name} ${c.n}${c.cat.unit}`);
    head.createSpan({ cls: "rdash-meta", text: summary.join(" · ") });
    const x = head.createEl("button", {
      cls: "rdash-pop-close clickable-icon", attr: { type: "button", "aria-label": "닫기" },
    });
    setIcon(x, "x");
    x.addEventListener("click", () => close(true));

    const list = el.createDiv({ cls: "rdash-pop-list" });
    const sorted = [...records].sort((a, b) => a.date.localeCompare(b.date) || a.item.title.localeCompare(b.item.title, "ko"));
    for (const r of sorted) this.drawItem(list, r).addEventListener("click", () => close());

    if (!sheet) {
      // 막대 아래, 자리가 없으면 위로. 좌우는 화면 안으로
      const c = col.getBoundingClientRect();
      const w = el.offsetWidth, h = el.offsetHeight;
      const left = Math.min(Math.max(8, c.left + c.width / 2 - w / 2), win.innerWidth - w - 8);
      const top = c.bottom + 6 + h > win.innerHeight - 8 ? Math.max(8, c.top - h - 6) : c.bottom + 6;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    }

    const onDown = (e) => {
      // 같은 막대를 다시 누르면 막대의 클릭 처리가 닫음
      if (!el.contains(e.target) && !col.contains(e.target)) close();
    };
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    const onScroll = (e) => {
      if (!el.contains(e.target)) close();
    };
    const close = (refocus = false) => {
      if (this.popover?.el !== el) return;
      this.popover = null;
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("keydown", onKey, true);
      doc.removeEventListener("scroll", onScroll, true);
      win.removeEventListener("resize", onResize);
      el.remove();
      backdrop?.remove();
      col.removeClass("is-active");
      col.setAttribute("aria-expanded", "false");
      if (refocus) col.focus({ preventScroll: true });
    };
    const onResize = () => close();
    doc.addEventListener("keydown", onKey, true);
    // 시트는 배경을 click 으로 닫음 (누르는 순간 닫으면 뒤에 있는 것이 눌림)
    if (sheet) backdrop.addEventListener("click", () => close());
    else {
      doc.addEventListener("pointerdown", onDown, true);
      doc.addEventListener("scroll", onScroll, true);
      win.addEventListener("resize", onResize);
    }
    this.popover = { el, col, close };
    col.addClass("is-active");
    col.setAttribute("aria-expanded", "true");
    el.focus({ preventScroll: true });
  }
}

module.exports = class DashboardPlugin extends Plugin {
  onload() {
    this.registerMarkdownCodeBlockProcessor("dashboard", (source, el, ctx) => {
      ctx.addChild(new DashboardBlock(el, this.app, source, ctx.sourcePath));
    });
  }
};

// 테스트용
Object.assign(module.exports, { parseSource, parseDate, rangeOf, monthsOf, collect, within, DashboardBlock });

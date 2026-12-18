const { Plugin, PluginSettingTab, Setting, TFile, setIcon, Platform } = require("obsidian");
const { EditorView } = require("@codemirror/view");

const DEFAULT_SETTINGS = {
  weekStart: 1, // 0=일 ... 6=토
  defaultPeriod: "month", // week | month | quarter | year
  defaultStep: "day", // day | week | month
  showLine: true,
  showMin: false,
  showValue: true,
  showMax: false,
};
let settings = { ...DEFAULT_SETTINGS };
let plugin = null;

const WRAP_CLS = "goal-meter";
const BAR_CLS = "goal-meter-bar";

// ─────────────────────────────── 라벨
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const DOW_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DOW_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const PERIOD_LABELS = { week: "주간", month: "월간", quarter: "분기", year: "연간" };
const STEP_LABELS = {
  day: "일 단위 (오늘까지)",
  week: "주 단위 (이번 주 마지막 날까지)",
  month: "월 단위 (이번 달 말일까지)",
};
const STEP_SHORT = { day: "일 단위", week: "주 단위", month: "월 단위" };
const LABEL_LABELS = {
  lvr: "최소 · 현재 · 최대",
  lv: "최소 · 현재",
  vr: "현재 · 최대",
  lr: "최소 · 최대",
  l: "최소",
  v: "현재",
  r: "최대",
  off: "숨김",
};
// "rl", "rvl" 등 순서가 섞여도 l → v → r 로 정리
const labelKey = (s) => (s == null ? s : ["l", "v", "r"].filter((c) => s.includes(c)).join("") || "off");

// 기간별로 쓸 수 있는 진행 단위
const STEPS_BY_PERIOD = {
  week: ["day"],
  month: ["day", "week"],
  quarter: ["day", "week", "month"],
  year: ["day", "week", "month"],
};
function validStep(period, step) {
  const allowed = STEPS_BY_PERIOD[period] || STEPS_BY_PERIOD.month;
  return allowed.includes(step) ? step : "day";
}

// ─────────────────────────────── 날짜 유틸
function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}
function parseDate(s) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec((s || "").trim());
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return isNaN(d) ? null : d;
}
function parseWeekStart(s) {
  if (s == null) return null;
  return DOW[String(s).trim().toLowerCase()] ?? null;
}
// "weekdays" | "weekends" | "mon,wed,fri" | "월,수,금" → Set(요일)
function parseDays(s) {
  if (!s) return null;
  const v = s.trim().toLowerCase();
  if (v === "weekdays" || v === "평일") return new Set([1, 2, 3, 4, 5]);
  if (v === "weekends" || v === "주말") return new Set([0, 6]);
  const set = new Set(v.split(/[\s,]+/).map((x) => DOW[x]).filter((x) => x != null));
  return set.size ? set : null;
}

// 기준일 d가 속한 기간 [시작, 끝]
function periodOf(period, d, weekStart) {
  const y = d.getFullYear(), m = d.getMonth();
  switch (period) {
    case "week": {
      const s = addDays(d, -((d.getDay() - weekStart + 7) % 7));
      return [s, addDays(s, 6)];
    }
    case "quarter": {
      const q = Math.floor(m / 3) * 3;
      return [new Date(y, q, 1), new Date(y, q + 3, 0)];
    }
    case "year":
      return [new Date(y, 0, 1), new Date(y, 11, 31)];
    default:
      return [new Date(y, m, 1), new Date(y, m + 1, 0)];
  }
}

// 시작~끝 사이(양 끝 포함)에서 실행 요일 수
function countDays(from, to, days) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (!days || days.has(d.getDay())) n++;
  return n;
}

// ─────────────────────────────── 페이지 설정 (```goal-meter 블록)
const PAGE_KEYS = ["week-start", "period", "pace", "line", "label"];
const BLOCK_RE = /^```goal-meter[^\S\n]*\n([\s\S]*?)^```/m;
const BLOCK_START_RE = /^```goal-meter\s*$/;

function parseBlock(body) {
  const cfg = {};
  for (const raw of body.split("\n")) {
    const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(raw.replace(/#.*$/, ""));
    if (m && PAGE_KEYS.includes(m[1]) && m[2]) cfg[m[1]] = m[2].toLowerCase();
  }
  return cfg;
}
function serializeBlock(cfg) {
  return PAGE_KEYS.filter((k) => cfg[k]).map((k) => `${k}: ${cfg[k]}`).join("\n");
}

const pageConfigs = new Map(); // path → cfg
const loading = new Set();

async function loadPageConfig(path) {
  try {
    const f = plugin.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return pageConfigs.set(path, {});
    const m = BLOCK_RE.exec(await plugin.app.vault.cachedRead(f));
    pageConfigs.set(path, m ? parseBlock(m[1]) : {});
  } catch (e) {
    pageConfigs.set(path, {});
  }
}

function pageConfigFor(path) {
  if (!path) return {};
  if (pageConfigs.has(path)) return pageConfigs.get(path);
  if (!loading.has(path)) {
    loading.add(path);
    loadPageConfig(path).finally(() => {
      loading.delete(path);
      updateAll();
    });
  }
  return {};
}

// meter가 속한 노트 경로 — 임베드는 원본 노트 기준
function resolvePath(el) {
  if (!el) return null;
  const embed = el.closest(".internal-embed[src]");
  if (embed) {
    const host = resolvePath(embed.parentElement);
    const link = (embed.getAttribute("src") || "").split("#")[0];
    if (!link) return host;
    const dest = plugin.app.metadataCache.getFirstLinkpathDest(link, host || "");
    return dest ? dest.path : null;
  }
  let path = null;
  plugin.app.workspace.iterateAllLeaves((leaf) => {
    if (!path && leaf.view?.file && leaf.view.containerEl?.contains(el)) path = leaf.view.file.path;
  });
  return path;
}

// ─────────────────────────────── 옵션 결정: attribute → 페이지 블록 → 전역 설정
const blank = (v) => (v == null || v === "" ? undefined : v);

function getOpts(meter) {
  const ds = meter.dataset;
  const page = pageConfigFor(resolvePath(meter));
  const period = blank(ds.period) ?? page.period ?? settings.defaultPeriod;
  const lineV = blank(ds.line) ?? page.line;
  const labelV = blank(ds.label) ?? page.label;
  return {
    period,
    weekStart: parseWeekStart(blank(ds.weekStart) ?? page["week-start"]) ?? settings.weekStart,
    step: validStep(period, blank(ds.pace) ?? page.pace ?? settings.defaultStep),
    days: parseDays(ds.days),
    start: parseDate(ds.start),
    end: parseDate(ds.end),
    showLine: lineV != null ? lineV !== "off" : settings.showLine,
    showMin: labelV != null ? labelV.includes("l") : settings.showMin,
    showMax: labelV != null ? labelV.includes("r") : settings.showMax,
    showValue: labelV != null ? labelV.includes("v") : settings.showValue,
  };
}

// ─────────────────────────────── 목표 선 위치(%) — 각 날짜의 23:59:59 기준
function linePercent(o) {
  const today = startOfDay(new Date());

  // 기간: data-start / data-end 우선, 비어 있는 쪽은 기준 기간으로 채움
  let s = o.start;
  let e = o.end;
  if (s && e && s > e) s = e = null;
  if (s && !e) e = periodOf(o.period, s, o.weekStart)[1];
  else if (!s && e) s = periodOf(o.period, e, o.weekStart)[0];
  else if (!s && !e) [s, e] = periodOf(o.period, today, o.weekStart);

  // 체크포인트: 오늘 / 이번 주 마지막 날 / 이번 달 말일 (기간 끝을 넘지 않음)
  let c = today;
  if (o.step === "week") c = addDays(today, 6 - ((today.getDay() - o.weekStart + 7) % 7));
  if (o.step === "month") c = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  if (c > e) c = e;

  const total = countDays(s, e, o.days);
  if (!total) return 0;
  const done = c < s ? 0 : countDays(s, c, o.days);
  return (done / total) * 100;
}

// meter 진척도(%)
function meterPercent(meter) {
  const min = Number(meter.getAttribute("min") ?? 0);
  const max = Number(meter.getAttribute("max") ?? 1);
  const value = Number(meter.getAttribute("value") ?? 0);
  if (max === min) return 0;
  return ((value - min) / (max - min)) * 100;
}

// 출발선~목표 선 구간 대비 달성률로 단계 판정
const LEVELS = ["pace-red", "pace-orange", "pace-yellow", "pace-green"];
function paceLevel(ratio) {
  if (ratio < 0.25) return "pace-red";
  if (ratio < 0.5) return "pace-orange";
  if (ratio < 0.75) return "pace-yellow";
  return "pace-green";
}

// ─────────────────────────────── 렌더링
function update(wrap) {
  const meter = wrap.querySelector("meter");
  if (!meter) return;
  const o = getOpts(meter);

  // 목표 선
  const line = linePercent(o);
  wrap.style.setProperty("--goal-meter-today", `${line}%`);
  wrap.classList.toggle("no-line", !o.showLine);

  // 바 색상
  const ratio = line > 0 ? meterPercent(meter) / line : 1;
  const level = paceLevel(ratio);
  LEVELS.forEach((c) => wrap.classList.toggle(c, c === level));

  // min / max 숫자
  const minEl = wrap.querySelector(".goal-meter-min");
  const maxEl = wrap.querySelector(".goal-meter-max");
  minEl.textContent = meter.getAttribute("min") ?? "0";
  maxEl.textContent = meter.getAttribute("max") ?? "1";
  minEl.toggle(o.showMin);
  maxEl.toggle(o.showMax);
  // 목표 선이 가리키는 목표값 (우측 끝, 옅게)
  let tgtEl = wrap.querySelector(".goal-meter-target");
  if (!tgtEl) tgtEl = wrap.querySelector(`.${BAR_CLS}`)?.createSpan({ cls: "goal-meter-target" });
  if (tgtEl) {
    const mn = Number(meter.getAttribute("min") ?? 0);
    const mx = Number(meter.getAttribute("max") ?? 1);
    tgtEl.textContent = String(Math.ceil(Math.round((mn + ((mx - mn) * line) / 100) * 1e6) / 1e6));
    tgtEl.toggle(o.showLine);
  }
  const valEl = wrap.querySelector(".goal-meter-value");
  if (valEl) {
    valEl.textContent = meter.getAttribute("value") ?? "0";
    valEl.toggle(o.showValue);
  }
}

function wrapMeter(meter) {
  if (meter.dataset.today === "off") return;
  // <meter ... /> 는 HTML에서 닫힌 태그가 아니라서 뒤따르는 글이 meter 안으로 들어감 → 밖으로 꺼내기
  const spill = () => {
    if (!meter.childNodes.length) return;
    const anchor = meter.closest(`.${WRAP_CLS}`) || meter;
    anchor.after(...Array.from(meter.childNodes));
  };
  const bar = meter.parentElement;
  let wrap;
  if (bar && bar.classList.contains(BAR_CLS)) {
    wrap = bar.parentElement;
  } else {
    wrap = createSpan({ cls: WRAP_CLS });
    meter.replaceWith(wrap);
    wrap.createSpan({ cls: "goal-meter-min" });
    const barEl = wrap.createSpan({ cls: BAR_CLS });
    barEl.appendChild(meter);
    barEl.createSpan({ cls: "goal-meter-value" }); // 바 안 현재 값
    wrap.createSpan({ cls: "goal-meter-max" });
    // 모바일: 탭하면 에디터로 이벤트를 넘기지 않고(커서·키보드 X) 바텀시트만
    if (Platform.isMobile) {
      let start = null;
      const block = (e) => e.stopPropagation();
      wrap.addEventListener("touchstart", (e) => {
        block(e);
        const t = e.touches[0];
        start = { x: t.clientX, y: t.clientY };
      }, { passive: true });
      wrap.addEventListener("touchend", (e) => {
        block(e);
        const t = e.changedTouches[0];
        const moved = !start || Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10;
        start = null;
        if (moved) return; // 스크롤 중이면 무시
        e.preventDefault(); // 뒤따르는 mousedown/click(→ 커서 이동) 막기
        openMobileSheet(wrap);
      });
      ["mousedown", "mouseup", "click"].forEach((t) =>
        wrap.addEventListener(t, (e) => {
          e.preventDefault();
          block(e);
        })
      );
    }

    // 바를 클릭했을 때만 개별 설정 팝오버
    wrap.addEventListener("mousedown", (e) => {
      if (Platform.isMobile || e.button !== 0) return;
      const view = markdownViewOf(wrap);
      if (view?.getMode() === "preview") openMeterPopover(wrap);
      else if (view?.editor?.cm) openFromEditorClick(view, wrap);
    });
  }
  spill();
  update(wrap);
}

function updateAll() {
  document.querySelectorAll(`.${WRAP_CLS}`).forEach(update);
}

// 페이지 설정 요약 문구
function summarize(cfg) {
  const parts = [];
  if (cfg.period) parts.push(PERIOD_LABELS[cfg.period] ?? cfg.period);
  if (cfg.pace) parts.push(STEP_SHORT[cfg.pace] ?? cfg.pace);
  if (cfg["week-start"]) {
    const i = parseWeekStart(cfg["week-start"]);
    parts.push(`주 시작 ${i != null ? DOW_NAMES[i] : cfg["week-start"]}`);
  }
  if (cfg.line) parts.push(cfg.line === "off" ? "선 끔" : "선 켬");
  if (cfg.label) parts.push(`숫자 ${LABEL_LABELS[labelKey(cfg.label)] ?? cfg.label}`);
  return parts.length ? parts.join(" · ") : "전역 설정 사용";
}

// ─────────────────────────────── 플러그인
module.exports = class GoalMeterPlugin extends Plugin {
  async onload() {
    plugin = this;
    const saved = (await this.loadData()) || {};
    // 이전 버전 설정(defaultPace) 이전
    if (saved.defaultPace && !saved.defaultStep) saved.defaultStep = saved.defaultPace === "week" ? "week" : "day";
    delete saved.defaultPace;
    settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    this.addSettingTab(new GoalMeterSettingTab(this.app, this));

    // 페이지 설정 블록
    this.registerMarkdownCodeBlockProcessor("goal-meter", (source, el, ctx) => {
      const info = ctx.getSectionInfo(el);
      if (info) {
        const first = info.text.split("\n").findIndex((l) => BLOCK_START_RE.test(l));
        if (first !== -1 && first !== info.lineStart) {
          el.createDiv({ cls: "goal-meter-page is-duplicate", text: "⚙ 중복된 설정 블록 (무시됨)" });
          return;
        }
      }
      const f = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
      renderPagePanel(el, f instanceof TFile ? f : null, source);
    });

    // 읽기 모드: meter 원본 위치(섹션 시작 줄 + 섹션 내 순번) 기록
    this.registerMarkdownPostProcessor((el, ctx) => {
      const info = ctx.getSectionInfo(el);
      if (!info) return;
      el.querySelectorAll("meter").forEach((m, i) => {
        m.dataset.gmLine = String(info.lineStart);
        m.dataset.gmIdx = String(i);
      });
    });

    // 편집 모드: 커서가 태그를 벗어나거나 타이핑하면 닫기, 스크롤 시 위치 갱신
    this.registerEditorExtension(EditorView.updateListener.of(onEditorUpdate));

    // 팝오버 닫기: 바깥 클릭 / Esc
    this.registerDomEvent(document, "mousedown", (e) => {
      if (!popover || popover.el.contains(e.target)) return;
      if (popover.kind === "editor" && popover.view.dom.contains(e.target)) return; // 에디터 안 클릭은 커서 리스너가 처리
      if (popover.kind === "reading" && e.target.closest?.(`.${WRAP_CLS}`)) return;
      closePopover();
    }, true);
    this.registerDomEvent(document, "keydown", (e) => {
      if (e.key !== "Escape" || !popover) return;
      closePopover();
    });

    // 노트가 바뀌면 페이지 설정 다시 읽기
    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (!pageConfigs.has(f.path)) return;
        pageConfigs.delete(f.path);
        pageConfigFor(f.path);
      })
    );
    this.registerEvent(this.app.vault.on("rename", (_f, old) => pageConfigs.delete(old)));
    this.registerEvent(this.app.vault.on("delete", (f) => pageConfigs.delete(f.path)));

    // 읽기 모드 + 라이브 프리뷰 모두 대응: 새로 그려지는 <meter>를 감시
    this.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.tagName === "METER") wrapMeter(node);
          node.querySelectorAll?.("meter").forEach(wrapMeter);
        }
      }
    });
    this.observer.observe(document.body, { childList: true, subtree: true });
    document.querySelectorAll("meter").forEach(wrapMeter);

    // 날짜가 바뀌면 선 위치와 색 갱신 (10분마다 체크)
    this.registerInterval(window.setInterval(updateAll, 10 * 60 * 1000));
  }

  async saveSettings() {
    await this.saveData(settings);
    updateAll();
  }

  onunload() {
    closePopover();
    this.observer?.disconnect();
    pageConfigs.clear();
    document.querySelectorAll(`.${WRAP_CLS}`).forEach((wrap) => {
      const meter = wrap.querySelector("meter");
      if (meter) wrap.replaceWith(meter);
    });
  }
};

// ─────────────────────────────── meter 태그 원본 편집
const TAG_AT_RE = /^<meter\b[^>]*>/i;
const ATTR_RE = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseTag(tag) {
  const inner = tag.replace(/^<meter\b/i, "").replace(/\/?>$/, "");
  const attrs = [];
  let m;
  ATTR_RE.lastIndex = 0;
  while ((m = ATTR_RE.exec(inner))) attrs.push([m[1], m[2] ?? m[3] ?? m[4] ?? null]);
  return attrs;
}
function buildTag(attrs, selfClose) {
  return "<meter" + attrs.map(([k, v]) => (v == null ? ` ${k}` : ` ${k}="${v}"`)).join("") + (selfClose ? " />" : ">");
}
function getAttr(attrs, k) {
  const a = attrs.find((x) => x[0] === k);
  return a ? a[1] ?? "" : undefined;
}
function setAttr(attrs, k, v) {
  const i = attrs.findIndex((x) => x[0] === k);
  if (v == null || v === "") {
    if (i >= 0) attrs.splice(i, 1);
  } else if (i >= 0) attrs[i][1] = String(v);
  else attrs.push([k, String(v)]);
}

// n번째 "<meter" 위치 (from부터)
function nthMeterOffset(text, from, n) {
  let idx = from - 1;
  for (let i = 0; i <= n; i++) {
    idx = text.indexOf("<meter", idx + 1);
    if (idx < 0) return -1;
  }
  return idx;
}

function markdownViewOf(el) {
  let view = null;
  plugin.app.workspace.iterateAllLeaves((leaf) => {
    if (!view && leaf.view?.getViewType?.() === "markdown" && leaf.view.containerEl.contains(el)) view = leaf.view;
  });
  return view;
}

// 원본 접근자: { from, getText(), replace(a, b, str) }
let selfEdit = false;
function cmLoc(view, from) {
  return {
    from,
    getText: () => view.state.doc.toString(),
    replace: (a, b, s) => {
      selfEdit = true;
      try {
        view.dispatch({ changes: { from: a, to: b, insert: s } });
      } finally {
        selfEdit = false;
      }
    },
  };
}
function editorLoc(editor, from) {
  return {
    from,
    getText: () => editor.getValue(),
    replace: (a, b, s) => editor.replaceRange(s, editor.offsetToPos(a), editor.offsetToPos(b)),
  };
}

// 읽기 모드: 렌더된 meter → 원본 위치
function locateMeter(wrap) {
  const meter = wrap.querySelector("meter");
  if (!meter || wrap.closest(".internal-embed") || meter.dataset.gmLine == null) return null;
  const view = markdownViewOf(wrap);
  if (!view?.editor) return null;
  const editor = view.editor;
  const text = editor.getValue();
  const lineStart = editor.posToOffset({ line: Number(meter.dataset.gmLine), ch: 0 });
  const from = nthMeterOffset(text, lineStart, Number(meter.dataset.gmIdx || 0));
  if (from < 0 || !TAG_AT_RE.test(text.slice(from))) return null;
  return editorLoc(editor, from);
}

// pos가 <meter ...> 태그 범위(시작 '<' 앞 ~ 끝 '>' 뒤) 안이면 { from, to }
function tagAround(text, pos) {
  const start = text.lastIndexOf("<meter", pos);
  if (start < 0) return null;
  const m = TAG_AT_RE.exec(text.slice(start, start + 4000));
  if (!m) return null;
  const end = start + m[0].length;
  return pos <= end ? { from: start, to: end } : null;
}

function readTag(loc) {
  const m = TAG_AT_RE.exec(loc.getText().slice(loc.from));
  return m ? m[0] : null;
}
function writeTag(loc, mutate) {
  const tag = readTag(loc);
  if (!tag) return false;
  const attrs = parseTag(tag);
  mutate(attrs);
  const next = buildTag(attrs, /\/\s*>$/.test(tag)); // <meter ... /> 형태 유지
  if (next !== tag) loc.replace(loc.from, loc.from + tag.length, next);
  return true;
}

// ─────────────────────────────── 편집 모드: 바 클릭 → 팝오버
// 클릭하면 옵시디언이 편집 모드로 바꾸면서 태그를 선택하므로, 그 선택 위치로 태그를 정확히 찾음.
// 선택으로 못 찾으면 클릭 순간의 DOM 위치로 대신 찾음.
function openFromEditorClick(mdView, wrap) {
  const cm = mdView.editor.cm;
  const fallback = domTagFrom(cm, wrap); // 바가 사라지기 전에 미리 계산
  setTimeout(() => {
    const text = cm.state.doc.toString();
    const sel = cm.state.selection.main;
    const tag = tagAround(text, sel.head) || tagAround(text, sel.from);
    const from = tag ? tag.from : fallback;
    if (from != null && from >= 0 && TAG_AT_RE.test(text.slice(from))) openEditorPopover(cm, from);
  }, 30);
}

function openMobileSheet(wrap) {
  const view = markdownViewOf(wrap);
  if (view?.getMode() === "preview" || !view?.editor?.cm) return openMeterPopover(wrap);
  const cm = view.editor.cm;
  const from = domTagFrom(cm, wrap);
  if (from != null && from >= 0 && TAG_AT_RE.test(cm.state.doc.toString().slice(from))) openEditorPopover(cm, from);
  else openMeterPopover(wrap);
}

function domTagFrom(cm, wrap) {
  const meter = wrap.querySelector("meter");
  const box = wrap.closest(".cm-line, .cm-embed-block, .cm-html-embed") || wrap;
  const n = Math.max(0, Array.from(box.querySelectorAll("meter")).indexOf(meter));
  try {
    return nthMeterOffset(cm.state.doc.toString(), cm.posAtDOM(box), n);
  } catch (e) {
    return null;
  }
}

function onEditorUpdate(u) {
  if (popover?.kind !== "editor" || popover.view !== u.view || popover.sheet) return;
  if (!u.selectionSet && !u.docChanged) {
    if (u.geometryChanged || u.viewportChanged) placeEditorPopover();
    return;
  }
  if (selfEdit) return; // 팝오버에서 고친 변경

  // 타이핑하면 닫기
  if (u.docChanged && u.transactions.some((t) => t.isUserEvent("input") || t.isUserEvent("delete"))) {
    return closePopover();
  }

  // 커서가 이 태그를 벗어나면 닫기
  const text = u.state.doc.toString();
  const sel = u.state.selection.main;
  const tag = tagAround(text, sel.head) || (sel.empty ? null : tagAround(text, sel.from));
  if (!tag || tag.from !== popover.loc.from) return closePopover();
  placeEditorPopover();
}

function openEditorPopover(view, from) {
  closePopover();
  const el = createPopoverEl();
  const mv = markdownViewOf(view.dom);
  popover = { kind: "editor", el, view, loc: cmLoc(view, from), path: mv?.file?.path ?? null, sheet: Platform.isMobile };
  renderPopover();
  placeEditorPopover();
}

function placeEditorPopover() {
  if (popover?.kind !== "editor") return;
  const { view } = popover;
  view.requestMeasure({
    read: (v) => v.coordsAtPos(popover?.loc.from ?? 0),
    write: (c) => {
      if (!c || popover?.kind !== "editor") return;
      placePopover(c.left, c.top, c.bottom);
    },
  });
}

function placePopover(left, top, bottom) {
  if (popover.sheet) return; // 모바일은 하단 시트로 고정
  const el = popover.el;
  const pr = el.getBoundingClientRect();
  let y = bottom + 6;
  if (y + pr.height > window.innerHeight - 8) y = Math.max(8, top - pr.height - 6);
  el.style.left = `${Math.max(8, Math.min(left, window.innerWidth - pr.width - 8))}px`;
  el.style.top = `${y}px`;
}

// ─────────────────────────────── 개별 meter 설정 팝오버
let popover = null; // { kind: "editor" | "reading", el, loc, path, view?, wrap? }

// 데스크톱: 바 옆 팝오버 / 모바일: 화면 아래에서 올라오는 시트 + 배경
let backdrop = null;
function createPopoverEl() {
  if (!Platform.isMobile) return document.body.createDiv({ cls: "goal-meter-popover" });
  document.activeElement?.blur?.(); // 열려 있던 키보드 내리기
  backdrop = document.body.createDiv({ cls: "goal-meter-backdrop" });
  backdrop.addEventListener("click", () => closePopover());
  const el = document.body.createDiv({ cls: "goal-meter-popover is-sheet" });
  requestAnimationFrame(() => {
    backdrop?.addClass("is-shown");
    el.addClass("is-shown");
  });

  // 키보드가 올라오면 시트를 키보드 바로 위로
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      el.style.bottom = `${kb}px`;
      el.style.maxHeight = `${Math.floor(vv.height * 0.75)}px`;
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    sheetCleanup = () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
    fit();
  }
  // 입력칸을 탭하면 그 칸이 보이게
  el.addEventListener("focusin", (e) => {
    setTimeout(() => e.target.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), 300);
  });
  return el;
}
let sheetCleanup = null;

function closePopover() {
  popover?.el.remove();
  backdrop?.remove();
  backdrop = null;
  sheetCleanup?.();
  sheetCleanup = null;
  popover = null;
}

function openMeterPopover(wrap) {
  if (popover?.wrap === wrap) return closePopover();
  closePopover();
  const el = createPopoverEl();
  popover = { kind: "reading", el, wrap, loc: locateMeter(wrap), path: resolvePath(wrap), sheet: Platform.isMobile };
  renderPopover();
  const r = wrap.getBoundingClientRect();
  placePopover(r.left, r.top, r.bottom);
}

// 공통 폼 도구 (팝오버 · 페이지 블록 공용)
function formKit(root) {
  const section = (name) => root.createDiv({ cls: "goal-meter-popover-section", text: name });
  const row = (name) => {
    const r = root.createDiv({ cls: "goal-meter-popover-row" });
    r.createSpan({ cls: "goal-meter-popover-label", text: name });
    return r.createDiv({ cls: "goal-meter-popover-control" });
  };
  const select = (parent, options, value, onChange) => {
    const s = parent.createEl("select", { cls: "dropdown" });
    options.forEach(([v, t]) => s.createEl("option", { value: v, text: t }));
    s.value = value ?? "";
    s.addEventListener("change", () => onChange(s.value));
    return s;
  };
  const input = (parent, type, value, onChange, attrs = {}) => {
    const i = parent.createEl("input", { type, attr: attrs });
    i.value = value ?? "";
    i.addEventListener("change", () => onChange(i.value.trim()));
    // 날짜 칸: 아무 곳이나 클릭해도 달력 열기
    if (type === "date") {
      i.addEventListener("click", () => {
        try {
          i.showPicker?.();
        } catch (e) {}
      });
    }
    return i;
  };
  return { section, row, select, input };
}

const globalLabelKey = () =>
  (settings.showMin ? "l" : "") + (settings.showValue ? "v" : "") + (settings.showMax ? "r" : "") || "off";
const followText = (label) => `기본값 (${label})`;

// 페이지 설정 폼 — cfg를 고친 뒤 onChange(cfg) 호출
function renderPageForm(root, cfg, onChange) {
  const { section, row, select } = formKit(root);
  const set = (k, v) => {
    if (v) cfg[k] = v;
    else delete cfg[k];
    onChange(cfg);
  };
  const effPeriod = cfg.period || settings.defaultPeriod;

  section("기간");
  select(
    row("기준 기간"),
    [["", followText(PERIOD_LABELS[settings.defaultPeriod])], ...Object.entries(PERIOD_LABELS)],
    cfg.period,
    (v) => {
      // 바뀐 기간에서 쓸 수 없는 진행 단위면 리셋
      const p = v || settings.defaultPeriod;
      if (cfg.pace && !STEPS_BY_PERIOD[p].includes(cfg.pace)) delete cfg.pace;
      set("period", v);
    }
  );
  select(
    row("진행 단위"),
    [["", followText(STEP_SHORT[validStep(effPeriod, settings.defaultStep)])], ...STEPS_BY_PERIOD[effPeriod].map((s) => [s, STEP_SHORT[s]])],
    cfg.pace,
    (v) => set("pace", v)
  );
  const ws = parseWeekStart(cfg["week-start"]);
  select(
    row("주 시작 요일"),
    [["", followText(`${DOW_NAMES[settings.weekStart]}요일`)], ...DOW_KEYS.map((k, i) => [k, `${DOW_NAMES[i]}요일`])],
    ws != null ? DOW_KEYS[ws] : "",
    (v) => set("week-start", v)
  );

  section("표시");
  select(
    row("목표 선"),
    [["", followText(settings.showLine ? "켬" : "끔")], ["on", "켬"], ["off", "끔"]],
    cfg.line,
    (v) => set("line", v)
  );
  select(
    row("숫자"),
    [["", followText(LABEL_LABELS[globalLabelKey()])], ...Object.entries(LABEL_LABELS)],
    labelKey(cfg.label),
    (v) => set("label", v)
  );
}

// 페이지 블록을 loc(열린 에디터)로 고치거나, 없으면 노트 끝에 새로 만듦
function writePageViaLoc(loc, cfg) {
  const text = loc.getText();
  const body = serializeBlock(cfg);
  const block = "```goal-meter\n" + (body ? body + "\n" : "") + "```";
  const m = BLOCK_RE.exec(text);
  if (m) {
    const a = m.index, b = a + m[0].length;
    if (text.slice(a, b) === block) return;
    loc.replace(a, b, block);
    if (a < loc.from) loc.from += block.length - (b - a); // 블록이 바보다 위에 있으면 바 위치 보정
  } else if (body) {
    const sep = text.endsWith("\n") ? "\n" : "\n\n";
    loc.replace(text.length, text.length, sep + block + "\n");
  }
}

function renderPopover() {
  if (!popover) return;
  const { el, loc } = popover;
  el.empty();
  popover.tab = popover.tab || "bar";
  if (popover.sheet) el.createDiv({ cls: "goal-meter-sheet-handle" });

  // 탭
  const tabs = el.createDiv({ cls: "goal-meter-popover-tabs" });
  [["bar", "현재 바"], ["page", "현재 페이지"]].forEach(([k, t]) => {
    const b = tabs.createEl("button", { text: t, cls: popover.tab === k ? "is-active" : "" });
    b.addEventListener("click", (e) => {
      e.preventDefault();
      popover.tab = k;
      renderPopover();
    });
  });
  const body = el.createDiv({ cls: "goal-meter-popover-body" });

  if (!loc) {
    body.createDiv({
      cls: "setting-item-description",
      text: popover.wrap?.closest(".internal-embed")
        ? "임베드된 바예요. 원본 노트에서 편집할 수 있어요."
        : "이 위치에서는 원본을 찾지 못했어요.",
    });
    return;
  }

  // ── 이 페이지
  if (popover.tab === "page") {
    const cfg = { ...pageConfigFor(popover.path) };
    renderPageForm(body, cfg, (c) => {
      writePageViaLoc(loc, c);
      if (popover.path) pageConfigs.set(popover.path, { ...c });
      updateAll();
      renderPopover();
    });
    body.createDiv({
      cls: "goal-meter-popover-hint",
      text: "노트의 ```goal-meter 블록에 저장돼요. 없으면 노트 끝에 만들어요.",
    });
    return;
  }

  // ── 이 바
  const tag = readTag(loc);
  if (!tag) return closePopover();
  const attrs = parseTag(tag);
  const a = (k) => getAttr(attrs, k);
  const set = (k, v, rerender = false) => {
    writeTag(loc, (x) => setAttr(x, k, v));
    if (rerender) renderPopover();
  };
  const { section, row, select, input } = formKit(body);

  // 상속값 (페이지 블록 → 전역)
  const page = pageConfigFor(popover.path);
  const inh = {
    period: page.period ?? settings.defaultPeriod,
    weekStart: parseWeekStart(page["week-start"]) ?? settings.weekStart,
    line: page.line ? page.line !== "off" : settings.showLine,
    label: page.label ?? globalLabelKey(),
  };
  const effPeriod = a("data-period") || inh.period;
  inh.pace = validStep(effPeriod, page.pace ?? settings.defaultStep);

  section("값");
  // 증감 단위: ←/→ 버튼과 숫자 칸의 위아래 화살표가 이만큼 움직임 (meter 태그의 data-step, 없으면 1)
  const stepVal = Number(a("data-step"));
  const unit = stepVal > 0 ? stepVal : 1;
  const decimals = (String(unit).split(".")[1] ?? "").length;
  const fmt = (n) => String(Number(n.toFixed(decimals))); // 0.1 + 0.2 같은 오차 정리
  const unitLabel = fmt(unit);

  // ← [ 숫자 ] → 스테퍼
  const stepper = (label, key, placeholder) => {
    const ctl = row(label);
    ctl.addClass("is-stepper");
    const dec = ctl.createEl("button", { attr: { "aria-label": `${unitLabel} 감소` } });
    setIcon(dec, "chevron-left");
    const field = input(ctl, "number", a(key), (v) => set(key, v), { placeholder, step: unitLabel });
    const inc = ctl.createEl("button", { attr: { "aria-label": `${unitLabel} 증가` } });
    setIcon(inc, "chevron-right");
    const step = (d) => (e) => {
      e.preventDefault();
      const next = fmt((Number(field.value) || 0) + d * unit);
      field.value = next;
      set(key, next);
    };
    dec.addEventListener("click", step(-1));
    inc.addEventListener("click", step(1));
  };
  stepper("현재 값", "value", "0");
  stepper("최소", "min", "0");
  stepper("최대", "max", "1");
  const stepCtl = row("증감 단위");
  stepCtl.addClass("is-step");
  input(stepCtl, "number", a("data-step"), (v) => {
    const n = Number(v);
    set("data-step", v && n > 0 && n !== 1 ? v : null, true); // 1이거나 비우면 속성을 지움
  }, { placeholder: "1", min: "0", step: "any" });

  section("기간");
  select(
    row("기준 기간"),
    [["", followText(PERIOD_LABELS[inh.period])], ...Object.entries(PERIOD_LABELS)],
    a("data-period"),
    (v) => {
      writeTag(loc, (x) => {
        setAttr(x, "data-period", v);
        const p = v || inh.period;
        const pace = getAttr(x, "data-pace");
        if (pace && !STEPS_BY_PERIOD[p].includes(pace)) setAttr(x, "data-pace", null);
      });
      renderPopover();
    }
  );
  select(
    row("진행 단위"),
    [["", followText(STEP_SHORT[inh.pace])], ...STEPS_BY_PERIOD[effPeriod].map((s) => [s, STEP_SHORT[s]])],
    a("data-pace"),
    (v) => set("data-pace", v)
  );
  const ws = parseWeekStart(a("data-week-start"));
  select(
    row("주 시작 요일"),
    [["", followText(`${DOW_NAMES[inh.weekStart]}요일`)], ...DOW_KEYS.map((k, i) => [k, `${DOW_NAMES[i]}요일`])],
    ws != null ? DOW_KEYS[ws] : "",
    (v) => set("data-week-start", v, true)
  );
  const startCtl = row("시작일");
  startCtl.addClass("is-dates");
  input(startCtl, "date", a("data-start"), (v) => set("data-start", v));
  const endCtl = row("종료일");
  endCtl.addClass("is-dates");
  input(endCtl, "date", a("data-end"), (v) => set("data-end", v));

  // 실행 요일 (칩 토글, 아무것도 안 고르면 매일)
  const daysCtl = row("실행 요일");
  daysCtl.addClass("is-days");
  const cur = parseDays(a("data-days")) ?? new Set();
  const order = rotate([0, 1, 2, 3, 4, 5, 6], ws ?? inh.weekStart);
  order.forEach((d) => {
    const chip = daysCtl.createEl("button", { text: DOW_NAMES[d], cls: cur.has(d) ? "is-on" : "" });
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      cur.has(d) ? cur.delete(d) : cur.add(d);
      const keys = order.filter((x) => cur.has(x)).map((x) => DOW_KEYS[x]);
      set("data-days", keys.length === 0 || keys.length === 7 ? null : keys.join(","), true);
    });
  });

  section("표시");
  select(
    row("목표 선"),
    [["", followText(inh.line ? "켬" : "끔")], ["on", "켬"], ["off", "끔"]],
    a("data-line"),
    (v) => set("data-line", v)
  );
  const lbl = a("data-label");
  select(
    row("숫자"),
    [["", followText(LABEL_LABELS[labelKey(inh.label)] ?? inh.label)], ...Object.entries(LABEL_LABELS)],
    labelKey(lbl),
    (v) => set("data-label", v)
  );
}

function rotate(arr, start) {
  return arr.slice(start).concat(arr.slice(0, start));
}

// ─────────────────────────────── 페이지 설정 패널 (블록 자리에서 접기/펼치기)
// 저장하면 블록이 다시 그려지므로, 펼침 상태와 모드는 노트별로 기억
const panelState = new Map(); // path → { open }

async function writePageBlock(file, body) {
  body = body.trim();
  await plugin.app.vault.process(file, (text) =>
    text.replace(BLOCK_RE, () => "```goal-meter\n" + (body ? body + "\n" : "") + "```")
  );
}

function renderPagePanel(el, file, source) {
  const cfg = parseBlock(source);
  const key = file?.path ?? "";
  const state = panelState.get(key) ?? { open: false };
  panelState.set(key, state);

  const root = el.createDiv({ cls: "goal-meter-page" });
  root.toggleClass("is-open", state.open);

  // 헤더 (클릭 시 접기/펼치기)
  const head = root.createDiv({ cls: "goal-meter-page-head" });
  setIcon(head.createSpan({ cls: "goal-meter-page-caret" }), "chevron-right");
  head.createSpan({ cls: "goal-meter-page-title", text: "goal-meter 페이지별 설정" });
  head.createSpan({ cls: "goal-meter-page-summary", text: summarize(cfg) });
  head.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    state.open = !state.open;
    root.toggleClass("is-open", state.open);
  });

  const body = root.createDiv({ cls: "goal-meter-page-body" });
  body.addEventListener("click", (e) => e.stopPropagation());
  body.addEventListener("mousedown", (e) => e.stopPropagation());
  if (!file) {
    body.createDiv({ cls: "setting-item-description", text: "이 위치에서는 편집할 수 없어요." });
    return;
  }
  renderPageForm(body, cfg, (c) => {
    pageConfigs.set(file.path, { ...c });
    updateAll();
    writePageBlock(file, serializeBlock(c));
  });
}

// ─────────────────────────────── 전역 설정 화면
class GoalMeterSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const save = () => this.plugin.saveSettings();

    containerEl.createEl("p", {
      text: "적용 순서: 개별 meter attribute → 페이지의 ```goal-meter 블록 → 이 전역 설정",
      cls: "setting-item-description",
    });

    // ── 기간: 목표 선 위치 + 바 색상 모두에 영향
    new Setting(containerEl)
      .setName("기간")
      .setDesc("목표 선 위치와 바 색상 판정에 모두 적용돼요.")
      .setHeading();

    new Setting(containerEl)
      .setName("주 시작 요일")
      .setDesc('주간 기간과 "주 단위" 목표 선의 기준이에요. 개별: data-week-start="mon" 등')
      .addDropdown((dd) => {
        DOW_NAMES.forEach((n, i) => dd.addOption(String(i), `${n}요일`));
        dd.setValue(String(settings.weekStart)).onChange(async (v) => {
          settings.weekStart = Number(v);
          await save();
        });
      });

    new Setting(containerEl)
      .setName("기준 기간")
      .setDesc('개별: data-period="week|month|quarter|year". data-start / data-end(YYYY-MM-DD)로 기간을 직접 지정할 수 있고, 하나만 넣으면 나머지는 이 기간 단위로 채워져요.')
      .addDropdown((dd) => {
        Object.entries(PERIOD_LABELS).forEach(([k, n]) => dd.addOption(k, n));
        dd.setValue(settings.defaultPeriod).onChange(async (v) => {
          settings.defaultPeriod = v;
          settings.defaultStep = validStep(v, settings.defaultStep);
          await save();
          this.display();
        });
      });

    new Setting(containerEl)
      .setName("진행 단위")
      .setDesc('목표 선이 하루씩 움직일지, 주·월 단위로 미리 움직일지 정해요. 개별: data-pace="day|week|month" (월 단위는 분기·연간에서만). 실행 요일은 data-days="weekdays" 또는 "mon,wed,fri"로 지정해요.')
      .addDropdown((dd) => {
        STEPS_BY_PERIOD[settings.defaultPeriod].forEach((s) => dd.addOption(s, STEP_LABELS[s]));
        dd.setValue(settings.defaultStep).onChange(async (v) => {
          settings.defaultStep = v;
          await save();
        });
      });

    // ── 목표 선: 선 표시에만 영향
    new Setting(containerEl).setName("목표 선").setHeading();

    new Setting(containerEl)
      .setName("표시")
      .setDesc('선을 꺼도 바 색상 판정은 유지돼요. 개별: data-line="on|off"')
      .addToggle((t) =>
        t.setValue(settings.showLine).onChange(async (v) => {
          settings.showLine = v;
          await save();
        })
      );

    // ── 숫자 표시
    new Setting(containerEl)
      .setName("숫자 표시")
      .setDesc('개별: data-label에 l(최소) · v(현재) · r(최대)를 조합해서 지정. 예) "lvr", "vr", "off"')
      .setHeading();

    new Setting(containerEl).setName("최소값 (왼쪽)").addToggle((t) =>
      t.setValue(settings.showMin).onChange(async (v) => {
        settings.showMin = v;
        await save();
      })
    );

    new Setting(containerEl).setName("현재 값 (바 안)").addToggle((t) =>
      t.setValue(settings.showValue).onChange(async (v) => {
        settings.showValue = v;
        await save();
      })
    );

    new Setting(containerEl).setName("최대값 (오른쪽)").addToggle((t) =>
      t.setValue(settings.showMax).onChange(async (v) => {
        settings.showMax = v;
        await save();
      })
    );
  }
}

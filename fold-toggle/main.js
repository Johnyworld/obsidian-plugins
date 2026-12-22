const { Plugin, MarkdownView, Notice } = require("obsidian");
const { foldable, foldedRanges, forceParsing } = require("@codemirror/language");

const ICON = "chevrons-down-up";
const LABEL = "모두 접기/펼치기";

// 눈에 보이는 항목 중 하나라도 열려 있으면 "open", 전부 접혀 있으면 "folded",
// 접을 수 있는 항목이 없으면 "none".
// 접힌 항목 안에 숨은 하위 항목은 보이지 않으므로 세지 않는다.

// ─────────────────────────────── 편집 모드 (라이브 프리뷰·소스)
function editorFoldState(cm) {
  forceParsing(cm, cm.state.doc.length, 5000); // 긴 노트는 뒷부분이 아직 파싱되지 않았을 수 있음
  const { state } = cm;
  const { doc } = state;

  const folds = [];
  for (const it = foldedRanges(state).iter(); it.value; it.next()) folds.push({ from: it.from, to: it.to });

  let found = false;
  let n = 1;
  // 속성(frontmatter)은 헤더·목록이 아니므로 건너뜀
  if (doc.line(1).text.trimEnd() === "---") {
    for (let i = 2; i <= doc.lines; i++) {
      if (doc.line(i).text.trimEnd() === "---") {
        n = i + 1;
        break;
      }
    }
  }

  let f = 0;
  let hiddenTo = -1; // 여기까지는 접힌 범위 안
  while (n <= doc.lines) {
    const line = doc.line(n++);
    let foldedHere = false;
    for (; f < folds.length && folds[f].from <= line.to; f++) {
      if (folds[f].from >= line.from && line.from > hiddenTo) foldedHere = true;
      hiddenTo = Math.max(hiddenTo, folds[f].to);
    }
    if (foldedHere) {
      found = true;
      continue;
    }
    if (line.from <= hiddenTo) continue;
    if (foldable(state, line.from, line.to)) return "open";
  }
  return found ? "folded" : "none";
}

// ─────────────────────────────── 읽기 모드
function previewFoldState(view) {
  const sections = view.previewMode?.renderer?.sections ?? [];
  const canFold = (key) => view.app.vault.getConfig?.(key) !== false;
  const headings = canFold("foldHeading");
  const lists = canFold("foldIndent");

  let found = false;
  let hiddenLevel = 0; // 접힌 헤더의 레벨. 0이면 접힌 헤더 밖
  for (const section of sections) {
    const level = /^H([1-6])$/.exec(section.el.firstElementChild?.tagName ?? "")?.[1];
    if (headings && level) {
      if (hiddenLevel && +level > hiddenLevel) continue;
      hiddenLevel = 0;
      if (!section.headingCollapsed) return "open";
      found = true;
      hiddenLevel = +level;
      continue;
    }
    if (hiddenLevel || !lists) continue;
    for (const li of section.el.querySelectorAll("li")) {
      if (!li.querySelector("ul, ol") || li.parentElement.closest("li.is-collapsed")) continue;
      if (!li.hasClass("is-collapsed")) return "open";
      found = true;
    }
  }
  return found ? "folded" : "none";
}

// ─────────────────────────────── 토글
function toggleFolds(view) {
  const preview = view.getMode() === "preview";
  const state = preview ? previewFoldState(view) : editorFoldState(view.editor.cm);
  if (state === "none") {
    new Notice("접을 헤더나 목록이 없습니다.");
    return;
  }
  const command = state === "open" ? "foldAll" : "unfoldAll";
  if (preview) view.previewMode[command]();
  else view.editor.exec(command);
}

module.exports = class FoldTogglePlugin extends Plugin {
  onload() {
    this.buttons = new Map(); // MarkdownView → 헤더 버튼

    this.addCommand({
      id: "toggle-all",
      name: LABEL,
      icon: ICON,
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (!checking) toggleFolds(view);
        return true;
      },
    });

    const sync = () => this.syncButtons();
    this.app.workspace.onLayoutReady(sync);
    this.registerEvent(this.app.workspace.on("layout-change", sync));
    this.registerEvent(this.app.workspace.on("active-leaf-change", sync));
  }

  onunload() {
    for (const button of this.buttons.values()) button.remove();
    this.buttons.clear();
  }

  // 열린 노트마다 버튼을 하나씩 달고, 닫힌 노트의 것은 잊는다
  syncButtons() {
    const open = new Set();
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (!(view instanceof MarkdownView)) return;
      open.add(view);
      if (!this.buttons.has(view)) this.buttons.set(view, view.addAction(ICON, LABEL, () => toggleFolds(view)));
    });
    for (const view of this.buttons.keys()) if (!open.has(view)) this.buttons.delete(view);
  }
};

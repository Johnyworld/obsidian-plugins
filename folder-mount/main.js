const {
  Plugin,
  Modal,
  FuzzySuggestModal,
  Notice,
  PluginSettingTab,
  Setting,
  TFolder,
  TFile,
  ItemView,
  Menu,
  Keymap,
  FileSystemAdapter,
  normalizePath,
  setIcon,
  debounce,
} = require("obsidian");
const fs = require("fs");
const path = require("path");
const os = require("os");

// ─────────────────────────────── 개요
// 볼트 밖 폴더를 볼트 안 `<마운트 폴더>/<이름>` 에 심볼릭 링크로 연결합니다.
// - 원본 폴더에는 아무것도 만들지 않습니다 (.obsidian 없음).
// - 마운트 목록은 따로 저장하지 않고, 마운트 폴더 안의 심볼릭 링크를 그대로 읽습니다.
// - 해제는 링크만 지웁니다. 원본은 절대 건드리지 않습니다 (lstat 으로 링크인지 확인 후 unlink).

const DEFAULT_SETTINGS = {
  mountRoot: "Mounts",
  hideInExplorer: true, // 기본 파일 탐색기에서 마운트 폴더 숨기기 (전용 패널에서만 보기)
  currentMount: null, // 패널에서 들어가 있는 마운트 이름 (null 이면 카드 목록)
  expanded: {}, // { 마운트 이름: [펼친 폴더 경로…] }
  sortOrder: "alphabetical",
  autoReveal: false, // 현재 파일 자동 표시
};

const VIEW_TYPE = "folder-mount-view";
const RIBBON_ICON = "folder-symlink";

// 끌어다 놓기·복사로 붙는 따옴표, 백슬래시 이스케이프, 앞뒤 공백, 끝 슬래시, ~ 정리
function cleanInputPath(raw) {
  let v = String(raw || "").trim();
  v = v.replace(/^["']|["']$/g, "");
  v = v.replace(/\\(.)/g, "$1");
  if (v === "~" || v.startsWith("~/")) v = path.join(os.homedir(), v.slice(1));
  if (v.length > 1) v = v.replace(/\/+$/, "");
  return v;
}

// a 가 b 와 같거나 b 안에 있으면 true
function isSameOrInside(a, b) {
  const rel = path.relative(b, a);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return null;
  }
}

// 드롭된 File 객체에서 실제 경로 얻기 (Electron 32+ 는 webUtils, 이전은 file.path)
function pathFromDroppedFile(file) {
  try {
    const { webUtils } = require("electron");
    if (webUtils && webUtils.getPathForFile) return webUtils.getPathForFile(file);
  } catch (e) {
    /* 무시하고 아래로 */
  }
  return file.path || "";
}

module.exports = class FolderMountPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) {
      new Notice("Folder Mount: 데스크톱에서만 동작합니다.");
      return;
    }

    this.registerView(VIEW_TYPE, (leaf) => new MountView(leaf, this));
    this.addRibbonIcon(RIBBON_ICON, "마운트 폴더", () => this.activateView());

    // 기본 파일 탐색기에서 마운트 폴더 숨기기
    this.hideStyleEl = document.head.createEl("style", { attr: { id: "folder-mount-hide" } });
    this.register(() => this.hideStyleEl.remove());
    this.updateHideStyle();

    this.addCommand({
      id: "open-view",
      name: "마운트 폴더 패널 열기",
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: "mount-folder",
      name: "폴더 마운트…",
      callback: () => new MountModal(this).open(),
    });

    this.addCommand({
      id: "unmount-folder",
      name: "마운트 해제…",
      callback: () => {
        const mounts = this.listMounts();
        if (mounts.length === 0) {
          new Notice("마운트된 폴더가 없습니다.");
          return;
        }
        new UnmountSuggestModal(this, mounts).open();
      },
    });

    // 파일 탐색기에서 마운트 폴더를 오른쪽 클릭했을 때
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFolder)) return;
        const mount = this.listMounts().find((m) => m.vaultPath === file.path);
        if (!mount) return;
        menu.addItem((item) =>
          item
            .setTitle("Finder에서 원본 폴더 열기")
            .setIcon("folder-open")
            .onClick(() => require("electron").shell.openPath(mount.target))
        );
        menu.addItem((item) =>
          item
            .setTitle("마운트 해제 (원본은 그대로)")
            .setIcon("unlink")
            .onClick(() => this.unmount(mount))
        );
      })
    );

    // obsidian://folder-mount?path=/절대/경로  → 마운트(이미 돼 있으면 재사용) 후 전용 패널에서 보여주기
    this.registerObsidianProtocolHandler("folder-mount", async (params) => {
      if (!params.path) {
        new Notice("Folder Mount: path 파라미터가 없습니다.");
        return;
      }
      await this.mountAndReveal(params.path);
    });

    this.addSettingTab(new FolderMountSettingTab(this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, { expanded: {} }, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateHideStyle();
    this.refreshViews();
  }

  updateHideStyle() {
    if (!this.hideStyleEl) return;
    const p = this.mountRootVaultPath.replace(/["\\]/g, "\\$&");
    this.hideStyleEl.textContent = this.settings.hideInExplorer
      ? `.nav-files-container .tree-item.nav-folder:has(> .nav-folder-title[data-path="${p}"]) { display: none; }`
      : "";
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof MountView) leaf.view.render();
    }
  }

  // 왼쪽 사이드바에 전용 패널 열기 (이미 있으면 그걸 보여줌)
  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeftLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
    return leaf.view instanceof MountView ? leaf.view : null;
  }

  get vaultBase() {
    return this.app.vault.adapter.getBasePath();
  }

  get mountRootVaultPath() {
    return normalizePath(this.settings.mountRoot || DEFAULT_SETTINGS.mountRoot);
  }

  get mountRootAbs() {
    return path.join(this.vaultBase, this.mountRootVaultPath);
  }

  // 마운트 폴더 안의 심볼릭 링크 = 마운트 목록
  listMounts() {
    const root = this.mountRootAbs;
    let names;
    try {
      names = fs.readdirSync(root);
    } catch (e) {
      return [];
    }
    const mounts = [];
    for (const name of names) {
      const abs = path.join(root, name);
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch (e) {
        continue;
      }
      if (!st.isSymbolicLink()) continue;
      const linkTarget = fs.readlinkSync(abs);
      const target = path.resolve(root, linkTarget);
      mounts.push({
        name,
        abs,
        target,
        vaultPath: normalizePath(`${this.mountRootVaultPath}/${name}`),
        broken: !fs.existsSync(abs),
      });
    }
    return mounts.sort((a, b) => a.name.localeCompare(b.name));
  }

  // 검사 후 링크 생성. 성공하면 mount 객체, 실패하면 Notice 띄우고 null
  mount(rawPath) {
    const target = cleanInputPath(rawPath);
    if (!target || !path.isAbsolute(target)) {
      new Notice("절대 경로를 입력해 주세요. 예: /Users/me/Documents/notes");
      return null;
    }
    const real = realpathOrNull(target);
    if (!real || !fs.statSync(real).isDirectory()) {
      new Notice(`폴더를 찾을 수 없습니다: ${target}`);
      return null;
    }

    const vaultReal = realpathOrNull(this.vaultBase) || this.vaultBase;
    if (isSameOrInside(real, vaultReal)) {
      new Notice("이미 볼트 안에 있는 폴더는 마운트할 수 없습니다.");
      return null;
    }
    if (isSameOrInside(vaultReal, real)) {
      new Notice("볼트를 포함하는 상위 폴더는 마운트할 수 없습니다.");
      return null;
    }

    const mounts = this.listMounts();
    for (const m of mounts) {
      const mReal = realpathOrNull(m.target) || m.target;
      if (mReal === real) return m; // 이미 마운트됨 → 재사용
      if (isSameOrInside(real, mReal) || isSameOrInside(mReal, real)) {
        new Notice(`이미 마운트된 '${m.name}' 과 겹치는 폴더입니다. (Obsidian은 겹치는 링크를 지원하지 않습니다)`);
        return null;
      }
    }

    fs.mkdirSync(this.mountRootAbs, { recursive: true });

    // 이름: 원본 폴더 이름. 겹치면 " 2", " 3" …
    const base = path.basename(real).replace(/[\\/:*?"<>|#^[\]]/g, "_") || "folder";
    let name = base;
    for (let i = 2; this.linkExists(name); i++) {
      name = `${base} ${i}`;
    }

    const abs = path.join(this.mountRootAbs, name);
    try {
      fs.symlinkSync(real, abs, "dir");
    } catch (e) {
      new Notice(`마운트 실패: ${e.message}`);
      return null;
    }
    new Notice(`마운트했습니다: ${name}`);
    return {
      name,
      abs,
      target: real,
      vaultPath: normalizePath(`${this.mountRootVaultPath}/${name}`),
      broken: false,
    };
  }

  // 같은 이름의 파일·폴더·링크(깨진 링크 포함)가 있는지. existsSync 는 깨진 링크를 false 로 봐서 lstat 사용
  linkExists(name) {
    try {
      fs.lstatSync(path.join(this.mountRootAbs, name));
      return true;
    } catch (e) {
      return false;
    }
  }

  unmount(mount) {
    let st;
    try {
      st = fs.lstatSync(mount.abs);
    } catch (e) {
      new Notice(`이미 없습니다: ${mount.name}`);
      return false;
    }
    // 안전장치: 심볼릭 링크가 아니면 절대 지우지 않음
    if (!st.isSymbolicLink()) {
      new Notice(`'${mount.name}' 은 심볼릭 링크가 아니라서 지우지 않았습니다.`);
      return false;
    }
    fs.unlinkSync(mount.abs);
    new Notice(`마운트 해제: ${mount.name} (원본 폴더는 그대로)`);
    return true;
  }

  async mountAndReveal(rawPath) {
    const mount = this.mount(rawPath);
    if (!mount) return;
    const folder = await this.waitForFolder(mount.vaultPath);
    if (!folder) {
      new Notice("Obsidian이 아직 폴더를 읽는 중입니다. 잠시 후 '마운트 폴더' 패널을 확인해 주세요.");
      return;
    }
    const view = await this.activateView();
    if (view) await view.enter(mount.name); // 직접 마운트한 폴더로는 바로 들어감
  }

  // 링크를 만든 뒤 Obsidian 파일 감시자가 폴더를 인덱싱할 때까지 기다림
  async waitForFolder(vaultPath, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const f = this.app.vault.getAbstractFileByPath(vaultPath);
      if (f instanceof TFolder) return f;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  }
};

// ─────────────────────────────── 전용 패널
// 첫 화면: 마운트한 폴더 카드 목록. 카드를 누르면 그 폴더 안으로 들어가 트리를 보여줌.
// 들어간 폴더는 settings.currentMount 에 저장돼 다시 시작해도 유지되고,
// 다른 마운트로 가려면 왼쪽 위 "< 이름" 을 눌러 첫 화면으로 돌아가야 함.
// 트리는 기본 파일 탐색기와 같은 CSS 클래스(tree-item, nav-folder …)를 써서 모양을 맞춤.

// 기본 파일 탐색기의 정렬 메뉴와 같은 항목
const SORT_OPTIONS = [
  ["alphabetical", "파일 이름 (가 → 하)"],
  ["alphabeticalReverse", "파일 이름 (하 → 가)"],
  ["byModifiedTime", "수정한 시간 (최신 → 오래된)"],
  ["byModifiedTimeReverse", "수정한 시간 (오래된 → 최신)"],
  ["byCreatedTime", "만든 시간 (최신 → 오래된)"],
  ["byCreatedTimeReverse", "만든 시간 (오래된 → 최신)"],
];

// '모든 파일 확장자 감지'가 꺼져 있을 때 보여줄 확장자 (viewRegistry 를 못 쓸 때의 예비 목록)
const FALLBACK_EXTS = new Set(
  "md canvas base pdf png jpg jpeg gif bmp svg webp avif mp3 wav m4a ogg 3gp flac webm mp4 ogv mov mkv".split(" ")
);

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

class MountView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.selectedFolder = null; // 마지막으로 누른 폴더 (새 노트·새 폴더 위치)
  }

  getViewType() {
    return VIEW_TYPE;
  }
  getDisplayText() {
    return "마운트 폴더";
  }
  getIcon() {
    return RIBBON_ICON;
  }

  get settings() {
    return this.plugin.settings;
  }

  // 지금 들어가 있는 마운트 (없거나 해제됐으면 null)
  get current() {
    const name = this.settings.currentMount;
    if (!name) return null;
    const m = this.plugin.listMounts().find((x) => x.name === name);
    if (!m || m.broken) return null;
    const folder = this.app.vault.getAbstractFileByPath(m.vaultPath);
    return folder instanceof TFolder ? { mount: m, folder } : null;
  }

  // 마운트별로 펼친 폴더 경로 (설정에 저장)
  get expanded() {
    const name = this.settings.currentMount || "";
    if (!this.settings.expanded[name]) this.settings.expanded[name] = [];
    return new Set(this.settings.expanded[name]);
  }
  setExpanded(set) {
    this.settings.expanded[this.settings.currentMount || ""] = Array.from(set);
    this.saveLater();
  }

  async onOpen() {
    this.saveLater = debounce(() => this.plugin.saveData(this.settings), 500, true);
    const rerender = debounce(() => this.render(), 150, true);
    for (const ev of ["create", "delete", "rename"]) {
      this.registerEvent(this.app.vault.on(ev, rerender));
    }
    this.registerEvent(this.app.workspace.on("file-open", (file) => this.onFileOpen(file)));

    // 패널 어디에든 Finder 폴더를 끌어다 놓으면 마운트
    this.containerEl.addEventListener("dragover", (e) => {
      if (e.dataTransfer && e.dataTransfer.types.includes("Files")) {
        e.preventDefault();
        this.containerEl.addClass("folder-mount-drag-over");
      }
    });
    this.containerEl.addEventListener("dragleave", (e) => {
      if (!this.containerEl.contains(e.relatedTarget)) this.containerEl.removeClass("folder-mount-drag-over");
    });
    this.containerEl.addEventListener("drop", (e) => {
      this.containerEl.removeClass("folder-mount-drag-over");
      const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
      if (files.length === 0) return;
      e.preventDefault();
      for (const f of files) this.plugin.mountAndReveal(pathFromDroppedFile(f));
    });

    this.app.workspace.onLayoutReady(() => this.render());
  }

  async enter(mountName) {
    this.settings.currentMount = mountName;
    this.selectedFolder = null;
    await this.plugin.saveData(this.settings);
    this.render();
  }

  async goHome() {
    this.settings.currentMount = null;
    this.selectedFolder = null;
    await this.plugin.saveData(this.settings);
    this.render();
  }

  render() {
    const { contentEl } = this;
    const scrollEl = contentEl.querySelector(".nav-files-container");
    const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
    contentEl.empty();
    contentEl.addClass("folder-mount-view");

    const cur = this.current;
    if (cur) this.renderInside(cur);
    else this.renderHome();

    const newScroll = contentEl.querySelector(".nav-files-container");
    if (newScroll) newScroll.scrollTop = scrollTop;
  }

  // ── 첫 화면: 카드 목록
  renderHome() {
    const { contentEl } = this;
    const header = contentEl.createDiv({ cls: "folder-mount-header" });
    header.createDiv({ cls: "folder-mount-title", text: "마운트 폴더" });
    const buttons = header.createDiv({ cls: "folder-mount-buttons" });
    this.headerButton(buttons, "folder-plus", "폴더 마운트", () => new MountModal(this.plugin).open());

    const list = contentEl.createDiv({ cls: "folder-mount-cards" });
    const mounts = this.plugin.listMounts();
    if (mounts.length === 0) {
      list.createDiv({
        cls: "folder-mount-empty",
        text: "마운트한 폴더가 없습니다. 위의 + 버튼을 누르거나 Finder에서 폴더를 여기로 끌어다 놓으세요.",
      });
      return;
    }

    const home = os.homedir();
    for (const m of mounts) {
      const ready = !m.broken && this.app.vault.getAbstractFileByPath(m.vaultPath) instanceof TFolder;
      const card = list.createDiv({ cls: "folder-mount-card" + (ready ? "" : " is-disabled") });
      const icon = card.createDiv({ cls: "folder-mount-card-icon" });
      setIcon(icon, m.broken ? "folder-x" : "folder");
      const body = card.createDiv({ cls: "folder-mount-card-body" });
      body.createDiv({ cls: "folder-mount-card-name", text: m.name });
      const shown = m.target.startsWith(home + path.sep) ? "~" + m.target.slice(home.length) : m.target;
      body.createDiv({
        cls: "folder-mount-card-path",
        text: m.broken ? "원본 폴더를 찾을 수 없음" : ready ? shown : "읽는 중…",
      });
      card.setAttr("title", m.target);

      if (ready) card.addEventListener("click", () => this.enter(m.name));
      card.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const menu = new Menu();
        if (!m.broken) {
          menu.addItem((i) =>
            i
              .setTitle("Finder에서 원본 폴더 열기")
              .setIcon("folder-open")
              .onClick(() => require("electron").shell.openPath(m.target))
          );
        }
        menu.addItem((i) =>
          i
            .setTitle("마운트 해제 (원본은 그대로)")
            .setIcon("unlink")
            .onClick(() => this.plugin.unmount(m))
        );
        menu.showAtMouseEvent(e);
      });
    }
  }

  // ── 폴더 안: "< 이름" + 버튼 5개, 그 아래 트리
  renderInside({ mount, folder }) {
    const { contentEl } = this;
    const header = contentEl.createDiv({ cls: "folder-mount-header" });

    const back = header.createDiv({ cls: "folder-mount-back", attr: { "aria-label": "마운트 목록으로" } });
    setIcon(back.createDiv({ cls: "folder-mount-back-icon" }), "chevron-left");
    back.createDiv({ cls: "folder-mount-back-name", text: mount.name });
    back.addEventListener("click", () => this.goHome());

    const buttons = header.createDiv({ cls: "folder-mount-buttons" });
    this.headerButton(buttons, "square-pen", "새 노트", () => this.newNote(folder));
    this.headerButton(buttons, "folder-plus", "새 폴더", () => this.newFolder(folder));
    this.headerButton(buttons, "arrow-up-narrow-wide", "정렬 순서 바꾸기", (e) => this.showSortMenu(e));
    const reveal = this.headerButton(buttons, "gallery-vertical", "현재 파일 자동 표시", async () => {
      this.settings.autoReveal = !this.settings.autoReveal;
      await this.plugin.saveData(this.settings);
      if (this.settings.autoReveal) this.revealFile(this.app.workspace.getActiveFile());
      this.render();
    });
    if (this.settings.autoReveal) reveal.addClass("is-active");

    const anyOpen = this.expanded.size > 0;
    this.headerButton(
      buttons,
      anyOpen ? "chevrons-down-up" : "chevrons-up-down",
      anyOpen ? "모두 접기" : "모두 펼치기",
      () => {
        if (anyOpen) this.setExpanded(new Set());
        else this.setExpanded(this.allFolderPaths(folder));
        this.render();
      }
    );

    const tree = contentEl.createDiv({ cls: "nav-files-container folder-mount-tree" });
    this.renderChildren(tree, folder, this.expanded);
    this.markActive();
  }

  headerButton(parent, icon, label, onClick) {
    const b = parent.createDiv({ cls: "clickable-icon nav-action-button", attr: { "aria-label": label } });
    setIcon(b, icon);
    b.addEventListener("click", onClick);
    return b;
  }

  allFolderPaths(root) {
    const out = new Set();
    const walk = (f) => {
      for (const c of f.children) {
        if (c instanceof TFolder) {
          out.add(c.path);
          walk(c);
        }
      }
    };
    walk(root);
    return out;
  }

  // '모든 파일 확장자 감지' 설정을 따라, 꺼져 있으면 Obsidian이 열 수 있는 파일만 보여줌
  isVisibleFile(file) {
    const vault = this.app.vault;
    if (typeof vault.getConfig === "function" && vault.getConfig("showUnsupportedFiles")) return true;
    const reg = this.app.viewRegistry;
    if (reg && typeof reg.isExtensionRegistered === "function") return reg.isExtensionRegistered(file.extension);
    return FALLBACK_EXTS.has(file.extension);
  }

  sortChildren(children) {
    const order = this.settings.sortOrder || "alphabetical";
    const folders = children.filter((c) => c instanceof TFolder).sort(byName);
    const files = children.filter((c) => c instanceof TFile);
    const cmp = {
      alphabetical: byName,
      alphabeticalReverse: (a, b) => byName(b, a),
      byModifiedTime: (a, b) => b.stat.mtime - a.stat.mtime,
      byModifiedTimeReverse: (a, b) => a.stat.mtime - b.stat.mtime,
      byCreatedTime: (a, b) => b.stat.ctime - a.stat.ctime,
      byCreatedTimeReverse: (a, b) => a.stat.ctime - b.stat.ctime,
    }[order] || byName;
    if (order === "alphabeticalReverse") folders.reverse();
    return folders.concat(files.sort(cmp));
  }

  renderChildren(parentEl, folder, expanded) {
    for (const child of this.sortChildren(folder.children)) {
      if (child instanceof TFolder) this.renderFolder(parentEl, child, expanded);
      else if (child instanceof TFile && this.isVisibleFile(child)) this.renderFile(parentEl, child);
    }
  }

  renderFolder(parentEl, folder, expanded) {
    const item = parentEl.createDiv({ cls: "tree-item nav-folder" });
    const self = item.createDiv({
      cls: "tree-item-self nav-folder-title is-clickable mod-collapsible",
      attr: { "data-path": folder.path },
    });
    const icon = self.createDiv({ cls: "tree-item-icon collapse-icon" });
    setIcon(icon, "right-triangle");
    self.createDiv({ cls: "tree-item-inner nav-folder-title-content", text: folder.name });

    if (expanded.has(folder.path)) {
      const children = item.createDiv({ cls: "tree-item-children nav-folder-children" });
      this.renderChildren(children, folder, expanded);
    } else {
      item.addClass("is-collapsed");
      icon.addClass("is-collapsed");
    }

    self.addEventListener("click", () => {
      this.selectedFolder = folder.path;
      const set = this.expanded;
      if (set.has(folder.path)) set.delete(folder.path);
      else set.add(folder.path);
      this.setExpanded(set);
      this.render();
    });
    self.addEventListener("contextmenu", (e) => this.showFileMenu(e, folder));
  }

  renderFile(parentEl, file) {
    const item = parentEl.createDiv({ cls: "tree-item nav-file" });
    const self = item.createDiv({
      cls: "tree-item-self nav-file-title is-clickable",
      attr: { "data-path": file.path },
    });
    self.createDiv({
      cls: "tree-item-inner nav-file-title-content",
      text: file.extension === "md" ? file.basename : file.name,
    });
    if (file.extension !== "md") self.createDiv({ cls: "nav-file-tag", text: file.extension });

    self.addEventListener("click", (e) => {
      this.selectedFolder = file.parent ? file.parent.path : null;
      this.app.workspace.getLeaf(Keymap.isModEvent(e)).openFile(file);
    });
    self.addEventListener("auxclick", (e) => {
      if (e.button === 1) this.app.workspace.getLeaf("tab").openFile(file);
    });
    self.addEventListener("contextmenu", (e) => this.showFileMenu(e, file));
  }

  // Obsidian 기본 파일 메뉴(이름 바꾸기, 삭제 등) + 이 플러그인의 마운트 메뉴
  showFileMenu(e, file) {
    e.preventDefault();
    const menu = new Menu();
    this.app.workspace.trigger("file-menu", menu, file, "folder-mount-view");
    menu.showAtMouseEvent(e);
  }

  showSortMenu(e) {
    const menu = new Menu();
    for (const [key, label] of SORT_OPTIONS) {
      menu.addItem((i) =>
        i
          .setTitle(label)
          .setChecked((this.settings.sortOrder || "alphabetical") === key)
          .onClick(async () => {
            this.settings.sortOrder = key;
            await this.plugin.saveData(this.settings);
            this.render();
          })
      );
    }
    menu.showAtMouseEvent(e);
  }

  // 새 노트·새 폴더를 만들 위치: 마지막으로 누른 폴더 → 열린 파일의 폴더 → 마운트 최상위 (모두 현재 마운트 안일 때만)
  targetFolder(root) {
    const inRoot = (p) => p === root.path || p.startsWith(root.path + "/");
    const candidates = [this.selectedFolder];
    const active = this.app.workspace.getActiveFile();
    if (active && active.parent) candidates.push(active.parent.path);
    for (const p of candidates) {
      if (!p || !inRoot(p)) continue;
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFolder) return f;
    }
    return root;
  }

  uniquePath(dir, base, ext) {
    for (let i = 0; ; i++) {
      const name = i === 0 ? base : `${base} ${i}`;
      const p = normalizePath(`${dir}/${name}${ext}`);
      if (!this.app.vault.getAbstractFileByPath(p)) return p;
    }
  }

  async newNote(root) {
    const dir = this.targetFolder(root);
    const file = await this.app.vault.create(this.uniquePath(dir.path, "Untitled", ".md"), "");
    this.expandTo(file);
    await this.app.workspace.getLeaf(false).openFile(file, { state: { mode: "source" }, eState: { rename: "all" } });
  }

  newFolder(root) {
    const dir = this.targetFolder(root);
    new NameModal(this.app, "새 폴더 이름", "Untitled", async (name) => {
      const clean = name.trim().replace(/[\\/:]/g, "_");
      if (!clean) return;
      const p = normalizePath(`${dir.path}/${clean}`);
      if (this.app.vault.getAbstractFileByPath(p)) {
        new Notice("같은 이름이 이미 있습니다.");
        return;
      }
      await this.app.vault.createFolder(p);
      this.selectedFolder = p;
      const set = this.expanded;
      set.add(dir.path);
      this.setExpanded(set);
      this.render();
    }).open();
  }

  // 파일의 상위 폴더들을 모두 펼침 (현재 마운트 안일 때만)
  expandTo(file) {
    const cur = this.current;
    if (!cur || !file || !file.path.startsWith(cur.folder.path + "/")) return false;
    const set = this.expanded;
    let p = file.parent;
    while (p && p.path !== cur.folder.path) {
      set.add(p.path);
      p = p.parent;
    }
    this.setExpanded(set);
    return true;
  }

  onFileOpen(file) {
    if (this.settings.autoReveal && file) this.revealFile(file);
    else this.markActive();
  }

  // 현재 마운트 안의 파일이면 펼쳐서 보여줌. 다른 마운트로는 이동하지 않음
  revealFile(file) {
    if (!this.expandTo(file)) {
      this.markActive();
      return;
    }
    this.render();
    const el = this.contentEl.querySelector(`.nav-file-title[data-path="${CSS.escape(file.path)}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }

  markActive() {
    const active = this.app.workspace.getActiveFile();
    this.contentEl.querySelectorAll(".nav-file-title.is-active").forEach((el) => el.removeClass("is-active"));
    if (!active) return;
    this.contentEl.querySelectorAll(".nav-file-title").forEach((el) => {
      if (el.getAttribute("data-path") === active.path) el.addClass("is-active");
    });
  }
}

// 이름 하나 입력받는 작은 모달
class NameModal extends Modal {
  constructor(app, title, value, onSubmit) {
    super(app);
    this.title = title;
    this.value = value;
    this.onSubmit = onSubmit;
  }
  onOpen() {
    this.titleEl.setText(this.title);
    const input = this.contentEl.createEl("input", { type: "text", cls: "folder-mount-input", value: this.value });
    const done = () => {
      this.close();
      this.onSubmit(input.value);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) done();
    });
    new Setting(this.contentEl).addButton((b) => b.setButtonText("만들기").setCta().onClick(done));
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }
  onClose() {
    this.contentEl.empty();
  }
}

// ─────────────────────────────── 마운트 모달: 경로 입력 또는 Finder에서 끌어다 놓기
class MountModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("folder-mount-modal");
    contentEl.createEl("h3", { text: "폴더 마운트" });

    const drop = contentEl.createDiv({ cls: "folder-mount-drop", text: "Finder에서 폴더를 여기로 끌어다 놓으세요" });
    const input = contentEl.createEl("input", {
      type: "text",
      cls: "folder-mount-input",
      attr: { placeholder: "또는 경로 입력: ~/Documents/notes" },
    });

    const submit = async (p) => {
      if (!p) return;
      this.close();
      await this.plugin.mountAndReveal(p);
    };

    drop.addEventListener("dragover", (e) => {
      e.preventDefault();
      drop.addClass("is-over");
    });
    drop.addEventListener("dragleave", () => drop.removeClass("is-over"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.removeClass("is-over");
      const file = e.dataTransfer && e.dataTransfer.files[0];
      if (file) submit(pathFromDroppedFile(file));
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) submit(input.value);
    });

    new Setting(contentEl).addButton((b) => b.setButtonText("마운트").setCta().onClick(() => submit(input.value)));

    setTimeout(() => input.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class UnmountSuggestModal extends FuzzySuggestModal {
  constructor(plugin, mounts) {
    super(plugin.app);
    this.plugin = plugin;
    this.mounts = mounts;
    this.setPlaceholder("해제할 마운트 선택 (원본 폴더는 그대로 남습니다)");
  }
  getItems() {
    return this.mounts;
  }
  getItemText(m) {
    return `${m.name}  →  ${m.target}${m.broken ? "  (원본 없음)" : ""}`;
  }
  onChooseItem(m) {
    this.plugin.unmount(m);
  }
}

// ─────────────────────────────── 설정 탭
class FolderMountSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("마운트 폴더")
      .setDesc("볼트 안에서 마운트 링크를 모아 둘 폴더. 바꾸면 기존 링크는 예전 폴더에 그대로 남습니다.")
      .addText((t) =>
        t
          .setPlaceholder(DEFAULT_SETTINGS.mountRoot)
          .setValue(this.plugin.settings.mountRoot)
          .onChange(async (v) => {
            this.plugin.settings.mountRoot = v.trim() || DEFAULT_SETTINGS.mountRoot;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("파일 탐색기에서 숨기기")
      .setDesc("기본 파일 탐색기에서 마운트 폴더를 숨기고, 리본의 '마운트 폴더' 패널에서만 보여 줍니다.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.hideInExplorer).onChange(async (v) => {
          this.plugin.settings.hideInExplorer = v;
          await this.plugin.saveSettings();
        })
      );

    containerEl.createEl("h3", { text: "마운트된 폴더" });
    const mounts = this.plugin.listMounts();
    if (mounts.length === 0) {
      containerEl.createEl("p", { text: "없음. 명령 팔레트에서 '폴더 마운트…' 를 실행하세요.", cls: "setting-item-description" });
    }
    for (const m of mounts) {
      new Setting(containerEl)
        .setName(m.name + (m.broken ? " (원본 없음)" : ""))
        .setDesc(m.target)
        .addButton((b) =>
          b.setButtonText("해제").onClick(() => {
            this.plugin.unmount(m);
            this.display();
          })
        );
    }

    containerEl.createEl("h3", { text: "Finder에서 바로 열기" });
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "아래 주소를 열면 폴더를 마운트하고 '마운트 폴더' 패널에서 보여 줍니다. 레포의 folder-mount/finder 안내를 따라 Finder 빠른 동작으로 등록할 수 있습니다.",
    });
    containerEl.createEl("code", {
      text: `obsidian://folder-mount?vault=${encodeURIComponent(this.app.vault.getName())}&path=<URL 인코딩한 절대 경로>`,
    });
  }
}

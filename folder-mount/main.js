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
  autoReveal: false, // 기본 파일 탐색기가 없을 때만 쓰는 '현재 파일 자동 표시' 값 (있으면 그쪽 값을 따름)
  autoSwitchTab: true, // 연 파일에 맞춰 '마운트 폴더' ↔ 기본 '파일' 탭 전환
};

const VIEW_TYPE = "folder-mount-view";
const EXTERNAL_PREFIX = "file:";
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

// OS 폴더 선택 창. 고른 절대 경로, 취소하면 null
async function pickFolder() {
  let remote = null;
  try {
    remote = require("electron").remote || null;
  } catch (e) {
    /* 아래에서 다시 시도 */
  }
  if (!remote) {
    try {
      remote = require("@electron/remote");
    } catch (e) {
      /* 없음 */
    }
  }
  if (remote && remote.dialog) {
    const r = await remote.dialog.showOpenDialog(remote.getCurrentWindow(), {
      title: "마운트할 폴더 선택",
      buttonLabel: "마운트",
      properties: ["openDirectory"],
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  }
  // 예비: 브라우저 폴더 선택 (안의 파일 경로로 폴더 경로를 거꾸로 구함. 빈 폴더는 못 고름)
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      if (!f) return resolve(null);
      const abs = pathFromDroppedFile(f);
      const rel = f.webkitRelativePath || "";
      if (!abs || !rel || !abs.endsWith(rel)) return resolve(null);
      resolve(abs.slice(0, abs.length - rel.length) + rel.split("/")[0]);
    });
    input.click();
  });
}

function hasExternalFiles(e) {
  return !!(e.dataTransfer && e.dataTransfer.types.includes("Files"));
}

function droppedPaths(e) {
  return Array.from(e.dataTransfer.files).map(pathFromDroppedFile).filter(Boolean);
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

    // Finder 등 밖에서 연 파일이 마운트한 원본 폴더 안에 있으면, 낱개 파일 대신 마운트 경로로 엶
    this.installOpenFileHook();
    this.app.workspace.onLayoutReady(() => {
      this.removeDuplicateViews();
      this.registerEvent(this.app.workspace.on("layout-change", () => this.removeDuplicateViews()));
      this.installOpenFileHook();
      this.redirectExternalFile(this.app.workspace.getActiveFile()); // 파일로 앱이 켜진 경우
    });

    // 파일을 열 때마다 (탭 사이를 오갈 때 포함)
    // - 밖에서 열린 낱개 파일이 마운트 안 파일이면 마운트 경로로 바꿔 열기 (앱이 꺼져 있다가 파일로 켜진 경우 등)
    // - 마운트 안 파일이면 패널을 그 마운트로 옮기고 상위 폴더 펼치기
    // - 사이드바 탭 전환: 마운트 안 파일 → '마운트 폴더', 그 밖의 볼트 파일 → 기본 '파일'
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (this.redirectExternalFile(file)) return;
        this.focusMountOf(file);
        this.syncSidebarTab(file);
      })
    );

    this.addSettingTab(new FolderMountSettingTab(this));
  }

  // Obsidian 1.14+ 는 볼트 밖 파일을 'file:/절대/경로' 라는 가짜 경로로 엶
  isExternal(file) {
    return !!file && file.path.startsWith(EXTERNAL_PREFIX);
  }

  isInMount(file) {
    return !!file && file.path.startsWith(this.mountRootVaultPath + "/");
  }

  // 파일이 들어 있는 마운트 이름 (마운트 안 파일이 아니면 null)
  mountNameOf(file) {
    if (!this.isInMount(file)) return null;
    const rest = file.path.slice(this.mountRootVaultPath.length + 1);
    const i = rest.indexOf("/");
    return i > 0 ? rest.slice(0, i) : null;
  }

  // 밖의 절대 경로 → 마운트 안의 같은 파일 (원본 폴더 밖이거나 아직 인덱싱 전이면 null)
  mountFileForPath(absPath) {
    if (typeof absPath !== "string" || !path.isAbsolute(absPath)) return null;
    const real = realpathOrNull(absPath) || absPath;
    for (const m of this.listMounts()) {
      if (m.broken) continue;
      const mReal = realpathOrNull(m.target) || m.target;
      if (real === mReal || !isSameOrInside(real, mReal)) continue;
      const rel = path.relative(mReal, real).split(path.sep).join("/");
      const f = this.app.vault.getAbstractFileByPath(normalizePath(`${m.vaultPath}/${rel}`));
      if (f instanceof TFile) return f;
    }
    return null;
  }

  // Obsidian 이 밖에서 받은 파일을 여는 함수(window.OBS_OPEN_FILE)를 감쌈.
  // 앱이 켜져 있을 때 Finder에서 연 파일은 여기로 들어와, 낱개 파일 대신 마운트 경로로 새 탭에서 열림
  installOpenFileHook() {
    const orig = window.OBS_OPEN_FILE;
    if (typeof orig !== "function" || orig.folderMountHook) return;
    const plugin = this;
    const hook = function (absPath) {
      // 마운트 안 파일은 마운트 경로로, 볼트 안 일반 파일도 (기본은 지금 탭을 바꾸지만) 새 탭으로.
      // 그 밖의 볼트 밖 파일은 Obsidian 이 원래대로 새 탭에 낱개로 엶
      const vault = plugin.app.vault;
      const f =
        plugin.mountFileForPath(absPath) ||
        (typeof vault.resolveFilePath === "function" ? vault.resolveFilePath(absPath) : null);
      if (f && plugin.app.viewRegistry.getTypeByExtension(f.extension)) {
        plugin.app.workspace.getLeaf("tab").openFile(f, { active: true });
        return;
      }
      return orig.apply(this, arguments);
    };
    hook.folderMountHook = true;
    window.OBS_OPEN_FILE = hook;
    this.register(() => {
      if (window.OBS_OPEN_FILE === hook) window.OBS_OPEN_FILE = orig;
    });
  }

  // 이미 낱개로 열린 밖의 파일이 마운트 안 파일이면, 그 탭에서 마운트 경로로 다시 엶
  redirectExternalFile(file) {
    if (!this.isExternal(file)) return false;
    const f = this.mountFileForPath(file.path.slice(EXTERNAL_PREFIX.length));
    if (!f) return false;
    let leaf = null;
    this.app.workspace.iterateAllLeaves((l) => {
      if (!leaf && l.view && l.view.file === file) leaf = l;
    });
    (leaf || this.app.workspace.getLeaf("tab")).openFile(f, { active: true });
    return true;
  }

  // ── '현재 파일 자동 표시': 기본 파일 탐색기와 같은 값을 함께 씀
  // 기본 탐색기는 이 값을 플러그인 설정이 아니라 자기 화면 상태(view.autoRevealFile)에 두고 workspace 배치와 함께 저장함
  get explorerLeaf() {
    return this.app.workspace.getLeavesOfType("file-explorer")[0] || null;
  }

  getAutoReveal() {
    const leaf = this.explorerLeaf;
    if (!leaf) return !!this.settings.autoReveal; // 파일 탐색기 코어 플러그인이 꺼져 있으면 자체 값
    const v = leaf.view;
    if (v && typeof v.autoRevealFile === "boolean") return v.autoRevealFile;
    const st = leaf.getViewState().state || {}; // 아직 안 열린(지연 로드된) 탐색기는 저장된 상태에서 읽음
    return st.autoReveal === true;
  }

  async setAutoReveal(value) {
    const leaf = this.explorerLeaf;
    if (!leaf) {
      this.settings.autoReveal = value;
      await this.saveData(this.settings);
    } else if (leaf.view && typeof leaf.view.setAutoReveal === "function") {
      // 기본 탐색기 버튼을 누른 것과 같게: 값 바꾸고, 켜면 지금 파일 표시, 배치 저장
      leaf.view.setAutoReveal(value);
      if (value && typeof leaf.view.revealActiveFile === "function") leaf.view.revealActiveFile();
      this.app.workspace.requestSaveLayout();
    } else {
      const vs = leaf.getViewState();
      await leaf.setViewState(Object.assign({}, vs, { state: Object.assign({}, vs.state, { autoReveal: value }) }));
    }
    for (const l of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (l.view instanceof MountView) l.view.updateAutoRevealButton();
    }
  }

  // 마운트 안 파일을 열면: 패널이 그 마운트로 들어가고,
  // '현재 파일 자동 표시'가 켜져 있으면 파일의 상위 폴더를 모두 펼침
  // (패널이 아직 안 열렸어도 설정에 남겨 두어, 열리면 그 상태로 보임)
  focusMountOf(file, reveal = this.getAutoReveal()) {
    const name = this.mountNameOf(file);
    if (!name) return;
    const s = this.settings;
    const mountPath = normalizePath(`${this.mountRootVaultPath}/${name}`);
    const set = new Set(s.expanded[name] || []);
    const before = set.size;
    if (reveal) for (let p = file.parent; p && p.path.startsWith(mountPath + "/"); p = p.parent) set.add(p.path);
    if (s.currentMount === name && set.size === before) return;
    s.currentMount = name;
    s.expanded[name] = Array.from(set);
    this.saveData(s);
  }

  // 두 패널이 사이드바의 같은 탭 묶음에 있을 때만, 그리고 사이드바가 펼쳐져 있을 때만 전환
  // (따로 떨어져 있으면 둘 다 보이니 바꿀 필요가 없고, 접힌 사이드바를 멋대로 열지 않음)
  syncSidebarTab(file) {
    if (!this.settings.autoSwitchTab || !(file instanceof TFile) || this.isExternal(file)) return;
    const { workspace } = this.app;
    const mountLeaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    const explorerLeaf = workspace.getLeavesOfType("file-explorer")[0];
    if (!mountLeaf || !explorerLeaf || mountLeaf.parent !== explorerLeaf.parent) return;

    const target = this.isInMount(file) ? mountLeaf : explorerLeaf;
    const root = target.getRoot();
    if (root && root.collapsed) return;
    if (target.parent && target.parent.children) {
      // 이미 앞에 있는 탭이면 그대로
      const tabs = target.parent;
      if (tabs.children[tabs.currentTab] === target) return;
    }
    workspace.revealLeaf(target);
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
    // 앱이 켜지는 중(배치 복원 전)에 Finder 요청이 오면 기존 패널을 못 찾아 하나 더 만들게 됨 → 복원 뒤에 찾음
    await new Promise((r) => workspace.onLayoutReady(r));
    this.removeDuplicateViews();
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeftLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
    return leaf.view instanceof MountView ? leaf.view : null;
  }

  // 마운트 패널은 하나만. 플러그인을 다시 불러오는 동안 Obsidian 이 패널을 잠깐 빈 화면으로 바꿔 두는데,
  // 그 틈에 열기 요청이 오면 패널이 하나 더 생길 수 있음 → 배치가 바뀔 때마다 첫 번째만 남기고 닫음
  removeDuplicateViews() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    for (const leaf of leaves.slice(1)) leaf.detach();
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
    // 기본 탐색기에서 '현재 파일 자동 표시'를 바꾸면 배치가 저장되며 layout-change 가 옴 → 버튼 상태 맞춤
    this.registerEvent(this.app.workspace.on("layout-change", () => this.updateAutoRevealButton()));

    // Finder 에서 끌어다 놓기
    // - 첫 화면(카드 목록): 폴더를 마운트
    // - 마운트 안(트리): attachDropHandler 가 처리 (외부 파일은 복사, 볼트 안 파일은 이동)
    //   트리 밖(헤더 등)에 놓으면 마운트 최상위로 복사
    this.containerEl.addEventListener("dragover", (e) => {
      if (!hasExternalFiles(e)) return;
      e.preventDefault();
      if (!this.current) this.containerEl.addClass("folder-mount-drag-over");
    });
    this.containerEl.addEventListener("dragleave", (e) => {
      if (this.containerEl.contains(e.relatedTarget)) return;
      this.containerEl.removeClass("folder-mount-drag-over");
      this.hoverFolder(null); // 패널 밖으로 나가면 폴더 자동 펼침 취소
    });
    this.containerEl.addEventListener("drop", (e) => {
      this.containerEl.removeClass("folder-mount-drag-over");
      if (e.defaultPrevented || !hasExternalFiles(e)) return;
      e.preventDefault();
      const paths = droppedPaths(e);
      const cur = this.current;
      if (cur) this.copyIntoFolder(paths, cur.folder);
      else for (const p of paths) this.plugin.mountAndReveal(p);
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
    this.renderedMount = cur ? cur.mount.name : null;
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
    this.autoRevealButtonEl = this.headerButton(buttons, "gallery-vertical", "현재 파일 자동 표시", async () => {
      const on = !this.plugin.getAutoReveal();
      await this.plugin.setAutoReveal(on);
      if (on) this.onFileOpen(this.app.workspace.getActiveFile(), true);
    });
    this.updateAutoRevealButton();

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
    this.attachDropHandler(tree, folder, false);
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
    return this.isSupportedExtension(file.extension);
  }

  // Obsidian 이 열 수 있는 확장자인지 (md, 이미지, pdf 등. 플러그인이 등록한 확장자 포함)
  isSupportedExtension(ext) {
    const reg = this.app.viewRegistry;
    if (reg && typeof reg.isExtensionRegistered === "function") {
      return reg.isExtensionRegistered(ext) || reg.isExtensionRegistered(ext.toLowerCase());
    }
    return FALLBACK_EXTS.has(ext.toLowerCase());
  }

  // 복사해도 되는 파일: Obsidian 이 열 수 있는 형식만
  isCopyableFile(name) {
    const ext = path.extname(name).slice(1);
    return !!ext && this.isSupportedExtension(ext);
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
    this.makeDraggable(self, folder);
    // 기본 탐색기처럼 폴더 블록 전체(제목 + 펼친 하위 항목)가 놓기 영역. 하위 파일 위·사이 빈 틈도 이 폴더로
    this.attachDropHandler(item, folder, true);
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
    this.makeDraggable(self, file);
  }

  // 기본 파일 탐색기와 같은 우클릭 메뉴
  // 새 노트·새 폴더·새 탭에서 열기·이름 바꾸기·복사본 만들기·삭제는 탐색기가 직접 넣는 항목이라 여기서 만들고,
  // 나머지(다른 폴더로 이동, 북마크, 경로 복사, Finder에서 보기 등)는 file-menu 이벤트로 Obsidian·플러그인이 채움
  showFileMenu(e, file) {
    e.preventDefault();
    const menu = new Menu();
    if (typeof menu.addSections === "function") {
      menu.addSections(["title", "open", "action-primary", "action", "info", "info.copy", "view", "system", "", "danger"]);
    }
    const item = (section, title, icon, onClick, warning) =>
      menu.addItem((i) => {
        if (typeof i.setSection === "function") i.setSection(section);
        i.setTitle(title).setIcon(icon).onClick(onClick);
        if (warning && typeof i.setWarning === "function") i.setWarning(true);
      });

    if (file instanceof TFolder) {
      const root = this.current ? this.current.folder : file;
      item("action-primary", "새 노트", "lucide-edit", () => this.newNote(root, file));
      item("action-primary", "새 폴더", "lucide-folder-open", () => this.newFolder(root, file));
    } else {
      item("open", "새 탭에서 열기", "lucide-file-plus", () => this.app.workspace.getLeaf("tab").openFile(file));
      item("open", "오른쪽에 열기", "lucide-separator-vertical", () => this.app.workspace.getLeaf("split").openFile(file));
    }
    item("action", "복사본 만들기", "lucide-files", () => this.makeCopy(file));
    item("danger", "이름 바꾸기", "lucide-edit-3", () => this.renameFile(file));
    item("danger", "삭제", "lucide-trash-2", () => this.deleteFile(file), true);

    this.app.workspace.trigger("file-menu", menu, file, "file-explorer-context-menu", null);
    if (typeof menu.setParentElement === "function") menu.setParentElement(e.currentTarget);
    menu.showAtMouseEvent(e);
  }

  async makeCopy(file) {
    const parent = file.parent ? file.parent.path : "/";
    const dest = this.uniqueChildPath(parent, file.name, file instanceof TFolder);
    try {
      const copy = await this.app.vault.copy(file, dest);
      if (copy instanceof TFile) this.expandTo(copy);
      this.render();
    } catch (e) {
      new Notice(`복사본 만들기 실패: ${e.message}`);
    }
  }

  renameFile(file) {
    const fm = this.app.fileManager;
    if (typeof fm.promptForFileRename === "function") return fm.promptForFileRename(file);
    const isMd = file instanceof TFile && file.extension === "md";
    new NameModal(this.app, "이름 바꾸기", isMd ? file.basename : file.name, async (name) => {
      const clean = name.trim().replace(/[\\/:]/g, "_");
      if (!clean) return;
      const parent = file.parent ? file.parent.path : "";
      const p = normalizePath(`${parent}/${clean}${isMd ? ".md" : ""}`);
      if (p === file.path) return;
      if (this.app.vault.getAbstractFileByPath(p)) {
        new Notice("같은 이름이 이미 있습니다.");
        return;
      }
      await fm.renameFile(file, p);
    }, "바꾸기").open();
  }

  // Obsidian 설정(삭제 확인, 시스템 휴지통/.trash)을 그대로 따름
  async deleteFile(file) {
    const fm = this.app.fileManager;
    if (typeof fm.promptForDeletion === "function") return fm.promptForDeletion(file);
    if (!window.confirm(`'${file.name}' 을(를) 삭제할까요?`)) return;
    await fm.trashFile(file);
  }

  // ── 드래그 앤 드롭 (기본 파일 탐색기와 같은 Obsidian dragManager 사용)
  // 끌면: 에디터에 놓아 링크 넣기, 다른 패널·폴더로 옮기기 등 Obsidian 이 아는 드래그가 됨
  makeDraggable(el, file) {
    const dm = this.app.dragManager;
    if (!dm || typeof dm.handleDrag !== "function") return;
    dm.handleDrag(el, (e) => {
      if (typeof dm.updateSource === "function") dm.updateSource([el], "is-being-dragged");
      return file instanceof TFolder ? dm.dragFolder(e, file, "folder-mount-view") : dm.dragFile(e, file, "folder-mount-view");
    });
  }

  // 놓기: Finder 파일은 복사, 볼트 안 파일·폴더는 이 폴더로 이동
  // 강조는 el 에 is-being-dragged-over 를 붙임 (.nav-folder 는 Obsidian 기본 스타일, 최상위 트리는 기본처럼 강조 없음)
  attachDropHandler(el, folder, expandOnHover) {
    const dm = this.app.dragManager;
    if (!dm || typeof dm.handleDrop !== "function") return;
    dm.handleDrop(
      el,
      (e, draggable, isOver) => {
        if (!draggable) {
          if (!hasExternalFiles(e)) return;
          if (isOver) this.hoverFolder(expandOnHover ? folder : null);
          else {
            this.hoverFolder(null);
            this.copyIntoFolder(droppedPaths(e), folder);
          }
          return { dropEffect: "copy", hoverEl: el, hoverClass: "is-being-dragged-over" };
        }

        let files = [];
        if (["file", "folder", "link"].includes(draggable.type)) files = draggable.file ? [draggable.file] : [];
        else if (draggable.type === "files") files = draggable.files || [];
        if (files.length === 0 || !files.every((f) => this.canMoveInto(f, folder))) return;

        if (isOver) this.hoverFolder(expandOnHover ? folder : null);
        else {
          this.hoverFolder(null);
          this.moveInto(files, folder);
        }
        return {
          action: `'${folder.name}' 폴더로 이동`,
          dropEffect: "move",
          hoverEl: el,
          hoverClass: "is-being-dragged-over",
        };
      },
      true
    );
  }

  // 접힌 폴더 위에 잠시 머무르면 펼침 (기본 탐색기처럼 0.75초)
  hoverFolder(folder) {
    const p = folder ? folder.path : null;
    if (this.hoverPath === p) return;
    this.hoverPath = p;
    window.clearTimeout(this.hoverTimer);
    if (!p) return;
    this.hoverTimer = window.setTimeout(() => {
      if (this.hoverPath !== p) return;
      const set = this.expanded;
      if (set.has(p)) return;
      set.add(p);
      this.setExpanded(set);
      this.render();
    }, 750);
  }

  // 마운트 링크 자체나 마운트 폴더는 옮기지 않음 (원본 대신 링크가 옮겨지는 일 방지)
  isProtected(file) {
    const root = this.plugin.mountRootVaultPath;
    if (file.path === root || file.path === "/" || !file.path) return true;
    return file instanceof TFolder && file.parent && file.parent.path === root;
  }

  canMoveInto(file, folder) {
    if (!(file instanceof TFile || file instanceof TFolder) || this.isProtected(file)) return false;
    if (file === folder) return false;
    if (file instanceof TFolder && folder.path.startsWith(file.path + "/")) return false;
    return true;
  }

  async moveInto(files, folder) {
    // 함께 끈 폴더 안의 항목은 폴더와 같이 옮겨지므로 뺌
    const top = files.filter((f) => !files.some((o) => o !== f && o instanceof TFolder && f.path.startsWith(o.path + "/")));
    let moved = 0;
    for (const f of top) {
      if (f.parent === folder) continue;
      const dest = this.uniqueChildPath(folder.path, f.name, f instanceof TFolder);
      try {
        await this.app.fileManager.renameFile(f, dest);
        moved++;
      } catch (e) {
        new Notice(`이동 실패: ${f.name} (${e.message})`);
      }
    }
    if (moved === 0) return;
    const cur = this.current;
    if (cur && folder.path !== cur.folder.path) {
      const set = this.expanded;
      set.add(folder.path);
      this.setExpanded(set);
    }
    this.render();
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

  async newNote(root, dir = this.targetFolder(root)) {
    const file = await this.app.vault.create(this.uniquePath(dir.path, "Untitled", ".md"), "");
    this.expandTo(file);
    await this.app.workspace.getLeaf(false).openFile(file, { state: { mode: "source" }, eState: { rename: "all" } });
  }

  newFolder(root, dir = this.targetFolder(root)) {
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

  // 겹치지 않는 이름 ("이름 1.확장자", "이름 2.확장자" …)
  uniqueChildPath(dir, name, isDir) {
    const ext = isDir ? "" : path.extname(name);
    const base = ext ? name.slice(0, -ext.length) : name;
    return this.uniquePath(dir, base, ext);
  }

  // 원본은 그대로 두고 Obsidian vault API 로 복사 (그래야 바로 인덱싱되고 트리에 나타남)
  async copyIntoFolder(srcPaths, folder) {
    const folderReal = realpathOrNull(path.join(this.plugin.vaultBase, folder.path));
    let copied = 0;
    let skipped = 0;
    let lastFile = null;
    for (const src of srcPaths) {
      let st;
      try {
        st = fs.statSync(src);
      } catch (e) {
        new Notice(`찾을 수 없습니다: ${src}`);
        continue;
      }
      if (!st.isDirectory() && !this.isCopyableFile(src)) {
        skipped++;
        continue;
      }
      if (st.isDirectory() && folderReal && isSameOrInside(folderReal, realpathOrNull(src) || src)) {
        new Notice(`폴더를 자기 안으로 복사할 수 없습니다: ${path.basename(src)}`);
        continue;
      }
      try {
        const dest = this.uniqueChildPath(folder.path, path.basename(src), st.isDirectory());
        const r = await this.copyEntry(src, dest, st);
        lastFile = r.file;
        skipped += r.skipped;
        copied++;
      } catch (e) {
        new Notice(`복사 실패: ${path.basename(src)} (${e.message})`);
      }
    }
    if (skipped > 0) new Notice(`Obsidian이 지원하지 않는 형식이라 ${skipped}개 파일은 복사하지 않았습니다.`);
    if (copied === 0) return;

    const set = this.expanded;
    if (folder.path !== (this.current && this.current.folder.path)) set.add(folder.path);
    this.setExpanded(set);
    this.selectedFolder = folder.path;
    this.render();
    if (copied === 1 && lastFile instanceof TFile) {
      const el = this.contentEl.querySelector(`.nav-file-title[data-path="${CSS.escape(lastFile.path)}"]`);
      if (el) el.scrollIntoView({ block: "nearest" });
    }
  }

  // 폴더는 통째로 따라 들어가되, 안의 파일도 지원 형식만 복사. 숨김 파일(.DS_Store, .git 등)은 건너뜀
  // 반환: { file: 만든 TFile/TFolder, skipped: 건너뛴 파일 수 }
  async copyEntry(src, dest, st) {
    const vault = this.app.vault;
    if (st.isDirectory()) {
      await vault.createFolder(dest);
      let skipped = 0;
      for (const name of fs.readdirSync(src)) {
        if (name.startsWith(".")) continue;
        const childSrc = path.join(src, name);
        let childSt;
        try {
          childSt = fs.statSync(childSrc);
        } catch (e) {
          continue; // 깨진 링크 등은 건너뜀
        }
        if (!childSt.isDirectory() && !this.isCopyableFile(name)) {
          skipped++;
          continue;
        }
        const r = await this.copyEntry(childSrc, normalizePath(`${dest}/${name}`), childSt);
        skipped += r.skipped;
      }
      return { file: vault.getAbstractFileByPath(dest), skipped };
    }
    const buf = fs.readFileSync(src);
    const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return { file: await vault.createBinary(dest, data), skipped: 0 };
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

  updateAutoRevealButton() {
    if (this.autoRevealButtonEl) this.autoRevealButtonEl.toggleClass("is-active", this.plugin.getAutoReveal());
  }

  // 마운트 안 파일이면 plugin.focusMountOf 가 이미 그 마운트로 옮겨 둠 (자동 표시가 켜져 있으면 상위 폴더도 펼쳐 둠)
  // → 다시 그리고, 자동 표시가 켜져 있으면 보이게 스크롤
  // fromButton: 버튼으로 막 켠 경우라 지금 파일을 여기서 펼쳐야 함
  onFileOpen(file, fromButton = false) {
    if (!this.plugin.mountNameOf(file)) {
      this.markActive();
      return;
    }
    if (fromButton) this.plugin.focusMountOf(file, true);
    if (this.renderedMount !== this.settings.currentMount) this.selectedFolder = null;
    this.render();
    if (!this.plugin.getAutoReveal()) return;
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
  constructor(app, title, value, onSubmit, buttonText = "만들기") {
    super(app);
    this.buttonText = buttonText;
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
    new Setting(this.contentEl).addButton((b) => b.setButtonText(this.buttonText).setCta().onClick(done));
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }
  onClose() {
    this.contentEl.empty();
  }
}

// ─────────────────────────────── 마운트 모달: Finder에서 끌어다 놓기 또는 폴더 선택 창
class MountModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("folder-mount-modal");
    contentEl.createEl("h3", { text: "폴더 마운트" });

    const drop = contentEl.createDiv({ cls: "folder-mount-drop" });
    drop.createDiv({ text: "Finder에서 폴더를 여기로 끌어다 놓거나" });
    const pick = drop.createEl("button", { text: "폴더 선택", cls: "mod-cta folder-mount-pick" });
    pick.addEventListener("click", async () => {
      const p = await pickFolder();
      if (p) submit(p);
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

    setTimeout(() => pick.focus(), 0);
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

    new Setting(containerEl)
      .setName("파일에 맞춰 탭 전환")
      .setDesc("마운트 안의 파일을 열면 '마운트 폴더' 탭으로, 그 밖의 볼트 파일을 열면 기본 '파일' 탭으로 바꿉니다. 두 패널이 같은 탭 묶음에 있을 때만 동작합니다.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoSwitchTab).onChange(async (v) => {
          this.plugin.settings.autoSwitchTab = v;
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

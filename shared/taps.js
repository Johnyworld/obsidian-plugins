// iOS: 버튼을 연타하면 블록 바깥에 커서가 생기면서 노트 편집기에 포커스가 가고 키보드가 올라옴
// 탭의 기본 동작을 막고 click 만 직접 보냄. 입력칸은 포커스를 받아야 하므로 그대로 둠
const TAP_MOVE = 20; // 손가락이 이보다(px) 움직이면 탭이 아님
const TAP_AGAIN_MS = 700; // 탭하고 이 시간 안에는 연타 중으로 봄
let lastTap = -Infinity; // 블록 안을 마지막으로 탭한 시각. 저장으로 블록이 새로 그려져도 이어지게 전역에 둠
const FIELD = "select, textarea, input:not([type='checkbox'])";

// state.touching: 손가락이 닿아 있는지. 누르고 있는 버튼에는 is-pressed 가 붙음
function ownTaps(root, state) {
  const starts = new Map(); // 손가락 id → 누른 자리와 버튼
  const release = (t) => {
    const start = starts.get(t.identifier);
    starts.delete(t.identifier);
    state.touching = starts.size > 0;
    start?.button?.removeClass("is-pressed");
    return start;
  };
  root.addEventListener(
    "touchstart",
    (e) => {
      for (const t of e.changedTouches) {
        const button = t.target.closest("button");
        button?.addClass("is-pressed");
        starts.set(t.identifier, { x: t.clientX, y: t.clientY, button });
      }
      state.touching = true;
      // 연타 중이면 누르는 순간부터 막음. 첫 탭은 스크롤일 수 있으므로 막지 않음
      if (e.cancelable && !e.target.closest(FIELD) && performance.now() - lastTap < TAP_AGAIN_MS) e.preventDefault();
    },
    { passive: false }
  );
  root.addEventListener("touchcancel", (e) => [...e.changedTouches].forEach(release));
  root.addEventListener("touchend", (e) => {
    for (const t of e.changedTouches) {
      const start = release(t);
      if (!start || !e.cancelable) continue; // 스크롤이 시작됐으면 취소할 수 없음
      if (t.target.closest(FIELD)) {
        lastTap = -Infinity; // 입력칸은 키보드가 올라와야 함
        continue;
      }
      e.preventDefault();
      lastTap = performance.now();
      if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > TAP_MOVE) continue;
      // 기본 동작이 없으니 입력 중이던 칸에서도 직접 나옴
      const active = root.ownerDocument.activeElement;
      if (active !== root && root.contains(active) && active.matches(FIELD)) active.blur();
      t.target.closest("button, input, label")?.click();
    }
  });
}

// rootSelector: 블록의 바깥 요소 (".goal-dash" 등)
// 그래도 연타 중에 블록을 담은 편집기가 포커스를 받으면 바로 되돌림. 블록 바깥을 직접 탭한 것은 그대로 둠
function guardEditorFocus(plugin, rootSelector) {
  plugin.registerDomEvent(document, "touchstart", (e) => !e.target.closest?.(rootSelector) && (lastTap = -Infinity), { capture: true, passive: true });
  plugin.registerDomEvent(
    document,
    "focusin",
    (e) => {
      if (performance.now() - lastTap < TAP_AGAIN_MS && e.target.isContentEditable && e.target.querySelector(rootSelector)) e.target.blur();
    },
    true
  );
}

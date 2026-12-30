// obsidian 의 setIcon 을 씀. 모양은 ghost-field.css
// ─────────────────────────────── 숫자 입력칸
// 글자처럼 보이다가 마우스를 올리거나 입력할 때만 배경이 생기는 칸. 폭은 글자 수에 맞춰 바뀜
// 최소 폭은 한 글자, placeholder 가 있으면 placeholder 의 폭 (ghost-field.css)
// 폭 때문에 <input> 대신 contenteditable 을 쓰고, value·select() 를 붙여 <input> 처럼 다룸
// Enter 는 칸을 벗어나고, Esc 는 onCancel 뒤에 벗어남
//   clearable: 마우스를 올리거나 입력할 때 오른쪽에 x 를 보일지. 누르면 onClear
//   cls: 칸과 x 를 감싼 상자에 붙일 클래스
const GHOST_MAX = 8; // 숫자 입력칸에 넣을 수 있는 글자 수
function ghostField(parent, { cls, label, value, placeholder, integer, clearable = false, onCancel, onClear }) {
  const box = parent.createSpan({ cls: `rotein-ghost-box${cls ? ` ${cls}` : ""}`, attr: { "data-placeholder": placeholder ?? "" } });
  const el = box.createSpan({
    cls: "rotein-ghost",
    attr: {
      contenteditable: "plaintext-only",
      role: "textbox",
      tabindex: "0",
      inputmode: integer ? "numeric" : "decimal",
      enterkeyhint: "done",
      autocapitalize: "off",
      spellcheck: "false",
      "aria-label": label,
      "data-placeholder": placeholder ?? "\u200b", // 비어도 높이와 줄 맞춤이 유지되게
    },
  });
  const selection = () => el.ownerDocument.getSelection();
  const selectText = (toEnd) => {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    if (toEnd) range.collapse(false);
    selection().removeAllRanges();
    selection().addRange(range);
  };
  const isFocused = () => el.ownerDocument.activeElement === el;
  Object.defineProperty(el, "value", {
    get: () => el.textContent.replace(/\s+/g, " ").trim(),
    set: (v) => {
      el.textContent = v ?? "";
      if (isFocused()) selectText(true);
    },
  });
  el.select = () => selectText(false);
  el.value = value;

  // 길게 붙여넣어도 줄이 깨지지 않게
  el.addEventListener("beforeinput", (ev) => {
    if (!ev.inputType.startsWith("insert") || ev.isComposing) return;
    const text = ev.data ?? ev.dataTransfer?.getData("text/plain") ?? "";
    if (/^insert(LineBreak|Paragraph)$/.test(ev.inputType) || el.textContent.length - selection().toString().length + text.length > GHOST_MAX) ev.preventDefault();
  });
  el.addEventListener("input", (ev) => {
    if (ev.isComposing) return;
    if (!el.value) el.replaceChildren(); // 지운 뒤 남는 <br> 을 없애 placeholder 가 보이게
    else if (/[\r\n]/.test(el.textContent)) el.value = el.value;
  });
  el.addEventListener("keydown", (ev) => {
    if (ev.isComposing || (ev.key !== "Enter" && ev.key !== "Escape")) return;
    ev.preventDefault();
    if (ev.key === "Escape") onCancel?.();
    el.blur();
  });
  // 처음 누르면 전체 선택. 누를 때 커서가 놓이면서 선택이 풀리므로 뗀 뒤에 다시 선택
  let entering = false;
  el.addEventListener("pointerdown", () => (entering = !isFocused()));
  el.addEventListener("focus", () => el.select());
  el.addEventListener("click", () => {
    if (entering && selection().isCollapsed) el.select();
    entering = false;
  });
  el.addEventListener("blur", () => {
    if (el.contains(selection().anchorNode)) selection().removeAllRanges(); // 벗어난 뒤 선택 표시가 남지 않게
  });

  if (clearable) {
    box.addClass("is-clearable");
    // 키보드로는 칸을 비우면 되므로 탭 순서에서 뺌
    const clear = box.createEl("button", { cls: "rotein-ghost-clear clickable-icon", attr: { "aria-label": `${label} 지우기`, type: "button", tabindex: "-1" } });
    setIcon(clear, "x");
    clear.addEventListener("pointerdown", (ev) => ev.preventDefault()); // 입력 중이던 포커스를 뺏지 않게
    clear.addEventListener("mousedown", (ev) => ev.preventDefault());
    clear.addEventListener("click", () => onClear?.());
  }
  return el;
}

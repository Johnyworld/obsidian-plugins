// 어두운 바탕의 작은 배지. 모양은 badge.css
//   dot: 앞에 찍을 점의 색 ("#e5484d", "var(--…)"). 없으면 점을 찍지 않음
//   tag: 누를 수 있는 배지면 "button"
function badge(parent, { text, dot, tag = "span", cls = "", attr } = {}) {
  const el = parent.createEl(tag, { cls: `rotein-badge${dot ? " has-dot" : ""}${cls ? ` ${cls}` : ""}`, text, attr });
  if (dot) el.style.setProperty("--rotein-badge-dot", dot);
  return el;
}

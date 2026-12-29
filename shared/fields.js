// 블록 한 줄의 칸을 읽고 씀
function parseNumber(text) {
  const t = String(text ?? "").trim().replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(t) ? +t : null;
}

// 쉼표로 나눔. "따옴표" 와 {중괄호} 안의 쉼표는 나누지 않음. 짝이 안 맞으면 null
function splitFields(line) {
  const out = [];
  let cur = "", quoted = false, brace = false, atStart = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      cur += ch;
      if (ch === '"') {
        if (line[i + 1] === '"') cur += line[++i];
        else quoted = false;
      }
      continue;
    }
    if (ch === "," && !brace) {
      out.push(cur.trim());
      cur = "";
      atStart = true;
      continue;
    }
    cur += ch;
    if (ch === '"' && atStart) quoted = true;
    else if (ch === "{" && atStart && !brace) {
      brace = true;
      continue;
    } else if (ch === "}") brace = false;
    if (ch === ",") atStart = true;
    else if (/\S/.test(ch)) atStart = false;
  }
  if (quoted || brace) return null;
  out.push(cur.trim());
  return out;
}
const unquote = (v) => (/^"[\s\S]*"$/.test(v) && v.length > 1 ? v.slice(1, -1).replace(/""/g, '"') : v);
const quote = (v) => (/[,"{}]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const cleanName = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
// 메모: 줄마다 앞뒤 공백과 빈 줄은 버리고 이어진 공백은 하나로 줄이고, 한 줄에 적히게 줄바꿈은 \n, 역슬래시는 \\ 로 씀
const cleanMemo = (v) => String(v ?? "").split(/\r?\n/).map(cleanName).filter(Boolean).join("\n");
const escapeMemo = (v) => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
const unescapeMemo = (v) => v.replace(/\\([n\\])/g, (_, c) => (c === "n" ? "\n" : c));

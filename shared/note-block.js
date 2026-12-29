// 노트 안의 lang 블록 위치들: { start: 여는 줄, end: 닫는 줄 }
function findBlocks(lines, lang) {
  const out = [];
  let open = null;
  lines.forEach((line, i) => {
    if (open) {
      const c = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (!c || c[1][0] !== open.fence[0] || c[1].length < open.fence.length) return;
      if (open.mine) out.push({ start: open.start, end: i });
      open = null;
      return;
    }
    const o = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (o) open = { fence: o[1], start: i, mine: o[2].toLowerCase() === lang };
  });
  return out;
}

// lineStart 줄에서 여는 블록의 내용을 edit(내용) 이 돌려준 글로 바꾼 노트. 줄이 밀렸어도 블록이 하나뿐이면 그것으로 봄
// 블록을 못 찾거나 edit 이 null 을 돌려주면 null
function editBlock(text, lang, lineStart, edit) {
  const lines = text.split("\n");
  const blocks = findBlocks(lines, lang);
  const b = blocks.find((x) => x.start === lineStart) ?? (blocks.length === 1 ? blocks[0] : null);
  if (!b) return null;
  const body = edit(lines.slice(b.start + 1, b.end).join("\n"));
  if (body == null) return null;
  lines.splice(b.start + 1, b.end - b.start - 1, ...(body ? body.split("\n") : []));
  return lines.join("\n");
}

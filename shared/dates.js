// 날짜는 "2026-12-01" 글자로 다룸. 글자 순서가 곧 날짜 순서
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m: 0-based
const dateKey = (d) => keyOf(d.getFullYear(), d.getMonth(), d.getDate());
const todayKey = () => dateKey(new Date());

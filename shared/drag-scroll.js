// 마우스로 끌어서 가로 스크롤 (5px 넘게 움직여야 끌기로 봄 → 그보다 짧으면 평소 클릭)
// 터치는 브라우저 기본 스크롤을 그대로 씀
const DRAG_SCROLL_PX = 5;
function dragToScroll(scroll) {
  scroll.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    if (scroll.scrollWidth <= scroll.clientWidth) return;
    const sx = e.clientX, sl = scroll.scrollLeft;
    let panning = false;
    const onMove = (ev) => {
      const dx = ev.clientX - sx;
      if (!panning) {
        if (Math.abs(dx) <= DRAG_SCROLL_PX) return;
        panning = true;
        scroll.addClass("is-panning");
      }
      ev.preventDefault();
      scroll.scrollLeft = sl - dx;
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      if (!panning) return;
      scroll.removeClass("is-panning");
      // 끌고 놓을 때 생기는 클릭이 팝오버 열기로 처리되지 않게 한 번 막음
      const block = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      scroll.addEventListener("click", block, { capture: true, once: true });
      setTimeout(() => scroll.removeEventListener("click", block, { capture: true }), 0);
    };
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
  });
}

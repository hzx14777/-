/**
 * 移动端「可点击切换的标签 / 胶囊条」横向滑动手势增强
 *
 * 覆盖管理员端 / 教师端 / 学生端所有标签页与筛选胶囊条：
 * - 手指左右滑：沿用原生水平滚动（CSS 保证 overflow-x:auto + 不换行 + 惯性滚动），
 *   滑动后抑制误触发的点击，避免滑一下却切走了标签；
 * - 鼠标按住左右拖拽（桌面预览 / 调试）同样可以滚动；
 * - 点击某个标签后自动把它滚动到可视区域中间；切换页面后自动把当前选中项滚到可见位置。
 */
export const SWIPE_STRIP_SELECTOR = [
  '.zm-tabs',
  '.m-chips',
  '.m-dl-cat-chips',
  '.notice-dist-chips',
  '.anom-status-chips',
  '.paper-lib-tabs',
  '.paper-pick-filters',
  '.support-chips'
].join(',');

function isStrip(el: Element | null): el is HTMLElement {
  return !!el && el.matches(SWIPE_STRIP_SELECTOR);
}

function stripOf(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest(SWIPE_STRIP_SELECTOR);
  return isStrip(el) ? el : null;
}

function isScrollable(strip: HTMLElement): boolean {
  return strip.scrollWidth - strip.clientWidth > 2;
}

/** 把某个标签滚到标签条可视区中间（只改横向 scrollLeft，不牵动页面纵向滚动） */
function centerItem(strip: HTMLElement, item: HTMLElement, smooth: boolean) {
  if (!isScrollable(strip)) return;
  const sRect = strip.getBoundingClientRect();
  const iRect = item.getBoundingClientRect();
  const target = iRect.left - sRect.left + strip.scrollLeft - (sRect.width - iRect.width) / 2;
  const max = strip.scrollWidth - strip.clientWidth;
  const left = Math.max(0, Math.min(max, target));
  if (Math.abs(left - strip.scrollLeft) < 1) return;
  try {
    strip.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' });
  } catch {
    strip.scrollLeft = left;
  }
}

/** 把当前激活项（.on / aria-selected=true）滚到可见位置：路由切换、异步数据渲染后调用 */
export function revealActiveSwipeTabs(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>(SWIPE_STRIP_SELECTOR).forEach((strip) => {
    if (!isScrollable(strip)) return;
    const active = strip.querySelector<HTMLElement>('.on, [aria-selected="true"]');
    if (active) centerItem(strip, active, false);
  });
}

let installed = false;

export function installSwipeScroll(): () => void {
  if (installed) return () => {};
  installed = true;

  let suppressClickUntil = 0;

  /* ---------- 触摸滑动：记录横向位移，松手后吞掉一次误触点击 ---------- */
  let touch: { strip: HTMLElement; x: number; y: number; moved: boolean } | null = null;

  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      touch = null;
      return;
    }
    const strip = stripOf(e.target);
    if (!strip || !isScrollable(strip)) {
      touch = null;
      return;
    }
    const t = e.touches[0];
    touch = { strip, x: t.clientX, y: t.clientY, moved: false };
  };

  const onTouchMove = (e: TouchEvent) => {
    if (!touch || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - touch.x;
    const dy = t.clientY - touch.y;
    if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) touch.moved = true;
  };

  const onTouchEnd = () => {
    if (touch?.moved) suppressClickUntil = Date.now() + 350;
    touch = null;
  };

  /* ---------- 鼠标拖拽滚动（桌面预览 / 调试），不影响触屏原生手势 ---------- */
  let drag: { strip: HTMLElement; startX: number; startLeft: number; moved: boolean } | null = null;

  const stopDrag = () => {
    if (!drag) return;
    if (drag.moved) suppressClickUntil = Date.now() + 80;
    drag.strip.classList.remove('yj-strip-dragging');
    document.body.classList.remove('yj-strip-dragging-body');
    drag = null;
  };

  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const strip = stripOf(e.target);
    if (!strip || !isScrollable(strip)) return;
    drag = { strip, startX: e.clientX, startLeft: strip.scrollLeft, moved: false };
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(dx) <= 5) return;
      drag.moved = true;
      drag.strip.classList.add('yj-strip-dragging');
      document.body.classList.add('yj-strip-dragging-body');
    }
    e.preventDefault();
    drag.strip.scrollLeft = drag.startLeft - dx;
  };

  /* ---------- 点击：吞掉滑动后的误触点击；正常点击则自动居中该标签 ---------- */
  const onClickCapture = (e: MouseEvent) => {
    /* 手势切换标签时由代码触发的 .click() 不受「滑动后抑制误触」影响 */
    if (!e.isTrusted) return;
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!(e.target instanceof Element)) return;
    const strip = stripOf(e.target);
    if (!strip) return;
    const item = e.target.closest<HTMLElement>('button, a, [role="tab"], [role="button"]');
    if (item && strip.contains(item)) centerItem(strip, item, true);
  };

  document.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
  document.addEventListener('touchmove', onTouchMove, { passive: true, capture: true });
  document.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
  document.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });
  document.addEventListener('mousedown', onMouseDown, true);
  document.addEventListener('mousemove', onMouseMove, true);
  document.addEventListener('mouseup', stopDrag, true);
  window.addEventListener('blur', stopDrag);
  document.addEventListener('click', onClickCapture, true);

  return () => {
    document.removeEventListener('touchstart', onTouchStart, true);
    document.removeEventListener('touchmove', onTouchMove, true);
    document.removeEventListener('touchend', onTouchEnd, true);
    document.removeEventListener('touchcancel', onTouchEnd, true);
    document.removeEventListener('mousedown', onMouseDown, true);
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('mouseup', stopDrag, true);
    window.removeEventListener('blur', stopDrag);
    document.removeEventListener('click', onClickCapture, true);
    installed = false;
  };
}

/**
 * 移动端「同一页面内标签」左右滑动切换手势
 *
 * 替代原先的底栏一级页面左右滑切页：滑动不再跳转路由、底栏与页面头部保持不变，
 * 而是切换当前页面内的标签组（如教师端学情页「历次考试 / 各周题库 / 异常监测」、
 * 学生端课程切换 / 错题分类、管理员端发布 / 方案题库 / 发布组卷 / 异常筛选等）。
 * - 左滑切到下一个标签、右滑切回上一个标签；到达首 / 末标签不越界，不循环；
 * - 保留点击切换与原生纵向滚动，只观察触摸事件，不 preventDefault，不改变页面结构；
 * - 仅在明确横向滑动时触发：单指、横向位移明显大于纵向、达到最小距离、在时长上限内；
 *   起点位于输入框 / 表单 / 拖拽排序区域 / `[data-swipe-nav="off"]` 时忽略，
 *   起点位于其它横向滚动容器（学生首页周考轮播、可横滑表格等）时忽略；
 *   起点位于当前页要切换的标签条上则直接切换标签（而非滚动标签条）；
 *   一次手势只触发一次，触发后吞掉一次可能紧跟的幽灵点击，避免误点页面按钮。
 */

import { revealActiveSwipeTabs } from './swipeScroll';

/** 可被手势识别的单选标签条；带 data-swipe-tabs 的为主标签条，优先命中 */
export const SWIPE_TAB_GROUP_SELECTOR = [
  '[data-swipe-tabs]',
  '.zm-seg',
  '.zm-tabs',
  '.m-chips',
  '.anom-status-chips',
  '.paper-lib-tabs',
  '.paper-pick-filters',
  '.m-dl-tabs'
].join(',');

/** 手势起点落在这些区域时不参与标签切换（保留其原有交互） */
const IGNORE_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[data-swipe-nav="off"]',
  '[data-drag-handle]',
  '[data-sort-id]',
  '.paper-q-item',
  '.paper-q-grip'
].join(',');

/** 起手即锁定方向的位移（px） */
const AXIS_LOCK = 8;
/** 锁定横向时，横向位移至少是纵向的 1.35 倍 */
const AXIS_RATIO = 1.35;
/** 触发切换的位移占内容区宽度的比例（限制在 [48px, 72px]） */
const DIST_RATIO = 0.15;
const MIN_DISTANCE = 48;
const MAX_DISTANCE = 72;
/** 终点横向位移至少是纵向的 1.6 倍 */
const END_RATIO = 1.6;
/** 超过该时长的拖动不视为滑动手势（毫秒） */
const MAX_DURATION = 900;
/** 吞掉滑动后幽灵点击的时间窗（毫秒） */
const CLICK_SUPPRESS_MS = 350;

export type SwipeTabDir = 'prev' | 'next';

interface Gesture {
  id: number;
  x0: number;
  y0: number;
  t0: number;
  axis: 'h' | 'v' | null;
  group: HTMLElement | null;
}

function findTouch(list: TouchList, id: number): Touch | null {
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].identifier === id) return list[i];
  }
  return null;
}

function isVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function tabButtons(group: HTMLElement): HTMLElement[] {
  return Array.from(group.querySelectorAll<HTMLElement>(':scope > button, :scope > [role="tab"], :scope > a')).filter(
    (b) => !b.hasAttribute('disabled') && isVisible(b)
  );
}

function activeIndexOf(buttons: HTMLElement[]): number {
  return buttons.findIndex((b) => b.classList.contains('on') || b.getAttribute('aria-selected') === 'true');
}

/** 查找当前页可切换的标签组：先找显式标记的主标签组，再退回第一个可见且单选高亮的标签条 */
function findSwipeTabGroup(root: HTMLElement): HTMLElement | null {
  const groups = Array.from(root.querySelectorAll<HTMLElement>(SWIPE_TAB_GROUP_SELECTOR)).filter(isVisible);
  for (const group of groups) {
    if (group.hasAttribute('data-swipe-tabs')) {
      const btns = tabButtons(group);
      if (btns.length >= 2 && activeIndexOf(btns) >= 0) return group;
    }
  }
  for (const group of groups) {
    const btns = tabButtons(group);
    if (btns.length >= 2 && activeIndexOf(btns) >= 0) return group;
  }
  return null;
}

/** 起点是否位于「非本次切换目标」的横向滚动容器内（标签条、轮播、可横滑表格等） */
function inHorizontalScroller(target: Element, root: HTMLElement, allowGroup: HTMLElement | null): boolean {
  let el: Element | null = target;
  while (el && el !== root.parentElement) {
    if (allowGroup && el === allowGroup) return false;
    if (el instanceof HTMLElement) {
      const ox = getComputedStyle(el).overflowX;
      if ((ox === 'auto' || ox === 'scroll' || ox === 'overlay') && el.scrollWidth - el.clientWidth > 2) return true;
    }
    el = el.parentElement;
  }
  return false;
}

/** 起点是否位于禁用原生平移的区域（如拖拽排序抓手） */
function inNoPanZone(target: Element, root: HTMLElement): boolean {
  let el: Element | null = target;
  while (el && el !== root) {
    if (el instanceof HTMLElement && getComputedStyle(el).touchAction === 'none') return true;
    el = el.parentElement;
  }
  return false;
}

/**
 * 在 root（移动端内容区）上安装「同页标签左右滑动切换」手势
 * @returns 卸载函数
 */
export function installSwipeTabs(root: HTMLElement): () => void {
  let g: Gesture | null = null;
  let suppressClickUntil = 0;

  const minDistance = () => Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, root.clientWidth * DIST_RATIO));

  const onTouchStart = (e: TouchEvent) => {
    g = null;
    if (e.touches.length !== 1) return;
    const target = e.target;
    if (!(target instanceof Element) || !root.contains(target)) return;
    if (target.closest(IGNORE_SELECTOR)) return;
    const group = findSwipeTabGroup(root);
    if (!group) return;
    if (inNoPanZone(target, root)) return;
    if (inHorizontalScroller(target, root, group)) return;
    const t = e.touches[0];
    g = { id: t.identifier, x0: t.clientX, y0: t.clientY, t0: Date.now(), axis: null, group };
  };

  const onTouchMove = (e: TouchEvent) => {
    const cur = g;
    if (!cur) return;
    /* 多指触摸（缩放 / 双指操作）直接放弃本次手势 */
    if (e.touches.length !== 1) {
      g = null;
      return;
    }
    const t = findTouch(e.touches, cur.id);
    if (!t) return;
    const dx = t.clientX - cur.x0;
    const dy = t.clientY - cur.y0;
    if (!cur.axis) {
      if (Math.abs(dx) < AXIS_LOCK && Math.abs(dy) < AXIS_LOCK) return;
      /* 首次明显移动即锁定方向：只有横向明确占优才继续，纵向或斜向直接放弃 */
      if (Math.abs(dx) >= AXIS_LOCK && Math.abs(dx) >= Math.abs(dy) * AXIS_RATIO) {
        cur.axis = 'h';
      } else {
        g = null;
        return;
      }
    }
  };

  const finish = (e: TouchEvent, cancelled: boolean) => {
    const cur = g;
    g = null;
    if (!cur || cancelled || e.touches.length > 0) return;
    if (cur.axis !== 'h') return;
    const t = findTouch(e.changedTouches, cur.id);
    if (!t) return;
    const dx = t.clientX - cur.x0;
    const dy = t.clientY - cur.y0;
    const dt = Date.now() - cur.t0;
    if (dt > MAX_DURATION) return;
    if (Math.abs(dx) < minDistance()) return;
    if (Math.abs(dx) < Math.abs(dy) * END_RATIO) return;

    const group = cur.group && cur.group.isConnected && isVisible(cur.group) ? cur.group : findSwipeTabGroup(root);
    if (!group) return;
    const btns = tabButtons(group);
    const idx = activeIndexOf(btns);
    if (idx < 0) return;
    const next = Math.max(0, Math.min(btns.length - 1, idx + (dx < 0 ? 1 : -1)));
    if (next === idx) return;

    suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
    btns[next].click();
    /* 标签条可横滚时，把新选中的标签滚到可见中间 */
    window.setTimeout(() => revealActiveSwipeTabs(root), 60);
  };

  const onTouchEnd = (e: TouchEvent) => finish(e, false);
  const onTouchCancel = (e: TouchEvent) => finish(e, true);

  /* 滑动结束后浏览器可能补发一次 click：只在刚触发切换的时间窗内吞掉一次真实点击 */
  const onClickCapture = (e: MouseEvent) => {
    if (!e.isTrusted) return;
    if (Date.now() >= suppressClickUntil) return;
    suppressClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  };

  root.addEventListener('touchstart', onTouchStart, { passive: true });
  root.addEventListener('touchmove', onTouchMove, { passive: true });
  root.addEventListener('touchend', onTouchEnd, { passive: true });
  root.addEventListener('touchcancel', onTouchCancel, { passive: true });
  root.addEventListener('click', onClickCapture, true);

  return () => {
    g = null;
    root.removeEventListener('touchstart', onTouchStart);
    root.removeEventListener('touchmove', onTouchMove);
    root.removeEventListener('touchend', onTouchEnd);
    root.removeEventListener('touchcancel', onTouchCancel);
    root.removeEventListener('click', onClickCapture, true);
  };
}

/**
 * 长按拖拽排序（触摸 / 鼠标通用）。
 *
 * 交互约定：
 * - 触摸端直接监听 Touch Events（不再依赖会被系统滚动打断的 Pointer Events）：
 *   长按 pressDelay 毫秒进入「选中 / 拖拽」态；长按期间手指移动超过 moveTolerance 视为滚动页面，放弃长按；
 *   进入拖拽态后由非 passive 的 touchmove preventDefault 锁住滚动，触控事件不会被浏览器取消。
 * - 右侧抓手（[data-drag-handle]）按住即可立即拖动，无需等待长按；
 *   抓手设置 touch-action:none，从手势开始就不触发页面滚动。
 * - 鼠标 / 触笔仍走 Pointer Events，同样支持抓手立即拖动与长按拖动。
 * - 拖拽中仅用 transform 做让位预览，不改真实列表；松手时通过 onCommit(from, to) 提交最终顺序；
 * - 指针取消 / Esc / 列表顺序被外部改动 / 容器关闭时回滚，不提交。
 *
 * 说明：移动端浏览器对 touch-action 的判定发生在手势开始时，因此拖拽态下通过
 * 非 passive 的 touchmove 监听 preventDefault 来锁住滚动，同时用 requestAnimationFrame
 * 做帧节流与贴边自动滚动。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject, TouchEvent as ReactTouchEvent } from 'react';

export type LongPressReorderOptions = {
  /** 当前已提交的顺序 id 列表（与 DOM 中 [data-sort-id] 顺序一致） */
  ids: string[];
  enabled?: boolean;
  /** 触发拖拽态所需的长按时长（毫秒） */
  pressDelay?: number;
  /** 长按触发前允许的最大手指位移（像素），超过则判定为滚动 */
  moveTolerance?: number;
  /** 长按触发前的同步回调（例如用 flushSync 收起展开项），保证随后量到的 DOM 尺寸准确 */
  onBeforeActivate?: () => void;
  /** 可选：限制某项只能落在 [min, max] 下标范围内（例如仅允许在同一题型分组内拖动） */
  clampRange?: (id: string, ids: string[]) => { min: number; max: number } | null;
  /** 松手确认：把 from 位置的项移动到 to 位置（均已 clamp 到合法下标） */
  onCommit: (from: number, to: number, id: string) => void;
};

export type LongPressReorderGhost = {
  id: string;
  /** 视口坐标（fixed 定位的 translateY） */
  top: number;
  left: number;
  width: number;
  height: number;
};

export type LongPressReorderApi = {
  listRef: RefObject<HTMLDivElement>;
  /** 已按下但尚未达到长按时长 */
  pressingId: string | null;
  /** 已进入选中 / 拖拽态 */
  draggingId: string | null;
  fromIndex: number | null;
  overIndex: number | null;
  /** 被拖拽项高度 + 列表间距，用于其它项让位位移 */
  dragSpan: number;
  ghost: LongPressReorderGhost | null;
  handlePointerDown: (e: ReactPointerEvent<HTMLElement>, id: string) => void;
  handleTouchStart: (e: ReactTouchEvent<HTMLElement>, id: string) => void;
  cancelDrag: () => void;
};

type Slot = { id: string; top: number; height: number };

type DragState = {
  id: string;
  from: number;
  over: number;
  span: number;
  top: number;
  left: number;
  width: number;
  height: number;
};

type Session = {
  kind: 'touch' | 'pointer';
  touchId: number | null;
  pointerId: number | null;
  id: string;
  from: number;
  over: number;
  startX: number;
  startY: number;
  clientY: number;
  grabOffsetY: number;
  itemHeight: number;
  gap: number;
  slots: Slot[];
  active: boolean;
  idsKey: string;
  listEl: HTMLElement;
  itemEl: HTMLElement;
  scrollEl: HTMLElement | null;
  pressTimer: number | null;
  raf: number | null;
  removeListeners: (() => void) | null;
};

const DEFAULT_PRESS_DELAY = 300;
const DEFAULT_MOVE_TOLERANCE = 12;
const MAX_SCROLL_SPEED = 20; // 每帧最多滚动的像素
const CLICK_SUPPRESS_MS = 350;

/** 找到最近的可滚动祖先（发布试卷抽屉里是 .ant-drawer-body） */
function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const oy = style.overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && node.scrollHeight > node.clientHeight + 1) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/** 轻震动反馈：不支持的浏览器静默忽略 */
function haptic(ms: number) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(ms);
  } catch {
    /* noop */
  }
}

/** 松手后浏览器会补发一次 click，拦掉它，避免误触「展开 / 收起」 */
function suppressNextClick() {
  let timer = 0;
  const onClick = (ev: MouseEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    cleanup();
  };
  const cleanup = () => {
    window.removeEventListener('click', onClick, true);
    if (timer) window.clearTimeout(timer);
    timer = 0;
  };
  window.addEventListener('click', onClick, true);
  timer = window.setTimeout(cleanup, CLICK_SUPPRESS_MS);
}

/**
 * 计算拖拽落点下标：
 * 把被拖项从序列中抽出后，剩余项按压缩后的位置排布；浮层中心越过第 k 个剩余项的中心，
 * 落点下标就是 k（k 恰好同时对应「抽出后插入位置」与「原序列目标下标」）。
 */
function computeOverIndex(session: Session, centerY: number): number {
  const { slots, from, itemHeight, gap } = session;
  const shift = itemHeight + gap;
  let k = 0;
  for (let i = 0; i < slots.length; i++) {
    if (i === from) continue;
    const top = i < from ? slots[i].top : slots[i].top - shift;
    const center = top + slots[i].height / 2;
    if (centerY > center) k++;
    else break;
  }
  return Math.max(0, Math.min(slots.length - 1, k));
}

/** 可拖拽目标校验：交互元素与标记了 data-no-drag 的区域不参与拖拽 */
function isBlockedTarget(target: HTMLElement | null): boolean {
  return !!target?.closest('button, a, input, textarea, select, [data-no-drag]');
}

function isHandleTarget(target: HTMLElement | null): boolean {
  return !!target?.closest('[data-drag-handle]');
}

export function useLongPressReorder(options: LongPressReorderOptions): LongPressReorderApi {
  const {
    ids,
    enabled = true,
    pressDelay = DEFAULT_PRESS_DELAY,
    moveTolerance = DEFAULT_MOVE_TOLERANCE,
    onBeforeActivate,
    clampRange,
    onCommit
  } = options;

  const listRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<Session | null>(null);
  const [pressingId, setPressingId] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

  /* 回调与最新顺序放 ref，避免长按计时器 / 全局监听拿到过期闭包 */
  const cbRef = useRef({ ids, enabled, onBeforeActivate, clampRange, onCommit });
  cbRef.current = { ids, enabled, onBeforeActivate, clampRange, onCommit };

  const endSession = useCallback((session: Session) => {
    if (session.pressTimer != null) {
      window.clearTimeout(session.pressTimer);
      session.pressTimer = null;
    }
    if (session.raf != null) {
      cancelAnimationFrame(session.raf);
      session.raf = null;
    }
    if (session.removeListeners) {
      session.removeListeners();
      session.removeListeners = null;
    }
    if (session.kind === 'pointer' && session.active) {
      try {
        session.itemEl.releasePointerCapture?.(session.pointerId ?? -1);
      } catch {
        /* noop */
      }
    }
    if (sessionRef.current === session) {
      sessionRef.current = null;
      setPressingId(null);
      setDrag(null);
    }
  }, []);

  const commitSession = useCallback(
    (session: Session) => {
      const { from, over, id } = session;
      suppressNextClick();
      endSession(session);
      if (over !== from) {
        haptic(10);
        cbRef.current.onCommit(from, over, id);
      }
    },
    [endSession]
  );

  const tick = useCallback(function tickFn(session: Session) {
    if (sessionRef.current !== session || !session.active) return;

    /* 贴近滚动容器上下边缘时自动滚动 */
    if (session.scrollEl) {
      const sRect = session.scrollEl.getBoundingClientRect();
      const edge = Math.min(90, Math.max(48, sRect.height * 0.18));
      const y = session.clientY;
      let delta = 0;
      if (y < sRect.top + edge) {
        const ratio = Math.min(1, Math.max(0, (sRect.top + edge - y) / edge));
        delta = -Math.max(1, Math.round(ratio * MAX_SCROLL_SPEED));
      } else if (y > sRect.bottom - edge) {
        const ratio = Math.min(1, Math.max(0, (y - (sRect.bottom - edge)) / edge));
        delta = Math.max(1, Math.round(ratio * MAX_SCROLL_SPEED));
      }
      if (delta !== 0) {
        const max = session.scrollEl.scrollHeight - session.scrollEl.clientHeight;
        const next = Math.max(0, Math.min(max, session.scrollEl.scrollTop + delta));
        if (next !== session.scrollEl.scrollTop) session.scrollEl.scrollTop = next;
      }
    }

    /* 以拖拽浮层中心（而非手指尖）判定落点，抓题目顶部时更符合直觉 */
    const listRect = session.listEl.getBoundingClientRect();
    const scrollTop = session.scrollEl?.scrollTop ?? 0;
    const centerY = session.clientY - session.grabOffsetY + session.itemHeight / 2 - listRect.top + scrollTop;
    const rawOver = computeOverIndex(session, centerY);
    /* 题序分组约束：如「只能在同一题型内拖动」，越界时贴到本组边界 */
    const range = cbRef.current.clampRange?.(session.id, cbRef.current.ids);
    const over = range ? Math.max(range.min, Math.min(range.max, rawOver)) : rawOver;
    session.over = over;
    const top = session.clientY - session.grabOffsetY;
    setDrag((prev) => {
      if (!prev || prev.id !== session.id) return prev;
      if (prev.over === over && Math.abs(prev.top - top) < 0.5) return prev;
      return { ...prev, over, top };
    });
    session.raf = requestAnimationFrame(() => tickFn(session));
  }, []);

  const activate = useCallback(
    (session: Session) => {
      if (session.pressTimer != null) {
        window.clearTimeout(session.pressTimer);
        session.pressTimer = null;
      }
      if (sessionRef.current !== session) return;
      const latest = cbRef.current;
      if (!latest.enabled) {
        endSession(session);
        return;
      }

      /* 先同步收起展开项（页面用 flushSync），再量取各项几何，避免高度错位 */
      try {
        latest.onBeforeActivate?.();
      } catch {
        /* noop */
      }

      const currentIds = latest.ids;
      const fromIdx = currentIds.indexOf(session.id);
      const listRect = session.listEl.getBoundingClientRect();
      const scrollTop = session.scrollEl?.scrollTop ?? 0;
      const nodes = Array.from(session.listEl.querySelectorAll<HTMLElement>('[data-sort-id]'));
      const slots: Slot[] = [];
      for (const node of nodes) {
        const sid = node.dataset.sortId;
        if (!sid) continue;
        const r = node.getBoundingClientRect();
        slots.push({ id: sid, top: r.top - listRect.top + scrollTop, height: r.height });
      }
      const slotIdx = slots.findIndex((s) => s.id === session.id);
      if (fromIdx < 0 || slotIdx < 0 || slotIdx !== fromIdx || slots.length < 2) {
        endSession(session);
        return;
      }
      const slot = slots[slotIdx];
      const gap = slots.length > 1 ? Math.max(0, Math.round(slots[1].top - (slots[0].top + slots[0].height))) : 8;
      session.from = fromIdx;
      session.over = fromIdx;
      session.slots = slots;
      session.itemHeight = slot.height;
      session.gap = gap;
      /* 若长按的是展开项，收起后高度变矮，抓取点需夹到卡片范围内 */
      session.grabOffsetY = Math.min(Math.max(session.grabOffsetY, 0), Math.max(0, slot.height - 8));
      session.active = true;
      haptic(15);
      setPressingId(null);
      const top = session.clientY - session.grabOffsetY;
      setDrag({
        id: session.id,
        from: fromIdx,
        over: fromIdx,
        span: slot.height + gap,
        top,
        left: listRect.left,
        width: listRect.width,
        height: slot.height
      });
      session.raf = requestAnimationFrame(() => tick(session));
    },
    [endSession, tick]
  );

  /* 发布中 / 抽屉关闭等导致不可拖拽时，立即取消当前手势 */
  useEffect(() => {
    if (!enabled) {
      const session = sessionRef.current;
      if (session) endSession(session);
    }
  }, [enabled, endSession]);

  /* 组件卸载时清理计时器、全局监听与 rAF */
  useEffect(
    () => () => {
      const session = sessionRef.current;
      if (session) endSession(session);
    },
    [endSession]
  );

  /* 列表顺序被「乱序调整 / 恢复默认」等外部操作改动时，取消进行中的拖拽，避免下标错位 */
  const idsKey = ids.join('|');
  useEffect(() => {
    const session = sessionRef.current;
    if (session?.active && session.idsKey !== idsKey) endSession(session);
  }, [idsKey, endSession]);

  /* 拖拽态下锁住页面滚动：document 级非 passive 监听，触摸拖拽期间 preventDefault 生效 */
  useEffect(() => {
    if (!enabled) return undefined;
    const preventScroll = (e: TouchEvent) => {
      const session = sessionRef.current;
      if (session?.kind === 'touch' && session.active && e.cancelable) e.preventDefault();
    };
    document.addEventListener('touchmove', preventScroll, { passive: false });
    return () => document.removeEventListener('touchmove', preventScroll);
  }, [enabled]);

  const cancelDrag = useCallback(() => {
    const session = sessionRef.current;
    if (session) endSession(session);
  }, [endSession]);

  /* 鼠标 / 触笔：Pointer Events 路径 */
  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>, id: string) => {
      const cb = cbRef.current;
      if (e.pointerType === 'touch') return; // 触摸统一由 Touch Events 处理，避免与滚动取消互相干扰
      if (!cb.enabled || sessionRef.current) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!e.isPrimary) return;

      const target = e.target as HTMLElement | null;
      if (isBlockedTarget(target)) return;

      const listEl = listRef.current;
      if (!listEl) return;
      const itemEl = target?.closest<HTMLElement>('[data-sort-id]');
      if (!itemEl || !listEl.contains(itemEl) || itemEl.dataset.sortId !== id) return;
      if (cb.ids.length < 2) return;

      const from = cb.ids.indexOf(id);
      if (from < 0) return;

      const isHandle = isHandleTarget(target);
      const scrollEl = findScrollParent(listEl);
      const rect = itemEl.getBoundingClientRect();
      const session: Session = {
        kind: 'pointer',
        touchId: null,
        pointerId: e.pointerId,
        id,
        from,
        over: from,
        startX: e.clientX,
        startY: e.clientY,
        clientY: e.clientY,
        grabOffsetY: e.clientY - rect.top,
        itemHeight: rect.height,
        gap: 8,
        slots: [],
        active: false,
        idsKey: cb.ids.join('|'),
        listEl,
        itemEl,
        scrollEl,
        pressTimer: null,
        raf: null,
        removeListeners: null
      };
      sessionRef.current = session;

      const onScroll = () => {
        if (!session.active) endSession(session);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && session.active) {
          ev.preventDefault();
          endSession(session);
        }
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        if (!session.active) {
          const dx = ev.clientX - session.startX;
          const dy = ev.clientY - session.startY;
          if (Math.hypot(dx, dy) > moveTolerance) endSession(session);
          return;
        }
        session.clientY = ev.clientY;
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        if (!session.active) {
          /* 普通轻触：交还给页面 click 处理「展开 / 收起」 */
          endSession(session);
          return;
        }
        commitSession(session);
      };
      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        /* 系统手势 / 来电等打断：回滚，不提交 */
        endSession(session);
      };

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey, true);
      scrollEl?.addEventListener('scroll', onScroll, { passive: true });
      session.removeListeners = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey, true);
        scrollEl?.removeEventListener('scroll', onScroll);
      };

      if (isHandle) {
        activate(session);
        return;
      }
      setPressingId(id);
      session.pressTimer = window.setTimeout(() => activate(session), pressDelay);
    },
    [activate, commitSession, endSession, moveTolerance, pressDelay]
  );

  /* 触摸端：直接跟踪 Touch Events，浏览器滚动取消的是 pointer 而非 touch，拖拽不会莫名中断 */
  const handleTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLElement>, id: string) => {
      const cb = cbRef.current;
      if (!cb.enabled || sessionRef.current) return;
      if (e.touches.length !== 1) return;

      const target = e.target as HTMLElement | null;
      if (isBlockedTarget(target)) return;

      const listEl = listRef.current;
      if (!listEl) return;
      const itemEl = target?.closest<HTMLElement>('[data-sort-id]');
      if (!itemEl || !listEl.contains(itemEl) || itemEl.dataset.sortId !== id) return;
      if (cb.ids.length < 2) return;

      const from = cb.ids.indexOf(id);
      if (from < 0) return;

      const touch = e.touches[0];
      const isHandle = isHandleTarget(target);
      const scrollEl = findScrollParent(listEl);
      const rect = itemEl.getBoundingClientRect();
      const session: Session = {
        kind: 'touch',
        touchId: touch.identifier,
        pointerId: null,
        id,
        from,
        over: from,
        startX: touch.clientX,
        startY: touch.clientY,
        clientY: touch.clientY,
        grabOffsetY: touch.clientY - rect.top,
        itemHeight: rect.height,
        gap: 8,
        slots: [],
        active: false,
        idsKey: cb.ids.join('|'),
        listEl,
        itemEl,
        scrollEl,
        pressTimer: null,
        raf: null,
        removeListeners: null
      };
      sessionRef.current = session;

      const findTouch = (list: TouchList | undefined): Touch | null => {
        if (!list) return null;
        for (let i = 0; i < list.length; i += 1) {
          if (list[i].identifier === session.touchId) return list[i];
        }
        return null;
      };
      const onScroll = () => {
        if (!session.active) endSession(session);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && session.active) {
          ev.preventDefault();
          endSession(session);
        }
      };
      const onMove = (ev: TouchEvent) => {
        const t = findTouch(ev.touches) ?? findTouch(ev.changedTouches);
        if (!t) return;
        if (!session.active) {
          const dx = t.clientX - session.startX;
          const dy = t.clientY - session.startY;
          if (Math.hypot(dx, dy) > moveTolerance) endSession(session);
          return;
        }
        if (ev.cancelable) ev.preventDefault();
        session.clientY = t.clientY;
      };
      const onEnd = (ev: TouchEvent) => {
        const t = findTouch(ev.changedTouches);
        if (!t) return;
        if (session.active) {
          if (ev.cancelable) ev.preventDefault();
          commitSession(session);
        } else {
          endSession(session);
        }
      };
      const onCancelTouch = (ev: TouchEvent) => {
        /* 系统手势 / 来电等打断：回滚，不提交；浏览器滚动不会触发 touchcancel */
        if (findTouch(ev.changedTouches) || ev.touches.length === 0) endSession(session);
      };

      document.addEventListener('touchmove', onMove, { passive: false });
      document.addEventListener('touchend', onEnd, { passive: false });
      document.addEventListener('touchcancel', onCancelTouch, { passive: true });
      window.addEventListener('keydown', onKey, true);
      scrollEl?.addEventListener('scroll', onScroll, { passive: true });
      session.removeListeners = () => {
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onEnd);
        document.removeEventListener('touchcancel', onCancelTouch);
        window.removeEventListener('keydown', onKey, true);
        scrollEl?.removeEventListener('scroll', onScroll);
      };

      if (isHandle) {
        activate(session);
        return;
      }
      setPressingId(id);
      session.pressTimer = window.setTimeout(() => activate(session), pressDelay);
    },
    [activate, commitSession, endSession, moveTolerance, pressDelay]
  );

  return {
    listRef,
    pressingId,
    draggingId: drag?.id ?? null,
    fromIndex: drag?.from ?? null,
    overIndex: drag?.over ?? null,
    dragSpan: drag?.span ?? 0,
    ghost: drag
      ? { id: drag.id, top: drag.top, left: drag.left, width: drag.width, height: drag.height }
      : null,
    handlePointerDown,
    handleTouchStart,
    cancelDrag
  };
}

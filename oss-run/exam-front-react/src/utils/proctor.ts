/**
 * 答题页切屏监测公共模块（PC 与移动端 Web 共用，方案 A）
 *
 * 职责边界（与《防作弊页面切换检测方案》一致）：
 * - 只做信号采集、即时上报、离线重试队列与心跳；不本地计数、不本地判作弊；
 * - 离开阈值为 0 秒：页面隐藏、窗口失焦、卸载/切后台均立即上报 page_leave，不设延迟或缓冲；
 * - 同一次离开期间以 away 状态去重（blur + visibilitychange 等重复信号只上报一次），每次离开生成独立
 *   leaveSessionId 随事件上报，返回后再次离开（即使间隔 0 秒）也会立即计为下一次；
 * - App 壳（P1-06）：原生前后台事件经薄桥（onVisibility）进入，记为 app_background；与 DOM visibilitychange
 *   可能同时到达，靠 away 标记保证一次切后台只计一次、回前台只报一次 page_return；
 * - 页面卸载/刷新用 keepalive 补发 page_leave；离线时进入本地队列，恢复后带 offline 标记补报（保留 occurredAt 供服务端还原间隔）；
 * - 心跳每 heartbeatIntervalMs（默认 10 秒）一次，携带聚焦状态、事件序号与当前会话 ID；
 * - 同账号多标签打开：新标签通过 localStorage 会话标记接管，旧标签进入被动态不再计次并提示；
 * - 页面离开类事件随请求附带当前答案快照，供服务端在第二次离开触发自动交卷时保留最新已答内容；
 * - 状态合并保持单调（计数只增、已判作弊/已自动交卷不回退），避免并发响应乱序造成状态回退或重复弹窗；
 * - 状态展示与弹窗由页面组件按服务端返回的 summary 决定（warningAckRequired / status / autoSubmitted）。
 */
import { postProctorEvents } from '../api/request';
import { onVisibility as onNativeVisibility } from '../native/bridge';

export interface ProctorRules {
  enabled?: boolean;
  warnThreshold?: number;
  cheatThreshold?: number;
  autoSubmitOnCheat?: boolean;
  /** 兼容旧服务端下发字段：离开阈值为 0 秒后客户端不再使用时间窗归并 */
  mergeWindowMs?: number;
  /** 窗口失焦确认时长，默认 0（立即上报） */
  blurConfirmMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

export interface ProctorSummary {
  attemptId: string;
  status: 'normal' | 'warned' | 'cheat_suspect';
  effectiveLeaveCount: number;
  cheatTriggered: boolean;
  pendingReview: boolean;
  warningAckRequired: boolean;
  firstLeaveAt?: string | null;
  lastLeaveAt?: string | null;
  warnedAt?: string | null;
  warningAckAt?: string | null;
  cheatDetectedAt?: string | null;
  /** 服务端已因第 2 次离开自动交卷（权威字段）：前端据此立即锁定作答并提示 */
  autoSubmitted?: boolean;
  /** 触发作弊判定的方式：floating_window=开启小窗/悬浮窗；其余（含为空）为切屏离开 */
  cheatTriggerMethod?: string | null;
  /** 小窗/悬浮窗独立计数（与切屏计数互不混合） */
  overlayCount?: number;
  overlayFirstAt?: string | null;
  overlayLastAt?: string | null;
  overlayWarnedAt?: string | null;
  overlayWarningAckAt?: string | null;
  /** 首次检测到小窗尚未确认：前端弹出小窗警告 */
  overlayWarningRequired?: boolean;
  autoSubmittedAt?: string | null;
  autoSubmitDone?: boolean;
  attemptStatus?: string;
  answersLocked?: boolean;
  submitCause?: string | null;
  submission?: {
    required?: boolean;
    done?: boolean;
    autoSubmitted?: boolean;
    alreadySubmitted?: boolean;
    attemptStatus?: string;
    submittedAt?: string | null;
    objectiveScore?: number | null;
    totalScore?: number | null;
    answersLocked?: boolean;
    error?: string;
  } | null;
  timeline?: any[];
  review?: any;
  notification?: any;
  rules?: ProctorRules;
}

export interface ProctorMonitorOptions {
  attemptId: string;
  source: 'pc_web' | 'mobile_web';
  onState: (summary: ProctorSummary) => void;
  /** 同一答卷在另一个标签页被打开、本窗口被接管时回调（本窗口不再计次） */
  onSuperseded?: () => void;
  /** 读取当前答案快照（离开类事件一并上报，服务端自动交卷时保留最新作答） */
  getAnswers?: () => Record<string, any> | undefined;
}

export interface ProctorMonitor {
  start: () => void;
  stop: () => void;
  ackWarning: () => void;
  /** 上报一次「检测到开启小窗/悬浮窗」（独立计数：首次警告、第二次服务端自动交卷） */
  reportSmallWindow: (detail?: string) => void;
  /** 考生确认已关闭小窗（关闭首次警告红点，不影响第二次判定） */
  ackSmallWindowWarning: () => void;
}

interface ProctorEvent {
  type: string;
  eventId: string;
  clientSeq: number;
  occurredAt: string;
  source: 'pc_web' | 'mobile_web';
  sessionId?: string;
  leaveMethod?: string;
  /** 一次“离开 → 返回”会话的标识：同一离开内的重复信号共享，返回后再次离开重新生成 */
  leaveSessionId?: string;
  durationMs?: number;
  /** 小窗检测来源等补充信息（如 source=accessibility pkg=xxx closed=1） */
  detail?: string;
  focused?: boolean;
  offline?: boolean;
  offlineDelayMs?: number;
}

interface QueuedEvent {
  event: ProctorEvent;
  queuedAt: number;
}

const DEFAULTS = {
  blurConfirmMs: 0,
  heartbeatIntervalMs: 10000
};

const STATUS_RANK: Record<ProctorSummary['status'], number> = { normal: 0, warned: 1, cheat_suspect: 2 };

function randomId(prefix: string): string {
  const c: any = typeof crypto !== 'undefined' ? crypto : null;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function safeGet(storage: Storage | null, key: string): string {
  try {
    return storage ? storage.getItem(key) || '' : '';
  } catch {
    return '';
  }
}

function safeSet(storage: Storage | null, key: string, value: string): void {
  try {
    storage?.setItem(key, value);
  } catch {
    /* 隐私模式/配额满时忽略，不阻断作答 */
  }
}

export function createProctorMonitor(options: ProctorMonitorOptions): ProctorMonitor {
  const { attemptId, source, onState, onSuperseded, getAnswers } = options;
  const sessionId = randomId('sess');
  const sessionKey = `yj_proctor_session_${attemptId}`;
  const queueKey = `yj_proctor_queue_${attemptId}`;
  const seqKey = `yj_proctor_seq_${attemptId}`;

  let started = false;
  let stopped = false;
  let passive = false;
  let away = false;
  let awaySince = 0;
  let leaveSessionId: string | null = null;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let offNativeVisibility: (() => void) | null = null;
  let flushing = false;

  const seqStorage = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  const localStore = typeof localStorage !== 'undefined' ? localStorage : null;

  function nextSeq(): number {
    const cur = Number(safeGet(seqStorage, seqKey)) || 0;
    const next = cur + 1;
    safeSet(seqStorage, seqKey, String(next));
    return next;
  }

  function readQueue(): QueuedEvent[] {
    const raw = safeGet(localStore, queueKey);
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function writeQueue(list: QueuedEvent[]): void {
    safeSet(localStore, queueKey, JSON.stringify(list.slice(-200)));
  }

  function enqueue(events: ProctorEvent[]): void {
    const list = readQueue();
    const ids = new Set(list.map((x) => x.event.eventId));
    const now = Date.now();
    events.forEach((ev) => {
      if (!ids.has(ev.eventId)) list.push({ event: ev, queuedAt: now });
    });
    writeQueue(list);
  }

  function rules(): { blurConfirmMs: number; heartbeatIntervalMs: number } {
    /* 以服务端下发的规则为准，未下发时用默认值（默认均为 0 秒 / 10 秒）；0 是合法值，不能被默认值覆盖 */
    const r = lastSummary?.rules || {};
    const nonNeg = (v: unknown, fallback: number) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    return {
      blurConfirmMs: nonNeg(r.blurConfirmMs, DEFAULTS.blurConfirmMs),
      heartbeatIntervalMs: nonNeg(r.heartbeatIntervalMs, DEFAULTS.heartbeatIntervalMs) || DEFAULTS.heartbeatIntervalMs
    };
  }

  let lastSummary: ProctorSummary | null = null;
  /** 已确认过的最高离开次数：确认后迟到的旧摘要不得再把警告重新置为待确认（防止重复弹窗） */
  let ackedLeaveCount = 0;
  /** 已确认过的最高小窗次数（小窗首次警告单独确认） */
  let ackedOverlayCount = 0;

  /**
   * 单调合并服务端摘要：并发请求（session_start / heartbeat / page_leave / page_return）乱序返回时，
   * 只接受更新（计数更大或同级）的状态；低计数旧响应直接丢弃，避免计数回退、警告重复弹出或自动交卷提示消失。
   */
  function mergeSummary(prev: ProctorSummary | null, incoming: ProctorSummary): ProctorSummary {
    if (!prev || prev.attemptId !== incoming.attemptId) return incoming;
    const prevCount = Number(prev.effectiveLeaveCount) || 0;
    const nextCount = Number(incoming.effectiveLeaveCount) || 0;
    if (nextCount < prevCount) return prev;
    const merged: ProctorSummary = { ...incoming };
    const prevRank = STATUS_RANK[prev.status] ?? 0;
    const nextRank = STATUS_RANK[merged.status] ?? 0;
    if (prevRank > nextRank) merged.status = prev.status;
    merged.cheatTriggered = !!(incoming.cheatTriggered || prev.cheatTriggered);
    merged.autoSubmitted = !!(incoming.autoSubmitted || prev.autoSubmitted);
    merged.autoSubmittedAt = incoming.autoSubmittedAt || prev.autoSubmittedAt || null;
    merged.autoSubmitDone = !!(incoming.autoSubmitDone || prev.autoSubmitDone);
    merged.answersLocked = !!(incoming.answersLocked || prev.answersLocked);
    merged.warnedAt = incoming.warnedAt || prev.warnedAt || null;
    merged.warningAckAt = incoming.warningAckAt || prev.warningAckAt || null;
    merged.cheatDetectedAt = incoming.cheatDetectedAt || prev.cheatDetectedAt || null;
    merged.firstLeaveAt = incoming.firstLeaveAt || prev.firstLeaveAt || null;
    merged.lastLeaveAt = incoming.lastLeaveAt || prev.lastLeaveAt || null;
    merged.cheatTriggerMethod = incoming.cheatTriggerMethod || prev.cheatTriggerMethod || null;
    /* 小窗独立计数单调合并，确认后不重复弹首次警告 */
    const prevOverlay = Number(prev.overlayCount) || 0;
    const nextOverlay = Number(incoming.overlayCount) || 0;
    merged.overlayCount = Math.max(prevOverlay, nextOverlay);
    merged.overlayFirstAt = incoming.overlayFirstAt || prev.overlayFirstAt || null;
    merged.overlayLastAt = incoming.overlayLastAt || prev.overlayLastAt || null;
    merged.overlayWarnedAt = incoming.overlayWarnedAt || prev.overlayWarnedAt || null;
    merged.overlayWarningAckAt = incoming.overlayWarningAckAt || prev.overlayWarningAckAt || null;
    merged.overlayWarningRequired = !!incoming.overlayWarningRequired;
    if (merged.overlayWarningRequired && nextOverlay <= ackedOverlayCount) {
      merged.overlayWarningRequired = false;
    }
    if ((prev.timeline?.length || 0) > (incoming.timeline?.length || 0)) merged.timeline = prev.timeline;
    if (!merged.submission && prev.submission) merged.submission = prev.submission;
    if (!merged.rules && prev.rules) merged.rules = prev.rules;
    if (merged.warningAckRequired && (merged.effectiveLeaveCount <= ackedLeaveCount || !!merged.warningAckAt)) {
      merged.warningAckRequired = false;
      if (!merged.warningAckAt) merged.warningAckAt = new Date().toISOString();
    }
    return merged;
  }

  function emitSummary(summary: ProctorSummary | undefined | null): void {
    if (!summary || stopped) return;
    const merged = mergeSummary(lastSummary, summary);
    if (merged === lastSummary) return;
    lastSummary = merged;
    onState(merged);
  }

  function buildEvent(type: string, extra: Partial<ProctorEvent> = {}): ProctorEvent {
    return {
      type,
      eventId: randomId('evt'),
      clientSeq: nextSeq(),
      occurredAt: new Date().toISOString(),
      source,
      sessionId,
      ...extra
    };
  }

  async function post(events: ProctorEvent[], keepalive = false): Promise<boolean> {
    if (stopped || !events.length) return false;
    try {
      /* 离开类 / 小窗类事件附带最新答案快照：第 2 次触发自动交卷时服务端先合并答案再判分，避免丢失最近 20 秒内作答 */
      const withAnswers = events.some((e) => e.type === 'page_leave' || e.type === 'small_window');
      let answers: Record<string, any> | undefined;
      if (withAnswers && getAnswers) {
        try {
          answers = getAnswers();
        } catch {
          answers = undefined;
        }
      }
      const data = await postProctorEvents(attemptId, events, { keepalive, answers });
      emitSummary(data?.proctor as ProctorSummary | undefined);
      /* 服务端已自动交卷/锁定作答：立即停止本地监测与心跳，后续由页面锁定界面并引导查看成绩单 */
      if (lastSummary && (lastSummary.autoSubmitted || lastSummary.answersLocked)) stop();
      return true;
    } catch {
      return false;
    }
  }

  function scheduleRetry(delay = 4000): void {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      flushQueue();
    }, delay);
  }

  /** 发送事件；标记 queue=true 的事件失败时进入离线队列（保留原 eventId 与 occurredAt，服务端幂等） */
  function sendEvents(events: ProctorEvent[], opts: { keepalive?: boolean; queue?: boolean } = {}): void {
    if (stopped || !events.length) return;
    post(events, !!opts.keepalive).then((ok) => {
      if (!ok && opts.queue) {
        enqueue(events);
        scheduleRetry();
      }
    });
  }

  /** 补报离线队列：按发生顺序逐批发送，带 offline 标记与延迟；服务端幂等且按发生时间还原间隔 */
  async function flushQueue(): Promise<void> {
    if (stopped || passive || flushing) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      scheduleRetry(8000);
      return;
    }
    const list = readQueue();
    if (!list.length) return;
    flushing = true;
    try {
      const batch = list.slice(0, 50);
      const now = Date.now();
      const events = batch.map((q) => ({
        ...q.event,
        offline: true,
        offlineDelayMs: Math.max(0, now - q.queuedAt)
      }));
      const ok = await post(events);
      if (ok) {
        const sentIds = new Set(batch.map((q) => q.event.eventId));
        writeQueue(readQueue().filter((q) => !sentIds.has(q.event.eventId)));
      } else {
        scheduleRetry(6000);
      }
    } finally {
      flushing = false;
    }
    if (readQueue().length > 0) scheduleRetry(1500);
  }

  /**
   * 离开上报：阈值 0 秒 —— 收到离开信号立即上报，不等待、不合并、不延迟。
   * 去重完全交给状态而不是时间窗：
   * - `away` 在发送前置位，同一次离开期间 blur / visibilitychange / app 前后台 / pagehide 的后续信号直接忽略；
   * - 每次离开生成新的 leaveSessionId，返回后再次离开即使 0 秒后发生，也会作为新离开立即计次。
   */
  function reportLeave(method: string, keepalive: boolean): void {
    if (stopped || passive || away) return;
    away = true;
    awaySince = Date.now();
    leaveSessionId = randomId('lv');
    sendEvents(
      [buildEvent('page_leave', { leaveMethod: method, focused: false, leaveSessionId })],
      { keepalive, queue: true }
    );
  }

  function reportReturn(): void {
    if (!away) return;
    const durationMs = Math.max(0, Date.now() - awaySince);
    const closingLeaveId = leaveSessionId || undefined;
    away = false;
    awaySince = 0;
    leaveSessionId = null;
    if (stopped || passive) return;
    /* 返回事件同样入队重试：离线期间“离开→返回→再离开”按顺序补报，服务端据 leaveSessionId 逐条闭合，0 秒间隔也计 2 次 */
    sendEvents([buildEvent('page_return', { durationMs, leaveSessionId: closingLeaveId })], { queue: true });
  }

  function clearBlurTimer(): void {
    if (blurTimer) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  }

  function onVisibility(): void {
    if (stopped) return;
    if (document.hidden) {
      clearBlurTimer();
      reportLeave(source === 'mobile_web' ? 'mobile_background' : 'tab_hidden', false);
    } else {
      clearBlurTimer();
      reportReturn();
    }
  }

  /**
   * App 壳前后台事件（P1-06）：原生侧切后台 / 回前台经薄桥转发。
   * 与 visibilitychange 的先后顺序因 WebView 内核而异：
   * - 切后台：先到的一方把 away 置 true，后到的一方被 reportLeave 的 away 判断拦掉，不会重复计次；
   * - 回前台：reportReturn 自带 `if (!away) return`，先到的一方上报 page_return，后到的一方为空操作。
   */
  function onAppVisibility(visible: boolean): void {
    if (stopped) return;
    if (!visible) {
      clearBlurTimer();
      reportLeave('app_background', false);
    } else {
      clearBlurTimer();
      reportReturn();
    }
  }

  function onBlur(): void {
    if (stopped || passive || document.hidden || away) return;
    clearBlurTimer();
    const wait = rules().blurConfirmMs;
    /* 默认 0 秒：窗口一失焦立即上报，不再复检 document.hasFocus()；仅当显式配置了正数确认时长时才延迟 */
    if (wait <= 0) {
      reportLeave('window_blur', false);
      return;
    }
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (!document.hidden && !away) reportLeave('window_blur', false);
    }, wait);
  }

  function onFocus(): void {
    clearBlurTimer();
    if (away) reportReturn();
  }

  function onPageHide(): void {
    if (stopped || passive) return;
    /* 刷新/关标签/后退：页面卸载前用 keepalive 补发离开事件（若已因 hidden 上报过则不重复） */
    if (!away) reportLeave('page_unload', true);
  }

  function onOnline(): void {
    flushQueue();
  }

  function onStorage(e: StorageEvent): void {
    if (e.key !== sessionKey || !e.newValue) return;
    try {
      const v = JSON.parse(e.newValue);
      if (v && v.id && v.id !== sessionId && !passive) {
        passive = true;
        clearBlurTimer();
        onSuperseded?.();
      }
    } catch {
      /* 忽略非本模块写入 */
    }
  }

  function sendHeartbeat(): void {
    if (stopped || passive) return;
    sendEvents(
      [buildEvent('heartbeat', { focused: !document.hidden && (document.hasFocus?.() ?? true) })],
      { queue: false }
    );
  }

  function start(): void {
    if (started || stopped) return;
    started = true;
    /* 写入新会话标记：同账号其他标签页收到 storage 事件后进入被动态（以最近活动会话为准） */
    safeSet(localStore, sessionKey, JSON.stringify({ id: sessionId, at: Date.now() }));
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('storage', onStorage);
    offNativeVisibility = onNativeVisibility(onAppVisibility);

    sendEvents([buildEvent('session_start', { focused: !document.hidden })], { queue: false });
    flushQueue();
    sendHeartbeat();
    heartbeatTimer = setInterval(() => {
      sendHeartbeat();
      flushQueue();
    }, rules().heartbeatIntervalMs);
  }

  function stop(): void {
    stopped = true;
    clearBlurTimer();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (offNativeVisibility) {
      offNativeVisibility();
      offNativeVisibility = null;
    }
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('beforeunload', onPageHide);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('storage', onStorage);
  }

  function ackWarning(): void {
    if (stopped || passive) return;
    const n = lastSummary?.effectiveLeaveCount || 0;
    if (n > ackedLeaveCount) ackedLeaveCount = n;
    if (lastSummary && lastSummary.warningAckRequired) {
      lastSummary = { ...lastSummary, warningAckRequired: false, warningAckAt: lastSummary.warningAckAt || new Date().toISOString() };
    }
    /* 警告确认仅表示"已读"，失败时入队重试；不影响第二次离开照常判定 */
    sendEvents([buildEvent('warning_ack', { leaveSessionId: leaveSessionId || undefined })], { queue: true });
  }

  /** 上报检测到小窗/悬浮窗（原生层检测后调用；服务端独立计数，首次警告、第二次自动交卷） */
  function reportSmallWindow(detail?: string): void {
    if (stopped || passive) return;
    sendEvents([buildEvent('small_window', { detail: detail || '' })], { queue: true });
  }

  function ackSmallWindowWarning(): void {
    if (stopped || passive) return;
    const n = Number(lastSummary?.overlayCount) || 0;
    if (n > ackedOverlayCount) ackedOverlayCount = n;
    if (lastSummary && lastSummary.overlayWarningRequired) {
      lastSummary = {
        ...lastSummary,
        overlayWarningRequired: false,
        overlayWarningAckAt: lastSummary.overlayWarningAckAt || new Date().toISOString()
      };
    }
    sendEvents([buildEvent('small_window_ack')], { queue: true });
  }

  return { start, stop, ackWarning, reportSmallWindow, ackSmallWindowWarning };
}

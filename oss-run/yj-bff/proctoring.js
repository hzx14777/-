/**
 * 考试防作弊 · 页面切换检测（方案 A：客户端采集 + 服务端权威判定 + 心跳兜底）
 *
 * 设计要点（见《警院智慧考试平台防作弊页面切换检测方案》）：
 * 1. 判定权在服务端：客户端只上报原始信号，违规计数与状态机（正常 → 已警告 → 作弊嫌疑）由服务端维护；
 * 2. 每份答卷一条违规汇总（DB.proctorRecords），原始事件追加进 attempt.events，服务重启不丢失；
 * 3. 幂等：eventId 重复上报返回首次处理结果，不重复计数；3 秒时间窗归并多个离开信号；
 * 4. 首次有效离开返回警告（不通知）；第二次落库作弊记录，立即自动提交当前试卷并锁定作答（只执行一次），
 *    经 notice-mq 通知管理员端与教师端（同一答卷只通知一次）；
 * 5. 自动交卷与手动交卷共用同一判分/成绩生效链路，已答内容原样保留；提交后答卷状态不再可写（PATCH 答卷返回 CONFLICT）；
 * 6. 心跳兜底：监测会话超过阈值未收到心跳且没有"离开未返回"记录时，记一次疑似离开并标注来源；
 * 7. 防刷量：按答卷滑动窗口限频、单请求事件数上限、事件字段白名单与长度裁剪；
 * 8. 复核：教师确认作弊 / 管理员撤销误报，状态幂等同步两端通知；不自动作废已判定的成绩。
 */
'use strict';

const crypto = require('node:crypto');

/** 离开方式编码 → 中文标签（通知、时间线与界面统一口径） */
const LEAVE_METHODS = {
  tab_hidden: '切换标签页/窗口',
  window_blur: '窗口失焦（并排窗口/地址栏等）',
  page_unload: '关闭或刷新页面',
  mobile_background: '移动端切后台',
  app_background: 'App 切到后台',
  floating_window: '开启小窗/悬浮窗',
  heartbeat_timeout: '心跳超时（疑似离开）'
};

const LEAVE_METHOD_LABEL = (m) => LEAVE_METHODS[m] || m || '未知方式';

const DEFAULT_CONFIG = {
  enabled: true,
  warnThreshold: 1,
  /* 高频切屏口径「≥3 次」：第 3 次有效离开判定作弊嫌疑并自动交卷（小窗口径独立，仍为第 2 次） */
  cheatThreshold: 3,
  /* 达到 cheatThreshold（默认第 3 次离开）时立即自动提交当前试卷并锁定作答；关闭后仅告警不交卷 */
  autoSubmitOnCheat: true,
  /* 移动端小窗/悬浮窗单独计数（与切屏计数互不混合）：首次警告、第二次判定作弊并自动交卷 */
  smallWindowWarnThreshold: 1,
  smallWindowCheatThreshold: 2,
  /* 离开阈值为 0 秒：以下两项默认关闭（0），不再做时间窗归并或失焦确认延迟；仅保留给需要兼容旧行为的部署按需配置 */
  mergeWindowMs: 0,
  blurConfirmMs: 0,
  heartbeatIntervalMs: 10000,
  heartbeatTimeoutMs: 25000,
  heartbeatSweepMs: 5000,
  rateLimitPerMinute: 120,
  maxEventsPerRequest: 200
};

function toPositiveInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 允许 0 的非负整数解析（0 秒阈值合法，不能被回退成旧默认值） */
function toNonNegativeInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function rand(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function createProctoring(opts = {}) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, opts.config || {});
  cfg.enabled = cfg.enabled !== false;
  cfg.warnThreshold = Math.max(1, toPositiveInt(cfg.warnThreshold, 1));
  cfg.cheatThreshold = Math.max(cfg.warnThreshold, toPositiveInt(cfg.cheatThreshold, 3));
  cfg.autoSubmitOnCheat = cfg.autoSubmitOnCheat !== false;
  cfg.smallWindowWarnThreshold = Math.max(1, toPositiveInt(cfg.smallWindowWarnThreshold, 1));
  cfg.smallWindowCheatThreshold = Math.max(
    cfg.smallWindowWarnThreshold,
    toPositiveInt(cfg.smallWindowCheatThreshold, 2)
  );
  cfg.mergeWindowMs = toNonNegativeInt(cfg.mergeWindowMs, 0);
  cfg.blurConfirmMs = toNonNegativeInt(cfg.blurConfirmMs, 0);
  cfg.heartbeatIntervalMs = toPositiveInt(cfg.heartbeatIntervalMs, 10000);
  cfg.heartbeatTimeoutMs = toPositiveInt(cfg.heartbeatTimeoutMs, 25000);
  cfg.heartbeatSweepMs = toPositiveInt(cfg.heartbeatSweepMs, 5000);
  cfg.rateLimitPerMinute = toPositiveInt(cfg.rateLimitPerMinute, 120);
  cfg.maxEventsPerRequest = toPositiveInt(cfg.maxEventsPerRequest, 200);

  const getDB = opts.getDB;
  const save = opts.save || (() => {});
  const audit = opts.audit || (() => {});
  const iso = opts.iso;
  const now = opts.now || (() => new Date());
  const log = opts.log || (() => {});
  const publishCheat = opts.publishCheat || (() => ({ queued: false, error: 'publisher_unavailable' }));
  const syncCheatCount = opts.syncCheatCount || (() => {});
  const syncCheatReview = opts.syncCheatReview || (() => {});
  const getNoticeState = opts.getNoticeState || (() => null);
  /* 自动交卷回调：由 server.js 注入，与手动交卷共用同一判分/成绩生效链路；返回 { done, already, status, submittedAt, objectiveScore, totalScore } */
  const autoSubmit = opts.autoSubmit || (() => ({ done: false, error: 'auto_submit_unavailable' }));

  /** 滑动窗口限频：attemptId → 最近 60s 的请求时间戳 */
  const rateBuckets = new Map();
  const rateAudited = new Map();

  function publicRules() {
    return {
      enabled: cfg.enabled,
      warnThreshold: cfg.warnThreshold,
      cheatThreshold: cfg.cheatThreshold,
      autoSubmitOnCheat: cfg.autoSubmitOnCheat,
      smallWindowWarnThreshold: cfg.smallWindowWarnThreshold,
      smallWindowCheatThreshold: cfg.smallWindowCheatThreshold,
      mergeWindowMs: cfg.mergeWindowMs,
      blurConfirmMs: cfg.blurConfirmMs,
      heartbeatIntervalMs: cfg.heartbeatIntervalMs,
      heartbeatTimeoutMs: cfg.heartbeatTimeoutMs
    };
  }

  function allRecords() {
    const db = getDB();
    if (!Array.isArray(db.proctorRecords)) db.proctorRecords = [];
    return db.proctorRecords;
  }

  function findRecord(attemptId) {
    return allRecords().find((r) => r.attemptId === attemptId) || null;
  }

  /** 创建/获取某份答卷的违规汇总记录；考生、考试信息一律从服务端库内补全，不信任客户端 */
  function ensureRecord(attempt) {
    let rec = findRecord(attempt.id);
    if (rec) return rec;
    const db = getDB();
    const exam = (db.exams || []).find((e) => e.id === attempt.examId) || {};
    const user = (db.users || []).find((u) => u.id === attempt.userId) || {};
    const teacher = (db.users || []).find((u) => u.role === 'teacher' && (!exam.teacherId || u.id === exam.teacherId))
      || (db.users || []).find((u) => u.role === 'teacher')
      || {};
    const t = iso(now());
    rec = {
      id: rand('pr'),
      attemptId: attempt.id,
      examId: attempt.examId,
      examTitle: exam.title || '',
      paperId: attempt.paperId || exam.paperId || '',
      studentId: attempt.userId,
      studentName: user.name || user.realName || attempt.userId,
      studentNo: user.studentNo || user.account || '',
      dept: user.dept || '',
      teacherId: exam.teacherId || teacher.id || '',
      teacherName: exam.teacherName || teacher.name || '',
      status: 'normal',
      effectiveLeaveCount: 0,
      /* 小窗/悬浮窗违规独立计数（不并入 effectiveLeaveCount） */
      overlayCount: 0,
      overlayFirstAt: null,
      overlayLastAt: null,
      overlayWarnedAt: null,
      overlayWarningAckAt: null,
      cheatTriggered: false,
      cheatTriggerMethod: null,
      firstLeaveAt: null,
      lastLeaveAt: null,
      warnedAt: null,
      warningAckAt: null,
      cheatDetectedAt: null,
      activeSessionId: null,
      activeSessionStartedAt: null,
      lastHeartbeatAt: null,
      lastHeartbeatAtMs: null,
      heartbeatMissing: false,
      lastActivityAt: t,
      timeline: [],
      eventResults: {},
      notification: null,
      autoSubmit: null,
      review: { status: null, by: null, byName: '', at: null, note: '' },
      createdAt: t,
      updatedAt: t
    };
    allRecords().push(rec);
    attempt.proctorStatus = rec.status;
    attempt.proctorLeaveCount = 0;
    return rec;
  }

  function normalizeEvent(raw, serverNowMs) {
    const e = raw && typeof raw === 'object' ? raw : {};
    const type = String(e.type || '').trim().slice(0, 40);
    let eventId = '';
    if (typeof e.eventId === 'string' && /^[\w:.\-]{6,80}$/.test(e.eventId)) eventId = e.eventId;
    if (!eventId) eventId = rand('srv');
    const occurred = e.occurredAt !== undefined && e.occurredAt !== null ? new Date(e.occurredAt) : null;
    let occurredMs = occurred && !Number.isNaN(occurred.getTime()) ? occurred.getTime() : null;
    /* 客户端时间仅作参考：明显超前服务端时钟（>5 分钟）的值不参与任何归并计算 */
    if (occurredMs !== null && occurredMs > serverNowMs + 5 * 60 * 1000) occurredMs = null;
    const clientSeqNum = Number(e.clientSeq);
    const clientSeq = Number.isFinite(clientSeqNum) && clientSeqNum >= 0 ? Math.floor(clientSeqNum) : null;
    const methodRaw = e.leaveMethod || e.method || '';
    const leaveMethod = typeof methodRaw === 'string' && /^[\w:.\-]{1,40}$/.test(methodRaw) ? methodRaw : '';
    const leaveSessionRaw = e.leaveSessionId || '';
    const leaveSessionId = typeof leaveSessionRaw === 'string' ? leaveSessionRaw.replace(/[^\w:.\-]/g, '').slice(0, 64) : '';
    const source = e.source === 'mobile_web' ? 'mobile_web' : e.source === 'pc_web' ? 'pc_web' : 'web';
    const sessionId = typeof e.sessionId === 'string' ? e.sessionId.replace(/[^\w.\-]/g, '').slice(0, 64) : '';
    const durationNum = Number(e.durationMs);
    const durationMs = Number.isFinite(durationNum) ? Math.max(0, Math.min(24 * 3600 * 1000, Math.floor(durationNum))) : null;
    const delayNum = Number(e.offlineDelayMs);
    const offlineDelayMs = Number.isFinite(delayNum) ? Math.max(0, Math.min(24 * 3600 * 1000, Math.floor(delayNum))) : 0;
    const offline = e.offline === true || e.offline === 1 || e.offline === '1';
    const detail = typeof e.detail === 'string' ? e.detail.slice(0, 200) : '';
    return {
      type, eventId, clientSeq, occurredMs, occurredRaw: occurred && occurredMs !== null ? iso(occurred) : null,
      leaveMethod, leaveSessionId, source, sessionId, durationMs, offline, offlineDelayMs,
      focused: e.focused === true, detail
    };
  }

  function compactResult(r) {
    return {
      action: r.action,
      counted: !!r.counted,
      merged: !!r.merged,
      status: r.status,
      effectiveLeaveCount: r.effectiveLeaveCount,
      warningAckRequired: !!r.warningAckRequired,
      overlayCount: r.overlayCount,
      overlayWarningAckRequired: !!r.overlayWarningAckRequired,
      cheatNewlyTriggered: !!r.cheatNewlyTriggered,
      reason: r.reason || '',
      method: r.method || '',
      methodLabel: r.methodLabel || '',
      reconciled: !!r.reconciled
    };
  }

  function baseResult(rec, action, counted, reason) {
    return {
      action,
      counted: !!counted,
      merged: false,
      status: rec ? rec.status : 'normal',
      effectiveLeaveCount: rec ? rec.effectiveLeaveCount : 0,
      warningAckRequired: !!(rec && rec.status === 'warned' && !rec.warningAckAt),
      cheatNewlyTriggered: false,
      reason: reason || ''
    };
  }

  function appendRaw(attempt, ev, serverIso, decision) {
    if (!Array.isArray(attempt.events)) attempt.events = [];
    const raw = {
      type: ev.type || 'unknown',
      at: serverIso,
      detail: ev.detail || '',
      eventId: ev.eventId,
      clientSeq: ev.clientSeq,
      occurredAt: ev.occurredRaw,
      receivedAt: serverIso,
      source: ev.source
    };
    if (ev.type === 'page_leave' || ev.type === 'page_return' || ev.type === 'heartbeat') {
      if (ev.leaveMethod) raw.leaveMethod = ev.leaveMethod;
      if (ev.durationMs !== null) raw.durationMs = ev.durationMs;
      if (ev.offline) {
        raw.offline = true;
        raw.offlineDelayMs = ev.offlineDelayMs;
      }
    }
    if (decision) {
      raw.decision = {
        action: decision.action,
        counted: !!decision.counted,
        merged: !!decision.merged,
        reason: decision.reason || ''
      };
    }
    attempt.events.push(raw);
    /* 原始事件上限保护：避免异常刷量把答卷事件数组撑爆（保留最早与最近） */
    if (attempt.events.length > 6000) attempt.events.splice(0, attempt.events.length - 4000);
  }

  function buildCheatPayload(attempt, rec, entry, serverIso) {
    /* 小窗/悬浮窗触发与切屏触发口径分开：通知标题、正文与次数按各自独立计数展示 */
    const bySmallWindow = !!entry && entry.method === 'floating_window';
    const n = bySmallWindow ? (Number(rec.overlayCount) || 0) : rec.effectiveLeaveCount;
    const methodLabel = LEAVE_METHOD_LABEL(entry.method);
    const auto = rec.autoSubmit || null;
    const autoDone = !!(auto && auto.done);
    const autoBySystem = !!(auto && auto.autoSubmitted);
    const what = bySmallWindow ? `第 ${n} 次检测到开启小窗/悬浮窗` : `第 ${n} 次离开考试页面`;
    const firstAt = bySmallWindow ? (rec.overlayFirstAt || rec.firstLeaveAt) : rec.firstLeaveAt;
    const title = autoDone
      ? `【作弊告警·已自动交卷】${rec.studentName}（${rec.studentNo}）在「${rec.examTitle}」${what}`
      : `【作弊告警】${rec.studentName}（${rec.studentNo}）在「${rec.examTitle}」中${what}`;
    const hm = (v) => {
      try {
        const d = new Date(v);
        const pad = (x) => String(x).padStart(2, '0');
        const dt = new Date(d.getTime() + 8 * 3600 * 1000);
        return `${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`;
      } catch {
        return '';
      }
    };
    let actionText;
    if (autoBySystem) {
      actionText = '系统已立即自动提交该答卷并锁定作答状态，已答内容已保留并完成判分，考生无法继续作答。';
    } else if (autoDone) {
      actionText = '该答卷此前已提交，作答状态已锁定。';
    } else if (auto && auto.required === false) {
      actionText = '自动交卷开关已关闭，考生可继续作答，请人工处理。';
    } else {
      actionText = `系统自动交卷未成功（${(auto && auto.error) || '未知原因'}），请监考教师立即人工处理。`;
    }
    const content = `系统于 ${hm(rec.cheatDetectedAt || serverIso)} 检测到${rec.studentName}（学号 ${rec.studentNo || '-'}，${rec.dept || '-'}）`
      + `在「${rec.examTitle}」中${what}，触发方式为${methodLabel}。`
      + `首次${bySmallWindow ? '检测' : '离开'}时间 ${firstAt || '-'}，本次${bySmallWindow ? '检测' : '离开'}时间 ${entry.leaveAt || '-'}。`
      + `${actionText}该答卷已标记为作弊嫌疑、成绩待复核，请核实并决定是否作废成绩。`;
    return {
      attemptId: attempt.id,
      examId: rec.examId,
      examTitle: rec.examTitle,
      paperId: rec.paperId,
      studentId: rec.studentId,
      studentName: rec.studentName,
      studentNo: rec.studentNo,
      dept: rec.dept,
      teacherId: rec.teacherId,
      teacherName: rec.teacherName,
      leaveCount: n,
      effectiveLeaveCount: rec.effectiveLeaveCount,
      overlayCount: Number(rec.overlayCount) || 0,
      firstLeaveAt: firstAt,
      secondLeaveAt: entry.leaveAt,
      cheatDetectedAt: rec.cheatDetectedAt || serverIso,
      triggerMethod: entry.method,
      triggerMethodLabel: methodLabel,
      riskLevel: 'high',
      status: 'cheat_suspect',
      reviewStatus: 'pending_review',
      source: bySmallWindow ? 'system_small_window' : 'system_page_switch',
      sourceLabel: bySmallWindow ? '系统自动检测（小窗/悬浮窗）' : '系统自动检测（页面切换）',
      /* 自动交卷/锁定结果：教师端与管理员端通知卡片据此展示"已自动交卷"及提交时间、成绩 */
      autoSubmitted: autoBySystem,
      autoSubmittedAt: autoBySystem ? (auto.submittedAt || auto.at || serverIso) : null,
      autoSubmitDone: autoDone,
      answersLocked: attempt.status !== 'answering',
      attemptStatus: attempt.status,
      submittedAt: attempt.submittedAt || null,
      objectiveScore: attempt.objectiveScore !== undefined ? attempt.objectiveScore : null,
      totalScore: attempt.totalScore !== undefined ? attempt.totalScore : null,
      submitCause: attempt.submitCause || null,
      dedupeKey: `cheat:${attempt.id}`,
      title,
      content
    };
  }

  function notifyCheat(attempt, rec, entry, serverIso) {
    const payload = buildCheatPayload(attempt, rec, entry, serverIso);
    try {
      const r = publishCheat(payload) || {};
      rec.notification = {
        id: r.id || '',
        topic: 'notice.exam_cheat',
        dedupeKey: payload.dedupeKey,
        status: r.duplicate ? 'duplicate' : (r.queued === false && r.error ? 'failed' : 'published'),
        publishedAt: serverIso,
        adminDeliveredAt: null,
        teacherDeliveredAt: null
      };
      if (rec.notification.status === 'failed') {
        rec.notification.lastError = String(r.error || 'publish_failed').slice(0, 200);
      }
    } catch (err) {
      rec.notification = {
        id: '',
        topic: 'notice.exam_cheat',
        dedupeKey: payload.dedupeKey,
        status: 'failed',
        publishedAt: serverIso,
        adminDeliveredAt: null,
        teacherDeliveredAt: null,
        lastError: String(err && err.message ? err.message : err).slice(0, 200)
      };
      log(`[PROCTOR] 作弊告警发布失败 attempt=${attempt.id} ${rec.notification.lastError}`);
    }
    return payload;
  }

  /**
   * 触发/重试自动交卷：同一答卷只真正提交一次（提交幂等由 server 的 submit 核心函数 status 守卫保证）。
   * - 已成功提交过（done）直接返回，不重复判分、不重复写成绩/发事件；
   * - 上次失败（如判分异常）时允许在后续事件/巡检中重试；
   * - 若答卷已被手动交卷，标记 done+already，不再改写任何成绩数据。
   */
  function performAutoSubmit(attempt, rec, trigger) {
    if (rec.autoSubmit && rec.autoSubmit.done) return rec.autoSubmit;
    const at = iso(now());
    const method = trigger && trigger.method ? trigger.method : '';
    const info = {
      attemptId: attempt.id,
      leaveCount: rec.effectiveLeaveCount,
      cheatDetectedAt: rec.cheatDetectedAt || at,
      triggerMethod: method,
      triggerMethodLabel: LEAVE_METHOD_LABEL(method)
    };
    let out = {};
    if (!cfg.autoSubmitOnCheat) {
      out = { done: false, required: false };
    } else if (attempt.status !== 'answering') {
      out = { done: true, already: true, status: attempt.status };
    } else {
      try {
        out = autoSubmit(attempt, rec, info) || {};
      } catch (err) {
        const msg = String(err && err.message ? err.message : err).slice(0, 200);
        log(`[PROCTOR] 自动交卷失败 attempt=${attempt.id} ${msg}`);
        out = { done: false, error: msg };
      }
    }
    const done = !!out.done;
    rec.autoSubmit = {
      required: cfg.autoSubmitOnCheat,
      attempted: true,
      done,
      autoSubmitted: done && !out.already,
      alreadySubmitted: !!out.already,
      attemptStatus: out.status || attempt.status,
      submittedAt: out.submittedAt || attempt.submittedAt || null,
      objectiveScore: out.objectiveScore !== undefined ? out.objectiveScore : (attempt.objectiveScore !== undefined ? attempt.objectiveScore : null),
      totalScore: out.totalScore !== undefined ? out.totalScore : (attempt.totalScore !== undefined ? attempt.totalScore : null),
      answersLocked: attempt.status !== 'answering',
      at,
      triggerMethod: info.triggerMethod,
      triggerMethodLabel: info.triggerMethodLabel,
      error: out.error || ''
    };
    rec.updatedAt = at;
    return rec.autoSubmit;
  }

  function countLeave(attempt, rec, ev, serverNowMs, serverIso, extra = {}) {
    const prevCount = rec.effectiveLeaveCount;
    const n = prevCount + 1;
    const method = extra.method || ev.leaveMethod || 'tab_hidden';
    const source = extra.source || ev.source || 'web';
    const occMs = extra.occurredMs !== undefined
      ? extra.occurredMs
      : (ev.occurredMs !== null ? ev.occurredMs : serverNowMs);
    const leaveIso = ev.offline && ev.occurredMs !== null ? iso(new Date(ev.occurredMs)) : serverIso;
    rec.effectiveLeaveCount = n;
    rec.firstLeaveAt = rec.firstLeaveAt || leaveIso;
    rec.lastLeaveAt = serverIso;
    rec.lastLeaveReceivedAtMs = serverNowMs;
    rec.lastLeaveOccurredAtMs = occMs;
    if (source && source !== 'web') rec.lastSource = source;
    const entry = {
      id: rand('tl'),
      seq: n,
      leaveAt: leaveIso,
      leaveReceivedAt: serverIso,
      leaveReceivedAtMs: serverNowMs,
      leaveOccurredAtMs: occMs,
      returnedAt: null,
      durationMs: null,
      method,
      methodLabel: LEAVE_METHOD_LABEL(method),
      leaveSessionId: extra.leaveSessionId || ev.leaveSessionId || '',
      source,
      offline: !!ev.offline,
      offlineDelayMs: ev.offlineDelayMs || 0,
      eventId: extra.eventId || ev.eventId || '',
      sessionId: ev.sessionId || '',
      reconciled: false,
      decision: null
    };
    rec.timeline.push(entry);
    if (rec.timeline.length > 200) rec.timeline.splice(0, rec.timeline.length - 200);

    let action = 'recorded';
    let cheatNewlyTriggered = false;
    if (n >= cfg.cheatThreshold) {
      rec.status = 'cheat_suspect';
      action = 'cheat_suspect';
      if (!rec.cheatTriggered) {
        rec.cheatTriggered = true;
        rec.cheatTriggerMethod = rec.cheatTriggerMethod || method;
        cheatNewlyTriggered = true;
        rec.cheatDetectedAt = serverIso;
        rec.review = { status: 'pending_review', by: null, byName: '', at: null, note: '' };
        audit('系统', 'system', '判定作弊嫌疑', attempt.id,
          `第 ${n} 次有效离开考试页面（${LEAVE_METHOD_LABEL(method)}），已生成作弊记录并通知管理员端与教师端`);
        /* 第二次（达到 cheatThreshold）离开：立即自动提交当前试卷并锁定作答，同一答卷只执行一次 */
        performAutoSubmit(attempt, rec, { method });
        notifyCheat(attempt, rec, entry, serverIso);
      } else {
        try {
          syncCheatCount(attempt.id, n);
        } catch (err) {
          log(`[PROCTOR] 同步告警次数失败 attempt=${attempt.id} ${err.message}`);
        }
        audit('系统', 'system', '切屏次数累加', attempt.id,
          `第 ${n} 次有效离开考试页面（${LEAVE_METHOD_LABEL(method)}），同一答卷不重复发送告警`);
      }
    } else if (n >= cfg.warnThreshold) {
      rec.status = 'warned';
      if (!rec.warnedAt) rec.warnedAt = serverIso;
      action = 'warned';
      audit('系统', 'system', '切屏警告', attempt.id,
        `第 ${n} 次有效离开考试页面（${LEAVE_METHOD_LABEL(method)}），已向考生下发警告`);
    } else {
      audit('系统', 'system', '切屏留痕', attempt.id, `第 ${n} 次有效离开考试页面（${LEAVE_METHOD_LABEL(method)}）`);
    }

    entry.decision = { action, status: rec.status, effectiveLeaveCount: n };
    attempt.proctorStatus = rec.status;
    attempt.proctorLeaveCount = n;
    if (rec.cheatTriggered) attempt.proctorCheat = true;
    rec.updatedAt = serverIso;

    return {
      action,
      counted: true,
      merged: false,
      status: rec.status,
      effectiveLeaveCount: n,
      warningAckRequired: rec.status === 'warned' && !rec.warningAckAt,
      cheatNewlyTriggered,
      method,
      methodLabel: LEAVE_METHOD_LABEL(method)
    };
  }

  /** 同一次离开会话的重复信号：返回与原计数一致的结果，不新增计数、不重复告警 */
  function mergedLeaveResult(rec, ev, reason) {
    const method = ev.leaveMethod || 'tab_hidden';
    return {
      action: 'merged',
      counted: false,
      merged: true,
      status: rec.status,
      effectiveLeaveCount: rec.effectiveLeaveCount,
      warningAckRequired: rec.status === 'warned' && !rec.warningAckAt,
      cheatNewlyTriggered: false,
      reason: reason || '',
      method,
      methodLabel: LEAVE_METHOD_LABEL(method)
    };
  }

  function applyLeave(attempt, rec, ev, serverNowMs, serverIso) {
    /* 多标签接管：旧会话（非当前活动会话）的离开信号只留痕、不计次 */
    if (rec.activeSessionId && ev.sessionId && ev.sessionId !== rec.activeSessionId) {
      return baseResult(rec, 'ignored', false, 'session_superseded');
    }
    /* 已交卷/已结束或已超时：只留痕不计次，避免交卷后切走被误判 */
    if (attempt.status !== 'answering') return baseResult(rec, 'ignored', false, 'not_answering');
    if (attempt.deadlineAt) {
      const deadlineMs = new Date(attempt.deadlineAt).getTime();
      if (Number.isFinite(deadlineMs) && serverNowMs > deadlineMs) {
        return baseResult(rec, 'ignored', false, 'expired');
      }
    }

    /* 心跳超时已记疑似离开 → 恢复后补报的真实离开事件按"以补报为准"合并回该条，不重复计次 */
    if (ev.offline && rec.timeline.length) {
      const last = rec.timeline[rec.timeline.length - 1];
      const occMs = ev.occurredMs !== null ? ev.occurredMs : serverNowMs;
      if (
        last.method === 'heartbeat_timeout' &&
        !last.reconciled &&
        Math.abs(occMs - (last.leaveReceivedAtMs || 0)) <= cfg.heartbeatTimeoutMs + 15000
      ) {
        last.reconciled = true;
        last.method = ev.leaveMethod || 'tab_hidden';
        last.methodLabel = LEAVE_METHOD_LABEL(last.method);
        last.offline = true;
        last.offlineDelayMs = ev.offlineDelayMs || 0;
        last.eventId = ev.eventId;
        last.leaveSessionId = ev.leaveSessionId || last.leaveSessionId || '';
        last.sessionId = ev.sessionId || last.sessionId;
        last.leaveAt = iso(new Date(occMs));
        last.leaveOccurredAtMs = occMs;
        const dec = last.decision || {
          action: rec.status === 'cheat_suspect' ? 'cheat_suspect' : (rec.status === 'warned' ? 'warned' : 'recorded'),
          status: rec.status,
          effectiveLeaveCount: rec.effectiveLeaveCount
        };
        return {
          action: dec.action,
          counted: true,
          merged: false,
          reconciled: true,
          status: rec.status,
          effectiveLeaveCount: rec.effectiveLeaveCount,
          warningAckRequired: rec.status === 'warned' && !rec.warningAckAt,
          cheatNewlyTriggered: false,
          method: last.method,
          methodLabel: last.methodLabel
        };
      }
    }

    /*
     * 重复信号归并（不设时间窗，不延迟计数）：
     * - 新客户端每次“离开→返回”会话生成唯一 leaveSessionId，同一会话内的重复 page_leave（换 eventId 重试、
     *   blur 与 visibilitychange 先后到达等）按 leaveSessionId 归并，只计 1 次；
     * - 返回后再次离开会生成新的 leaveSessionId，即使与上次间隔 0 秒也立即作为新离开计次；
     * - 未携带 leaveSessionId 的旧客户端：仅当显式配置 mergeWindowMs > 0 且上一条离开尚未返回时才按时间窗归并，
     *   默认 0 秒阈值下不做任何时间窗归并。
     */
    if (ev.leaveSessionId) {
      const seen = rec.timeline.some((t) => t.leaveSessionId && t.leaveSessionId === ev.leaveSessionId);
      if (seen) return mergedLeaveResult(rec, ev, 'duplicate_leave_session');
    } else if (cfg.mergeWindowMs > 0 && rec.timeline.length) {
      const last = rec.timeline[rec.timeline.length - 1];
      if (!last.returnedAt) {
        const lastRecv = last.leaveReceivedAtMs || 0;
        const lastOcc = last.leaveOccurredAtMs || lastRecv;
        const occMs = ev.occurredMs !== null ? ev.occurredMs : serverNowMs;
        const gap = ev.offline && ev.occurredMs !== null ? occMs - lastOcc : serverNowMs - lastRecv;
        if (gap >= 0 && gap < cfg.mergeWindowMs) return mergedLeaveResult(rec, ev, 'duplicate_signal_window');
      }
    }

    return countLeave(attempt, rec, ev, serverNowMs, serverIso);
  }

  function closeLeaveEntry(entry, ev, serverNowMs, serverIso) {
    entry.returnedAt = serverIso;
    entry.durationMs = ev.durationMs !== null
      ? ev.durationMs
      : Math.max(0, serverNowMs - (entry.leaveReceivedAtMs || serverNowMs));
  }

  function applyReturn(rec, ev, serverNowMs, serverIso) {
    if (rec.activeSessionId && ev.sessionId && ev.sessionId !== rec.activeSessionId) {
      return baseResult(rec, 'ignored', false, 'session_superseded');
    }
    /* 优先按 leaveSessionId 精确闭合对应离开（避免并发/离线乱序时把返回记到别的离开上） */
    if (ev.leaveSessionId) {
      for (let i = rec.timeline.length - 1; i >= 0; i -= 1) {
        const entry = rec.timeline[i];
        if (entry.leaveSessionId === ev.leaveSessionId && !entry.returnedAt) {
          closeLeaveEntry(entry, ev, serverNowMs, serverIso);
          rec.updatedAt = serverIso;
          return baseResult(rec, 'recorded', false, '');
        }
      }
    }
    for (let i = rec.timeline.length - 1; i >= 0; i -= 1) {
      const entry = rec.timeline[i];
      if (!entry.returnedAt) {
        closeLeaveEntry(entry, ev, serverNowMs, serverIso);
        rec.updatedAt = serverIso;
        return baseResult(rec, 'recorded', false, '');
      }
    }
    return baseResult(rec, 'recorded', false, 'no_open_leave');
  }

  function traceOnly(attempt, rec, ev, serverNowMs, serverIso) {
    const res = baseResult(rec, 'recorded', false, 'trace_only');
    return res;
  }

  /**
   * 小窗 / 悬浮窗违规（独立计数，不与切屏计数混用）：
   * - 首次（达到 smallWindowWarnThreshold）：警告并返回 overlayWarningAckRequired，由前端弹窗告知考生关闭；
   * - 第二次（达到 smallWindowCheatThreshold）：判定作弊嫌疑，立即自动交卷并通知管理员端 / 教师端；
   * - 已交卷、已超时或非活动会话：只留痕不计次。
   */
  function applySmallWindow(attempt, rec, ev, serverNowMs, serverIso) {
    const curOverlay = Number(rec.overlayCount) || 0;
    if (rec.activeSessionId && ev.sessionId && ev.sessionId !== rec.activeSessionId) {
      return Object.assign(baseResult(rec, 'ignored', false, 'session_superseded'), { overlayCount: curOverlay });
    }
    if (attempt.status !== 'answering') {
      return Object.assign(baseResult(rec, 'ignored', false, 'not_answering'), { overlayCount: curOverlay });
    }
    if (attempt.deadlineAt) {
      const deadlineMs = new Date(attempt.deadlineAt).getTime();
      if (Number.isFinite(deadlineMs) && serverNowMs > deadlineMs) {
        return Object.assign(baseResult(rec, 'ignored', false, 'expired'), { overlayCount: curOverlay });
      }
    }

    const n = curOverlay + 1;
    rec.overlayCount = n;
    if (curOverlay === 0) rec.overlayFirstAt = serverIso;
    rec.overlayLastAt = serverIso;
    const method = 'floating_window';
    const detail = ev.detail ? `（${ev.detail.slice(0, 80)}）` : '';
    let action = 'recorded';
    let cheatNewlyTriggered = false;
    let overlayWarningAckRequired = false;

    if (n >= cfg.smallWindowCheatThreshold) {
      rec.status = 'cheat_suspect';
      action = 'cheat_suspect';
      const entry = {
        id: rand('tl'),
        seq: rec.timeline.length + 1,
        leaveAt: serverIso,
        leaveReceivedAt: serverIso,
        leaveReceivedAtMs: serverNowMs,
        leaveOccurredAtMs: ev.occurredMs !== null ? ev.occurredMs : serverNowMs,
        returnedAt: null,
        durationMs: null,
        method,
        methodLabel: LEAVE_METHOD_LABEL(method),
        leaveSessionId: '',
        source: ev.source || 'web',
        offline: !!ev.offline,
        offlineDelayMs: ev.offlineDelayMs || 0,
        eventId: ev.eventId || '',
        sessionId: ev.sessionId || '',
        reconciled: false,
        overlay: true,
        decision: null
      };
      rec.timeline.push(entry);
      if (rec.timeline.length > 200) rec.timeline.splice(0, rec.timeline.length - 200);
      if (!rec.cheatTriggered) {
        rec.cheatTriggered = true;
        rec.cheatTriggerMethod = method;
        cheatNewlyTriggered = true;
        rec.cheatDetectedAt = serverIso;
        rec.review = { status: 'pending_review', by: null, byName: '', at: null, note: '' };
        entry.decision = { action, status: rec.status, overlayCount: n };
        audit('系统', 'system', '判定作弊嫌疑', attempt.id,
          `第 ${n} 次检测到开启小窗/悬浮窗${detail}，系统已立即自动交卷并通知管理员端与教师端`);
        performAutoSubmit(attempt, rec, { method });
        notifyCheat(attempt, rec, entry, serverIso);
      } else {
        entry.decision = { action: 'recorded', status: rec.status, overlayCount: n };
        audit('系统', 'system', '小窗次数累加', attempt.id,
          `第 ${n} 次检测到开启小窗/悬浮窗${detail}，同一答卷不重复发送告警`);
        if (rec.cheatTriggerMethod === method) {
          try {
            syncCheatCount(attempt.id, n);
          } catch (err) {
            log(`[PROCTOR] 同步小窗告警次数失败 attempt=${attempt.id} ${err.message}`);
          }
        }
      }
    } else if (n >= cfg.smallWindowWarnThreshold) {
      rec.overlayWarnedAt = rec.overlayWarnedAt || serverIso;
      rec.overlayWarningAckAt = null;
      overlayWarningAckRequired = true;
      action = 'warned';
      audit('系统', 'system', '小窗警告', attempt.id,
        `第 ${n} 次检测到开启小窗/悬浮窗${detail}，已向考生下发警告`);
    } else {
      audit('系统', 'system', '小窗留痕', attempt.id, `第 ${n} 次检测到开启小窗/悬浮窗${detail}`);
    }

    rec.updatedAt = serverIso;
    attempt.proctorStatus = rec.status;
    if (rec.cheatTriggered) attempt.proctorCheat = true;
    return {
      action,
      counted: true,
      merged: false,
      status: rec.status,
      effectiveLeaveCount: rec.effectiveLeaveCount,
      /* 小窗警告与切屏警告分开：不置 warningAckRequired，避免前端弹出「离开考试页面」的切屏警告 */
      warningAckRequired: false,
      overlayCount: n,
      overlayWarningAckRequired,
      cheatNewlyTriggered,
      method,
      methodLabel: LEAVE_METHOD_LABEL(method)
    };
  }

  function handleEvents(attempt, me, rawList) {
    const nowD = now();
    const serverNowMs = nowD.getTime();
    const serverIso = iso(nowD);
    const list = Array.isArray(rawList) ? rawList : [rawList];

    if (list.length > cfg.maxEventsPerRequest) {
      return {
        error: {
          code: 'VALIDATION_ERROR',
          message: `单次最多上报 ${cfg.maxEventsPerRequest} 条事件`,
          http: 400
        }
      };
    }

    if (!cfg.enabled) {
      const results = list.map((raw) => {
        const ev = normalizeEvent(raw, serverNowMs);
        appendRaw(attempt, ev, serverIso, { action: 'ignored', counted: false, merged: false, reason: 'disabled' });
        return { action: 'ignored', counted: false, merged: false, status: 'normal', effectiveLeaveCount: 0, warningAckRequired: false, reason: 'disabled' };
      });
      return { results, proctor: summaryOf(attempt) };
    }

    /* 防刷量：按答卷滑动窗口限频（每分钟请求数，而非事件数，避免心跳正常上报被误伤） */
    const bucket = (rateBuckets.get(attempt.id) || []).filter((t) => serverNowMs - t < 60000);
    if (bucket.length >= cfg.rateLimitPerMinute) {
      const lastAt = rateAudited.get(attempt.id) || 0;
      if (serverNowMs - lastAt > 60000) {
        rateAudited.set(attempt.id, serverNowMs);
        audit(me && me.name ? me.name : '考生', me && me.role ? me.role : 'student', '异常请求拦截', attempt.id,
          `防作弊事件上报超过限频（${cfg.rateLimitPerMinute} 次/分钟），已拒绝并保留原始审计`);
      }
      rateBuckets.set(attempt.id, bucket);
      return { error: { code: 'RATE_LIMITED', message: '事件上报过于频繁，请稍后再试', http: 429 } };
    }
    bucket.push(serverNowMs);
    rateBuckets.set(attempt.id, bucket);

    const rec = ensureRecord(attempt);
    const results = [];
    for (const raw of list) {
      const ev = normalizeEvent(raw, serverNowMs);

      /* 幂等：eventId 重复上报返回首次处理结果，不重复计数、不重复追加原始事件 */
      if (ev.eventId && rec.eventResults[ev.eventId]) {
        results.push({ ...rec.eventResults[ev.eventId], duplicate: true });
        continue;
      }

      let result;
      switch (ev.type) {
        case 'page_leave':
          result = applyLeave(attempt, rec, ev, serverNowMs, serverIso);
          break;
        case 'page_return':
          result = applyReturn(rec, ev, serverNowMs, serverIso);
          break;
        case 'small_window':
          result = applySmallWindow(attempt, rec, ev, serverNowMs, serverIso);
          break;
        case 'small_window_ack': {
          if ((rec.overlayCount || 0) > 0 && !rec.overlayWarningAckAt) {
            rec.overlayWarningAckAt = serverIso;
            rec.updatedAt = serverIso;
          }
          result = baseResult(rec, 'recorded', false, '');
          break;
        }
        case 'heartbeat': {
          if (rec.activeSessionId && ev.sessionId && ev.sessionId !== rec.activeSessionId) {
            result = baseResult(rec, 'ignored', false, 'session_superseded');
          } else {
            if (!rec.activeSessionId && ev.sessionId) rec.activeSessionId = ev.sessionId;
            rec.lastHeartbeatAt = serverIso;
            rec.lastHeartbeatAtMs = serverNowMs;
            rec.heartbeatMissing = false;
            rec.updatedAt = serverIso;
            result = baseResult(rec, 'recorded', false, '');
          }
          break;
        }
        case 'session_start': {
          if (ev.sessionId) {
            rec.activeSessionId = ev.sessionId;
            rec.activeSessionStartedAt = serverIso;
          }
          rec.lastHeartbeatAt = serverIso;
          rec.lastHeartbeatAtMs = serverNowMs;
          rec.heartbeatMissing = false;
          rec.updatedAt = serverIso;
          result = baseResult(rec, 'recorded', false, '');
          break;
        }
        case 'warning_ack': {
          if ((rec.status === 'warned' || rec.status === 'cheat_suspect') && !rec.warningAckAt) {
            rec.warningAckAt = serverIso;
            rec.updatedAt = serverIso;
          }
          result = baseResult(rec, 'recorded', false, '');
          break;
        }
        default:
          /* 旧客户端 blur 与复制/粘贴/全屏/右键等仅留痕，不参与切屏计数（兼容要求） */
          result = traceOnly(attempt, rec, ev, serverNowMs, serverIso);
          break;
      }

      if (ev.eventId) {
        rec.eventResults[ev.eventId] = compactResult(result);
        const keys = Object.keys(rec.eventResults);
        if (keys.length > 3000) {
          keys.slice(0, 800).forEach((k) => delete rec.eventResults[k]);
        }
      }
      rec.lastActivityAt = serverIso;
      if (ev.source && ev.source !== 'web') rec.lastSource = ev.source;
      appendRaw(attempt, ev, serverIso, result);
      results.push(result);
    }
    /* 兜底：历史作弊记录（升级前已判定但未自动交卷）或上次自动交卷失败时，在本批事件处理后补做一次自动交卷 */
    if (rec.cheatTriggered && attempt.status === 'answering' && !(rec.autoSubmit && rec.autoSubmit.done)) {
      const last = rec.timeline.length ? rec.timeline[rec.timeline.length - 1] : null;
      performAutoSubmit(attempt, rec, { method: last ? last.method : '' });
    }
    rec.updatedAt = serverIso;
    return { results, proctor: summaryOf(attempt, rec) };
  }

  function publicNotification(attemptId, rec) {
    if (!rec.notification) return null;
    const n = Object.assign({}, rec.notification);
    try {
      const st = getNoticeState(attemptId);
      if (st) {
        if (st.admin) {
          n.adminDeliveredAt = st.admin.createdAt || n.adminDeliveredAt;
          n.adminRead = !!st.admin.read;
          n.adminReadAt = st.admin.readAt || null;
        }
        if (st.teacher) {
          n.teacherDeliveredAt = st.teacher.createdAt || n.teacherDeliveredAt;
          n.teacherRead = !!st.teacher.read;
          n.teacherReadAt = st.teacher.readAt || null;
        }
        if (st.reviewStatus && rec.review) {
          n.reviewStatus = rec.review.status || st.reviewStatus;
        }
      }
    } catch {
      /* 查询投递状态失败不影响主流程 */
    }
    return n;
  }

  function summaryOf(attempt, recArg) {
    const rec = recArg || findRecord(attempt.id);
    if (!rec) {
      return {
        attemptId: attempt.id,
        status: 'normal',
        effectiveLeaveCount: 0,
        overlayCount: 0,
        overlayFirstAt: null,
        overlayLastAt: null,
        overlayWarnedAt: null,
        overlayWarningAckAt: null,
        overlayWarningRequired: false,
        cheatTriggerMethod: null,
        cheatTriggered: false,
        pendingReview: false,
        warningAckRequired: false,
        firstLeaveAt: null,
        lastLeaveAt: null,
        warnedAt: null,
        warningAckAt: null,
        cheatDetectedAt: null,
        timeline: [],
        review: null,
        notification: null,
        autoSubmitOnCheat: cfg.autoSubmitOnCheat,
        autoSubmitted: false,
        autoSubmittedAt: null,
        autoSubmitDone: false,
        attemptStatus: attempt.status || null,
        answersLocked: attempt.status !== 'answering',
        submitCause: attempt.submitCause || null,
        submission: null,
        rules: publicRules()
      };
    }
    const reviewStatus = rec.review ? rec.review.status : null;
    const pendingReview = !!rec.cheatTriggered && (!reviewStatus || reviewStatus === 'pending_review');
    const auto = rec.autoSubmit || null;
    return {
      attemptId: attempt.id,
      examId: rec.examId,
      examTitle: rec.examTitle,
      studentId: rec.studentId,
      studentName: rec.studentName,
      studentNo: rec.studentNo,
      dept: rec.dept,
      teacherId: rec.teacherId,
      teacherName: rec.teacherName,
      status: rec.status,
      effectiveLeaveCount: rec.effectiveLeaveCount,
      /* 小窗/悬浮窗独立计数与警告确认状态：首次警告弹窗据此展示，与切屏警告互不干扰 */
      overlayCount: Number(rec.overlayCount) || 0,
      overlayFirstAt: rec.overlayFirstAt || null,
      overlayLastAt: rec.overlayLastAt || null,
      overlayWarnedAt: rec.overlayWarnedAt || null,
      overlayWarningAckAt: rec.overlayWarningAckAt || null,
      overlayWarningRequired:
        (Number(rec.overlayCount) || 0) > 0 && !rec.overlayWarningAckAt && !rec.cheatTriggered,
      /* 触发作弊判定的方式（如 floating_window）：前端据此选择「离开页面 / 开启小窗」的提示文案 */
      cheatTriggerMethod: rec.cheatTriggerMethod || null,
      cheatTriggered: rec.cheatTriggered,
      pendingReview,
      warningAckRequired: rec.status === 'warned' && !rec.warningAckAt,
      firstLeaveAt: rec.firstLeaveAt,
      lastLeaveAt: rec.lastLeaveAt,
      warnedAt: rec.warnedAt,
      warningAckAt: rec.warningAckAt,
      cheatDetectedAt: rec.cheatDetectedAt,
      /* 自动交卷/锁定状态（服务端权威）：前端据此立即锁定作答并提示已自动交卷 */
      autoSubmitOnCheat: cfg.autoSubmitOnCheat,
      autoSubmitted: !!(auto && auto.autoSubmitted),
      autoSubmittedAt: auto && auto.autoSubmitted ? (auto.submittedAt || auto.at || null) : null,
      autoSubmitDone: !!(auto && auto.done),
      attemptStatus: attempt.status || null,
      answersLocked: attempt.status !== 'answering',
      submitCause: attempt.submitCause || null,
      submission: auto ? {
        required: !!auto.required,
        done: !!auto.done,
        autoSubmitted: !!auto.autoSubmitted,
        alreadySubmitted: !!auto.alreadySubmitted,
        attemptStatus: auto.attemptStatus || attempt.status || null,
        submittedAt: auto.submittedAt || attempt.submittedAt || null,
        objectiveScore: auto.objectiveScore !== undefined ? auto.objectiveScore : null,
        totalScore: auto.totalScore !== undefined ? auto.totalScore : null,
        answersLocked: attempt.status !== 'answering',
        error: auto.error || ''
      } : null,
      timeline: (rec.timeline || []).map((t) => ({
        seq: t.seq,
        leaveAt: t.leaveAt,
        leaveReceivedAt: t.leaveReceivedAt,
        returnedAt: t.returnedAt,
        durationMs: t.durationMs,
        method: t.method,
        methodLabel: t.methodLabel,
        source: t.source,
        offline: !!t.offline,
        offlineDelayMs: t.offlineDelayMs || 0,
        reconciled: !!t.reconciled,
        decision: t.decision || null
      })),
      review: rec.review ? Object.assign({}, rec.review) : null,
      notification: publicNotification(attempt.id, rec),
      rules: publicRules()
    };
  }

  function listRecords(opts2 = {}) {
    const db = getDB();
    const examId = opts2.examId && opts2.examId !== 'ALL' ? opts2.examId : '';
    const attemptsById = new Map((db.attempts || []).map((a) => [a.id, a]));
    const items = allRecords()
      .filter((r) => (!examId || r.examId === examId))
      .filter((r) => r.effectiveLeaveCount > 0 || r.cheatTriggered || (Number(r.overlayCount) || 0) > 0)
      .map((r) => {
        const a = attemptsById.get(r.attemptId);
        if (a) return Object.assign({ examTitle: r.examTitle }, summaryOf(a, r));
        return {
          attemptId: r.attemptId,
          examId: r.examId,
          examTitle: r.examTitle,
          studentId: r.studentId,
          studentName: r.studentName,
          studentNo: r.studentNo,
          dept: r.dept,
          status: r.status,
          effectiveLeaveCount: r.effectiveLeaveCount,
          overlayCount: Number(r.overlayCount) || 0,
          overlayWarningRequired: false,
          cheatTriggered: r.cheatTriggered,
          pendingReview: r.cheatTriggered && (!r.review || !r.review.status || r.review.status === 'pending_review'),
          warningAckRequired: r.status === 'warned' && !r.warningAckAt,
          firstLeaveAt: r.firstLeaveAt,
          lastLeaveAt: r.lastLeaveAt,
          warnedAt: r.warnedAt,
          warningAckAt: r.warningAckAt,
          cheatDetectedAt: r.cheatDetectedAt,
          autoSubmitted: !!(r.autoSubmit && r.autoSubmit.autoSubmitted),
          autoSubmittedAt: r.autoSubmit && r.autoSubmit.autoSubmitted ? (r.autoSubmit.submittedAt || r.autoSubmit.at || null) : null,
          autoSubmitDone: !!(r.autoSubmit && r.autoSubmit.done),
          answersLocked: !!(r.autoSubmit && r.autoSubmit.answersLocked),
          submission: r.autoSubmit || null,
          timeline: r.timeline || [],
          review: r.review || null,
          notification: r.notification || null
        };
      })
      .sort((a, b) => {
        /* 作弊嫌疑置顶；同级按最近触发/离开时间倒序 */
        const rank = (x) => (x.cheatTriggered ? 0 : 1);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        const ta = new Date(b.cheatDetectedAt || b.lastLeaveAt || 0).getTime();
        const tb = new Date(a.cheatDetectedAt || a.lastLeaveAt || 0).getTime();
        return ta - tb;
      });
    return {
      items,
      summary: {
        total: items.length,
        cheatSuspect: items.filter((x) => x.cheatTriggered).length,
        warned: items.filter((x) => x.status === 'warned').length,
        pendingReview: items.filter((x) => x.pendingReview).length,
        dismissed: items.filter((x) => x.review && x.review.status === 'dismissed_false_positive').length,
        confirmedCheat: items.filter((x) => x.review && x.review.status === 'confirmed_cheat').length
      },
      rules: publicRules()
    };
  }

  function review(attemptId, action, me, note) {
    const db = getDB();
    const attempt = (db.attempts || []).find((a) => a.id === attemptId);
    if (!attempt) return { ok: false, code: 'NOT_FOUND', message: '答卷不存在', http: 404 };
    const rec = findRecord(attemptId);
    if (!rec || !rec.cheatTriggered) {
      return { ok: false, code: 'CONFLICT', message: '该答卷尚未触发作弊嫌疑，无需复核', http: 409 };
    }
    /* withdraw：撤回已确认作弊 / 已撤销误报，复核状态恢复为待复核（两端通知同步还原） */
    const target =
      action === 'withdraw'
        ? 'pending_review'
        : action === 'confirm_cheat'
          ? 'confirmed_cheat'
          : 'dismissed_false_positive';
    const at = iso(now());
    if (target === 'pending_review') {
      if (!rec.review || !rec.review.status || rec.review.status === 'pending_review') {
        return { ok: true, data: Object.assign({ unchanged: true }, summaryOf(attempt, rec)) };
      }
    } else if (rec.review && rec.review.status === target) {
      return { ok: true, data: Object.assign({ unchanged: true }, summaryOf(attempt, rec)) };
    }
    const safeNote = typeof note === 'string' ? note.slice(0, 200) : '';
    const byName = me.name || me.account || me.id;
    const prevStatus = (rec.review && rec.review.status) || 'pending_review';
    if (target === 'pending_review') {
      /* 恢复待复核：清空结论（保留审计日志），两端通知回到可再次处置状态 */
      rec.review = null;
      attempt.proctorReviewStatus = 'pending_review';
      attempt.proctorPendingReview = true;
    } else {
      rec.review = {
        status: target,
        by: me.id,
        byName,
        at,
        note: safeNote
      };
      attempt.proctorReviewStatus = target;
      attempt.proctorPendingReview = target === 'pending_review';
    }
    rec.updatedAt = at;
    const auditAction =
      target === 'pending_review'
        ? prevStatus === 'confirmed_cheat'
          ? '撤回确认作弊'
          : '取消撤销误报'
        : target === 'confirmed_cheat'
          ? '确认作弊'
          : '撤销误报';
    const auditDetail =
      target === 'pending_review'
        ? `${prevStatus === 'confirmed_cheat' ? '撤回已确认的作弊结论' : '取消误报撤销'}，恢复为待复核并同步两端通知`
        : target === 'confirmed_cheat'
          ? `确认页面切换作弊嫌疑成立${safeNote ? `：${safeNote}` : ''}`
          : `标记页面切换告警为误报并撤销两端通知${safeNote ? `：${safeNote}` : ''}`;
    audit(byName, me.role, auditAction, attemptId, auditDetail);
    try {
      syncCheatReview(attemptId, { status: target, by: me.id, byName, at, note: safeNote });
    } catch (err) {
      log(`[PROCTOR] 同步复核状态失败 attempt=${attemptId} ${err.message}`);
    }
    save();
    return { ok: true, data: summaryOf(attempt, rec) };
  }

  /**
   * 心跳兜底巡检：监测会话开始后超过 heartbeatTimeoutMs 未收到心跳，且没有"已离开未返回"的计数记录时，
   * 记一次疑似离开（method=heartbeat_timeout）并标注来源，供教师复核区分。
   */
  function sweepHeartbeats() {
    if (!cfg.enabled) return 0;
    const db = getDB();
    const nowMs = now().getTime();
    const serverIso = iso(new Date(nowMs));
    let changed = 0;
    for (const attempt of db.attempts || []) {
      if (!attempt || attempt.status !== 'answering') continue;
      const rec = findRecord(attempt.id);
      if (!rec) continue;
      if (!rec.lastHeartbeatAtMs) continue;
      if (rec.heartbeatMissing) continue;
      if (nowMs - rec.lastHeartbeatAtMs <= cfg.heartbeatTimeoutMs) continue;
      /* 已有离开未返回（切后台/关页已上报 page_leave）：不重复计，等 page_return 或补报 */
      const lastEntry = rec.timeline.length ? rec.timeline[rec.timeline.length - 1] : null;
      if (lastEntry && !lastEntry.returnedAt) continue;
      /* 刚发生过有效离开，仍处于本次离开的时间窗内：不重复计 */
      if (rec.lastLeaveReceivedAtMs && nowMs - rec.lastLeaveReceivedAtMs <= cfg.heartbeatTimeoutMs) continue;

      rec.heartbeatMissing = true;
      rec.lastHeartbeatTimeoutAt = serverIso;
      const result = countLeave(attempt, rec, {
        type: 'page_leave',
        eventId: rand('hb'),
        source: rec.lastSource || 'web',
        leaveMethod: 'heartbeat_timeout',
        occurredMs: null,
        offline: false,
        offlineDelayMs: 0,
        sessionId: rec.activeSessionId || '',
        detail: '心跳超时（疑似离开）'
      }, nowMs, serverIso, { method: 'heartbeat_timeout', source: rec.lastSource || 'web', occurredMs: nowMs });
      /* 心跳超时触发第二次离开时 countLeave 内已自动交卷；这里兜底历史记录/上次失败的重试 */
      if (rec.cheatTriggered && attempt.status === 'answering' && !(rec.autoSubmit && rec.autoSubmit.done)) {
        performAutoSubmit(attempt, rec, { method: 'heartbeat_timeout' });
      }
      appendRaw(attempt, {
        type: 'page_leave',
        eventId: rand('hb'),
        source: rec.lastSource || 'web',
        leaveMethod: 'heartbeat_timeout',
        occurredMs: null,
        offline: false,
        offlineDelayMs: 0,
        durationMs: null,
        detail: '心跳超时（疑似离开）'
      }, serverIso, result);
      rec.updatedAt = serverIso;
      changed += 1;
      log(`[PROCTOR] 心跳超时记疑似离开 attempt=${attempt.id} count=${rec.effectiveLeaveCount}`);
    }
    if (changed) save();
    return changed;
  }

  return {
    config: cfg,
    publicRules,
    ensureRecord,
    handleEvents,
    summaryOf,
    listRecords,
    review,
    sweepHeartbeats,
    findRecord
  };
}

module.exports = { createProctoring, LEAVE_METHODS, LEAVE_METHOD_LABEL };

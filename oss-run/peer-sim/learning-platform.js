#!/usr/bin/env node
'use strict';
/**
 * 自学平台（learning）· 联调实体
 * ============================================================================
 * 契约：《考试平台与自学平台对接技术文档》I-01~I-08（learning-progress/1.0）
 *
 * 职责（与真实自学平台一致）：
 *   · 学习进度是权威事实：提供 I-03 准入回源判定、I-04 进度快照
 *   · 课程 100% 完成时产生 course.completed 事件，写入本地发件箱后异步投递（推是通知）
 *   · 接收考试平台的 I-06 回执；支持 I-07 游标补拉、I-08 重放与状态查询
 *   · 不接收、不存储考试成绩（成绩权威在考试平台，红线）
 *
 * 独立运行：
 *   PORT=18101 PLATFORM=learning PEER_SECRET=peer-demo-secret \
 *   GATEWAY_ENABLED=1 GATEWAY_BASE=http://127.0.0.1:18088 \
 *   GW_INTERNAL_SECRET=dev-learning-internal-secret \
 *   GW_APP_KEY=jy-learning-svc GW_APP_SECRET=dev-learning-app-secret \
 *   DATA_DIR=... node learning-platform.js
 *
 * 联调管理端点（仅本地运维用，生产不暴露）：
 *   POST /admin/progress  {userId, courseId, progress, chapters?}   设置进度（100 触发事件）
 *   POST /admin/flush     立即冲刷发件箱
 *   GET  /admin/state     进度 / 事件 / 发件箱 / 回执概览
 */
const C = require('./common');

const PORT = C.cfg.port || 18101;
const THRESHOLD = Number(process.env.UNLOCK_THRESHOLD || 80);
const EVENT_PATH = process.env.EXAM_EVENT_PATH || '/api/v1/exam/internal/events/learning';
const DIRECT_EXAM_BASE = String(process.env.EXAM_BASE || '').replace(/\/$/, '');
const RETRY_DELAYS = (process.env.RETRY_DELAYS || '2000,5000,15000,60000,300000').split(',').map(Number);
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS || 6);

const seed = () => ({
  threshold: THRESHOLD,
  seq: 0,
  progress: {
    u_stu1: {
      course_2: { progress: 85, completedChapters: 4, totalChapters: 5, durationSec: 5400, completedAt: null, ruleVersion: 'v1' },
      course_3: { progress: 60, completedChapters: 3, totalChapters: 5, durationSec: 3600, completedAt: null, ruleVersion: 'v1' }
    },
    u_stu2: {
      course_2: { progress: 100, completedChapters: 5, totalChapters: 5, durationSec: 7200, completedAt: '2026-11-05T09:00:00Z', ruleVersion: 'v1' }
    }
  },
  events: [],
  receipts: []
});
const DB = C.loadDb(seed);
DB.events = DB.events || [];
DB.receipts = DB.receipts || [];

const courseKey = (raw) => {
  const s = C.str(raw, 64);
  if (/^[0-9]+$/.test(s)) return `course_${s}`;
  return s;
};
const courseTitle = (key) => ({ course_2: '警务信息化基础', course_3: '执法规范化实务' }[key] || key);
const save = () => C.saveDb(DB);

function stateOf(userId, key) {
  const row = (DB.progress[userId] || {})[key];
  if (!row) return null;
  const unlocked = row.progress >= DB.threshold && row.progress <= 100;
  return {
    userId,
    courseId: key,
    completed: row.progress >= 100,
    unlocked,
    unlockThreshold: DB.threshold,
    progress: row.progress,
    completedChapters: row.completedChapters,
    totalChapters: row.totalChapters,
    completedAt: row.progress >= 100 ? (row.completedAt || null) : null,
    recordId: `rec_${userId}_${key}`,
    ruleVersion: row.ruleVersion || 'v1',
    reason: unlocked ? '' : 'progress_insufficient'
  };
}

/* ---------------- course.completed 事件与发件箱 ---------------- */
function emitCompleted(userId, key) {
  if (DB.events.some((e) => e.data.userId === userId && e.data.courseId === key && e.eventType === 'course.completed')) return null;
  DB.seq += 1;
  const row = DB.progress[userId][key];
  const eventId = C.randomId('evt');
  const payload = {
    eventId,
    eventType: 'course.completed',
    eventVersion: 'v1',
    occurredAt: C.nowIso(),
    sourcePlatform: 'learning',
    sourceEntityId: key,
    actorId: userId,
    correlationId: C.randomId('flow'),
    requestId: C.randomId('req'),
    data: {
      userId,
      courseId: key,
      courseTitle: courseTitle(key),
      progress: 100,
      completed: true,
      completedChapters: row.completedChapters,
      totalChapters: row.totalChapters,
      durationSec: row.durationSec,
      completedAt: row.completedAt,
      ruleVersion: row.ruleVersion || 'v1'
    }
  };
  DB.events.push({
    seq: DB.seq,
    eventId,
    eventType: 'course.completed',
    payload,
    status: 'pending',
    attempts: 0,
    nextAt: Date.now(),
    lastError: '',
    deliveredAt: '',
    receiptStatus: '',
    createdAt: C.nowIso()
  });
  save();
  C.log(`EVENT emitted ${eventId} ${userId}/${key}`);
  return payload;
}

function pushTarget() {
  if (C.cfg.gatewayEnabled && C.cfg.gatewayBase) return `${C.cfg.gatewayBase}${EVENT_PATH}`;
  if (DIRECT_EXAM_BASE) return `${DIRECT_EXAM_BASE}${EVENT_PATH}`;
  return '';
}

async function deliver(item) {
  const target = pushTarget();
  if (!target) {
    item.status = 'failed';
    item.lastError = '未配置 EXAM_BASE / GATEWAY_BASE';
    save();
    return;
  }
  const rawBody = JSON.stringify(item.payload);
  const requestId = item.payload.requestId || C.randomId('req');
  const ts = String(C.nowSec());
  const headers = {
    'X-App-Code': 'exam',
    'X-Request-Id': requestId,
    'X-Timestamp': ts,
    'X-Peer-Sign': C.peerSign({ appCode: 'exam', requestId, timestamp: ts, rawBody, secret: C.cfg.peerSecret })
  };
  if (C.cfg.gatewayEnabled) {
    try {
      const out = C.signOutbound({ method: 'POST', pathname: EVENT_PATH, body: item.payload, requestId, timestamp: ts });
      Object.assign(headers, out.headers);
    } catch (e) {
      item.status = 'failed';
      item.lastError = e.message;
      save();
      return;
    }
  }
  item.attempts += 1;
  const r = await C.httpJson('POST', target, headers, item.payload, 5000, Buffer.from(rawBody, 'utf8'));
  const okJson = r.status >= 200 && r.status < 300 && r.json && r.json.code === 'OK';
  if (okJson) {
    item.status = 'delivered';
    item.deliveredAt = C.nowIso();
    item.lastError = '';
    C.log(`EVENT delivered ${item.eventId} → ${target} (${r.json.data && r.json.data.status})`);
  } else {
    item.status = 'failed';
    item.lastError = r.status ? `HTTP ${r.status} ${String(r.raw).slice(0, 180)}` : `network ${r.raw}`;
    const delay = RETRY_DELAYS[Math.min(item.attempts - 1, RETRY_DELAYS.length - 1)] || 5000;
    item.nextAt = Date.now() + delay;
    if (item.attempts >= MAX_ATTEMPTS) item.status = 'dead';
    C.log(`EVENT failed ${item.eventId} attempt=${item.attempts} ${item.lastError}`);
  }
  save();
}

let flushing = false;
async function flush() {
  if (flushing) return { skipped: true };
  flushing = true;
  let delivered = 0;
  let failed = 0;
  try {
    const list = DB.events.filter((e) => ['pending', 'failed'].includes(e.status) && Number(e.nextAt || 0) <= Date.now());
    for (const item of list) {
      await deliver(item);
      if (item.status === 'delivered') delivered += 1;
      else failed += 1;
    }
  } finally {
    flushing = false;
  }
  return { delivered, failed, pending: DB.events.filter((e) => e.status !== 'delivered').length };
}
setInterval(() => { flush().catch((e) => C.log(`flush error ${e.message}`)); }, 800).unref?.();

/* ---------------- HTTP ---------------- */
const server = C.createServer(async (req, res, url, p) => {
  const method = req.method;

  /* ---- 联调管理端点（要求平台内部密钥，模拟运维通道） ---- */
  if (p.startsWith('/admin/')) {
    if (process.env.ADMIN_TOKEN && String(req.headers['x-admin-token'] || '') !== process.env.ADMIN_TOKEN) {
      return C.send(res, 403, C.errBody('FORBIDDEN', '管理端点密钥校验失败'));
    }
    if (p === '/admin/access' && method === 'GET') {
      /* 接入自检：只回显「是否配置」，不回显任何密钥值（可安全用于运维排查） */
      const probe = C.cfg.gatewayEnabled
        ? await C.httpJson('GET', `${C.cfg.gatewayBase}/__gw/health`, {}, null, 1500)
        : null;
      return C.send(res, 200, C.okBody({
        platform: 'learning',
        inbound: {
          gatewayVerify: C.cfg.gatewayEnabled,
          internalSecretSet: !!C.cfg.internalSecret,
          peerSignVerify: !!C.cfg.peerSecret,
          peerAppCode: C.cfg.peerAppCode
        },
        outbound: {
          viaGateway: C.cfg.gatewayEnabled,
          gatewayBase: C.cfg.gatewayBase,
          appKey: C.cfg.appKey,
          appSecretSet: !!C.cfg.appSecret,
          l2Ready: !!(C.cfg.appKey && C.cfg.appSecret)
        },
        gateway: C.cfg.gatewayEnabled
          ? { reachable: probe ? probe.status === 200 : false, status: probe ? probe.status : 0 }
          : { reachable: null, note: '直连模式，未探测网关' }
      }));
    }
    if (p === '/admin/progress' && method === 'POST') {
      const b = await C.readBody(req);
      const userId = C.str(b.json && b.json.userId, 64);
      const key = courseKey(b.json && b.json.courseId);
      const progress = Math.min(100, Math.max(0, C.num(b.json && b.json.progress, 0)));
      if (!userId || !key) return C.send(res, 400, C.errBody('VALIDATION_ERROR', '缺少 userId 或 courseId'));
      DB.progress[userId] = DB.progress[userId] || {};
      const prev = DB.progress[userId][key] || { durationSec: 0, ruleVersion: 'v1' };
      /* 进度单调不减：回退上报直接拒绝（与事件节流口径一致） */
      if (progress < C.num(prev.progress, 0)) {
        return C.send(res, 409, C.errBody('CONFLICT', `进度不得回退（当前 ${prev.progress}%，收到 ${progress}%）`));
      }
      const total = Math.max(1, C.num(b.json.totalChapters, prev.totalChapters || 5));
      DB.progress[userId][key] = {
        progress,
        completedChapters: Math.min(total, Math.round((progress / 100) * total)),
        totalChapters: total,
        durationSec: C.num(b.json.durationSec, prev.durationSec || 0),
        completedAt: progress >= 100 ? (prev.completedAt || C.nowIso()) : null,
        ruleVersion: 'v1'
      };
      save();
      const event = progress >= 100 ? emitCompleted(userId, key) : null;
      return C.send(res, 200, C.okBody({ userId, courseId: key, progress, eventEmitted: !!event, state: stateOf(userId, key) }));
    }
    if (p === '/admin/flush' && method === 'POST') {
      const r = await flush();
      return C.send(res, 200, C.okBody(r));
    }
    if (p === '/admin/state' && method === 'GET') {
      return C.send(res, 200, C.okBody({
        platform: 'learning',
        threshold: DB.threshold,
        gateway: { enabled: C.cfg.gatewayEnabled, base: C.cfg.gatewayBase, peerAppCode: C.cfg.peerAppCode },
        progress: DB.progress,
        events: DB.events.map((e) => ({
          seq: e.seq, eventId: e.eventId, status: e.status, attempts: e.attempts,
          lastError: e.lastError, deliveredAt: e.deliveredAt, receiptStatus: e.receiptStatus
        })),
        receipts: DB.receipts.slice(-20)
      }));
    }
    return C.send(res, 404, C.errBody('NOT_FOUND', '未知管理端点'));
  }

  if (!p.startsWith('/api/v1/learning/')) return C.send(res, 404, C.errBody('NOT_FOUND', '路径未登记'));

  /* ---- 入站三层校验：网关注入签名（经网关时）→ 对端层四行签名 ---- */
  const body = await C.readBody(req);
  if (body.tooLarge) return C.send(res, 413, C.errBody('PAYLOAD_TOO_LARGE', '请求体超限'));
  const g = C.verifyGateway(req.headers);
  if (!g.ok) {
    C.log(`REJECT gateway reason=${g.reason} ${method} ${p}`);
    return C.send(res, 403, C.errBody('FORBIDDEN', `网关签名校验失败：${g.reason}`));
  }
  const v = C.verifyPeer(req.headers, body.raw);
  if (!v.ok) {
    C.log(`REJECT peer-sign reason=${v.reason} ${method} ${p}`);
    return C.send(res, 401, C.errBody('AUTH_REQUIRED', `对端签名校验失败：${v.reason}`));
  }

  /* I-01 能力发现 */
  if (p === '/api/v1/learning/internal/peers' && method === 'GET') {
    return C.send(res, 200, C.okBody({
      appCode: 'exam',
      eventTypes: ['course.completed'],
      peers: [{ code: 'exam', enabled: true, push_path: EVENT_PATH }],
      signScheme: {
        algorithm: 'HMAC-SHA256',
        header: 'X-Peer-Sign',
        canonical: 'appCode\\nrequestId\\ntimestamp\\nsha256(rawBody)'
      }
    }));
  }

  /* I-02 握手自检 */
  if (p === '/api/v1/learning/internal/peers/exam/handshake' && method === 'GET') {
    return C.send(res, 200, C.okBody({
      appCodeMatched: true,
      peerEnabled: true,
      eventTypes: ['course.completed'],
      auth: { mode: C.cfg.peerSecret ? 'auto' : 'none', secretRef: 'PEER_SECRET' },
      threshold: DB.threshold
    }));
  }

  /* I-03 准入回源判定（核心） */
  let m = p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/students\/([\w-]+)\/completion\/([0-9]+)$/);
  if (m && method === 'GET') {
    const st = stateOf(m[1], `course_${m[2]}`);
    if (!st) return C.send(res, 404, C.errBody('NOT_FOUND', '课程不存在或无学习记录'));
    return C.send(res, 200, C.okBody(st));
  }

  /* I-04 全量进度快照 */
  m = p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/students\/([\w-]+)\/progress$/);
  if (m && method === 'GET') {
    const rows = DB.progress[m[1]] || {};
    return C.send(res, 200, C.okBody({
      userId: m[1],
      generatedAt: C.nowIso(),
      courses: Object.keys(rows).map((k) => stateOf(m[1], k))
    }));
  }

  /* I-07 游标补拉：afterId 为自增 seq，非时间戳 */
  if (p === '/api/v1/learning/internal/peers/exam/pull' && method === 'GET') {
    const afterId = C.num(url.searchParams.get('afterId'), 0);
    const limit = Math.min(200, Math.max(1, C.num(url.searchParams.get('limit'), 50)));
    const userId = C.str(url.searchParams.get('userId'), 64);
    const all = DB.events
      .filter((e) => e.seq > afterId && (!userId || e.payload.data.userId === userId))
      .sort((a, b) => a.seq - b.seq);
    const items = all.slice(0, limit);
    const next = items.length ? items[items.length - 1].seq : afterId;
    return C.send(res, 200, C.okBody({
      items: items.map((e) => Object.assign({ id: e.seq, seq: e.seq, status: e.status }, e.payload)),
      hasMore: all.length > items.length,
      nextAfterId: next
    }));
  }

  /* I-08 事件状态查询 */
  m = p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/events\/([\w-]+)$/);
  if (m && method === 'GET') {
    const e = DB.events.find((x) => x.eventId === decodeURIComponent(m[1]));
    if (!e) return C.send(res, 404, C.errBody('NOT_FOUND', '事件不存在'));
    return C.send(res, 200, C.okBody({
      eventId: e.eventId, status: e.status, attempts: e.attempts,
      deliveredAt: e.deliveredAt, receiptStatus: e.receiptStatus, lastError: e.lastError
    }));
  }

  /* I-08 失败重放 */
  if (p === '/api/v1/learning/internal/peers/exam/replay' && method === 'POST') {
    const b = body.json || {};
    const eventId = C.str(b.eventId, 64);
    const e = DB.events.find((x) => x.eventId === eventId);
    if (!e) return C.send(res, 404, C.errBody('NOT_FOUND', '事件不存在，无法重放'));
    const replayable = ['failed', 'dead', 'delivered'].includes(e.status);
    if (!replayable) return C.send(res, 202, C.okBody({ replayed: 0, eventId, status: e.status, reason: 'in_flight' }));
    e.status = 'pending';
    e.attempts = 0;
    e.nextAt = Date.now();
    e.lastError = '';
    save();
    await flush();
    return C.send(res, 200, C.okBody({ replayed: 1, eventId, status: e.status }));
  }

  /* I-06 回执接收：按 eventId 覆盖式留存，可重复提交 */
  if (p === '/api/v1/learning/internal/peers/exam/receipts' && method === 'POST') {
    const b = body.json || {};
    const eventId = C.str(b.eventId, 64);
    if (!eventId) return C.send(res, 400, C.errBody('VALIDATION_ERROR', '缺少 eventId'));
    const status = ['accepted', 'rejected'].includes(C.str(b.status, 20)) ? C.str(b.status, 20) : 'accepted';
    const rec = {
      receiptId: `rcp_${eventId}`,
      eventId,
      correlationId: C.str(b.correlationId || eventId, 64),
      status,
      reason: C.str(b.reason, 300),
      sourcePlatform: C.str(b.sourcePlatform || 'exam', 32),
      receivedAt: C.nowIso()
    };
    const idx = DB.receipts.findIndex((x) => x.eventId === eventId);
    if (idx >= 0) DB.receipts[idx] = rec;
    else DB.receipts.unshift(rec);
    const e = DB.events.find((x) => x.eventId === eventId);
    if (e) e.receiptStatus = status;
    save();
    return C.send(res, 200, C.okBody({ eventId, status: 'recorded', receiptStatus: status }));
  }

  return C.send(res, 404, C.errBody('NOT_FOUND', `未实现的接口：${method} ${p}`));
});

server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  C.log(`learning platform listening on ${PORT} threshold=${DB.threshold}% gateway=${C.cfg.gatewayEnabled} target=${pushTarget() || '(未配置)'}`);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));

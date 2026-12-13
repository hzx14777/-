/**
 * 自学平台「对端通道」对接模块（契约 learning-progress/1.0）
 * 依据：《考试平台与自学平台对接技术文档》第 3 章接口清单 I-01~I-08
 *
 * 职责边界（改动前先读）：
 *   · 出站：以「对端层四行签名」调用自学平台 /peers/exam/* 通道
 *       - I-01 能力发现、I-02 握手自检、I-03 准入回源判定（核心）、I-04 进度快照
 *       - I-06 回执、I-07 游标补拉、I-08 重放 / 状态查询
 *   · 入站：I-05 course.completed 事件接收 —— 验签、幂等去重、投影落库、异步回执
 *   · 判定：gateExamStart() 是「开考准入」的唯一入口，前端不得自行判定
 *   · 对账：reconcile() 每日补拉 + 补回执，只补不改
 *
 * 本模块不做的事：
 *   · 不缓存准入判定结果作为放行依据（文档 §7.5 红线：每次开考前必须回源）
 *   · 不写成绩（成绩是考试平台权威，且成绩绝不回传自学平台）
 *   · 不修改学习数据（对学习进度只读）
 *
 * 签名（文档 §6.2，与网关 L2 七行串是两套算法，不得混用）：
 *   canonical = appCode \n requestId \n timestamp \n sha256_hex(rawBody)
 *   X-Internal-Sign = hex(HMAC_SHA256(peerSecret, canonical))
 */
const crypto = require('node:crypto');
const gw = require('./gateway-adapter');
const { buildReceiptBody } = require('./receipt-body');

/* ---------------- 常量 ---------------- */
const DEFAULT_PREFIX = '/api/v1/learning/internal';
const DEFAULT_EVENT_PATH = '/api/v1/exam/internal/events/learning';
/** 正式通道唯一允许的事件类型（文档 §5.2） */
const ALLOWED_EVENTS = ['course.completed'];
/** 事件来源平台白名单：learning 为正式枚举，selfstudy 为兼容期旧枚举 */
const ALLOWED_SOURCES = ['learning', 'selfstudy'];
/** 进度单调不减 + 相邻不足 5 个百分点合并（文档 §5.2 节流规则） */
const PROGRESS_MERGE_STEP = 5;
const DEFAULT_THRESHOLD = 80;
const MAX_PULL_LIMIT = 200;

const DEFAULTS = {
  enabled: false,
  mode: 'advisory', // off | advisory（回源失败放行，演示/灰度）| enforce（回源失败即拒绝）
  appCode: 'exam',
  prefix: DEFAULT_PREFIX,
  eventPath: DEFAULT_EVENT_PATH,
  signMode: 'auto', // auto=有密钥即签名；none=联调免签抽屉
  signSecret: '',
  signSecretPrevious: '',
  signSkewSec: 300,
  connectTimeoutMs: 1000,
  totalTimeoutMs: 2000,
  defaultThreshold: DEFAULT_THRESHOLD,
  useGateway: true,
  directBase: '',
  autoReceipt: true,
  reconcileEnabled: true,
  reconcileAt: '03:47'
};

/* ---------------- 注入 ---------------- */
let CFG = Object.assign({}, DEFAULTS);
let HTTP = async () => ({ status: 0, body: null, error: 'not-initialized' });
let CTX = {};

function init(cfg, httpJson, ctx) {
  CFG = Object.assign({}, DEFAULTS, cfg || {});
  if (httpJson) HTTP = httpJson;
  CTX = ctx || {};
}

const db = () => (typeof CTX.db === 'function' ? CTX.db() : CTX.db || {});
const save = () => { if (typeof CTX.save === 'function') CTX.save(); };
const audit = (...a) => { if (typeof CTX.audit === 'function') CTX.audit(...a); };
const logLine = (m) => { if (typeof CTX.log === 'function') CTX.log(m); };
const nowIso = () => (typeof CTX.iso === 'function' ? CTX.iso() : new Date().toISOString());
const uid = (p) => (typeof CTX.uid === 'function' ? CTX.uid(p) : `${p}_${crypto.randomBytes(8).toString('hex')}`);

const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const newRequestId = () => 'req_' + crypto.randomBytes(6).toString('hex');
const sha256hex = (buf) => crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');

/* =====================================================================
 * 一、对端层四行签名（文档 §6.2）
 * ===================================================================== */
function peerSign({ appCode, requestId, timestamp, rawBody, secret }) {
  const bodyHash = sha256hex(rawBody);
  const canonical = [String(appCode), String(requestId), String(timestamp), bodyHash].join('\n');
  const signature = crypto.createHmac('sha256', String(secret || '')).update(canonical, 'utf8').digest('hex');
  return { canonical, signature, bodyHash };
}

/** 入站验签：签名串与实际收到的原始字节绑定，改一个空格即失效（文档 §6.3）
 *  头名说明：文档 §6.2 写的是 X-Internal-Sign，但该头名在统一网关协议里已被「七可信头签名」占用，
 *  且网关注入时会剥离客户端传入的同名头（gateway-adapter INBOUND_STRIP_HEADERS）。
 *  因此对端层签名的正式头名取 X-Peer-Sign，同时兼容读取 X-Internal-Sign（直连场景/旧实现）。
 */
function peerSignHeaders(headers) {
  return {
    peer: str(headers['x-peer-sign'], 128),
    internal: str(headers['x-internal-sign'], 128)
  };
}

function verifyPeerSign(headers, rawBody) {
  const secret = CFG.signSecret;
  if (!secret) return { ok: true, skipped: true, reason: 'sign_secret_absent' };
  const h = peerSignHeaders(headers || {});
  const given = (h.peer || h.internal).toLowerCase();
  if (!given) return { ok: false, reason: 'missing_signature' };
  const ts = str(headers['x-timestamp'], 20);
  if (ts) {
    const drift = Math.abs(Math.floor(Date.now() / 1000) - num(ts, 0));
    if (drift > num(CFG.signSkewSec, 300)) return { ok: false, reason: 'timestamp_out_of_window' };
  } else {
    return { ok: false, reason: 'missing_timestamp' };
  }
  const appCode = str(headers['x-app-code'], 32);
  if (appCode && appCode !== CFG.appCode) return { ok: false, reason: 'app_code_mismatch' };
  const requestId = str(headers['x-request-id'], 64);
  const tried = [secret];
  if (CFG.signSecretPrevious) tried.push(CFG.signSecretPrevious);
  for (const s of tried) {
    const { signature } = peerSign({ appCode: CFG.appCode, requestId, timestamp: ts, rawBody, secret: s });
    if (gw.safeEqual(given, signature)) return { ok: true, requestId };
  }
  return { ok: false, reason: 'signature_mismatch' };
}

/**
 * B6 §7.2 推荐策略：经网关的推送，X-Internal-Sign 是网关按七字段重算后注入的，
 * 与对端层四段签名不是同一套 HMAC；业务侧只校验来源（X-App-Code: learning + 网关注入的请求跟踪头），
 * 不拿四段密钥去复算网关签名。入口 verifyGateway 已在 strict 模式下完成七头验签与来源 IP 白名单。
 */
function verifyGatewaySource(headers) {
  const h = headers || {};
  const appCode = str(h['x-app-code'], 32).toLowerCase();
  if (appCode && appCode !== 'learning') return { ok: false, reason: `source_app_code_${appCode}_not_learning` };
  if (!str(h['x-request-id'], 64)) return { ok: false, reason: 'missing_gateway_request_id' };
  return { ok: true, skipped: true, viaGateway: true, appCode: appCode || 'learning' };
}

/* =====================================================================
 * 二、出站调用（I-01~I-04、I-06~I-08 共用同一个客户端）
 *     两层鉴权同时满足：经网关时叠 L2 五头；对端层恒发 X-App-Code/X-Request-Id/
 *     X-Timestamp/X-Internal-Sign。rawBody 只序列化一次，签名与实际发送字节一致。
 * ===================================================================== */
function peerBase() {
  const cfg = CFG;
  if (cfg.useGateway) {
    const g = (CTX.gateway && CTX.gateway.publicBase) || cfg.gatewayBase || '';
    return g ? String(g).replace(/\/$/, '') : '';
  }
  return String(cfg.directBase || '').replace(/\/$/, '');
}

async function callPeer(method, subPath, opts = {}) {
  const m = String(method || 'GET').toUpperCase();
  const base = peerBase();
  if (!base) {
    return { ok: false, code: 'PEER_UNCONFIGURED', status: 0, message: '未配置自学平台通道入口（网关公网地址或直连地址）' };
  }
  const cfg = CFG;
  const pathWithQuery = `${String(cfg.prefix || DEFAULT_PREFIX).replace(/\/$/, '')}${subPath}`;
  const qIndex = pathWithQuery.indexOf('?');
  const purePath = qIndex >= 0 ? pathWithQuery.slice(0, qIndex) : pathWithQuery;
  const query = opts.query !== undefined ? opts.query : (qIndex >= 0 ? pathWithQuery.slice(qIndex + 1) : '');

  const rid = str(opts.requestId, 64) || newRequestId();
  const ts = String(Math.floor(Date.now() / 1000));
  const rawBody = m === 'GET' || opts.body === undefined || opts.body === null
    ? Buffer.alloc(0)
    : gw.serializeBody(opts.body);

  const headers = Object.assign({
    'X-App-Code': cfg.appCode,
    'X-Request-Id': rid,
    'X-Timestamp': ts,
    Accept: 'application/json'
  }, opts.headers || {});
  if (opts.idempotencyKey) headers['Idempotency-Key'] = str(opts.idempotencyKey, 128);

  let canonicalQuery = typeof query === 'string' ? gw.buildCanonicalQuery(query) : gw.buildCanonicalQuery(query);
  /* 经网关：叠加 L2 五头，query 与 rawBody 与签名串共用同一份 */
  if (cfg.useGateway) {
    const l2 = gw.prepareL2(cfg.appKey, cfg.appSecret, {
      method: m, path: purePath, query, body: m === 'GET' ? null : opts.body, timestamp: ts
    });
    if (!l2.ok) return { ok: false, code: 'GATEWAY_UNCONFIGURED', status: 0, message: '未配置 L2 AppKey/AppSecret，出站调用被拒绝' };
    Object.assign(headers, l2.headers);
    canonicalQuery = l2.canonicalQuery;
  }

  /* 对端层签名：signMode=none 为联调档（文档 §4.4），切 auto 后无签调用一律 401 */
  const signed = cfg.signMode !== 'none' && !!cfg.signSecret;
  if (signed) {
    const sig = peerSign({
      appCode: cfg.appCode, requestId: rid, timestamp: ts, rawBody, secret: cfg.signSecret
    }).signature;
    /* 正式头名 X-Peer-Sign；同时带 X-Internal-Sign 兼容对端旧实现（经网关时会被剥离，无副作用） */
    headers['X-Peer-Sign'] = sig;
    if (!cfg.useGateway) headers['X-Internal-Sign'] = sig;
  }

  const url = `${base}${purePath}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const timeout = num(opts.timeoutMs, num(cfg.totalTimeoutMs, 2000));
  const r = await HTTP(m, url, headers, m === 'GET' ? null : opts.body, timeout, m === 'GET' ? undefined : rawBody);

  const out = { requestId: rid, status: r.status, signed, raw: r.body };
  if (!r.status) return Object.assign(out, { ok: false, code: 'TIMEOUT_OR_NETWORK', error: r.error || 'timeout' });

  const bodyObj = r.body && typeof r.body === 'object' ? r.body : null;
  if (r.status >= 200 && r.status < 300 && bodyObj) {
    if (Object.prototype.hasOwnProperty.call(bodyObj, 'code') && bodyObj.code !== 'OK') {
      return Object.assign(out, { ok: false, code: String(bodyObj.code), message: str(bodyObj.message, 300) });
    }
    return Object.assign(out, { ok: true, code: 'OK', data: bodyObj.data !== undefined ? bodyObj.data : bodyObj });
  }
  /* 2xx 但非 JSON（网关 catch-all 兜底页）按失败处理，防止假成功（文档 §7.2） */
  if (r.status >= 200 && r.status < 300) {
    return Object.assign(out, { ok: false, code: 'NON_JSON_RESPONSE', message: '响应不是 JSON，疑似网关兜底页' });
  }
  const code = bodyObj && bodyObj.code ? String(bodyObj.code) : `HTTP_${r.status}`;
  return Object.assign(out, { ok: false, code, message: str(bodyObj && bodyObj.message, 300) });
}

/* =====================================================================
 * 三、接口方法（I-01~I-04、I-06~I-08）
 * ===================================================================== */
const discover = () => callPeer('GET', '/peers');
const handshake = () => callPeer('GET', '/peers/exam/handshake');

/**
 * courseId 进路径必须是纯数字（文档 §7.5 红线），course_2 只允许出现在响应体。
 * 演示数据里 exam.courseId 常为 course_2，这里统一抽尾号，抽不到返回空串由调用方降级。
 */
function courseIdForPath(raw) {
  const s = str(raw, 64);
  if (/^[0-9]+$/.test(s)) return s;
  const m = s.match(/([0-9]+)$/);
  return m ? m[1] : '';
}

/** I-03 准入回源判定：unlocked 是唯一放行权；不缓存结果 */
async function admission(userId, courseId, opts = {}) {
  const u = str(userId, 64);
  const c = courseIdForPath(courseId);
  if (!u) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 userId' };
  if (!c) return { ok: false, code: 'VALIDATION_ERROR', message: `courseId 无法归一为纯数字：${courseId}` };
  const r = await callPeer('GET', `/peers/exam/students/${encodeURIComponent(u)}/completion/${c}`, {
    requestId: opts.requestId, timeoutMs: opts.timeoutMs
  });
  if (!r.ok) return r;
  const d = r.data || {};
  /* 契约硬校验：unlocked 必须是布尔，否则视为对端不可用（不得默认放行） */
  if (typeof d.unlocked !== 'boolean') {
    return Object.assign({}, r, { ok: false, code: 'CONTRACT_VIOLATION', message: '响应缺少布尔字段 unlocked' });
  }
  return {
    ok: true,
    requestId: r.requestId,
    userId: str(d.userId, 64) || u,
    courseId: str(d.courseId, 64) || `course_${c}`,
    unlocked: d.unlocked,
    unlockThreshold: num(d.unlockThreshold, num(CFG.defaultThreshold, DEFAULT_THRESHOLD)),
    thresholdFromRemote: d.unlockThreshold !== undefined && d.unlockThreshold !== null,
    progress: num(d.progress, 0),
    completed: !!d.completed,
    completedChapters: num(d.completedChapters, 0),
    totalChapters: num(d.totalChapters, 0),
    completedAt: d.completedAt || null,
    recordId: str(d.recordId, 64),
    ruleVersion: str(d.ruleVersion, 16) || 'v1',
    reason: str(d.reason, 64)
  };
}

/** I-04 全量进度快照（学情看板/分班/催学，不参与准入判定） */
async function progressSnapshot(userId, opts = {}) {
  const u = str(userId, 64);
  if (!u) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 userId' };
  return callPeer('GET', `/peers/exam/students/${encodeURIComponent(u)}/progress`, {
    requestId: opts.requestId, timeoutMs: opts.timeoutMs
  });
}

/** I-07 游标补拉：afterId 用自增 id 而非时间戳，避免同秒重复/漏读 */
async function pull({ userId = '', afterId = '', limit = 50 } = {}) {
  const q = new URLSearchParams();
  if (userId) q.set('userId', str(userId, 64));
  q.set('afterId', String(afterId === '' || afterId === null ? 0 : afterId));
  q.set('limit', String(Math.min(MAX_PULL_LIMIT, Math.max(1, num(limit, 50)))));
  return callPeer('GET', `/peers/exam/pull?${q.toString()}`);
}

const eventStatus = (eventId) => callPeer('GET', `/peers/exam/events/${encodeURIComponent(str(eventId, 64))}`);

const replay = (payload) => callPeer('POST', '/peers/exam/replay', {
  body: payload, idempotencyKey: payload && (payload.eventId || payload.idempotencyKey)
});

/** I-06 回执：失败不阻断事件处理（文档 §7.1 / B3 封套由 receipt-body.js 统一构造） */
async function sendReceipt({ eventId, correlationId = '', status = 'accepted', reason = '', remoteId = '', requestId } = {}) {
  const body = buildReceiptBody({
    eventId, correlationId, status, reason, remoteId,
    sourcePlatform: CFG.appCode, at: nowIso()
  });
  if (!body.eventId) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 eventId' };
  return callPeer('POST', '/peers/exam/receipts', { body, idempotencyKey: body.eventId, requestId });
}

/* =====================================================================
 * 四、入站 I-05：course.completed 事件接收
 *     调用方（server.js）负责读取原始字节并把响应写回客户端；
 *     本函数只做「验签 → 契约校验 → 幂等 → 落库/投影」并返回 {httpStatus, payload}。
 * ===================================================================== */
function normalizeEvent(rawText, json) {
  const b = json && typeof json === 'object' ? json : {};
  const d = b.data && typeof b.data === 'object' ? b.data : {};
  return {
    eventId: str(b.eventId, 64),
    eventType: str(b.eventType, 64),
    eventVersion: str(b.eventVersion, 16) || 'v1',
    occurredAt: str(b.occurredAt, 40),
    sourcePlatform: str(b.sourcePlatform, 32),
    sourceEntityId: str(b.sourceEntityId, 64),
    actorId: str(b.actorId, 64),
    correlationId: str(b.correlationId, 64),
    requestId: str(b.requestId, 64),
    data: {
      userId: str(d.userId, 64),
      courseId: str(d.courseId, 64),
      courseTitle: str(d.courseTitle, 200),
      progress: num(d.progress, 0),
      completed: !!d.completed,
      completedChapters: num(d.completedChapters, 0),
      totalChapters: num(d.totalChapters, 0),
      durationSec: num(d.durationSec, 0),
      completedAt: d.completedAt || null,
      ruleVersion: str(d.ruleVersion, 16) || 'v1'
    }
  };
}

/**
 * 幂等去重键：(sourcePlatform, eventId)。
 * 已处理过的同一 eventId 直接返回首次结果，不产生重复业务记录（文档 §7.4）。
 */
function findEvent(source, eventId) {
  const d = db();
  d.learningEvents = d.learningEvents || [];
  return d.learningEvents.find((x) => x.sourcePlatform === source && x.eventId === eventId) || null;
}

/**
 * 处理一条 course.completed 事件。
 * 投影口径（供准入快路径兜底，不作为放行依据）：
 *   DB.prerequisites[userId+courseId] = {progress, completed, completedAt, ruleVersion, eventId}
 * 节流：进度单调不减；相邻不足 5 个百分点合并；已完成事实不重复写。
 */
function applyCourseCompleted(ev) {
  const d = db();
  d.prerequisites = d.prerequisites || [];
  const { userId, courseId, progress, completed, completedAt, ruleVersion } = ev.data;
  const prev = d.prerequisites.find((x) => x.userId === userId && x.courseId === courseId);

  if (prev) {
    const prevProgress = num(prev.progress, prev.completed ? 100 : 0);
    if (progress < prevProgress) return { action: 'dropped_regression', prev };
    if (prev.completed && completed) return { action: 'merged_duplicate_fact', prev };
    if (!completed && progress - prevProgress < PROGRESS_MERGE_STEP) {
      return { action: 'merged_close_progress', prev };
    }
    /* 已完成后又有更晚的完成时间：保留较晚者（乱序到达） */
    if (String(prev.completedAt || '') > String(completedAt || '')) {
      return { action: 'dropped_out_of_order', prev };
    }
    Object.assign(prev, {
      progress, completed: !!completed || prev.completed,
      completedAt: completed ? (completedAt || prev.completedAt) : prev.completedAt,
      ruleVersion: ruleVersion || prev.ruleVersion,
      eventId: ev.eventId, updatedAt: nowIso()
    });
    return { action: 'updated', prev };
  }

  const item = {
    userId, courseId, progress, completed: !!completed,
    completedAt: completed ? (completedAt || ev.occurredAt || nowIso()) : null,
    ruleVersion, eventId: ev.eventId, sourcePlatform: ev.sourcePlatform,
    receivedAt: nowIso(), updatedAt: nowIso()
  };
  d.prerequisites.push(item);
  return { action: 'created', prev: item };
}

/**
 * @returns {{httpStatus:number, payload:object, event?:object, receipt?:object}}
 */
function ingestEvent({ headers = {}, rawBody = '', json, trustGateway = false, requestId } = {}) {
  const source = str((json && json.sourcePlatform) || 'learning', 32);
  const ev0 = normalizeEvent(rawBody, json);

  /* 1) 验签：直连走四段签名（文档 §7.3）；B1 经网关时按 B6 推荐只校验来源，不重复验签 */
  const vs = trustGateway
    ? verifyGatewaySource(headers)
    : verifyPeerSign(headers, Buffer.from(String(rawBody || ''), 'utf8'));
  if (!vs.ok) {
    logLine(`[PEER-AUDIT] reject ${trustGateway ? 'gateway source' : 'event sign'} reason=${vs.reason} rid=${str(headers['x-request-id'], 64)}`);
    /* B7 §8.1：401/403 计数供监控（接收成功率、鉴权拒绝数） */
    const stRej = db().learningPeerStats || (db().learningPeerStats = { duplicates: 0, authRejects: 0, accepted: 0 });
    stRej.authRejects += 1;
    return {
      httpStatus: 401,
      payload: {
        code: 'AUTH_REQUIRED',
        message: trustGateway ? `网关来源校验失败：${vs.reason}` : `对端签名校验失败：${vs.reason}`,
        requestId: str(headers['x-request-id'], 64) || str(requestId, 64)
      }
    };
  }

  /* 2) 契约校验 */
  if (!ev0.eventId) return { httpStatus: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 eventId' } };
  if (!ALLOWED_EVENTS.includes(ev0.eventType)) {
    return { httpStatus: 422, payload: { code: 'EVENT_NOT_ALLOWED', message: `正式通道仅接收 ${ALLOWED_EVENTS.join('/')}，收到 ${ev0.eventType || '(空)'}` } };
  }
  if (!ev0.data.userId || !ev0.data.courseId) {
    return { httpStatus: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 data.userId 或 data.courseId' } };
  }
  if (ev0.sourcePlatform && !ALLOWED_SOURCES.includes(ev0.sourcePlatform)) {
    return { httpStatus: 422, payload: { code: 'EVENT_NOT_ALLOWED', message: `来源平台 ${ev0.sourcePlatform} 不在白名单` } };
  }

  /* 3) 幂等：同一 (source, eventId) 重复推送直接返回首次结果 */
  const dup = findEvent(source, ev0.eventId);
  if (dup) {
    /* B7 §8.1：幂等命中数供监控 */
    const stDup = db().learningPeerStats || (db().learningPeerStats = { duplicates: 0, authRejects: 0, accepted: 0 });
    stDup.duplicates += 1;
    return {
      httpStatus: 200,
      payload: { code: 'OK', message: 'duplicate', data: { eventId: ev0.eventId, status: dup.status, duplicate: true } },
      event: dup
    };
  }

  /* 4) 落库 + 投影 */
  const d = db();
  const apply = applyCourseCompleted(ev0);
  const status = apply.action === 'created' || apply.action === 'updated' ? 'accepted' : 'accepted_dropped';
  const rec = {
    eventId: ev0.eventId, eventType: ev0.eventType, eventVersion: ev0.eventVersion,
    occurredAt: ev0.occurredAt || nowIso(), sourcePlatform: source,
    sourceEntityId: ev0.sourceEntityId, actorId: ev0.actorId,
    correlationId: ev0.correlationId || ev0.eventId, requestId: ev0.requestId || str(headers['x-request-id'], 64),
    userId: ev0.data.userId, courseId: ev0.data.courseId, courseTitle: ev0.data.courseTitle,
    progress: ev0.data.progress, completed: ev0.data.completed,
    completedChapters: ev0.data.completedChapters, totalChapters: ev0.data.totalChapters,
    durationSec: ev0.data.durationSec, completedAt: ev0.data.completedAt,
    ruleVersion: ev0.data.ruleVersion,
    status, applyAction: apply.action, signVerified: !vs.skipped,
    receiptStatus: '', receiptAt: '', receiptError: '',
    receivedAt: nowIso(), data: ev0.data
  };
  d.learningEvents.unshift(rec);
  /* B7 §8.1：幂等表 event_id 至少保留 30 天，条数上限只裁超龄记录，避免长尾重试重复入账 */
  if (d.learningEvents.length > 2000) {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    d.learningEvents = d.learningEvents.filter((x, i) => i < 2000 || new Date(x.receivedAt || 0).getTime() >= cutoff);
  }
  const stOk = d.learningPeerStats || (d.learningPeerStats = { duplicates: 0, authRejects: 0, accepted: 0 });
  stOk.accepted += 1;
  save();

  audit('自学平台', 'system', '接收课程完成事件', ev0.data.courseId,
    `用户 ${ev0.data.userId} 进度 ${ev0.data.progress}%（事件 ${ev0.eventId}，投影 ${apply.action}）`);

  return {
    httpStatus: 200,
    payload: { code: 'OK', message: 'success', data: { eventId: ev0.eventId, status, projection: apply.action } },
    event: rec
  };
}

/** 事件处理成功后的异步回执（失败只留痕，不影响入站响应） */
async function receiptAfterIngest(rec) {
  if (!CFG.autoReceipt || !rec || !rec.eventId) return null;
  const r = await sendReceipt({
    /* B3：correlationId 必须是被确认事件的 eventId，不能用推送封套里的 correlationId */
    eventId: rec.eventId, correlationId: rec.eventId,
    status: 'accepted', reason: '', remoteId: `EXAM-${new Date().getUTCFullYear()}-${str(rec.eventId, 64).slice(-8)}`,
    requestId: rec.requestId
  });
  const d = db();
  const item = (d.learningEvents || []).find((x) => x.eventId === rec.eventId);
  if (item) {
    item.receiptStatus = r.ok ? 'accepted' : 'failed';
    item.receiptAt = nowIso();
    item.receiptError = r.ok ? '' : `${r.code || ''} ${r.message || ''}`.trim();
    save();
  }
  return r;
}

/* =====================================================================
 * 五、开考准入判定（唯一入口）
 *     成功 → 放行；明确未达标 → 拦截；回源失败 → 按模式降级（文档 §7.1）
 * ===================================================================== */
async function gateExamStart(userId, exam, opts = {}) {
  const cfg = CFG;
  if (!cfg.enabled || cfg.mode === 'off') return { ok: true, skipped: 'disabled' };
  const courseId = str(exam && exam.courseId, 64);
  if (!courseId) return { ok: true, skipped: 'no_course_bound' };

  const r = await admission(userId, courseId, { requestId: opts.requestId });

  if (r.ok) {
    if (r.unlocked) {
      return { ok: true, via: 'remote', progress: r.progress, threshold: r.unlockThreshold, completed: r.completed, ruleVersion: r.ruleVersion };
    }
    return {
      ok: false, http: 403, code: 'FORBIDDEN', pending: false, via: 'remote',
      message: `需完成「${str(exam.courseName || exam.title || courseId, 60)}」学习进度达 ${r.unlockThreshold}% 方可开考，当前 ${r.progress}%（${r.completedChapters}/${r.totalChapters} 章节）`,
      detail: r
    };
  }

  /* 契约错误（400/422/403 等）：这是配置或契约问题，不能静默放行 */
  const hardError = ['VALIDATION_ERROR', 'PEER_NOT_FOUND', 'PEER_NOT_OPEN', 'PEER_SCOPE_DENIED', 'AUTH_REQUIRED', 'CONTRACT_VIOLATION'].includes(r.code);
  if (hardError) {
    logLine(`[PEER-AUDIT] admission hard error code=${r.code} userId=${userId} course=${courseId}`);
    return { ok: false, http: 503, code: 'UPSTREAM_ERROR', pending: false, message: `学习进度回源失败（${r.code}），请联系管理员` };
  }

  /* 超时/5xx/未配置：优先用本地投影快路径兜底（文档 §7.1） */
  const proj = (db().prerequisites || []).find((x) => x.userId === userId && x.courseId === courseId);
  if (proj && (proj.completed || num(proj.progress, 0) >= num(cfg.defaultThreshold, DEFAULT_THRESHOLD))) {
    logLine(`[PEER-AUDIT] admission fallback projection userId=${userId} course=${courseId}`);
    return { ok: true, via: 'projection', progress: num(proj.progress, 100), threshold: cfg.defaultThreshold };
  }
  if (cfg.mode === 'enforce') {
    return {
      ok: false, http: 425, code: 'PENDING', pending: true,
      message: '学习进度校验中，请稍后重试（回源超时）', detail: { reason: r.code }
    };
  }
  logLine(`[PEER-AUDIT] admission degraded-allow code=${r.code} userId=${userId} course=${courseId}`);
  return { ok: true, via: 'degraded', degraded: true, reason: r.code };
}

/* =====================================================================
 * 六、状态与对账
 * ===================================================================== */
function status() {
  const d = db();
  const events = d.learningEvents || [];
  const byStatus = {};
  events.forEach((e) => { byStatus[e.status] = (byStatus[e.status] || 0) + 1; });
  return {
    enabled: CFG.enabled, mode: CFG.mode, signMode: CFG.signMode,
    signConfigured: !!CFG.signSecret,
    useGateway: CFG.useGateway,
    prefix: CFG.prefix, eventPath: CFG.eventPath,
    /* B1：对端 push_path 的推荐值；两条路径并存，回告对端时用 b1Path */
    b1Path: CFG.b1Path, pushPath: CFG.b1Path || CFG.eventPath, trustGateway: !!CFG.trustGateway,
    entry: peerBase() || '(未配置)',
    eventCount: events.length,
    byStatus,
    pendingReceipts: events.filter((e) => e.receiptStatus !== 'accepted').length,
    /* B7 §8.1：接收成功率 / 幂等命中 / 鉴权拒绝计数 */
    counters: d.learningPeerStats || { duplicates: 0, authRejects: 0, accepted: 0 },
    lastEventAt: events[0] ? events[0].receivedAt : null,
    projectionCount: (d.prerequisites || []).length
  };
}

/**
 * 每日对账（文档 §4.3）：
 *   1) 把本轮之前未回执成功的事件补一次回执；
 *   2) 用游标补拉补齐漏推事件（只补不改，可重复执行）。
 * 对账只影响投影与回执，不影响准入判定（准入恒以实时回源为准）。
 */
async function reconcile() {
  const d = db();
  d.learningEvents = d.learningEvents || [];
  const result = { at: nowIso(), receiptRetried: 0, pulled: 0, ingested: 0, errors: [] };

  for (const e of d.learningEvents.filter((x) => x.receiptStatus !== 'accepted').slice(0, 50)) {
    const r = await sendReceipt({ eventId: e.eventId, correlationId: e.correlationId, status: 'accepted' });
    result.receiptRetried += 1;
    e.receiptStatus = r.ok ? 'accepted' : 'failed';
    e.receiptAt = nowIso();
    e.receiptError = r.ok ? '' : `${r.code || ''} ${r.message || ''}`.trim();
    if (!r.ok) result.errors.push({ stage: 'receipt', eventId: e.eventId, code: r.code });
  }

  let afterId = Number(d.learningPullCursor || 0);
  for (let page = 0; page < 5; page += 1) {
    const r = await pull({ afterId, limit: 100 });
    if (!r.ok) { result.errors.push({ stage: 'pull', code: r.code, message: r.message }); break; }
    const items = Array.isArray(r.data && r.data.items) ? r.data.items : Array.isArray(r.data) ? r.data : [];
    result.pulled += items.length;
    for (const raw of items) {
      const evId = str(raw.eventId || raw.id, 64);
      if (!evId || findEvent('learning', evId)) continue;
      const mapped = Object.assign({}, raw, {
        eventId: evId,
        eventType: raw.eventType || 'course.completed',
        sourcePlatform: raw.sourcePlatform || 'learning',
        data: raw.data || {
          userId: raw.userId, courseId: raw.courseId, progress: raw.progress,
          completed: raw.completed !== false, completedAt: raw.completedAt,
          completedChapters: raw.completedChapters, totalChapters: raw.totalChapters
        }
      });
      const out = ingestEvent({ headers: {}, rawBody: JSON.stringify(mapped), json: mapped });
      if (out.httpStatus === 200) result.ingested += 1;
    }
    const next = r.data && r.data.nextAfterId !== undefined ? r.data.nextAfterId : (items.length ? items[items.length - 1].id : afterId);
    if (!items.length || (r.data && r.data.hasMore === false)) { afterId = num(next, afterId); break; }
    afterId = num(next, afterId);
  }
  d.learningPullCursor = afterId;
  d.learningReconcileAt = result.at;
  save();
  logLine(`[PEER-RECONCILE] ${JSON.stringify({ pulled: result.pulled, ingested: result.ingested, receipt: result.receiptRetried, errors: result.errors.length })}`);
  return result;
}

module.exports = {
  DEFAULT_PREFIX, DEFAULT_EVENT_PATH, ALLOWED_EVENTS, PROGRESS_MERGE_STEP,
  init, status,
  peerSign, verifyPeerSign, callPeer, courseIdForPath,
  discover, handshake, admission, progressSnapshot, pull, eventStatus, replay, sendReceipt,
  ingestEvent, receiptAfterIngest, applyCourseCompleted, normalizeEvent,
  gateExamStart, reconcile
};

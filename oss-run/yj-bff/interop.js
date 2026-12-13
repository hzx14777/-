'use strict';
/**
 * 警院智慧考试平台 · 跨子系统统一对接层（预留）
 * ---------------------------------------------------------------------------
 * 依据文档：
 *   《考试平台_统一身份与网关接入说明_V1.0》（JYWC-INT-EXAM-001）
 *   —— 统一身份认证（OAuth 2.0）与 API 网关鉴权，第 5/6/7/8/9 章
 *
 * 本模块承接考试平台与四个子系统的全部对接接口：
 *   论坛（forum，身份中心）      统一登录链路：/api/v1/exam/auth/*
 *   自学平台（learning）         准入回源 GET /api/v1/learning/completion/*（L2 出站）
 *                               + course.completed 事件消费（投影，由 server.js 事件入口写入）
 *   实训平台（training/workshop）准入资格查询 /admissions/*、发放 /internal/admissions（L2）
 *   成果展示平台（archive）      通过名单 /internal/exams/{examId}/passed（L2）
 *                               + exam.passed / exam.failed 事件消费（封套见 buildEventEnvelope）
 *
 * 设计约束（接入说明条款）：
 *   §3.4  跨平台取数只走网关上的公开 API 或事件，不得直连对方数据库；
 *   §5.3  业务侧只认网关注入的可信头，入站必须校验 X-Internal-Sign（由 server.js gatewayAuth 完成）；
 *   §5.7  写接口必须带 Idempotency-Key，同 key 24h 去重；
 *   §6.2  统一响应体 code/message/data/requestId，camelCase，RFC 3339 时间；
 *   §6.5  字符串业务码与 HTTP 状态码成对出现，数字码只进日志；
 *   §8.2  准入判定「回源优先、事件兜底」，回源超时返回 pending 而非拒绝；
 *   §8.5  出站走网关 L2：AppKey + HMAC-SHA256 签名，时间窗 ±300s，连接 1s / 总 2s，不重试；
 *   §9.2  事件封套必填 eventVersion/sourceEntityId/actorId/correlationId/requestId。
 *
 * 扩展性：新平台接入只需两步（详见《跨子系统对接接口设计说明》）：
 *   1) 在 PLATFORMS 注册表加一个条目（编码、名称、鉴权方式、超时）；
 *   2) 出站调用统一走 callPlatform()，入站路由复用本文件的 L1/L2 鉴权助手。
 * ---------------------------------------------------------------------------
 */
const crypto = require('node:crypto');
/* 统一 API 网关协议（七可信头 / X-Internal-Sign / L2 七行规范化串 / 错误码双层映射）
   的唯一实现。本文件所有签名与错误码处理一律委托给它，避免两处算法漂移。 */
const gw = require('./gateway-adapter');
const { ROLE_PERMISSIONS } = require('./roles');
const { uid } = require('./engine');

/* 统一错误码（接入说明 §6.5：字符串码与 HTTP 状态成对；实现在 gateway-adapter.js） */
const ERROR_HTTP = gw.ERROR_HTTP;

/* ---------------- ULID 生成（事件 eventId / correlationId 用，evt_ + 26 位定长） ---------------- */
const ULID_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid() {
  const time = Date.now().toString(32).toUpperCase().padStart(10, '0');
  const rnd = crypto.randomBytes(10);
  let s = '';
  for (const b of rnd) s += ULID_CHARS[b % 32];
  return time + s;
}
const newEventId = () => 'evt_' + ulid();
const newCorrelationId = () => 'flow_' + ulid();

/* ---------------- RFC 3339：对外事件时间统一 UTC（接入说明 §9.2） ---------------- */
function utcNowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/* =====================================================================
 * 一、平台注册表 —— 五平台协同的对接面清单（新平台接入在此登记）
 *     direction：outbound=本平台调用对方；inbound=对方调用本平台；event=事件通道
 * ===================================================================== */
let CONFIG = null; // 由 init 注入（server.js 的运行配置）

const PLATFORMS = {
  /* 论坛：唯一令牌签发方与角色权威源（接入说明 §5 术语表） */
  forum: {
    code: 'forum',
    name: '论坛（统一身份中心）',
    direction: 'outbound-auth',
    description: 'OAuth 2.0 授权码登录：authorize / token / userinfo / introspect / protocol/logout',
    endpoints: () => ({
      authorize: `${CONFIG.sso.baseUrl}/oauth/authorize`,
      token: `${CONFIG.sso.baseUrl}/oauth/token`,
      userinfo: `${CONFIG.sso.baseUrl}/oauth/userinfo`,
      logout: `${CONFIG.sso.baseUrl}/protocol/logout`
    }),
    /* 换码超时 3 秒、禁止重试（§4.2 注意：code 一次性，超时重试必然 invalid_grant） */
    tokenTimeoutMs: 3000,
    retry: false
  },
  /* 自学平台：课程完成状态权威源；准入判定必须回源（§8.2） */
  learning: {
    code: 'learning',
    name: '自学平台',
    direction: 'outbound-api + inbound-event',
    apiPrefix: '/api/v1/learning',
    description: 'GET /api/v1/learning/completion/{userId}/{courseId}（L2 签名，只读不回写）',
    appKey: () => CONFIG.learningGateway.appKey,
    appSecret: () => CONFIG.learningGateway.appSecret,
    timeoutMs: () => CONFIG.learningGateway.timeoutMs,
    /* 连接 1s / 总 2s，不重试：让用户重试一次，而不是网关侧反复打（§8.5） */
    retry: false
  },
  /* 实训平台（实训工坊）：消费本平台的准入资格与成绩（§1.2 被谁消费） */
  training: {
    code: 'training',
    name: '实训平台（实训工坊）',
    direction: 'inbound-api + outbound-push',
    description: '入站 GET /api/v1/exam/admissions/*、POST /api/v1/exam/internal/admissions；出站成绩推送沿用 training.js 既有链路',
    allowedClients: () => (CONFIG.interop.internalAllowedClients || [])
  },
  /* 成果展示平台（成长档案）：消费 exam.passed / exam.failed 与通过名单（§1.2 被谁消费） */
  archive: {
    code: 'archive',
    name: '成果展示平台（成长档案）',
    direction: 'inbound-api + event-consumer',
    description: '入站 GET /api/v1/exam/internal/exams/{examId}/passed；事件消费 exam.passed / exam.failed',
    allowedClients: () => (CONFIG.interop.internalAllowedClients || [])
  },
  /* ---- 以下两条按《统一 API 网关部署报告》的实际平台编码登记（路由前缀 /api/v1/workshop、/api/v1/plaza）。
         training / archive 作为历史别名保留，避免破坏既有事件与成绩推送链路。 ---- */
  workshop: {
    code: 'workshop',
    name: '实训工坊（网关编码 workshop）',
    direction: 'outbound-api + inbound-event',
    apiPrefix: '/api/v1/workshop',
    description: '网关 L2 路由 /api/v1/workshop/internal/*；与 training 为同一业务平台',
    timeoutMs: () => CONFIG.gateway.totalTimeoutMs || 2000,
    retry: false
  },
  plaza: {
    code: 'plaza',
    name: '成果展示广场（网关编码 plaza）',
    direction: 'outbound-api + inbound-event',
    apiPrefix: '/api/v1/plaza',
    description: '网关 L2 路由 /api/v1/plaza/internal/*；与 archive 为同一业务平台',
    timeoutMs: () => CONFIG.gateway.totalTimeoutMs || 2000,
    retry: false
  }
};

/* =====================================================================
 * 二、L2 服务间签名（部署报告 jy-l2-sign 插件 + verify_gateway.py l2_headers）
 *
 *     头：X-App-Key / X-Timestamp / X-Nonce / X-Sign-Alg / X-Signature
 *     七行规范化串（\n 分隔，顺序固定，与 Python 验收脚本逐字对齐）：
 *       appKey \n timestamp \n nonce \n METHOD \n path \n canonicalQuery \n sha256hex(rawBody)
 *     canonicalQuery：parse_qsl(keep_blank_values) → 按 (k,v) 排序 → quote_plus 编码
 *     rawBody：实际发送的原始字节，GET 为空；签名后不得重新序列化
 *     时间窗 ±300 s，nonce 每次新生成，连接 1 s / 总 2 s，不重试（§8.5）
 *
 *     实现收敛在 gateway-adapter.js（单一事实源）；以下仅保留兼容导出。
 * ===================================================================== */
function buildCanonicalQuery(query) { return gw.buildCanonicalQuery(query); }

/** 兼容旧签名：现按网关七行规范构造，appKey/timestamp/nonce 可显式传入 */
function buildL2StringToSign({ method, path, query, body, appKey = '', timestamp, nonce = '' }) {
  return gw.buildL2StringToSign({
    appKey, timestamp: timestamp ?? gw.nowSec(), nonce, method, path,
    canonicalQuery: gw.buildCanonicalQuery(query), rawBody: gw.serializeBody(body)
  });
}

/** 生成五个 L2 头；调用方若需发送 body，应改用 prepareL2() 取得同一份 rawBody */
function l2Headers(appKey, appSecret, { method, path, query, body } = {}) {
  const r = gw.prepareL2(appKey, appSecret, { method, path, query, body });
  return r.ok ? r.headers : {};
}

/* ---------------- 出站调用流水（内存环，供 /admin/interop/status 排障） ---------------- */
const CALL_LOG_LIMIT = 50;
const callLog = [];
function logCall(entry) {
  callLog.unshift({ at: utcNowIso(), ...entry });
  if (callLog.length > CALL_LOG_LIMIT) callLog.length = CALL_LOG_LIMIT;
}

/* =====================================================================
 * 三、统一出站客户端 callPlatform
 *     所有跨平台出站调用只走网关公网入口（§3.4 红线：不直连对方内网地址）；
 *     网关公网地址 / L2 凭证未配置时不发请求、返回 unconfigured，由调用方按 §8.2 步骤五降级。
 *     L2 签名覆盖实际发送字节；网关数字错误码统一映射成字符串业务码（§6.5）。
 * ===================================================================== */
async function callPlatform(platformCode, method, reqPath, { query, body, requestId, timeoutMs, idempotencyKey } = {}) {
  const plat = PLATFORMS[platformCode];
  if (!plat) return { ok: false, code: 'UNKNOWN_PLATFORM', message: `平台 ${platformCode} 未在注册表登记` };
  const gcfg = CONFIG.gateway || {};
  if (!gcfg.publicBase) {
    logCall({ platform: platformCode, method, path: reqPath, status: 0, code: 'GATEWAY_UNCONFIGURED' });
    return { ok: false, code: 'GATEWAY_UNCONFIGURED', status: 0, message: '未配置网关公网入口（YJ_GATEWAY_PUBLIC_BASE），出站调用被拒绝' };
  }

  /* reqPath 内嵌 query 与显式 query 合并，保证 URL 与规范化串基于同一组参数 */
  const qIndex = reqPath.indexOf('?');
  const purePath = qIndex >= 0 ? reqPath.slice(0, qIndex) : reqPath;
  let mergedQuery = qIndex >= 0 ? reqPath.slice(qIndex + 1) : '';
  if (query !== undefined && query !== null && query !== '') {
    const extra = typeof query === 'string' ? query : gw.buildCanonicalQuery(query);
    mergedQuery = mergedQuery ? `${mergedQuery}&${extra}` : extra;
  }

  const appKey = (plat.appKey && plat.appKey()) || gcfg.appKey;
  const appSecret = (plat.appSecret && plat.appSecret()) || gcfg.appSecret;
  const l2 = gw.prepareL2(appKey, appSecret, { method, path: purePath, query: mergedQuery, body });
  if (!l2.ok) {
    logCall({ platform: platformCode, method, path: purePath, status: 0, code: 'GATEWAY_UNCONFIGURED' });
    return { ok: false, code: 'GATEWAY_UNCONFIGURED', status: 0, message: '未配置 L2 AppKey/AppSecret，出站调用被拒绝（凭证只在服务端）' };
  }

  const rid = String(requestId || '').slice(0, 64) || crypto.randomUUID();
  const headers = Object.assign({
    'X-App-Code': CONFIG.appCode,
    'X-Request-Id': rid
  }, l2.headers);
  if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 128);

  const url = gcfg.publicBase.replace(/\/$/, '') + purePath + (l2.canonicalQuery ? `?${l2.canonicalQuery}` : '');
  const effectiveTimeout = timeoutMs || (plat.timeoutMs ? plat.timeoutMs() : (gcfg.totalTimeoutMs || 2000));
  /* httpJson 第 6 参数：把签名覆盖的 rawBody 原样发出，绝不重新序列化（§8.5 / 40105） */
  const r = await HTTP_JSON(method, url, headers, null, effectiveTimeout, l2.rawBody);
  if (r.status === 0) {
    logCall({ platform: platformCode, method, path: purePath, status: 0, code: 'TIMEOUT_OR_NETWORK', error: r.error, requestId: rid });
    return { ok: false, code: 'TIMEOUT_OR_NETWORK', status: 0, error: r.error || 'timeout', requestId: rid, timeoutMs: effectiveTimeout };
  }
  const mapped = gw.mapGatewayResponse(r.status, r.body);
  logCall({
    platform: platformCode, method, path: purePath, status: r.status,
    code: mapped.code, numericCode: mapped.numericCode,
    requestId: mapped.requestId || rid
  });
  if (!mapped.ok) {
    return {
      ok: false, code: mapped.code, status: r.status, http: mapped.http,
      message: mapped.message, numericCode: mapped.numericCode,
      requestId: mapped.requestId || rid
    };
  }
  const env = (r.body && typeof r.body === 'object') ? r.body : {};
  return {
    ok: true, status: r.status,
    data: env.data !== undefined ? env.data : env,
    requestId: mapped.requestId || rid,
    /* 仅供诊断：不记录 stringToSign 明文（含 appKey/nonce），只给摘要 */
    l2: { appKey, nonce: l2.nonce, timestamp: l2.timestamp, bodyHash: l2.rawBodyHash, canonicalQuery: l2.canonicalQuery }
  };
}

/* =====================================================================
 * 四、自学平台课程完成状态回源（§8.2 五步判定的第 2-5 步）
 *     步 1（本地投影快路径）由 prerequisiteFromProjection 提供；
 *     缓存 60s（§8.2 注意：禁止把 TTL 设成 30 分钟以上）。
 * ===================================================================== */
const completionCache = new Map();

function prerequisiteFromProjection(DB, userId, courseId) {
  const rows = DB.prerequisites || [];
  const hit = rows.find((x) => x.userId === userId && x.courseId === courseId);
  if (!hit) return null;
  return { status: 'completed', via: 'projection', completedAt: hit.completedAt, ruleVersion: hit.ruleVersion || 'v1', eventId: hit.eventId };
}

/**
 * 回源自学平台 GET /api/v1/learning/completion/{userId}/{courseId}
 * 返回（统一形态，供准入判定使用）：
 *   { status: 'completed' | 'missing' | 'pending' | 'unconfigured', via, detail }
 *   completed —— 权威方确认已学完（或命中 60s 缓存 / 事件投影）
 *   missing   —— 权威方明确未学完（reason=prerequisite_missing，可拒绝）
 *   pending   —— 回源超时或 5xx（§8.2 步骤五：返回待定，不是 prerequisite_missing）
 *   unconfigured —— 未配置网关入口（演示环境），按 pending 语义降级
 */
async function completion(userId, courseId, { requestId } = {}) {
  const key = `${userId}:${courseId}`;
  const cached = completionCache.get(key);
  if (cached && Date.now() - cached.at < CONFIG.learningGateway.cacheTtlMs) {
    return { status: cached.value.status, via: 'cache', detail: cached.value.detail, checkedAt: cached.value.checkedAt };
  }
  const r = await callPlatform('learning', 'GET',
    `/api/v1/learning/completion/${encodeURIComponent(userId)}/${encodeURIComponent(courseId)}`,
    { requestId });
  if (r.ok && r.data && typeof r.data.completed === 'boolean') {
    const value = {
      status: r.data.completed ? 'completed' : 'missing',
      detail: {
        userId: r.data.userId || userId,
        courseId: r.data.courseId || courseId,
        progress: r.data.progress !== undefined ? r.data.progress : null,
        completedAt: r.data.completedAt || null,
        ruleVersion: r.data.ruleVersion || 'v1'
      },
      checkedAt: utcNowIso()
    };
    completionCache.set(key, { value, at: Date.now() });
    return { status: value.status, via: 'remote', detail: value.detail, checkedAt: value.checkedAt };
  }
  /* 404：课程不存在于自学平台 —— 按未学完处理（以权威方返回形态为准，§8.6） */
  if (r.status === 404 || r.code === 'NOT_FOUND') {
    return { status: 'missing', via: 'remote', detail: { reason: 'course_not_found_on_learning' }, checkedAt: utcNowIso() };
  }
  /* 超时 / 网络错误 / 5xx：返回待定，绝不误拒（§8.2 步骤五） */
  return { status: 'pending', via: 'remote', detail: { reason: r.code || 'upstream_error' }, checkedAt: utcNowIso() };
}

/* =====================================================================
 * 五、事件封套构造（§9.2：改造后封套逐字段对照）
 * ===================================================================== */
function buildEventEnvelope({ eventType, operatorId, data, sourceEntityId, correlationId, requestId, occurredAt }) {
  const d = data || {};
  return {
    eventId: newEventId(),
    eventType,
    eventVersion: '1.0',
    occurredAt: occurredAt || utcNowIso(),
    sourcePlatform: CONFIG ? CONFIG.appCode : 'exam',
    /* 实体主键：优先 recordId，其次 attemptId / admissionId（§9.2：必填，形如 record_5001） */
    sourceEntityId: sourceEntityId || d.recordId || d.attemptId || d.admissionId || '',
    actorId: operatorId || 'system',
    correlationId: correlationId || newCorrelationId(),
    requestId: requestId || '',
    data: d
  };
}

/* =====================================================================
 * 六、契约路由 /api/v1/exam/*（接入说明 §6.3 表 6-2，★ 为跨平台联动必需）
 * ===================================================================== */
const PREFIX = '/api/v1/exam';
const CALLBACK_PATH = `${PREFIX}/auth/oauth/callback`;
const LOGGED_OUT_PATH = `${PREFIX}/auth/logged-out`;
/** 与网关桩服务回显体兼容的联调端点（verify_gateway.py C4/C5 用例依赖 /ping） */
const ECHO_SET = new Set([`${PREFIX}/ping`, `${PREFIX}/gateway/echo`]);
const BUILD_VERSION = process.env.YJ_BUILD_VERSION || 'dev-reserved';

let CTX = null; // server.js 注入的能力集合
let HTTP_JSON = async () => ({ status: 0, body: null, error: 'not-initialized' });

/** 302 跳转（规范 §4.2 登录链路的每一步都以 302 收口） */
function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

/** 请求外部属性：协议（网关终结 TLS 后以 X-Forwarded-Proto 传递）与主机 */
function reqOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || !!req.socket.encrypted ? 'https' : 'http';
  const host = req.headers.host || '127.0.0.1';
  return { proto, host, base: `${proto}://${host}` };
}

/** 站内回跳白名单（§4.2 步 1：登录后只能回站内相对路径） */
function safeRedirect(raw, fallback = '/yj/hall') {
  return raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : fallback;
}

/**
 * 身份解析（L1，§7.3 四重校验的第 1 步）：
 *   local  —— 本地会话（Bearer 令牌，改造过渡期通道）
 *   user   —— 经网关注入可信头（X-Auth-Mode=user + X-User-Id + X-Internal-Sign）
 *   service—— 网关服务态（X-Auth-Mode=service）
 *   platform-key —— 平台密钥直连（联调通道，密钥只在服务端）
 * 无可信身份 → {mode:null}，调用方按 401 AUTH_REQUIRED 处理。
 */
function resolveIdentity(ctx) {
  const req = ctx.req;
  if (ctx.me && !ctx.expired) {
    const u = ctx.me;
    return { mode: 'local', ok: true, userId: u.id, roles: [u.role], permissions: u.permissions || [], localUser: u, requestId: ctx.res.rid || '' };
  }
  const gw = ctx.gatewayAuth(req);
  if (!gw.ok) return { mode: null, ok: false, message: gw.message };
  const mode = gw.authMode === 'platform-key' ? 'platform-key' : (gw.authMode === 'service' ? 'service' : 'user');
  const u = gw.userId ? ctx.userById(gw.userId) : null;
  const roles = mode === 'user'
    ? (u ? [u.role] : gw.roles)
    : gw.roles;
  const permissions = mode === 'user'
    ? (u ? (u.permissions || ROLE_PERMISSIONS[u.role] || []) : gw.roles.flatMap((r) => ROLE_PERMISSIONS[r] || []))
    : [];
  return { mode, ok: true, userId: gw.userId, roles, permissions, localUser: u, requestId: gw.requestId || '', authMode: gw.authMode };
}

/** /internal/* 服务间路由鉴权（§5.2 表 5-2：L2 签名，不对浏览器开放） */
function requireService(ctx) {
  const id = resolveIdentity(ctx);
  if (!id.ok) return { ok: false, res: ctx.fail(ctx.res, 'FORBIDDEN', id.message || '缺少调用凭证', 403) };
  if (id.mode === 'user') {
    return { ok: false, res: ctx.fail(ctx.res, 'FORBIDDEN', '用户态调用不可访问服务间接口（/internal/* 仅限服务态或平台密钥）', 403) };
  }
  const allow = ctx.CONFIG.interop.internalAllowedClients;
  if (allow.length && id.mode !== 'platform-key' && !allow.includes(String(reqHeader(ctx, 'x-client-id') || ''))) {
    return { ok: false, res: ctx.fail(ctx.res, 'FORBIDDEN', '调用方 X-Client-Id 不在服务间白名单内', 403) };
  }
  return { ok: true, id };
}
function reqHeader(ctx, name) {
  return ctx.req.headers[name] || '';
}

/** 准入记录对外形态（§6.4：字段 camelCase、时间 RFC 3339、可空字段显式 null） */
function admissionView(DB, a, examById) {
  const exam = a.examId ? examById(a.examId) : null;
  const expired = a.expireAt ? new Date(a.expireAt) < new Date() : false;
  return {
    admissionId: a.id,
    userId: a.userId,
    userName: a.userName || null,
    courseId: a.courseId || (exam ? exam.courseId : null),
    examId: a.examId || null,
    examTitle: a.examTitle || null,
    recordId: a.attemptId || null,
    score: a.score !== undefined && a.score !== '' ? a.score : null,
    level: a.level || null,
    grantSource: a.grantSource || 'exam_pass',
    reason: a.reason || null,
    status: a.status || 'active',
    expired,
    grantedAt: a.issuedAt || a.createdAt || null,
    expireAt: a.expireAt || null,
    revokedReason: a.revokedReason || null,
    ruleVersion: 'v1'
  };
}

/* ---------------- 幂等存储（§5.7：写接口 24h 去重，key 绑 userId+method+path） ---------------- */
function idemKey(ctx, rawKey, userId) {
  return `auth:idem:${userId}:${ctx.req.method}:${ctx.p}:${rawKey}`;
}
function findIdem(DB, key) {
  const rows = DB.interopIdempotency || [];
  const now = Date.now();
  const hit = rows.find((x) => x.key === key);
  if (hit && hit.exp > now) return hit;
  return null;
}
/** 占位或覆写幂等记录：同 key 只保留一行（先占位后覆写结果，§5.7 步 5） */
function putIdem(DB, key, result, ttlMs = 24 * 3600 * 1000) {
  DB.interopIdempotency = DB.interopIdempotency || [];
  const rows = DB.interopIdempotency;
  const now = Date.now();
  /* 顺手清理过期项，避免演示库膨胀 */
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].exp < now) rows.splice(i, 1);
  const row = rows.find((x) => x.key === key);
  const at = new Date().toISOString();
  if (row) {
    row.result = result === undefined ? null : result;
    row.at = at;
    row.exp = now + ttlMs;
  } else {
    rows.push({ key, result: result === undefined ? null : result, at, exp: now + ttlMs });
  }
}

/** 业务失败（404/409 等）时移除占位行：同一幂等键修正参数后可重新提交 */
function removeIdem(DB, key) {
  const rows = DB.interopIdempotency || [];
  const i = rows.findIndex((x) => x.key === key);
  if (i >= 0) rows.splice(i, 1);
}

/**
 * 契约路由分发。命中返回 true（server.js 直接 return），未命中返回 false 走后续路由。
 */
async function handleInterop(req, res, ctx) {
  const { p, url, method, CONFIG: C, DB } = ctx;
  if (p !== PREFIX && !p.startsWith(PREFIX + '/')) return false;

  /* ---- 网关接入状态（白名单，供联调自检；不输出任何密钥明文） ---- */
  if (p === `${PREFIX}/gateway/status` && method === 'GET') {
    ctx.ok(res, gw.describe(C.gateway));
    return true;
  }

  /* ---- 网关链路回显（与网关侧 stub_upstream.py 逐字段兼容）----
   * 部署报告遗留 #1：四平台真实服务上线后，重跑 verify_gateway.py 应仍全绿。
   * 这两条端点让 C4/C5（exam 链路）在真实 BFF 上保持同样的响应形态：
   *   { platform, method, path, sign_valid, identity:{7 字段}, body_bytes, ts }
   * 注意：必须返回裸对象，不能套 {code,data} 信封，否则验收脚本读不到 platform。
   */
  if (ECHO_SET.has(p)) {
    const chunks = [];
    await new Promise((resolve) => {
      req.on('data', (c) => chunks.push(c));
      req.on('end', resolve);
      req.on('error', resolve);
    });
    const rawBytes = Buffer.concat(chunks).length;
    const echo = gw.identityEcho(req, C.gateway, { body_bytes: rawBytes });
    if (p.endsWith('/gateway/echo')) {
      echo.gateway = {
        channel: (req.gw && req.gw.channel) || 'unknown',
        signVerified: !!(req.gw && req.gw.signVerified),
        verifyReason: (req.gw && req.gw.verifyReason) || '',
        strict: !!C.gateway.verifySign,
        signSecretConfigured: !!C.gateway.signSecret,
        inboundStripHeaders: gw.INBOUND_STRIP_HEADERS
      };
    }
    ctx.raw(res, 200, echo);
    return true;
  }

  /* ---- #17 GET /health（白名单，无鉴权；规范 §5.2：网关探活只允许 GET） ---- */
  if (p === `${PREFIX}/health` && method === 'GET') {
    ctx.ok(res, {
      ok: true,
      platform: C.appCode,
      build: BUILD_VERSION,
      startedAt: ctx.startedAt,
      ssoMode: C.sso.mode,
      gatewayConfigured: !!C.gateway.publicBase,
      at: ctx.iso(ctx.now())
    });
    return true;
  }

  /* ---- #1 GET /auth/login（白名单：发起授权，302 到身份中心） ---- */
  if (p === `${PREFIX}/auth/login` && method === 'GET') {
    const back = safeRedirect(url.searchParams.get('redirect'));
    /* state 32 字节随机、绑回跳路径、10 分钟过期（§4.2 步 2） */
    const state = crypto.randomBytes(16).toString('hex');
    const entry = { redirect: back, exp: Date.now() + 10 * 60000, redirectUri: `${reqOrigin(req).base}${CALLBACK_PATH}` };
    /* PKCE S256（§4.1 建议启用；YJ_SSO_PKCE=0 显式关闭） */
    if (C.sso.pkce !== false) {
      const verifier = crypto.randomBytes(32).toString('base64url');
      entry.codeVerifier = verifier;
      ctx.ssoStates.set(state, entry);
    } else {
      ctx.ssoStates.set(state, entry);
    }
    const redirectUri = entry.redirectUri;
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: C.sso.clientId,
      redirect_uri: redirectUri,
      scope: C.sso.scope || 'openid profile',
      state
    });
    if (entry.codeVerifier) {
      qs.set('code_challenge', crypto.createHash('sha256').update(entry.codeVerifier).digest('base64url'));
      qs.set('code_challenge_method', 'S256');
    }
    const authorizeUrl = C.sso.mode === 'mock'
      ? `/sso/oauth/authorize?${qs.toString()}`
      : `${C.sso.baseUrl}/oauth/authorize?${qs.toString()}`;
    redirect(res, authorizeUrl);
    return true;
  }

  /* ---- #2 GET /auth/oauth/callback（白名单：服务端换码，code 不经过浏览器 JS） ----
   * 规范结论一（§1.4）：登录链路从「前端换码」改为「服务端换码」。
   * 本路由即为 G02 的契约落点：code 由 BFF 消费，浏览器只带 state 回来。
   * 注意（§4.2）：换码超时 3 秒、禁止重试 —— code 一次性，重试必然 invalid_grant。 */
  if (p === CALLBACK_PATH && method === 'GET') {
    const err = url.searchParams.get('error');
    if (err) return redirect(res, `/yj/login?err=sso_error`), true;
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state') || '';
    const st = ctx.ssoStates.get(state);
    if (!code || !st || st.exp < Date.now()) {
      ctx.ssoStates.delete(state);
      if (st) ctx.audit('匿名', 'system', '回调 state 校验失败', 'oauth/callback', 'state 无效或已过期，登录中止（安全事件）');
      return redirect(res, '/yj/login?err=state'), true;
    }
    ctx.ssoStates.delete(state);
    const base = reqOrigin(req).base;
    const tokenResp = await HTTP_JSON('POST', `${C.sso.baseUrl}/oauth/token`, {}, {
      grant_type: 'authorization_code',
      code,
      client_id: C.sso.clientId,
      client_secret: C.sso.clientSecret,
      redirect_uri: st.redirectUri,
      ...(st.codeVerifier ? { code_verifier: st.codeVerifier } : {})
    }, PLATFORMS.forum.tokenTimeoutMs);
    if (tokenResp.status === 0) return redirect(res, '/yj/login?err=exchange_timeout'), true;
    if (tokenResp.status !== 200 || !tokenResp.body || !tokenResp.body.access_token) {
      return redirect(res, '/yj/login?err=exchange'), true;
    }
    const uiResp = await HTTP_JSON('GET', `${C.sso.baseUrl}/oauth/userinfo`,
      { Authorization: `Bearer ${tokenResp.body.access_token}` }, null, 3000);
    /* §4.2 注意：userinfo 失败不得降级放行 —— 账号体系异常时生成临时 ID 会产生脏数据 */
    if (uiResp.status !== 200 || !uiResp.body || !uiResp.body.userId) {
      return redirect(res, '/yj/login?err=userinfo'), true;
    }
    const info = uiResp.body;
    /* §4.6：userId = 论坛 sub 原值，不得加前缀、不得转大小写；首次登录建号 */
    let u = ctx.userById(info.userId);
    if (!u) {
      u = {
        id: info.userId, account: info.studentNo || info.userId, name: info.realName || info.userId,
        role: (Array.isArray(info.roles) && info.roles[0]) || 'student', dept: '', avatarColor: '#1e5eff',
        completed: [], points: 0, studentNo: info.studentNo || '',
        organizationId: info.organizationId || '', classId: info.classId || ''
      };
      DB.users.push(u);
    }
    u.role = (Array.isArray(info.roles) && info.roles[0]) || u.role;
    if (Array.isArray(info.permissions) && info.permissions.length) u.permissions = info.permissions.slice();
    ctx.setUserPerms(u);
    /* 过渡期会话：沿用本地 Refresh Cookie（HttpOnly）；G01 落地后替换为 __Host-jyexam_sid */
    const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
    DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: ctx.iso(ctx.now()) });
    if (DB.sessions.length > 200) DB.sessions = DB.sessions.slice(-100);
    ctx.audit(u.name, u.role, '统一登录', u.id, `规范回调服务端换码（${C.sso.mode}，PKCE=${st.codeVerifier ? 'on' : 'off'}）`);
    ctx.save();
    ctx.setRefreshCookie(req, res, refreshToken);
    redirect(res, st.redirect);
    return true;
  }

  /* ---- 登出回跳页（白名单：post_logout_redirect_uri 落点） ---- */
  if (p === LOGGED_OUT_PATH && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=/yj/login?logged-out=1">
<title>已退出登录</title><body style="font-family:system-ui;padding:48px;text-align:center;color:#333">
<h3>已安全退出</h3><p>统一身份会话已结束，正在返回登录页…</p></body></html>`);
    return true;
  }

  /* ---- #3 GET /auth/userinfo（L1：本地会话或网关可信头，§4.3 身份恢复） ---- */
  if (p === `${PREFIX}/auth/userinfo` && method === 'GET') {
    const id = resolveIdentity(ctx);
    if (!id.ok) return ctx.fail(res, 'AUTH_REQUIRED', id.message || '未登录', 401), true;
    if (id.mode === 'service' || id.mode === 'platform-key') {
      return ctx.fail(res, 'FORBIDDEN', '服务态调用不能查询用户信息', 403), true;
    }
    const u = id.localUser;
    if (u) {
      const info = ctx.ssoUserInfo(u);
      return ctx.ok(res, { ...info, authMode: id.mode, localBound: true }), true;
    }
    /* 网关用户态但本地未建号：返回网关注入的身份（§4.5 只取六字段口径） */
    return ctx.ok(res, {
      userId: id.userId,
      studentNo: null, realName: null,
      roles: id.roles, permissions: id.permissions,
      organizationId: null, classId: null,
      authMode: id.mode, localBound: false
    }), true;
  }

  /* ---- #4 POST /auth/logout（L1：清本地会话 + 论坛登出地址） ---- */
  if (p === `${PREFIX}/auth/logout` && (method === 'POST' || method === 'GET')) {
    const presented = ctx.readCookie(req, ctx.RT_COOKIE);
    if (presented) DB.sessions.forEach((x) => { if (x.token === presented) x.revoked = true; });
    if (ctx.me) ctx.audit(ctx.me.name, ctx.me.role, '退出登录', ctx.me.id, '规范登出接口：本地会话已清理');
    ctx.save();
    ctx.setRefreshCookie(req, res, '', 0);
    const endSessionUrl = C.sso.mode === 'mock'
      ? '/yj/login'
      : `${C.sso.baseUrl}/protocol/logout?post_logout_redirect_uri=${encodeURIComponent(`${reqOrigin(req).base}${LOGGED_OUT_PATH}`)}`;
    return ctx.ok(res, { endSessionUrl, loggedOut: true }), true;
  }

  /* ---- #13 ★ GET /admissions/{userId}（准入资格查询，供工坊校验） ---- */
  let m = p.match(new RegExp(`^${PREFIX}/admissions/([\\w-]+)$`));
  if (m && method === 'GET') {
    const targetId = decodeURIComponent(m[1]);
    const id = resolveIdentity(ctx);
    if (!id.ok) return ctx.fail(res, 'AUTH_REQUIRED', id.message || '未登录', 401), true;
    const isAdmin = id.permissions.includes('admission:read') && (id.roles.includes('admin') || id.mode === 'service' || id.mode === 'platform-key');
    /* 数据归属（§7.3 第 3 重）：用户态/本地会话只能查本人；service 与 platform-key 是系统通道 */
    if (!isAdmin && id.mode !== 'service' && id.mode !== 'platform-key' && id.userId !== targetId) {
      return ctx.fail(res, 'FORBIDDEN', '用户态调用只能查询本人准入资格', 403), true;
    }
    const u = ctx.userById(targetId);
    if (!u) return ctx.fail(res, 'NOT_FOUND', `用户 ${targetId} 不存在`, 404), true;
    const items = (DB.admissions || [])
      .filter((a) => a.userId === targetId)
      .map((a) => admissionView(DB, a, ctx.examById))
      .sort((a, b) => String(b.grantedAt || '').localeCompare(String(a.grantedAt || '')));
    return ctx.ok(res, {
      userId: u.id,
      studentNo: u.studentNo || null,
      realName: u.name || null,
      total: items.length,
      activeCount: items.filter((x) => x.status === 'active' && !x.expired).length,
      items
    }), true;
  }

  /* ---- #14 ★ GET /admissions/{userId}/{courseId}（单课程准入状态，返回 eligible 与理由，§6.4 示例） ---- */
  m = p.match(new RegExp(`^${PREFIX}/admissions/([\\w-]+)/([\\w-]+)$`));
  if (m && method === 'GET') {
    const targetId = decodeURIComponent(m[1]);
    const courseId = decodeURIComponent(m[2]);
    const id = resolveIdentity(ctx);
    if (!id.ok) return ctx.fail(res, 'AUTH_REQUIRED', id.message || '未登录', 401), true;
    const isAdmin = id.permissions.includes('admission:read') && (id.roles.includes('admin') || id.mode === 'service' || id.mode === 'platform-key');
    /* 数据归属（§7.3 第 3 重）：用户态/本地会话只能查本人；service 与 platform-key 是系统通道 */
    if (!isAdmin && id.mode !== 'service' && id.mode !== 'platform-key' && id.userId !== targetId) {
      return ctx.fail(res, 'FORBIDDEN', '用户态调用只能查询本人准入资格', 403), true;
    }
    const u = ctx.userById(targetId);
    if (!u) return ctx.fail(res, 'NOT_FOUND', `用户 ${targetId} 不存在`, 404), true;
    /* 准入资格：本地权威（本平台是 admission 的权威数据方，§1.2） */
    const rows = (DB.admissions || [])
      .filter((a) => a.userId === targetId)
      .map((a) => admissionView(DB, a, ctx.examById))
      .filter((a) => a.courseId === courseId)
      .sort((a, b) => String(b.grantedAt || '').localeCompare(String(a.grantedAt || '')));
    const valid = rows.find((a) => a.status === 'active' && !a.expired);
    const base = {
      userId: u.id,
      courseId,
      eligible: !!valid,
      reason: valid ? (valid.grantSource === 'workshop' ? 'workshop_grant' : 'passed') : (rows.length ? 'expired_or_revoked' : 'no_admission_record'),
      admissionId: valid ? valid.admissionId : null,
      examId: valid ? valid.examId : null,
      recordId: valid ? valid.recordId : null,
      score: valid ? valid.score : null,
      grantedAt: valid ? valid.grantedAt : null,
      expireAt: valid ? valid.expireAt : null,
      ruleVersion: 'v1'
    };
    /* 附加（兼容新增字段）：前置课程完成状态 —— 回源优先、事件投影兜底（§8.2 五步） */
    const proj = prerequisiteFromProjection(DB, targetId, courseId);
    let prerequisite = proj ? { ...proj } : { status: 'unverified', via: 'none', detail: { reason: 'gateway_unconfigured' } };
    if (!proj && C.gateway.publicBase) {
      prerequisite = await completion(targetId, courseId, { requestId: id.requestId });
    }
    return ctx.ok(res, { ...base, prerequisite }), true;
  }

  /* ---- #15 ★ POST /internal/admissions（L2：工坊发放准入资格，需 Idempotency-Key） ---- */
  if (p === `${PREFIX}/internal/admissions` && method === 'POST') {
    const auth = requireService(ctx);
    if (!auth.ok) return true;
    const rawKey = String(reqHeader(ctx, 'idempotency-key') || '').trim();
    if (!rawKey) return ctx.fail(res, 'VALIDATION_ERROR', '缺少 Idempotency-Key：写接口必须携带幂等键（§5.7）', 400), true;
    const b = await ctx.body(req);
    if (!b || !b.userId || !b.courseId) {
      return ctx.fail(res, 'VALIDATION_ERROR', '缺少必填字段 userId / courseId', 400), true;
    }
    const key = idemKey(ctx, rawKey, b.userId);
    const hit = findIdem(DB, key);
    if (hit) {
      if (hit.result) {
        /* 命中已完成：原样返回缓存结果，不再执行业务（§5.7 步 3） */
        const a = (DB.admissions || []).find((x) => x.id === hit.result.admissionId);
        return ctx.ok(res, { ...(a ? admissionView(DB, a, ctx.examById) : hit.result), idempotentReplay: true, idempotencyKey: rawKey }), true;
      }
      return ctx.fail(res, 'CONFLICT', '同一幂等键的请求正在处理中，请勿重复提交', 409), true;
    }
    putIdem(DB, key, null); /* 占位（处理中） */
    const u = ctx.userById(b.userId);
    if (!u) {
      removeIdem(DB, key);
      return ctx.fail(res, 'NOT_FOUND', `用户 ${b.userId} 不存在`, 404), true;
    }
    /* 同一用户同一课程只保留一条有效工坊准入（幂等键 + 唯一约束双保险，§5.7 注意） */
    const dup = (DB.admissions || []).find((x) =>
      x.userId === b.userId && x.courseId === b.courseId &&
      (x.grantSource === 'workshop') && x.status === 'active' &&
      (!x.expireAt || new Date(x.expireAt) > new Date()));
    if (dup) {
      removeIdem(DB, key);
      return ctx.fail(res, 'CONFLICT', `该用户在课程 ${b.courseId} 下已持有有效的工坊准入资格（${dup.id}），不得重复发放`, 409), true;
    }
    const validDays = Math.min(730, Math.max(1, Number(b.validDays) || 365));
    const admission = {
      id: uid('adm'),
      userId: u.id,
      userName: u.name || '',
      courseId: String(b.courseId),
      examId: b.examId || '',
      examTitle: b.examTitle || `实训工坊项目准入（${b.courseId}）`,
      attemptId: '',
      abilityScope: Array.isArray(b.abilityScope) ? b.abilityScope : [],
      score: null,
      level: 'workshop',
      grantSource: 'workshop',
      reason: String(b.grantReason || b.reason || 'workshop enrollment'),
      issuedAt: ctx.iso(ctx.now()),
      expireAt: new Date(Date.now() + validDays * 24 * 3600 * 1000).toISOString(),
      status: 'active',
      revokedReason: ''
    };
    DB.admissions.push(admission);
    ctx.audit('实训平台', 'system', '发放准入资格', admission.id,
      `工坊为用户 ${u.id}（${u.name || ''}）发放课程 ${b.courseId} 准入，有效期 ${validDays} 天（幂等键 ${rawKey}，${auth.id.mode}）`);
    putIdem(DB, key, { admissionId: admission.id });
    ctx.save();
    return ctx.ok(res, { ...admissionView(DB, admission, ctx.examById), idempotencyKey: rawKey, ruleVersion: 'v1' }), true;
  }

  /* ---- #16 ★ GET /internal/exams/{examId}/passed（L2：某考试通过名单，供档案汇总） ---- */
  m = p.match(new RegExp(`^${PREFIX}/internal/exams/([\\w-]+)/passed$`));
  if (m && method === 'GET') {
    const auth = requireService(ctx);
    if (!auth.ok) return true;
    const examId = decodeURIComponent(m[1]);
    const exam = ctx.examById(examId);
    if (!exam) return ctx.fail(res, 'NOT_FOUND', `考试 ${examId} 不存在或已下架`, 404), true;
    const list = (DB.attempts || [])
      .filter((a) => a.examId === examId && a.status === 'graded' && a.totalPassed)
      .map((a) => ({
        userId: a.userId,
        userName: (ctx.userById(a.userId) || {}).name || null,
        recordId: a.id,
        score: a.totalScore,
        level: a.level || null,
        passedAt: a.submittedAt || a.updatedAt || null,
        ruleVersion: 'v1'
      }))
      .sort((x, y) => String(y.passedAt || '').localeCompare(String(x.passedAt || '')));
    const page = ctx.paginate(list, url);
    return ctx.ok(res, { examId, examTitle: exam.title || exam.name || examId, ...page }), true;
  }

  /* ---- 未匹配的 /api/v1/exam/* 路径：统一 404（契约边界内，不落进静态托管） ---- */
  if (p.startsWith(PREFIX + '/')) {
    ctx.fail(res, 'NOT_FOUND', `未定义的契约接口：${method} ${p}`, 404);
    return true;
  }
  return false;
}

/* =====================================================================
 * 七、管理端排障路由（本地管理员会话，权限点 outbox:manage）
 *     用于联调验收（§12 E14 回源、事件通道断连演练），不对外部平台开放。
 * ===================================================================== */
async function handleAdminInterop(req, res, ctx) {
  const { p, url, method, CONFIG: C, DB } = ctx;
  if (!p.startsWith('/api/v1/admin/interop')) return false;
  ctx.need(ctx.me, ctx.expired, 'outbox:manage');

  /* 对接状态总览：注册了哪些平台、各平台配置是否齐全 */
  if (p === '/api/v1/admin/interop/status' && method === 'GET') {
    const platforms = Object.values(PLATFORMS).map((x) => ({
      code: x.code,
      name: x.name,
      direction: x.direction,
      description: x.description,
      l2Configured: !!(x.appKey && x.appKey() && x.appSecret && x.appSecret()),
      ...(x.endpoints ? { endpoints: x.endpoints() } : {})
    }));
    return ctx.ok(res, {
      appCode: C.appCode,
      gatewayPublicBase: C.gateway.publicBase || null,
      learningGateway: {
        appKey: C.learningGateway.appKey,
        appSecretConfigured: !!C.learningGateway.appSecret,
        timeoutMs: C.learningGateway.timeoutMs,
        cacheTtlMs: C.learningGateway.cacheTtlMs,
        cacheSize: completionCache.size
      },
      internalAllowedClients: C.interop.internalAllowedClients,
      verifySign: C.gateway.verifySign,
      platforms,
      recentCalls: callLog.slice(0, 20),
      reservedRoutes: [
        `GET  ${PREFIX}/health`,
        `GET  ${PREFIX}/auth/login`,
        `GET  ${PREFIX}/auth/oauth/callback`,
        `GET  ${PREFIX}/auth/userinfo`,
        `POST ${PREFIX}/auth/logout`,
        `GET  ${PREFIX}/admissions/{userId}`,
        `GET  ${PREFIX}/admissions/{userId}/{courseId}`,
        `POST ${PREFIX}/internal/admissions`,
        `GET  ${PREFIX}/internal/exams/{examId}/passed`
      ]
    }), true;
  }

  /* 回源自学平台（验证 E14：断开事件通道时，回源仍应返回正确结果） */
  let m = p.match(/^\/api\/v1\/admin\/interop\/completion\/([\w-]+)\/([\w-]+)$/);
  if (m && method === 'GET') {
    const userId = decodeURIComponent(m[1]);
    const courseId = decodeURIComponent(m[2]);
    const proj = prerequisiteFromProjection(DB, userId, courseId);
    const remote = await completion(userId, courseId, { requestId: res.rid });
    return ctx.ok(res, {
      userId, courseId,
      projection: proj,
      remote,
      gatewayConfigured: !!C.gateway.publicBase
    }), true;
  }
  return false;
}

/* =====================================================================
 * 模块初始化：由 server.js 注入运行配置与能力函数
 * ===================================================================== */
function init(cfg, httpJsonImpl, serverCtx) {
  CONFIG = cfg;
  HTTP_JSON = httpJsonImpl;
  CTX = serverCtx; /* 兼容保留：能力以 handleInterop 传参为准 */
  cfg.gateway = cfg.gateway || {};
  /* §4.1 客户端注册参数：scope 最小必要；PKCE 建议启用（YJ_SSO_PKCE=0 显式关闭） */
  cfg.sso.pkce = cfg.sso.pkce !== undefined ? cfg.sso.pkce : process.env.YJ_SSO_PKCE !== '0';
  cfg.sso.scope = cfg.sso.scope || process.env.YJ_SSO_SCOPE || 'openid profile';
  cfg.learningGateway = Object.assign({
    /* 网关侧预置的调用方 AppKey（部署报告 §6：jy-exam-svc）；旧值 svc-exam 已废弃 */
    appKey: process.env.YJ_LEARNING_APP_KEY || cfg.gateway.appKey || 'jy-exam-svc',
    appSecret: process.env.YJ_LEARNING_APP_SECRET || cfg.gateway.appSecret || '',
    timeoutMs: Number(process.env.YJ_LEARNING_TIMEOUT_MS || 2000),
    cacheTtlMs: Number(process.env.YJ_LEARNING_CACHE_TTL_MS || 60000)
  }, cfg.learningGateway || {});
  cfg.interop = Object.assign({
    internalAllowedClients: (process.env.YJ_INTERNAL_ALLOWED_CLIENTS || '').split(',').map((s) => s.trim()).filter(Boolean)
  }, cfg.interop || {});
  /* 网关配置兜底：server.js 已注入，这里兼容「单独 require interop 做单测」的场景 */
  cfg.gateway.publicBase = cfg.gateway.publicBase || process.env.YJ_GATEWAY_PUBLIC_BASE || '';
  cfg.gateway.appKey = cfg.gateway.appKey || process.env.YJ_GATEWAY_APP_KEY || 'jy-exam-svc';
  cfg.gateway.appSecret = cfg.gateway.appSecret || process.env.YJ_GATEWAY_APP_SECRET || '';
  cfg.gateway.signSecret = cfg.gateway.signSecret || process.env.YJ_GATEWAY_SIGN_SECRET || '';
  cfg.gateway.signSkewSec = Number(cfg.gateway.signSkewSec ?? gw.DEFAULT_SKEW_SEC);
  if (!cfg.learningGateway.appSecret) cfg.learningGateway.appSecret = cfg.gateway.appSecret;
}

module.exports = {
  init,
  handleInterop,
  handleAdminInterop,
  /* 出站 */
  callPlatform,
  completion,
  l2Headers,
  buildL2StringToSign,
  buildCanonicalQuery,
  /* 网关协议（供验收脚本/诊断复用，避免在测试里再实现一遍算法） */
  gw,
  prepareL2: gw.prepareL2,
  mapGatewayResponse: gw.mapGatewayResponse,
  /* 事件与工具 */
  buildEventEnvelope,
  newEventId,
  newCorrelationId,
  ulid,
  ERROR_HTTP,
  PLATFORMS,
  CALLBACK_PATH,
  PREFIX,
  ECHO_SET
};

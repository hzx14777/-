'use strict';
/**
 * 警院 WeChat 五平台 · 统一 API 网关接入适配层（考试平台 exam 侧）
 * ============================================================================
 * 唯一实现来源（本文件是网关协议的「单一事实源」，interop.js / server.js 都引用它，
 * 不允许再各自复制一份签名算法）：
 *
 *   1. 《警院WeChat五平台_统一API网关部署报告》（2026-11-05，网关 8.138.246.181 /
 *      Apache APISIX 3.13.0 / 自研插件 jy-identity、jy-l2-sign、jy-l1-token、jy-gw-error）
 *   2. verify_gateway.py（31 条端到端验收，L2 规范化串与错误码的权威定义）
 *   3. 《考试平台_统一身份与网关接入说明 V1.0》§5.5 可信头防伪造、§6.5 错误码映射、§8.5 L2
 *
 * ── 入站（网关 → 本平台）────────────────────────────────────────────────
 * 网关 jy-identity 在 rewrite 阶段剥离 8 个入站可信头，access 阶段重新注入 7 个可信头
 * 与 X-Internal-Sign：
 *
 *   X-User-Id / X-User-Role / X-Client-Id / X-Token-Exp / X-Request-Id /
 *   X-Auth-Mode / X-Timestamp
 *   X-Internal-Sign = hex( HMAC-SHA256( internalSignSecret, 上述 7 值按此顺序以 \n 连接 ) )
 *
 * 字段缺失以空串占位；顺序固定不可调整。密钥为「每平台独立」的 32 字节随机值，
 * 与 L2 AppSecret 不复用，保存在网关侧 /etc/jingyuan-gateway/secrets.json（600）。
 * 本平台必须校验签名 + ±300 s 时间窗，否则视为绕过网关直连（40303 / FORBIDDEN）。
 *
 * ── 出站（本平台 → 网关 → 其它平台）─────────────────────────────────────
 * L2 服务间签名（jy-l2-sign），5 个头：
 *   X-App-Key / X-Timestamp / X-Nonce / X-Sign-Alg=HMAC-SHA256 / X-Signature
 * 规范化串（verify_gateway.py l2_headers() 逐字对齐，7 行 \n 连接）：
 *
 *   appKey \n timestamp \n nonce \n METHOD \n path \n canonicalQuery \n sha256hex(rawBody)
 *
 * canonicalQuery：parse_qsl(keep_blank_values=True) → 按 (k, v) 升序 → urlencode(quote_plus)。
 * rawBody：实际发送的原始字节（不是重新 JSON.stringify 的对象！），GET 为空字节串。
 * 时间窗 ±300 s，nonce 每次新生成、网关 Redis SET NX EX 600 去重，连接 1 s / 总 2 s、不重试。
 *
 * ── 错误码双层 ──────────────────────────────────────────────────────────
 * 网关数字码只进日志/审计；本平台对外返回字符串业务码，且 HTTP 状态必须成对
 * （严禁 200 + FORBIDDEN）。40300 是网关保留码，业务侧不得占用。
 * ============================================================================
 */
const crypto = require('node:crypto');

/* =======================================================================
 * 0. 常量
 * ===================================================================== */

/** 七个可信头：数组顺序 === 签名串顺序 === 桩服务 identity 回显字段顺序，禁止调整 */
const TRUSTED_FIELDS = Object.freeze([
  { header: 'x-user-id', label: 'X-User-Id', key: 'user_id' },
  { header: 'x-user-role', label: 'X-User-Role', key: 'user_role' },
  { header: 'x-client-id', label: 'X-Client-Id', key: 'client_id' },
  { header: 'x-token-exp', label: 'X-Token-Exp', key: 'token_exp' },
  { header: 'x-request-id', label: 'X-Request-Id', key: 'request_id' },
  { header: 'x-auth-mode', label: 'X-Auth-Mode', key: 'auth_mode' },
  { header: 'x-timestamp', label: 'X-Timestamp', key: 'timestamp' }
]);

/** 入站需要被边缘清除的 8 个头（7 个可信头 + X-Internal-Sign） */
const INBOUND_STRIP_HEADERS = Object.freeze([
  ...TRUSTED_FIELDS.map((f) => f.label), 'X-Internal-Sign'
]);

/** 网关统一数字错误码 → (HTTP, 业务字符串码, 中文说明) */
const GW_ERRORS = Object.freeze({
  0: { http: 200, code: 'OK', message: '成功' },
  40001: { http: 400, code: 'VALIDATION_ERROR', message: '参数校验失败' },
  40002: { http: 400, code: 'VALIDATION_ERROR', message: '参数格式非法' },
  40101: { http: 401, code: 'AUTH_REQUIRED', message: '缺少访问令牌' },
  40102: { http: 401, code: 'AUTH_REQUIRED', message: '令牌格式非法' },
  40103: { http: 401, code: 'AUTH_TOKEN_EXPIRED', message: '令牌已过期' },
  40104: { http: 401, code: 'AUTH_TOKEN_EXPIRED', message: '令牌无效或已吊销' },
  40105: { http: 401, code: 'AUTH_REQUIRED', message: '服务间签名校验失败或签名头缺失' },
  40106: { http: 401, code: 'AUTH_REQUIRED', message: '签名时间戳超出 ±300 s 窗口' },
  40107: { http: 401, code: 'AUTH_REQUIRED', message: 'nonce 重放' },
  40108: { http: 401, code: 'AUTH_REQUIRED', message: '未知 AppKey' },
  40300: { http: 403, code: 'FORBIDDEN', message: '网关默认拒绝：路由未登记（网关保留码）' },
  40301: { http: 403, code: 'FORBIDDEN', message: 'scope 不足' },
  40302: { http: 403, code: 'FORBIDDEN', message: '权限点不足或资源不属于本人' },
  40303: { http: 403, code: 'FORBIDDEN', message: '绕过网关直连（内部签名校验未通过）' },
  40401: { http: 404, code: 'NOT_FOUND', message: '资源不存在' },
  40901: { http: 409, code: 'CONFLICT', message: '资源状态冲突' },
  41300: { http: 413, code: 'PAYLOAD_TOO_LARGE', message: '请求体超过网关限额' },
  42901: { http: 429, code: 'RATE_LIMITED', message: '触发网关限流' },
  50200: { http: 502, code: 'SERVICE_UNAVAILABLE', message: '上游返回错误' },
  50301: { http: 503, code: 'SERVICE_UNAVAILABLE', message: '身份中心自省不可用（fail-closed）' }
});

/** 业务字符串码 → HTTP（§6.5：成对出现，不得 200 + FORBIDDEN） */
const ERROR_HTTP = Object.freeze({
  OK: 200,
  VALIDATION_ERROR: 400,
  AUTH_REQUIRED: 401,
  AUTH_TOKEN_EXPIRED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  BUSINESS_ERROR: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500
});

/** 网关路径白名单（§5.4：必须精确路径，不能用 /auth/* 前缀通配） */
const PUBLIC_PATHS = Object.freeze([
  '/api/v1/exam/health',
  '/api/v1/exam/auth/login',
  '/api/v1/exam/auth/oauth/callback',
  '/api/v1/exam/auth/logout',
  '/api/v1/exam/auth/logged-out'
]);

/** 联调/自检端点：与网关侧 stub_upstream.py 回显体保持兼容；状态端点只读、不泄露密钥 */
const ECHO_PATHS = Object.freeze([
  '/api/v1/exam/ping', '/api/v1/exam/gateway/echo', '/api/v1/exam/gateway/status'
]);

const DEFAULT_SKEW_SEC = 300;
const DEFAULT_CONNECT_TIMEOUT_MS = 1000;
const DEFAULT_TOTAL_TIMEOUT_MS = 2000;

/* =======================================================================
 * 1. 工具
 * ===================================================================== */

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 12);
}

function headerValue(headers, name) {
  const v = headers[name];
  if (v === undefined || v === null) return '';
  return String(Array.isArray(v) ? v[0] : v);
}

function nowSec() { return Math.floor(Date.now() / 1000); }

/** 按 Unicode code point 比较（对齐 Python str 排序，避免 UTF-16 代理对差异） */
function cmpCodePoint(a, b) {
  const A = Array.from(String(a)), B = Array.from(String(b));
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i].codePointAt(0), y = B[i].codePointAt(0);
    if (x !== y) return x < y ? -1 : 1;
  }
  return A.length - B.length;
}

/**
 * Python urllib.parse.quote_plus(s, safe='') 的等价实现。
 * 与 encodeURIComponent 的差异：!'()* 在 Python 侧要百分号编码、空格要变 '+'。
 * 规范化串逐字节敏感，这里必须精确。
 */
function pyQuotePlus(s) {
  const bytes = Buffer.from(String(s), 'utf8');
  let out = '';
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    if ((b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) ||
        (b >= 0x30 && b <= 0x39) || ch === '_' || ch === '.' || ch === '-' || ch === '~') out += ch;
    else if (b === 0x20) out += '+';
    else out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

/* =======================================================================
 * 2. 入站：七可信头解析与 X-Internal-Sign 校验
 * ===================================================================== */

/** 从请求头解析七字段（缺失一律空串占位，绝不 fallback 到客户端其它头） */
function parseIdentity(headers) {
  const identity = {};
  for (const f of TRUSTED_FIELDS) identity[f.key] = headerValue(headers, f.header);
  return identity;
}

/** 规范化串：七字段按固定顺序 \n 连接（字段缺失以空串占位） */
function internalCanonical(identity, fields = TRUSTED_FIELDS) {
  return fields.map((f) => String(identity[f.key] ?? '')).join('\n');
}

function computeInternalSign(identity, secret, fields) {
  return crypto.createHmac('sha256', String(secret))
    .update(internalCanonical(identity, fields), 'utf8')
    .digest('hex');
}

/** 轮换支持：可验签密钥集合 = [current, previous]，旧密钥在重叠期内继续有效 */
function signSecretCandidates(cfg) {
  return [cfg.signSecret, cfg.signSecretPrevious].map((s) => String(s || '').trim()).filter(Boolean);
}

/**
 * 校验 X-Internal-Sign（§5.5）。返回结构化结果，不直接写响应，便于单测。
 * 支持密钥轮换：cfg.signSecret（当前）+ cfg.signSecretPrevious（重叠期旧密钥）任一匹配即通过。
 * @returns {{ok:boolean, reason:string, code:string, http:number, message:string,
 *            skew:number|null, expectedDigest:string, receivedDigest:string}}
 */
function verifyInternalSign(headers, cfg, opts = {}) {
  const candidates = signSecretCandidates(cfg);
  const skew = Number(cfg.signSkewSec ?? DEFAULT_SKEW_SEC);
  const identity = parseIdentity(headers);
  const received = headerValue(headers, 'x-internal-sign');
  const fields = resolveFields(cfg.signFields);
  const base = {
    identity,
    skew: null,
    expectedDigest: '',
    receivedDigest: digest(received),
    reason: '', code: 'OK', http: 200, message: '', ok: true
  };
  if (!candidates.length) {
    return { ...base, ok: false, reason: 'secret_missing', code: 'FORBIDDEN', http: 403,
      message: '服务端未配置 exam 平台内部签名密钥（YJ_SECRETS_FILE 或 YJ_GATEWAY_SIGN_SECRET），已拒绝调用' };
  }
  /* 逐把候选密钥计算期望签名；命中任意一把即通过（轮换重叠期） */
  const expectedByCandidate = candidates.map((s) => computeInternalSign(identity, s, fields));
  base.expectedDigest = digest(expectedByCandidate[0]);
  if (!received) {
    return { ...base, ok: false, reason: 'direct_access', code: 'FORBIDDEN', http: 403,
      message: '缺少 X-Internal-Sign，视为绕过网关直连（40303）' };
  }
  const ts = Number(identity.timestamp);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ...base, ok: false, reason: 'timestamp_missing', code: 'FORBIDDEN', http: 403,
      message: 'X-Timestamp 缺失或非法，无法判定重放窗口' };
  }
  const delta = (opts.nowSec ?? nowSec()) - ts;
  base.skew = delta;
  if (Math.abs(delta) > skew) {
    return { ...base, ok: false, reason: 'timestamp_skew', code: 'FORBIDDEN', http: 403,
      message: `X-Timestamp 超出 ±${skew}s 窗口（偏移 ${delta}s），请校准 NTP` };
  }
  const matched = expectedByCandidate.some((expected) => safeEqual(received, expected));
  if (!matched) {
    return { ...base, ok: false, reason: 'sign_mismatch', code: 'FORBIDDEN', http: 403,
      message: 'X-Internal-Sign 校验失败（40303）' };
  }
  return base;
}

/** 允许通过配置调整字段顺序（联调时若网关侧顺序不同，改配置即可，不动代码） */
function resolveFields(raw) {
  if (!raw) return TRUSTED_FIELDS;
  const names = (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  const fields = names.map((label) => TRUSTED_FIELDS.find((f) => f.label.toLowerCase() === label)).filter(Boolean);
  return fields.length === TRUSTED_FIELDS.length ? fields : TRUSTED_FIELDS;
}

function isPublicPath(pathname) {
  return PUBLIC_PATHS.includes(pathname) || ECHO_PATHS.includes(pathname);
}

function isGatewayPath(pathname) {
  return pathname === '/api/v1/exam' || pathname.startsWith('/api/v1/exam/');
}

/** remoteAddress 是否落在可信网关网段（CIDR 简化实现，仅 IPv4 / 精确 IP） */
function sourceAllowed(remoteAddress, list) {
  if (!list || !list.length) return true;
  const ip = String(remoteAddress || '').replace(/^::ffff:/, '');
  return list.some((entry) => {
    const e = String(entry).trim();
    if (!e) return false;
    if (e === ip) return true;
    if (e.includes('/')) {
      const [net, bits] = e.split('/');
      const mask = Number(bits);
      if (!Number.isFinite(mask) || mask < 0 || mask > 32) return false;
      const toInt = (s) => s.split('.').reduce((acc, part) => ((acc << 8) + (Number(part) || 0)) >>> 0, 0);
      const m = mask === 0 ? 0 : (0xffffffff << (32 - mask)) >>> 0;
      return (toInt(ip) & m) === (toInt(net) & m);
    }
    return false;
  });
}

/**
 * 完整入站判定（server.js 全局网关中间件调用）。
 *
 * 通道优先级：
 *   1) X-Platform-Key 平台密钥直连（联调通道，密钥只在服务端，不强制内部签名）
 *   2) 网关注入七头 + X-Internal-Sign（严格模式必须验签通过）
 *   3) 本地会话（仅宽松模式允许；严格模式下无网关身份一律拒绝）
 *
 * 严格模式由 cfg.verifySign 控制（YJ_GATEWAY_VERIFY_SIGN=1）。
 * 宽松模式用于本机直连联调，启动时会打印醒目告警（§5.5 注意条款）。
 */
function verifyGatewayRequest(req, cfg, opts = {}) {
  const headers = req.headers || {};
  const identity = parseIdentity(headers);
  const pathname = String(opts.pathname || (req.url || '').split('?')[0]).replace(/\/$/, '') || '/';
  const platformKeyOk = !!cfg.platformKey && safeEqual(headerValue(headers, 'x-platform-key'), cfg.platformKey);
  const hasGatewayHeaders = TRUSTED_FIELDS.some((f) => headerValue(headers, f.header) !== '') ||
    headerValue(headers, 'x-internal-sign') !== '';

  const result = {
    ok: true,
    viaGateway: hasGatewayHeaders,
    channel: 'none',
    identity,
    authMode: 'anonymous',
    userId: identity.user_id,
    roles: identity.user_role.split(',').map((s) => s.trim()).filter(Boolean),
    clientId: identity.client_id,
    tokenExp: identity.token_exp,
    requestId: identity.request_id,
    timestamp: identity.timestamp,
    signVerified: false,
    verifyReason: '',
    numericCode: 0,
    code: 'OK',
    http: 200,
    message: '',
    publicPath: isPublicPath(pathname)
  };

  /* ① 平台密钥直连：另一条可信通道，签名不适用 */
  if (platformKeyOk) {
    result.channel = 'platform-key';
    result.authMode = 'platform-key';
    return result;
  }

  /* ② 来源网段校验（与签名双重判断，缺一不可；§5.5） */
  if (hasGatewayHeaders && !sourceAllowed(opts.remoteAddress ?? req.socket?.remoteAddress, cfg.trustedProxies)) {
    Object.assign(result, {
      ok: false, channel: 'rejected', signVerified: false, verifyReason: 'source_not_allowed',
      code: 'FORBIDDEN', http: 403, numericCode: 40303,
      message: '来源地址不在网关可信网段内，已拒绝'
    });
    return result;
  }

  /* ③ 严格模式 / 宽松模式 */
  const strict = !!cfg.verifySign;
  if (hasGatewayHeaders) {
    const v = verifyInternalSign(headers, cfg, { nowSec: opts.nowSec });
    result.signVerified = v.ok;
    result.verifyReason = v.reason;
    if (v.ok) {
      result.channel = 'gateway';
      result.authMode = (identity.auth_mode || 'anonymous').toLowerCase();
    } else if (strict || !signSecretCandidates(cfg).length) {
      /* 有网关头但验签失败：无论哪种模式都拒绝，防止伪造头被当身份使用。
         仅在「宽松 + 完全未配密钥 + 请求本身没有签名字段」时降级为观察模式（下方处理）。 */
      const softObserve = !strict && !signSecretCandidates(cfg).length && v.reason === 'secret_missing';
      if (!softObserve) {
        Object.assign(result, {
          ok: false, channel: 'rejected', code: v.code, http: v.http,
          numericCode: v.reason === 'sign_mismatch' || v.reason === 'direct_access' ? 40303 : 0,
          message: v.message
        });
        return result;
      }
    } else if (!strict) {
      /* 宽松模式 + 已配密钥但验签失败：仍然拒绝（有密钥就必须对得上） */
      Object.assign(result, {
        ok: false, channel: 'rejected', code: v.code, http: v.http, numericCode: 40303,
        message: v.message
      });
      return result;
    }
  }

  if (strict && result.channel !== 'gateway') {
    /* 严格模式：白名单路径允许匿名（网关仍会注入匿名身份头），其余必须经网关 */
    if (!result.publicPath) {
      Object.assign(result, {
        ok: false, channel: 'rejected', code: 'FORBIDDEN', http: 403, numericCode: 40303,
        message: '未检测到有效的网关可信身份，拒绝直连调用'
      });
      return result;
    }
  }

  if (result.channel === 'none') {
    /* 宽松模式：表示「交给本地会话链路处理」，但 gatewayAuth 语义上必须明确「无可信凭证」，
       否则 resolveIdentity 会把一个空身份当成已鉴权，造成越权放行。 */
    result.channel = 'local';
    result.authMode = 'local';
    result.ok = false;
    result.message = '缺少调用凭证：需平台密钥 X-Platform-Key，或经 API 网关调用（七可信头 + X-Internal-Sign）';
  }
  if (!result.ok && result.channel !== 'gateway' && result.channel !== 'platform-key') {
    /* 未被验证的身份一律不得向下游传递（防伪造 X-User-Id / X-User-Role） */
    result.userId = '';
    result.roles = [];
    result.clientId = '';
    result.authMode = result.channel === 'rejected' ? 'rejected' : 'local';
  }
  return result;
}

/**
 * 生成与网关侧 stub_upstream.py 兼容的回显体，
 * 使 verify_gateway.py 的 C4/C5（exam 链路）在真实 BFF 替换桩后仍能通过。
 */
function identityEcho(req, cfg, extra = {}) {
  const headers = req.headers || {};
  const identity = parseIdentity(headers);
  const v = signSecretCandidates(cfg).length ? verifyInternalSign(headers, cfg) : null;
  const url = new URL(req.url || '/', 'http://gateway.local');
  const bodyBytes = Number(extra.body_bytes ?? extra.bodyBytes ?? 0);
  return {
    ...extra,
    platform: cfg.platformCode || 'exam',
    method: req.method || 'GET',
    path: url.pathname,
    sign_valid: v ? v.ok : false,
    identity,
    body_bytes: bodyBytes,
    ts: nowSec()
  };
}

/* =======================================================================
 * 3. 出站：L2 服务间签名
 * ===================================================================== */

/**
 * 规范化 query（对齐 verify_gateway.py）：
 *   parse_qsl(qs, keep_blank_values=True) → sort by (k,v) → urlencode(quote_plus)
 * query 可为对象 / URLSearchParams / 原始 query 字符串（不带 '?'）。
 */
function buildCanonicalQuery(query) {
  if (query === undefined || query === null || query === '') return '';
  let pairs = [];
  if (typeof query === 'string') {
    const sp = new URLSearchParams(query.charAt(0) === '?' ? query.slice(1) : query);
    for (const [k, v] of sp) pairs.push([k, v]);
  } else if (typeof query.entries === 'function' && !Array.isArray(query)) {
    for (const [k, v] of query.entries()) pairs.push([String(k), String(v)]);
  } else if (Array.isArray(query)) {
    pairs = query.map(([k, v]) => [String(k), String(v ?? '')]);
  } else {
    pairs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [String(k), Array.isArray(v) ? String(v.join(',')) : String(v)]);
  }
  pairs.sort((a, b) => cmpCodePoint(a[0], b[0]) || cmpCodePoint(a[1], b[1]));
  return pairs.map(([k, v]) => `${pyQuotePlus(k)}=${pyQuotePlus(v)}`).join('&');
}

/** 对象 → 实际发送的原始字节（与 httpJson 的 JSON.stringify 行为一致；字符串/Buffer 原样） */
function serializeBody(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  return Buffer.from(JSON.stringify(body), 'utf8');
}

/** 七行规范化串（verify_gateway.py l2_headers 逐字对齐） */
function buildL2StringToSign({ appKey, timestamp, nonce, method, path, canonicalQuery = '', rawBody }) {
  const bodyHash = crypto.createHash('sha256').update(rawBody || Buffer.alloc(0)).digest('hex');
  return [
    String(appKey), String(timestamp), String(nonce),
    String(method || 'GET').toUpperCase(), path,
    canonicalQuery, bodyHash
  ].join('\n');
}

/**
 * 生成一次出站调用的 L2 头，**同时返回必须原样发送的 rawBody**。
 * 签名覆盖 rawBody 的字节，调用方绝不能重新序列化，否则 40105。
 */
function prepareL2(appKey, appSecret, { method, path, query, body, timestamp, nonce } = {}) {
  if (!appKey || !appSecret) {
    return { ok: false, code: 'GATEWAY_UNCONFIGURED', message: '未配置 L2 AppKey/AppSecret', headers: {}, rawBody: Buffer.alloc(0) };
  }
  const ts = String(timestamp ?? nowSec());
  const nc = String(nonce ?? crypto.randomUUID());
  const rawBody = serializeBody(body);
  const canonicalQuery = buildCanonicalQuery(query);
  const purePath = String(path || '/').split('?')[0];
  const stringToSign = buildL2StringToSign({ appKey, timestamp: ts, nonce: nc, method, path: purePath, canonicalQuery, rawBody });
  const signature = crypto.createHmac('sha256', String(appSecret)).update(stringToSign, 'utf8').digest('hex');
  return {
    ok: true,
    headers: {
      'X-App-Key': String(appKey),
      'X-Timestamp': ts,
      'X-Nonce': nc,
      'X-Sign-Alg': 'HMAC-SHA256',
      'X-Signature': signature
    },
    rawBody,
    rawBodyHash: crypto.createHash('sha256').update(rawBody).digest('hex'),
    canonicalQuery,
    stringToSign,
    timestamp: ts,
    nonce: nc
  };
}

/** 把网关响应（数字码 / 字符串码 / 非 JSON）统一映射为业务结果 */
function mapGatewayResponse(status, payload) {
  const env = (payload && typeof payload === 'object') ? payload : {};
  const numeric = Number(env.code);
  const known = Number.isFinite(numeric) && Object.prototype.hasOwnProperty.call(GW_ERRORS, numeric) ? GW_ERRORS[numeric] : null;
  if (known) {
    return {
      ok: status >= 200 && status < 300 && numeric === 0,
      http: known.http, code: known.code, message: env.message || known.message,
      numericCode: numeric, requestId: env.requestId || '', raw: env
    };
  }
  if (typeof env.code === 'string' && ERROR_HTTP[env.code]) {
    return {
      ok: status >= 200 && status < 300 && env.code === 'OK',
      http: ERROR_HTTP[env.code], code: env.code, message: env.message || '',
      numericCode: 0, requestId: env.requestId || '', raw: env
    };
  }
  const byStatus = {
    400: ['VALIDATION_ERROR', '请求参数非法'], 401: ['AUTH_REQUIRED', '未授权'],
    403: ['FORBIDDEN', '禁止访问'], 404: ['NOT_FOUND', '资源不存在'],
    409: ['CONFLICT', '状态冲突'], 413: ['PAYLOAD_TOO_LARGE', '请求体超限'],
    429: ['RATE_LIMITED', '触发限流'], 502: ['SERVICE_UNAVAILABLE', '上游返回错误'],
    503: ['SERVICE_UNAVAILABLE', '服务不可用'], 504: ['SERVICE_UNAVAILABLE', '上游超时']
  }[status] || (status >= 500 ? ['SERVICE_UNAVAILABLE', '上游服务异常'] : ['INTERNAL_ERROR', '未预期的网关响应']);
  return {
    ok: status >= 200 && status < 300,
    http: status || 502, code: byStatus[0], message: env.message || byStatus[1],
    numericCode: 0, requestId: env.requestId || '', raw: env
  };
}

/** 供诊断端点输出（不泄露密钥、签名原文，只给摘要与配置状态） */
function describe(cfg) {
  return {
    platformCode: cfg.platformCode || 'exam',
    publicBase: cfg.publicBase || '',
    strict: !!cfg.verifySign,
    signSecretConfigured: signSecretCandidates(cfg).length > 0,
    signSecretDigest: cfg.signSecret ? digest(cfg.signSecret) : '',
    signSecretPreviousConfigured: !!cfg.signSecretPrevious,
    signSecretPreviousDigest: cfg.signSecretPrevious ? digest(cfg.signSecretPrevious) : '',
    l2AppKey: cfg.appKey || '',
    l2AppSecretConfigured: !!cfg.appSecret,
    signSkewSec: Number(cfg.signSkewSec ?? DEFAULT_SKEW_SEC),
    trustedProxies: cfg.trustedProxies || [],
    signFields: resolveFields(cfg.signFields).map((f) => f.label),
    inboundStripHeaders: INBOUND_STRIP_HEADERS,
    timeouts: { connectMs: Number(cfg.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS), totalMs: Number(cfg.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS) },
    publicPaths: PUBLIC_PATHS,
    echoPaths: ECHO_PATHS
  };
}

module.exports = {
  /* 常量 */
  TRUSTED_FIELDS, INBOUND_STRIP_HEADERS, GW_ERRORS, ERROR_HTTP,
  PUBLIC_PATHS, ECHO_PATHS, DEFAULT_SKEW_SEC, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_TOTAL_TIMEOUT_MS,
  /* 入站 */
  parseIdentity, internalCanonical, computeInternalSign, verifyInternalSign,
  verifyGatewayRequest, isGatewayPath, isPublicPath, identityEcho, describe,
  /* 出站 */
  buildCanonicalQuery, serializeBody, buildL2StringToSign, prepareL2, mapGatewayResponse,
  /* 工具 */
  safeEqual, pyQuotePlus, cmpCodePoint, digest, nowSec, sourceAllowed
};

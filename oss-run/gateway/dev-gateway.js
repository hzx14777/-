#!/usr/bin/env node
'use strict';
/**
 * 三平台统一 API 网关 · 本地可运行实现（与 APISIX 配置同源）
 * ============================================================================
 * 存在意义：APISIX 只在生产网关机可用（8.138.246.181，Admin 仅 127.0.0.1:9180）。
 * 本进程按 `routes.json` 复刻同一套路由 / 鉴权 / 限流 / 超时 / 熔断规则，
 * 让三平台联动可以在单机上真实跑通，并且验签算法与 `yj-bff/gateway-adapter.js`
 * 完全同源（直接 require，不复制第二份），避免「本地过了、上线 403」。
 *
 * 实现的规则（与 APISIX 路由一一对应）：
 *   · 路由：精确路径 > 前缀；priority 降序，其次最长前缀；未登记一律 403 / 40300
 *   · 鉴权：none（健康检查/登录）/ l1（Bearer，按用户）/ l2（AppKey + HMAC 七行串 + ±300s + nonce 去重）
 *   · 限流：令牌桶，key = route + (appKey | userId | ip)，超限 429 / 42901 + Retry-After
 *   · 体积：Content-Length 与实际字节双重校验，超限 413 / 41300
 *   · 超时：按路由配置，超时 504 / 50200
 *   · 熔断：同一上游连续 5 次失败 → 打开 15s，期间 503 / 50301
 *   · 可信头：先剥离客户端伪造的 8 个头，再按身份重新注入 7 头 + X-Internal-Sign
 *
 * 启动：
 *   node dev-gateway.js                       # 读 routes.json，默认 18088
 *   GW_PORT=18088 GW_ENV=dev node dev-gateway.js
 * 生产请用 APISIX（见 gen-apisix.js / apply-apisix.js），本进程不要直接暴露公网。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/* 网关协议唯一事实源（七可信头 / 七行规范化串 / 加解密工具） */
const gw = require('../yj-bff/gateway-adapter');
const tokenLib = require('./token');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'routes.json'), 'utf8'));
const PORT = Number(process.env.GW_PORT || (CONFIG.gateway && CONFIG.gateway.listen) || 18088);
const HOST = process.env.GW_HOST || '127.0.0.1'; /* 默认只监听回环：dev 密钥不得暴露到局域网 */
const ENV = String(process.env.GW_ENV || 'dev').toLowerCase();
const IS_DEV = ENV !== 'prod';
const SKEW = Number(process.env.GW_SIGN_SKEW_SEC || CONFIG.gateway.signSkewSec || 300);
const NONCE_TTL = Number(CONFIG.gateway.nonceTtlSec || 600) * 1000;
const BREAKER = CONFIG.gateway.breaker || { failureThreshold: 5, openMs: 15000 };
const TOKEN_SECRET = process.env.GW_TOKEN_SECRET || (IS_DEV ? 'dev-gateway-token-secret' : '');

if (!TOKEN_SECRET) {
  console.error('[GW][FATAL] 生产模式必须配置 GW_TOKEN_SECRET');
  process.exit(1);
}

/* ---------------- 配置解析：密钥只从环境变量取，dev 用占位默认值 ---------------- */
const consumers = new Map();
for (const c of CONFIG.consumers || []) {
  const secret = process.env[c.secretEnv] || (IS_DEV ? c.devSecret : '');
  if (!secret) {
    console.error(`[GW][FATAL] 缺少 ${c.appKey} 的 AppSecret（${c.secretEnv}）`);
    process.exit(1);
  }
  consumers.set(c.appKey, { appKey: c.appKey, platform: c.platform, secret });
}

const platforms = new Map();
for (const [code, p] of Object.entries(CONFIG.platforms || {})) {
  const secret = process.env[p.internalSecretEnv] || (IS_DEV ? p.devInternalSecret : '');
  if (!secret) {
    console.error(`[GW][FATAL] 缺少 ${code} 的平台内部签名密钥（${p.internalSecretEnv}）`);
    process.exit(1);
  }
  platforms.set(code, {
    code,
    upstream: String(process.env[p.upstreamEnv] || p.upstream || '').replace(/\/$/, ''),
    internalSecret: secret
  });
}

/* 路由排序：priority 降序，其次前缀长度降序（精确路由 priority 已显式拉高） */
const routes = (CONFIG.routes || [])
  .map((r, i) => ({ ...r, _order: i }))
  .sort((a, b) => (b.priority || 0) - (a.priority || 0) || prefixLen(b) - prefixLen(a) || a._order - b._order);

function prefixLen(r) {
  const m = r.match || {};
  return (m.prefix || []).reduce((n, p) => Math.max(n, p.length), 0) || (m.exact || []).reduce((n, p) => Math.max(n, p.length), 0);
}

function matchRoute(pathname) {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  for (const r of routes) {
    const m = r.match || {};
    if (Array.isArray(m.exact) && m.exact.includes(p)) return r;
    for (const prefix of m.prefix || []) {
      if (p === prefix || p.startsWith(`${prefix}/`)) return r;
    }
  }
  return null;
}

/* ---------------- 限流：令牌桶 ---------------- */
const buckets = new Map();
function takeToken(key, limit) {
  const count = Math.max(1, Number(limit.count || 1));
  const windowSec = Math.max(0.1, Number(limit.windowSec || 1));
  const capacity = count + Math.max(0, Number(limit.burst || 0));
  const now = Date.now();
  let b = buckets.get(key);
  if (!b) {
    b = { tokens: capacity, at: now };
    buckets.set(key, b);
  }
  const elapsed = (now - b.at) / 1000;
  b.tokens = Math.min(capacity, b.tokens + elapsed * (count / windowSec));
  b.at = now;
  if (b.tokens < 1) {
    return { ok: false, remaining: 0, retryAfter: Math.ceil((1 - b.tokens) / (count / windowSec)) };
  }
  b.tokens -= 1;
  return { ok: true, remaining: Math.floor(b.tokens), retryAfter: 0 };
}

/* ---------------- nonce 去重（防重放） ---------------- */
const nonces = new Map();
function useNonce(appKey, nonce) {
  const key = `${appKey}|${nonce}`;
  const now = Date.now();
  if (nonces.has(key) && nonces.get(key) > now) return false;
  nonces.set(key, now + NONCE_TTL);
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, exp] of nonces) if (exp <= now) nonces.delete(k);
  for (const [k, b] of buckets) if (now - b.at > 600000) buckets.delete(k);
}, 60000).unref?.();

/* ---------------- 熔断 ---------------- */
const breakers = new Map();
function breakerOf(platform) {
  if (!breakers.has(platform)) breakers.set(platform, { failures: 0, openUntil: 0, probes: 0 });
  return breakers.get(platform);
}
const breakerOpen = (st) => st.openUntil > Date.now();
function onUpstreamResult(st, ok) {
  if (ok) {
    st.failures = 0;
    st.openUntil = 0;
    st.probes = 0;
    return;
  }
  st.failures += 1;
  if (st.failures >= Number(BREAKER.failureThreshold || 5)) {
    st.openUntil = Date.now() + Number(BREAKER.openMs || 15000);
    st.probes = 0;
  }
}

/* ---------------- 响应与日志 ---------------- */
const stats = { startedAt: new Date().toISOString(), requests: 0, rejected: 0, rateLimited: 0, upstreamErrors: 0, byRoute: {} };
function sendJson(res, status, obj, extraHeaders) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'X-Request-Id': res.gwRid || ''
  }, extraHeaders || {}));
  res.end(body);
}
function replyError(res, status, numeric, message, extra) {
  stats.rejected += 1;
  sendJson(res, status, Object.assign({ code: numeric, message, requestId: res.gwRid || '' }, extra || {}));
}
function log(line) {
  process.stdout.write(`[GW] ${new Date().toISOString()} ${line}\n`);
}

/* ---------------- 请求体读取（限长） ---------------- */
function readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > maxBytes) {
        aborted = true;
        resolve({ ok: false, code: 'PAYLOAD_TOO_LARGE', size });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!aborted) resolve({ ok: true, body: Buffer.concat(chunks), size }); });
    req.on('error', () => { if (!aborted) resolve({ ok: false, code: 'BODY_ERROR', size }); });
  });
}

/* ---------------- 鉴权 ---------------- */
function header(headers, name) {
  const v = headers[String(name).toLowerCase()];
  if (v === undefined || v === null) return '';
  return String(Array.isArray(v) ? v[0] : v);
}

function authenticate(req, route, bodyBuf, remoteIp) {
  const mode = route.auth || 'none';
  const headers = req.headers;

  if (mode === 'none') {
    return { ok: true, authMode: 'anonymous', uid: '', role: 'anonymous', clientId: 'web', tokenExp: '' };
  }

  if (mode === 'l1') {
    const raw = header(headers, 'authorization').replace(/^Bearer\s+/i, '').trim();
    if (!raw) return { ok: false, status: 401, numeric: 40101, message: '缺少访问令牌' };
    const v = tokenLib.verify(raw, TOKEN_SECRET);
    if (!v.ok) {
      return { ok: false, status: 401, numeric: v.reason === 'expired' ? 40103 : (v.reason === 'bad_signature' ? 40104 : 40102), message: `令牌校验失败：${v.reason}` };
    }
    return { ok: true, authMode: 'user', uid: v.uid, role: v.role, clientId: 'web', tokenExp: String(v.exp) };
  }

  /* l2：AppKey + 七行规范化串 + 时间窗 + nonce */
  const appKey = header(headers, 'x-app-key');
  const ts = header(headers, 'x-timestamp');
  const nonce = header(headers, 'x-nonce');
  const alg = header(headers, 'x-sign-alg');
  const given = header(headers, 'x-signature');
  if (!appKey || !ts || !nonce || !given) {
    return { ok: false, status: 401, numeric: 40105, message: '服务间签名头缺失（需 X-App-Key/X-Timestamp/X-Nonce/X-Signature）' };
  }
  if (alg && alg.toUpperCase() !== 'HMAC-SHA256') {
    return { ok: false, status: 401, numeric: 40105, message: `不支持的签名算法 ${alg}` };
  }
  const consumer = consumers.get(appKey);
  if (!consumer) return { ok: false, status: 401, numeric: 40108, message: `未知 AppKey：${appKey}` };
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > SKEW) {
    return { ok: false, status: 401, numeric: 40106, message: `签名时间戳超出 ±${SKEW}s 窗口` };
  }
  const url = new URL(req.url, 'http://gateway.local');
  const canonicalQuery = gw.buildCanonicalQuery(url.search ? url.search.slice(1) : '');
  const stringToSign = gw.buildL2StringToSign({
    appKey, timestamp: ts, nonce, method: req.method, path: url.pathname, canonicalQuery, rawBody: bodyBuf
  });
  const expect = crypto.createHmac('sha256', consumer.secret).update(stringToSign, 'utf8').digest('hex');
  if (!gw.safeEqual(given, expect)) {
    return { ok: false, status: 401, numeric: 40105, message: '服务间签名校验失败' };
  }
  if (!useNonce(appKey, nonce)) {
    return { ok: false, status: 401, numeric: 40107, message: 'nonce 重放，拒绝处理' };
  }
  return { ok: true, authMode: 'service', uid: '', role: 'service', clientId: appKey, tokenExp: '', consumer };
}

/* ---------------- 注入可信头（先剥离再注入，防伪造） ---------------- */
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
function buildUpstreamHeaders(req, route, auth, requestId) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP_HEADERS.has(key)) continue;
    if (gw.INBOUND_STRIP_HEADERS.some((h) => h.toLowerCase() === key)) continue;
    /* 平台密钥直连通道不得穿过网关，否则等于绕过全部鉴权 */
    if (key === 'x-platform-key') continue;
    /* 服务态调用不携带用户令牌，避免身份二义 */
    if (route.auth === 'l2' && key === 'authorization') continue;
    out[k] = v;
  }
  const ts = String(Math.floor(Date.now() / 1000));
  const identity = {
    user_id: auth.uid || '',
    user_role: auth.role || '',
    client_id: auth.clientId || '',
    token_exp: auth.tokenExp || '',
    request_id: requestId,
    auth_mode: auth.authMode,
    timestamp: ts
  };
  for (const f of gw.TRUSTED_FIELDS) out[f.label] = identity[f.key];
  const p = platforms.get(route.upstream);
  out['X-Internal-Sign'] = gw.computeInternalSign(identity, p.internalSecret);
  return out;
}

/* ---------------- 上游转发 ---------------- */
function proxy(req, res, route, auth, bodyBuf, requestId) {
  const platform = platforms.get(route.upstream);
  if (!platform || !platform.upstream) {
    return replyError(res, 502, 50200, `路由 ${route.id} 的上游未配置`);
  }
  const st = breakerOf(platform.code);
  if (breakerOpen(st)) {
    return replyError(res, 503, 50301, `上游 ${platform.code} 熔断中，请稍后重试`, { retryAfter: Math.ceil((st.openUntil - Date.now()) / 1000) });
  }

  const url = new URL(req.url, 'http://gateway.local');
  const headers = buildUpstreamHeaders(req, route, auth, requestId);
  if (bodyBuf.length) headers['Content-Length'] = bodyBuf.length;
  const timeoutMs = Number(route.timeoutMs || CONFIG.gateway.defaultTimeoutMs || 10000);

  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    const rq = http.request({
      hostname: new URL(platform.upstream).hostname,
      port: new URL(platform.upstream).port || 80,
      path: url.pathname + url.search,
      method: req.method,
      headers,
      timeout: timeoutMs
    }, (rs) => {
      onUpstreamResult(st, rs.statusCode < 500);
      const chunks = [];
      rs.on('data', (c) => chunks.push(c));
      rs.on('end', () => {
        const body = Buffer.concat(chunks);
        const out = Object.assign({}, rs.headers, {
          'X-Request-Id': requestId,
          'X-Gateway-Route': route.id,
          'Content-Length': body.length
        });
        delete out.connection;
        delete out['transfer-encoding'];
        res.writeHead(rs.statusCode, out);
        res.end(body);
        done();
      });
    });
    rq.setTimeout(timeoutMs, () => {
      rq.destroy(new Error('upstream_timeout'));
    });
    rq.on('error', (e) => {
      if (settled) return;
      onUpstreamResult(st, false);
      stats.upstreamErrors += 1;
      if (e.message === 'upstream_timeout') replyError(res, 504, 50200, `上游 ${platform.code} 超时（>${timeoutMs}ms）`);
      else replyError(res, 502, 50200, `上游 ${platform.code} 不可用：${e.message}`);
      done();
    });
    if (bodyBuf.length) rq.write(bodyBuf);
    rq.end();
  });
}

/* ---------------- 主流程 ---------------- */
const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, `http://${req.headers.host || 'gateway.local'}`);
  const route = matchRoute(url.pathname);
  const rid = header(req.headers, 'x-request-id').slice(0, 64) || `req_${crypto.randomBytes(6).toString('hex')}`;
  res.gwRid = rid;
  const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  stats.requests += 1;

  res.on('finish', () => {
    if (!route) return;
    stats.byRoute[route.id] = (stats.byRoute[route.id] || 0) + 1;
    log(`${req.method} ${url.pathname} route=${route.id} status=${res.statusCode} ${Date.now() - started}ms rid=${rid} ip=${remoteIp}`);
  });

  if (!route) {
    return replyError(res, 403, 40300, '网关默认拒绝：路由未登记');
  }

  /* 网关自身端点 */
  if (route.builtin === 'health') {
    return sendJson(res, 200, {
      code: 0, message: 'ok',
      data: { name: CONFIG.gateway.name, env: ENV, uptimeSec: Math.round(process.uptime()), routes: routes.length, platforms: [...platforms.keys()] }
    });
  }
  if (route.builtin === 'deny') {
    return replyError(res, 403, 40300, '网关默认拒绝：路由未登记');
  }

  /* 体积预检（Content-Length 先拦，实际字节复核） */
  const maxBytes = Number(route.maxBodyBytes || CONFIG.gateway.defaultMaxBodyBytes || 2097152);
  const declared = Number(header(req.headers, 'content-length') || 0);
  if (declared && declared > maxBytes) {
    return replyError(res, 413, 41300, `请求体超过路由限额 ${maxBytes} 字节`);
  }
  const read = await readBody(req, maxBytes);
  if (!read.ok) {
    if (read.code === 'PAYLOAD_TOO_LARGE') return replyError(res, 413, 41300, `请求体超过路由限额 ${maxBytes} 字节`);
    return replyError(res, 400, 40001, '请求体读取失败');
  }

  /* 鉴权 */
  const auth = authenticate(req, route, read.body, remoteIp);
  if (!auth.ok) {
    log(`AUTH-DENY route=${route.id} numeric=${auth.numeric} ${auth.message} rid=${rid}`);
    return replyError(res, auth.status, auth.numeric, auth.message);
  }

  /* 路由级调用方授权（越权拒绝）：L2 只允许登记该业务链路的平台调用。
     例：自学平台凭据不得调实训成绩接收路由，避免「一个平台的密钥泄露 = 全网可达」。 */
  if (auth.consumer && Array.isArray(route.allowConsumers) && route.allowConsumers.length
      && !route.allowConsumers.includes(auth.consumer.appKey)) {
    log(`SCOPE-DENY route=${route.id} appKey=${auth.consumer.appKey} allow=${route.allowConsumers.join(',')} rid=${rid}`);
    return replyError(res, 403, 40302, `AppKey ${auth.consumer.appKey} 无权调用路由 ${route.id}`);
  }

  /* 限流 */
  if (route.rateLimit) {
    const subject = route.rateLimit.by === 'appKey' ? (auth.clientId || 'anonymous')
      : route.rateLimit.by === 'user' ? (auth.uid || remoteIp)
        : remoteIp;
    const key = `${route.id}|${subject}`;
    const t = takeToken(key, route.rateLimit);
    if (!t.ok) {
      stats.rateLimited += 1;
      log(`RATE-LIMIT route=${route.id} subject=${subject} rid=${rid}`);
      return replyError(res, 429, 42901, `触发网关限流（${route.rateLimit.count}/${route.rateLimit.windowSec}s）`, { retryAfter: t.retryAfter });
    }
    res.setHeader('X-RateLimit-Remaining', String(t.remaining));
  }

  await proxy(req, res, route, auth, read.body, rid);
});

server.listen(PORT, HOST, () => {
  log(`listening on ${HOST}:${PORT} env=${ENV} routes=${routes.length} consumers=${consumers.size}`);
  if (IS_DEV) log('[WARN] dev 模式使用 routes.json 内置占位密钥，禁止用于生产');
  for (const r of routes) {
    const m = r.match || {};
    const pat = (m.exact || []).join(',') || (m.prefix || []).map((x) => `${x}/*`).join(',');
    log(`route ${r.id.padEnd(26)} auth=${String(r.auth).padEnd(4)} ${r.upstream || '-'} ${pat}`);
  }
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`received ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

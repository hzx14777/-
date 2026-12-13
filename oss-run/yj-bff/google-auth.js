/**
 * Google 账号登录（OAuth 2.0 授权码 + PKCE，OpenID Connect）
 *
 * 只做三件事：拼授权地址、用 code 换 token、验证 ID Token 并取出身份。
 * 会话签发仍由 server.js 完成，本模块不碰平台令牌。
 *
 * 安全要点
 * - PKCE（S256）：即使授权码被截获，没有 code_verifier 也换不到 token。
 * - state + httpOnly Cookie 双校验：阻断登录 CSRF（把受害者会话绑到攻击者账号）。
 * - ID Token 走 JWKS 公钥验签（RS256），并校验 iss/aud/exp/email_verified，
 *   不做「只解 payload 不验签」的假校验。
 * - client_secret 只在服务端使用，永不下发浏览器；前端只拿到一次性回调票据。
 */
const crypto = require('node:crypto');

const GOOGLE = {
  authEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
  issuer: 'https://accounts.google.com'
};

const JWKS_TTL_MS = 60 * 60 * 1000;
let jwksCache = { at: 0, keys: [] };

function b64urlParse(part) {
  return JSON.parse(Buffer.from(String(part), 'base64url').toString('utf8'));
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

async function fetchJson(url, init, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
    const text = await r.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 300) }; }
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/** 是否具备启用条件（缺 clientId/clientSecret 或显式关闭就当作未开通，前端给配置指引而不是死按钮） */
function configured(cfg) {
  return !!(cfg && cfg.enabled !== false && cfg.clientId && cfg.clientSecret);
}

/** 前端可见的配置摘要：不含 secret */
function publicInfo(cfg) {
  const on = configured(cfg);
  const id = String(cfg.clientId || '');
  return {
    enabled: on,
    /* client_id 本身是公开信息（OAuth 规范），只做长度裁剪方便页面展示 */
    clientIdHint: id ? (id.length > 28 ? `${id.slice(0, 16)}…${id.slice(-8)}` : id) : '',
    redirectUri: cfg.redirectUri || '',
    scopes: cfg.scopes,
    issuer: cfg.issuer || GOOGLE.issuer,
    hostedDomain: cfg.hostedDomain || '',
    allowDomains: cfg.allowDomains || [],
    autoProvision: !!cfg.autoProvision,
    defaultRole: cfg.defaultRole || 'student',
    emailMapCount: Object.keys(cfg.emailMap || {}).length
  };
}

function buildAuthUrl(cfg, opts) {
  const { state, redirectUri, codeChallenge, loginHint } = opts || {};
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: cfg.scopes || 'openid email profile',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
    access_type: 'online',
    include_granted_scopes: 'true'
  });
  if (loginHint) q.set('login_hint', loginHint);
  if (cfg.hostedDomain) q.set('hd', cfg.hostedDomain);
  return `${cfg.authEndpoint || GOOGLE.authEndpoint}?${q.toString()}`;
}

/** PKCE：verifier 43~128 字符，challenge = BASE64URL(SHA256(verifier)) */
function createPkce() {
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

async function exchangeCode(cfg, opts) {
  const { code, redirectUri, codeVerifier } = opts || {};
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: redirectUri
  });
  if (codeVerifier) form.set('code_verifier', codeVerifier);
  const r = await fetchJson(cfg.tokenEndpoint || GOOGLE.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  if (r.status !== 200) {
    const detail = (r.body && (r.body.error_description || r.body.error)) || `HTTP ${r.status}`;
    throw fail('TOKEN_EXCHANGE_FAILED', `谷歌令牌交换失败：${detail}`);
  }
  if (!r.body || !r.body.id_token) throw fail('TOKEN_EXCHANGE_FAILED', '谷歌未返回 id_token');
  return r.body;
}

async function getJwks(cfg, force = false) {
  if (!force && jwksCache.keys.length && Date.now() - jwksCache.at < JWKS_TTL_MS) return jwksCache.keys;
  const r = await fetchJson(cfg.jwksUri || GOOGLE.jwksUri, { method: 'GET' });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.keys)) throw fail('JWKS_UNAVAILABLE', '无法获取谷歌公钥（JWKS），请检查网络或代理配置');
  jwksCache = { at: Date.now(), keys: r.body.keys };
  return jwksCache.keys;
}

/**
 * 验证 ID Token：签名 + 声明。
 * @returns {object} payload
 */
async function verifyIdToken(cfg, idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw fail('ID_TOKEN_INVALID', 'ID Token 格式不正确');
  const [h, p, s] = parts;
  let header;
  let payload;
  try {
    header = b64urlParse(h);
    payload = b64urlParse(p);
  } catch {
    throw fail('ID_TOKEN_INVALID', 'ID Token 解析失败');
  }
  if (header.alg !== 'RS256') throw fail('ID_TOKEN_INVALID', `不支持的签名算法 ${header.alg}`);

  /* 联调自建 IdP 时可显式关闭验签（生产禁止），默认一律验 */
  if (cfg.verifySignature !== false) {
    let keys = await getJwks(cfg);
    let jwk = keys.find((k) => k.kid && k.kid === header.kid) || (keys.length === 1 ? keys[0] : null);
    if (!jwk) {
      keys = await getJwks(cfg, true);
      jwk = keys.find((k) => k.kid && k.kid === header.kid) || null;
    }
    if (!jwk) throw fail('ID_TOKEN_INVALID', '找不到匹配的谷歌签名公钥');
    let ok = false;
    try {
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
    } catch {
      ok = false;
    }
    if (!ok) throw fail('ID_TOKEN_INVALID', 'ID Token 签名校验失败');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const issuers = cfg.issuer ? [cfg.issuer] : [GOOGLE.issuer, 'accounts.google.com'];
  if (!issuers.includes(payload.iss)) throw fail('ID_TOKEN_INVALID', `ID Token 签发方不受信任：${payload.iss}`);
  if (payload.aud !== cfg.clientId) throw fail('ID_TOKEN_INVALID', 'ID Token 受众（aud）与客户端 ID 不一致');
  if (!payload.exp || payload.exp + 60 < nowSec) throw fail('ID_TOKEN_INVALID', 'ID Token 已过期');
  if (payload.iat && payload.iat - 300 > nowSec) throw fail('ID_TOKEN_INVALID', 'ID Token 时间戳异常');
  const verified = payload.email_verified === true || payload.email_verified === 'true';
  if (!payload.email || !verified) throw fail('EMAIL_NOT_VERIFIED', '谷歌账号邮箱未验证，无法用于登录');
  return payload;
}

/**
 * 身份映射：谷歌身份 → 本平台账号
 * 优先级：显式邮箱映射 > 域名白名单 + 自动开户
 */
function mapIdentity(cfg, payload) {
  const email = String(payload.email || '').toLowerCase();
  const domain = email.split('@')[1] || '';
  const hd = String(payload.hd || '').toLowerCase();
  const role = cfg.defaultRole || 'student';

  if (cfg.hostedDomain && hd !== String(cfg.hostedDomain).toLowerCase()) {
    throw fail('DOMAIN_NOT_ALLOWED', `仅允许 Workspace 域 ${cfg.hostedDomain} 的账号登录`);
  }
  const map = cfg.emailMap || {};
  const key = Object.keys(map).find((k) => String(k).toLowerCase() === email);
  if (key) return { account: String(map[key]), email, role, mode: 'mapped', payload };

  const allow = (cfg.allowDomains || []).map((d) => String(d).toLowerCase().replace(/^@/, ''));
  if (allow.length && !allow.includes(domain)) {
    throw fail('DOMAIN_NOT_ALLOWED', `邮箱域名 ${domain || '(空)'} 不在允许列表内`);
  }
  if (!cfg.autoProvision) {
    throw fail('NOT_PROVISIONED', `谷歌账号 ${email} 尚未绑定平台账号，请联系管理员分配`);
  }
  return { account: email, email, role, mode: 'auto', payload };
}

module.exports = {
  GOOGLE,
  configured,
  publicInfo,
  buildAuthUrl,
  createPkce,
  exchangeCode,
  verifyIdToken,
  mapIdentity
};

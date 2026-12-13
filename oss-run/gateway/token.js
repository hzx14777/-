'use strict';
/**
 * 网关用户态（L1）令牌的联调实现。
 *
 * 生产由统一身份中心签发 JWT（RS256），网关只做签名验签与 exp 校验；
 * 本文件用于本地/联调环境：HS256 简化令牌，算法与生产保持同一约束——
 *   · 令牌一次性校验，不做服务端会话；
 *   · exp 必填，过期一律 40103；
 *   · 签名覆盖 payload 原文，改一个字节即失效。
 *
 * 格式：dev.<base64url(payload)>.<hex hmac>
 *   payload = {"uid":"u_admin","role":"admin","exp":1762406400}
 */
const crypto = require('node:crypto');

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function sign(payloadB64, secret) {
  return crypto.createHmac('sha256', String(secret)).update(payloadB64, 'utf8').digest('hex');
}

function mint({ uid, role = 'student', ttlSec = 3600, secret, now = Date.now() } = {}) {
  const payload = { uid: String(uid || ''), role: String(role || 'student'), exp: Math.floor(now / 1000) + Number(ttlSec || 3600) };
  const p = b64url(JSON.stringify(payload));
  return `dev.${p}.${sign(p, secret)}`;
}

/**
 * @returns {{ok:boolean, code:string, http:number, uid:string, role:string, exp:number, reason:string}}
 */
function verify(token, secret, opts = {}) {
  const raw = String(token || '').trim();
  const base = { ok: false, code: 'AUTH_REQUIRED', http: 401, uid: '', role: '', exp: 0, reason: '' };
  if (!raw) return { ...base, reason: 'missing' };
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'dev') return { ...base, reason: 'malformed' };
  const [, p, sig] = parts;
  const expect = sign(p, secret);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expect, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ...base, code: 'AUTH_TOKEN_EXPIRED', reason: 'bad_signature' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return { ...base, reason: 'malformed_payload' };
  }
  const now = Math.floor((opts.now || Date.now()) / 1000);
  if (!payload.exp || Number(payload.exp) <= now) {
    return { ...base, code: 'AUTH_TOKEN_EXPIRED', reason: 'expired', uid: String(payload.uid || ''), role: String(payload.role || ''), exp: Number(payload.exp || 0) };
  }
  return { ok: true, code: 'OK', http: 200, uid: String(payload.uid || ''), role: String(payload.role || ''), exp: Number(payload.exp), reason: '' };
}

module.exports = { mint, verify };

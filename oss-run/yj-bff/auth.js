/**
 * 账号口令模块（服务端与运维脚本共用）
 *
 * 存储格式：scrypt$<N>$<r>$<p>$<saltBase64url>$<hashBase64url>
 * - 每个账号独立的 16 字节随机盐，同口令不会产生相同摘要
 * - 校验用 timingSafeEqual 做定长比较，避免按字节泄露
 * - 数据库中不出现任何明文口令，也不保存可逆密文
 */
const crypto = require('node:crypto');

const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 64, saltLen: 16, maxmem: 64 * 1024 * 1024 };
const PREFIX = 'scrypt';
const B64 = 'base64url';

/** 口令策略：长度 ≥ 10，且同时含大写、小写、数字、符号 */
function checkPassword(pwd) {
  const p = String(pwd ?? '');
  if (p.length < 10) return { ok: false, message: '口令至少 10 位' };
  if (p.length > 128) return { ok: false, message: '口令不能超过 128 位' };
  const missing = [];
  if (!/[a-z]/.test(p)) missing.push('小写字母');
  if (!/[A-Z]/.test(p)) missing.push('大写字母');
  if (!/[0-9]/.test(p)) missing.push('数字');
  if (!/[^A-Za-z0-9]/.test(p)) missing.push('符号');
  if (missing.length) return { ok: false, message: `口令需包含${missing.join('、')}` };
  if (/^(?:yj@?2026|password|admin|123456)/i.test(p)) return { ok: false, message: '口令过于简单，请更换' };
  return { ok: true, message: '' };
}

function hashPassword(pwd) {
  const salt = crypto.randomBytes(SCRYPT.saltLen);
  const key = crypto.scryptSync(String(pwd).normalize('NFKC'), salt, SCRYPT.keyLen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem
  });
  return [PREFIX, SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString(B64), key.toString(B64)].join('$');
}

function isHashed(stored) {
  return typeof stored === 'string' && stored.startsWith(`${PREFIX}$`) && stored.split('$').length === 6;
}

function verifyPassword(pwd, stored) {
  if (!isHashed(stored)) return false;
  const [, n, r, p, saltB64, keyB64] = stored.split('$');
  const salt = Buffer.from(saltB64, B64);
  const expected = Buffer.from(keyB64, B64);
  let actual;
  try {
    actual = crypto.scryptSync(String(pwd ?? '').normalize('NFKC'), salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT.maxmem
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** 生成符合策略的随机口令（创建账号时未指定口令则使用，且只展示一次） */
function randomPassword(len = 14) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digit = '23456789';
  const symbol = '@#$%&*+=?';
  const pick = (s) => s[crypto.randomInt(s.length)];
  const base = [pick(upper), pick(lower), pick(digit), pick(symbol)];
  const pool = upper + lower + digit + symbol;
  while (base.length < len) base.push(pick(pool));
  for (let i = base.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [base[i], base[j]] = [base[j], base[i]];
  }
  return base.join('');
}

/** 供审计/界面展示的算法说明（不含任何口令或盐） */
const HASH_INFO = `scrypt N=${SCRYPT.N} r=${SCRYPT.r} p=${SCRYPT.p} keyLen=${SCRYPT.keyLen} 字节，salt ${SCRYPT.saltLen} 字节/账号`;

module.exports = { checkPassword, hashPassword, verifyPassword, isHashed, randomPassword, HASH_INFO };

/**
 * 预置凭据（Quick Login）：让联调/演示账号免输入登录，同时不让口令离开服务端
 *
 * 安全模型
 * --------
 * 1. 口令只存在于账号记录里，且只有 scrypt 加盐哈希（auth.js），本模块不接触明文。
 * 2. 配置文件只保存「账号 + 该账号当前口令哈希的指纹」，用于证明预置凭据绑定的正是
 *    这个账号的当前口令；口令一旦重置，两边哈希不再相等，自动登录立即失效（fail-closed）。
 * 3. 浏览器拿到的是**一次性票据**（随机 32 字节、默认 120 秒、单次使用、绑定 IP+UA+state），
 *    票据只能换授权码，不能换口令，也无法重放；页面上的密码框只是掩码占位符，value 为空。
 * 4. 生产环境用 YJ_QUICK_LOGIN=0 或配置 enabled=false 整体关闭，关闭后认证中心回到纯手工口令。
 *
 * 配置文件：config/quick-login.json（0600，仅服务进程可读，不随前端构建产物发布）
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CONFIG_DIR = path.join(__dirname, 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'quick-login.json');

const TICKET_TTL_MS = Number(process.env.YJ_QUICK_TICKET_TTL_MS || 120000);
const IP_WINDOW_MS = 60 * 1000;
const IP_MAX_PER_WINDOW = 30;
const MAX_PENDING = 200;

/** 未绑定时全部关闭，避免默认开箱即带一个「谁都能进」的管理员后门 */
const DEFAULTS = {
  enabled: false,
  account: '',
  passwordHash: '',
  /** quick = 仅「一键登录」入口自动提交；always = 认证中心页面也自动提交；off = 只预填不自动提交 */
  autoLogin: 'quick',
  /** 非空时只允许这些来源 IP 使用预置凭据（支持 127.0.0.1 / 10. 前缀匹配） */
  ipAllowlist: [],
  /** 页面提示语，可写「演示环境」等说明 */
  note: '',
  boundAt: ''
};

let cached = null;

function normalize(raw) {
  const cfg = Object.assign({}, DEFAULTS, raw || {});
  cfg.enabled = !!cfg.enabled;
  cfg.account = String(cfg.account || '').trim();
  cfg.passwordHash = String(cfg.passwordHash || '');
  cfg.autoLogin = ['quick', 'always', 'off'].includes(cfg.autoLogin) ? cfg.autoLogin : 'quick';
  cfg.ipAllowlist = Array.isArray(cfg.ipAllowlist) ? cfg.ipAllowlist.map((x) => String(x).trim()).filter(Boolean) : [];
  cfg.note = String(cfg.note || '');
  /* 环境变量兜底：容器化部署时可以完全不落配置文件 */
  if (process.env.YJ_QUICK_LOGIN_ACCOUNT) cfg.account = process.env.YJ_QUICK_LOGIN_ACCOUNT.trim();
  if (process.env.YJ_QUICK_LOGIN_HASH) cfg.passwordHash = process.env.YJ_QUICK_LOGIN_HASH.trim();
  if (process.env.YJ_QUICK_LOGIN === '0') cfg.enabled = false;
  if (process.env.YJ_QUICK_LOGIN === '1') cfg.enabled = true;
  if (!cfg.account || !cfg.passwordHash) cfg.enabled = false;
  return cfg;
}

function config() {
  if (cached) return cached;
  let raw = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    raw = {};
  }
  cached = normalize(raw);
  return cached;
}

/** 对外可用状态：只暴露非敏感字段，哈希与票据一律不出服务端 */
function status() {
  const c = config();
  return {
    enabled: c.enabled,
    account: c.enabled ? c.account : '',
    autoLogin: c.autoLogin,
    note: c.note,
    boundAt: c.boundAt || '',
    bound: !!c.passwordHash
  };
}

/** 启动日志用 */
function describe() {
  const c = config();
  if (!c.enabled) return `预置凭据：未启用${c.account ? `（已绑定 ${c.account}，但 enabled=false 或缺少哈希）` : ''}`;
  return `预置凭据：已启用 → ${c.account}（autoLogin=${c.autoLogin}，${c.ipAllowlist.length ? `IP 白名单 ${c.ipAllowlist.join(',')}` : '不限 IP'}）`;
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

/** 哈希等值比较：定长 + 定时安全，避免按字节泄露 */
function sameHash(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || '';
}

function ipAllowed(req) {
  const list = config().ipAllowlist;
  if (!list.length) return true;
  const ip = clientIp(req).replace(/^::ffff:/, '');
  return list.some((rule) => ip === rule || (rule.endsWith('.') && ip.startsWith(rule)));
}

/** 票据与浏览器指纹绑定：换机器、换浏览器、换 state 都不能用 */
function fingerprint(req, state) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 180);
  return crypto.createHash('sha256').update([clientIp(req), ua, String(state || '')].join('|')).digest('hex').slice(0, 32);
}

/** 预置凭据是否仍然有效：账号在用 + 未停用 + 哈希与配置一致（账号锁定策略已下线，不再判断 lockedUntil） */
function bindingValid(user) {
  const c = config();
  if (!c.enabled || !user) return false;
  if (String(user.account) !== c.account) return false;
  if ((user.status || 'active') !== 'active') return false;
  return sameHash(c.passwordHash, user.passwordHash || '');
}

/* ---------------- 票据 ---------------- */
const tickets = new Map();
const ipHits = new Map();

function sweep() {
  const t = Date.now();
  for (const [k, v] of tickets) if (v.exp < t) tickets.delete(k);
  for (const [k, v] of ipHits) if (v.resetAt < t) ipHits.delete(k);
}

function rateLimited(req) {
  const t = Date.now();
  const ip = clientIp(req) || 'unknown';
  const rec = ipHits.get(ip);
  if (!rec || rec.resetAt < t) {
    ipHits.set(ip, { count: 1, resetAt: t + IP_WINDOW_MS });
    return false;
  }
  rec.count += 1;
  return rec.count > IP_MAX_PER_WINDOW;
}

/**
 * 签发一次性票据
 * @returns {{ticket:string, account:string, auto:boolean, ttl:number}|null}
 */
function issueTicket(req, ctx = {}) {
  const c = config();
  if (!c.enabled || !ctx.user || !bindingValid(ctx.user)) return null;
  if (!ipAllowed(req)) return null;
  if (rateLimited(req)) return null;
  sweep();
  if (tickets.size >= MAX_PENDING) return null;
  const ticket = crypto.randomBytes(32).toString('base64url');
  tickets.set(ticket, {
    account: c.account,
    fp: fingerprint(req, ctx.state),
    exp: Date.now() + TICKET_TTL_MS
  });
  return { ticket, account: c.account, ttl: Math.round(TICKET_TTL_MS / 1000) };
}

/**
 * 核销票据（一次性）
 * @returns {{ok:boolean, reason:string, account?:string}}
 */
function consumeTicket(ticket, req, ctx = {}) {
  const key = String(ticket || '');
  if (!key) return { ok: false, reason: 'missing' };
  const rec = tickets.get(key);
  if (!rec) return { ok: false, reason: 'invalid' };
  tickets.delete(key); // 无论成败都作废，防止爆破/重放
  if (rec.exp < Date.now()) return { ok: false, reason: 'expired' };
  if (rec.fp !== fingerprint(req, ctx.state)) return { ok: false, reason: 'fingerprint' };
  if (ctx.account && String(ctx.account) !== rec.account) return { ok: false, reason: 'account' };
  if (!config().enabled) return { ok: false, reason: 'disabled' };
  return { ok: true, reason: 'ok', account: rec.account };
}

const REASON_TEXT = {
  missing: '预置凭据票据缺失，请输入口令登录',
  invalid: '预置凭据票据无效或已被使用，请重新打开认证中心',
  expired: '预置凭据票据已过期，请刷新页面或输入口令登录',
  fingerprint: '预置凭据票据与当前浏览器不匹配，请刷新页面重试',
  account: '票据绑定的账号与当前填写不一致，请清空账号后重试',
  disabled: '预置凭据已停用，请输入口令登录'
};

module.exports = {
  config,
  status,
  describe,
  bindingValid,
  issueTicket,
  consumeTicket,
  clientIp,
  REASON_TEXT,
  CONFIG_FILE
};

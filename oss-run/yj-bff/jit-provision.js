'use strict';
/**
 * 统一身份「首次登录自动建档」（JIT Provisioning）—— 方案 B
 *
 * 背景：平台当前运行在 mock 模式，账号只来自本地 data/db.json；
 * 论坛（统一身份源）注册的新用户没有同步通道，登录一律 401。
 * 本模块让平台在「本地查不到该账号」时，用同一份凭据向统一登录服务核验，
 * 核验通过即按论坛 uid 建档，避免人工逐个开户。
 *
 * 设计约束（逐条对应接入说明与安全要求）：
 *  1. 只做凭证核验，不采集、不落盘明文口令；本模块不打印任何口令片段。
 *  2. uid 只接受 [A-Za-z0-9_-]{1,64}，不生成临时/替代标识（§4.2 禁止脏数据）。
 *  3. 角色白名单 student|teacher|admin；admin 默认降级为 student，
 *     需显式打开 YJ_JIT_ALLOW_ADMIN=1 才按论坛角色下发（防自助注册提权）。
 *  4. 仅对「建档」动作限频（按 IP / 按账号 / 全局每小时），已有用户的口令核验不限频，
 *     避免正常登录被限流误伤。
 *  5. 统一登录服务返回 429（其自身按来源 IP 限流，而本机所有调用共用 127.0.0.1）
 *     时开启熔断，期间不建档也不阻塞既有用户走本地口令兜底。
 *  6. 任何异常都 fail-closed：返回 ok=false，由调用方给出与「密码错误」一致的提示，
 *     避免通过错误文案枚举账号是否存在。
 */

const ROLE_WHITELIST = new Set(['student', 'teacher', 'admin']);
const UID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 滑动窗口限频桶（进程内，单实例部署足够；多实例需换 Redis） */
function createLimiter(now = () => Date.now()) {
  const buckets = new Map();
  return {
    /** @returns {boolean} 是否放行 */
    take(key, limit, windowMs) {
      const t = now();
      let b = buckets.get(key);
      if (!b || b.resetAt <= t) {
        b = { count: 0, resetAt: t + windowMs };
        buckets.set(key, b);
      }
      if (b.count >= limit) return false;
      b.count += 1;
      /* 顺手清理过期桶，避免内存无限增长（键数量与尝试账号数同阶，够用） */
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (v.resetAt <= t) buckets.delete(k);
      }
      return true;
    },
    reset() { buckets.clear(); }
  };
}

/**
 * @param {object} opts
 * @param {string} opts.base        统一登录服务基址，如 http://127.0.0.1:9100/sso
 * @param {string} [opts.platform]  platform 字段，默认 forum（身份源即论坛）
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.allowAdmin]
 * @param {number} [opts.maxPerIp]
 * @param {number} [opts.maxPerAccount]
 * @param {number} [opts.maxPerHour]
 * @param {number} [opts.windowMs]
 * @param {Function} [opts.log]     单行日志函数
 * @param {Function} [opts.now]     注入时钟，便于测试
 * @param {Function} [opts.fetchImpl]
 */
function createJitProvisioner(opts = {}) {
  const base = String(opts.base || '').replace(/\/+$/, '');
  const platform = opts.platform || 'forum';
  const timeoutMs = Number(opts.timeoutMs || 4000);
  const allowAdmin = !!opts.allowAdmin;
  const maxPerIp = Number(opts.maxPerIp || 6);
  const maxPerAccount = Number(opts.maxPerAccount || 3);
  const maxPerHour = Number(opts.maxPerHour || 60);
  const windowMs = Number(opts.windowMs || 10 * 60 * 1000);
  const log = opts.log || (() => {});
  const now = opts.now || (() => Date.now());
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const limiter = createLimiter(now);

  /* 熔断：统一登录服务自身限流或不可达时，短期不再尝试，避免把它的 IP 桶打满 */
  let circuitUntil = 0;
  let circuitReason = '';

  function openCircuit(ms, reason) {
    circuitUntil = now() + ms;
    circuitReason = reason;
    log(`[JIT] circuit open ${ms}ms reason=${reason}`);
  }

  /** 归一化 profile，拒绝可疑字段（不信任上游直接拼 id） */
  function normalize(data, fallbackAccount) {
    const uid = String(data.uid || data.forum_uid || '').trim();
    if (!UID_RE.test(uid)) return { ok: false, reason: 'uid_invalid' };
    const username = String(data.username || fallbackAccount || '').trim();
    if (!UID_RE.test(username)) return { ok: false, reason: 'uid_invalid' };
    let role = String(data.role || 'student').trim().toLowerCase();
    if (!ROLE_WHITELIST.has(role)) role = 'student';
    let downgraded = false;
    if (role === 'admin' && !allowAdmin) {
      role = 'student';
      downgraded = true;
    }
    return {
      ok: true,
      profile: {
        uid,
        username,
        displayName: String(data.display_name || data.displayName || username).trim() || username,
        role,
        downgraded
      }
    };
  }

  /**
   * 向统一登录服务核验一组凭据。
   * @param {{account:string,password:string,ip?:string,purpose?:'provision'|'login'}} args
   *        purpose=provision 时启用建档限频；login 用于已知论坛用户的口令复核
   * @returns {Promise<{ok:boolean, profile?:object, reason:string}>}
   */
  async function verify({ account, password, ip = '', purpose = 'provision' }) {
    if (!base || !fetchImpl) return { ok: false, reason: 'disabled' };
    if (!account || !password) return { ok: false, reason: 'empty' };

    if (now() < circuitUntil) return { ok: false, reason: 'circuit_open' };

    if (purpose === 'provision') {
      if (!limiter.take(`ip:${ip || 'unknown'}`, maxPerIp, windowMs)) {
        log(`[JIT] rate limited by ip=${ip || 'unknown'}`);
        return { ok: false, reason: 'rate_limited' };
      }
      if (!limiter.take(`acct:${account}`, maxPerAccount, windowMs)) {
        log(`[JIT] rate limited by account=${account}`);
        return { ok: false, reason: 'rate_limited' };
      }
      if (!limiter.take('global', maxPerHour, 60 * 60 * 1000)) {
        log('[JIT] hourly cap reached, provisioning paused');
        return { ok: false, reason: 'hourly_cap' };
      }
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let resp;
    let raw;
    try {
      resp = await fetchImpl(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username: account, password, platform }),
        signal: ctrl.signal
      });
      raw = await resp.text();
    } catch (e) {
      /* 网络不通 / 超时：不当作密码错，也不阻塞既有用户（由调用方兜底） */
      openCircuit(60 * 1000, 'unreachable');
      log(`[JIT] identity unreachable: ${e && e.name === 'AbortError' ? 'timeout' : String(e && e.message || e)}`);
      return { ok: false, reason: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch (e) { body = null; }
    const code = body && typeof body.code !== 'undefined' ? Number(body.code) : resp.status;

    if (resp.status === 429 || code === 42900) {
      openCircuit(5 * 60 * 1000, 'upstream_429');
      return { ok: false, reason: 'throttled' };
    }
    if (resp.status >= 500 || code === 50200) {
      openCircuit(60 * 1000, 'upstream_5xx');
      return { ok: false, reason: 'unavailable' };
    }
    if (resp.status !== 200 || code !== 200 || !body || !body.data) {
      return { ok: false, reason: 'invalid_credentials' };
    }
    const n = normalize(body.data, account);
    if (!n.ok) {
      log(`[JIT] reject profile reason=${n.reason} account=${account}`);
      return { ok: false, reason: n.reason };
    }
    if (n.profile.downgraded) {
      log(`[JIT] role admin downgraded to student account=${account} uid=${n.profile.uid}`);
    }
    return n;
  }

  return {
    verify,
    get enabled() { return !!(base && fetchImpl); },
    get circuitOpen() { return now() < circuitUntil; },
    get circuitDetail() { return { open: now() < circuitUntil, reason: circuitReason, until: circuitUntil }; },
    _limiter: limiter,
    _openCircuit: openCircuit
  };
}

module.exports = { createJitProvisioner, createLimiter, ROLE_WHITELIST, UID_RE };

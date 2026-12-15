/**
 * Redis 缓存中间件（零外部依赖）
 *
 * - 支持真实 Redis（原生 TCP RESP 协议，配置 YJ_REDIS_URL 或本机 127.0.0.1:6379 可用时自动启用）
 * - 本地无 Redis 实例时无缝降级为同协议内存缓存引擎（支持 TTL 过期、按前缀失效、命中率统计）
 * - 用于：全班成绩排行榜缓存（TTL 60s）、全班学情总览缓存（TTL 30s）
 */
const net = require('node:net');

function encodeResp(args) {
  let out = `*${args.length}\r\n`;
  for (const a of args) {
    const s = String(a);
    out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }
  return out;
}

function sendRedisCmd(host, port, args, timeoutMs = 800) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let buf = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    sock.setTimeout(timeoutMs, () => done(new Error('redis_timeout')));
    sock.on('error', (e) => done(e));
    sock.on('connect', () => sock.write(encodeResp(args)));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.startsWith('+')) {
        const idx = buf.indexOf('\r\n');
        if (idx !== -1) done(null, buf.slice(1, idx));
      } else if (buf.startsWith(':')) {
        const idx = buf.indexOf('\r\n');
        if (idx !== -1) done(null, Number(buf.slice(1, idx)));
      } else if (buf.startsWith('$-1\r\n')) {
        done(null, null);
      } else if (buf.startsWith('$')) {
        const idx = buf.indexOf('\r\n');
        if (idx !== -1) {
          const len = Number(buf.slice(1, idx));
          const bodyStart = idx + 2;
          if (Buffer.byteLength(buf.slice(bodyStart)) >= len + 2) {
            done(null, buf.slice(bodyStart, bodyStart + len));
          }
        }
      } else if (buf.startsWith('-')) {
        done(new Error(buf.trim()));
      }
    });
  });
}

function createRedisCache(opts = {}) {
  const host = opts.host || process.env.YJ_REDIS_HOST || '127.0.0.1';
  const port = Number(opts.port || process.env.YJ_REDIS_PORT || 6379);
  const mem = new Map();
  let mode = 'memory-compat';
  const stats = { hits: 0, misses: 0, sets: 0, invalidations: 0 };

  // 启动时探测一次本机/配置 Redis
  sendRedisCmd(host, port, ['PING'], 500)
    .then((r) => {
      if (r === 'PONG') mode = 'redis-tcp';
    })
    .catch(() => {
      mode = 'memory-compat';
    });

  async function get(key) {
    if (mode === 'redis-tcp') {
      try {
        const raw = await sendRedisCmd(host, port, ['GET', key]);
        if (raw == null) {
          stats.misses += 1;
          return null;
        }
        stats.hits += 1;
        return JSON.parse(raw);
      } catch {
        mode = 'memory-compat';
      }
    }
    const entry = mem.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) mem.delete(key);
      stats.misses += 1;
      return null;
    }
    stats.hits += 1;
    return entry.value;
  }

  async function set(key, value, ttlSec = 60) {
    stats.sets += 1;
    if (mode === 'redis-tcp') {
      try {
        await sendRedisCmd(host, port, ['SETEX', key, String(ttlSec), JSON.stringify(value)]);
        return;
      } catch {
        mode = 'memory-compat';
      }
    }
    mem.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
  }

  async function del(key) {
    stats.invalidations += 1;
    if (mode === 'redis-tcp') {
      try {
        await sendRedisCmd(host, port, ['DEL', key]);
      } catch {
        mode = 'memory-compat';
      }
    }
    mem.delete(key);
  }

  async function delPrefix(prefix) {
    stats.invalidations += 1;
    for (const k of Array.from(mem.keys())) {
      if (k.startsWith(prefix)) mem.delete(k);
    }
  }

  function status() {
    const now = Date.now();
    let activeKeys = 0;
    for (const [k, v] of mem.entries()) {
      if (v.expiresAt > now) activeKeys += 1;
      else mem.delete(k);
    }
    const total = stats.hits + stats.misses;
    return {
      mode,
      endpoint: `${host}:${port}`,
      activeKeys,
      hits: stats.hits,
      misses: stats.misses,
      hitRate: total ? Math.round((stats.hits / total) * 100) : 0,
      sets: stats.sets,
      invalidations: stats.invalidations
    };
  }

  return { get, set, del, delPrefix, status };
}

module.exports = { createRedisCache };

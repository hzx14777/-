'use strict';
/**
 * 三端实时数据同步中心（服务端权威广播）
 *
 * 链路：任一客户端把数据写入服务端 → 服务端落库/处理 → publish(topic, payload)
 *       → 通过已建立的 SSE 长连接（GET /api/v1/v2/sync/stream）实时推送到对应端（教师/管理员/学生）。
 *
 * 特性：
 * - 角色/用户范围过滤：payload.roles（如 ['teacher','admin']）、payload.userIds（指定用户）；都不传表示广播给全部在线端；
 * - 事件序号 seq 单调递增，最近 maxJournal 条写入 data/sync-journal.json；
 * - 断线重连补发：客户端携带 since=<lastSeq> 重连时，只补发 since 之后且与自己角色匹配的事件；
 * - 心跳保活（默认 15s 发送 ping），客户端断开即清理连接；
 * - 单进程内存广播（当前部署单实例），进程重启后 seq 从日志末尾续号，不会重复下发旧事件。
 */
const fs = require('node:fs');
const path = require('node:path');
const { openSse } = require('./ai-agent/sse');

function createSyncHub({ dataDir, maxJournal = 300, heartbeatMs = 15000 } = {}) {
  const file = path.join(dataDir, 'sync-journal.json');
  const clients = new Set();
  let seq = 0;
  let journal = [];
  let flushTimer = null;

  try {
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && Array.isArray(j.journal)) journal = j.journal.filter((e) => e && typeof e.seq === 'number' && e.topic);
      if (j && typeof j.seq === 'number' && Number.isFinite(j.seq)) seq = j.seq;
      if (journal.length) seq = Math.max(seq, journal[journal.length - 1].seq || 0);
      if (journal.length > maxJournal) journal = journal.slice(-maxJournal);
    }
  } catch {
    /* 日志损坏时重建，不影响服务 */
  }

  function persistNow() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ seq, journal }, null, 2), 'utf8');
    } catch {
      /* 落盘失败不影响实时广播 */
    }
  }

  function schedulePersist() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      persistNow();
    }, 200);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  function rolesOf(me) {
    if (!me) return [];
    return Array.isArray(me.roles) && me.roles.length ? me.roles.slice() : me.role ? [me.role] : [];
  }

  function matches(ev, userId, roles) {
    const hasRoles = Array.isArray(ev.roles) && ev.roles.length > 0;
    const hasUsers = Array.isArray(ev.userIds) && ev.userIds.length > 0;
    if (!hasRoles && !hasUsers) return true;
    if (hasRoles && ev.roles.some((r) => roles.includes(r))) return true;
    if (hasUsers && ev.userIds.includes(userId)) return true;
    return false;
  }

  function okFrame(ev) {
    return { seq: ev.seq, topic: ev.topic, at: ev.at, data: ev.data };
  }

  /**
   * 发布同步事件。
   * publish(topic, { roles?, userIds?, data? }) 或 publish(topic, { roles?, ...data })（未传 data 时其余字段即 data）
   */
  function publish(topic, payload = {}) {
    if (!topic) return null;
    const p = payload && typeof payload === 'object' ? payload : {};
    const roles = Array.isArray(p.roles) && p.roles.length ? p.roles.slice() : undefined;
    const userIds = Array.isArray(p.userIds) && p.userIds.length ? p.userIds.map(String) : undefined;
    let data = p.data;
    if (data === undefined) {
      data = {};
      Object.keys(p).forEach((k) => {
        if (k !== 'roles' && k !== 'userIds') data[k] = p[k];
      });
    }
    const ev = { seq: ++seq, topic, at: new Date().toISOString() };
    if (roles) ev.roles = roles;
    if (userIds) ev.userIds = userIds;
    ev.data = data;
    journal.push(ev);
    if (journal.length > maxJournal) journal = journal.slice(-maxJournal);
    schedulePersist();
    clients.forEach((c) => {
      if (c.sse.isClosed()) {
        clients.delete(c);
        return;
      }
      if (!matches(ev, c.userId, c.roles)) return;
      c.sse.send('sync', okFrame(ev));
    });
    return ev;
  }

  /**
   * 客户端建立同步长连接（SSE）。
   * - 先下发 hello（含当前 seq 与客户端角色）；
   * - since > 0 时补发遗漏事件（仅本角色可见）；
   * - 之后实时接收 sync 事件；每 heartbeatMs 发送 ping 保活。
   */
  function connect(req, res, me, { since = 0, headers = {} } = {}) {
    const sse = openSse(res, headers);
    const userId = me && me.id ? String(me.id) : '';
    const roles = rolesOf(me);
    const client = { userId, roles, sse };
    clients.add(client);
    sse.send('hello', {
      userId,
      role: roles[0] || '',
      roles,
      seq,
      serverTime: new Date().toISOString(),
      online: clients.size
    });

    const from = Number(since) || 0;
    if (from > 0) {
      let count = 0;
      journal.forEach((ev) => {
        if (ev.seq <= from) return;
        if (!matches(ev, userId, roles)) return;
        sse.send('sync', okFrame(ev));
        count += 1;
      });
      sse.send('replayed', { count, seq });
    }

    const timer = setInterval(() => {
      if (sse.isClosed()) return;
      sse.send('ping', { seq, t: Date.now() });
    }, heartbeatMs);
    if (typeof timer.unref === 'function') timer.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(timer);
      clients.delete(client);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('close', cleanup);
    return client;
  }

  function stats() {
    return { seq, online: clients.size, journal: journal.length };
  }

  return { publish, connect, stats };
}

module.exports = { createSyncHub };

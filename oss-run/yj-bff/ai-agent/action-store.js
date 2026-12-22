'use strict';
/**
 * 写操作待确认仓库（human-in-the-loop）
 * - 5 分钟有效（YJ_AI 默认 actionTtlMs=300000），按教师隔离，确认/拒绝幂等
 * - 进程内 Map + 轻量 JSON 落盘（单进程 BFF 部署形态；重启后未确认动作失效，可接受）
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createActionStore({ dataDir, ttlMs = 5 * 60 * 1000, maxEntries = 500 }) {
  const file = path.join(dataDir, 'ai-agent-actions.json');
  let actions = null;

  function load() {
    if (actions) return actions;
    actions = [];
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(parsed)) actions = parsed;
      }
    } catch {
      actions = [];
    }
    prune();
    return actions;
  }

  function persist() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(actions.slice(0, maxEntries), null, 2), 'utf8');
    } catch {
      /* 落盘失败不影响内存执行 */
    }
  }

  function prune() {
    const now = Date.now();
    const before = actions.length;
    actions = actions.filter((a) => {
      const created = new Date(a.createdAt).getTime() || 0;
      if (now - created > 24 * 3600 * 1000) return false;
      if (a.status === 'pending' && a.expiresAt && new Date(a.expiresAt).getTime() <= now) {
        a.status = 'expired';
        return true;
      }
      return true;
    });
    if (actions.length > maxEntries) actions = actions.slice(0, maxEntries);
    return before !== actions.length;
  }

  function view(a) {
    return {
      actionId: a.actionId,
      tool: a.tool,
      label: a.label,
      args: a.args,
      summary: a.summary || a.label,
      description: a.summary || a.label,
      status: a.status,
      createdAt: a.createdAt,
      expiresAt: a.expiresAt,
      traceId: a.traceId || ''
    };
  }

  function create({ teacherId, teacherName, tool, label, args, summary, traceId }) {
    load();
    prune();
    const now = Date.now();
    const action = {
      actionId: `act_${crypto.randomBytes(6).toString('hex')}`,
      teacherId: String(teacherId || ''),
      teacherName: teacherName || '',
      tool,
      label: label || tool,
      args: args || {},
      summary: summary || label || tool,
      status: 'pending',
      traceId: traceId || '',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      consumedAt: '',
      result: null
    };
    actions.unshift(action);
    persist();
    return view(action);
  }

  function find(actionId) {
    load();
    return actions.find((a) => a.actionId === actionId) || null;
  }

  function fail(code, message) {
    return { ok: false, code, message };
  }

  function check(actionId, teacherId) {
    const action = find(actionId);
    if (!action) return { ok: false, code: 'ACTION_NOT_FOUND', message: '该确认操作不存在或已失效，请重新发起对话', httpCode: 404 };
    if (String(action.teacherId) !== String(teacherId)) {
      return { ok: false, code: 'ACTION_FORBIDDEN', message: '无权操作该动作', httpCode: 403 };
    }
    if (action.status === 'consumed') return { ok: false, code: 'ACTION_CONSUMED', message: '该动作已处理，请勿重复确认', httpCode: 409, action };
    if (action.status === 'rejected') return { ok: false, code: 'ACTION_REJECTED', message: '该动作已取消', httpCode: 409, action };
    if (action.status === 'expired' || (action.expiresAt && new Date(action.expiresAt).getTime() <= Date.now())) {
      if (action.status === 'pending') {
        action.status = 'expired';
        persist();
      }
      return { ok: false, code: 'ACTION_EXPIRED', message: '该动作已过期，请重新发起对话', httpCode: 410, action };
    }
    if (action.status !== 'pending') return { ok: false, code: 'ACTION_INVALID', message: '该动作当前不可执行', httpCode: 409, action };
    return { ok: true, action };
  }

  function confirm(actionId, teacherId) {
    const r = check(actionId, teacherId);
    if (!r.ok) return r;
    r.action.status = 'consumed';
    r.action.consumedAt = new Date().toISOString();
    persist();
    return { ok: true, action: r.action };
  }

  function reject(actionId, teacherId) {
    const r = check(actionId, teacherId);
    if (!r.ok) return r;
    r.action.status = 'rejected';
    r.action.consumedAt = new Date().toISOString();
    persist();
    return { ok: true, action: r.action };
  }

  function markDone(actionId, info) {
    const action = find(actionId);
    if (!action) return;
    action.result = { ok: !!(info && info.ok), summary: (info && info.summary) || '', at: new Date().toISOString() };
    persist();
  }

  return { create, get: find, confirm, reject, markDone, view, file };
}

module.exports = { createActionStore };

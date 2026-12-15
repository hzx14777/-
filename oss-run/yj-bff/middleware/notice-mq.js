/**
 * 持久化异步消息队列中间件（用于三端消息通知解耦：异常考试预警 / 错题逾期提醒 / 考后答案下发）
 *
 * 特性：
 * - 发布/订阅主题路由（topic）
 * - 幂等键去重（idempotencyKey）
 * - 失败重试（maxRetries=3）+ 死信队列（dlq）
 * - 队列状态持久化落盘（data/mq-journal.json）
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createNoticeMQ({ dataDir }) {
  const file = path.join(dataDir, 'mq-journal.json');
  const handlers = new Map();
  let state = { pending: [], processed: [], dlq: [], dedupKeys: [] };
  let draining = false;

  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.pending)) state = parsed;
    }
  } catch {
    /* 损坏则重建 */
  }

  function persist() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      if (state.processed.length > 200) state.processed = state.processed.slice(0, 200);
      if (state.dedupKeys.length > 500) state.dedupKeys = state.dedupKeys.slice(-500);
      fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
    } catch {
      /* 忽略写盘错误 */
    }
  }

  function subscribe(topic, fn) {
    handlers.set(topic, fn);
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (state.pending.length > 0) {
        const msg = state.pending.shift();
        const fn = handlers.get(msg.topic);
        if (!fn) {
          state.processed.unshift({ ...msg, status: 'dropped_no_handler', handledAt: new Date().toISOString() });
          continue;
        }
        try {
          await fn(msg.payload, msg);
          state.processed.unshift({ ...msg, status: 'acked', handledAt: new Date().toISOString() });
        } catch (err) {
          msg.attempts = (msg.attempts || 0) + 1;
          msg.lastError = String(err && err.message ? err.message : err);
          if (msg.attempts < 3) {
            state.pending.push(msg);
          } else {
            state.dlq.unshift({ ...msg, status: 'dead_letter', failedAt: new Date().toISOString() });
          }
        }
      }
      persist();
    } finally {
      draining = false;
    }
  }

  function publish(topic, payload, opts = {}) {
    const idempotencyKey = opts.idempotencyKey || '';
    if (idempotencyKey && state.dedupKeys.includes(idempotencyKey)) {
      return { queued: false, duplicate: true };
    }
    const msg = {
      id: `mq_${crypto.randomBytes(4).toString('hex')}`,
      topic,
      payload,
      idempotencyKey,
      attempts: 0,
      enqueuedAt: new Date().toISOString()
    };
    if (idempotencyKey) state.dedupKeys.push(idempotencyKey);
    state.pending.push(msg);
    persist();
    setImmediate(() => drain());
    return { queued: true, id: msg.id };
  }

  function status() {
    return {
      pending: state.pending.length,
      processed: state.processed.length,
      dlq: state.dlq.length,
      topics: Array.from(handlers.keys()),
      recent: state.processed.slice(0, 5).map((x) => ({
        id: x.id,
        topic: x.topic,
        status: x.status,
        handledAt: x.handledAt
      }))
    };
  }

  return { subscribe, publish, drain, status };
}

module.exports = { createNoticeMQ };

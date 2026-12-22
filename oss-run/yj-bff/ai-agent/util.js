'use strict';

function argsSummary(args) {
  try {
    return JSON.stringify(args || {}).slice(0, 200);
  } catch {
    return '{}';
  }
}

/**
 * 给工具执行加超时保护；不取消底层计算，仅保证不长时间阻塞智能体循环。
 */
function withTimeout(fn, ms, message = '执行超时') {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, Math.max(50, Number(ms) || 3000));
    Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

module.exports = { argsSummary, withTimeout };

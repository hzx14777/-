'use strict';
/**
 * SSE 响应辅助：用于教师端 AI 助手的「步骤流 + 最终报告」。
 * 事件格式：event: <name>\ndata: <json>\n\n
 */

function openSse(res, extraHeaders = {}) {
  const rid = res.rid || '';
  res.writeHead(
    200,
    Object.assign(
      {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      },
      rid ? { 'X-Request-Id': rid, 'Access-Control-Expose-Headers': 'X-Request-Id' } : {},
      extraHeaders
    )
  );
  if (typeof res.flushHeaders === 'function') {
    try {
      res.flushHeaders();
    } catch {
      /* 忽略 */
    }
  }

  let closed = false;
  function send(event, data) {
    if (closed || res.writableEnded) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data === undefined ? {} : data)}\n\n`);
      return true;
    } catch {
      closed = true;
      return false;
    }
  }
  function end() {
    if (closed) return;
    closed = true;
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        /* 忽略 */
      }
    }
  }
  res.on('close', () => {
    closed = true;
  });
  return { send, end, isClosed: () => closed || res.writableEnded };
}

module.exports = { openSse };

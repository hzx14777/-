'use strict';
/**
 * AI 智能体运行审计日志（JSONL 追加，5MB 轮转保留 1 份历史）
 * 只记录问题、工具调用摘要、token 用量与耗时；不记录 API Key、不记录工具返回的学员明细原文。
 */
const fs = require('node:fs');
const path = require('node:path');

function createAuditLog({ dataDir, maxBytes = 5 * 1024 * 1024 }) {
  const file = path.join(dataDir, 'ai-agent-audit.jsonl');

  function rotateIfNeeded() {
    try {
      if (!fs.existsSync(file)) return;
      const st = fs.statSync(file);
      if (st.size < maxBytes) return;
      const backup = `${file}.1`;
      try {
        if (fs.existsSync(backup)) fs.unlinkSync(backup);
      } catch {
        /* 忽略 */
      }
      fs.renameSync(file, backup);
    } catch {
      /* 忽略 */
    }
  }

  function append(record) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      rotateIfNeeded();
      const line = JSON.stringify(Object.assign({ ts: new Date().toISOString() }, record || {}));
      fs.appendFileSync(file, `${line}\n`, 'utf8');
    } catch {
      /* 审计落盘失败不影响主流程 */
    }
  }

  return { append, file };
}

module.exports = { createAuditLog };

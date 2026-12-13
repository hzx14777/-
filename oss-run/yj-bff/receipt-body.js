'use strict';
/**
 * 回执封套唯一事实源（修改方案 V1.0 · B3）
 * ============================================================================
 * 自学平台入站回执只认 eventType='exam.progress.ack'，且要求 correlationId 为
 * **被确认事件的 eventId**（不是回执自身 eventId、不是 correlationId 里带的流程号）。
 * 本平台两条接收链路（learning-progress/1.0 与 three-platform/1.0）打的是同一个
 * 对端回执端点，封套必须由同一处构造，避免两条链路字段漂移。
 *
 * 保留 status / reason 两个扁平字段：既有对端实现与回归脚本按它们读取，
 * 新增 eventType / payload 不影响兼容（附录 B 的 422 EVENT_NOT_ALLOWED 只按 eventType 判定）。
 */
const crypto = require('node:crypto');

const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));

/**
 * @param {{eventId:string, correlationId?:string, status?:string, reason?:string,
 *          remoteId?:string, sourcePlatform?:string, at?:string}} o
 * @returns {{eventId:string, eventType:'exam.progress.ack', correlationId:string,
 *            sourcePlatform:string, receivedAt:string,
 *            payload:{status:string, remoteId:string, reason:string}, status:string, reason:string}}
 */
function buildReceiptBody(o = {}) {
  const eventId = str(o.eventId, 64);
  const status = o.status === 'rejected' ? 'rejected' : 'accepted';
  const reason = str(o.reason, 300);
  /* 你方单号：优先业务传入，缺省用事件尾号生成，稳定可重放（同事件重发仍是同一个 remoteId） */
  const remoteId = str(o.remoteId, 64) || `EXAM-${new Date().getUTCFullYear()}-${(eventId || crypto.randomBytes(4).toString('hex')).slice(-8)}`;
  return {
    eventId,
    eventType: 'exam.progress.ack',
    /* B3 硬约束：回执指向被确认的事件，绝不用推送封套里的 correlationId */
    correlationId: str(o.correlationId || eventId, 64),
    sourcePlatform: str(o.sourcePlatform || 'exam', 32),
    receivedAt: o.at || new Date().toISOString(),
    payload: { status, remoteId, reason },
    status,
    reason
  };
}

module.exports = { buildReceiptBody };

#!/usr/bin/env node
'use strict';
/**
 * 实训平台（training）· 联调实体
 * ============================================================================
 * 契约：《考试平台与实训平台对接技术文档》T-01~T-08
 *
 * 职责（与真实实训平台一致）：
 *   · T-08 接收考试平台推送的已生效成绩（dataType=exam.scores / schemaVersion=1.0）
 *   · 幂等：pushId 批次幂等 + scoreId 记录幂等（同版本同内容不重复落库，低版本不回退）
 *   · T-06 处理完成后向考试平台回执 accepted / partial / rejected
 *   · T-04 成绩达标（dualPass）→ 立项 → 以 Idempotency-Key 向考试平台申领准入资格
 *   · T-01 必要时反向拉取成绩单（拉是权威，用于补数对账）
 *   · 不接收题干/答案/解析（成绩单本身不含），不修改考试成绩
 *
 * 独立运行：
 *   PORT=18102 PLATFORM=training PEER_SECRET=peer-demo-secret \
 *   GATEWAY_ENABLED=1 GATEWAY_BASE=http://127.0.0.1:18088 \
 *   GW_INTERNAL_SECRET=dev-training-internal-secret \
 *   GW_APP_KEY=jy-training-svc GW_APP_SECRET=dev-training-app-secret \
 *   DATA_DIR=... node training-platform.js
 */
const C = require('./common');

const PORT = C.cfg.port || 18102;
const PUSH_PATHS = ['/api/v1/training/internal/exam/scores/push', '/api/v1/integration/exam/scores/push'];
const RECEIPT_PATH = '/api/v1/integration/training/receipts';
const SCORES_PATH = '/api/v1/integration/training/scores';
const ADMISSION_PATH = '/api/v1/exam/internal/admissions';
const SCHEMA_VERSION = '1.0';
const DATA_TYPE = 'exam.scores';
const DIRECT_EXAM_BASE = String(process.env.EXAM_BASE || '').replace(/\/$/, '');
const PLATFORM_KEY = process.env.EXAM_PLATFORM_KEY || '';

const seed = () => ({
  batches: {},
  scores: {},
  projects: {},
  admissions: {},
  receipts: [],
  stats: { received: 0, batches: 0, accepted: 0, rejected: 0, conflicts: 0, duplicateBatches: 0 }
});
const DB = C.loadDb(seed);
DB.batches = DB.batches || {};
DB.scores = DB.scores || {};
DB.projects = DB.projects || {};
DB.admissions = DB.admissions || {};
DB.receipts = DB.receipts || [];
const save = () => C.saveDb(DB);

const examBase = () => (C.cfg.gatewayEnabled && C.cfg.gatewayBase ? C.cfg.gatewayBase : DIRECT_EXAM_BASE);

function headersFor({ method, pathname, query = '', body, requestId }) {
  const ts = String(C.nowSec());
  const rid = requestId || C.randomId('req');
  const headers = {
    'X-Client-Id': 'training',
    'X-Auth-Mode': 'service',
    'X-Request-Id': rid,
    'X-Timestamp': ts,
    Accept: 'application/json'
  };
  if (C.cfg.gatewayEnabled) {
    const out = C.signOutbound({ method, pathname, query, body, requestId: rid, timestamp: ts });
    Object.assign(headers, out.headers);
    return { headers, rawBody: out.rawBody, rid };
  }
  if (PLATFORM_KEY) headers['X-Platform-Key'] = PLATFORM_KEY;
  return { headers, rawBody: body === undefined || body === null ? null : Buffer.from(JSON.stringify(body), 'utf8'), rid };
}

async function callExam(method, pathname, { query = '', body, timeoutMs = 5000 } = {}) {
  const base = examBase();
  if (!base) return { status: 0, json: null, raw: '未配置考试平台入口（GATEWAY_BASE / EXAM_BASE）' };
  const h = headersFor({ method, pathname, query, body });
  const url = `${base}${pathname}${query ? `?${query}` : ''}`;
  return C.httpJson(method, url, h.headers, body, timeoutMs, h.rawBody);
}

/* ---------------- 校验与幂等落库 ---------------- */
function normalizeScore(raw, i) {
  const scoreId = C.str(raw.scoreId, 64);
  if (!scoreId) return { error: 'missing_scoreId', index: i };
  const userId = C.str(raw.userId, 64);
  const studentNo = C.str(raw.studentNo, 64);
  if (!userId && !studentNo) return { error: 'missing_user_identity', scoreId };
  const totalScore = Number(raw.totalScore);
  const fullScore = C.num(raw.fullScore, 100) || 100;
  if (!Number.isFinite(totalScore) || totalScore < 0 || totalScore > fullScore) return { error: 'invalid_total_score', scoreId };
  if (raw.answer !== undefined || raw.analysis !== undefined || raw.stem !== undefined) return { error: 'forbidden_exam_content', scoreId };
  return {
    record: {
      scoreId,
      attemptId: C.str(raw.attemptId, 64),
      version: Math.max(1, C.num(raw.version, 1)),
      examId: C.str(raw.examId, 64),
      examTitle: C.str(raw.examTitle, 200),
      courseId: C.str(raw.courseId, 64),
      userId,
      studentNo,
      realName: C.str(raw.realName, 64),
      totalScore: Math.round(totalScore * 10) / 10,
      fullScore,
      totalPassed: !!raw.totalPassed,
      dualPass: !!raw.dualPass,
      level: C.str(raw.level, 20),
      submittedAt: C.str(raw.submittedAt, 40),
      gradedAt: C.str(raw.gradedAt, 40),
      updatedAt: C.str(raw.updatedAt, 40),
      sourcePlatform: C.str(raw.sourcePlatform || 'exam', 32),
      receivedAt: C.nowIso()
    }
  };
}

function ingestBatch(b) {
  const pushId = C.str(b.pushId, 64);
  if (b.dataType !== DATA_TYPE) return { status: 422, code: 'EVENT_NOT_ALLOWED', message: `dataType 必须为 ${DATA_TYPE}` };
  if (!pushId) return { status: 400, code: 'VALIDATION_ERROR', message: '缺少 pushId' };
  if (!Array.isArray(b.scores)) return { status: 400, code: 'VALIDATION_ERROR', message: 'scores 必须为数组' };
  if (C.num(b.count, -1) !== b.scores.length) return { status: 422, code: 'VALIDATION_ERROR', message: `count(${b.count}) 与 scores 长度(${b.scores.length}) 不一致` };

  const prev = DB.batches[pushId];
  const rejected = [];
  const accepted = [];
  DB.stats.received += b.scores.length;
  if (prev) DB.stats.duplicateBatches += 1;

  b.scores.forEach((raw, i) => {
    const n = normalizeScore(raw, i);
    if (n.error) { rejected.push({ scoreId: n.scoreId || '', index: i, reason: n.error }); return; }
    const rec = n.record;
    const old = DB.scores[rec.scoreId];
    if (old) {
      if (rec.version < old.version) { rejected.push({ scoreId: rec.scoreId, reason: 'stale_version' }); return; }
      if (rec.version === old.version) {
        const same = ['totalScore', 'totalPassed', 'dualPass', 'examId', 'userId', 'attemptId', 'level'].every((k) => old[k] === rec[k]);
        if (same) { accepted.push({ scoreId: rec.scoreId, duplicate: true }); return; }
        DB.stats.conflicts += 1;
        rejected.push({ scoreId: rec.scoreId, reason: 'version_conflict' });
        return;
      }
    }
    DB.scores[rec.scoreId] = rec;
    accepted.push({ scoreId: rec.scoreId, duplicate: false });
    /* 成绩达标 → 立项（本地业务），并发起 T-04 准入资格申领 */
    if (rec.dualPass) {
      DB.projects[rec.examId] = DB.projects[rec.examId] || { projectId: `prj_${rec.examId}`, examId: rec.examId, createdAt: C.nowIso(), members: [] };
      if (!DB.projects[rec.examId].members.includes(rec.userId)) DB.projects[rec.examId].members.push(rec.userId);
    }
  });

  DB.stats.accepted += accepted.length;
  DB.stats.rejected += rejected.length;
  const status = rejected.length === 0 ? 'accepted' : (accepted.length ? 'partial' : 'rejected');
  DB.batches[pushId] = {
    pushId,
    schemaVersion: C.str(b.schemaVersion, 16),
    digest: C.sha256(JSON.stringify(b)),
    scoreCount: b.scores.length,
    acceptedCount: accepted.length,
    rejected,
    status,
    attempts: (prev ? prev.attempts : 0) + 1,
    receivedAt: C.nowIso(),
    receiptStatus: prev ? prev.receiptStatus : '',
    receiptAttempts: prev ? prev.receiptAttempts : 0,
    lastReceiptError: prev ? prev.lastReceiptError : '',
    nextReceiptAt: Date.now()
  };
  DB.stats.batches += 1;
  save();
  C.log(`PUSH received ${pushId} count=${b.scores.length} accepted=${accepted.length} rejected=${rejected.length} status=${status}`);
  return { status: 200, code: 'OK', data: { pushId, status, accepted: accepted.length, rejected, duplicateBatch: !!prev } };
}

/* ---------------- T-06 回执 ---------------- */
function pendingReceipts() {
  return Object.values(DB.batches).filter((b) => !b.receiptStatus && Number(b.nextReceiptAt || 0) <= Date.now());
}

async function sendReceipt(batch) {
  const body = {
    pushId: batch.pushId,
    status: batch.status,
    scoreCount: batch.scoreCount,
    acceptedCount: batch.acceptedCount,
    rejected: batch.rejected,
    operatorId: 'training-sim',
    receivedAt: batch.receivedAt
  };
  batch.receiptAttempts = C.num(batch.receiptAttempts, 0) + 1;
  const r = await callExam('POST', RECEIPT_PATH, { body });
  if (r.status >= 200 && r.status < 300 && r.json && r.json.code === 'OK') {
    batch.receiptStatus = 'sent';
    batch.lastReceiptError = '';
    DB.receipts.push({ pushId: batch.pushId, status: batch.status, at: C.nowIso(), examStatus: r.status });
    C.log(`RECEIPT sent ${batch.pushId} status=${batch.status}`);
  } else {
    batch.lastReceiptError = r.status ? `HTTP ${r.status} ${String(r.raw).slice(0, 160)}` : String(r.raw);
    batch.nextReceiptAt = Date.now() + Math.min(60000, 2000 * batch.receiptAttempts);
    C.log(`RECEIPT failed ${batch.pushId} attempt=${batch.receiptAttempts} ${batch.lastReceiptError}`);
  }
  save();
}

/* ---------------- T-04 准入资格申领（成绩达标后联动） ---------------- */
function admissionCandidates() {
  return Object.values(DB.scores).filter((s) =>
    s.dualPass && (!DB.admissions[s.scoreId] || ['pending', 'retry'].includes(DB.admissions[s.scoreId].status)));
}

async function grantAdmission(score) {
  const key = `adm_${score.examId || 'exam'}_${score.userId}_${score.courseId || 'course'}`;
  const state = DB.admissions[score.scoreId] || { status: 'pending', attempts: 0, admissionId: '', error: '' };
  state.attempts += 1;
  const body = {
    userId: score.userId,
    courseId: score.courseId || 'course_2',
    examId: score.examId,
    examTitle: score.examTitle,
    validDays: 365,
    grantReason: `考试成绩达标（${score.totalScore}/${score.fullScore}，${score.level || 'pass'}）`,
    abilityScope: ['practicum']
  };
  const h = headersFor({ method: 'POST', pathname: ADMISSION_PATH, body, requestId: C.randomId('req') });
  h.headers['Idempotency-Key'] = key;
  const r = await C.httpJson('POST', `${examBase()}${ADMISSION_PATH}`, h.headers, body, 5000, h.rawBody);
  if (r.status >= 200 && r.status < 300 && r.json && r.json.code === 'OK') {
    state.status = 'granted';
    state.admissionId = (r.json.data && r.json.data.admissionId) || '';
    state.error = '';
    state.idempotencyKey = key;
    C.log(`ADMISSION granted ${state.admissionId} ${score.userId} via ${key}`);
  } else if (r.status === 409) {
    /* 已有有效资格或并发占位：按「已存在」收敛，不再重试（幂等语义） */
    state.status = 'exists';
    state.error = (r.json && r.json.message) || 'conflict';
    C.log(`ADMISSION exists ${score.userId}: ${state.error}`);
  } else if (r.status >= 400 && r.status < 500) {
    state.status = 'failed';
    state.error = (r.json && r.json.message) || `HTTP ${r.status}`;
    C.log(`ADMISSION rejected ${score.userId}: ${state.error}`);
  } else {
    state.status = 'retry';
    state.error = r.status ? `HTTP ${r.status}` : String(r.raw);
    state.nextAt = Date.now() + Math.min(60000, 2000 * state.attempts);
    C.log(`ADMISSION retry ${score.userId} attempt=${state.attempts} ${state.error}`);
  }
  DB.admissions[score.scoreId] = state;
  save();
}

async function work() {
  for (const b of pendingReceipts()) {
    await sendReceipt(b);
  }
  for (const s of admissionCandidates()) {
    const st = DB.admissions[s.scoreId] || {};
    if (st.nextAt && st.nextAt > Date.now()) continue;
    if (C.num(st.attempts, 0) >= 6) { st.status = 'failed'; st.error = st.error || '超过最大重试次数'; DB.admissions[s.scoreId] = st; save(); continue; }
    await grantAdmission(s);
  }
}
setInterval(() => { work().catch((e) => C.log(`worker error ${e.message}`)); }, 1000).unref?.();

/* ---------------- HTTP ---------------- */
const server = C.createServer(async (req, res, url, p) => {
  const method = req.method;

  if (p.startsWith('/admin/')) {
    if (p === '/admin/access' && method === 'GET') {
      /* 接入自检：只回显「是否配置」，不回显任何密钥值 */
      const probe = C.cfg.gatewayEnabled
        ? await C.httpJson('GET', `${C.cfg.gatewayBase}/__gw/health`, {}, null, 1500)
        : null;
      return C.send(res, 200, C.okBody({
        platform: 'training',
        inbound: {
          gatewayVerify: C.cfg.gatewayEnabled,
          internalSecretSet: !!C.cfg.internalSecret,
          peerSignVerify: !!C.cfg.peerSecret
        },
        outbound: {
          viaGateway: C.cfg.gatewayEnabled,
          gatewayBase: C.cfg.gatewayBase,
          appKey: C.cfg.appKey,
          appSecretSet: !!C.cfg.appSecret,
          l2Ready: !!(C.cfg.appKey && C.cfg.appSecret)
        },
        gateway: C.cfg.gatewayEnabled
          ? { reachable: probe ? probe.status === 200 : false, status: probe ? probe.status : 0 }
          : { reachable: null, note: '直连模式，未探测网关' }
      }));
    }
    if (p === '/admin/state' && method === 'GET') {
      return C.send(res, 200, C.okBody({
        platform: 'training',
        schemaVersion: SCHEMA_VERSION,
        gateway: { enabled: C.cfg.gatewayEnabled, base: C.cfg.gatewayBase },
        stats: DB.stats,
        batches: Object.values(DB.batches).slice(-20),
        scores: Object.values(DB.scores),
        projects: Object.values(DB.projects),
        admissions: Object.values(DB.admissions),
        receipts: DB.receipts.slice(-20)
      }));
    }
    if (p === '/admin/pull' && method === 'POST') {
      const b = await C.readBody(req);
      const userId = C.str(b.json && b.json.userId, 64);
      if (!userId) return C.send(res, 400, C.errBody('VALIDATION_ERROR', '缺少 userId'));
      const query = `userId=${encodeURIComponent(userId)}&limit=5`;
      const r = await callExam('GET', SCORES_PATH, { query });
      if (!(r.status >= 200 && r.status < 300 && r.json && r.json.code === 'OK')) {
        return C.send(res, 502, C.errBody('UPSTREAM_ERROR', `拉取成绩单失败：HTTP ${r.status} ${String(r.raw).slice(0, 160)}`));
      }
      return C.send(res, 200, C.okBody({ total: r.json.data.total, items: r.json.data.items.length, hasMore: r.json.data.hasMore }));
    }
    if (p === '/admin/flush' && method === 'POST') {
      await work();
      return C.send(res, 200, C.okBody({ pendingReceipts: pendingReceipts().length }));
    }
    /* 人工立项：指定用户/考试直接申领准入资格（用于联调与运维补发） */
    if (p === '/admin/grant-admission' && method === 'POST') {
      const b = await C.readBody(req);
      const userId = C.str(b.json && b.json.userId, 64);
      if (!userId) return C.send(res, 400, C.errBody('VALIDATION_ERROR', '缺少 userId'));
      const scoreKey = C.str((b.json && b.json.scoreId) || `sc_${(b.json && b.json.attemptId) || 'manual'}`, 64);
      DB.scores[scoreKey] = DB.scores[scoreKey] || {
        scoreId: scoreKey, attemptId: C.str(b.json.attemptId || 'manual', 64), version: 1,
        examId: C.str(b.json.examId || 'manual', 64), examTitle: C.str(b.json.examTitle || '人工立项', 200),
        courseId: C.str(b.json.courseId || 'course_2', 64), userId, studentNo: '', realName: '',
        totalScore: C.num(b.json.totalScore, 0), fullScore: 100, totalPassed: true, dualPass: true,
        level: C.str(b.json.level || 'pass', 20), submittedAt: C.nowIso(), gradedAt: C.nowIso(),
        updatedAt: C.nowIso(), sourcePlatform: 'manual', receivedAt: C.nowIso()
      };
      await grantAdmission(DB.scores[scoreKey]);
      return C.send(res, 200, C.okBody(DB.admissions[scoreKey] || {}));
    }
    return C.send(res, 404, C.errBody('NOT_FOUND', '未知管理端点'));
  }

  const isPush = PUSH_PATHS.includes(p) && method === 'POST';
  if (!isPush) return C.send(res, 404, C.errBody('NOT_FOUND', '路径未登记'));

  const body = await C.readBody(req);
  if (body.tooLarge) return C.send(res, 413, C.errBody('PAYLOAD_TOO_LARGE', '请求体超限'));
  if (!body.json) return C.send(res, 400, C.errBody('VALIDATION_ERROR', '请求体不是合法 JSON'));

  /* 三层校验：网关注入签名 → 对端层四行签名 → 报文契约 */
  const g = C.verifyGateway(req.headers);
  if (!g.ok) {
    C.log(`REJECT gateway reason=${g.reason}`);
    return C.send(res, 403, C.errBody('FORBIDDEN', `网关签名校验失败：${g.reason}`));
  }
  const v = C.verifyPeer(req.headers, body.raw);
  if (!v.ok) {
    C.log(`REJECT peer-sign reason=${v.reason}`);
    return C.send(res, 401, C.errBody('AUTH_REQUIRED', `对端签名校验失败：${v.reason}`));
  }

  const out = ingestBatch(body.json);
  if (out.status !== 200) return C.send(res, out.status, C.errBody(out.code, out.message));
  return C.send(res, 200, C.okBody(out.data));
});

server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  C.log(`training platform listening on ${PORT} exam=${examBase() || '(未配置)'} gateway=${C.cfg.gatewayEnabled}`);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));

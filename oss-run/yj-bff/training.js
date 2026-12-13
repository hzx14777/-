/**
 * 实训平台对接模块（预留接口的领域实现）
 *
 * 职责边界（重要，改动前先读）：
 *   本模块只负责「考试成绩类业务数据的对外表达与对账」——
 *     · 把平台内部的 attempt / paper / exam / admission 组装成稳定的对外成绩单（schema v1）
 *     · 按实训平台的需要提供游标分页查询、准入资格查询
 *     · 组装出站推送报文、计算签名串（具体投递动作在 server.js 的 dispatchTrainingPush）
 *     · 接收实训平台回执、接收实训侧成绩（只落库，不参与考试判定）
 *   本模块不负责：
 *     · 鉴权（由 server.js 的 gatewayAuth 统一处理，平台密钥 / 网关注入头 + X-Internal-Sign）
 *     · 业务判定（是否是本平台学生、是否双达标，一律以 DB 中的既有结论为准，这里不重算）
 *     · 题目内容与标准答案（成绩单刻意不返回题干、选项、答案、解析）
 *
 * 数据集合（随 data/db.json 持久化，normalize() 自动补齐）：
 *   trainingPushLogs       成绩出站推送流水（批次、状态、重试次数、失败原因）
 *   trainingReceipts       实训平台回执（按 pushId 覆盖式留存，用于对账）
 *   trainingPracticumScores 实训侧成绩（实训平台上报，只读消费，不参与考试判定）
 *
 * 扩展点统一用 `TODO(实训对接)` 标注，配置项见 yj-bff/config.example.json 与 docs/training-integration.md。
 */
const crypto = require('node:crypto');
const { uid } = require('./engine');

/** 对外成绩单结构版本：字段增删必须升版本，且保证旧版本字段至少保留一个大版本周期 */
const SCHEMA_VERSION = '1.0';
const DATA_TYPE = 'exam.scores';
/** 单页上限：与网关节流、实训平台批量落库能力对齐；超过按 VALIDATION_ERROR 处理 */
const MAX_PAGE = 200;
const MAX_PRACTICUM_BATCH = 500;
const DEFAULT_SOURCE = 'training';

/* ---------------- 初始化 ---------------- */
function normalize(db) {
  db.trainingPushLogs = db.trainingPushLogs || [];
  db.trainingReceipts = db.trainingReceipts || [];
  db.trainingPracticumScores = db.trainingPracticumScores || [];
  return db;
}

/* ---------------- 小工具（与 server.js / learning.js 同口径） ---------------- */
const now = () => new Date();
const iso = (d = now()) => {
  const dt = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}+08:00`;
};
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const round1 = (v) => Math.round(num(v) * 10) / 10;
const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));
const arr = (v) => (Array.isArray(v) ? v : []);
const sha256 = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v || '')).digest('hex');

/** 成绩单对外主键：由 attemptId 稳定派生，保证重复推送/重复查询幂等 */
const scoreIdOf = (attemptId) => `sc_${str(attemptId, 64)}`;

/* ---------------- 身份解析 ---------------- */
/**
 * 按 userId / studentNo / account 任一解析本平台用户。
 * 实训平台可能只掌握学号，因此三路都认；解析不到由调用方返回 NOT_FOUND。
 */
function resolveUser(db, { userId, studentNo } = {}) {
  const key = str(userId || studentNo, 64);
  if (!key) return null;
  return (db.users || []).find((u) => u.id === key || u.studentNo === key || u.account === key) || null;
}

/* ---------------- 成绩单组装（对外契约的唯一出口） ---------------- */
/**
 * 组装单条成绩单。
 * 字段变更只改这里，路由层不再拼装任何成绩字段，避免多处口径漂移。
 * @param {object} db
 * @param {object} attempt 必须 status === 'graded'
 * @param {{detail?:boolean}} opts detail=true 时附带逐题得分（不含题干 / 答案 / 解析）
 */
function buildScoreRecord(db, attempt, opts = {}) {
  const exam = (db.exams || []).find((e) => e.id === attempt.examId) || {};
  const paper = (db.papers || []).find((p) => p.id === attempt.paperId) || {};
  const user = (db.users || []).find((u) => u.id === attempt.userId) || {};
  const course = (db.courses || []).find((c) => c.id === exam.courseId) || {};
  const admission = (db.admissions || []).find((a) => a.attemptId === attempt.id) || null;

  const fullScore = round1(num(paper.totalScore, 100));
  const passRate = num(paper.passRate, 0.7);

  const record = {
    /* —— 标识 —— */
    schemaVersion: SCHEMA_VERSION,
    scoreId: scoreIdOf(attempt.id),
    attemptId: attempt.id,
    /* 成绩版本：平台当前不提供改分后重新发布，恒为 1；
       TODO(实训对接) 若后续接入成绩复核/改分，按 attempt.scoreVersion 递增，外部据此判断是否需要覆盖 */
    version: Math.max(1, num(attempt.scoreVersion, 1)),

    /* —— 考试维度 —— */
    examId: exam.id || attempt.examId || '',
    examTitle: exam.title || '',
    examType: exam.type || '',
    courseId: course.id || exam.courseId || '',
    courseName: course.name || '',

    /* —— 学生维度 —— */
    userId: user.id || attempt.userId || '',
    studentNo: user.studentNo || (user.role === 'student' ? user.account : '') || '',
    realName: user.name || '',
    organizationId: user.organizationId || '',
    classId: user.classId || '',

    /* —— 分数 —— */
    fullScore,
    passLine: round1(fullScore * passRate),
    passRate,
    totalScore: round1(attempt.totalScore),
    objectiveScore: round1(attempt.objectiveScore),
    essayScore: round1(attempt.essayScore),
    totalPassed: !!attempt.totalPassed,
    dualPass: !!attempt.dualPass,
    level: attempt.level || 'none',
    gradeStatus: attempt.status,
    failType: attempt.failType || '',
    failReason: attempt.failReason || '',
    groups: arr(attempt.groups).map((g) => ({
      id: g.id, name: g.name, weight: num(g.weight), threshold: num(g.threshold),
      full: round1(g.full), score: round1(g.score), rate: num(g.rate), passed: !!g.passed
    })),
    abilityScope: arr(exam.abilityScope).map((x) => str(x, 40)),

    /* —— 时间（统一东八区 ISO 8601） —— */
    submittedAt: attempt.submittedAt || attempt.startedAt || '',
    gradedAt: attempt.gradedAt || attempt.submittedAt || '',
    updatedAt: attempt.updatedAt || attempt.submittedAt || '',

    /* —— 准入资格（实训平台立项判断用；无资格时为 null） —— */
    admission: admission ? {
      admissionId: admission.id,
      status: admission.status,
      level: admission.level || '',
      issuedAt: admission.issuedAt || '',
      expireAt: admission.expireAt || ''
    } : null,

    sourcePlatform: 'exam'
  };

  if (opts.detail) {
    /* 逐题得分：只暴露「答对与否 + 得分」，不返回 answer / analysis / snapshot，防止试题外泄。
       TODO(实训对接) 若实训平台需要知识点维度诊断，只允许追加 kp 维度聚合结果，不追加原始答案。 */
    record.details = arr(attempt.details).map((d) => ({
      qid: d.qid, type: d.type, group: d.group,
      score: round1(d.score), awarded: round1(d.awarded),
      correct: d.correct, level: d.level
    }));
  }
  return record;
}

/* ---------------- 游标分页 ---------------- */
const encodeCursor = (rec) => Buffer.from(JSON.stringify({ t: rec.submittedAt || rec.gradedAt || '', id: rec.attemptId })).toString('base64url');
function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const o = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!o || typeof o.t !== 'string') return null;
    return { t: o.t, id: str(o.id, 64) };
  } catch {
    return null;
  }
}
/** 按 (submittedAt, attemptId) 倒序比较，游标之后的记录才返回 */
function afterCursor(rec, cur) {
  const t = rec.submittedAt || '';
  if (!cur) return true;
  if (t < cur.t) return true;
  if (t > cur.t) return false;
  return String(rec.attemptId) < String(cur.id);
}

/**
 * 查询成绩单。
 * @param {object} db
 * @param {object} q userId / studentNo / examId / courseId / passed / updatedAfter / submittedFrom / submittedTo / cursor / limit / detail
 * @returns {{items:any[],nextCursor:string|null,hasMore:boolean,total:number,generatedAt:string}}
 */
function queryScores(db, q = {}) {
  const user = q.userId || q.studentNo ? resolveUser(db, q) : null;
  const limit = Math.min(MAX_PAGE, Math.max(1, num(q.limit, 50)));
  const cur = decodeCursor(q.cursor);
  const updatedAfter = q.updatedAfter ? str(q.updatedAfter, 40) : '';

  let list = (db.attempts || [])
    .filter((a) => a.status === 'graded')
    .map((a) => buildScoreRecord(db, a, { detail: !!q.detail }));

  if (q.userId || q.studentNo) {
    /* 显式按人查询时，解析不到用户直接返回空集，避免把全量成绩当兜底 */
    if (!user) return { items: [], nextCursor: null, hasMore: false, total: 0, generatedAt: iso() };
    list = list.filter((r) => r.userId === user.id);
  }
  if (q.examId) list = list.filter((r) => r.examId === str(q.examId, 64));
  if (q.courseId) list = list.filter((r) => r.courseId === str(q.courseId, 64));
  if (q.passed === true || q.passed === 'true' || q.passed === '1') list = list.filter((r) => r.dualPass);
  if (q.passed === false || q.passed === 'false' || q.passed === '0') list = list.filter((r) => !r.dualPass);
  if (updatedAfter) list = list.filter((r) => (r.updatedAt || '') > updatedAfter);
  if (q.submittedFrom) list = list.filter((r) => (r.submittedAt || '') >= str(q.submittedFrom, 40));
  if (q.submittedTo) list = list.filter((r) => (r.submittedAt || '') <= str(q.submittedTo, 40));

  list.sort((a, b) => (a.submittedAt === b.submittedAt
    ? String(b.attemptId).localeCompare(String(a.attemptId))
    : String(b.submittedAt).localeCompare(String(a.submittedAt))));

  const total = list.length;
  const rest = list.filter((r) => afterCursor(r, cur));
  const items = rest.slice(0, limit);
  const hasMore = rest.length > items.length;
  return {
    items,
    nextCursor: hasMore && items.length ? encodeCursor(items[items.length - 1]) : null,
    hasMore,
    total,
    generatedAt: iso()
  };
}

/** 准入资格清单：供实训平台判断「该生可否进入某项目」，与成绩单中的 admission 字段同源 */
function listAdmissions(db, user) {
  return (db.admissions || [])
    .filter((a) => a.userId === user.id)
    .map((a) => ({
      admissionId: a.id,
      examId: a.examId,
      examTitle: a.examTitle || '',
      attemptId: a.attemptId || '',
      score: round1(a.score),
      level: a.level || '',
      status: a.status,
      abilityScope: arr(a.abilityScope).map((x) => str(x, 40)),
      issuedAt: a.issuedAt || '',
      expireAt: a.expireAt || '',
      revokedReason: a.revokedReason || ''
    }));
}

/* ---------------- 出站：报文与签名 ---------------- */
/**
 * 组装推送给实训平台的数据报文。
 * 与「跨平台事件」信封（§11.3）刻意区分：成绩是数据面同步，不是业务事件，
 * 因此用 dataType + pushId，不复用 eventId/eventType，避免污染事件清单。
 */
function buildPushPayload(records, meta = {}) {
  const pushId = meta.pushId || uid('tp');
  const body = {
    dataType: DATA_TYPE,
    schemaVersion: SCHEMA_VERSION,
    sourcePlatform: 'exam',
    pushId,
    generatedAt: iso(),
    count: records.length,
    scores: records
  };
  return { pushId, body, digest: sha256(body) };
}

/**
 * 出站签名串（占位算法，必须与网关/实训平台侧确认后固化）。
 * canonical = METHOD \n PATH \n X-Request-Id \n X-Timestamp \n sha256(body)
 * 头：X-Internal-Sign: hmac-sha256 <hex>
 * TODO(实训对接) 若对方网关要求「平台密钥 + 时间戳防重放」而非 HMAC，只需替换本函数，不改调用点。
 */
function signOutbound({ method, path, requestId, timestamp, body, secret }) {
  const canonical = [String(method || 'POST').toUpperCase(), path, requestId, timestamp, sha256(body)].join('\n');
  const hex = crypto.createHmac('sha256', String(secret || '')).update(canonical).digest('hex');
  return `hmac-sha256 ${hex}`;
}

/* ---------------- 入站：回执 ---------------- */
/**
 * 实训平台回执（对账）：按 pushId 覆盖式记录最近一次回执状态。
 * status: accepted / partial / rejected
 */
function applyReceipt(db, b, ctx = {}) {
  const pushId = str(b.pushId, 64);
  if (!pushId) return { error: 'missing_push_id', detail: '缺少 pushId' };
  const status = str(b.status, 20).toLowerCase();
  if (!['accepted', 'partial', 'rejected'].includes(status)) {
    return { error: 'invalid_status', detail: 'status 仅支持 accepted / partial / rejected' };
  }
  const rejected = arr(b.rejected).slice(0, 500).map((x) => ({
    scoreId: str(x.scoreId, 64), reason: str(x.reason || x.message, 200)
  }));
  const rec = {
    receiptId: `trc_${pushId}`,
    pushId,
    status,
    scoreCount: num(b.scoreCount, 0),
    acceptedCount: num(b.acceptedCount, status === 'accepted' ? num(b.scoreCount, 0) : 0),
    rejected,
    message: str(b.message, 500),
    sourcePlatform: str(b.sourcePlatform || DEFAULT_SOURCE, 32),
    authMode: ctx.authMode || '',
    gatewayUserId: ctx.userId || '',
    requestId: ctx.requestId || '',
    receivedAt: iso()
  };
  const idx = db.trainingReceipts.findIndex((x) => x.pushId === pushId);
  if (idx >= 0) db.trainingReceipts[idx] = rec;
  else db.trainingReceipts.unshift(rec);
  if (db.trainingReceipts.length > 500) db.trainingReceipts = db.trainingReceipts.slice(0, 500);

  /* 回执是推送批次的终态，直接回写流水，避免运维在两张表之间对照 */
  const log = db.trainingPushLogs.find((x) => x.pushId === pushId);
  if (log) {
    log.receiptStatus = status;
    log.receiptAt = rec.receivedAt;
    log.status = status === 'rejected' ? 'rejected' : 'acknowledged';
    log.lastAt = rec.receivedAt;
  }
  return { receipt: rec, pushLog: log || null };
}

/* ---------------- 入站：实训成绩 ---------------- */
/**
 * 实训平台上报实训成绩。
 * 只落库、供后续综合画像/学情看板消费；不参与考试成绩判定，也不写回 attempt/admission。
 * 幂等键：sourcePlatform + externalId（同一项目同一学生的一次实训只保留一条，重复上报覆盖）。
 */
function ingestPracticumScores(db, b = {}) {
  const items = arr(b.items || b.records).slice(0, MAX_PRACTICUM_BATCH);
  const single = !items.length && (b.externalId || b.projectId);
  const list = single ? [b] : items;
  const sourcePlatform = str(b.sourcePlatform || DEFAULT_SOURCE, 32);
  const accepted = [];
  const skipped = [];

  list.forEach((raw, i) => {
    const externalId = str(raw.externalId || raw.recordId, 64);
    if (!externalId) { skipped.push({ index: i, reason: 'missing_external_id' }); return; }
    const user = resolveUser(db, { userId: raw.userId, studentNo: raw.studentNo });
    if (!user) { skipped.push({ index: i, externalId, reason: 'user_not_found' }); return; }
    const score = num(raw.score, NaN);
    if (!Number.isFinite(score)) { skipped.push({ index: i, externalId, reason: 'invalid_score' }); return; }

    const fullScore = round1(num(raw.fullScore, 100)) || 100;
    const rec = {
      id: `tps_${sourcePlatform}_${externalId}`,
      externalId,
      userId: user.id,
      studentNo: user.studentNo || '',
      realName: user.name || '',
      sourcePlatform,
      projectId: str(raw.projectId || raw.courseId, 64),
      projectName: str(raw.projectName || raw.courseName, 120),
      taskId: str(raw.taskId, 64),
      score: round1(score),
      fullScore,
      rate: round1((score / fullScore) * 100) / 100,
      level: str(raw.level, 20),
      status: str(raw.status || 'graded', 20),
      abilityScope: arr(raw.abilityScope).map((x) => str(x, 40)),
      gradedAt: str(raw.gradedAt, 40),
      remark: str(raw.remark, 500),
      createdAt: iso(),
      updatedAt: iso(),
      createdBy: 'system',
      updatedBy: 'system'
    };
    const idx = db.trainingPracticumScores.findIndex((x) => x.id === rec.id);
    if (idx >= 0) {
      rec.createdAt = db.trainingPracticumScores[idx].createdAt || rec.createdAt;
      db.trainingPracticumScores[idx] = rec;
    } else {
      db.trainingPracticumScores.unshift(rec);
    }
    accepted.push(rec);
  });

  if (db.trainingPracticumScores.length > 2000) db.trainingPracticumScores = db.trainingPracticumScores.slice(0, 2000);
  return { accepted: accepted.length, skipped, items: accepted, sourcePlatform };
}

module.exports = {
  SCHEMA_VERSION, DATA_TYPE, MAX_PAGE, MAX_PRACTICUM_BATCH,
  normalize, resolveUser, scoreIdOf, buildScoreRecord,
  queryScores, listAdmissions,
  buildPushPayload, signOutbound,
  applyReceipt, ingestPracticumScores,
  encodeCursor, decodeCursor
};

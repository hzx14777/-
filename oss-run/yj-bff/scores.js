/**
 * 成绩中心（教师端）领域模块
 *
 * 定位：给教师看「考完之后到底考成什么样」，并从这里把成绩推给实训平台。
 *
 * 数据来源（唯一事实来源，不另建成绩表）：
 *   成绩 = attempts(status='graded') + papers（满分/及格线/分组）+ exams（考试信息）+ users（考生信息）
 *        + admissions（准入资格）
 *   对外字段一律经 training.buildScoreRecord() 组装，保证「页面看到的成绩」与「推给实训平台的成绩」
 *   是同一套口径，不存在两处各算一遍的问题。
 *
 * 本模块只做读模型组装与统计，不写盘、不写审计、不发请求（推送由 server.js 的 runTrainingPush 负责）。
 */
const training = require('./training');

const MAX_PAGE = 100;
const LEVEL_TEXT = { excellent: '优秀', qualified: '合格', none: '未达标' };

/* ---------------- 小工具 ---------------- */
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const round1 = (v) => Math.round(num(v) * 10) / 10;
const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));

/**
 * 每条答卷最近一次推送状态：流水按倒序保存，先命中即最新。
 * 用于在成绩列表上直接显示「这份成绩有没有同步到实训平台」，避免教师去翻日志。
 */
function pushStatusMap(db) {
  const map = new Map();
  (db.trainingPushLogs || []).forEach((log) => {
    (log.attemptIds || []).forEach((id) => {
      if (map.has(id)) return;
      map.set(id, {
        pushId: log.pushId,
        status: log.status,
        receiptStatus: log.receiptStatus || '',
        at: log.lastAt || log.receiptAt || log.createdAt || '',
        lastError: log.lastError || ''
      });
    });
  });
  return map;
}

/* ---------------- 行组装 ---------------- */
/**
 * 单行成绩：在对外成绩单基础上补教师端才需要的展示字段。
 * 新增展示字段只加在这里；对 gateway / 实训平台输出的字段仍由 training.buildScoreRecord 决定。
 */
function buildRow(db, attempt, push) {
  const record = training.buildScoreRecord(db, attempt);
  const user = (db.users || []).find((u) => u.id === attempt.userId) || {};
  return {
    ...record,
    userAccount: user.account || '',
    dept: user.dept || '',
    behaviorEvents: (attempt.events || []).length,
    levelText: LEVEL_TEXT[record.level] || record.level,
    push: push || null
  };
}

/* ---------------- 列表 + 汇总 ---------------- */
function matchKeyword(row, kw) {
  if (!kw) return true;
  const s = kw.toLowerCase();
  return [row.realName, row.studentNo, row.userAccount, row.examTitle, row.courseName]
    .some((x) => String(x || '').toLowerCase().includes(s));
}

/**
 * @param {object} db
 * @param {object} q examId / courseId / keyword / passed / from / to / page / pageSize
 */
function list(db, q = {}) {
  const pushMap = pushStatusMap(db);
  const page = Math.max(1, num(q.page, 1));
  const pageSize = Math.min(MAX_PAGE, Math.max(1, num(q.pageSize, 20)));

  let rows = (db.attempts || [])
    .filter((a) => a.status === 'graded')
    .map((a) => buildRow(db, a, pushMap.get(a.id)));

  if (q.examId) rows = rows.filter((r) => r.examId === str(q.examId, 64));
  if (q.courseId) rows = rows.filter((r) => r.courseId === str(q.courseId, 64));
  if (q.keyword) rows = rows.filter((r) => matchKeyword(r, str(q.keyword, 60)));
  if (q.passed === 'true' || q.passed === true) rows = rows.filter((r) => r.dualPass);
  if (q.passed === 'false' || q.passed === false) rows = rows.filter((r) => !r.dualPass);
  if (q.from) rows = rows.filter((r) => (r.submittedAt || '') >= str(q.from, 40));
  if (q.to) rows = rows.filter((r) => (r.submittedAt || '') <= str(q.to, 40));

  rows.sort((a, b) => (a.submittedAt === b.submittedAt
    ? String(b.attemptId).localeCompare(String(a.attemptId))
    : String(b.submittedAt).localeCompare(String(a.submittedAt))));

  return {
    items: rows.slice((page - 1) * pageSize, page * pageSize),
    page,
    pageSize,
    total: rows.length,
    summary: summarize(rows),
    filters: {
      examId: str(q.examId, 64),
      courseId: str(q.courseId, 64),
      keyword: str(q.keyword, 60),
      passed: q.passed === undefined || q.passed === null ? '' : String(q.passed),
      from: str(q.from, 40),
      to: str(q.to, 40)
    }
  };
}

/** 汇总口径与「分析看板」一致：按答卷聚合，双达标通过率 = 双达标份数 / 已生效答卷数 */
function summarize(rows) {
  const scores = rows.map((r) => num(r.totalScore));
  const sorted = scores.slice().sort((a, b) => a - b);
  const median = sorted.length
    ? (sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : round1((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2))
    : 0;
  const pushed = { delivered: 0, acknowledged: 0, failed: 0, skipped: 0, none: 0 };
  rows.forEach((r) => {
    const s = r.push ? r.push.status : 'none';
    if (s === 'delivered') pushed.delivered += 1;
    else if (s === 'acknowledged') pushed.acknowledged += 1;
    else if (s === 'failed' || s === 'rejected') pushed.failed += 1;
    else if (s === 'skipped') pushed.skipped += 1;
    else pushed.none += 1;
  });
  return {
    attempts: rows.length,
    students: new Set(rows.map((r) => r.userId)).size,
    avg: scores.length ? round1(scores.reduce((a, b) => a + b, 0) / scores.length) : 0,
    median,
    max: scores.length ? Math.max(...scores) : 0,
    min: scores.length ? Math.min(...scores) : 0,
    passRate: rows.length ? round1((rows.filter((r) => r.dualPass).length / rows.length) * 1000) / 1000 : 0,
    excellentRate: rows.length ? round1((rows.filter((r) => r.level === 'excellent').length / rows.length) * 1000) / 1000 : 0,
    push: pushed,
    pushedTotal: pushed.delivered + pushed.acknowledged
  };
}

/* ---------------- 单条详情 ---------------- */
/**
 * 详情比列表多两层信息：
 *   1) 逐题得分（含题干、知识点），供教师核对「分扣在哪」；
 *   2) 行为与准入信息（用时、留痕事件、准入是否有效）。
 * 注意：这里是**教师端内部视图**，可以出现题干；对外接口（training.js）不会输出这些字段。
 */
function detail(db, attemptId) {
  const attempt = (db.attempts || []).find((a) => a.id === attemptId);
  if (!attempt) return { error: 'not_found' };
  if (attempt.status !== 'graded') return { error: 'not_graded', status: attempt.status };

  const record = training.buildScoreRecord(db, attempt, { detail: true });
  const user = (db.users || []).find((u) => u.id === attempt.userId) || {};
  const exam = (db.exams || []).find((e) => e.id === attempt.examId) || {};
  const paper = (db.papers || []).find((p) => p.id === attempt.paperId) || {};
  const push = pushStatusMap(db).get(attempt.id) || null;

  const snapByQid = new Map((attempt.snapshot || []).map((s) => [s.qid, s]));
  const questions = (attempt.details || []).map((d, i) => {
    const snap = snapByQid.get(d.qid) || {};
    return {
      no: i + 1,
      qid: d.qid,
      type: d.type || snap.type || '',
      stem: snap.stem || '',
      group: (d.group || snap.group || ''),
      groupName: ((paper.groups || []).find((g) => g.id === (d.group || snap.group)) || {}).name || '',
      kp: snap.kp || [],
      kpNames: (snap.kp || []).map((id) => {
        const ch = (db.chapters || []).find((c) => (c.kps || []).includes(id));
        return ch ? ch.name : id;
      }),
      full: round1(snap.score ?? d.score),
      awarded: round1(d.awarded),
      level: d.level || '',
      correct: d.correct,
      answered: d.answer !== undefined && d.answer !== null && d.answer !== ''
    };
  });

  const startedAt = attempt.startedAt ? new Date(attempt.startedAt).getTime() : 0;
  const submittedAt = attempt.submittedAt ? new Date(attempt.submittedAt).getTime() : 0;

  return {
    score: record,
    student: {
      userId: user.id || attempt.userId,
      realName: user.name || '',
      studentNo: user.studentNo || '',
      account: user.account || '',
      dept: user.dept || '',
      organizationId: user.organizationId || '',
      classId: user.classId || ''
    },
    exam: {
      examId: exam.id || attempt.examId,
      examTitle: exam.title || '',
      examType: exam.type || '',
      courseId: exam.courseId || '',
      courseName: ((db.courses || []).find((c) => c.id === exam.courseId) || {}).name || '',
      duration: exam.duration || 0,
      abilityScope: exam.abilityScope || []
    },
    behavior: {
      startedAt: attempt.startedAt || '',
      submittedAt: attempt.submittedAt || '',
      durationMin: startedAt && submittedAt ? Math.max(0, Math.round((submittedAt - startedAt) / 60000)) : 0,
      eventCount: (attempt.events || []).length,
      events: (attempt.events || []).slice(0, 50)
    },
    questions,
    reviews: attempt.reviews || [],
    push
  };
}

module.exports = { MAX_PAGE, LEVEL_TEXT, list, summarize, detail, pushStatusMap, buildRow };

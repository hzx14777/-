/**
 * 学习进度只读（准入联调 §M3）
 *
 * 背景
 * ----
 * 三平台契约实现了「进度写入」（course.progress.updated / course.completed）与「准入判定」
 * （gateExamStart 每次回源），但对端一直读不到进度：`/api/v1/exam/internal/students/{id}/progress`
 * 等四条路径全部 404。对端后续的门禁、名单、报表都需要「按学员读一次」的能力，因此补齐只读端点。
 *
 * 三条硬规则
 * ----------
 * 1. 只读：本模块不写库、不改任何状态，只在请求内聚合数据后返回；
 * 2. 判定口径单一：`courseGate` 与展示口径共用同一聚合函数。三平台实时回源通道启用时，
 *    开考仍以回源结果为准（回源优先）；未启用回源通道时，按考试上声明的
 *    `unlockPolicy=learning_progress` 用本地进度投影判定，四处（大厅/详情/开考/名单）同数；
 * 3. 不新造前缀：路径全部落在已登记的 `/api/v1/exam/*` 下，网关只需放行，不必再走一次契约登记。
 *
 * 数据来源（按可信度排序，取较大值——进度本身单调不减）
 * ------------------------------------------------------
 *   · threeProgress  —— 三平台事件落下的快照（source: 'snapshot'）
 *   · learningProgress —— 旧通道 /integration/learning/progress 写入的明细汇总（source: 'progress'）
 * 两者都没有时返回 0 并标 `source: 'none'`、`stale: true`，让调用方能区分「没学过」与「没数据」。
 */
const DEFAULT_THRESHOLD = 80;
/** 快照超过该时长未更新即视为陈旧（仅影响 stale 标记，不影响数值） */
const STALE_MS = 24 * 60 * 60 * 1000;

let CFG = { threshold: DEFAULT_THRESHOLD, courseMap: {} };
let DEPS = {};

/** 依赖注入：db 取当前数据对象，learning 提供明细汇总，courseMap 为存量课程号映射 */
function init(cfg = {}, deps = {}) {
  CFG = Object.assign({ threshold: DEFAULT_THRESHOLD, courseMap: {} }, cfg || {});
  DEPS = deps || {};
  return module.exports;
}

/* =====================================================================
 * 1. 路径登记（主路径 + 对端已探测过的三条别名）
 * ===================================================================== */
const P_STUDENT = /^\/api\/v1\/exam\/internal\/students\/([^/]+)\/progress$/;
/**
 * 别名只挑「不与其他契约抢路径」的两条。
 * 特别注意：`/api/v1/exam/internal/learning/progress` 已被 B1 用作**事件接收**（POST），
 * 且既有验收要求该路径的 GET 返回 404（防网关兜底页假成功）——不能拿它当只读别名。
 */
const P_ALIASES = [
  /^\/api\/v1\/exam\/internal\/learning\/students\/([^/]+)\/progress$/,
  /^\/api\/v1\/exam\/internal\/progress$/
];

/**
 * 命中判定。返回 { userId } 表示路径里带了学员标识；
 * 返回 { userId: '' } 表示走别名路径，学员由 query 参数给（userId / studentNo）。
 */
function match(pathname) {
  const p = String(pathname || '');
  const m = p.match(P_STUDENT);
  if (m) return { userId: safeDecode(m[1]), via: 'students' };
  const m2 = p.match(P_ALIASES[0]);
  if (m2) return { userId: safeDecode(m2[1]), via: 'alias-students' };
  if (P_ALIASES[1].test(p)) return { userId: '', via: 'alias-query' };
  return null;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(String(s || ''));
  } catch {
    return String(s || '');
  }
}

/* =====================================================================
 * 2. 工具
 * ===================================================================== */
const str = (v, max = 200) => String(v == null ? '' : v).trim().slice(0, max);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v) => v === true || v === 'true' || v === 1 || v === '1';
const round1 = (n) => Math.round(num(n) * 10) / 10;

/** 学员解析：平台 uid / 学号 / 登录账号 三路匹配（对端口径不统一，这里都收） */
function resolveUser(db, raw) {
  const key = str(raw, 64);
  if (!key) return null;
  return (
    (db.users || []).find((u) => u.id === key) ||
    (db.users || []).find((u) => u.studentNo && u.studentNo === key) ||
    (db.users || []).find((u) => u.account && u.account === key) ||
    null
  );
}

/** 学习平台课程号 → 本平台课程（优先课程主数据的 learningCourseId，其次 YJ_THREE_COURSE_MAP） */
function courseByLearningId(db, digits) {
  const hit = (db.courses || []).find((c) => String(c.learningCourseId || '') === String(digits));
  if (hit) return hit;
  for (const [courseId, learningId] of Object.entries(CFG.courseMap || {})) {
    if (String(learningId) === String(digits)) return (db.courses || []).find((c) => c.id === courseId) || null;
  }
  return null;
}

/** 课程解析：接受 c_py / 课程编码 / 学习平台数字课程号（2 或 course_2） */
function resolveCourse(db, raw) {
  const s = str(raw, 64);
  if (!s) return null;
  const byId = (db.courses || []).find((c) => c.id === s);
  if (byId) return byId;
  const byCode = (db.courses || []).find((c) => c.code && c.code === s);
  if (byCode) return byCode;
  if (/^\d+$/.test(s)) return courseByLearningId(db, s);
  const tail = s.match(/(\d+)$/);
  return tail ? courseByLearningId(db, tail[1]) : null;
}

/* =====================================================================
 * 3. 单课程进度聚合
 * ===================================================================== */
/** 课程的「学习平台数字号」：优先主数据 learningCourseId，其次映射表，最后取 id 尾部数字 */
function courseDigits(course) {
  const explicit = str(course.learningCourseId || learningIdOf(course.id), 32);
  if (/^\d+$/.test(explicit)) return explicit;
  const tail = String(course.id || '').match(/(\d+)$/);
  return tail ? tail[1] : '';
}

/**
 * 快照里的 courseId 与平台课程是否同源。
 * 对端按契约可能写 `2`、`course_2`，本地课程 id 是 `c_py`——纯相等比对会整体漏读，
 * 因此先精确匹配 id，再按数字尾对齐学习平台课程号（映射缺失时不做猜测，避免串课）。
 */
function sameCourse(rawCourseId, course) {
  const a = str(rawCourseId, 64);
  if (!a) return false;
  if (a === course.id) return true;
  const digits = courseDigits(course);
  if (!digits) return false;
  const tail = a.match(/(\d+)$/);
  return !!tail && tail[1] === digits;
}

function courseProgress(db, user, course, threshold) {
  const snap = (db.threeProgress || []).find((x) => x.userId === user.id && sameCourse(x.courseId, course)) || null;
  /* 旧通道 course.completed 事件的落库投影（prerequisites）：progress + completed，
     与三平台快照同属「自学平台推过来的事实」，只读消费，不在此处改写。 */
  const proj = (db.prerequisites || []).find((x) => x.userId === user.id && sameCourse(x.courseId, course)) || null;

  let local = null;
  if (DEPS.learning && typeof DEPS.learning.courseSummary === 'function') {
    try {
      local = DEPS.learning.courseSummary(db, user.id, course.id);
    } catch {
      local = null;
    }
  }

  /* courseSummary 对任何课程都会返回对象（没学过时全 0），不能拿「对象存在」当「有数据」，
     否则「无学习记录」会被显示成「当前 0%」，报表里 noRecord 也会被错分到 below */
  const localHas = !!local && (
    num(local.coursePercent, 0) > 0 ||
    num(local.chaptersStarted, 0) > 0 ||
    num(local.studiedSeconds, 0) > 0 ||
    !!str(local.lastStudiedAt, 40)
  );

  const snapPercent = snap ? num(snap.progress, 0) : 0;
  const projPercent = proj ? num(proj.progress, proj.completed ? 100 : 0) : 0;
  const localPercent = localHas ? num(local.coursePercent, 0) : 0;
  /* 三个来源都单调不减，取较大值等价于「最新已知进度」 */
  const progress = round1(Math.max(snapPercent, projPercent, localPercent));
  const completed = bool(snap && snap.completed) || bool(proj && proj.completed) || progress >= 100;

  const sources = [];
  if (snap) sources.push('snapshot');
  if (proj) sources.push('projection');
  if (localHas) sources.push('progress');
  const source = sources.length === 0 ? 'none' : sources.length === 1 ? sources[0] : 'mixed';

  const updatedAt = str(
    (snap && (snap.updatedAt || snap.receivedAt)) ||
      (proj && (proj.updatedAt || proj.receivedAt)) ||
      (localHas && local.lastStudiedAt) ||
      '',
    40
  );
  const age = updatedAt ? Date.now() - new Date(updatedAt).getTime() : Infinity;
  const stale = source === 'none' || !Number.isFinite(age) || age > STALE_MS;

  return {
    courseId: course.id,
    courseName: str(course.name, 120),
    learningCourseId: str(course.learningCourseId || learningIdOf(course.id), 32),
    progress,
    completed,
    completedChapters: num((snap && snap.completedChapters) || (local && local.chaptersCompleted), 0),
    totalChapters: num((snap && snap.totalChapters) || (local && local.chaptersTotal), 0),
    studiedSeconds: num((snap && snap.durationSec) || (local && local.studiedSeconds), 0),
    lastStudiedAt: str((local && local.lastStudiedAt) || updatedAt, 40),
    completedAt: (snap && snap.completedAt) || (proj && proj.completedAt) || (local && local.completedAt) || null,
    /* 展示口径：与开考前回源同一阈值，但 authoritative=false，不可作为放行依据 */
    threshold,
    unlocked: completed || progress >= threshold,
    decision: completed || progress >= threshold ? 'allow' : 'deny',
    source,
    stale,
    updatedAt
  };
}

/**
 * 开考解锁判定用的课程进度口径（同步返回，供 unlockState 直接调用）
 *
 * 与 studentProgress 共用 courseProgress 的聚合规则，保证「大厅显示 / 详情页显示 /
 * 开考拦截 / 准入名单」四处永远是同一个数，不会出现“页面说 80%、开考说 79%”。
 * 无学员、无课程、无任何进度记录时一律返回 met=false（fail-closed）。
 */
function courseGate(userId, courseId, threshold) {
  const db = DEPS.db ? DEPS.db() : null;
  const t = num(threshold, CFG.threshold) || DEFAULT_THRESHOLD;
  const base = {
    progress: 0, threshold: t, met: false, completed: false,
    completedChapters: 0, totalChapters: 0, source: 'none', stale: true,
    updatedAt: '', courseId: String(courseId || ''), courseName: '', learningCourseId: ''
  };
  if (!db) return { ...base, error: 'DB_UNAVAILABLE' };
  const user = resolveUser(db, userId);
  const course = resolveCourse(db, courseId);
  if (!user) return { ...base, error: 'STUDENT_NOT_FOUND' };
  if (!course) return { ...base, error: 'COURSE_NOT_FOUND' };
  const p = courseProgress(db, user, course, t);
  const total = (db.chapters || []).filter((c) => c.courseId === course.id).length;
  const done = p.completed ? total : Math.min(total, Math.floor((p.progress / 100) * total));
  return {
    progress: p.progress,
    threshold: t,
    met: p.completed || p.progress >= t,
    completed: p.completed,
    completedChapters: total ? done : p.completedChapters,
    totalChapters: total || p.totalChapters,
    source: p.source,
    stale: p.stale,
    updatedAt: p.updatedAt,
    lastStudiedAt: p.lastStudiedAt,
    courseId: course.id,
    courseName: str(course.name, 120),
    learningCourseId: p.learningCourseId
  };
}

/** course.learningCourseId 缺失时，用映射表反查（返回空串表示没配） */
function learningIdOf(courseId) {
  for (const [cid, lid] of Object.entries(CFG.courseMap || {})) {
    if (cid === courseId) return String(lid);
  }
  return '';
}

/* =====================================================================
 * 4. 对外：按学员读进度
 * ===================================================================== */
/**
 * @param {{ userId?:string, studentNo?:string, courseId?:string, threshold?:number }} q
 * @returns {{ httpStatus:number, payload:object }}
 */
function studentProgress(q = {}) {
  const db = DEPS.db ? DEPS.db() : null;
  if (!db) return { httpStatus: 503, payload: { code: 'SERVICE_UNAVAILABLE', message: '数据未就绪' } };

  const key = str(q.userId || q.studentNo, 64);
  if (!key) {
    return { httpStatus: 422, payload: { code: 'VALIDATION_ERROR', message: '缺少 userId 或 studentNo' } };
  }
  const user = resolveUser(db, key);
  if (!user) {
    return {
      httpStatus: 404,
      payload: { code: 'STUDENT_NOT_FOUND', message: `本平台无此学员（${key}）。可能是学号未同步或身份口径不一致`, userId: key }
    };
  }

  const threshold = num(q.threshold, CFG.threshold) || DEFAULT_THRESHOLD;
  const wanted = str(q.courseId, 64);
  let courses = (db.courses || []).filter((c) => (db.threeProgress || []).some((x) => x.userId === user.id && sameCourse(x.courseId, c)));
  /* 快照为空时退回「有学习明细的课程」，避免只走旧通道的学员读不到任何课程 */
  if (!courses.length && DEPS.learning) {
    try {
      const lp = DEPS.learning.queryProgress(db, { userId: user.id, includeContents: false, includeCatalog: false });
      const ids = (lp && lp.courses ? lp.courses : []).map((c) => c.courseId);
      courses = (db.courses || []).filter((c) => ids.includes(c.id));
    } catch {
      courses = [];
    }
  }

  if (wanted) {
    const course = resolveCourse(db, wanted);
    if (!course) {
      return {
        httpStatus: 404,
        payload: { code: 'COURSE_NOT_FOUND', message: `本平台无此课程（courseId=${wanted}）`, courseId: wanted }
      };
    }
    courses = [course];
  }

  const rows = courses.map((c) => courseProgress(db, user, c, threshold));
  const primary = rows[0] || null;
  return {
    httpStatus: 200,
    payload: {
      userId: user.id,
      studentNo: str(user.studentNo, 32),
      realName: str(user.name, 60),
      className: str(user.classId, 64),
      threshold,
      readonly: true,
      /* 明确告知调用方：本响应只用于展示/对账，准入判定的唯一依据是开考时回源自学平台 */
      authoritative: false,
      note: '进度为只读投影，准入判定以开考时实时回源为准（只认 unlocked=true）',
      generatedAt: new Date().toISOString(),
      progress: primary ? primary.progress : 0,
      completed: primary ? primary.completed : false,
      unlocked: primary ? primary.unlocked : false,
      decision: primary ? primary.decision : 'deny',
      source: primary ? primary.source : 'none',
      stale: primary ? primary.stale : true,
      courses: rows
    }
  };
}

/* =====================================================================
 * 5. 对外：某一考试下的学员准入名单（教师视角，三类分组）
 * ===================================================================== */
/**
 * 名单口径（M3）：不再用 completed 过滤，否则「85%、未完成但已过阈值」的学员会整体消失，
 * 而这恰恰是准入环节最需要看到的一类人。
 *   · completed   进度 100% / 已完成
 *   · atThreshold 未完成但已达阈值（可开考、待完成学习）
 *   · below       未达阈值（不可开考）
 *   · noRecord    无任何进度数据（未开始或未同步）
 */
function examAdmission(exam, opts = {}) {
  const db = DEPS.db ? DEPS.db() : null;
  if (!db || !exam) return { httpStatus: 404, payload: { code: 'NOT_FOUND', message: '考试不存在' } };
  const threshold = num(opts.threshold, CFG.threshold) || DEFAULT_THRESHOLD;
  const course = resolveCourse(db, exam.courseId);
  if (!course) {
    return {
      httpStatus: 422,
      payload: {
        code: 'COURSE_NOT_MAPPED',
        message: `考试绑定的课程 ${exam.courseId || '(空)'} 未映射到本平台课程，无法计算准入名单`
      }
    };
  }

  const students = (db.users || []).filter((u) => u.role === 'student' && (u.status || 'active') === 'active');
  const rows = students.map((u) => {
    const p = courseProgress(db, u, course, threshold);
    const group = p.completed ? 'completed' : p.progress >= threshold ? 'atThreshold' : p.source === 'none' ? 'noRecord' : 'below';
    return {
      userId: u.id,
      studentNo: str(u.studentNo, 32),
      realName: str(u.name, 60),
      className: str(u.classId, 64),
      progress: p.progress,
      completed: p.completed,
      unlocked: p.unlocked,
      group,
      source: p.source,
      stale: p.stale,
      lastStudiedAt: p.lastStudiedAt
    };
  });

  rows.sort((a, b) => a.progress - b.progress || String(a.studentNo).localeCompare(String(b.studentNo)));
  const pick = (g) => rows.filter((r) => r.group === g);
  return {
    httpStatus: 200,
    payload: {
      examId: exam.id,
      examTitle: str(exam.title, 120),
      courseId: course.id,
      courseName: str(course.name, 120),
      threshold,
      readonly: true,
      authoritative: false,
      generatedAt: new Date().toISOString(),
      summary: {
        total: rows.length,
        completed: pick('completed').length,
        atThreshold: pick('atThreshold').length,
        below: pick('below').length,
        noRecord: pick('noRecord').length
      },
      groups: {
        completed: pick('completed'),
        atThreshold: pick('atThreshold'),
        below: pick('below'),
        noRecord: pick('noRecord')
      }
    }
  };
}

module.exports = {
  init, match,
  studentProgress, examAdmission, courseGate,
  resolveUser, resolveCourse, courseProgress, sameCourse, courseDigits,
  PATH_MAIN: '/api/v1/exam/internal/students/{userId}/progress',
  PATH_ALIASES: [
    '/api/v1/exam/internal/learning/students/{userId}/progress',
    '/api/v1/exam/internal/progress?userId='
  ],
  DEFAULT_THRESHOLD, STALE_MS
};

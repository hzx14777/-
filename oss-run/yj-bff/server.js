/**
 * 警院智慧考试平台 · 需求适配服务（BFF）
 * 在砚考 exam-platform 之上补齐 SRS 规定的判定规则：双达标、人机共判、准入资格、AI 命题任务
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const seed = require('./seed');
const { gradeAttempt, gradeQuestion, similarity, selfCheck, round1, uid, seededShuffle } = require('./engine');

/*
 * AI 标准答案引擎（exam-window 契约 §4，由 Agent B 产出）。
 * 该文件可能尚未就绪，这里做防御性加载：缺失时标准答案退化为「直接用题库 answer/analysis 组装」，
 * 保证本服务不依赖它也能独立启动与自测。
 */
let aiAnswer = null;
try {
  aiAnswer = require('./ai-answer');
} catch (e) {
  aiAnswer = null;
  console.warn(`[warn] 未加载 ai-answer.js（${e.code || e.message}），标准答案将直接使用题库答案与解析`);
}

const PORT = Number(process.env.YJ_PORT || 80);
const HOST = process.env.YJ_HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
/* 前端生产产物（vite build 输出），由本服务同源托管，避免依赖 vite dev server */
const DIST = process.env.YJ_DIST || path.join(__dirname, '..', 'exam-front-react', 'dist');
/* §3.5 测试可用性：YJ_DB_FILE 覆盖数据文件，测试用临时库不影响 data/db.json */
const DB_FILE = process.env.YJ_DB_FILE
  ? path.resolve(process.env.YJ_DB_FILE)
  : path.join(DATA_DIR, 'db.json');

/*
 * §14：密钥不得硬编码在代码里。取值顺序：环境变量 YJ_SESSION_SECRET → data/.session-secret
 * （首次启动随机生成并落盘，重启后会话仍有效；该文件已加入 .gitignore）。
 */
const SECRET = (() => {
  if (process.env.YJ_SESSION_SECRET) return process.env.YJ_SESSION_SECRET;
  const f = path.join(DATA_DIR, '.session-secret');
  try {
    if (fs.existsSync(f)) {
      const s = fs.readFileSync(f, 'utf8').trim();
      if (s) return s;
    }
  } catch (e) { /* 读取失败则重新生成 */ }
  const s = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(f, s, { mode: 0o600 });
  } catch (e) { /* 落盘失败时仅本次进程有效 */ }
  return s;
})();

/* ---------------- 五平台约束：运行配置（§14，禁止在业务代码写死服务地址） ---------------- */
const CONFIG = (() => {
  const c = {
    appCode: process.env.YJ_APP_CODE || 'exam',
    sourcePlatform: 'exam',
    platformKey: process.env.YJ_PLATFORM_KEY || 'yj-demo-platform-key',
    sso: {
      mode: process.env.YJ_SSO_MODE || 'mock', // mock = 本服务内置联调认证中心；real = 论坛统一认证
      baseUrl: process.env.YJ_SSO_BASE_URL || `http://127.0.0.1:${process.env.YJ_PORT || 80}/sso`,
      clientId: process.env.YJ_SSO_CLIENT_ID || 'exam-platform-client',
      clientSecret: process.env.YJ_SSO_CLIENT_SECRET || 'exam-platform-secret',
      /* §7.4 回调地址白名单：默认只允许本平台回调路径，跨域部署时用 YJ_SSO_REDIRECT_HOSTS 追加主机 */
      redirectPath: process.env.YJ_SSO_REDIRECT_PATH || '/yj/sso/callback',
      redirectHosts: (process.env.YJ_SSO_REDIRECT_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean)
    },
    event: {
      baseUrl: process.env.YJ_EVENT_BASE_URL || '',
      ingestPath: process.env.YJ_EVENT_INGEST_PATH || '/api/v1/events'
    },
    file: { baseUrl: process.env.YJ_FILE_BASE_URL || '' }
  };
  try {
    const f = path.join(__dirname, 'config.json');
    if (fs.existsSync(f)) {
      const o = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (o.appCode) c.appCode = o.appCode;
      if (o.platformKey) c.platformKey = o.platformKey;
      if (o.sso) Object.assign(c.sso, o.sso);
      if (o.event) Object.assign(c.event, o.event);
      if (o.file) Object.assign(c.file, o.file);
    }
  } catch (e) { /* 配置文件可选 */ }
  return c;
})();

/* ---------------- 五平台约束：统一角色权限点（§8.2，资源:动作） ---------------- */
const ROLE_PERMISSIONS = {
  student: ['course:read', 'chapter:read', 'exam:read', 'exam:submit', 'record:read', 'wrongbook:manage', 'admission:read'],
  teacher: ['course:read', 'chapter:read', 'exam:read', 'exam:submit', 'record:read', 'wrongbook:manage', 'admission:read',
    'exam:grade', 'question:read', 'question:create', 'question:review', 'exam:manage', 'stats:read', 'job:manage',
    'doclib:read', 'doclib:compose'],
  admin: ['course:read', 'chapter:read', 'exam:read', 'exam:submit', 'record:read', 'wrongbook:manage', 'admission:read',
    'exam:grade', 'question:read', 'question:create', 'question:review', 'exam:manage', 'stats:read', 'job:manage',
    'doclib:read', 'doclib:compose', 'bank:manage',
    'audit:read', 'event:read', 'outbox:manage', 'user:read']
};

/* §11.3 统一事件名称白名单：本平台只生产/消费清单内的事件，新增事件须先过架构评审 */
const REGISTERED_EVENTS = ['exam.passed', 'exam.failed', 'course.completed'];

/* ---------------- 存储 ---------------- */
/**
 * §7.1 权限以认证中心为准：认证中心下发的 permissions 原样保留，
 * 只有缺失时才按 §8.2 的统一角色表兜底（Mock 认证中心返回的正是同一份映射）。
 */
function setUserPerms(u) {
  u.roles = [u.role];
  if (!Array.isArray(u.permissions) || !u.permissions.length) {
    u.permissions = ROLE_PERMISSIONS[u.role] || ROLE_PERMISSIONS.student;
  }
  return u;
}

/* 统一数据字典（§9.2）：核心对象补齐 id/createdAt/updatedAt/createdBy/updatedBy/status；事件统一信封（§11.3） */
function normalize(db) {
  const t = iso(now());
  const touch = (o) => {
    o.createdAt = o.createdAt || o.startedAt || o.at || t;
    o.updatedAt = o.updatedAt || o.createdAt;
    o.createdBy = o.createdBy || 'system';
    o.updatedBy = o.updatedBy || o.createdBy;
    return o;
  };
  ['courses', 'chapters', 'questions', 'papers', 'exams', 'users', 'attempts', 'admissions', 'jobs', 'audits'].forEach((k) => (db[k] || []).forEach(touch));
  /* 审计主体归一：历史数据的 role='system' 迁到 actorType，role 只保留三个可登录角色 */
  (db.audits || []).forEach((a) => {
    if (!a.actorType) a.actorType = !a.role || a.role === 'system' ? 'system' : 'user';
    if (a.role === 'system') a.role = '';
  });
  /* §11.3：events 表只保留统一事件清单内的名称（exam.passed / exam.failed / course.completed），
     历史遗留的 exam.submitted 等非清单事件在此过滤掉，避免出现在跨平台事件页面 */
  db.events = (db.events || [])
    .map((e) => e.eventType ? e : {
      eventId: e.id || uid('evt'),
      eventType: e.event || '',
      occurredAt: e.at || t,
      sourcePlatform: CONFIG.sourcePlatform,
      operatorId: e.operatorId || '',
      data: e.payload || {}
    })
    .filter((e) => REGISTERED_EVENTS.includes(e.eventType));
  db.inbox = db.inbox || [];
  db.outbox = db.outbox || [];
  db.sessions = db.sessions || [];
  /* 文档库：教师/管理员基于题库勾选生成的试卷与练习 */
  db.documents = db.documents || [];
  /* 兼容历史数据：文档默认待审核，考试默认审核通过（存量考试直接视为已发布） */
  db.documents.forEach((d) => {
    if (!d.reviewStatus) d.reviewStatus = 'pending';
    if (!d.reviewNote) d.reviewNote = '';
  });
  (db.exams || []).forEach((e) => {
    if (!e.reviewStatus) e.reviewStatus = 'approved';
    if (!e.source) e.source = e.documentId ? 'doclib' : 'seed';
    /* ---- exam-window 契约 §2：考试时间窗与成绩发布字段，历史数据在此补齐默认值 ---- */
    if (e.publishPolicy !== 'immediate' && e.publishPolicy !== 'at_end') e.publishPolicy = 'at_end';
    if (e.standardAnswerSet === undefined) e.standardAnswerSet = null;
    if (!e.standardAnswerStatus) e.standardAnswerStatus = e.standardAnswerSet ? 'ready' : 'pending';
    /* 只对「历史数据缺字段」的考试做推断；新考试发布时已显式写入，不会被这里改写，
       否则进行中的 at_end 考试重启后会被误判成已发布（成绩提前泄露） */
    if (!e.scorePublishStatus) {
      const hasGraded = (db.attempts || []).some((a) => a.examId === e.id && (a.status === 'graded' || a.status === 'submitted'));
      e.scorePublishStatus = hasGraded ? 'published' : 'scheduled';
    }
    if (e.scorePublishStatus === 'published' && !e.scoresPublishedAt) {
      e.scoresPublishedAt = e.endAt || e.publishedAt || e.updatedAt || t;
    }
    if (!e.scoresPublishedAt) e.scoresPublishedAt = null;
  });
  (db.users || []).forEach(setUserPerms);
  return db;
}

function load() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const db = JSON.parse(raw);
    if (db && db.users && db.exams) return normalize(db);
  } catch (e) {
    /* 首次运行 */
  }
  const db = normalize(seed.build());
  /* 数据文件可能被 YJ_DB_FILE 指到别处，按它所在目录建目录，不能只建 DATA_DIR */
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  return db;
}
let DB = null;
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(DB_FILE, JSON.stringify(DB, null, 2), () => {});
  }, 300);
}

/* ---------------- 会话 ---------------- */
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url').slice(0, 24);
  return `${body}.${mac}`;
}
function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url').slice(0, 24);
  if (mac !== expect) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.exp < Date.now()) return { expired: true };
    return p;
  } catch {
    return null;
  }
}

/* ---------------- 领域工具 ---------------- */
const now = () => new Date();
/**
 * §9.2 统一 ISO 8601 + 时区：对外固定东八区。
 * 不能直接用 getHours() 拼 +08:00 —— 服务器时区非东八区时（如云上 UTC）会把 UTC 时钟标成 +08:00，
 * 因此先按 +8 小时偏移再取 UTC 字段，保证任何部署环境输出的都是同一时刻。
 */
const iso = (d) => {
  const dt = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}+08:00`;
};
const userById = (id) => DB.users.find((u) => u.id === id);
DB = load();
const examById = (id) => DB.exams.find((e) => e.id === id);
const paperById = (id) => DB.papers.find((p) => p.id === id);
const attemptsOf = (uidv) => DB.attempts.filter((a) => a.userId === uidv);
const bestOf = (uidv, examId) => {
  const list = attemptsOf(uidv).filter((a) => a.examId === examId && a.status === 'graded');
  if (!list.length) return null;
  return list.reduce((m, a) => (a.totalScore > m.totalScore ? a : m), list[0]);
};

function chapterCompleted(userId, chapterId) {
  const u = userById(userId);
  return !!(u && u.completed.includes(chapterId));
}

/** 考试解锁状态（6.1 / FR-EX-002） */
function unlockState(exam, userId) {
  if (exam.status !== 'published') return { unlocked: false, reason: '考试已下架' };
  if (exam.requireChapter && !chapterCompleted(userId, exam.requireChapter)) {
    const ch = DB.chapters.find((c) => c.id === exam.requireChapter);
    return { unlocked: false, reason: `需先完成《${ch ? ch.name : '前置章节'}》章节学习`, chapterId: exam.requireChapter };
  }
  const t = iso(now());
  if (exam.startAt && t < exam.startAt) return { unlocked: false, reason: '尚未到开放时间' };
  if (exam.endAt && t > exam.endAt) return { unlocked: false, reason: '已超过考试截止时间' };
  return { unlocked: true, reason: '' };
}

function examCard(exam, userId) {
  const paper = paperById(exam.paperId);
  const course = DB.courses.find((c) => c.id === exam.courseId);
  const list = attemptsOf(userId).filter((a) => a.examId === exam.id);
  const graded = list.filter((a) => a.status === 'graded');
  const best = graded.length ? graded.reduce((m, a) => (a.totalScore > m.totalScore ? a : m), graded[0]) : null;
  const ongoing = list.find((a) => a.status === 'answering');
  const pending = list.find((a) => a.status === 'submitted');
  const un = unlockState(exam, userId);
  /* §3.6 侧路封堵：大厅/详情也是「查看成绩」的入口，未发布前不得下发分数与达标结论 */
  const viewer = userById(userId);
  const showScore = (!!viewer && viewer.role !== 'student') || scoreReleased(exam);
  /* 阶段只认服务端时钟：unlocked 收窄为「此刻可开始或继续答题」，锁定文案带具体时间 */
  const w = examWindow(exam);
  const phaseLock = w.phase === 'before_start'
    ? `考试将于 ${fmtAt(exam.startAt)} 开考`
    : w.phase === 'ended_pending_publish'
      ? `考试已于 ${fmtAt(exam.endAt)} 结束，成绩发布中`
      : w.phase === 'published'
        ? `考试已于 ${fmtAt(exam.endAt)} 结束，成绩已发布`
        : (w.phase === 'closed' ? '考试已下架' : '');
  const lockReason = w.phase === 'answering' ? un.reason : (phaseLock || un.reason);
  return {
    id: exam.id,
    title: exam.title,
    type: exam.type,
    typeName: { chapter_quiz: '章节随堂测', skill_exam: '专项技能卷', admission_exam: '项目准入卷' }[exam.type],
    courseName: course ? course.name : '',
    courseId: exam.courseId,
    questionCount: paper ? paper.items.length : 0,
    totalScore: paper ? paper.totalScore : 100,
    passRate: paper ? paper.passRate : 0.7,
    duration: exam.duration,
    startAt: exam.startAt,
    endAt: exam.endAt,
    abilityScope: exam.abilityScope || [],
    groups: (paper ? paper.groups : []).map((g) => ({ id: g.id, name: g.name, weight: g.weight, threshold: g.threshold })),
    attemptCount: list.length,
    bestScore: showScore && best ? best.totalScore : null,
    bestPassed: showScore && best ? best.dualPass : null,
    bestScoreVisible: !!(showScore && best),
    bestAttemptId: best ? best.id : (pending ? pending.id : null),
    passLine: paper ? round1(paper.totalScore * paper.passRate) : 70,
    /* unlocked 语义收窄（契约 §3.2）：仅「此刻可答题」为 true */
    unlocked: w.canAnswer && un.unlocked,
    lockReason,
    lockChapterId: un.chapterId || null,
    ongoingAttemptId: ongoing ? ongoing.id : null,
    pendingAttemptId: pending ? pending.id : null,
    status: exam.status,
    source: exam.source || (exam.documentId ? 'doclib' : 'seed'),
    documentId: exam.documentId || '',
    publishedAt: exam.publishedAt || exam.createdAt,
    publishedByName: exam.publishedByName || '',
    remark: exam.remark,
    answerPolicy: exam.answerPolicy,
    cheatLevel: exam.cheatLevel,
    /* ---- exam-window 追加字段 ---- */
    phase: w.phase,
    canAnswer: w.canAnswer,
    canViewScore: w.canViewScore,
    scorePublishStatus: w.scorePublishStatus,
    scoresPublishedAt: w.scoresPublishedAt,
    publishAt: w.publishAt,
    publishPolicy: exam.publishPolicy || 'at_end',
    publishHint: publishHint(exam),
    secondsToStart: w.secondsToStart,
    secondsToEnd: w.secondsToEnd,
    secondsToPublish: w.secondsToPublish
  };
}

/* ================= 统一时间窗 / 阶段状态机 / 成绩发布（exam-window 契约 §1、§3.1、§3.3） ================= */

/** 对外文案用短时间：2026-12-12 18:00（东八区，与 iso() 同源） */
const fmtAt = (v) => {
  const d = v ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) return '—';
  return iso(d).replace('T', ' ').slice(0, 16);
};

/** 秒数转中文时长：3 天 2 小时 / 2 小时 10 分 / 45 分 / 30 秒 */
function humanDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s >= 86400) return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
  if (s >= 3600) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
  if (s >= 60) return `${Math.floor(s / 60)} 分`;
  return `${s} 秒`;
}

/**
 * §1.1 阶段枚举：考试下架优先级最高；其余只由服务端时钟判定。
 * 已结束是否进入 published，取决于成绩是否真的发布过（scorePublishStatus）。
 */
function examPhase(exam, t = now()) {
  if (!exam || exam.status !== 'published') return 'closed';
  const at = (t instanceof Date ? t : new Date(t)).getTime();
  const s = exam.startAt ? new Date(exam.startAt).getTime() : 0;
  const e = exam.endAt ? new Date(exam.endAt).getTime() : 0;
  if (s && at < s) return 'before_start';
  if (e && at > e) return exam.scorePublishStatus === 'published' ? 'published' : 'ended_pending_publish';
  return 'answering';
}

/** 成绩是否已对外发布（immediate 策略在发布考试时就置 published） */
const scoreReleased = (exam) => !!exam && exam.scorePublishStatus === 'published';

/** 学员此刻能否看到成绩/答案：已发布即可见（含下架后保留的历史成绩，保持改造前可见性） */
function scoreVisibleFor(exam) {
  if (!exam) return false;
  if (examPhase(exam) === 'published') return true;
  return scoreReleased(exam);
}

/** §3.1 examWindow：前端只消费这里算好的结果，不自己算时间 */
function examWindow(exam) {
  const t = now();
  const at = t.getTime();
  const phase = examPhase(exam, t);
  const s = exam.startAt ? new Date(exam.startAt).getTime() : 0;
  const e = exam.endAt ? new Date(exam.endAt).getTime() : 0;
  const sec = (ms) => Math.max(0, Math.round(ms / 1000));
  const released = scoreReleased(exam);
  return {
    phase,
    startAt: exam.startAt || '',
    endAt: exam.endAt || '',
    canAnswer: phase === 'answering',
    canViewScore: released || phase === 'published',
    scorePublishStatus: exam.scorePublishStatus || 'scheduled',
    scoresPublishedAt: exam.scoresPublishedAt || null,
    /* 成绩与答案的解锁时刻 == 统一结束时间 */
    publishAt: exam.endAt || '',
    secondsToStart: phase === 'before_start' && s ? sec(s - at) : 0,
    secondsToEnd: phase === 'answering' && e ? sec(e - at) : 0,
    secondsToPublish: !released && e ? sec(e - at) : 0
  };
}

/** §3.2 大厅卡片提示文案 */
function publishHint(exam) {
  const w = examWindow(exam);
  if (w.phase === 'before_start') return `距开考 ${humanDur(w.secondsToStart)}`;
  if (w.phase === 'answering') return `考试进行中，距结束 ${humanDur(w.secondsToEnd)}`;
  if (w.phase === 'ended_pending_publish') return '已结束，成绩发布中';
  if (w.phase === 'published') return '成绩已发布';
  return '考试已下架';
}

/** §3.1 assertAnswerWindow：不在答题窗口内一律抛业务错误，文案带具体时间 */
function assertAnswerWindow(exam) {
  const phase = examPhase(exam);
  if (phase === 'answering') return true;
  if (phase === 'before_start') throw new HttpError('BUSINESS_ERROR', `尚未到开考时间，考试将于 ${fmtAt(exam.startAt)} 开考`);
  if (phase === 'closed') throw new HttpError('BUSINESS_ERROR', '考试已下架，暂不可作答');
  throw new HttpError('BUSINESS_ERROR', `考试已于 ${fmtAt(exam.endAt)} 结束，不能再作答`);
}

/** 判分结果落到答卷上的统一写法（交卷 / 强制交卷共用） */
function applyGradeResult(a, result) {
  Object.assign(a, {
    status: 'submitted',
    objectiveScore: result.objective,
    essayScore: result.essay,
    totalScore: result.total,
    groups: result.groups,
    dualPass: result.dualPass,
    totalPassed: result.totalPassed,
    failReason: result.failReason,
    failType: result.failType,
    level: result.level,
    details: result.details
  });
  return a;
}

/**
 * 成绩生效落地：发准入 + 发跨平台事件。
 * - publishPolicy='immediate'：与改造前一致，判分即生效即发事件；
 * - publishPolicy='at_end' 且尚未发布：一律推迟到 publishExamScores()，此处只标记待发；
 * - 答卷级 eventsPublished 保证重复调用不重复发事件（契约 §3.3 步骤 3.5）。
 */
function settleOutcome(a, exam, opts = {}) {
  if (!a || !exam) return { emitted: false, admission: null, deferred: false };
  if ((exam.publishPolicy || 'at_end') === 'at_end' && exam.scorePublishStatus !== 'published') {
    a.eventsPublished = false;
    return { emitted: false, admission: null, deferred: true };
  }
  if (a.eventsPublished) {
    return { emitted: false, admission: DB.admissions.find((x) => x.attemptId === a.id) || null, deferred: false, duplicate: true };
  }
  let adm = null;
  if (a.dualPass && exam.type !== 'chapter_quiz') { const r = issueAdmission(a, exam, opts.teacher); adm = r.admission; }
  emitBusiness(a.dualPass ? 'exam.passed' : 'exam.failed', opts.operatorId || '', {
    attemptId: a.id, examId: exam.id, examType: exam.type, userId: a.userId,
    totalScore: a.totalScore, dualPass: a.dualPass, admissionId: adm ? adm.id : null
  });
  a.eventsPublished = true;
  return { emitted: true, admission: adm, deferred: false };
}

/** 用已保存答案强制交卷并判分（超时 / 发布兜底） */
function forceSubmitAttempt(attempt, exam, reason) {
  if (!attempt || attempt.status !== 'answering') return false;
  const paper = paperById(attempt.paperId);
  if (!paper) return false;
  const result = gradeAttempt(paper, attempt.snapshot, attempt.answers || {});
  applyGradeResult(attempt, result);
  attempt.submittedAt = attempt.submittedAt || iso(now());
  attempt.submitReason = reason || 'timeout';
  attempt.autoSubmitted = true;
  attempt.eventsPublished = false;
  if (!attempt.snapshot.some((q) => q.type === 'essay')) attempt.status = 'graded';
  attempt.updatedAt = iso(now());
  attempt.updatedBy = 'system';
  audit('系统', 'system', '自动交卷', attempt.id,
    `「${exam ? exam.title : ''}」${reason === 'publish' ? '成绩发布时补交卷' : '超出答题时间，按已保存答案强制交卷'}，总分 ${result.total}`);
  if (attempt.status === 'graded') settleOutcome(attempt, exam, {});
  save();
  return true;
}

/* ---------------- 标准答案组装（AI 引擎缺失时降级为题库答案） ---------------- */
const answerText = (v) => (Array.isArray(v) ? v.join('') : (v === null || v === undefined ? '' : String(v)));

/** 题库里的标准答案：空数组/空值视为「题库未给答案」 */
function bankAnswer(snap) {
  const v = snap ? snap.answer : null;
  if (v === null || v === undefined) return null;
  if (Array.isArray(v) && !v.length) return null;
  return v;
}

/** 试卷题目 → ai-answer 需要的 question 结构（题库已删的题跳过） */
function examQuestions(exam) {
  const paper = paperById(exam.paperId);
  if (!paper) return [];
  return (paper.items || []).map((it) => {
    const q = DB.questions.find((x) => x.id === it.qid) || {};
    return {
      qid: it.qid,
      type: q.type || 'single',
      stem: q.stem || '',
      options: optionList(q),
      answer: q.answer,
      analysis: q.analysis,
      scorePoints: q.scorePoints,
      kp: q.kp || [],
      score: it.score,
      group: it.group || ''
    };
  }).filter((q) => q.qid);
}

function buildStandardAnswerSet(exam) {
  const qs = examQuestions(exam);
  if (aiAnswer && typeof aiAnswer.buildStandardAnswers === 'function') {
    let built = null;
    try {
      built = aiAnswer.buildStandardAnswers(qs) || {};
    } catch (e) {
      /* AI 引擎异常不得阻塞成绩发布：记录后走题库兜底 */
      built = null;
      logLine(`AI 标准答案生成失败，降级为题库答案：${e && e.message ? e.message : e}`);
    }
    if (built && Array.isArray(built.items) && built.items.length) {
      return {
        generatedAt: built.generatedAt || iso(now()),
        model: built.model || aiAnswer.AI_ANSWER_MODEL || 'yj-rule-answer-v1',
        source: built.source || 'ai',
        items: built.items.map((x) => ({
          qid: x.qid,
          answer: answerText(x.answer) || '见解析',
          analysis: x.analysis || '暂无解析',
          answerSource: x.answerSource || 'ai',
          confidence: typeof x.confidence === 'number' ? x.confidence : 0.5,
          needsReview: !!x.needsReview
        }))
      };
    }
  }
  /* 降级：直接用题库 answer/analysis，来源统一记 bank，无答案的标待复核 */
  const items = qs.map((q) => ({
    qid: q.qid,
    answer: answerText(q.answer) || '见解析',
    analysis: q.analysis || '该题题库未提供解析，请以教师讲解为准。',
    answerSource: 'bank',
    confidence: q.answer ? 1 : 0,
    needsReview: !q.answer
  }));
  return {
    generatedAt: iso(now()),
    model: 'bank-direct-fallback',
    source: items.some((x) => x.needsReview) ? 'mixed' : 'bank',
    items
  };
}

/**
 * §3.3 自动/手动发布成绩（幂等）
 * 1 已发布直接跳过 → 2 强制交卷 → 3 简答题落地 → 3.5 事件幂等 → 4 标准答案
 * → 5 发布状态 → 6 逐份发准入与事件 → 7 审计 + 落盘
 */
function publishExamScores(exam, opts = {}) {
  if (!exam) return { skipped: true, reason: 'exam_not_found' };
  if (exam.scorePublishStatus === 'published') {
    return { skipped: true, alreadyPublished: true, examId: exam.id, scoresPublishedAt: exam.scoresPublishedAt || null };
  }
  const stamp = iso(now());
  const list = DB.attempts.filter((a) => a.examId === exam.id);

  /* ② 仍在答题中的答卷（考试已结束）按已保存答案强制交卷 */
  let forced = 0;
  list.filter((a) => a.status === 'answering').forEach((a) => { if (forceSubmitAttempt(a, exam, 'publish')) forced += 1; });

  /* ③ 简答题落地：submitted → graded，标记 reviewMode='auto'，阅卷中心仍可改分 */
  let autoGraded = 0;
  list.filter((a) => a.status === 'submitted').forEach((a) => {
    a.status = 'graded';
    a.reviewMode = 'auto';
    a.gradedAt = a.gradedAt || stamp;
    a.updatedAt = stamp;
    a.updatedBy = 'system';
    autoGraded += 1;
  });

  /* ④ 标准答案：AI 依据试卷内容生成，写回考试对象 */
  if (!exam.standardAnswerSet || exam.standardAnswerStatus !== 'ready') {
    exam.standardAnswerSet = buildStandardAnswerSet(exam);
    exam.standardAnswerStatus = 'ready';
  }

  /* ⑤ 发布状态（必须先落，settleOutcome 据此判定不再推迟） */
  exam.scorePublishStatus = 'published';
  exam.scoresPublishedAt = stamp;
  exam.updatedAt = stamp;
  exam.updatedBy = opts.operatorId || 'system';

  /* ⑥ 逐份已判分答卷发准入与事件（eventsPublished 幂等） */
  let events = 0;
  let admissions = 0;
  let graded = 0;
  list.filter((a) => a.status === 'graded').forEach((a) => {
    graded += 1;
    if (a.eventsPublished) return;
    const r = settleOutcome(a, exam, { operatorId: opts.operatorId || '', teacher: opts.teacher });
    if (r.emitted) events += 1;
    if (r.admission && r.admission.id && !r.duplicate) admissions += 1;
  });

  /* ⑦ 审计 + 落盘 */
  audit(opts.operatorName || '', opts.operatorRole || 'system', opts.manual ? '手动发布成绩' : '自动发布成绩', exam.id,
    `「${exam.title}」已判分 ${graded} 份（超时补交卷 ${forced} 份、简答自动落地 ${autoGraded} 份），发事件 ${events} 条、准入 ${admissions} 份，标准答案 ${exam.standardAnswerSet.items.length} 题（${exam.standardAnswerSet.source}）`);
  save();
  return {
    skipped: false,
    examId: exam.id,
    scoresPublishedAt: stamp,
    forced,
    autoGraded,
    graded,
    events,
    admissions,
    standardAnswers: exam.standardAnswerSet.items.length
  };
}

/** §3.4 扫描到期未发布的考试；任何异常只记日志，不打断请求 */
function sweepDueExams() {
  const t = now().getTime();
  let published = 0;
  DB.exams.forEach((e) => {
    if (e.status !== 'published') return;
    if (e.scorePublishStatus === 'published') return;
    if (!e.endAt || new Date(e.endAt).getTime() >= t) return;
    try {
      const r = publishExamScores(e, { operatorId: '', operatorName: '', operatorRole: 'system', auto: true });
      if (!r.skipped) published += 1;
    } catch (err) {
      logLine(`自动发布成绩失败 exam=${e.id}: ${err && err.message ? err.message : err}`);
    }
  });
  return published;
}

/** 学员侧成绩裁剪（§3.6）：未发布时置空分数类字段，保留作答与题目本身 */
function maskAttemptScore(row) {
  row.totalScore = null;
  row.objectiveScore = null;
  row.essayScore = null;
  row.dualPass = null;
  row.level = null;
  row.failReason = null;
  row.totalPassed = null;
  return row;
}

function attemptBrief(a) {
  const exam = examById(a.examId);
  const paper = paperById(a.paperId);
  return {
    id: a.id,
    examId: a.examId,
    examTitle: exam ? exam.title : '',
    examType: exam ? exam.type : '',
    paperTitle: paper ? paper.title : '',
    courseName: (DB.courses.find((c) => c.id === (exam && exam.courseId)) || {}).name || '',
    status: a.status,
    totalScore: a.totalScore,
    objectiveScore: a.objectiveScore,
    essayScore: a.essayScore,
    dualPass: a.dualPass,
    level: a.level,
    passLine: paper ? round1(paper.totalScore * paper.passRate) : 70,
    submittedAt: a.submittedAt,
    eventCount: (a.events || []).length,
    failReason: a.failReason
  };
}

/* 判断题在题库中以 answer=T/F 存储、不带选项行；答题与导出统一用标准二选一补齐 */
const JUDGE_OPTIONS = [{ id: 'T', content: '正确' }, { id: 'F', content: '错误' }];

function optionList(q) {
  const list = Array.isArray(q && q.options) ? q.options.filter((o) => o && o.id) : [];
  if (list.length) return list.map((o) => ({ id: o.id, content: o.content }));
  if (q && q.type === 'judge') return JUDGE_OPTIONS.map((o) => ({ ...o }));
  return [];
}

function snapshotOf(paper, seedNum) {
  return paper.items.map((it) => {
    const q = DB.questions.find((x) => x.id === it.qid);
    let options = optionList(q);
    const exam = DB.exams.find((e) => e.paperId === paper.id);
    if (exam && exam.shuffleOption && options.length) options = seededShuffle(options, seedNum + it.qid.length);
    return {
      qid: q.id,
      type: q.type,
      stem: q.stem,
      options,
      score: it.score,
      group: it.group,
      answer: q.answer,
      analysis: q.analysis,
      kp: q.kp,
      scorePoints: q.scorePoints,
      chapterId: q.chapterId,
      difficulty: q.difficulty
    };
  });
}

/**
 * 审计留痕（§7.4 / §8.1）
 * role 只允许 student / teacher / admin 三个可登录角色；系统自动动作不是「角色」，
 * 单独用 actorType='system' 标记，避免在数据字典里出现第四种角色编码。
 */
function audit(actor, role, action, target, detail) {
  const isSystem = !role || role === 'system';
  DB.audits.unshift({
    id: uid('au'), at: iso(now()),
    actor: actor || '系统',
    role: isSystem ? '' : role,
    actorType: isSystem ? 'system' : 'user',
    action, target, detail
  });
  save();
}

function issueAdmission(attempt, exam, teacher) {
  const exist = DB.admissions.find((x) => x.userId === attempt.userId && x.examId === exam.id);
  const issued = now();
  const expire = new Date(issued);
  expire.setFullYear(expire.getFullYear() + 1);
  const u = userById(attempt.userId);
  if (exist) {
    const upgrade = attempt.totalScore > exist.score;
    if (upgrade) {
      Object.assign(exist, {
        score: attempt.totalScore,
        level: attempt.level,
        attemptId: attempt.id,
        issuedAt: iso(issued),
        expireAt: iso(expire),
        status: 'active',
        updatedAt: iso(issued),
        updatedBy: teacher ? teacher.id : attempt.userId
      });
    }
    return { admission: exist, created: false, upgraded: upgrade };
  }
  const adm = {
    id: uid('adm'),
    userId: attempt.userId,
    userName: u.name,
    examId: exam.id,
    examTitle: exam.title,
    attemptId: attempt.id,
    abilityScope: exam.abilityScope || [],
    score: attempt.totalScore,
    level: attempt.level,
    issuedAt: iso(issued),
    expireAt: iso(expire),
    status: 'active',
    revokedReason: '',
    createdAt: iso(issued),
    updatedAt: iso(issued),
    createdBy: teacher ? teacher.id : 'system',
    updatedBy: teacher ? teacher.id : 'system'
  };
  DB.admissions.push(adm);
  return { admission: adm, created: true };
}

/* ---------------- AI 命题（本地命题引擎 + 可切换模型） ---------------- */
function genCandidates(chapter, kps, params) {
  const out = [];
  const others = DB.chapters.flatMap((c) => c.kps).filter((k) => !kps.find((x) => x.id === k.id));
  const pickOther = (i) => others[(i * 7 + 3) % others.length];

  kps.forEach((kp, idx) => {
    const bodySent = chapter.body.join(' ');
    const stemSource = kp.brief;
    // 单选：正确项为知识点定义，干扰项取自其它知识点的定义
    // 干扰项取自其它知识点的表述，正确项位置随知识点序号轮转，避免答案恒为 A
    const distractors = [pickOther(idx).brief, pickOther(idx + 1).brief, pickOther(idx + 2).brief].filter((x) => x !== stemSource);
    const correctIdx = idx % 4;
    const contents = [];
    let di = 0;
    for (let i = 0; i < 4; i++) contents.push(i === correctIdx ? stemSource : distractors[di++ % distractors.length]);
    const opts = contents.map((content, i) => ({ id: ['A', 'B', 'C', 'D'][i], content }));
    const single = {
      type: 'single',
      stem: `关于「${kp.name}」，下列表述正确的是？`,
      options: opts,
      answer: ['A', 'B', 'C', 'D'][correctIdx],
      analysis: `${stemSource}。其余选项分别描述的是「${pickOther(idx).name}」「${pickOther(idx + 1).name}」等其他知识点。`,
      kp: [kp.id],
      difficulty: 'medium',
      score: 5,
      sourceType: 'ai',
      scorePoints: [],
      fromBody: bodySent.includes(stemSource.slice(0, 6)) ? '正文原句' : '正文改写'
    };
    out.push(single);

    // 判断题：改写正文陈述，制造错误项
    const wrongVersion = stemSource.replace(/不|必须|只能|禁止/, (m) => (m === '不' ? '一定' : m === '必须' ? '无需' : m === '只能' ? '可以' : '允许'));
    const isTrue = wrongVersion === stemSource;
    out.push({
      type: 'judge',
      stem: `判断：${wrongVersion}。`,
      options: [],
      answer: isTrue ? 'T' : 'F',
      analysis: isTrue ? `与章节正文一致：${stemSource}。` : `题干与正文相反，正文表述为：${stemSource}。`,
      kp: [kp.id],
      difficulty: 'easy',
      score: 5,
      sourceType: 'ai',
      scorePoints: [],
      fromBody: '正文改写'
    });

    // 填空题：挖掉知识点名称本身，答案即知识点术语
    const blankStem = stemSource.includes(kp.name)
      ? stemSource.replace(kp.name, '____')
      : `本节要求掌握的知识点「____」，其要点为：${stemSource}。`;
    out.push({
      type: 'blank',
      stem: `填空：${blankStem}`,
      options: [],
      answer: [[kp.name]],
      analysis: `该空对应知识点名称「${kp.name}」，正文依据：${stemSource}。`,
      kp: [kp.id],
      difficulty: 'medium',
      score: 5,
      sourceType: 'ai',
      scorePoints: [],
      fromBody: '正文原句'
    });

    if (idx < 2) {
      out.push({
        type: 'essay',
        stem: `结合本章内容，简述「${kp.name}」在实际业务中的作用与注意事项。`,
        options: [],
        answer: null,
        analysis: '按知识点定义与业务场景要点给分，答出作用与注意事项两条主线即可。',
        kp: [kp.id],
        difficulty: 'hard',
        score: 10,
        sourceType: 'ai',
        scorePoints: [
          { text: `准确说明「${kp.name}」的定义或要求`, keywords: [kp.name.slice(0, 4), kp.name.slice(0, 2)], weight: 0.4 },
          { text: '结合业务场景说明作用', keywords: ['业务', '场景', '作用', '用于'], weight: 0.35 },
          { text: '指出落地时的注意事项或常见错误', keywords: ['注意', '风险', '避免', '问题'], weight: 0.25 }
        ],
        fromBody: '正文改写'
      });
    }
  });

  // 按题型/难度分布裁剪
  const want = params.count || 12;
  const typeOrder = Object.keys(params.typeRatio || {}).sort((a, b) => (params.typeRatio[b] || 0) - (params.typeRatio[a] || 0));
  let picked = [];
  typeOrder.forEach((t) => {
    const quota = Math.round(want * (params.typeRatio[t] || 0) / 100);
    picked = picked.concat(out.filter((q) => q.type === t).slice(0, quota));
  });
  if (picked.length < want) {
    out.forEach((q) => {
      if (picked.length < want && !picked.includes(q)) picked.push(q);
    });
  }
  picked = picked.slice(0, want);

  // 四道自检 + 相似度判重
  return picked.map((c, i) => {
    const cand = { ...c, id: `cand_${i + 1}` };
    const issues = [];
    // 单选干扰项互斥性校验（模拟真实模型的偶发错误）
    if (cand.type === 'single') {
      const dup = cand.options.find((o, oi) => cand.options.some((p, pi) => pi !== oi && p.content === o.content));
      if (dup) issues.push({ code: 'exclusive', text: '干扰项与正确项重复，选项不互斥' });
    }
    const chk = selfCheck(cand);
    const sims = DB.questions
      .map((q) => ({ qid: q.id, stem: q.stem, sim: similarity(q.stem, cand.stem) }))
      .sort((a, b) => b.sim - a.sim);
    const top = sims[0];
    const dupHit = top && top.sim >= 0.9;
    return {
      ...cand,
      checked: chk.ok && !dupHit,
      issues: [...chk.issues, ...(dupHit ? [{ code: 'dup', text: `与题库题目相似度 ${Math.round(top.sim * 100)}%，判定重复` }] : [])],
      duplicate: dupHit ? { qid: top.qid, stem: top.stem, sim: top.sim } : null,
      trace: {
        courseId: chapter.courseId,
        chapterId: chapter.id,
        chapterName: chapter.name,
        bodyHash: crypto.createHash('md5').update(chapter.body.join('')).digest('hex').slice(0, 12),
        jobId: '',
        model: 'yj-local-generator-v1'
      }
    };
  });
}

function jobProgress(job) {
  const elapsed = Date.now() - new Date(job.createdAt).getTime();
  const stages = [
    { t: 0, name: '拉取章节正文与知识点' },
    { t: 700, name: '文本切片与知识点绑定' },
    { t: 1500, name: '模型生成候选题' },
    { t: 2600, name: '四道自检与相似度去重' },
    { t: 3600, name: '等待教师审核' }
  ];
  let idx = 0;
  stages.forEach((s, i) => {
    if (elapsed >= s.t) idx = i;
  });
  return { stage: stages[idx].name, index: idx, percent: Math.min(100, Math.round(((idx + 1) / stages.length) * 100)), done: idx >= 3 };
}

/* 对外的任务状态统一走平台数据字典（§9.2）：in_progress / completed
   内部仍保留 running / done / reviewed 三个持久化取值，避免历史数据需要迁移 */
function jobStatusOut(job) {
  if (job.status === 'done' || job.status === 'reviewed' || job.status === 'completed') return 'completed';
  return 'in_progress';
}

/* ---------------- 五平台约束：鉴权与分页助手（§8.2/§10.2） ---------------- */
class HttpError extends Error {
  constructor(code, message, httpCode = 200) { super(message); this.code = code; this.httpCode = httpCode; }
}
function need(me, expired, perm) {
  if (!me) throw new HttpError(expired ? 'AUTH_TOKEN_EXPIRED' : 'AUTH_REQUIRED', expired ? '登录状态已过期，请重新登录' : '未登录', 401);
  if (perm && !(me.permissions || []).includes(perm)) throw new HttpError('FORBIDDEN', `缺少权限点 ${perm}`, 403);
}
function paginate(list, url) {
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize')) || 20));
  return { items: list.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: list.length };
}

/* ---------------- 五平台约束：统一业务事件 + 出站投递与失败留痕（§11.3/§11.4） ---------------- */
function emitBusiness(eventType, operatorId, data) {
  const ev = { eventId: uid('evt'), eventType, occurredAt: iso(now()), sourcePlatform: CONFIG.sourcePlatform, operatorId: operatorId || '', data: data || {} };
  DB.events.unshift(ev);
  const ob = {
    eventId: ev.eventId, eventType,
    target: CONFIG.event.baseUrl || '(未配置事件总线 EVENT_BASE_URL)',
    status: CONFIG.event.baseUrl ? 'pending' : 'skipped',
    attempts: 0, lastAt: null, lastError: '',
    payloadDigest: crypto.createHash('sha1').update(JSON.stringify(ev)).digest('hex').slice(0, 12),
    createdAt: ev.occurredAt
  };
  DB.outbox.unshift(ob);
  if (CONFIG.event.baseUrl) dispatchOutbox(ob, ev);
  return ev;
}
function dispatchOutbox(ob, ev) {
  ob.status = 'delivering';
  ob.attempts += 1;
  ob.lastAt = iso(now());
  httpJson('POST', CONFIG.event.baseUrl.replace(/\/$/, '') + CONFIG.event.ingestPath, { 'X-Platform-Key': CONFIG.platformKey }, ev, 5000).then((r) => {
    if (r.status >= 200 && r.status < 300) ob.status = 'delivered';
    else { ob.status = 'failed'; ob.lastError = `HTTP ${r.status} ${r.error || ''}`.trim(); }
    save();
  });
}
function httpJson(method, urlStr, headers, payload, timeoutMs = 5000) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === 'https:' ? require('node:https') : http;
      const data = payload ? JSON.stringify(payload) : null;
      const rq = mod.request({
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': Buffer.byteLength(data) } : {}, headers || {}),
        timeout: timeoutMs
      }, (rs) => {
        let raw = '';
        rs.on('data', (c) => (raw += c));
        rs.on('end', () => { try { resolve({ status: rs.statusCode, body: JSON.parse(raw) }); } catch (e) { resolve({ status: rs.statusCode, body: raw }); } });
      });
      rq.on('timeout', () => { rq.destroy(); resolve({ status: 0, body: null, error: 'timeout' }); });
      rq.on('error', (e) => resolve({ status: 0, body: null, error: e.message }));
      if (data) rq.write(data);
      rq.end();
    } catch (e) { resolve({ status: 0, body: null, error: e.message }); }
  });
}

/* ---------------- 五平台约束：SSO 客户端 + 联调 Mock 认证中心（§7） ---------------- */
const ssoCodes = new Map();
const ssoTokens = new Map();
const ssoStates = new Map();
function ssoUserInfo(u) {
  return {
    userId: u.id,
    studentNo: u.studentNo || (u.role === 'student' ? u.account : null),
    realName: u.name,
    roles: [u.role],
    permissions: u.permissions || ROLE_PERMISSIONS[u.role] || [],
    organizationId: u.organizationId || null,
    classId: u.classId || null
  };
}
function ssoMock(req, res, url, method, p) {
  if (CONFIG.sso.mode !== 'mock') return fail(res, 'NOT_FOUND', '当前未启用 Mock 认证中心', 404);
  if (p === '/sso/oauth/authorize' && method === 'GET') {
    const redirectUri = url.searchParams.get('redirect_uri') || '';
    const state = url.searchParams.get('state') || '';
    /* §7.4 白名单外一律拒绝，避免授权码被引导到第三方地址 */
    if (!isAllowedRedirect(redirectUri, req)) return fail(res, 'VALIDATION_ERROR', '回调地址未登记，拒绝授权', 400);
    const rows = DB.users.map((u) =>
      `<a class="b" href="/sso/oauth/consent?uid=${u.id}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}"><span class="dot" style="background:${u.avatarColor}"></span><b>${u.name}</b><i>${u.role} · ${u.account}</i></a>`).join('');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>警院统一认证中心（联调 Mock）</title>
<style>body{font-family:"Microsoft YaHei",system-ui;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e1526;color:#e7edf7}
.card{width:420px;background:#141d33;border:1px solid #26324d;border-radius:14px;padding:28px 30px}
h1{font-size:19px;margin:0 0 4px}.tip{color:#8fa1c0;font-size:12px;margin:4px 0 18px}
.b{display:flex;align-items:center;gap:10px;padding:11px 12px;border:1px solid #26324d;border-radius:10px;margin-bottom:9px;color:#e7edf7;text-decoration:none;transition:.15s}
.b:hover{border-color:#3f6fff;background:#182540}
.dot{width:10px;height:10px;border-radius:50%;flex:none}.b i{margin-left:auto;font-style:normal;color:#8fa1c0;font-size:12px}</style></head>
<body><div class="card"><h1>警院统一认证中心</h1><p class="tip">OAuth 2.1 授权码模式 · 联调 Mock（生产环境由论坛平台提供本服务）</p><p class="tip">client_id=${CONFIG.sso.clientId} · state=${state || '-'}</p>${rows}</div></body></html>`);
    return;
  }
  if (p === '/sso/oauth/consent' && method === 'GET') {
    const uidv = url.searchParams.get('uid') || '';
    const redirectUri = url.searchParams.get('redirect_uri') || '';
    const state = url.searchParams.get('state') || '';
    const u = userById(uidv);
    if (!u || !redirectUri) return fail(res, 'VALIDATION_ERROR', '授权参数无效', 400);
    if (!isAllowedRedirect(redirectUri, req)) return fail(res, 'VALIDATION_ERROR', '回调地址未登记，拒绝下发授权码', 400);
    const code = crypto.randomBytes(12).toString('hex');
    ssoCodes.set(code, { userId: u.id, redirectUri, exp: Date.now() + 5 * 60000 });
    const joiner = redirectUri.includes('?') ? '&' : '?';
    res.writeHead(302, { Location: `${redirectUri}${joiner}code=${code}&state=${encodeURIComponent(state)}` });
    res.end();
    return;
  }
  if (p === '/sso/oauth/token' && method === 'POST') {
    body(req).then((b) => {
      const rec = ssoCodes.get(b.code || '');
      ssoCodes.delete(b.code || '');
      if (!rec || rec.exp < Date.now()) return fail(res, 'AUTH_REQUIRED', '授权码无效、过期或已使用', 400);
      if ((b.clientId || b.client_id) !== CONFIG.sso.clientId || (b.clientSecret || b.client_secret) !== CONFIG.sso.clientSecret) {
        return fail(res, 'AUTH_REQUIRED', '客户端凭证无效', 401);
      }
      /* RFC 6749 §4.1.3：换票时的 redirect_uri 必须与授权时一致 */
      if (b.redirect_uri && b.redirect_uri !== rec.redirectUri) return fail(res, 'VALIDATION_ERROR', '回调地址与授权时不一致', 400);
      const at = 'at_' + crypto.randomBytes(16).toString('hex');
      const rt = 'rt_' + crypto.randomBytes(16).toString('hex');
      ssoTokens.set(at, { userId: rec.userId, exp: Date.now() + 7200 * 1000 });
      return raw(res, 200, { access_token: at, token_type: 'Bearer', expires_in: 7200, refresh_token: rt, scope: 'openid exam' });
    });
    return;
  }
  if (p === '/sso/oauth/userinfo' && method === 'GET') {
    const at = (req.headers.authorization || '').replace('Bearer ', '');
    const rec = ssoTokens.get(at);
    if (!rec || rec.exp < Date.now()) return fail(res, 'AUTH_TOKEN_EXPIRED', '访问令牌无效或已过期', 401);
    const u = userById(rec.userId);
    if (!u) return fail(res, 'NOT_FOUND', '用户不存在', 404);
    return raw(res, 200, ssoUserInfo(u));
  }
  return fail(res, 'NOT_FOUND', '未知认证端点', 404);
}

/* ---------------- 路由 ---------------- */
/* §14：跨域由部署方确认。默认同源部署不带 CORS 头；需要跨域时用 YJ_CORS_ORIGINS 显式列白名单
   （新增 httpOnly Cookie 后不能再回 `*`，否则浏览器会拒绝携带凭证） */
const CORS_ORIGINS = (process.env.YJ_CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
function corsHeaders(res) {
  const origin = (res.req && res.req.headers.origin) || '';
  if (!origin || !CORS_ORIGINS.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Platform-Key',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'Vary': 'Origin'
  };
}

function json(res, httpCode, body) {
  const rid = res.rid || crypto.randomUUID().slice(0, 8);
  const data = JSON.stringify(Object.assign({ requestId: rid }, body));
  res.writeHead(httpCode, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Expose-Headers': 'X-Request-Id',
    'X-Request-Id': rid,
    'Cache-Control': 'no-store'
  }, corsHeaders(res)));
  res.end(data);
}
/* §10.1 统一响应：code/message/data/requestId */
const ok = (res, data) => json(res, 200, { code: 'OK', message: 'success', data });
const fail = (res, code, msg, httpCode = 200) => json(res, httpCode, { code, message: msg, data: null });
/* OAuth 协议端点按 RFC 6749 返回原始载荷（不做平台信封，保证与真实认证中心互通） */
const raw = (res, httpCode, body) => {
  const rid = res.rid || crypto.randomUUID().slice(0, 8);
  res.writeHead(httpCode, { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-Id': rid, 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function body(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/* ---------- §7.2.4 刷新令牌承载：httpOnly Cookie，前端不持有长期凭证 ---------- */
const RT_COOKIE = 'yj_rt';
const RT_MAX_AGE = 7 * 24 * 3600;
function readCookie(req, name) {
  const parts = String(req.headers.cookie || '').split(';');
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
function setRefreshCookie(req, res, token, maxAge = RT_MAX_AGE) {
  const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || !!req.socket.encrypted;
  const cookie = `${RT_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : cookie);
}

/* §7.4 回调地址白名单：只允许本平台回调路径 + 当前主机（或 YJ_SSO_REDIRECT_HOSTS 追加的主机） */
function isAllowedRedirect(uri, req) {
  if (!uri) return false;
  let u;
  try {
    u = new URL(uri, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    return false;
  }
  const sameOrigin = u.host === (req.headers.host || '');
  return u.pathname === CONFIG.sso.redirectPath && (sameOrigin || CONFIG.sso.redirectHosts.includes(u.host));
}

/* ---------------- 静态资源 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, res, pathname) {
  // React Router basename 为 /yj，根路径直接 302 进平台
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(302, { Location: '/yj/login' });
    res.end();
    return true;
  }
  if (!fs.existsSync(DIST)) {
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h3>前端产物缺失</h3><p>请先执行 build-front.bat 生成 dist 目录。</p>');
    return true;
  }
  const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  let file = path.join(DIST, rel);
  // 防目录穿越
  if (!file.startsWith(DIST)) file = path.join(DIST, 'index.html');
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    // 带扩展名的资源不存在 -> 404；其余当作前端路由，回退 index.html
    const looksLikeAsset = /\.[a-z0-9]{2,5}$/i.test(pathname);
    if (looksLikeAsset && stat === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return true;
    }
    file = path.join(DIST, 'index.html');
    try {
      stat = fs.statSync(file);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('index.html missing');
      return true;
    }
  }
  const ext = path.extname(file).toLowerCase();
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return true;
  }
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    ETag: etag,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=604800'
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  let p = url.pathname.replace(/\/$/, '');
  const method = req.method;
  // 同源部署：前端仍按 /yjapi 调用，这里直接剥掉前缀
  if (p === '/yjapi') p = '';
  else if (p.startsWith('/yjapi/')) p = p.slice(6);
  res.rid = crypto.randomUUID().slice(0, 8);
  if (method === 'OPTIONS') return json(res, 204, {});

  /* Mock 认证中心（§7：生产环境由论坛平台提供，本 Mock 仅供联调） */
  if (p.startsWith('/sso/oauth')) return ssoMock(req, res, url, method, p);

  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const session = verify(token);
  const expired = !!(session && session.expired);
  const me = session && !session.expired ? userById(session.u) : null;

  // 非接口请求（页面、静态资源）一律走静态托管
  if (!p.startsWith('/api') && (method === 'GET' || method === 'HEAD')) {
    return serveStatic(req, res, url.pathname === '/yjapi' ? '/' : url.pathname);
  }

  try {
    /* ---- 基础 ---- */
    if (p === '/api/v1/health') return ok(res, { ok: true, at: iso(now()) });
    if (p === '/api/v1/meta') {
      return ok(res, {
        title: '警院智慧考试平台',
        subtitle: 'Smart Examination Platform · EXAM-SRS-V1.0',
        appCode: CONFIG.appCode,
        sourcePlatform: CONFIG.sourcePlatform,
        ssoMode: CONFIG.sso.mode,
        statusDict: {
          draft: '草稿', pending: '待审核', approved: '已通过', rejected: '已驳回',
          published: '已发布', offline: '已下架', archived: '已归档',
          in_progress: '进行中', completed: '已完成', failed: '已失败',
          answering: '答题中', submitted: '待阅卷', graded: '成绩已生效',
          active: '有效', used: '已使用', revoked: '已撤销', expired: '已过期',
          delivering: '投递中', delivered: '已投递', skipped: '已跳过', processed: '已处理'
        },
        permissions: ROLE_PERMISSIONS,
        eventTypes: REGISTERED_EVENTS,
        courses: DB.courses,
        chapters: DB.chapters.map((c) => ({ id: c.id, name: c.name, courseId: c.courseId, order: c.order, kps: c.kps })),
        examTypes: [
          { value: 'chapter_quiz', label: '章节随堂测', desc: '章节学习完成后解锁，不发放准入资格' },
          { value: 'skill_exam', label: '专项技能卷', desc: '自主报考，量化专项能力' },
          { value: 'admission_exam', label: '项目准入卷', desc: '工坊任务要求时报考，发放准入资格' }
        ],
        questionTypes: [
          { value: 'single', label: '单选题' },
          { value: 'multiple', label: '多选题' },
          { value: 'judge', label: '判断题' },
          { value: 'blank', label: '填空题' },
          { value: 'essay', label: '简答题' }
        ],
        policy: { passRate: 0.7, groupThreshold: 0.6, aiReviewThreshold: 0.75, admissionMonths: 12, similarity: 0.9 },
        accounts: DB.users.map((u) => ({ account: u.account, name: u.name, role: u.role, dept: u.dept }))
      });
    }

    /* ---- 统一登录（§7：OAuth 2.1 授权码模式；平台不自建账号密码体系、不保存密码） ---- */
    if (p === '/api/v1/sso/url' && method === 'GET') {
      const rawBack = url.searchParams.get('redirect') || '/yj/hall';
      /* 登录后跳转只允许站内相对路径，避免被拼成外部地址 */
      const back = rawBack.startsWith('/') && !rawBack.startsWith('//') ? rawBack : '/yj/hall';
      const state = crypto.randomBytes(8).toString('hex');
      ssoStates.set(state, { redirect: back, exp: Date.now() + 10 * 60000 });
      const host = `http://${req.headers.host || '127.0.0.1'}`;
      const redirectUri = `${host}/yj/sso/callback`;
      const qs = `response_type=code&client_id=${encodeURIComponent(CONFIG.sso.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=openid&state=${state}`;
      const authorizeUrl = CONFIG.sso.mode === 'mock' ? `/sso/oauth/authorize?${qs}` : `${CONFIG.sso.baseUrl}/oauth/authorize?${qs}`;
      return ok(res, { authorizeUrl, state, redirectUri, mode: CONFIG.sso.mode });
    }
    if (p === '/api/v1/sso/exchange' && method === 'POST') {
      const b = await body(req);
      if (!b.code) return fail(res, 'VALIDATION_ERROR', '缺少授权码 code');
      const st = ssoStates.get(b.state || '');
      if (!st || st.exp < Date.now()) return fail(res, 'AUTH_REQUIRED', '登录状态校验失败（state 无效或已过期）', 401);
      ssoStates.delete(b.state);
      const host = `http://${req.headers.host || '127.0.0.1'}`;
      const tokenResp = await httpJson('POST', `${CONFIG.sso.baseUrl}/oauth/token`, {}, {
        grant_type: 'authorization_code', code: b.code,
        client_id: CONFIG.sso.clientId, client_secret: CONFIG.sso.clientSecret,
        redirect_uri: `${host}/yj/sso/callback`
      });
      if (tokenResp.status === 0) return fail(res, 'SERVICE_UNAVAILABLE', `认证中心不可用：${tokenResp.error || '网络错误'}`);
      if (tokenResp.status !== 200 || !tokenResp.body || !tokenResp.body.access_token) {
        logLine(`sso exchange token 失败 status=${tokenResp.status} body=${JSON.stringify(tokenResp.body).slice(0, 200)} err=${tokenResp.error || ''}`);
        return fail(res, 'AUTH_REQUIRED', '授权码换取令牌失败', 401);
      }
      const uiResp = await httpJson('GET', `${CONFIG.sso.baseUrl}/oauth/userinfo`, { Authorization: `Bearer ${tokenResp.body.access_token}` }, null);
      if (uiResp.status !== 200 || !uiResp.body || !uiResp.body.userId) return fail(res, 'AUTH_REQUIRED', '获取统一用户信息失败', 401);
      const info = uiResp.body;
      let u = userById(info.userId);
      if (!u) {
        u = {
          id: info.userId, account: info.studentNo || info.userId, name: info.realName || info.userId,
          role: (Array.isArray(info.roles) && info.roles[0]) || 'student', dept: '', avatarColor: '#1e5eff',
          completed: [], points: 0, studentNo: info.studentNo || '',
          organizationId: info.organizationId || '', classId: info.classId || ''
        };
        DB.users.push(u);
      }
      /* §7.3：角色与权限点以认证中心返回为准，本平台只在缺失时按角色表兜底 */
      u.role = (Array.isArray(info.roles) && info.roles[0]) || u.role;
      if (Array.isArray(info.permissions) && info.permissions.length) u.permissions = info.permissions.slice();
      setUserPerms(u);
      const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
      const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
      DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()) });
      if (DB.sessions.length > 200) DB.sessions = DB.sessions.slice(-100);
      audit(u.name, u.role, '统一登录', u.id, `经认证中心（${CONFIG.sso.mode}）建立本地会话`);
      save();
      /* §7.2.4 长期凭证只经 httpOnly Cookie 下发给浏览器，响应体不放 refreshToken */
      setRefreshCookie(req, res, refreshToken);
      return ok(res, { accessToken, expiresIn: 7200, user: ssoUserInfo(u), redirect: st.redirect });
    }
    if (p === '/api/v1/sso/refresh' && method === 'POST') {
      const b = await body(req);
      const presented = b.refreshToken || readCookie(req, RT_COOKIE);
      const rec = DB.sessions.find((x) => x.token === presented && !x.revoked && x.exp > Date.now());
      if (!rec) return fail(res, 'AUTH_TOKEN_EXPIRED', '续期凭证无效或已过期', 401);
      rec.revoked = true;
      const u = userById(rec.userId);
      if (!u) return fail(res, 'AUTH_TOKEN_EXPIRED', '用户不存在', 401);
      const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
      const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
      DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()) });
      audit(u.name, u.role, '令牌续期', u.id, '刷新令牌轮换');
      save();
      setRefreshCookie(req, res, refreshToken);
      return ok(res, { accessToken, expiresIn: 7200 });
    }
    if (p === '/api/v1/auth/logout' && method === 'POST') {
      const b = await body(req);
      const presented = b.refreshToken || readCookie(req, RT_COOKIE);
      /* 只注销本次会话对应的令牌；不能因为没传 token 就把所有人的会话全清掉 */
      if (presented) DB.sessions.forEach((x) => { if (x.token === presented) x.revoked = true; });
      if (me) audit(me.name, me.role, '退出登录', me.id, '本地会话已清理，统一退出见 endSessionUrl');
      save();
      setRefreshCookie(req, res, '', 0);
      const endSessionUrl = CONFIG.sso.mode === 'mock' ? '/yj/login' : `${CONFIG.sso.baseUrl}/protocol/logout`;
      return ok(res, { endSessionUrl });
    }
    if (p === '/api/v1/me') {
      need(me, expired);
      return ok(res, {
        userId: me.id,
        studentNo: me.studentNo || (me.role === 'student' ? me.account : null),
        realName: me.name,
        roles: [me.role],
        permissions: me.permissions || [],
        organizationId: me.organizationId || null,
        classId: me.classId || null,
        account: me.account,
        dept: me.dept,
        avatarColor: me.avatarColor,
        admissions: DB.admissions.filter((a) => a.userId === me.id).length
      });
    }

    /* ---- 考试门户 ---- */
    if (p === '/api/v1/hall') {
      need(me, expired);
      /* 懒触发：单请求/测试环境没有长驻定时器，进大厅先扫一遍到期考试（契约 §3.4） */
      sweepDueExams();
      /* 学生端只接收「已发布」考试；草稿/已下架/未通过审核的考试不进入大厅 */
      const list = DB.exams
        .filter((e) => e.status === 'published' && (e.reviewStatus || 'approved') !== 'rejected')
        .map((e) => examCard(e, me.id));
      return ok(res, {
        courses: DB.courses,
        exams: list.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || ''))),
        stats: {
          available: list.filter((x) => x.unlocked).length,
          answering: list.filter((x) => x.phase === 'answering').length,
          pendingPublish: list.filter((x) => x.phase === 'ended_pending_publish').length,
          done: list.filter((x) => x.bestScore !== null).length,
          admissions: DB.admissions.filter((a) => a.userId === me.id && a.status === 'active').length
        }
      });
    }

    let m = p.match(/^\/api\/v1\/exams\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired);
      sweepDueExams();
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const paper = paperById(exam.paperId);
      const card = examCard(exam, me.id);
      const w = examWindow(exam);
      /* §3.6 侧路封堵：学员未到发布时刻，历次作答的分数与达标结果一律置空 */
      const hideScore = me.role === 'student' && !scoreVisibleFor(exam);
      const history = attemptsOf(me.id).filter((a) => a.examId === exam.id).map((a) => {
        const row = attemptBrief(a);
        row.scoreVisible = !hideScore;
        row.publishAt = exam.endAt || '';
        return hideScore ? maskAttemptScore(row) : row;
      });
      const typeDist = {};
      const groupCounts = {};
      paper.items.forEach((it) => {
        const q = DB.questions.find((x) => x.id === it.qid);
        typeDist[q.type] = (typeDist[q.type] || 0) + 1;
        groupCounts[it.group] = (groupCounts[it.group] || 0) + 1;
      });
      return ok(res, {
        ...card,
        paperDesc: paper.paperDesc,
        typeDist,
        groupCounts,
        passLine: round1(paper.totalScore * paper.passRate),
        /* 追加 §3.1 window 字段（card 已带一份，这里保证不依赖 card 结构也齐全） */
        phase: w.phase,
        startAt: w.startAt,
        endAt: w.endAt,
        canAnswer: w.canAnswer,
        canViewScore: hideScore ? false : w.canViewScore,
        scorePublishStatus: w.scorePublishStatus,
        scoresPublishedAt: w.scoresPublishedAt,
        publishAt: w.publishAt,
        secondsToStart: w.secondsToStart,
        secondsToEnd: w.secondsToEnd,
        secondsToPublish: w.secondsToPublish,
        publishHint: publishHint(exam),
        rules: {
          allowBacktrack: exam.allowBacktrack,
          shuffleQuestion: exam.shuffleQuestion,
          shuffleOption: exam.shuffleOption,
          cheatLevel: exam.cheatLevel,
          answerPolicy: exam.answerPolicy,
          partialScore: true,
          retryLimit: '不限次数，取历次最高分',
          publishPolicy: exam.publishPolicy || 'at_end',
          scorePublishAt: exam.endAt || '',
          scoreRuleText: scoreReleased(exam)
            ? `成绩已于 ${fmtAt(exam.scoresPublishedAt)} 统一发布，标准答案同时开放`
            : `成绩与标准答案于统一结束时间 ${fmtAt(exam.endAt)} 后统一发布`
        },
        history
      });
    }

    /* §3.2 标准答案（教师/管理员可直接看；学员需本人已交卷且成绩已发布） */
    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/standard-answers$/);
    if (m && method === 'GET') {
      need(me, expired);
      sweepDueExams();
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const isStaff = me.role !== 'student';
      if (!isStaff) {
        const mine = DB.attempts.some((a) => a.examId === exam.id && a.userId === me.id && a.status !== 'answering');
        if (!mine) return fail(res, 'FORBIDDEN', '请先完成本场考试并交卷，才能查看标准答案', 403);
      }
      if (!scoreVisibleFor(exam)) {
        return fail(res, 'BUSINESS_ERROR', `成绩尚未发布，标准答案将在 ${fmtAt(exam.endAt)} 开放`);
      }
      if (!exam.standardAnswerSet || exam.standardAnswerStatus !== 'ready') {
        exam.standardAnswerSet = buildStandardAnswerSet(exam);
        exam.standardAnswerStatus = 'ready';
        exam.updatedAt = iso(now());
        audit('系统', 'system', '生成标准答案', exam.id,
          `「${exam.title}」按需生成标准答案 ${exam.standardAnswerSet.items.length} 题（来源 ${exam.standardAnswerSet.source}）`);
        save();
      }
      const set = exam.standardAnswerSet;
      const byQid = new Map((set.items || []).map((x) => [x.qid, x]));
      const paper = paperById(exam.paperId) || { groups: [] };
      const items = examQuestions(exam).map((q, i) => {
        const hit = byQid.get(q.qid) || {};
        return {
          no: i + 1,
          qid: q.qid,
          type: q.type,
          stem: q.stem,
          options: q.options || [],
          score: q.score,
          groupName: ((paper.groups || []).find((g) => g.id === q.group) || {}).name || '',
          standardAnswer: hit.answer || answerText(q.answer) || '见解析',
          analysis: hit.analysis || q.analysis || '',
          answerSource: hit.answerSource || 'bank',
          confidence: typeof hit.confidence === 'number' ? hit.confidence : 1,
          needsReview: !!hit.needsReview,
          kp: q.kp || []
        };
      });
      return ok(res, {
        examId: exam.id,
        title: exam.title,
        publishAt: exam.endAt || '',
        generatedAt: set.generatedAt || '',
        model: set.model || '',
        source: set.source || 'bank',
        scoresPublishedAt: exam.scoresPublishedAt || null,
        items
      });
    }

    /* §3.2 手动/兜底发布成绩（幂等） */
    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/publish-scores$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      /* 阶段守卫：成绩与标准答案的解锁时刻是统一结束时间，正常路径不得提前开放。
         确需提前（如应急补发）时显式传 force=true，并留下审计差异。 */
      const b = await body(req).catch(() => ({}));
      const prePhase = examPhase(exam);
      if (prePhase !== 'ended_pending_publish' && prePhase !== 'published' && exam.scorePublishStatus !== 'published' && !(b && b.force === true)) {
        return fail(res, 'BUSINESS_ERROR',
          prePhase === 'before_start'
            ? `考试尚未开考（${fmtAt(exam.startAt)}），不能发布成绩`
            : `考试尚未结束（${fmtAt(exam.endAt)}），成绩将与标准答案在结束后统一发布`);
      }
      const r = publishExamScores(exam, { operatorId: me.id, operatorName: me.name, operatorRole: me.role, teacher: me, manual: true });
      if (r.skipped) {
        return ok(res, {
          examId: exam.id, alreadyPublished: true, skipped: true,
          scoresPublishedAt: exam.scoresPublishedAt || null,
          scorePublishStatus: exam.scorePublishStatus,
          standardAnswerStatus: exam.standardAnswerStatus || 'pending'
        });
      }
      return ok(res, {
        examId: exam.id, alreadyPublished: false, skipped: false,
        scoresPublishedAt: r.scoresPublishedAt,
        scorePublishStatus: exam.scorePublishStatus,
        standardAnswerStatus: exam.standardAnswerStatus,
        graded: r.graded, events: r.events, admissions: r.admissions,
        forced: r.forced, autoGraded: r.autoGraded, standardAnswers: r.standardAnswers,
        message: `成绩已发布，共 ${r.graded} 份答卷，标准答案 ${r.standardAnswers} 题`
      });
    }

    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/attempts$/);
    if (m && method === 'POST') {
      need(me, expired);
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      /* ---- 开考时间硬闸门（契约 §3.2）：阶段只认服务端时钟 ---- */
      const phase = examPhase(exam);
      if (phase === 'closed') return fail(res, 'BUSINESS_ERROR', '考试已下架，暂不可作答');
      const exists = DB.attempts.find((a) => a.examId === exam.id && a.userId === me.id && a.status === 'answering');
      /* 已存在答题中答卷但当前不在窗口 → 先强制交卷再报超时（三种分支之一） */
      if (exists && phase !== 'answering') {
        forceSubmitAttempt(exists, exam, 'timeout');
        return fail(res, 'BUSINESS_ERROR', '本次作答已超时并自动交卷，请联系监考教师确认成绩');
      }
      if (phase === 'before_start') return fail(res, 'BUSINESS_ERROR', `尚未到开考时间，考试将于 ${fmtAt(exam.startAt)} 开考`);
      if (phase === 'ended_pending_publish' || phase === 'published') {
        return fail(res, 'BUSINESS_ERROR', `考试已于 ${fmtAt(exam.endAt)} 结束，不能再作答`);
      }
      /* 窗口内仍需校验下架/前置章节等业务条件 */
      const un = unlockState(exam, me.id);
      if (!un.unlocked) return fail(res, 'BUSINESS_ERROR', un.reason);
      if (exists) return ok(res, { attemptId: exists.id, resumed: true, deadlineAt: exists.deadlineAt, resumedPhase: phase });
      const paper = paperById(exam.paperId);
      const seedNum = Math.floor(Math.random() * 9999) + 1;
      let snap = snapshotOf(paper, seedNum);
      if (exam.shuffleQuestion) snap = seededShuffle(snap, seedNum);
      const started = now();
      /* 关键：deadline = min(本卷时长, 统一结束时间)，endAt 是硬上限 */
      const deadlineMs = Math.min(
        started.getTime() + exam.duration * 60000,
        exam.endAt ? new Date(exam.endAt).getTime() : Number.POSITIVE_INFINITY
      );
      const att = {
        id: uid('att'),
        createdAt: iso(started),
        createdBy: me.id,
        examId: exam.id,
        paperId: paper.id,
        userId: me.id,
        status: 'answering',
        startedAt: iso(started),
        deadlineAt: iso(new Date(deadlineMs)),
        submittedAt: null,
        snapshot: snap,
        answers: {},
        seed: seedNum,
        events: [],
        reviews: []
      };
      DB.attempts.push(att);
      audit(me.name, me.role, '开始考试', att.id, `进入「${exam.title}」，答题截止 ${fmtAt(att.deadlineAt)}`);
      save();
      return ok(res, { attemptId: att.id, deadlineAt: att.deadlineAt, resumed: false, phase, endAt: exam.endAt || '' });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可访问他人答卷', 403);
      const exam = examById(a.examId);
      const remain = Math.max(0, Math.round((new Date(a.deadlineAt) - now()) / 1000));
      /* 答题页需要本场统一结束时间做顶栏倒计时，并据此判断是否已封闭作答（契约 §3.2） */
      const win = examWindow(exam);
      return ok(res, {
        id: a.id,
        examId: a.examId,
        examTitle: exam.title,
        status: a.status,
        phase: win.phase,
        endAt: exam.endAt || '',
        publishAt: win.publishAt,
        startAt: exam.startAt || '',
        deadlineAt: a.deadlineAt,
        remainSeconds: a.status === 'answering' ? remain : 0,
        allowBacktrack: exam.allowBacktrack,
        events: a.events,
        answers: a.answers,
        groups: (paperById(a.paperId).groups || []).map((g) => ({ id: g.id, name: g.name })),
        questions: a.snapshot.map((q) => ({
          qid: q.qid,
          type: q.type,
          stem: q.stem,
          options: optionList(q),
          score: q.score,
          group: q.group,
          blankCount: Array.isArray(q.answer) ? q.answer.length : 1
        }))
      });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/answers$/);
    if (m && method === 'PATCH') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a || a.userId !== me.id) return fail(res, 'FORBIDDEN', '不可保存他人答卷', 403);
      if (a.status !== 'answering') return fail(res, 'CONFLICT', '答卷已提交');
      const exam = examById(a.examId);
      /* ---- 作答窗口硬闸门（契约 §3.2）---- */
      const phase = examPhase(exam);
      if (phase !== 'answering') {
        forceSubmitAttempt(a, exam, 'timeout');
        return fail(res, 'CONFLICT', phase === 'before_start'
          ? `尚未到开考时间，考试将于 ${fmtAt(exam.startAt)} 开考`
          : `考试已结束，答案不再接收（统一结束时间 ${fmtAt(exam.endAt)}）`);
      }
      if (a.deadlineAt && now().getTime() > new Date(a.deadlineAt).getTime()) {
        forceSubmitAttempt(a, exam, 'timeout');
        return fail(res, 'CONFLICT', '答题时间已用尽，答卷已自动提交');
      }
      const b = await body(req);
      Object.assign(a.answers, b.answers || {});
      a.updatedAt = iso(now());
      a.updatedBy = me.id;
      save();
      return ok(res, { savedAt: iso(now()), count: Object.keys(a.answers).length });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/events$/);
    if (m && method === 'POST') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* §8.2 数据范围：只能写自己的答卷 */
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可写入他人答卷', 403);
      const b = await body(req);
      const list = Array.isArray(b.events) ? b.events : [b];
      list.forEach((e) => a.events.push({ type: e.type, at: iso(now()), detail: e.detail || '' }));
      save();
      return ok(res, { count: a.events.length });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/submit$/);
    if (m && method === 'POST') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* §8.2 数据范围：只能交自己的答卷 */
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可提交他人答卷', 403);
      if (a.status !== 'answering') return ok(res, { alreadySubmitted: true, attemptId: a.id });
      const b = await body(req);
      if (b && b.answers) Object.assign(a.answers, b.answers);
      const paper = paperById(a.paperId);
      const exam = examById(a.examId);
      /* 已超 deadline 或超统一结束时间仍接受本次提交：用已保存答案判分并标超时来源 */
      const overDeadline = a.deadlineAt ? now().getTime() > new Date(a.deadlineAt).getTime() : false;
      const overEnd = exam.endAt ? now().getTime() > new Date(exam.endAt).getTime() : false;
      const timedOut = overDeadline || overEnd;
      const result = gradeAttempt(paper, a.snapshot, a.answers);
      applyGradeResult(a, result);
      a.submittedAt = iso(now());
      if (timedOut) {
        a.submitReason = 'timeout';
        a.autoSubmitted = true;
      } else {
        a.submitReason = 'manual';
        a.autoSubmitted = false;
      }
      /* 交卷只记审计留痕，不产生跨平台事件：§11.3 清单里没有 exam.submitted，
         对外联动只发 exam.passed / exam.failed（成绩生效时由 settleOutcome 统一发出） */
      audit(me.name, me.role, '提交答卷', a.id, `「${exam.title}」客观题 ${result.objective} 分${timedOut ? '（超时提交）' : ''}`);
      // 无简答题则直接判分完成
      const hasEssay = a.snapshot.some((q) => q.type === 'essay');
      if (!hasEssay) {
        a.status = 'graded';
        a.gradedAt = a.gradedAt || a.submittedAt;
        a.updatedAt = iso(now());
        a.updatedBy = me.id;
      }
      /* at_end 策略：成绩生效与事件、准入一律推迟到发布时刻；immediate 保留改造前旧行为 */
      const deferred = (exam.publishPolicy || 'at_end') === 'at_end' && exam.scorePublishStatus !== 'published';
      if (!hasEssay) settleOutcome(a, exam, { operatorId: me.id });
      save();
      return ok(res, {
        attemptId: a.id,
        /* 未发布前不回传分数，避免 R2 提前泄露（immediate 策略保持原样） */
        objectiveScore: deferred ? null : result.objective,
        totalScore: deferred ? null : result.total,
        status: a.status,
        needReview: hasEssay,
        submitReason: a.submitReason,
        autoSubmitted: a.autoSubmitted,
        scorePublishAt: exam.endAt || '',
        scoreVisible: !deferred,
        hasEssay,
        message: deferred
          ? (hasEssay
            ? `已交卷，简答题待教师确认，成绩将于 ${fmtAt(exam.endAt)} 统一发布`
            : `已交卷，成绩将于 ${fmtAt(exam.endAt)} 统一发布`)
          : (hasEssay ? '简答题已进入 AI 初评与教师确认队列' : '成绩已生效')
      });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/result$/);
    if (m && method === 'GET') {
      need(me, expired);
      /* 懒触发：结果页打开时先扫一遍到期考试，保证 30s 内可见（契约 §3.4） */
      sweepDueExams();
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* §8.2 数据范围：成绩单只对本人开放，教师/管理员可查（阅卷与统计需要） */
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可查看他人成绩单', 403);
      const exam = examById(a.examId);
      const paper = paperById(a.paperId);
      const w = examWindow(exam);
      /* §3.2 成绩可见性：教师/管理员不受限；学员需已交卷且成绩已发布 */
      const isStaff = me.role !== 'student';
      const scoreVisible = isStaff || (a.status !== 'answering' && scoreVisibleFor(exam));
      const graded = a.status === 'graded';
      /* 答案与解析同样锁在发布时刻之后；immediate 策略下沿用原有 answerPolicy 语义 */
      const answerVisible = scoreVisible && (graded || exam.answerPolicy === 'after_submit');
      const admission = scoreVisible ? (DB.admissions.find((x) => x.attemptId === a.id) || null) : null;
      const groups = scoreVisible
        ? a.groups
        : (a.groups || []).map((g) => ({ ...g, score: null, rate: null, passed: null }));
      /* 题库没给答案的题（多为简答），发布后用 AI 标准答案兜底，保证详情页有答案可看 */
      const stdMap = new Map((((exam.standardAnswerSet || {}).items) || []).map((x) => [x.qid, x]));
      return ok(res, {
        id: a.id,
        examId: a.examId,
        examTitle: exam.title,
        examType: exam.type,
        paperTitle: paper.title,
        status: a.status,
        submittedAt: a.submittedAt,
        /* 未发布：分数类字段全部置空（契约 §3.2 逐项要求） */
        totalScore: scoreVisible ? a.totalScore : null,
        objectiveScore: scoreVisible ? a.objectiveScore : null,
        essayScore: scoreVisible ? a.essayScore : null,
        passLine: round1(paper.totalScore * paper.passRate),
        totalPassed: scoreVisible ? a.totalPassed : null,
        dualPass: scoreVisible && graded ? a.dualPass : null,
        estimateDualPass: scoreVisible ? a.dualPass : null,
        failReason: scoreVisible ? (graded ? a.failReason : '简答题待教师确认，成绩尚未生效') : null,
        failType: scoreVisible ? a.failType : null,
        level: scoreVisible ? a.level : null,
        groups,
        events: a.events,
        admission,
        canSeeAnswer: answerVisible,
        answersLocked: !answerVisible,
        /* ---- exam-window 追加字段 ---- */
        scoreVisible,
        phase: w.phase,
        publishAt: w.publishAt,
        scoresPublishedAt: w.scoresPublishedAt,
        secondsToPublish: w.secondsToPublish,
        scorePublishStatus: w.scorePublishStatus,
        publishHint: scoreVisible ? '成绩已发布' : `成绩将于 ${fmtAt(exam.endAt)} 统一发布`,
        details: (a.details || []).map((d) => {
          const snap = a.snapshot.find((s) => s.qid === d.qid) || {};
          return {
            qid: d.qid,
            type: d.type,
            stem: snap.stem,
            options: optionList(snap),
            score: d.score,
            awarded: scoreVisible ? d.awarded : null,
            group: d.group,
            groupName: (a.groups || []).find((g) => g.id === d.group)?.name || '',
            answer: answerVisible
              ? (bankAnswer(snap) !== null ? bankAnswer(snap) : ((stdMap.get(d.qid) || {}).answer || null))
              : null,
            analysis: answerVisible
              ? (snap.analysis || (stdMap.get(d.qid) || {}).analysis || null)
              : null,
            /* 自己的作答可以回看，不受发布状态影响 */
            myAnswer: d.answer,
            answerVisible,
            ai: scoreVisible ? (d.ai || null) : null,
            review: scoreVisible ? ((a.reviews || []).find((r) => r.qid === d.qid) || null) : null,
            chapterId: snap.chapterId,
            kp: snap.kp
          };
        })
      });
    }

    if (p === '/api/v1/records') {
      need(me, expired);
      sweepDueExams();
      /* §3.6 侧路封堵：学员未到发布时刻，分数与达标结论置空，只保留状态与时间 */
      const rows = attemptsOf(me.id).slice()
        .sort((a, b) => ((a.submittedAt || a.startedAt) < (b.submittedAt || b.startedAt) ? 1 : -1))
        .map((a) => {
          const exam = examById(a.examId);
          const row = attemptBrief(a);
          const visible = me.role !== 'student' || scoreVisibleFor(exam);
          row.scoreVisible = visible;
          row.publishAt = exam ? (exam.endAt || '') : '';
          row.phase = exam ? examPhase(exam) : '';
          return visible ? row : maskAttemptScore(row);
        });
      return ok(res, paginate(rows, url));
    }

    /* ---- 错题本 ---- */
    if (p === '/api/v1/wrong-book') {
      need(me, expired);
      const map = new Map();
      attemptsOf(me.id)
        .filter((a) => a.status === 'graded')
        .forEach((a) => {
          const exam = examById(a.examId);
          /* §3.6 侧路封堵：标准答案原文只在成绩发布后可见 */
          const answerVisible = me.role !== 'student' || scoreVisibleFor(exam);
          (a.details || []).forEach((d) => {
            if (d.type === 'essay') return;
            if (d.level === 'full') return;
            const snap = a.snapshot.find((s) => s.qid === d.qid);
            const key = d.qid;
            const prev = map.get(key);
            const item = {
              qid: d.qid,
              stem: snap.stem,
              type: d.type,
              options: snap.options,
              answer: answerVisible ? snap.answer : null,
              analysis: answerVisible ? snap.analysis : null,
              answerVisible: answerVisible && (prev ? prev.answerVisible : true),
              publishAt: exam ? (exam.endAt || '') : '',
              myAnswer: d.answer,
              kp: snap.kp,
              chapterId: snap.chapterId,
              chapterName: (DB.chapters.find((c) => c.id === snap.chapterId) || {}).name || '',
              courseId: snap.courseId || (DB.chapters.find((c) => c.id === snap.chapterId) || {}).courseId,
              wrongCount: (prev ? prev.wrongCount : 0) + 1,
              lastAt: a.submittedAt,
              mastered: prev ? prev.mastered : false
            };
            map.set(key, item);
          });
        });
      // 已掌握状态持久化在 users 上
      const mastered = (me.masteredWrong || []);
      const allKps = DB.chapters.flatMap((c) => c.kps);
      const list = [...map.values()].map((x) => ({
        ...x,
        mastered: mastered.includes(x.qid),
        kpNames: (x.kp || []).map((k) => (allKps.find((y) => y.id === k) || {}).name || k)
      }));
      const kpStat = {};
      list.forEach((x) => (x.kp || []).forEach((k) => (kpStat[k] = (kpStat[k] || 0) + 1)));
      return ok(res, {
        list: list.sort((a, b) => b.wrongCount - a.wrongCount),
        kpStat: Object.entries(kpStat).map(([id, n]) => ({
          id, n, name: (DB.chapters.flatMap((c) => c.kps).find((k) => k.id === id) || {}).name || id
        })).sort((a, b) => b.n - a.n)
      });
    }
    if (p === '/api/v1/wrong-book/master' && method === 'POST') {
      need(me, expired);
      const b = await body(req);
      me.masteredWrong = me.masteredWrong || [];
      if (b.mastered) {
        if (!me.masteredWrong.includes(b.qid)) me.masteredWrong.push(b.qid);
      } else {
        me.masteredWrong = me.masteredWrong.filter((x) => x !== b.qid);
      }
      save();
      return ok(res, { qid: b.qid, mastered: !!b.mastered });
    }

    /* ---- 准入资格 ---- */
    if (p === '/api/v1/admissions') {
      need(me, expired, 'admission:read');
      const rows = DB.admissions
        .filter((a) => (me.role === 'student' ? a.userId === me.id : true))
        .map((a) => ({ ...a, expired: new Date(a.expireAt) < now(), examType: (examById(a.examId) || {}).type }))
        .sort((x, y) => (x.expireAt < y.expireAt ? 1 : -1));
      return ok(res, paginate(rows, url));
    }

    /* ---- 课程与章节（命题原料） ---- */
    if (p === '/api/v1/courses') {
      need(me, expired, 'course:read');
      const rows = DB.courses.map((c) => ({
        ...c,
        chapterCount: DB.chapters.filter((x) => x.courseId === c.id).length,
        questionCount: DB.questions.filter((q) => q.courseId === c.id).length
      }));
      return ok(res, paginate(rows, url));
    }
    m = p.match(/^\/api\/v1\/chapters\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'chapter:read');
      const ch = DB.chapters.find((c) => c.id === m[1]);
      if (!ch) return fail(res, 'NOT_FOUND', '章节不存在');
      return ok(res, {
        ...ch,
        kpStats: ch.kps.map((k) => ({ ...k, questionCount: DB.questions.filter((q) => q.kp.includes(k.id)).length })),
        questionCount: DB.questions.filter((q) => q.chapterId === ch.id).length
      });
    }

    /* ---- AI 命题 ---- */
    if (p === '/api/v1/ai/jobs' && method === 'POST') {
      need(me, expired, 'question:create');
      const b = await body(req);
      const ch = DB.chapters.find((c) => c.id === b.chapterId);
      if (!ch) return fail(res, 'NOT_FOUND', '章节不存在');
      const params = {
        count: Math.min(20, Math.max(3, Number(b.count) || 12)),
        typeRatio: b.typeRatio || { single: 50, multiple: 20, judge: 15, blank: 10, essay: 5 },
        difficultyRatio: b.difficultyRatio || { easy: 40, medium: 40, hard: 20 },
        kpIds: b.kpIds && b.kpIds.length ? b.kpIds : ch.kps.map((k) => k.id)
      };
      const job = {
        id: uid('job'),
        chapterId: ch.id,
        courseId: ch.courseId,
        params,
        createdAt: iso(now()),
        createdBy: me.id,
        candidates: [],
        status: 'running'
      };
      const kps = ch.kps.filter((k) => params.kpIds.includes(k.id));
      job.candidates = genCandidates(ch, kps.length ? kps : ch.kps, params).map((c) => ({
        ...c,
        trace: { ...c.trace, jobId: job.id }
      }));
      DB.jobs.unshift(job);
      audit(me.name, me.role, 'AI 命题', job.id, `「${ch.name}」生成 ${job.candidates.length} 题`);
      save();
      return ok(res, { jobId: job.id });
    }
    if (p === '/api/v1/ai/jobs' && method === 'GET') {
      need(me, expired, 'job:manage');
      const jobRows = DB.jobs.map((j) => ({
        id: j.id,
        chapterName: (DB.chapters.find((c) => c.id === j.chapterId) || {}).name,
        createdAt: j.createdAt,
        // 历史任务可能因提前中断仍停留在 running，按已耗时长重新判定，避免列表永久显示“进行中”
        status: jobProgress(j).done ? 'completed' : 'in_progress',
        count: j.candidates.length,
        approved: j.candidates.filter((c) => c.review === 'approved').length
      }));
      return ok(res, paginate(jobRows, url));
    }
    m = p.match(/^\/api\/v1\/ai\/jobs\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'job:manage');
      const job = DB.jobs.find((j) => j.id === m[1]);
      if (!job) return fail(res, 'NOT_FOUND', '任务不存在');
      const ch = DB.chapters.find((c) => c.id === job.chapterId);
      const prog = jobProgress(job);
      if (prog.done) job.status = 'done';
      if (!prog.done) {
        return ok(res, { id: job.id, status: 'in_progress', progress: prog, chapter: { id: ch.id, name: ch.name }, candidates: [] });
      }
      return ok(res, {
        id: job.id,
        status: jobStatusOut(job),
        progress: prog,
        chapter: { id: ch.id, name: ch.name, body: ch.body, kps: ch.kps },
        params: job.params,
        candidates: job.candidates
      });
    }
    m = p.match(/^\/api\/v1\/ai\/jobs\/([\w-]+)\/review$/);
    if (m && method === 'POST') {
      need(me, expired, 'question:review');
      const job = DB.jobs.find((j) => j.id === m[1]);
      if (!job) return fail(res, 'NOT_FOUND', '任务不存在');
      const b = await body(req);
      const approveIds = b.approve || [];
      const reject = b.reject || [];
      let created = 0;
      approveIds.forEach((cid) => {
        const c = job.candidates.find((x) => x.id === cid);
        if (!c) return;
        if (DB.questions.some((q) => q.stem === c.stem)) return;
        const q = {
          id: uid('q'),
          type: c.type,
          courseId: job.courseId,
          chapterId: job.chapterId,
          kp: c.kp,
          stem: c.stem,
          options: c.options,
          answer: c.answer,
          analysis: c.analysis,
          difficulty: c.difficulty,
          score: c.score,
          scorePoints: c.scorePoints,
          sourceType: 'ai',
          sourceJobId: job.id,
          bank: 'ai',            // 归档去向：AI 题库
          origin: 'ai_workbench', // 来源链路：AI 命题工作台审核入库
          trace: c.trace,        // 正文溯源：课程/章节/正文哈希/任务/模型
          fromBody: c.fromBody,
          status: 'published',
          reviewedBy: me.name,
          reviewedById: me.id,
          reviewedAt: iso(now()),
          stats: { attempts: 0, correct: 0 },
          createdAt: iso(now()),
          updatedAt: iso(now()),
          createdBy: me.id,
          updatedBy: me.id
        };
        DB.questions.push(q);
        c.review = 'approved';
        c.questionId = q.id;
        created += 1;
      });
      reject.forEach((r) => {
        const c = job.candidates.find((x) => x.id === (r.id || r));
        if (c) {
          c.review = 'rejected';
          c.rejectReason = r.reason || '教师淘汰';
        }
      });
      job.status = 'reviewed';
      audit(me.name, me.role, '题目审核', job.id, `通过 ${created} 题，淘汰 ${reject.length} 题`);
      save();
      return ok(res, { created, rejected: reject.length });
    }

    /* ---- 题库 ---- */
    if (p === '/api/v1/questions') {
      need(me, expired, 'question:read');
      const type = url.searchParams.get('type');
      const kw = url.searchParams.get('kw');
      let list = DB.questions.slice();
      if (type) list = list.filter((q) => q.type === type);
      if (kw) list = list.filter((q) => q.stem.includes(kw));
      const rows = list.map((q) => ({
        ...q,
        chapterName: (DB.chapters.find((c) => c.id === q.chapterId) || {}).name,
        kpNames: (q.kp || []).map((k) => (DB.chapters.flatMap((c) => c.kps).find((x) => x.id === k) || {}).name || k)
      }));
      return ok(res, paginate(rows, url));
    }

    /* ---- AI 题库（仅收录 AI 命题工作台审核通过的题目） ---- */
    const aiBankQuestions = () => DB.questions.filter((q) => q.bank === 'ai' || (q.sourceType === 'ai' && q.sourceJobId));
    const kpNameOf = (id) => (DB.chapters.flatMap((c) => c.kps).find((x) => x.id === id) || {}).name || id;

    if (p === '/api/v1/ai-bank/summary' && method === 'GET') {
      need(me, expired, 'question:read');
      const list = aiBankQuestions();
      const countBy = (fn) => list.reduce((acc, q) => {
        const k = fn(q) || 'unknown';
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {});
      const byStatus = countBy((q) => q.status || 'published');
      return ok(res, {
        total: list.length,
        byStatus: { published: byStatus.published || 0, offline: byStatus.offline || 0, archived: byStatus.archived || 0 },
        byType: countBy((q) => q.type),
        byDifficulty: countBy((q) => q.difficulty),
        jobs: new Set(list.map((q) => q.sourceJobId)).size,
        courses: DB.courses.map((c) => ({ id: c.id, name: c.name, count: list.filter((q) => q.courseId === c.id).length })),
        latestAt: list.reduce((t, q) => (String(q.createdAt) > t ? String(q.createdAt) : t), '')
      });
    }
    if (p === '/api/v1/ai-bank/questions' && method === 'GET') {
      need(me, expired, 'question:read');
      const qp = (k) => (url.searchParams.get(k) || '').trim();
      const courseId = qp('courseId');
      const chapterId = qp('chapterId');
      const kpId = qp('kpId');
      const type = qp('type');
      const difficulty = qp('difficulty');
      const status = qp('status');
      const kw = qp('kw');
      let list = aiBankQuestions().slice();
      if (courseId) list = list.filter((q) => q.courseId === courseId);
      if (chapterId) list = list.filter((q) => q.chapterId === chapterId);
      if (kpId) list = list.filter((q) => (q.kp || []).includes(kpId));
      if (type) list = list.filter((q) => q.type === type);
      if (difficulty) list = list.filter((q) => q.difficulty === difficulty);
      if (status) list = list.filter((q) => (q.status || 'published') === status);
      if (kw) list = list.filter((q) => q.stem.includes(kw) || String(q.analysis || '').includes(kw));
      list.sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? 1 : -1));
      const rows = list.map((q) => ({
        ...q,
        courseName: (DB.courses.find((c) => c.id === q.courseId) || {}).name || '',
        chapterName: (DB.chapters.find((c) => c.id === q.chapterId) || {}).name || '',
        kpNames: (q.kp || []).map(kpNameOf),
        status: q.status || 'published',
        // 早期入库的题目未落 trace，这里按章节正文补算，保证溯源信息始终可查
        trace: q.trace || (() => {
          const ch = DB.chapters.find((c) => c.id === q.chapterId);
          if (!ch) return null;
          return {
            courseId: ch.courseId,
            chapterId: ch.id,
            chapterName: ch.name,
            bodyHash: crypto.createHash('md5').update(ch.body.join('')).digest('hex').slice(0, 12),
            jobId: q.sourceJobId || '',
            model: 'yj-local-generator-v1'
          };
        })()
      }));
      return ok(res, paginate(rows, url));
    }
    m = p.match(/^\/api\/v1\/ai-bank\/questions\/([\w-]+)\/status$/);
    if (m && method === 'POST') {
      need(me, expired, 'question:review');
      const q = DB.questions.find((x) => x.id === m[1] && (x.bank === 'ai' || x.sourceType === 'ai'));
      if (!q) return fail(res, 'NOT_FOUND', '题目不存在或不属于 AI 题库');
      const b = await body(req);
      const allow = ['published', 'offline', 'archived'];
      if (!allow.includes(b.status)) return fail(res, 'VALIDATION_ERROR', `status 仅支持 ${allow.join(' / ')}`);
      q.status = b.status;
      q.updatedAt = iso(now());
      q.updatedBy = me.id;
      audit(me.name, me.role, 'AI 题库维护', q.id, `「${q.stem.slice(0, 24)}」状态调整为 ${b.status}`);
      save();
      return ok(res, { id: q.id, status: q.status });
    }

    /* ---- 文档库：题目增删改（管理员） ---- */
    if (p === '/api/v1/ai-bank/questions' && method === 'POST') {
      need(me, expired, 'bank:manage');
      const b = await body(req);
      const ch = DB.chapters.find((c) => c.id === b.chapterId);
      if (!ch) return fail(res, 'VALIDATION_ERROR', '请选择有效的章节');
      const type = ['single', 'multiple', 'judge', 'blank', 'essay'].includes(b.type) ? b.type : 'single';
      const stem = String(b.stem || '').trim();
      if (!stem) return fail(res, 'VALIDATION_ERROR', '题干不能为空');
      let options = (Array.isArray(b.options) ? b.options : []).filter((o) => o && o.id && String(o.content || '').trim());
      const answer = b.answer;
      if (type === 'single' || type === 'multiple') {
        if (options.length < 2) return fail(res, 'VALIDATION_ERROR', '选择题至少需要 2 个选项');
        const ok = type === 'single' ? options.some((o) => o.id === answer) : Array.isArray(answer) && answer.every((a) => options.some((o) => o.id === a));
        if (!ok) return fail(res, 'VALIDATION_ERROR', '正确答案必须是选项之一');
      } else {
        options = [];
      }
      if (type === 'judge' && !['T', 'F'].includes(answer)) return fail(res, 'VALIDATION_ERROR', '判断题答案只能是 T / F');
      if (type === 'essay' && answer != null) return fail(res, 'VALIDATION_ERROR', '简答题不需要预设答案');
      const kp = (Array.isArray(b.kp) ? b.kp : []).filter((id) => ch.kps.some((k) => k.id === id));
      const q = {
        id: uid('q'),
        type,
        courseId: ch.courseId,
        chapterId: ch.id,
        kp,
        stem,
        options,
        answer: type === 'essay' ? null : type === 'blank' ? (Array.isArray(answer) ? answer : [[String(answer || '').trim()]]) : answer,
        analysis: String(b.analysis || ''),
        difficulty: ['easy', 'medium', 'hard'].includes(b.difficulty) ? b.difficulty : 'medium',
        score: Number(b.score) > 0 ? Number(b.score) : 5,
        scorePoints: [],
        sourceType: 'manual',
        bank: 'ai',
        origin: 'doclib_manual',
        status: 'published',
        stats: { attempts: 0, correct: 0 },
        trace: {
          courseId: ch.courseId,
          chapterId: ch.id,
          chapterName: ch.name,
          bodyHash: crypto.createHash('md5').update((ch.body || []).join('')).digest('hex').slice(0, 12),
          jobId: '',
          model: 'manual-entry'
        },
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        updatedBy: me.id
      };
      DB.questions.push(q);
      audit(me.name, me.role, '题目新增', q.id, `手工录入「${q.stem.slice(0, 24)}」`);
      save();
      return ok(res, q);
    }
    m = p.match(/^\/api\/v1\/ai-bank\/questions\/([\w-]+)$/);
    if (m && method === 'PATCH') {
      need(me, expired, 'bank:manage');
      const q = DB.questions.find((x) => x.id === m[1] && (x.bank === 'ai' || x.sourceType === 'ai'));
      if (!q) return fail(res, 'NOT_FOUND', '题目不存在或不属于本库');
      const b = await body(req);
      const type = b.type && ['single', 'multiple', 'judge', 'blank', 'essay'].includes(b.type) ? b.type : q.type;
      if (b.stem !== undefined) {
        if (!String(b.stem).trim()) return fail(res, 'VALIDATION_ERROR', '题干不能为空');
        q.stem = String(b.stem).trim();
      }
      if (b.chapterId && b.chapterId !== q.chapterId) {
        const ch = DB.chapters.find((c) => c.id === b.chapterId);
        if (!ch) return fail(res, 'VALIDATION_ERROR', '章节不存在');
        q.chapterId = ch.id;
        q.courseId = ch.courseId;
      }
      const ch = DB.chapters.find((c) => c.id === q.chapterId);
      q.type = type;
      if (b.options !== undefined) q.options = (Array.isArray(b.options) ? b.options : []).filter((o) => o && o.id && String(o.content || '').trim());
      if (type !== 'single' && type !== 'multiple') q.options = [];
      if ((type === 'single' || type === 'multiple') && q.options.length < 2) return fail(res, 'VALIDATION_ERROR', '选择题至少需要 2 个选项');
      if (b.answer !== undefined) q.answer = b.answer;
      if (type === 'essay') q.answer = null;
      if (type === 'judge' && !['T', 'F'].includes(q.answer)) return fail(res, 'VALIDATION_ERROR', '判断题答案只能是 T / F');
      if (type === 'single' && !q.options.some((o) => o.id === q.answer)) return fail(res, 'VALIDATION_ERROR', '正确答案必须是选项之一');
      if (b.difficulty && ['easy', 'medium', 'hard'].includes(b.difficulty)) q.difficulty = b.difficulty;
      if (b.score !== undefined && Number(b.score) > 0) q.score = Number(b.score);
      if (b.analysis !== undefined) q.analysis = String(b.analysis || '');
      if (b.status && ['published', 'offline', 'archived'].includes(b.status)) q.status = b.status;
      if (Array.isArray(b.kp) && ch) q.kp = b.kp.filter((id) => ch.kps.some((k) => k.id === id));
      q.updatedAt = iso(now());
      q.updatedBy = me.id;
      audit(me.name, me.role, '题目修改', q.id, `更新「${q.stem.slice(0, 24)}」`);
      save();
      return ok(res, q);
    }
    if (m && method === 'DELETE') {
      need(me, expired, 'bank:manage');
      const idx = DB.questions.findIndex((x) => x.id === m[1] && (x.bank === 'ai' || x.sourceType === 'ai'));
      if (idx < 0) return fail(res, 'NOT_FOUND', '题目不存在或不属于本库');
      const [gone] = DB.questions.splice(idx, 1);
      audit(me.name, me.role, '题目删除', gone.id, `删除「${gone.stem.slice(0, 24)}」`);
      save();
      return ok(res, { id: gone.id, deleted: true });
    }

    /* ---- 文档库：分类维护（管理员） ---- */
    if (p === '/api/v1/catalog' && method === 'GET') {
      need(me, expired, 'doclib:read');
      const rows = DB.courses.map((c) => {
        const chapters = DB.chapters.filter((x) => x.courseId === c.id).sort((a, b) => (a.order || 0) - (b.order || 0));
        return {
          id: c.id,
          name: c.name,
          code: c.code || '',
          questionCount: DB.questions.filter((q) => q.courseId === c.id).length,
          chapterCount: chapters.length,
          chapters: chapters.map((ch) => ({
            id: ch.id,
            name: ch.name,
            order: ch.order || 0,
            questionCount: DB.questions.filter((q) => q.chapterId === ch.id).length,
            kps: (ch.kps || []).map((k) => ({
              ...k,
              questionCount: DB.questions.filter((q) => (q.kp || []).includes(k.id)).length
            }))
          }))
        };
      });
      return ok(res, { courses: rows });
    }
    /* §3 职责边界：课程 / 章节 / 知识点由自学平台维护，考试平台只读引用。
       原分类维护写接口已按规范下线，保留 GET 供组卷与命题读取（§11.1 通过公开 API 查询）。 */
    if (/^\/api\/v1\/catalog(\/|$)/.test(p) && method !== 'GET') {
      return fail(res, 'FORBIDDEN', '课程目录由自学平台维护，考试平台只读引用，不提供分类维护', 403);
    }

    /* ---- 文档库：试卷 / 练习 ---- */
    if (p === '/api/v1/doclib/documents' && method === 'POST') {
      need(me, expired, 'doclib:compose');
      const b = await body(req);
      const title = String(b.title || '').trim();
      if (!title) return fail(res, 'VALIDATION_ERROR', '请填写试卷 / 练习名称');
      const ids = Array.isArray(b.questionIds) ? [...new Set(b.questionIds)] : [];
      if (!ids.length) return fail(res, 'VALIDATION_ERROR', '请至少勾选 1 道题目');
      const picked = ids.map((id) => DB.questions.find((q) => q.id === id));
      const missing = ids.filter((id, i) => !picked[i]);
      if (missing.length) return fail(res, 'VALIDATION_ERROR', `有 ${missing.length} 道题目已被删除，请刷新后重选`);
      const qs = picked.filter(Boolean).slice();
      const order = { single: 1, multiple: 2, judge: 3, blank: 4, essay: 5 };
      qs.sort((x, y) => (order[x.type] || 9) - (order[y.type] || 9));
      const n = qs.length;
      const scoreMode = b.scoreMode === 'total' ? 'total' : 'perQuestion';
      let scores = [];
      let totalScore = 0;
      if (scoreMode === 'total') {
        totalScore = Math.max(1, Number(b.totalScore) || 100);
        const base = Math.floor((totalScore / n) * 10) / 10;
        scores = new Array(n).fill(base);
        let rest = round1(totalScore - base * n);
        for (let i = 0; rest > 0 && i < n; i += 1) {
          scores[i] = round1(scores[i] + 0.1);
          rest = round1(rest - 0.1);
        }
      } else {
        const per = Math.max(0.5, Number(b.scorePerQuestion) || 5);
        scores = new Array(n).fill(per);
        totalScore = round1(per * n);
      }
      const kpNameOf = (id) => (DB.chapters.flatMap((x) => x.kps).find((k) => k.id === id) || {}).name || id;
      const course = DB.courses.find((c) => c.id === qs[0].courseId) || {};
      const d = {
        id: uid('doc'),
        type: b.type === 'practice' ? 'practice' : 'paper',
        title,
        courseId: course.id || '',
        courseName: course.name || '',
        questionCount: n,
        totalScore,
        scoreMode,
        duration: Number(b.duration) > 0 ? Number(b.duration) : 0,
        includeAnswer: b.includeAnswer !== false,
        items: qs.map((q, i) => ({
          qid: q.id,
          order: i + 1,
          type: q.type,
          score: scores[i],
          stem: q.stem,
          options: optionList(q),
          answer: q.answer,
          analysis: q.analysis || '',
          difficulty: q.difficulty,
          kpNames: (q.kp || []).map(kpNameOf),
          chapterName: (DB.chapters.find((c) => c.id === q.chapterId) || {}).name || ''
        })),
        status: 'published',
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        createdByName: me.name,
        updatedBy: me.id
      };
      DB.documents.unshift(d);
      audit(me.name, me.role, d.type === 'paper' ? '生成试卷' : '生成练习', d.id, `「${title}」共 ${n} 题 / ${totalScore} 分`);
      save();
      return ok(res, d);
    }
    if (p === '/api/v1/doclib/documents' && method === 'GET') {
      need(me, expired, 'doclib:read');
      const type = url.searchParams.get('type');
      const kw = (url.searchParams.get('kw') || '').trim();
      let list = DB.documents.slice();
      if (type) list = list.filter((d) => d.type === type);
      if (kw) list = list.filter((d) => d.title.includes(kw));
      const rows = list.map((d) => ({
        id: d.id,
        type: d.type,
        title: d.title,
        courseName: d.courseName,
        questionCount: d.questionCount,
        totalScore: d.totalScore,
        duration: d.duration,
        includeAnswer: d.includeAnswer,
        createdAt: d.createdAt,
        createdBy: d.createdBy,
        createdByName: d.createdByName || (userById(d.createdBy) || {}).name || '',
        reviewStatus: d.reviewStatus || 'pending',
        reviewNote: d.reviewNote || '',
        reviewedByName: d.reviewedByName || '',
        reviewedAt: d.reviewedAt || '',
        examId: d.examId || '',
        examStatus: (() => {
          const ex = d.examId ? examById(d.examId) : null;
          return ex ? ex.status : '';
        })(),
        examTitle: (() => {
          const ex = d.examId ? examById(d.examId) : null;
          return ex ? ex.title : '';
        })()
      }));
      return ok(res, Object.assign(paginate(rows, url), {
        stats: {
          total: DB.documents.length,
          papers: DB.documents.filter((d) => d.type === 'paper').length,
          practices: DB.documents.filter((d) => d.type === 'practice').length
        }
      }));
    }
    m = p.match(/^\/api\/v1\/doclib\/documents\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired, 'doclib:read');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '试卷不存在');
      return ok(res, d);
    }
    if (m && method === 'PATCH') {
      need(me, expired, 'doclib:compose');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '试卷不存在');
      if (d.createdBy !== me.id && !(me.permissions || []).includes('bank:manage')) return fail(res, 'FORBIDDEN', '只能修改自己创建的试卷', 403);
      const b = await body(req);
      if (b.title !== undefined) {
        const title = String(b.title).trim();
        if (!title) return fail(res, 'VALIDATION_ERROR', '名称不能为空');
        d.title = title;
      }
      d.updatedAt = iso(now());
      d.updatedBy = me.id;
      audit(me.name, me.role, '修改试卷', d.id, `重命名为「${d.title}」`);
      save();
      return ok(res, d);
    }
    if (m && method === 'DELETE') {
      need(me, expired, 'doclib:read');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '试卷不存在');
      if (d.createdBy !== me.id && !(me.permissions || []).includes('bank:manage')) return fail(res, 'FORBIDDEN', '只能删除自己创建的试卷', 403);
      DB.documents = DB.documents.filter((x) => x.id !== d.id);
      audit(me.name, me.role, '删除试卷', d.id, `删除「${d.title}」`);
      save();
      return ok(res, { id: d.id, deleted: true });
    }

    /* ---- 在线考试发布：文档审核 → 发布考试 → 发布管理 ---- */
    /* 审核状态：pending 待审核 / approved 审核通过 / rejected 已驳回 */

    const pubDocRow = (d) => {
      const ex = d.examId ? examById(d.examId) : null;
      const atts = ex ? DB.attempts.filter((a) => a.examId === ex.id) : [];
      const graded = atts.filter((a) => a.status === 'graded');
      return {
        id: d.id,
        title: d.title,
        type: d.type,
        courseId: d.courseId,
        courseName: d.courseName,
        questionCount: d.questionCount,
        totalScore: d.totalScore,
        duration: d.duration,
        includeAnswer: d.includeAnswer,
        createdAt: d.createdAt,
        createdBy: d.createdBy,
        createdByName: d.createdByName || (userById(d.createdBy) || {}).name || '',
        reviewStatus: d.reviewStatus || 'pending',
        reviewNote: d.reviewNote || '',
        reviewedByName: d.reviewedByName || '',
        reviewedAt: d.reviewedAt || '',
        publishedAt: d.publishedAt || '',
        publishedByName: d.publishedByName || '',
        examId: ex ? ex.id : '',
        examTitle: ex ? ex.title : '',
        examStatus: ex ? ex.status : '',
        examStartAt: ex ? ex.startAt : '',
        examEndAt: ex ? ex.endAt : '',
        attemptCount: atts.length,
        gradedCount: graded.length,
        avgScore: graded.length ? round1(graded.reduce((s, a) => s + (a.totalScore || 0), 0) / graded.length) : null
      };
    };

    if (p === '/api/v1/publish/documents' && method === 'GET') {
      need(me, expired, 'exam:manage');
      const reviewStatus = url.searchParams.get('reviewStatus');
      const kw = (url.searchParams.get('kw') || '').trim();
      const mine = url.searchParams.get('mine');
      let list = DB.documents.filter((d) => d.type === 'paper');
      if (reviewStatus) list = list.filter((d) => (d.reviewStatus || 'pending') === reviewStatus);
      if (kw) list = list.filter((d) => d.title.includes(kw) || (d.courseName || '').includes(kw));
      if (mine === '1') list = list.filter((d) => d.createdBy === me.id);
      const rows = list.map(pubDocRow);
      const all = DB.documents.filter((d) => d.type === 'paper').map(pubDocRow);
      return ok(res, Object.assign(paginate(rows, url), {
        stats: {
          pending: all.filter((x) => x.reviewStatus === 'pending').length,
          approved: all.filter((x) => x.reviewStatus === 'approved' && !(x.examStatus === 'published')).length,
          rejected: all.filter((x) => x.reviewStatus === 'rejected').length,
          published: all.filter((x) => x.examStatus === 'published').length
        }
      }));
    }

    m = p.match(/^\/api\/v1\/publish\/documents\/([\w-]+)\/review$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '文档不存在');
      if (d.type !== 'paper') return fail(res, 'VALIDATION_ERROR', '只有「试卷」类型文档可以发布为考试，练习文档仅用于自主练习');
      const ex = d.examId ? examById(d.examId) : null;
      if (ex && ex.status === 'published') return fail(res, 'BUSINESS_ERROR', '该文档已发布考试，请先在发布管理中下架后再重新审核');
      const b = await body(req);
      const action = b.action === 'reject' ? 'reject' : b.action === 'approve' ? 'approve' : '';
      if (!action) return fail(res, 'VALIDATION_ERROR', 'action 仅支持 approve / reject');
      if (action === 'reject' && !String(b.note || '').trim()) return fail(res, 'VALIDATION_ERROR', '驳回时请填写原因，便于组卷人修改');
      d.reviewStatus = action === 'approve' ? 'approved' : 'rejected';
      d.reviewNote = String(b.note || '').trim();
      d.reviewedBy = me.id;
      d.reviewedByName = me.name;
      d.reviewedAt = iso(now());
      d.updatedAt = iso(now());
      d.updatedBy = me.id;
      audit(me.name, me.role, action === 'approve' ? '审核通过文档' : '驳回文档', d.id,
        `「${d.title}」${action === 'approve' ? '审核通过，可发布考试' : `退回修改：${d.reviewNote}`}`);
      save();
      return ok(res, pubDocRow(d));
    }

    m = p.match(/^\/api\/v1\/publish\/documents\/([\w-]+)\/publish$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '文档不存在');
      if (d.type !== 'paper') return fail(res, 'VALIDATION_ERROR', '只有「试卷」类型文档可以发布为考试');
      if ((d.reviewStatus || 'pending') !== 'approved') {
        return fail(res, 'BUSINESS_ERROR', (d.reviewStatus === 'rejected' ? '文档已被驳回，请修改后重新提交审核' : '文档尚未通过审核，请先完成审核'));
      }
      const old = d.examId ? examById(d.examId) : null;
      if (old && old.status === 'published') return fail(res, 'BUSINESS_ERROR', '该文档已有进行中的考试，请先下架后再重新发布');
      const b = await body(req);
      const title = String(b.title || d.title || '').trim();
      if (!title) return fail(res, 'VALIDATION_ERROR', '请填写考试名称');
      const duration = Number(b.duration) > 0 ? Math.min(300, Math.round(Number(b.duration))) : (Number(d.duration) > 0 ? Number(d.duration) : 60);
      const passRate = Math.min(0.95, Math.max(0.3, Number(b.passRate) > 1 ? Number(b.passRate) / 100 : (Number(b.passRate) || 0.6)));
      const type = ['chapter_quiz', 'skill_exam', 'admission_exam'].includes(b.type) ? b.type : 'skill_exam';
      const startAt = b.startAt ? iso(new Date(b.startAt)) : iso(now());
      const endAt = b.endAt ? iso(new Date(b.endAt)) : iso(new Date(now() + 90 * 24 * 3600 * 1000));
      if (new Date(endAt) <= new Date(startAt)) return fail(res, 'VALIDATION_ERROR', '截止时间必须晚于开放时间');
      /* ---- 成绩发布策略（契约 §3.2 发布接口）：at_end 到期自动发布；immediate 发布即发布 ---- */
      const publishPolicy = b.publishPolicy === 'immediate' ? 'immediate' : 'at_end';
      const missing = d.items.filter((it) => !DB.questions.find((q) => q.id === it.qid));
      if (missing.length) return fail(res, 'BUSINESS_ERROR', `有 ${missing.length} 道题目已从题库删除，无法发布，请重新组卷`);
      const paper = {
        id: uid('p'),
        title,
        courseId: d.courseId,
        paperDesc: `由文档库《${d.title}》发布，${d.questionCount} 题 / ${d.totalScore} 分。`,
        totalScore: d.totalScore,
        passRate,
        duration,
        status: 'published',
        groups: [{ id: 'g1', name: '综合', chapterId: '', weight: 100, threshold: Math.max(0.3, passRate - 0.1) }],
        items: d.items.map((it) => ({ qid: it.qid, score: it.score, group: 'g1' })),
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        updatedBy: me.id
      };
      DB.papers.push(paper);
      const exam = {
        id: uid('e'),
        title,
        type,
        paperId: paper.id,
        courseId: d.courseId,
        chapterIds: [],
        duration,
        startAt,
        endAt,
        allowBacktrack: b.allowBacktrack !== false,
        shuffleQuestion: !!b.shuffleQuestion,
        shuffleOption: b.shuffleOption !== false,
        cheatLevel: ['low', 'medium', 'high'].includes(b.cheatLevel) ? b.cheatLevel : 'medium',
        answerPolicy: b.answerPolicy === 'immediately' ? 'immediately' : 'after_grading',
        /* exam-window 契约 §2：时间窗与成绩发布字段 */
        publishPolicy,
        scorePublishStatus: publishPolicy === 'immediate' ? 'published' : 'scheduled',
        scoresPublishedAt: publishPolicy === 'immediate' ? iso(now()) : null,
        standardAnswerStatus: 'pending',
        standardAnswerSet: null,
        status: 'published',
        remark: String(b.remark || '').trim() || `发布于 ${iso(now()).replace('T', ' ').slice(0, 16)}`,
        documentId: d.id,
        source: 'doclib',
        reviewStatus: 'approved',
        publishedAt: iso(now()),
        publishedBy: me.id,
        publishedByName: me.name,
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        updatedBy: me.id
      };
      DB.exams.push(exam);
      /* immediate 策略：发布即视为成绩已发布，同步生成标准答案（契约 §3.2 发布接口） */
      if (publishPolicy === 'immediate') {
        exam.standardAnswerSet = buildStandardAnswerSet(exam);
        exam.standardAnswerStatus = 'ready';
      }
      d.examId = exam.id;
      d.publishedAt = exam.publishedAt;
      d.publishedBy = me.id;
      d.publishedByName = me.name;
      d.updatedAt = iso(now());
      d.updatedBy = me.id;
      audit(me.name, me.role, '发布考试', exam.id, `「${title}」由文档《${d.title}》发布，${d.questionCount} 题 / ${d.totalScore} 分 / ${duration} 分钟；成绩${publishPolicy === 'immediate' ? '立即发布' : `于 ${fmtAt(endAt)} 统一发布`}`);
      save();
      return ok(res, {
        examId: exam.id, paperId: paper.id, title, status: exam.status, startAt, endAt,
        publishPolicy: exam.publishPolicy,
        scorePublishStatus: exam.scorePublishStatus,
        scorePublishAt: publishPolicy === 'immediate' ? exam.scoresPublishedAt : endAt,
        document: pubDocRow(d)
      });
    }

    if (p === '/api/v1/publish/exams' && method === 'GET') {
      need(me, expired, 'exam:manage');
      const status = url.searchParams.get('status');
      const kw = (url.searchParams.get('kw') || '').trim();
      let list = DB.exams.slice().sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)));
      if (status) list = list.filter((e) => e.status === status);
      if (kw) list = list.filter((e) => e.title.includes(kw));
      const rows = list.map((e) => {
        const paper = paperById(e.paperId) || {};
        const doc = DB.documents.find((d) => d.id === e.documentId);
        const atts = DB.attempts.filter((a) => a.examId === e.id);
        const graded = atts.filter((a) => a.status === 'graded');
        return {
          id: e.id,
          title: e.title,
          type: e.type,
          typeName: { chapter_quiz: '章节随堂测', skill_exam: '专项技能卷', admission_exam: '项目准入卷' }[e.type] || '考试',
          status: e.status,
          courseName: doc ? doc.courseName : ((DB.courses.find((c) => c.id === e.courseId) || {}).name || ''),
          documentId: e.documentId || '',
          documentTitle: doc ? doc.title : '',
          source: e.source || (e.documentId ? 'doclib' : 'seed'),
          questionCount: (paper.items || []).length,
          totalScore: paper.totalScore,
          passRate: paper.passRate,
          duration: e.duration,
          startAt: e.startAt,
          endAt: e.endAt,
          publishedAt: e.publishedAt || e.createdAt,
          publishedByName: e.publishedByName || (userById(e.createdBy) || {}).name || '平台预置',
          publishedBy: e.publishedBy || e.createdBy,
          attemptCount: atts.length,
          gradedCount: graded.length,
          avgScore: graded.length ? round1(graded.reduce((s, a) => s + (a.totalScore || 0), 0) / graded.length) : null,
          passCount: graded.filter((a) => a.dualPass).length,
          remark: e.remark || '',
          /* exam-window：发布管理页展示成绩发布状态与阶段 */
          publishPolicy: e.publishPolicy || 'at_end',
          scorePublishStatus: e.scorePublishStatus || 'scheduled',
          scoresPublishedAt: e.scoresPublishedAt || null,
          standardAnswerStatus: e.standardAnswerStatus || 'pending',
          phase: examPhase(e),
          publishHint: publishHint(e)
        };
      });
      const all = DB.exams.map((e) => ({ status: e.status, source: e.source || (e.documentId ? 'doclib' : 'seed') }));
      return ok(res, Object.assign(paginate(rows, url), {
        stats: {
          total: all.length,
          published: all.filter((x) => x.status === 'published').length,
          archived: all.filter((x) => x.status === 'archived').length,
          doclib: all.filter((x) => x.source === 'doclib').length,
          attempts: DB.attempts.length,
          pendingGrading: DB.attempts.filter((a) => a.status === 'submitted').length
        }
      }));
    }

    m = p.match(/^\/api\/v1\/exams\/([\w-]+)$/);
    if (m && method === 'DELETE') {
      if (me.role !== 'admin' && !(me.permissions || []).includes('bank:manage')) {
        return fail(res, 'FORBIDDEN', '只有管理员可以删除考试，教师可先下架', 403);
      }
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const atts = DB.attempts.filter((a) => a.examId === exam.id);
      if (atts.length) return fail(res, 'BUSINESS_ERROR', `该考试已有 ${atts.length} 份答卷，不能删除，请使用下架保留成绩`);
      DB.exams = DB.exams.filter((x) => x.id !== exam.id);
      DB.papers = DB.papers.filter((x) => x.id !== exam.paperId);
      const doc = DB.documents.find((d) => d.examId === exam.id);
      if (doc) {
        doc.examId = '';
        doc.publishedAt = '';
        doc.publishedBy = '';
        doc.publishedByName = '';
        doc.updatedAt = iso(now());
      }
      audit(me.name, me.role, '删除考试', exam.id, `删除「${exam.title}」及其试卷`);
      save();
      return ok(res, { id: exam.id, deleted: true });
    }

    /* ---- 阅卷中心 ---- */
    if (p === '/api/v1/grading/queue') {
      need(me, expired, 'exam:grade');
      /* 到期自动落分的简答卷（reviewMode='auto'）仍需留在队列里，教师可复核改分（契约 §3.3③/§8） */
      const pending = DB.attempts.filter((a) =>
        a.status === 'submitted' ||
        (a.status === 'graded' && a.reviewMode === 'auto' && !(a.reviews || []).length));
      return ok(res, pending.map((a) => {
        const exam = examById(a.examId);
        const u = userById(a.userId);
        const essays = (a.details || []).filter((d) => d.type === 'essay');
        const minConf = essays.length ? Math.min(...essays.map((d) => (d.ai ? d.ai.confidence : 1))) : 1;
        return {
          attemptId: a.id,
          examTitle: exam.title,
          examType: exam.type,
          userName: u.name,
          userAccount: u.account,
          submittedAt: a.submittedAt,
          objectiveScore: a.objectiveScore,
          essayCount: essays.length,
          confidence: minConf,
          needReview: minConf < 0.75,
          eventCount: (a.events || []).length,
          estimatedTotal: a.totalScore
        };
      }).sort((x, y) => x.confidence - y.confidence));
    }
    m = p.match(/^\/api\/v1\/grading\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired, 'exam:grade');
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      const exam = examById(a.examId);
      const u = userById(a.userId);
      return ok(res, {
        attemptId: a.id,
        examTitle: exam.title,
        userName: u.name,
        userAccount: u.account,
        objectiveScore: a.objectiveScore,
        totalScore: a.totalScore,
        groups: a.groups,
        status: a.status,
        items: a.details.filter((d) => d.type === 'essay').map((d) => {
          const snap = a.snapshot.find((s) => s.qid === d.qid);
          return {
            qid: d.qid,
            stem: snap.stem,
            score: d.score,
            awarded: d.awarded,
            myAnswer: d.answer,
            scorePoints: snap.scorePoints,
            ai: d.ai ? { ...d.ai, score: d.awarded } : null,
            review: (a.reviews || []).find((r) => r.qid === d.qid) || null
          };
        }),
        events: a.events
      });
    }
    m = p.match(/^\/api\/v1\/grading\/([\w-]+)\/confirm$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:grade');
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* grade 但来自到期自动落分（reviewMode='auto'）时允许教师复核改分，其余已归档答卷不再重复确认 */
      if (a.status === 'graded' && a.reviewMode !== 'auto') return ok(res, { alreadyGraded: true });
      const correcting = a.status === 'graded' && a.reviewMode === 'auto';
      const b = await body(req);
      const items = b.items || [];
      a.reviews = items.map((it) => ({
        qid: it.qid,
        score: Number(it.score) || 0,
        comment: it.comment || '',
        confirmedBy: me.id,
        confirmedByName: me.name,
        confirmedAt: iso(now())
      }));
      // 用教师确认分重算
      const details = a.details.map((d) => {
        const r = a.reviews.find((x) => x.qid === d.qid);
        return r ? { ...d, awarded: r.score } : d;
      });
      const objective = details.filter((d) => d.type !== 'essay').reduce((s, d) => s + d.awarded, 0);
      const essay = details.filter((d) => d.type === 'essay').reduce((s, d) => s + d.awarded, 0);
      const total = round1(objective + essay);
      const paper = paperById(a.paperId);
      const passLine = round1(paper.totalScore * paper.passRate);
      const groups = (paper.groups || []).map((g) => {
        const list = details.filter((d) => d.group === g.id);
        const full = list.reduce((s, d) => s + d.score, 0);
        const got = round1(list.reduce((s, d) => s + d.awarded, 0));
        const rate = full ? Number((got / full).toFixed(3)) : 1;
        return { id: g.id, name: g.name, weight: g.weight, threshold: g.threshold, full, score: got, rate, passed: rate >= g.threshold };
      });
      const weak = groups.filter((g) => !g.passed);
      const totalPassed = total >= passLine;
      const dualPass = totalPassed && weak.length === 0;
      const exam = examById(a.examId);
      Object.assign(a, {
        status: 'graded',
        details,
        objectiveScore: round1(objective),
        essayScore: round1(essay),
        totalScore: total,
        groups,
        totalPassed,
        dualPass,
        level: total >= 85 ? 'excellent' : dualPass ? 'qualified' : 'none',
        failReason: dualPass ? '' : !totalPassed ? `总分 ${total} 分低于及格线 ${passLine} 分` : `${weak.map((g) => `${g.name}得分率 ${Math.round(g.rate * 100)}%`).join('、')}，低于达标线`,
        failType: dualPass ? '' : !totalPassed ? (weak.length ? 'both' : 'total') : 'group'
      });
      a.updatedAt = iso(now());
      a.updatedBy = me.id;
      a.reviewMode = 'teacher';
      /* 到期自动落分后教师改分：允许重发一次结论事件，下游据此修正准入（契约 §8） */
      if (correcting) a.eventsPublished = false;
      /* at_end 且未发布：准入与事件推迟到成绩发布时刻（契约 §3.2 / §3.3），避免提前泄露达标结果 */
      const out = settleOutcome(a, exam, { operatorId: me.id, teacher: me });
      audit(me.name, me.role, '阅卷确认', a.id,
        `确认 ${items.length} 道简答题，总分 ${total}，${dualPass ? '双达标通过' : '未达标'}${out.deferred ? `（成绩待 ${fmtAt(exam.endAt)} 统一发布）` : ''}`);
      save();
      return ok(res, {
        totalScore: scoreReleased(exam) || (exam.publishPolicy || 'at_end') === 'immediate' ? total : null,
        dualPass: scoreReleased(exam) || (exam.publishPolicy || 'at_end') === 'immediate' ? dualPass : null,
        /* 成绩未发布时，阅卷确认的响应也不能带回知识点组分数（§3.6 口径一致） */
        groups: out.deferred ? groups.map((g) => ({ ...g, score: null, rate: null, passed: null })) : groups,
        admission: out.admission || null,
        outcomeDeferred: !!out.deferred,
        message: out.deferred ? `阅卷已完成，成绩将于 ${fmtAt(exam.endAt)} 统一发布` : (correcting ? '改分已生效，结论事件已重新下发' : '成绩已生效')
      });
    }

    /* ---- 分析看板 ---- */
    m = p.match(/^\/api\/v1\/stats\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'stats:read');
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const paper = paperById(exam.paperId);
      const list = DB.attempts.filter((a) => a.examId === exam.id && a.status === 'graded');
      const scores = list.map((a) => a.totalScore);
      const passLine = round1(paper.totalScore * paper.passRate);
      const buckets = [0, 60, 70, 80, 90].map((lo, i, arr) => {
        const hi = arr[i + 1] === undefined ? 101 : arr[i + 1];
        return { label: `${lo}-${hi === 101 ? 100 : hi - 1}`, count: scores.filter((s) => s >= lo && s < hi).length };
      });
      const sorted = scores.slice().sort((a, b) => a - b);
      const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : round1((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)) : 0;
      const groupAgg = (paper.groups || []).map((g) => {
        const rates = list.map((a) => (a.groups.find((x) => x.id === g.id) || {}).rate || 0);
        const avg = rates.length ? Number((rates.reduce((s, r) => s + r, 0) / rates.length).toFixed(3)) : 0;
        const passedCount = list.filter((a) => (a.groups.find((x) => x.id === g.id) || {}).passed).length;
        return { id: g.id, name: g.name, threshold: g.threshold, avgRate: avg, passCount: passedCount, total: list.length };
      });
      const qStat = (paper.items || []).filter((it) => (DB.questions.find((x) => x.id === it.qid) || {}).type !== 'essay').map((it) => {
        const q = DB.questions.find((x) => x.id === it.qid);
        const ds = list.map((a) => a.details.find((d) => d.qid === it.qid)).filter(Boolean);
        const correct = ds.filter((d) => d.level === 'full').length;
        const rate = ds.length ? Number((correct / ds.length).toFixed(2)) : 0;
        return {
          qid: it.qid,
          stem: q.stem,
          type: q.type,
          score: it.score,
          group: (paper.groups.find((g) => g.id === it.group) || {}).name,
          answered: ds.length,
          correctRate: rate,
          flag: rate >= 0.95 ? '过易' : rate <= 0.3 ? '疑似错题' : ''
        };
      });
      return ok(res, {
        exam: { id: exam.id, title: exam.title, type: exam.type },
        summary: {
          attendees: list.length,
          avg: scores.length ? round1(scores.reduce((s, x) => s + x, 0) / scores.length) : 0,
          median,
          passRate: scores.length ? Number((list.filter((a) => a.dualPass).length / scores.length).toFixed(2)) : 0,
          excellentRate: scores.length ? Number((list.filter((a) => a.totalScore >= 85).length / scores.length).toFixed(2)) : 0,
          max: scores.length ? Math.max(...scores) : 0,
          min: scores.length ? Math.min(...scores) : 0,
          passLine
        },
        buckets,
        groups: groupAgg,
        questions: qStat.sort((a, b) => a.correctRate - b.correctRate),
        users: Object.values(
          list.reduce((acc, a) => {
            const prev = acc[a.userId];
            const item = {
              userId: a.userId,
              name: (userById(a.userId) || {}).name,
              score: a.totalScore,
              dualPass: a.dualPass,
              attempts: 1,
              events: (a.events || []).length
            };
            if (!prev) return { ...acc, [a.userId]: item };
            return {
              ...acc,
              [a.userId]: {
                ...prev,
                score: Math.max(prev.score, item.score),
                dualPass: prev.dualPass || item.dualPass,
                attempts: prev.attempts + 1,
                events: prev.events + item.events
              }
            };
          }, {})
        ).sort((x, y) => y.score - x.score)
      });
    }

    /* ---- 管理与审计 ---- */
    if (p === '/api/v1/papers') {
      need(me, expired, 'exam:manage');
      const paperRows = DB.papers.map((x) => ({
        id: x.id, title: x.title, courseId: x.courseId,
        courseName: (DB.courses.find((c) => c.id === x.courseId) || {}).name,
        questionCount: x.items.length, totalScore: x.totalScore, passRate: x.passRate,
        duration: x.duration, groups: x.groups, status: x.status,
        examCount: DB.exams.filter((e) => e.paperId === x.id).length
      }));
      return ok(res, paginate(paperRows, url));
    }
    if (p === '/api/v1/exams' && method === 'GET') {
      need(me, expired, 'exam:manage');
      const rows = DB.exams.map((e) => ({ ...examCard(e, me.id), createdAt: e.createdAt, updatedAt: e.updatedAt, createdBy: e.createdBy }));
      return ok(res, paginate(rows, url));
    }
    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/status$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const b = await body(req);
      if (!['published', 'archived'].includes(b.status)) return fail(res, 'VALIDATION_ERROR', 'status 仅支持 published / archived');
      if (exam.source === 'doclib' && exam.createdBy !== me.id && me.role !== 'admin') {
        return fail(res, 'FORBIDDEN', '只能上下架自己发布的考试，需要管理员操作请联系平台管理员', 403);
      }
      if (exam.source === 'doclib' && b.status === 'published' && exam.documentId) {
        const doc = DB.documents.find((d) => d.id === exam.documentId);
        if (!doc) return fail(res, 'BUSINESS_ERROR', '来源文档已删除，无法重新上架，请重新组卷发布');
        if ((doc.reviewStatus || 'pending') !== 'approved') return fail(res, 'BUSINESS_ERROR', '来源文档审核状态已变更，请先重新审核');
      }
      exam.status = b.status;
      exam.updatedAt = iso(now());
      exam.updatedBy = me.id;
      if (b.status === 'published' && !exam.publishedAt) exam.publishedAt = iso(now());
      audit(me ? me.name : '管理员', me ? me.role : 'admin', b.status === 'published' ? '发布考试' : '下架考试', exam.id, exam.title);
      save();
      return ok(res, { id: exam.id, status: exam.status });
    }
    if (p === '/api/v1/audit') {
      need(me, expired, 'audit:read');
      return ok(res, paginate(DB.audits, url));
    }
    /* ---- 跨平台事件入站（§11.3，统一信封 + eventId 幂等消费） ---- */
    if (p === '/api/v1/events' && method === 'POST') {
      if ((req.headers['x-platform-key'] || '') !== CONFIG.platformKey) return fail(res, 'FORBIDDEN', '平台密钥校验失败', 403);
      const b = await body(req);
      if (!b.eventId || !b.eventType) return fail(res, 'VALIDATION_ERROR', '缺少 eventId 或 eventType');
      if (DB.inbox.some((x) => x.eventId === b.eventId)) return ok(res, { duplicate: true, eventId: b.eventId });
      const entry = {
        eventId: b.eventId, eventType: b.eventType, occurredAt: b.occurredAt || iso(now()),
        sourcePlatform: b.sourcePlatform || 'unknown', operatorId: b.operatorId || null,
        receivedAt: iso(now()), status: 'processed'
      };
      if (b.eventType === 'course.completed' && b.data && b.data.userId && b.data.chapterId) {
        const u = userById(b.data.userId);
        if (u && !u.completed.includes(b.data.chapterId)) u.completed.push(b.data.chapterId);
        entry.status = u ? 'processed' : 'ignored_user_not_found';
        audit('系统', 'system', '同步自学完成', b.data.chapterId, `用户 ${b.data.userId} 完成章节（事件 ${b.eventId}），考试解锁已更新`);
      } else {
        entry.status = 'ignored_unknown_type';
      }
      DB.inbox.unshift(entry);
      save();
      return ok(res, { duplicate: false, eventId: b.eventId, status: entry.status });
    }

    /* ---- 对外公开查询：考试通过状态（§11.2.3，供实训工坊判断项目准入） ---- */
    if (p === '/api/v1/public/exam-pass' && method === 'GET') {
      if ((req.headers['x-platform-key'] || '') !== CONFIG.platformKey) return fail(res, 'FORBIDDEN', '平台密钥校验失败', 403);
      const targetUser = url.searchParams.get('userId');
      if (!targetUser) return fail(res, 'VALIDATION_ERROR', '缺少 userId 参数');
      const u = userById(targetUser);
      if (!u) return fail(res, 'NOT_FOUND', '用户不存在');
      const results = {};
      attemptsOf(targetUser).filter((a) => a.status === 'graded').forEach((a) => {
        const prev = results[a.examId];
        if (!prev || (a.totalScore || 0) > (prev.totalScore || 0)) {
          results[a.examId] = { examId: a.examId, attemptId: a.id, totalScore: a.totalScore, dualPass: a.dualPass, gradedAt: a.submittedAt };
        }
      });
      return ok(res, {
        userId: targetUser,
        realName: u.name,
        passedExamIds: Object.values(results).filter((r) => r.dualPass).map((r) => r.examId),
        results: Object.values(results),
        admissions: DB.admissions.filter((a) => a.userId === targetUser).map((a) => ({
          examId: a.examId, examTitle: a.examTitle, status: a.status, level: a.level,
          grantedAt: a.issuedAt, expireAt: a.expireAt
        }))
      });
    }

    /* ---- 事件出站人工重放（§11.4，预留日志与重试字段） ---- */
    if (p === '/api/v1/admin/outbox' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(DB.outbox, url));
    }
    if (p === '/api/v1/admin/outbox/retry' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      if (!b.eventId) return fail(res, 'VALIDATION_ERROR', '缺少 eventId');
      const ob = DB.outbox.find((x) => x.eventId === b.eventId);
      if (!ob) return fail(res, 'NOT_FOUND', '出站事件不存在');
      if (!CONFIG.event.baseUrl) return fail(res, 'BUSINESS_ERROR', '未配置事件总线地址（EVENT_BASE_URL）');
      const ev = DB.events.find((x) => x.eventId === b.eventId);
      dispatchOutbox(ob, ev);
      save();
      return ok(res, ob);
    }

    if (p === '/api/v1/events' && method === 'GET') {
      need(me, expired, 'event:read');
      /* operatorId 是系统内部账号标识，界面不应直接展示；补一份姓名字段供前端渲染（§9.3）
         历史结构的事件把操作者放在 data.userId 上，这里一并兜底解析 */
      const pageData = paginate(DB.events, url);
      pageData.items = (pageData.items || []).map((ev) => {
        const uidKey = ev.operatorId || (ev.data && ev.data.userId) || '';
        const u = (DB.users || []).find((x) => x.id === uidKey);
        return { ...ev, operatorName: (u && u.name) || '' };
      });
      return ok(res, pageData);
    }

    return fail(res, 'NOT_FOUND', `未知接口 ${method} ${p}`, 404);
  } catch (e) {
    if (typeof HttpError !== 'undefined' && e instanceof HttpError) return fail(res, e.code, e.message, e.httpCode);
    logLine(`500 ${method} ${p} :: ${e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : e}`);
    return fail(res, 'INTERNAL_ERROR', '服务内部错误', 500);
  }
});

/* 计划任务方式启动时没有控制台，写一份日志便于事后定位 */
const LOG_DIR = path.join(__dirname, '..', 'run-logs');
function logLine(msg) {
  const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${msg}\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'service.log'), line);
  } catch (e) {
    /* 日志失败不影响主流程 */
  }
  process.stdout.write(line);
}

function listen(port, retry) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && retry) {
      logLine(`端口 ${port} 被占用，改用 ${retry} 重启`);
      setTimeout(() => listen(retry, 0), 200);
      return;
    }
    logLine(`启动失败 port=${port}: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    logLine(`listening on http://127.0.0.1:${port}  (LAN: http://<本机IP>:${port})`);
    logLine(`static -> ${DIST}`);
    logLine(`data   -> ${DB_FILE}`);
  });
}

process.on('uncaughtException', (e) => {
  logLine(`uncaughtException: ${e && e.stack ? e.stack.split('\n')[0] : e}`);
});
process.on('unhandledRejection', (e) => {
  logLine(`unhandledRejection: ${e && e.message ? e.message : e}`);
});
/* 到期自动发布成绩的调度（契约 §3.4）：
   - 常驻进程靠定时器，YJ_SCORE_TICK_MS 默认 30s，unref 掉不阻塞退出；
   - 无长驻进程/测试环境靠 /hall、/exams/:id、/attempts/:id/result 三入口懒触发兜底 */
const SCORE_TICK_MS = Math.max(1000, Number(process.env.YJ_SCORE_TICK_MS || 30000));
setInterval(() => {
  try { sweepDueExams(); } catch (e) { logLine(`定时发布成绩异常：${e && e.message ? e.message : e}`); }
}, SCORE_TICK_MS).unref();
setTimeout(() => {
  try {
    const n = sweepDueExams();
    if (n) logLine(`启动扫描：已自动发布 ${n} 场考试的成绩`);
  } catch (e) { logLine(`启动扫描异常：${e && e.message ? e.message : e}`); }
}, 3000).unref();

listen(PORT, PORT === 80 ? 8090 : 0);

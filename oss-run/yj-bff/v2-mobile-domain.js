/**
 * 桂警智慧考试平台 V2.5 三端移动端核心业务领域模块（零外部依赖）
 *
 * 架构亮点：
 * 1. 大题库分文件存储（data/v2-banks/<id>.json + data/v2-plan-pools/<id>.json），支持 5460+ 道真题毫秒级读写
 * 2. 多格式学习方案上传解析（.zip/.md/.txt/.json），一次自动划分多周章节与题池，按方案+章节精细生成题库
 * 3. 被动自动下发答案（按 exam.endAt 自动开放，零人工操作）
 * 4. 题库与考卷全量预览、按考试维度统计异常行为与流程线详情
 * 5. 教师端：学情合并成绩（支持展开单场考试/单套题库全班详情）、抖音风成员个人主页与关注、AI 教学助手
 * 6. 中间件：Redis 缓存（排行榜/学情）+ 持久化异步通知消息队列（Notice MQ）
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRedisCache } = require('./middleware/redis-cache');
const { createNoticeMQ } = require('./middleware/notice-mq');
const { parseUploadedPackage } = require('./zip-plan-parser');
const { createAiAgent } = require('./ai-agent');
const { allocatePaperScoreTable } = require('./paper-score');
const { classifyByDifficulty } = require('./paper-difficulty');
const { createAiDifficulty, OBJECTIVE_TYPES: DIFF_OBJECTIVE_TYPES, normalizeTypes: normalizeDiffTypes } = require('./ai-difficulty');
const { openSse } = require('./ai-agent/sse');
const { checkScope, isTeacherDomainQuestion, buildOffScopeReport } = require('./ai-agent/scope-guard');
/* 学生答案上传前的防篡改校验：拒绝客户端提交本地分数/报告/通过结论等字段 */
const { findClientScoreFields } = require('./score-guard');
/* 管理员端创建账号：与批量导入共用同一套口令策略 / 账号规则与角色权限表 */
const { ROLE_PERMISSIONS } = require('./roles');
const { hashPassword, randomPassword, checkPassword } = require('./auth');
const { ACCOUNT_RE } = require('./accounts-import');

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

/* 教师端通知合并键：同一学员的错题逾期提醒合并为一条（涉及的不同题库记录在 courses 中）；
 * 作弊/异常作答按答卷 attemptId 归并，其余按类型+标题+内容归并。 */
function wrongOverdueCoursesOf(n) {
  const out = new Set(Array.isArray(n && n.courses) ? n.courses : []);
  const m = String((n && n.content) || '').match(/《([^》]+)》/);
  if (m) out.add(m[1]);
  return Array.from(out);
}

function teacherNoticeKey(n) {
  if (!n || typeof n !== 'object') return '';
  if (n.type === 'wrong_overdue') {
    return `wrong_overdue|${n.studentId || n.studentName || ''}`;
  }
  if ((n.type === 'exam_cheat' || n.type === 'answer_anomaly') && n.attemptId) {
    return `${n.type}|${n.attemptId}`;
  }
  return `${n.type || ''}|${String(n.title || '').trim()}|${String(n.content || '').trim()}`;
}

/* 启动时一次性收敛历史重复通知，保留最新一条并累计 mergedCount，避免旧数据继续刷屏 */
function consolidateTeacherNotices(list) {
  if (!Array.isArray(list)) return false;
  const map = new Map();
  const out = [];
  for (const n of list) {
    const key = teacherNoticeKey(n);
    const prev = map.get(key);
    if (!prev) {
      const copy = Object.assign({}, n, {
        mergedCount: Math.max(1, Number(n.mergedCount) || 1),
        courses: wrongOverdueCoursesOf(n)
      });
      map.set(key, copy);
      out.push(copy);
      continue;
    }
    prev.mergedCount = (Number(prev.mergedCount) || 1) + 1;
    prev.courses = Array.from(new Set([...wrongOverdueCoursesOf(prev), ...wrongOverdueCoursesOf(n)]));
    const t = Date.parse(n.createdAt || '');
    const pt = Date.parse(prev.createdAt || '');
    if (Number.isFinite(t) && (!Number.isFinite(pt) || t > pt)) prev.createdAt = n.createdAt;
  }
  if (out.length !== list.length) {
    list.length = 0;
    list.push(...out);
    return true;
  }
  return false;
}

/* ==================== 管理员端创建学员 / 教师账号（班级单一数据源） ====================
 * 管理员端不另设班级：班级目录仅保留唯一教学班「26网安二区」（DEFAULT_STUDENT_CLASS_ID）；
 * 学员与教师均从该唯一班级中选择，不再展示「数据警务学院 · 2023 级」「网络安全学院 · 2023 级」。
 * 教师账号 classIds 仍保留数组结构以兼容多班管理能力。
 */
const DEFAULT_STUDENT_CLASS_ID = 'cls_2026_wa2';
const CLASS_CATALOG = [
  { id: 'cls_2026_wa2', name: '26网安二区', dept: '26网安二区', organizationId: 'org_ns' }
];
const ACCOUNT_COLORS = ['#1677ff', '#0f9d76', '#6b46c1', '#d97706', '#dc2626', '#0284c7'];

function classCatalogOf(DB) {
  const map = new Map();
  CLASS_CATALOG.forEach((c) => map.set(c.id, {
    id: c.id, name: c.name, dept: c.dept, organizationId: c.organizationId, studentCount: 0, teacherCount: 0
  }));
  /* 班级目录以 CLASS_CATALOG 为唯一来源：历史账号若仍带旧 classId，不再反向扩充出旧班级选项 */
  ((DB && DB.users) || []).forEach((u) => {
    if (u.role === 'admin') return;
    const ids = u.role === 'teacher' && Array.isArray(u.classIds) && u.classIds.length
      ? u.classIds
      : (u.classId ? [u.classId] : []);
    ids.forEach((cid) => {
      const c = map.get(cid);
      if (!c) return;
      if (u.role === 'student') c.studentCount += 1;
      else if (u.role === 'teacher') c.teacherCount += 1;
    });
  });
  return Array.from(map.values());
}

function classIdsOfUser(user) {
  if (!user) return [];
  if (user.role === 'teacher' && Array.isArray(user.classIds) && user.classIds.length) return user.classIds.filter(Boolean);
  if (Array.isArray(user.classIds) && user.classIds.length) return user.classIds.filter(Boolean);
  return user.classId ? [user.classId] : [];
}

function classInfoOf(DB, user) {
  const catalog = classCatalogOf(DB);
  const ids = classIdsOfUser(user);
  const names = ids.map((id) => {
    const hit = catalog.find((c) => c.id === id);
    return hit ? hit.name : id;
  });
  return {
    classId: user && user.classId ? user.classId : (ids[0] || null),
    classIds: ids,
    className: names[0] || '',
    classNames: names
  };
}

function studentClassIdOf(stu) {
  if (stu && stu.classId) return stu.classId;
  const text = String((stu && (stu.className || stu.dept)) || '');
  const hit = CLASS_CATALOG.find((c) => text && (text.includes(c.name) || text.includes(c.dept) || text.includes(c.name.split(' · ')[0])));
  return hit ? hit.id : '';
}

function studentClassNameOf(stu) {
  const id = studentClassIdOf(stu);
  const hit = CLASS_CATALOG.find((c) => c.id === id);
  if (hit) return hit.name;
  return String((stu && (stu.className || stu.dept)) || '');
}

/** 教师任教班级范围：仅教师角色且挂了班级时生效；管理员/未挂班教师返回 null（不缩小范围） */
function teacherClassScope(me) {
  if (!me) return null;
  const roles = Array.isArray(me.roles) && me.roles.length ? me.roles : [me.role];
  if (roles.includes('admin')) return null;
  if ((me.role || roles[0]) !== 'teacher') return null;
  const ids = Array.isArray(me.classIds) && me.classIds.length ? me.classIds.filter(Boolean) : (me.classId ? [me.classId] : []);
  return ids.length ? ids : null;
}

/* 演示/历史测试学员隔离（2026-12-27）：
 * 早期种子学员 2023011–2023014 与论坛网关自动建档测试账号（liang / oyu / admin02）仅对
 * 原演示教师陈立群（T1001）可见；潘队及后续新建教师账号一律不展示这些演示数据。 */
const LEGACY_DEMO_TEACHER_ID = 'u_tch';
const LEGACY_DEMO_TEACHER_ACCOUNT = 'T1001';
const LEGACY_DEMO_STUDENT_IDS = new Set(['u_stu1', 'u_stu2', 'u_stu3', 'u_stu4', 'u_gw7', 'u_gw10', 'u_gw15']);
function isLegacyDemoStudent(x) {
  const id = typeof x === 'string' ? x : (x && (x.userId || x.studentId || x.id));
  return LEGACY_DEMO_STUDENT_IDS.has(id);
}
function canSeeLegacyDemoStudents(me) {
  return !!me && (me.id === LEGACY_DEMO_TEACHER_ID || String(me.account || '') === LEGACY_DEMO_TEACHER_ACCOUNT);
}
/** 班级成员按学号升序排列：数字学号按数值升序（学员01→…→学员38→…→学员50），非数字排末尾 */
function compareStudentsAsc(a, b) {
  const noA = String(a.studentNo || a.account || '');
  const noB = String(b.studentNo || b.account || '');
  const numA = /^\d+$/.test(noA) ? Number(noA) : Number.MAX_SAFE_INTEGER;
  const numB = /^\d+$/.test(noB) ? Number(noB) : Number.MAX_SAFE_INTEGER;
  if (numA !== numB) return numA - numB;
  return noA.localeCompare(noB) || String(a.realName || '').localeCompare(String(b.realName || ''), 'zh-CN');
}

/**
 * 混合包（离线 App + 在线同步）「反馈问题」身份委派
 *
 * 离线混合包的教师/管理员会话在后台只读服务账号（默认 ai_tutor）换取在线令牌，
 * 若在线请求直接用该令牌：教师反馈会被记到服务账号名下，管理员端调用管理员接口会 403，
 * 导致发布试卷只写进管理员手机本地、学生端在线数据看不到。
 * 因此允许指定服务账号通过 `X-YJ-Actor`（base64url JSON：id/role/account/realName/studentNo）
 * 声明当前离线登录用户的真实身份；管理员身份仅放行数据同步所需的管理接口白名单（含发布/组卷/
 * 预览/通知/异常/反馈），真实用户令牌不受影响。
 */
const HYBRID_ACTOR_ACCOUNTS = new Set(
  String(process.env.YJ_HYBRID_ACTOR_ACCOUNTS || 'ai_tutor')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);
const FEEDBACK_ACTOR_ROLES = new Set(['student', 'teacher', 'admin']);
/**
 * 允许混合包离线管理员（X-YJ-Actor.role=admin）经服务账号访问的在线同步接口白名单：
 * 发布中心/组卷发布/题库发放/预览/AI 难度评估/通知/异常核实/反馈收件箱。
 * 不包含重置数据、上传方案、AI 生成题库等高风险管理接口，避免扩大代理解释范围。
 */
const HYBRID_ADMIN_DELEGATE_RE =
  /^\/api\/v1\/v2\/admin\/(?:feedback(?:\/|$)|publish-hub$|ai\/difficulty$|ai-compose-exam$|notices(?:\/|$)|anomalies(?:\/|$)|exams(?:\/|$)|accounts(?:\/|$)|account-options(?:\?|$)|banks\/(?:[\w-]+\/(?:publish|preview))$)/;

function decodeHybridActor(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 600) return null;
  try {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    const a = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    if (!a || typeof a !== 'object') return null;
    const id = String(a.id || a.userId || '').trim().slice(0, 48);
    const role = String(a.role || '').trim();
    if (!id || !FEEDBACK_ACTOR_ROLES.has(role)) return null;
    const account = String(a.account || '').trim().slice(0, 64);
    const realName = String(a.realName || a.name || account || '').trim().slice(0, 64);
    return {
      id,
      userId: id,
      role,
      roles: [role],
      account,
      name: realName,
      realName,
      studentNo: String(a.studentNo || '').trim().slice(0, 32)
    };
  } catch {
    return null;
  }
}

function hoursFromNow(h) {
  return new Date(Date.now() + h * 3600000).toISOString();
}

function daysFromNow(days) {
  return new Date(Date.now() + days * 86400000).toISOString();
}

/**
 * 答案开放口径：学员交卷后即可查看分数，标准答案与解析在本场考试结束时间 endAt 到达后自动开放。
 * 保留函数名以兼容既有调用点；endAt 缺失时按已开放处理，避免历史无时间窗的考试永久锁定。
 */
function isAnswerAutoReleased(exam, atMs = Date.now()) {
  if (!exam || !exam.endAt) return true;
  const endMs = new Date(exam.endAt).getTime();
  return Number.isFinite(endMs) ? atMs >= endMs : true;
}

function createInitialStore() {
  return {
    courses: [],
    plans: [],
    banks: [],
    boundExams: [],
    practiceProgress: {},
    wrongRewrites: [],
    leaderboard: [],
    anomalies: [],
    teacherNotices: [],
    /** 管理员端通知收件箱（页面切换作弊告警等系统自动通知，与教师端各自独立已读状态） */
    adminNotices: [],
    /** 试卷库：管理员「生成试卷」后移交入库的试卷（待发布 / 已发布），可预览后发布到学生端 */
    paperLibrary: [],
    /** 反馈问题记录（学生/教师提交，管理员端首页反馈问题收件箱接收并回复） */
    feedback: [],
    /** 教师给学员的学习提醒（AI 智能体 send_student_reminder 写操作落地记录） */
    studentReminders: [],
    teacherFollows: ['u_stu3'],
    userProfiles: {},
    telemetryEvents: [],
    studentsMeta: [
      { userId: 'u_stu2', realName: '李明轩', studentNo: '2023012', dept: '26网安二区', classId: 'cls_2026_wa2', className: '26网安二区', avatarColor: '#059669' },
      { userId: 'u_stu1', realName: '张予安', studentNo: '2023011', dept: '26网安二区', classId: 'cls_2026_wa2', className: '26网安二区', avatarColor: '#1677ff' },
      { userId: 'u_stu4', realName: '赵佳琪', studentNo: '2023014', dept: '26网安二区', classId: 'cls_2026_wa2', className: '26网安二区', avatarColor: '#0284c7' },
      { userId: 'u_stu5', realName: '陈志豪', studentNo: '2023015', dept: '26网安二区', classId: 'cls_2026_wa2', className: '26网安二区', avatarColor: '#f97316' },
      { userId: 'u_stu3', realName: '王思远', studentNo: '2023013', dept: '26网安二区', classId: 'cls_2026_wa2', className: '26网安二区', avatarColor: '#dc2626' }
    ]
  };
}

function createV2Domain({ dataDir, secrets = null, corsHeaders = null, syncHub = null }) {
  const file = path.join(dataDir, 'v2-domain.json');
  const banksDir = path.join(dataDir, 'v2-banks');
  const poolsDir = path.join(dataDir, 'v2-plan-pools');
  fs.mkdirSync(banksDir, { recursive: true });
  fs.mkdirSync(poolsDir, { recursive: true });

  const cache = createRedisCache();
  const mq = createNoticeMQ({ dataDir });
  /* 教师端 AI 智能体（方案 A：BFF 内置轻量 Agent 内核；未配 Key/异常时自动降级为下方规则引擎） */
  const teacherAiAgent = createAiAgent({ dataDir, secrets });
  /* 题目难度 AI 评估：服务端用自带 Key 调 DeepSeek 打分，按内容哈希缓存，失败回退；仅服务端持有 Key */
  const aiDifficulty = createAiDifficulty({ dataDir, secrets });
  const aiDiffRate = new Map();
  const aiDiffInflight = new Map();
  function allowAiDifficultyCall(userKey) {
    const now = Date.now();
    const limit = Math.max(1, Number(process.env.YJ_AI_DIFFICULTY_RPM) || 10);
    const key = String(userKey || 'admin');
    let rec = aiDiffRate.get(key);
    if (!rec || now - rec.start >= 60000) {
      rec = { start: now, count: 0 };
      aiDiffRate.set(key, rec);
    }
    if (rec.count >= limit) return false;
    rec.count += 1;
    if (aiDiffRate.size > 500) {
      for (const [k, v] of aiDiffRate) {
        if (now - v.start >= 60000) aiDiffRate.delete(k);
      }
    }
    return true;
  }
  let store = null;
  /* 当前主库有效账号 id 集合：每次 handle 入口按 DB.users 刷新，
   * 供 buildClassData 过滤 studentsMeta 中已无对应账号的历史幽灵记录（如旧种子遗留的 u_stu4/u_stu5） */
  let activeUserIds = null;

  function load() {
    if (store) return store;
    try {
      if (fs.existsSync(file)) {
        store = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(store.teacherFollows)) store.teacherFollows = ['u_stu3'];
        if (!Array.isArray(store.anomalies)) store.anomalies = [];
        if (!Array.isArray(store.teacherNotices)) store.teacherNotices = [];
        if (consolidateTeacherNotices(store.teacherNotices)) persist();
        if (!Array.isArray(store.adminNotices)) store.adminNotices = [];
        if (!Array.isArray(store.paperLibrary)) store.paperLibrary = [];
        if (!Array.isArray(store.feedback)) store.feedback = [];
        if (!Array.isArray(store.studentReminders)) store.studentReminders = [];
        if (!store.userProfiles || typeof store.userProfiles !== 'object') store.userProfiles = {};
        if (!Array.isArray(store.studentsMeta)) store.studentsMeta = createInitialStore().studentsMeta;
        return store;
      }
    } catch {
      /* 重建 */
    }
    store = createInitialStore();
    persist();
    return store;
  }

  function persist() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
    } catch {
      /* 忽略写盘错误 */
    }
  }

  function saveBankQuestions(bankId, questions) {
    fs.mkdirSync(banksDir, { recursive: true });
    fs.writeFileSync(path.join(banksDir, `${bankId}.json`), JSON.stringify(questions), 'utf8');
  }

  function loadBankQuestions(bankId) {
    const f = path.join(banksDir, `${bankId}.json`);
    if (!fs.existsSync(f)) return [];
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return [];
    }
  }

  function savePlanPool(planId, weeks) {
    fs.mkdirSync(poolsDir, { recursive: true });
    fs.writeFileSync(path.join(poolsDir, `${planId}.json`), JSON.stringify(weeks), 'utf8');
  }

  function loadPlanPool(planId) {
    const f = path.join(poolsDir, `${planId}.json`);
    if (!fs.existsSync(f)) return [];
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return [];
    }
  }

  /** 发布实时同步事件（三端 SSE 广播）：未注入同步中心时静默忽略，不影响业务写入 */
  function publishSync(topic, payload) {
    try {
      if (syncHub && typeof syncHub.publish === 'function') return syncHub.publish(topic, payload);
    } catch {
      /* 同步广播失败不影响接口响应 */
    }
    return null;
  }

  function hasRole(me, roles) {
    if (!me) return false;
    const list = Array.isArray(me.roles) && me.roles.length ? me.roles : [me.role];
    return roles.some((r) => list.includes(r));
  }

  function normalizeAns(v) {
    if (Array.isArray(v)) return [...v].map(String).sort().join(',');
    return String(v ?? '').trim().toUpperCase();
  }

  /* ==================== 学员刷题会话（退出后恢复进度与做题痕迹） ==================== */

  /** 刷题会话纳入恢复范围的题量：与学员端一次拉取的题量保持一致 */
  const PRACTICE_SESSION_LIMIT = 50;

  /** 答案清洗：只接受字符串或字符串数组，限制长度，避免异常载荷把会话进度撑大 */
  function cleanPracticeAnswer(v) {
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => String(x ?? '').slice(0, 64));
    if (v === null || v === undefined) return '';
    return String(v).slice(0, 4000);
  }

  function cleanPracticeAnswers(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    Object.keys(obj)
      .slice(0, 200)
      .forEach((qid) => {
        out[String(qid).slice(0, 64)] = cleanPracticeAnswer(obj[qid]);
      });
    return out;
  }

  /**
   * 读取「本轮刷题会话」。历史进度只有 practicedIds / correctIds，没有 session 字段。
   * 注意：session 为空对象也视为「已有会话」（例如「再刷一轮」主动重置），此时不再从历史进度回填痕迹。
   */
  function getPracticeSession(prog) {
    if (!prog || !prog.session || typeof prog.session !== 'object' || Array.isArray(prog.session)) return null;
    const ss = prog.session;
    if (!ss.answers || typeof ss.answers !== 'object' || Array.isArray(ss.answers)) ss.answers = {};
    if (!ss.results || typeof ss.results !== 'object' || Array.isArray(ss.results)) ss.results = {};
    if (typeof ss.lastIndex !== 'number' || !Number.isFinite(ss.lastIndex) || ss.lastIndex < 0) ss.lastIndex = 0;
    if (typeof ss.lastQuestionId !== 'string') ss.lastQuestionId = '';
    if (typeof ss.clientAt !== 'number' || !Number.isFinite(ss.clientAt) || ss.clientAt < 0) ss.clientAt = 0;
    return ss;
  }

  /**
   * 兼容升级前的历史进度：按 practicedIds / correctIds（以及错题本里的 myLastAnswer）还原本轮做题痕迹，
   * 并把续刷位置定位到该题单中第一道未练的题。仅在题库暂无 session 时调用。
   */
  function buildLegacyPracticeSession(s, me, bank, list, prog) {
    const now = new Date().toISOString();
    const practiced = new Set(Array.isArray(prog.practicedIds) ? prog.practicedIds : []);
    const correct = new Set(Array.isArray(prog.correctIds) ? prog.correctIds : []);
    const wrongByQid = new Map();
    (s.wrongRewrites || []).forEach((w) => {
      if (!w || !w.qid) return;
      if (w.userId !== me.id || (w.sourceType || 'bank') !== 'bank') return;
      if (w.bankId && w.bankId !== bank.id) return;
      if (!w.bankId && w.sourceTitle && bank.title && w.sourceTitle !== bank.title) return;
      if (!wrongByQid.has(w.qid)) wrongByQid.set(w.qid, w);
    });
    const answers = {};
    const results = {};
    let resumeIdx = -1;
    (list || []).forEach((q, i) => {
      if (!practiced.has(q.id)) {
        if (resumeIdx < 0) resumeIdx = i;
        return;
      }
      const ok = correct.has(q.id);
      let myAns;
      const isSubjective = q.type === 'essay' || q.type === 'short';
      if (ok) {
        if (!isSubjective && q.answer !== undefined) myAns = Array.isArray(q.answer) ? [...q.answer] : q.answer;
      } else {
        const w = wrongByQid.get(q.id);
        if (w && w.myLastAnswer !== undefined && w.myLastAnswer !== null) myAns = w.myLastAnswer;
      }
      const stored = myAns !== undefined ? cleanPracticeAnswer(myAns) : '';
      if (myAns !== undefined) answers[q.id] = stored;
      results[q.id] = {
        firstAnswer: stored,
        firstCorrect: ok,
        latestAnswer: stored,
        latestCorrect: ok,
        firstAt: now,
        latestAt: now,
        legacy: true
      };
    });
    const total = (list || []).length;
    const lastIndex = total ? (resumeIdx >= 0 ? resumeIdx : total - 1) : 0;
    return {
      lastQuestionId: (list && list[lastIndex] && list[lastIndex].id) || '',
      lastIndex,
      answers,
      results,
      clientAt: 0,
      legacyBackfilled: true,
      updatedAt: now
    };
  }

  /** 取（必要时创建并回填）当前学员在该题库的刷题会话 */
  function ensurePracticeSession(s, me, bank, allQs, prog) {
    let ss = getPracticeSession(prog);
    if (ss) return ss;
    ss = buildLegacyPracticeSession(s, me, bank, allQs.slice(0, PRACTICE_SESSION_LIMIT), prog);
    prog.session = ss;
    return ss;
  }

  /** 会话位置/答案写入是否早于已保存状态（多标签页或卸载时补发可能乱序） */
  function practiceClientAt(b) {
    const n = Number(b && b.clientAt);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /**
   * 考试错题自动同步：把已交卷（graded / 待阅卷但客观题已判分）的答卷中未得满分的题目
   * 自动写入错题本（sourceType='exam'），同一场考试同一题只保留一条记录。
   * - 幂等：同一答卷重复调用不会重复添加，也不会覆盖学员已重写的状态/截止时间
   * - 补考再次做错：累加 wrongCount 并重新置为待重写
   * - 简答题仅在教师确认（status='graded'）后参与同步，避免 AI 初评分误生成错题
   */
  function syncExamWrongsFromAttempts(DB, userId) {
    if (!DB || !Array.isArray(DB.attempts) || !Array.isArray(DB.exams)) return 0;
    const s = load();
    if (!Array.isArray(s.wrongRewrites)) s.wrongRewrites = [];
    let changed = 0;
    const examById = new Map(DB.exams.map((e) => [e.id, e]));
    const boundById = new Map((s.boundExams || []).map((e) => [e.id, e]));

    DB.attempts.forEach((a) => {
      if (!a || (userId && a.userId !== userId)) return;
      if (a.status !== 'graded' && a.status !== 'submitted') return;
      if (!Array.isArray(a.details) || !a.details.length) return;
      const exam = examById.get(a.examId) || boundById.get(a.examId);
      if (!exam) return;
      const bound = boundById.get(a.examId);
      const snapList = Array.isArray(a.snapshot) ? a.snapshot : [];

      a.details.forEach((d) => {
        if (!d || !d.qid) return;
        const full = Number(d.score) || 0;
        const awarded = Number(d.awarded) || 0;
        /* 得满分不算错题 */
        if (full > 0 && awarded >= full) return;
        /* 简答题未确认前成绩未生效，暂不写入错题本 */
        if (a.status !== 'graded' && (d.type === 'essay' || d.type === 'short')) return;
        const snap = snapList.find((x) => x.qid === d.qid);
        if (!snap) return;

        const qid = String(d.qid);
        const safeExamId = String(a.examId).replace(/[^\w-]/g, '_');
        const safeQid = qid.replace(/[^\w-]/g, '_');
        const id = `wr_exam_${safeExamId}_${safeQid}`;
        const title = exam.title || `${exam.courseName || ''}考试`;
        const content = {
          id,
          userId: a.userId,
          qid,
          bankId: (bound && bound.bankId) || exam.bankId || '',
          examId: a.examId,
          sourceId: a.examId,
          attemptId: a.id,
          sourceType: 'exam',
          sourceTitle: title,
          courseName: exam.courseName || (bound && bound.courseName) || '',
          chapterName: (bound && bound.chapterName) || exam.chapterName || '',
          type: snap.type || d.type,
          stem: snap.stem || '',
          options: Array.isArray(snap.options) ? snap.options : [],
          myLastAnswer: d.answer ?? null,
          answer: snap.answer,
          analysis: snap.analysis || '',
          wrongCount: 1,
          rewriteDeadline: daysFromNow(3),
          rewriteStatus: 'pending',
          overdueNotified: false
        };

        let w = s.wrongRewrites.find((x) => x.id === id);
        if (!w) {
          w = s.wrongRewrites.find(
            (x) => x.userId === a.userId && x.sourceType === 'exam' && x.qid === qid && (x.examId || x.sourceId) === a.examId
          );
        }
        if (!w) {
          s.wrongRewrites.unshift(content);
          changed += 1;
          return;
        }
        /* 已存在：内容字段始终对齐最新题目快照，但状态/截止时间/次数只在补考再次做错时重置 */
        const isNewAttempt = !!w.attemptId && w.attemptId !== a.id;
        const prevStatus = w.rewriteStatus;
        const prevDeadline = w.rewriteDeadline;
        const prevNotified = w.overdueNotified;
        const prevCount = Number(w.wrongCount) || 1;
        w.id = w.id || id;
        w.bankId = content.bankId;
        w.examId = content.examId;
        w.sourceId = content.sourceId;
        w.sourceTitle = content.sourceTitle;
        w.courseName = content.courseName;
        w.chapterName = content.chapterName;
        w.type = content.type;
        w.stem = content.stem;
        w.options = content.options;
        w.answer = content.answer;
        w.analysis = content.analysis;
        if (isNewAttempt) {
          w.attemptId = a.id;
          w.myLastAnswer = content.myLastAnswer;
          w.wrongCount = prevCount + 1;
          w.rewriteStatus = 'pending';
          w.rewriteDeadline = content.rewriteDeadline;
          w.overdueNotified = false;
          changed += 1;
        } else {
          w.myLastAnswer = content.myLastAnswer;
          if (!w.rewriteDeadline) w.rewriteDeadline = content.rewriteDeadline;
          w.rewriteStatus = prevStatus || 'pending';
          w.overdueNotified = prevNotified;
          if (!w.attemptId) w.attemptId = a.id;
        }
      });
    });

    if (changed > 0) {
      persist();
      try {
        cache.del('teacher:overview');
      } catch {
        /* 忽略缓存清理失败 */
      }
    }
    return changed;
  }

  /* 订阅异步通知消息队列 */
  mq.subscribe('notice.exam_anomaly', async (payload) => {
    const s = load();
    const nowIso = new Date().toISOString();
    const anomalyId = String(payload.anomalyId || '');
    const feedbackNote = String(payload.feedbackNote || '');
    const title = payload.title || '';
    const content = feedbackNote ? `${payload.content || ''}（管理员反馈：${feedbackNote}）` : `${payload.content || ''}`;
    /* 同一异常只保留一条教师端通知：补充反馈时原地更新，避免重复占屏；撤回推送会直接移除该通知 */
    let nt = anomalyId
      ? s.teacherNotices.find((x) => x.type === 'exam_anomaly' && x.anomalyId === anomalyId)
      : null;
    if (nt) {
      nt.title = title || nt.title;
      nt.content = content;
      nt.feedbackNote = feedbackNote;
      nt.sourceLabel = payload.sourceLabel || nt.sourceLabel || '管理员审核反馈（实时同步送达）';
      nt.read = false;
      nt.readAt = null;
      nt.updatedAt = nowIso;
    } else {
      nt = {
        id: makeId('nt'),
        type: 'exam_anomaly',
        anomalyId,
        title,
        content,
        studentId: payload.studentId,
        studentName: payload.studentName,
        examId: payload.examId || null,
        /** 管理员反馈说明（向教师反馈学生异常情况时填写，随通知一起送达教师端） */
        feedbackNote,
        sourceLabel: payload.sourceLabel || '管理员审核反馈（实时同步送达）',
        read: false,
        readAt: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      s.teacherNotices.unshift(nt);
    }
    persist();
    await cache.del('teacher:overview');
    publishSync('notice.created', {
      roles: ['teacher', 'admin'],
      data: {
        type: 'exam_anomaly',
        noticeId: nt.id,
        anomalyId,
        title: nt.title,
        content: nt.content,
        feedbackNote: nt.feedbackNote,
        studentId: nt.studentId,
        studentName: nt.studentName,
        examId: nt.examId
      }
    });
  });

  mq.subscribe('notice.wrong_overdue', async (payload) => {
    const s = load();
    const now = new Date().toISOString();
    const candidate = {
      type: 'wrong_overdue',
      title: payload.title,
      content: payload.content,
      studentId: payload.studentId,
      studentName: payload.studentName,
      sourceLabel: '错题逾期提醒（服务端实时送达）'
    };
    const key = teacherNoticeKey(candidate);
    const existing = s.teacherNotices.find((n) => teacherNoticeKey(n) === key);
    let mergedCount = 1;
    if (existing) {
      /* 同一学员同一题库的逾期提醒只保留一条，累计次数并刷新到最近一次触发时间 */
      existing.mergedCount = (Number(existing.mergedCount) || 1) + 1;
      existing.courses = Array.from(new Set([...wrongOverdueCoursesOf(existing), ...wrongOverdueCoursesOf(candidate)]));
      existing.createdAt = now;
      existing.read = false;
      existing.readAt = null;
      existing.sourceLabel = candidate.sourceLabel;
      mergedCount = existing.mergedCount;
    } else {
      s.teacherNotices.unshift(
        Object.assign({ id: makeId('nt'), read: false, readAt: null, createdAt: now, mergedCount: 1 }, candidate)
      );
    }
    persist();
    await cache.del('teacher:overview');
    publishSync('notice.created', {
      roles: ['teacher'],
      data: {
        type: 'wrong_overdue',
        title: candidate.title,
        studentId: candidate.studentId,
        studentName: candidate.studentName,
        mergedCount
      }
    });
  });

  /* 页面切换作弊告警：服务端状态机判定作弊嫌疑后发布，一次订阅分别写入管理员端与教师端收件箱（各自独立已读）。
     幂等键为 cheat:{attemptId}，消费端再按 attemptId 校验一次，MQ 重试/重放不会生成第二条通知。 */
  mq.subscribe('notice.exam_cheat', async (payload) => {
    const s = load();
    const nowIso = new Date().toISOString();
    const attemptId = payload.attemptId || '';
    if (!attemptId) return;
    const base = {
      type: 'exam_cheat',
      title: payload.title || '考试作弊告警',
      content: payload.content || '',
      studentId: payload.studentId || '',
      studentName: payload.studentName || '',
      studentNo: payload.studentNo || '',
      dept: payload.dept || '',
      examId: payload.examId || null,
      examTitle: payload.examTitle || '',
      attemptId,
      leaveCount: Number(payload.leaveCount) || 2,
      firstLeaveAt: payload.firstLeaveAt || null,
      cheatDetectedAt: payload.cheatDetectedAt || null,
      triggerMethod: payload.triggerMethod || '',
      triggerMethodLabel: payload.triggerMethodLabel || '',
      riskLevel: 'high',
      source: payload.source || 'system_page_switch',
      sourceLabel: payload.sourceLabel || '系统自动检测（页面切换）',
      /* 第二次离开触发自动交卷的结果：两端通知卡片展示"已自动交卷"与锁定状态 */
      autoSubmitted: !!payload.autoSubmitted,
      autoSubmittedAt: payload.autoSubmittedAt || null,
      autoSubmitDone: !!payload.autoSubmitDone,
      answersLocked: !!payload.answersLocked,
      attemptStatus: payload.attemptStatus || null,
      submittedAt: payload.submittedAt || null,
      objectiveScore: payload.objectiveScore !== undefined ? payload.objectiveScore : null,
      totalScore: payload.totalScore !== undefined ? payload.totalScore : null,
      submitCause: payload.submitCause || null,
      reviewStatus: 'pending_review',
      revoked: false
    };
    /* 教师端收件箱（复用 /teacher-notices 通知中心，新增 exam_cheat 类型） */
    let t = s.teacherNotices.find((n) => n.type === 'exam_cheat' && n.attemptId === attemptId);
    if (!t) {
      t = Object.assign({ id: makeId('nt'), read: false, readAt: null, createdAt: nowIso }, base);
      s.teacherNotices.unshift(t);
    } else {
      t.leaveCount = Math.max(t.leaveCount || 0, base.leaveCount);
      t.updatedAt = nowIso;
    }
    /* 管理员端收件箱（新增极简通知收件箱） */
    let a = s.adminNotices.find((n) => n.type === 'exam_cheat' && n.attemptId === attemptId);
    if (!a) {
      a = Object.assign({ id: makeId('an'), read: false, readAt: null, createdAt: nowIso }, base);
      s.adminNotices.unshift(a);
    } else {
      a.leaveCount = Math.max(a.leaveCount || 0, base.leaveCount);
      a.updatedAt = nowIso;
    }
    persist();
    await cache.del('teacher:overview');
    publishSync('notice.created', {
      roles: ['teacher', 'admin'],
      data: {
        type: 'exam_cheat',
        attemptId,
        leaveCount: base.leaveCount,
        studentId: base.studentId,
        studentName: base.studentName,
        studentNo: base.studentNo,
        examId: base.examId,
        examTitle: base.examTitle,
        autoSubmitted: base.autoSubmitted,
        riskLevel: 'high',
        title: base.title
      }
    });
  });

  /* 异常作答监测：服务端按规则校验并落库后发布，同一答卷合并为一条教师端通知，内部维护 anomalies 明细。
     MQ 幂等键按“答卷+题目+异常类型+规则”生成，重复消费不会生成重复明细；新异常到达时重新置为未读提醒跟进。 */
  mq.subscribe('notice.answer_anomaly', async (payload) => {
    const s = load();
    const attemptId = payload && payload.attemptId ? String(payload.attemptId) : '';
    const anomaly = payload && payload.anomaly && typeof payload.anomaly === 'object' ? payload.anomaly : null;
    if (!attemptId || !anomaly) return;
    const nowIso = new Date().toISOString();
    const record = Object.assign({}, anomaly);
    const keyOf = (x) => `${x.questionId || ''}:${x.anomalyType || ''}:${x.ruleId || x.anomalyType || ''}`;

    /* 异常作答提醒同时落入教师端收件箱与管理员端收件箱（各自独立已读），
       同一答卷合并为一条通知，内部维护 anomalies 明细；新异常到达重新置未读。 */
    const upsertNotice = (list, prefix) => {
      let n = list.find((x) => x.type === 'answer_anomaly' && x.attemptId === attemptId);
      if (!n) {
        n = {
          id: makeId(prefix),
          type: 'answer_anomaly',
          title: payload.title || '异常作答提醒',
          content: payload.content || '',
          studentId: payload.studentId || anomaly.studentId || '',
          studentName: payload.studentName || anomaly.studentName || '',
          studentNo: payload.studentNo || anomaly.studentNo || '',
          dept: payload.dept || anomaly.dept || '',
          examId: payload.examId || anomaly.examId || null,
          examTitle: payload.examTitle || anomaly.examTitle || '',
          attemptId,
          anomalies: [],
          anomalyCount: 0,
          anomalyTypes: [],
          latestAnomalyAt: null,
          riskLevel: payload.riskLevel || anomaly.riskLevel || 'medium',
          source: 'system_answer_monitor',
          sourceLabel: payload.sourceLabel || '系统自动检测（异常作答监测）',
          read: false,
          readAt: null,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        list.unshift(n);
      }
      const arr = Array.isArray(n.anomalies) ? n.anomalies.slice() : [];
      const idx = arr.findIndex((x) => x && keyOf(x) === keyOf(record));
      if (idx >= 0) arr[idx] = Object.assign({}, arr[idx], record);
      else arr.unshift(Object.assign({}, record));
      n.anomalies = arr.slice(0, 50);
      n.anomalyCount = Math.max(Number(payload.anomalyCountForAttempt) || 0, n.anomalies.length);
      n.anomalyTypes = Array.from(new Set(n.anomalies.map((x) => x.anomalyLabel || x.anomalyType).filter(Boolean)));
      n.latestAnomalyAt = record.answerAt || record.occurredAt || nowIso;
      n.riskLevel = n.anomalies.some((x) => x.riskLevel === 'high') ? 'high' : 'medium';
      n.title = `【异常作答提醒】${n.studentName}（${n.studentNo || '-'}）在「${n.examTitle || '-'}」检测到 ${n.anomalyCount} 项异常作答`;
      n.content = `${payload.content || ''}${n.anomalyTypes.length ? `（累计 ${n.anomalyCount} 项：${n.anomalyTypes.join('、')}）` : ''}`;
      n.updatedAt = nowIso;
      if (idx < 0) {
        n.read = false;
        n.readAt = null;
      }
      return n;
    };

    const t = upsertNotice(s.teacherNotices, 'nt');
    upsertNotice(s.adminNotices, 'an');
    persist();
    await cache.del('teacher:overview');
    publishSync('notice.created', {
      roles: ['teacher', 'admin'],
      data: {
        type: 'answer_anomaly',
        attemptId,
        studentId: t.studentId,
        studentName: t.studentName,
        studentNo: t.studentNo,
        examId: t.examId,
        examTitle: t.examTitle,
        anomalyCount: t.anomalyCount,
        anomalyTypes: t.anomalyTypes,
        riskLevel: t.riskLevel,
        title: t.title
      }
    });
  });

  /** 发布异常作答提醒到消息队列（幂等键按答卷+题目+异常类型+规则生成） */
  function publishAnswerAnomaly(payload) {
    const attemptId = payload && payload.attemptId ? payload.attemptId : '';
    return mq.publish('notice.answer_anomaly', payload, { idempotencyKey: payload.dedupeKey || `answer-anomaly:${attemptId}` });
  }

  /** 发布页面切换作弊告警到消息队列（幂等键按答卷生成） */
  function publishCheatAlert(payload) {
    const attemptId = payload && payload.attemptId ? payload.attemptId : '';
    return mq.publish('notice.exam_cheat', payload, { idempotencyKey: payload.dedupeKey || `cheat:${attemptId}` });
  }

  /** 第 3 次及以后离开：只更新两端通知中的累计次数，不新发通知 */
  function syncCheatCount(attemptId, leaveCount) {
    const s = load();
    let changed = false;
    [s.teacherNotices, s.adminNotices].forEach((list) => {
      const n = list.find((x) => x.type === 'exam_cheat' && x.attemptId === attemptId);
      if (n && Number(n.leaveCount) !== Number(leaveCount)) {
        n.leaveCount = Number(leaveCount);
        n.updatedAt = new Date().toISOString();
        changed = true;
      }
    });
    if (changed) persist();
    if (changed) publishSync('anomaly.updated', { roles: ['teacher', 'admin'], data: { attemptId, leaveCount } });
    return changed;
  }

  /** 复核状态同步到两端通知（教师确认作弊 / 管理员撤销误报） */
  function syncCheatReview(attemptId, review) {
    const s = load();
    const at = review && review.at ? review.at : new Date().toISOString();
    let changed = false;
    [s.teacherNotices, s.adminNotices].forEach((list, idx) => {
      const n = list.find((x) => x.type === 'exam_cheat' && x.attemptId === attemptId);
      if (!n) return;
      n.reviewStatus = review.status;
      n.revoked = review.status === 'dismissed_false_positive';
      n.reviewedAt = at;
      n.reviewedBy = review.byName || review.by || '';
      n.reviewNote = review.note || '';
      /* 管理员撤销误报后，其收件箱对应通知自动标记已读，避免继续显示未读红点 */
      if (idx === 1 && review.status === 'dismissed_false_positive' && !n.read) {
        n.read = true;
        n.readAt = at;
      }
      n.updatedAt = at;
      changed = true;
    });
    if (changed) persist();
    if (changed) {
      publishSync('anomaly.reviewed', {
        roles: ['teacher', 'admin'],
        data: { attemptId, status: review.status, byName: review.byName || review.by || '', note: review.note || '', at }
      });
    }
    return changed;
  }

  /** 查询某份答卷在两端收件箱的送达/已读状态（供违规汇总记录补充投递字段） */
  function getCheatNoticeState(attemptId) {
    const s = load();
    const a = s.adminNotices.find((n) => n.type === 'exam_cheat' && n.attemptId === attemptId);
    const t = s.teacherNotices.find((n) => n.type === 'exam_cheat' && n.attemptId === attemptId);
    if (!a && !t) return null;
    return {
      admin: a ? { id: a.id, read: !!a.read, readAt: a.readAt || null, createdAt: a.createdAt } : null,
      teacher: t ? { id: t.id, read: !!t.read, readAt: t.readAt || null, createdAt: t.createdAt } : null,
      reviewStatus: (a && a.reviewStatus) || (t && t.reviewStatus) || null
    };
  }

  /**
   * 标准周考默认题型结构：单选5题(4分/题) + 多选5题(6分/题) + 判断10题(2分/题) + 论述2题(15分/题) = 100 分 / 20 分钟
   * 题量可由管理员在发布组卷页按题型自由调整（0~50 题，整卷 ≤100 题），每题分值固定，总分按实际题量累计。
   */
  const STANDARD_PAPER_STRUCTURE = [
    { type: 'single', need: 5, score: 4 },
    { type: 'multiple', need: 5, score: 6 },
    { type: 'judge', need: 10, score: 2 },
    { type: 'essay', need: 2, score: 15 }
  ];
  const PAPER_TYPE_ORDER = ['single', 'multiple', 'judge', 'essay'];
  const PAPER_TYPE_LABEL = { single: '单选', multiple: '多选', judge: '判断', essay: '论述' };
  const PAPER_TYPE_RANK = { single: 0, multiple: 1, judge: 2, essay: 3 };
  const MAX_PAPER_COUNT_PER_TYPE = 50;
  const MAX_PAPER_TOTAL_QUESTIONS = 100;

  function round1(n) {
    return Math.round(Number(n) * 10) / 10;
  }

  /**
   * 单题分值：
   * - 新试卷 unitScores[type] 为数字（同题型所有题目统一分值），直接使用；
   * - 旧试卷 unitScores[type] 为 { easy, medium, hard } 时兼容旧口径，按 questionDifficulty[qid] 取分；
   * - 都没有时回退标准结构 4/6/2/15。
   */
  function scoreOfQuestion(q, unitScores, questionDifficulty) {
    const type = q && q.type;
    const conf = unitScores && type != null ? unitScores[type] : null;
    if (typeof conf === 'number' && conf > 0) return conf;
    if (conf && typeof conf === 'object') {
      const level = (questionDifficulty && q && questionDifficulty[String(q.id)]) || 'medium';
      let v = conf[level];
      if (v == null) {
        if (conf.medium != null) v = conf.medium;
        else v = Object.values(conf).find((x) => Number(x) > 0);
      }
      if (Number(v) > 0) return Number(v);
    }
    const hit = STANDARD_PAPER_STRUCTURE.find((x) => x.type === type);
    return hit ? hit.score : 15;
  }

  /** 统计题库 / 题目集合中各题型数量（用于题量上限与发布中心展示） */
  function countQuestionTypes(questions) {
    const out = { single: 0, multiple: 0, judge: 0, essay: 0 };
    (Array.isArray(questions) ? questions : []).forEach((q) => {
      if (q && out[q.type] != null) out[q.type] += 1;
    });
    return out;
  }

  /** Fisher–Yates 洗牌（只打乱传入数组的副本，不改变题型归属） */
  function shuffleList(list) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  /**
   * 解析管理员提交的题量配置：缺省按标准结构（不足时取题库实际题量）；
   * 显式传入则逐项校验（整数、≥0、不超过题库该题型总数、单题型 ≤50、整卷 ≤100）。
   */
  function resolvePaperCounts(allQuestions, input) {
    const available = countQuestionTypes(allQuestions);
    const counts = {};
    const explicit = input && typeof input === 'object' ? input : null;
    for (const { type, need } of STANDARD_PAPER_STRUCTURE) {
      const label = PAPER_TYPE_LABEL[type];
      const hasInput = explicit && explicit[type] !== undefined && explicit[type] !== null && explicit[type] !== '';
      const raw = hasInput ? Number(explicit[type]) : Math.min(need, available[type]);
      if (!Number.isInteger(raw) || raw < 0) {
        return { error: `${label}题数量必须为不小于 0 的整数`, available };
      }
      if (raw > available[type]) {
        return { error: `${label}题最多可选 ${available[type]} 道（题库现有 ${available[type]} 道）`, available };
      }
      if (raw > MAX_PAPER_COUNT_PER_TYPE) {
        return { error: `${label}题单卷最多 ${MAX_PAPER_COUNT_PER_TYPE} 道`, available };
      }
      counts[type] = raw;
    }
    const total = PAPER_TYPE_ORDER.reduce((sum, t) => sum + counts[t], 0);
    if (total <= 0) return { error: '试卷至少需要 1 道题', available };
    if (total > MAX_PAPER_TOTAL_QUESTIONS) {
      return { error: `试卷总题量不能超过 ${MAX_PAPER_TOTAL_QUESTIONS} 道`, available };
    }
    return { counts, available, total };
  }

  /** 某题库的高频错题频次表：key=qid, value=累计错误次数 */
  function wrongFreqMapOf(wrongRewrites, bankId) {
    const freq = new Map();
    (Array.isArray(wrongRewrites) ? wrongRewrites : [])
      .filter((w) => w && w.bankId === bankId)
      .forEach((w) => freq.set(w.qid, (freq.get(w.qid) || 0) + (w.wrongCount || 1)));
    return freq;
  }

  /**
   * 按题型结构从题库抽题（整卷顺序固定：单选 → 多选 → 判断 → 论述，同题型内可随机）
   * - countsInput 可指定各题型题量；缺省按标准结构 5/5/10/2
   * - totalScoreInput 可指定整卷总分；确定后各题型统一单题分值按总分自动规划（见 paper-score.js）
   * - 不再接收难度配比；同题型所有题目分值一致，不随难度或具体题目变化
   * - 每题难度标签由 AI 评分（无评分时按复杂度兜底）标识，仅用于展示，不影响抽题与计分
   * 仅负责「生成试卷草稿」，不写库、不发布；最终题序由管理员在前端同题型内调整后随发布接口提交。
   */
  function composeStandardPaper(allQuestions, wrongRewrites, bankId, countsInput, totalScoreInput, _ratiosInput, aiScoresInput) {
    const wrongFreq = wrongFreqMapOf(wrongRewrites, bankId);
    const resolved = resolvePaperCounts(allQuestions, countsInput);
    if (resolved.error) return { error: resolved.error, available: resolved.available };
    const { counts, available } = resolved;
    /** 优先用调用方传入的 AI 评分表（管理端评估后透传），否则读服务端缓存；仅用于标识每题难度标签 */
    const aiScores = aiScoresInput && typeof aiScoresInput === 'object' && Object.keys(aiScoresInput).length
      ? aiScoresInput
      : aiDifficulty.getScores(allQuestions.map((q) => q.id));
    const classified = classifyByDifficulty(allQuestions, aiScores);
    const difficultySource = classified.source;
    const plan = allocatePaperScoreTable(counts, totalScoreInput);
    if (plan.error) return { error: plan.error, available };
    const picked = [];
    const expected = { single: 0, multiple: 0, judge: 0, essay: 0 };
    const questionDifficulty = {};
    STANDARD_PAPER_STRUCTURE.forEach(({ type }) => {
      const need = counts[type] || 0;
      const chosen = shuffleList(
        allQuestions
          .filter((q) => q.type === type)
          .slice()
          .sort((a, c) => (wrongFreq.get(c.id) || 0) - (wrongFreq.get(a.id) || 0))
          .slice(0, need)
      );
      chosen.forEach((q) => {
        questionDifficulty[String(q.id)] = classified.map.get(String(q.id)) || 'medium';
      });
      expected[type] = chosen.length;
      picked.push(...chosen);
    });
    const unitScores = plan.unitScores;
    const totalScore = picked.reduce((sum, q) => sum + scoreOfQuestion(q, unitScores), 0);
    return {
      picked,
      expected,
      counts: expected,
      available,
      unitScores,
      totalScore,
      scoreParity: plan.parity,
      questionDifficulty,
      difficultySource,
      aiScored: classified.aiScored,
      wrongFreq,
      wrongBookPickedCount: picked.filter((q) => (wrongFreq.get(q.id) || 0) > 0).length
    };
  }

  /** 生成待发布的标准周考元数据：questionIds 顺序即管理员调整后的最终题序，开考后不再二次打乱 */
  function buildV2ExamMeta({ bank, title, orderedQuestions, wrongBookPickedCount, startAt, endAt, unitScores, questionDifficulty }) {
    const totalScore = orderedQuestions.reduce((sum, q) => sum + scoreOfQuestion(q, unitScores), 0);
    return {
      id: makeId('ex_v2'),
      bankId: bank.id,
      bankTitle: bank.title,
      courseId: bank.courseId,
      courseName: bank.courseName,
      chapterId: bank.chapterId,
      chapterName: bank.chapterName,
      title: String(title || `${bank.weekLabel || ''} ${bank.chapterName || ''} · 周五 20 分钟周考`).trim(),
      duration: 20,
      totalScore,
      ...(unitScores ? { unitScores } : {}),
      ...(questionDifficulty ? { questionDifficulty } : {}),
      wrongBookPickedCount,
      startAt: startAt || new Date().toISOString(),
      endAt: endAt || hoursFromNow(48),
      questionIds: orderedQuestions.map((q) => q.id),
      questionOrder: 'custom',
      shuffleQuestion: false,
      createdAt: new Date().toISOString()
    };
  }

  /** 同步标准考卷到主库 DB.exams，使正式答题页 /exam/:id 与 /answer/:id 无缝可用 */
  function syncExamToMainDb(DB, saveMainDb, examMeta, questions) {
    if (!DB || !Array.isArray(DB.exams)) return;
    const paperId = `paper_${examMeta.id}`;
    const groupId = `g_${examMeta.id}`;
    const totalScore = round1(
      Number(examMeta.totalScore) ||
        questions.reduce((sum, q) => sum + scoreOfQuestion(q, examMeta.unitScores, examMeta.questionDifficulty), 0)
    );
    const passRate = 0.6;
    const passLine = round1(totalScore * passRate);
    const duration = Number(examMeta.duration) || 20;
    /* 主库 DB.questions 以题号为主键；若主库已有同题号但题面不同的题（历史方案 / 其它方案），
     * 不能直接复用旧题，否则学生开考快照会取到旧题面。此类题为主库单独分配唯一题号，
     * v2 题库侧仍按原题号引用，两边内容保持一致。 */
    const dbQidOf = new Map();
    const sameQuestion = (a, b) =>
      String(a.type || '') === String(b.type || '') &&
      String(a.stem || '') === String(b.stem || '') &&
      JSON.stringify(a.answer ?? null) === JSON.stringify(b.answer ?? null) &&
      JSON.stringify(a.options || []) === JSON.stringify(b.options || []);
    const bankToken = String(examMeta.bankId || examMeta.id || 'v2').replace(/^bank_/, '').replace(/[^\w-]/g, '').toUpperCase();
    if (Array.isArray(DB.questions)) {
      questions.forEach((q) => {
        const rawId = String(q.id);
        const exist = DB.questions.find((x) => x.id === rawId);
        if (!exist) {
          DB.questions.push({
            id: rawId,
            type: q.type,
            stem: q.stem,
            options: q.options || [],
            answer: q.answer,
            analysis: q.analysis || '',
            difficulty: 'medium',
            kp: [examMeta.chapterId || 'kp_v2'],
            chapterId: examMeta.chapterId || 'ch_v2',
            courseId: examMeta.courseId || 'course_websec',
            status: 'published'
          });
          dbQidOf.set(rawId, rawId);
          return;
        }
        if (sameQuestion(exist, q)) {
          dbQidOf.set(rawId, rawId);
          return;
        }
        let alt = `${rawId}-${bankToken}`;
        let n = 1;
        while (DB.questions.some((x) => x.id === alt && !sameQuestion(x, q))) {
          n += 1;
          alt = `${rawId}-${bankToken}-${n}`;
        }
        if (!DB.questions.some((x) => x.id === alt)) {
          DB.questions.push({
            id: alt,
            type: q.type,
            stem: q.stem,
            options: q.options || [],
            answer: q.answer,
            analysis: q.analysis || '',
            difficulty: 'medium',
            kp: [examMeta.chapterId || 'kp_v2'],
            chapterId: examMeta.chapterId || 'ch_v2',
            courseId: examMeta.courseId || 'course_websec',
            status: 'published'
          });
        }
        dbQidOf.set(rawId, alt);
      });
    }
    const items = questions.map((q) => ({
      qid: dbQidOf.get(String(q.id)) || q.id,
      score: scoreOfQuestion(q, examMeta.unitScores, examMeta.questionDifficulty),
      groupId
    }));
    if (Array.isArray(DB.papers)) {
      const existPaper = DB.papers.find((p) => p.id === paperId);
      const paperObj = {
        id: paperId,
        title: examMeta.title,
        courseId: examMeta.courseId,
        totalScore,
        passRate,
        passLine,
        items,
        groups: [{ id: groupId, name: examMeta.chapterName || '核心知识点', weight: 1, threshold: 0.6 }],
        createdAt: examMeta.createdAt
      };
      if (existPaper) Object.assign(existPaper, paperObj);
      else DB.papers.push(paperObj);
    }
    const existedExam = DB.exams.find((e) => e.id === examMeta.id);
    if (!existedExam) {
      DB.exams.unshift({
        id: examMeta.id,
        title: examMeta.title,
        paperId,
        courseId: examMeta.courseId,
        courseName: examMeta.courseName,
        type: 'skill_exam',
        duration,
        totalScore,
        passLine,
        questionCount: items.length,
        status: 'published',
        startAt: examMeta.startAt || daysFromNow(-1),
        endAt: examMeta.endAt || daysFromNow(30),
        rules: { cheatLevel: 'standard', allowBacktrack: true, shuffleQuestion: false, shuffleOption: true },
        /* 允许回看并修改已作答题目（主库答题页直接读取顶层字段） */
        allowBacktrack: true,
        /* 题序固定为管理员发布时排布的顺序，学员开考按卷面顺序作答 */
        shuffleQuestion: false,
        shuffleOption: true,
        cheatLevel: 'standard',
        /* 与管理员发布口径统一：学员交卷后即可见分数，标准答案与解析在考试结束时间后自动开放 */
        answerPolicy: 'after_exam_end',
        publishedAt: examMeta.createdAt
      });
    } else if (existedExam.allowBacktrack === undefined) {
      /* 兼容早期已发布的周考：补齐顶层回查开关，避免被答题页当成「禁止回查」 */
      existedExam.allowBacktrack = true;
      if (existedExam.shuffleOption === undefined) existedExam.shuffleOption = true;
      if (existedExam.cheatLevel === undefined) existedExam.cheatLevel = 'standard';
    }
    if (typeof saveMainDb === 'function') saveMainDb();
  }

  /* ==================== 试卷库（生成试卷 → 移交试卷库 → 预览 / 发布） ==================== */
  /** 校验试卷题目排布：去重、归属、题量上限、整卷题型顺序 单选→多选→判断→论述 */
  function validatePaperQuestionIds(allQs, rawIds) {
    const ids = Array.isArray(rawIds) ? rawIds.map((x) => String(x)) : [];
    if (!ids.length) return { error: '缺少试卷题目排布，请先生成试卷' };
    if (new Set(ids).size !== ids.length) return { error: '试卷题目存在重复，请重新生成试卷' };
    const byId = new Map(allQs.map((q) => [q.id, q]));
    const ordered = ids.map((id) => byId.get(id));
    if (ordered.some((q) => !q)) return { error: '试卷包含不属于该题库的题目，请重新生成试卷' };
    if (ordered.length > MAX_PAPER_TOTAL_QUESTIONS) return { error: `试卷总题量不能超过 ${MAX_PAPER_TOTAL_QUESTIONS} 道` };
    let lastRank = -1;
    for (const q of ordered) {
      const rank = PAPER_TYPE_RANK[q.type];
      if (rank == null) return { error: '试卷包含未知题型，请重新生成试卷' };
      if (rank < lastRank) return { error: '试卷题型顺序必须为 单选 → 多选 → 判断 → 论述，请重新调整题序' };
      lastRank = rank;
    }
    return { ordered };
  }

  /** 规划试卷分值与难度（统一使用最终题量 + 目标总分，同题型每题分值一致） */
  function planPaperScoring(s, bank, allQs, ordered, totalScore, aiScores) {
    const actualByType = countQuestionTypes(ordered);
    const scores =
      aiScores && typeof aiScores === 'object' && Object.keys(aiScores).length
        ? aiScores
        : aiDifficulty.getScores(allQs.map((q) => q.id));
    const classified = classifyByDifficulty(allQs, scores);
    const questionDifficulty = {};
    for (const q of ordered) questionDifficulty[String(q.id)] = classified.map.get(String(q.id)) || 'medium';
    const scorePlan = allocatePaperScoreTable(actualByType, totalScore);
    if (scorePlan.error) return { error: scorePlan.error };
    const unitScores = scorePlan.unitScores;
    const finalTotalScore = ordered.reduce((sum, q) => sum + scoreOfQuestion(q, unitScores), 0);
    const wrongFreq = wrongFreqMapOf(s.wrongRewrites, bank.id);
    const wrongBookPickedCount = ordered.filter((q) => (wrongFreq.get(q.id) || 0) > 0).length;
    return { actualByType, unitScores, questionDifficulty, totalScore: finalTotalScore, wrongBookPickedCount };
  }

  /**
   * 解析并校验试卷发布 / 调整时提交的考试时间窗（起始时间 startAt / 截止时间 endAt）。
   * - 缺省沿用历史默认：起始 = 当前时间，截止 = 起始 + 48 小时；
   * - 统一归一化为 ISO 8601（UTC）存储，展示与比较由前后端按时间戳处理；
   * - 截止必须晚于起始，格式错误 / 时间倒挂返回可直接展示给管理员的中文错误。
   */
  function parseExamSchedule(rawStart, rawEnd) {
    const hasStart = rawStart !== undefined && rawStart !== null && rawStart !== '';
    const hasEnd = rawEnd !== undefined && rawEnd !== null && rawEnd !== '';
    const startMs = hasStart ? new Date(rawStart).getTime() : Date.now();
    if (hasStart && !Number.isFinite(startMs)) return { error: '起始时间格式不正确，请重新选择' };
    let endMs = hasEnd ? new Date(rawEnd).getTime() : NaN;
    if (hasEnd && !Number.isFinite(endMs)) return { error: '截止时间格式不正确，请重新选择' };
    if (!Number.isFinite(endMs)) endMs = startMs + 48 * 3600 * 1000;
    if (endMs <= startMs) return { error: '截止时间必须晚于起始时间' };
    return {
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      startMs,
      endMs
    };
  }

  function paperLibrarySummary(entry) {
    return {
      id: entry.id,
      title: entry.title,
      bankId: entry.bankId,
      bankTitle: entry.bankTitle,
      courseName: entry.courseName || '',
      chapterName: entry.chapterName || '',
      questionCount: entry.questionCount || (entry.questionIds || []).length,
      totalScore: entry.totalScore,
      duration: entry.duration || 20,
      status: entry.status || 'draft',
      startAt: entry.startAt || '',
      endAt: entry.endAt || '',
      createdAt: entry.createdAt,
      publishedAt: entry.publishedAt || '',
      publishedExamId: entry.publishedExamId || '',
      publishedExamTitle: entry.publishedExamTitle || '',
      archivedAt: entry.archivedAt || '',
      archivedFrom: entry.archivedFrom || '',
      withdrawnAt: entry.withdrawnAt || ''
    };
  }

  /** 试卷库：删除 / 归档后仍保留软删除标记，正常列表与详情均不再返回 */
  function isPaperLibraryDeleted(entry) {
    return !entry || entry.deleted === true || entry.status === 'deleted';
  }

  /** 已发布试卷关联考试的答卷数：有答卷时禁止撤回/删除，只能归档保留成绩 */
  function libraryPaperAttemptCount(DB, entry) {
    if (!entry || !entry.publishedExamId) return 0;
    const attempts = DB && Array.isArray(DB.attempts) ? DB.attempts : [];
    return attempts.filter((a) => a && a.examId === entry.publishedExamId).length;
  }

  /** 撤回 / 删除已发布试卷时，把同步到主库与学生端的考试一并撤下（仅限无答卷时调用） */
  function retractLibraryExam(DB, s, entry) {
    const examId = entry && entry.publishedExamId;
    if (!examId) return { examId: '', title: '' };
    const exam = DB && Array.isArray(DB.exams) ? DB.exams.find((e) => e.id === examId) : null;
    const title = (exam && exam.title) || entry.publishedExamTitle || entry.title || '';
    if (DB && Array.isArray(DB.exams)) {
      const paperId = (exam && exam.paperId) || `paper_${examId}`;
      DB.exams = DB.exams.filter((e) => e.id !== examId);
      if (Array.isArray(DB.papers)) DB.papers = DB.papers.filter((p) => p.id !== paperId);
    }
    if (Array.isArray(s.boundExams)) s.boundExams = s.boundExams.filter((e) => e.id !== examId);
    return { examId, title };
  }

  function paperLibraryItems(s, entry) {
    const allQs = loadBankQuestions(entry.bankId);
    const byId = new Map(allQs.map((q) => [q.id, q]));
    const wrongFreq = wrongFreqMapOf(s.wrongRewrites, entry.bankId);
    const ordered = (entry.questionIds || []).map((id) => byId.get(id)).filter(Boolean);
    return ordered.map((q, idx) => ({
      no: idx + 1,
      id: q.id,
      type: q.type,
      difficulty: (entry.questionDifficulty && entry.questionDifficulty[String(q.id)]) || '',
      stem: q.stem,
      options: q.options || [],
      answer: q.answer,
      analysis: q.analysis || '',
      score: scoreOfQuestion(q, entry.unitScores, entry.questionDifficulty),
      wrongCount: wrongFreq.get(q.id) || 0
    }));
  }

  /** 构建全班学情（供教师首页、AI 助手、成员列表共用）；传入 classIds 时只统计教师所挂班级的学员，
   *  传入 me 时按教师身份隔离演示账号，并按学号升序返回成员列表 */
  function buildClassData(s, classIds = null, me = null) {
    const publishedBanks = s.banks.filter((b) => b.published);
    const totalBankQuestions = publishedBanks.reduce((sum, b) => sum + (b.questionCount || 0), 0) || 1;
    const scopedMeta = (
      Array.isArray(classIds) && classIds.length
        ? s.studentsMeta.filter((stu) => classIds.includes(studentClassIdOf(stu)))
        : s.studentsMeta
    ).filter((stu) => !activeUserIds || activeUserIds.has(stu.userId))
     .filter((stu) => !me || canSeeLegacyDemoStudents(me) || !isLegacyDemoStudent(stu));

    const students = scopedMeta.map((stu) => {
      const prog = s.practiceProgress[stu.userId] || {};
      let bankDone = 0;
      let bankCorrect = 0;
      publishedBanks.forEach((b) => {
        const p = prog[b.id];
        if (p) {
          bankDone += Math.min(b.questionCount || 0, (p.practicedIds || []).length);
          bankCorrect += Math.min(b.questionCount || 0, (p.correctIds || []).length);
        }
      });
      const bankRate = Math.min(100, Math.round((bankDone / totalBankQuestions) * 100));
      const bankAccuracy = bankDone ? Math.round((bankCorrect / bankDone) * 100) : 0;
      const myScores = s.leaderboard.filter((r) => r.userId === stu.userId);
      const avgExamScore = myScores.length ? Math.round(myScores.reduce((a, b) => a + b.score, 0) / myScores.length) : null;
      const lastExamScore = myScores.length ? myScores[0].score : null;
      const myWrongs = s.wrongRewrites.filter((w) => w.userId === stu.userId);
      const wrongPending = myWrongs.filter((w) => w.rewriteStatus === 'pending').length;
      const wrongOverdue = myWrongs.filter((w) => w.rewriteStatus === 'overdue').length;
      const myAnoms = s.anomalies.filter((a) => a.studentId === stu.userId && a.status !== 'dismissed');
      const riskTag = myAnoms.length
        ? myAnoms[0].riskLevel === 'high'
          ? '高风险异常'
          : '待核实异常'
        : wrongOverdue > 0
          ? `错题逾期${wrongOverdue}道`
          : '';

      return {
        ...stu,
        classId: studentClassIdOf(stu),
        className: studentClassNameOf(stu),
        followed: s.teacherFollows.includes(stu.userId),
        bankDone,
        bankTotal: totalBankQuestions,
        bankRate,
        bankAccuracy,
        avgExamScore,
        lastExamScore,
        examCount: myScores.length,
        wrongPending,
        wrongOverdue,
        anomalyCount: myAnoms.length,
        riskTag
      };
    }).sort(compareStudentsAsc);

    const examBreakdown = s.boundExams.map((ex) => {
      const rows = s.leaderboard.filter((r) => r.examId === ex.id);
      const anoms = s.anomalies.filter((a) => a.examId === ex.id && a.status !== 'dismissed');
      const avg = rows.length ? Math.round(rows.reduce((a, b) => a + b.score, 0) / rows.length) : 0;
      const passRate = rows.length ? Math.round((rows.filter((r) => r.passed).length / rows.length) * 100) : 0;
      const maxScore = rows.length ? Math.max(...rows.map((r) => r.score)) : 0;
      return {
        examId: ex.id,
        title: ex.title,
        courseName: ex.courseName,
        chapterName: ex.chapterName,
        participantCount: rows.length,
        avgScore: avg,
        passRate,
        maxScore,
        anomalyCount: anoms.length,
        answerReleased: isAnswerAutoReleased(ex),
        endAt: ex.endAt,
        topStudents: rows.slice().sort((a, b) => b.score - a.score).slice(0, 3)
      };
    });

    const bankBreakdown = publishedBanks.slice(0, 13).map((b) => {
      let totalDone = 0;
      let totalCorrect = 0;
      let activeStu = 0;
      scopedMeta.forEach((stu) => {
        const p = (s.practiceProgress[stu.userId] || {})[b.id];
        if (p && (p.practicedIds || []).length > 0) {
          activeStu += 1;
          totalDone += Math.min(b.questionCount || 0, p.practicedIds.length);
          totalCorrect += Math.min(b.questionCount || 0, (p.correctIds || []).length);
        }
      });
      const denom = (b.questionCount || 1) * Math.max(1, scopedMeta.length);
      return {
        bankId: b.id,
        title: b.title,
        courseName: b.courseName,
        chapterName: b.chapterName,
        questionCount: b.questionCount || 0,
        activeStudents: activeStu,
        totalStudents: scopedMeta.length,
        completionRate: Math.min(100, Math.round((totalDone / denom) * 100)),
        avgAccuracy: totalDone ? Math.round((totalCorrect / totalDone) * 100) : 0
      };
    });

    const hideDemo = !!me && !canSeeLegacyDemoStudents(me);
    const visibleNotices = hideDemo ? s.teacherNotices.filter((n) => !isLegacyDemoStudent(n)) : s.teacherNotices;
    const visibleAnomalies = hideDemo ? s.anomalies.filter((a) => !isLegacyDemoStudent(a)) : s.anomalies;
    const unreadNoticeCount = visibleNotices.filter((n) => !n.read).length;
    const validScores = students.filter((x) => x.avgExamScore !== null);
    const totalWrongs = hideDemo
      ? s.wrongRewrites.filter((w) => !isLegacyDemoStudent(w)).length
      : s.wrongRewrites.length;
    const doneWrongs = (hideDemo
      ? s.wrongRewrites.filter((w) => !isLegacyDemoStudent(w))
      : s.wrongRewrites
    ).filter((w) => w.rewriteStatus === 'completed').length;

    return {
      summary: {
        studentCount: students.length,
        avgBankProgress: students.length ? Math.round(students.reduce((a, b) => a + b.bankRate, 0) / students.length) : 0,
        weeklyExamRate: students.length ? Math.round((validScores.length / students.length) * 100) : 0,
        avgExamScore: validScores.length ? Math.round(validScores.reduce((a, b) => a + b.avgExamScore, 0) / validScores.length) : 0,
        wrongRewriteRate: totalWrongs ? Math.round((doneWrongs / totalWrongs) * 100) : 100,
        unreadNoticeCount,
        totalAnomalies: visibleAnomalies.filter((a) => a.status !== 'dismissed').length
      },
      examBreakdown,
      bankBreakdown,
      students
    };
  }

  /* ==================== 真实异常汇聚：DB 检测记录 → s.anomalies ==================== */
  /**
   * 将真实考试链路产出的异常（DB.answerAnomalies 逐题异常 + DB.proctorRecords 高频切屏）按答卷聚合为
   * AI 异常分析页统一数据源 s.anomalies，使四类异常（全选同一选项 / 主观题敷衍乱写 / 极速交卷 / 高频切屏）
   * 的分布统计、列表筛选、详情证据与 AI 智能体工具同源。保留人工处置状态（已读、已推教师、已忽略）。
   */
  const ANOMALY_FLAG_META = {
    same_option: { label: '全选同一选项' },
    gibberish_essay: { label: '主观题敷衍乱写' },
    fast_submit: { label: '极速交卷' },
    frequent_switch: { label: '高频切屏' }
  };

  function syncAnomaliesFromDB(DB, opts = {}) {
    if (!DB || typeof DB !== 'object') return { changed: false, created: 0, updated: 0, ids: [] };
    const s = load();
    const nowIso = new Date().toISOString();
    const attempts = Array.isArray(DB.attempts) ? DB.attempts : [];
    const users = Array.isArray(DB.users) ? DB.users : [];
    const exams = Array.isArray(DB.exams) ? DB.exams : [];
    const attemptById = new Map(attempts.map((a) => [a.id, a]));
    const groups = new Map();
    const ensureGroup = (attemptId, examId, rec) => {
      let g = groups.get(attemptId);
      if (!g) {
        g = { attemptId, examId: examId || (rec && rec.examId) || '', records: [], proctor: null };
        groups.set(attemptId, g);
      } else if (!g.examId && rec && rec.examId) {
        g.examId = rec.examId;
      }
      return g;
    };

    const ANSWER_TYPES = new Set([
      'choice_same_option_streak',
      'choice_same_option_dwell',
      'repeated_meaningless_answer',
      'answer_question_mismatch',
      'fast_submit'
    ]);
    (Array.isArray(DB.answerAnomalies) ? DB.answerAnomalies : []).forEach((r) => {
      if (!r || !r.attemptId || !ANSWER_TYPES.has(String(r.anomalyType || ''))) return;
      ensureGroup(String(r.attemptId), r.examId, r).records.push(r);
    });
    /* 高频切屏口径与页面「≥3次」一致：累计有效离开达到 3 次的监考记录汇入异常 */
    (Array.isArray(DB.proctorRecords) ? DB.proctorRecords : []).forEach((pr) => {
      if (!pr || !pr.attemptId) return;
      if ((Number(pr.effectiveLeaveCount) || 0) < 3) return;
      const g = ensureGroup(String(pr.attemptId), pr.examId, pr);
      if (!g.proctor || (Number(pr.effectiveLeaveCount) || 0) >= (Number(g.proctor.effectiveLeaveCount) || 0)) g.proctor = pr;
    });

    let changed = false;
    let created = 0;
    let updated = 0;
    const touchedIds = [];
    const touchedAttemptIds = [];

    for (const g of groups.values()) {
      const attempt = attemptById.get(g.attemptId) || null;
      const exam = exams.find((e) => e.id === g.examId) || null;
      const firstRec = g.records[0] || {};
      const proctor = g.proctor || {};
      const studentId = (attempt && attempt.userId) || firstRec.studentId || proctor.studentId || '';
      const user = users.find((u) => u.id === studentId) || {};
      const studentName = user.name || user.realName || firstRec.studentName || proctor.studentName || studentId || '学员';
      const studentNo = user.studentNo || user.account || firstRec.studentNo || proctor.studentNo || '';
      const dept = user.dept || firstRec.dept || proctor.dept || '';
      const examTitle = (exam && exam.title) || firstRec.examTitle || proctor.examTitle || '';

      const flagMap = new Map();
      const addFlag = (code, detail) => {
        const meta = ANOMALY_FLAG_META[code];
        if (!meta) return;
        const cur = flagMap.get(code);
        if (!cur) {
          flagMap.set(code, { code, label: meta.label, detail: detail || '', parts: detail ? [detail] : [] });
          return;
        }
        const d = String(detail || '').trim();
        if (d && !cur.parts.includes(d) && cur.parts.length < 4) {
          cur.parts.push(d);
          cur.detail = cur.parts.join('；');
        }
      };

      let fastDurationSec = null;
      g.records.forEach((r) => {
        const type = r.anomalyType;
        if (type === 'choice_same_option_streak') {
          const m = r.metrics || {};
          const opt = m.option || (r.rule && r.rule.snapshot && r.rule.snapshot.option) || '';
          const cnt = m.streak || m.consecutiveCount || m.actual
            || (r.rule && r.rule.actual) || '';
          addFlag('same_option', opt
            ? `连续 ${cnt || '多'} 题选同一选项 ${opt}`
            : `连续 ${cnt || '多'} 题选同一选项`);
        } else if (type === 'choice_same_option_dwell') {
          const sec = Math.round(Number((r.metrics && (r.metrics.dwellSeconds || (Number(r.metrics.dwellMs) || 0) / 1000)) || 0));
          addFlag('same_option', `第 ${r.questionNo || '-'} 题长时间保持同一选项${sec ? ` ${sec} 秒` : ''}`);
        } else if (type === 'repeated_meaningless_answer') {
          const pv = String(r.answerPreview || '').replace(/\s+/g, ' ').trim().slice(0, 28);
          addFlag('gibberish_essay', `第 ${r.questionNo || '-'} 题填写“${pv || '无意义内容'}”`);
        } else if (type === 'answer_question_mismatch') {
          const pv = String(r.answerPreview || '').replace(/\s+/g, ' ').trim().slice(0, 28);
          addFlag('gibberish_essay', `第 ${r.questionNo || '-'} 题答案与题目明显不符${pv ? `（${pv}）` : ''}`);
        } else if (type === 'fast_submit') {
          const sec = Number((r.metrics && r.metrics.durationSec) ?? 0);
          fastDurationSec = Number.isFinite(sec) ? sec : null;
          const threshold = (r.rule && r.rule.threshold) || '<2分';
          addFlag('fast_submit', `整卷仅用时 ${fastDurationSec === null ? '-' : fastDurationSec} 秒（阈值 ${threshold}）`);
        }
      });
      if (proctor && proctor.attemptId) {
        addFlag('frequent_switch', `作答期间累计切屏 ${Number(proctor.effectiveLeaveCount) || 0} 次`);
      }
      if (!flagMap.size) continue;

      /* 真实指标：作答用时 / 切屏次数 / 同选占比 / 论述均长 */
      let durationSec = 0;
      if (attempt) {
        const st = Date.parse(attempt.startedAt || attempt.createdAt || '');
        const sub = Date.parse(attempt.submittedAt || '');
        if (Number.isFinite(st) && Number.isFinite(sub) && sub >= st) durationSec = Math.floor((sub - st) / 1000);
      }
      if (!durationSec && fastDurationSec !== null) durationSec = fastDurationSec;
      const switchCount = Number(proctor.effectiveLeaveCount) || Number(attempt && attempt.proctorLeaveCount) || 0;
      const snap = Array.isArray(attempt && attempt.snapshot) ? attempt.snapshot : [];
      const answers = (attempt && attempt.answers && typeof attempt.answers === 'object') ? attempt.answers : {};
      let choiceAnswered = 0;
      let textAnswered = 0;
      let textLenSum = 0;
      const choiceCounts = new Map();
      snap.forEach((q) => {
        if (!q) return;
        const ans = answers[q.qid];
        if (ans === undefined || ans === null) return;
        const type = String(q.type || '').toLowerCase();
        if (['single', 'multiple', 'judge', 'choice', 'multi'].includes(type)) {
          const rawKey = Array.isArray(ans)
            ? ans.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean).sort().join(',')
            : String(ans).trim().toUpperCase();
          if (!rawKey) return;
          choiceAnswered += 1;
          choiceCounts.set(rawKey, (choiceCounts.get(rawKey) || 0) + 1);
        } else if (['essay', 'blank', 'short', 'fill'].includes(type)) {
          const txt = Array.isArray(ans) ? ans.join(' ') : String(ans || '');
          const len = txt.trim().length;
          if (len > 0) {
            textAnswered += 1;
            textLenSum += len;
          }
        }
      });
      let sameOptionRatio = choiceAnswered
        ? Math.round((Math.max(0, ...Array.from(choiceCounts.values())) / choiceAnswered) * 100) / 100
        : 0;
      if (!choiceAnswered && flagMap.has('same_option')) {
        const totalChoice = snap.filter((q) => q && ['single', 'multiple', 'judge', 'choice', 'multi'].includes(String(q.type || '').toLowerCase())).length;
        const cnt = Number(g.records.find((r) => r.anomalyType === 'choice_same_option_streak')?.metrics?.consecutiveCount) || 0;
        if (totalChoice > 0 && cnt > 0) sameOptionRatio = Math.round((Math.min(totalChoice, cnt) / totalChoice) * 100) / 100;
      }
      const essayAvgLen = textAnswered ? Math.round(textLenSum / textAnswered) : 0;
      const metrics = { durationSec, switchCount, sameOptionRatio, essayAvgLen };

      const flags = Array.from(flagMap.values()).map((f) => ({ code: f.code, label: f.label, detail: f.detail }));
      const riskLevel = flags.some((f) => ['same_option', 'gibberish_essay', 'fast_submit'].includes(f.code))
        || switchCount >= 5
        ? 'high'
        : 'medium';
      const flagText = flags.map((f) => (f.detail ? `${f.label}（${f.detail}）` : f.label)).join('；');
      const extraMetrics = [
        durationSec ? `作答用时 ${durationSec} 秒` : '',
        switchCount ? `切屏 ${switchCount} 次` : '',
        flagMap.has('gibberish_essay') && essayAvgLen ? `主观题平均 ${essayAvgLen} 字` : ''
      ].filter(Boolean).join('，');
      const aiSummary = `系统自动检出该学员在「${examTitle || '本场考试'}」存在异常：${flagText}${extraMetrics ? `（${extraMetrics}）` : ''}，判定为${riskLevel === 'high' ? '高风险' : '中风险'}异常考试行为，建议核实。`;

      /* 最早检出时间 */
      const timeCandidates = [];
      g.records.forEach((r) => {
        [r.firstOccurredAt, r.occurredAt, r.answerAt, r.createdAt].forEach((t) => { if (t && Number.isFinite(Date.parse(t))) timeCandidates.push(Date.parse(t)); });
      });
      [proctor.firstLeaveAt, proctor.cheatDetectedAt, proctor.updatedAt].forEach((t) => { if (t && Number.isFinite(Date.parse(t))) timeCandidates.push(Date.parse(t)); });
      if (attempt && attempt.submittedAt && Number.isFinite(Date.parse(attempt.submittedAt))) timeCandidates.push(Date.parse(attempt.submittedAt));
      const createdAt = timeCandidates.length ? new Date(Math.min(...timeCandidates)).toISOString() : nowIso;

      const id = `anom_auto_${String(g.attemptId).replace(/[^\w-]/g, '_')}`;
      const sig = JSON.stringify({ flags, metrics, riskLevel, studentName, studentNo, examTitle, studentId });
      const existing = s.anomalies.find((a) => a && (a.id === id || (a.attemptId === g.attemptId && a.autoGenerated)));
      if (existing) {
        if (existing._autoSig === sig) continue;
        Object.assign(existing, {
          id: existing.id || id,
          attemptId: g.attemptId,
          examId: g.examId,
          examTitle,
          studentId,
          studentName,
          studentNo,
          dept,
          riskLevel,
          flags,
          aiSummary,
          metrics,
          autoGenerated: true,
          _autoSig: sig,
          updatedAt: nowIso,
          source: 'auto_rule'
        });
        if (existing.status === undefined || existing.status === null) existing.status = 'pending_confirm';
        if (existing.read === undefined) existing.read = false;
        if (!existing.teacherId) existing.teacherId = (exam && exam.teacherId) || firstRec.teacherId || proctor.teacherId || '';
        if (!existing.teacherName) existing.teacherName = (exam && exam.teacherName) || firstRec.teacherName || proctor.teacherName || '陈立群';
        if (!existing.createdAt) existing.createdAt = createdAt;
        updated += 1;
        changed = true;
        touchedIds.push(existing.id);
        touchedAttemptIds.push(g.attemptId);
      } else {
        const rec = {
          id,
          attemptId: g.attemptId,
          examId: g.examId,
          examTitle,
          studentId,
          studentName,
          studentNo,
          dept,
          riskLevel,
          flags,
          aiSummary,
          metrics,
          status: 'pending_confirm',
          read: false,
          readAt: null,
          teacherId: (exam && exam.teacherId) || firstRec.teacherId || proctor.teacherId || '',
          teacherName: (exam && exam.teacherName) || firstRec.teacherName || proctor.teacherName || '陈立群',
          createdAt,
          confirmedAt: null,
          feedbackNote: '',
          autoGenerated: true,
          source: 'auto_rule',
          _autoSig: sig
        };
        s.anomalies.unshift(rec);
        created += 1;
        changed = true;
        touchedIds.push(id);
        touchedAttemptIds.push(g.attemptId);
      }
    }

    if (changed) {
      persist();
      try { Promise.resolve(cache.del('teacher:overview')).catch(() => {}); } catch { /* 忽略缓存清理失败 */ }
      if (opts && opts.broadcast) {
        publishSync('anomaly.created', {
          roles: ['teacher', 'admin'],
          data: { ids: touchedIds, attemptIds: touchedAttemptIds, created, updated, at: nowIso }
        });
      }
    }
    return { changed, created, updated, ids: touchedIds };
  }

  /** 构建异常分析视图（按考试维度统计，管理员与教师共用；教师身份非陈立群时排除演示学员） */
  function buildAnomalyView(s, reqExamId, me = null) {
    const hideDemo = !!me && !canSeeLegacyDemoStudents(me);
    const visibleAnomalies = hideDemo ? s.anomalies.filter((a) => !isLegacyDemoStudent(a)) : s.anomalies;
    const examList = s.boundExams.map((ex) => {
      const list = visibleAnomalies.filter((a) => a.examId === ex.id);
      return {
        id: ex.id,
        title: ex.title,
        totalCount: list.length,
        pendingCount: list.filter((x) => x.status === 'pending_confirm').length,
        highRiskCount: list.filter((x) => x.riskLevel === 'high').length
      };
    });

    const filtered = reqExamId && reqExamId !== 'ALL'
      ? visibleAnomalies.filter((a) => a.examId === reqExamId)
      : visibleAnomalies;

    const byTypeMap = new Map([
      ['same_option', { type: 'same_option', label: '全选同一选项', count: 0 }],
      ['gibberish_essay', { type: 'gibberish_essay', label: '主观题敷衍乱写', count: 0 }],
      ['fast_submit', { type: 'fast_submit', label: '极速交卷(<2分)', count: 0 }],
      ['frequent_switch', { type: 'frequent_switch', label: '高频切屏(≥3次)', count: 0 }]
    ]);

    let switchScreenTotal = 0;
    const enrichedItems = filtered.map((it) => {
      switchScreenTotal += it.metrics?.switchCount || 0;
      (it.flags || []).forEach((f) => {
        if (byTypeMap.has(f.code)) byTypeMap.get(f.code).count += 1;
      });
      const teacherNotice = s.teacherNotices.find((n) =>
        n && n.attemptId === it.attemptId && ['exam_anomaly', 'answer_anomaly', 'exam_cheat'].includes(n.type)
      ) || s.teacherNotices.find((n) => n.type === 'exam_anomaly' && n.studentId === it.studentId);
      const timeline = [
        { step: 'AI 自动检出', done: true, time: it.createdAt, desc: `命中 ${(it.flags || []).length} 项异常规则` },
        { step: '管理员核实确认', done: it.status !== 'pending_confirm', time: it.confirmedAt || '', desc: it.status === 'dismissed' ? '已标记误报忽略' : it.status === 'sent_to_teacher' ? '核实属实，已入队推送' : '等待管理员核实' },
        { step: 'MQ 推送教师端', done: it.status === 'sent_to_teacher', time: it.confirmedAt || '', desc: it.status === 'sent_to_teacher' ? `已送达 ${it.teacherName || '陈立群'}` : '待管理员确认后触发' },
        { step: '教师跟进处理', done: !!(teacherNotice && teacherNotice.read), time: '', desc: teacherNotice && teacherNotice.read ? '教师已标记跟进' : '待教师查看跟进' }
      ];
      return {
        ...it,
        /* 异常通知已读状态：显式已读/未读落库时返回布尔值；历史记录未落库返回 null，由前端按通知已读或处置状态推断 */
        read: it.read !== undefined ? !!it.read : null,
        readAt: it.readAt || null,
        timeline
      };
    });

    const durationSamples = filtered.map((it) => Number(it.metrics?.durationSec) || 0).filter((n) => n > 0);
    const avgDurationSec = durationSamples.length
      ? Math.round(durationSamples.reduce((a, b) => a + b, 0) / durationSamples.length)
      : 0;
    return {
      exams: examList,
      currentExamId: reqExamId || 'ALL',
      summary: {
        totalDetected: filtered.length,
        pendingConfirm: filtered.filter((x) => x.status === 'pending_confirm').length,
        sentToTeacher: filtered.filter((x) => x.status === 'sent_to_teacher').length,
        dismissed: filtered.filter((x) => x.status === 'dismissed').length,
        highRiskCount: filtered.filter((x) => x.riskLevel === 'high').length
      },
      telemetry: {
        totalEvents: filtered.reduce((n, it) => n + Math.max(1, (it.flags || []).length), 0) + s.telemetryEvents.length,
        switchScreenTotal,
        avgDurationSec,
        abnormalRate: filtered.length ? Math.min(99, Math.round((filtered.length / Math.max(5, s.leaderboard.length || 5)) * 100)) : 0,
        byType: Array.from(byTypeMap.values())
      },
      items: enrichedItems
    };
  }

  /** 为刚上传的真实题库生成一批真实基于该题库题目的学情、榜单、错题与分考试异常样本 */
  function seedActivityFromRealBanks(s, DB, save) {
    if (!s.banks.length) return;
    const b1 = s.banks[0];
    const b2 = s.banks[1] || s.banks[0];
    const q1 = loadBankQuestions(b1.id);
    const q2 = loadBankQuestions(b2.id);

    // 绑定 2 场真实周考（1 场已结束自动下发答案，1 场进行中答案自动锁定）
    const makeExamFromBank = (bank, qs, title, ended) => {
      const pick = (t, n) => qs.filter((q) => q.type === t).slice(0, n);
      const picked = [...pick('single', 5), ...pick('multiple', 5), ...pick('judge', 10), ...pick('essay', 2)];
      const ex = {
        id: makeId('ex_real'),
        bankId: bank.id,
        bankTitle: bank.title,
        courseId: bank.courseId,
        courseName: bank.courseName,
        chapterId: bank.chapterId,
        chapterName: bank.chapterName,
        title,
        duration: 20,
        totalScore: 100,
        wrongBookPickedCount: 4,
        startAt: daysFromNow(ended ? -3 : -0.5),
        endAt: ended ? hoursFromNow(-2) : hoursFromNow(36),
        questionIds: picked.map((x) => x.id),
        createdAt: daysFromNow(ended ? -3 : -0.5)
      };
      s.boundExams.push(ex);
      syncExamToMainDb(DB, save, ex, picked);
      return { ex, picked };
    };

    const { ex: ex1, picked: p1 } = makeExamFromBank(b1, q1, `${b1.weekLabel || '第01周'} Web安全周考（${b1.chapterName}）`, true);
    const { ex: ex2 } = makeExamFromBank(b2, q2, `${b2.weekLabel || '第02周'} Web安全周考（${b2.chapterName}）`, false);

    // 真实刷题进度
    s.practiceProgress = {
      u_stu1: {
        [b1.id]: { practicedIds: q1.slice(0, 65).map((x) => x.id), correctIds: q1.slice(0, 52).map((x) => x.id), practicedToday: 18 },
        [b2.id]: { practicedIds: q2.slice(0, 28).map((x) => x.id), correctIds: q2.slice(0, 22).map((x) => x.id), practicedToday: 6 }
      },
      u_stu2: {
        [b1.id]: { practicedIds: q1.slice(0, 120).map((x) => x.id), correctIds: q1.slice(0, 112).map((x) => x.id), practicedToday: 25 },
        [b2.id]: { practicedIds: q2.slice(0, 80).map((x) => x.id), correctIds: q2.slice(0, 75).map((x) => x.id), practicedToday: 15 }
      },
      u_stu4: {
        [b1.id]: { practicedIds: q1.slice(0, 90).map((x) => x.id), correctIds: q1.slice(0, 76).map((x) => x.id), practicedToday: 12 }
      },
      u_stu5: {
        [b1.id]: { practicedIds: q1.slice(0, 45).map((x) => x.id), correctIds: q1.slice(0, 32).map((x) => x.id), practicedToday: 5 }
      },
      u_stu3: {
        [b1.id]: { practicedIds: q1.slice(0, 10).map((x) => x.id), correctIds: q1.slice(0, 4).map((x) => x.id), practicedToday: 0 }
      }
    };

    // 基于真实题目的双分类错题（题库错题 + 考试错题）
    const pickSafe = (arr, idx) => arr[idx] || arr[0];
    const rq1 = pickSafe(p1, 0);
    const rq2 = pickSafe(p1, 5);
    const rq3 = pickSafe(q1, 12);
    const rq4 = pickSafe(q2, 2);

    s.wrongRewrites = [
      {
        id: 'wr_real_1',
        userId: 'u_stu1',
        qid: rq1.id,
        bankId: b1.id,
        sourceType: 'exam',
        sourceTitle: ex1.title,
        courseName: b1.courseName,
        chapterName: b1.chapterName,
        type: rq1.type,
        stem: rq1.stem,
        options: rq1.options || [],
        myLastAnswer: 'B',
        answer: rq1.answer,
        analysis: rq1.analysis,
        wrongCount: 2,
        rewriteDeadline: daysFromNow(-1),
        rewriteStatus: 'overdue',
        overdueNotified: true
      },
      {
        id: 'wr_real_2',
        userId: 'u_stu1',
        qid: rq2.id,
        bankId: b1.id,
        sourceType: 'exam',
        sourceTitle: ex1.title,
        courseName: b1.courseName,
        chapterName: b1.chapterName,
        type: rq2.type,
        stem: rq2.stem,
        options: rq2.options || [],
        myLastAnswer: ['A'],
        answer: rq2.answer,
        analysis: rq2.analysis,
        wrongCount: 1,
        rewriteDeadline: daysFromNow(2),
        rewriteStatus: 'pending',
        overdueNotified: false
      },
      {
        id: 'wr_real_3',
        userId: 'u_stu1',
        qid: rq3.id,
        bankId: b1.id,
        sourceType: 'bank',
        sourceTitle: b1.title,
        courseName: b1.courseName,
        chapterName: b1.chapterName,
        type: rq3.type,
        stem: rq3.stem,
        options: rq3.options || [],
        myLastAnswer: 'D',
        answer: rq3.answer,
        analysis: rq3.analysis,
        wrongCount: 1,
        rewriteDeadline: daysFromNow(2),
        rewriteStatus: 'pending',
        overdueNotified: false
      },
      {
        id: 'wr_real_4',
        userId: 'u_stu1',
        qid: rq4.id,
        bankId: b2.id,
        sourceType: 'bank',
        sourceTitle: b2.title,
        courseName: b2.courseName,
        chapterName: b2.chapterName,
        type: rq4.type,
        stem: rq4.stem,
        options: rq4.options || [],
        myLastAnswer: 'A',
        answer: rq4.answer,
        analysis: rq4.analysis,
        wrongCount: 1,
        rewriteDeadline: daysFromNow(3),
        rewriteStatus: 'pending',
        overdueNotified: false
      },
      {
        id: 'wr_real_5',
        userId: 'u_stu3',
        qid: rq1.id,
        bankId: b1.id,
        sourceType: 'exam',
        sourceTitle: ex1.title,
        courseName: b1.courseName,
        chapterName: b1.chapterName,
        type: rq1.type,
        stem: rq1.stem,
        options: rq1.options || [],
        myLastAnswer: 'A',
        answer: rq1.answer,
        analysis: rq1.analysis,
        wrongCount: 3,
        rewriteDeadline: daysFromNow(-2),
        rewriteStatus: 'overdue',
        overdueNotified: true
      }
    ];

    // 真实周考排行榜成绩
    s.leaderboard = [
      { examId: ex1.id, userId: 'u_stu2', realName: '李明轩', studentNo: '2023012', dept: '26网安二区', score: 94, passed: true, durationSec: 892, accuracy: 95, attemptId: `att_${ex1.id}_u_stu2` },
      { examId: ex1.id, userId: 'u_stu1', realName: '张予安', studentNo: '2023011', dept: '26网安二区', score: 86, passed: true, durationSec: 965, accuracy: 88, attemptId: `att_${ex1.id}_u_stu1` },
      { examId: ex1.id, userId: 'u_stu4', realName: '赵佳琪', studentNo: '2023014', dept: '26网安二区', score: 82, passed: true, durationSec: 1020, accuracy: 84, attemptId: `att_${ex1.id}_u_stu4` },
      { examId: ex1.id, userId: 'u_stu5', realName: '陈志豪', studentNo: '2023015', dept: '26网安二区', score: 74, passed: true, durationSec: 1095, accuracy: 76, attemptId: `att_${ex1.id}_u_stu5` },
      { examId: ex1.id, userId: 'u_stu3', realName: '王思远', studentNo: '2023013', dept: '26网安二区', score: 42, passed: false, durationSec: 98, accuracy: 35, attemptId: `att_${ex1.id}_u_stu3` },

      { examId: ex2.id, userId: 'u_stu2', realName: '李明轩', studentNo: '2023012', dept: '26网安二区', score: 91, passed: true, durationSec: 845, accuracy: 92, attemptId: `att_${ex2.id}_u_stu2` },
      { examId: ex2.id, userId: 'u_stu1', realName: '张予安', studentNo: '2023011', dept: '26网安二区', score: 84, passed: true, durationSec: 930, accuracy: 85, attemptId: `att_${ex2.id}_u_stu1` },
      { examId: ex2.id, userId: 'u_stu3', realName: '王思远', studentNo: '2023013', dept: '26网安二区', score: 54, passed: false, durationSec: 260, accuracy: 50, attemptId: `att_${ex2.id}_u_stu3` }
    ];

    // 按考试维度划分的异常检测案例
    s.anomalies = [
      {
        id: 'anom_real_1',
        attemptId: `att_${ex1.id}_u_stu3`,
        examId: ex1.id,
        examTitle: ex1.title,
        studentId: 'u_stu3',
        studentName: '王思远',
        studentNo: '2023013',
        dept: '26网安二区',
        riskLevel: 'high',
        flags: [
          { code: 'same_option', label: '全选同一选项', detail: '客观题 95% 连续选 A' },
          { code: 'fast_submit', label: '极速交卷', detail: '20 分钟周考仅用时 98 秒' },
          { code: 'gibberish_essay', label: '主观题敷衍乱写', detail: '2 道论述题均填写“111111”' }
        ],
        aiSummary: '该学员在 20 分钟周考中仅用时 98 秒交卷，客观题 95% 全选 A，2 道论述题均填写“111111”，判定为高风险不端正考试行为。',
        metrics: { durationSec: 98, switchCount: 1, sameOptionRatio: 0.95, essayAvgLen: 6 },
        status: 'pending_confirm',
        teacherId: 'u_tch',
        teacherName: '陈立群',
        createdAt: daysFromNow(-1),
        confirmedAt: null
      },
      {
        id: 'anom_real_2',
        attemptId: `att_${ex1.id}_u_stu5`,
        examId: ex1.id,
        examTitle: ex1.title,
        studentId: 'u_stu5',
        studentName: '陈志豪',
        studentNo: '2023015',
        dept: '26网安二区',
        riskLevel: 'medium',
        flags: [{ code: 'frequent_switch', label: '高频切屏', detail: '作答期间切离考试页 6 次' }],
        aiSummary: '作答期间累计切屏 6 次且每次切回后迅速提交答案，存在查资料风险，建议管理员核实。',
        metrics: { durationSec: 740, switchCount: 6, sameOptionRatio: 0.35, essayAvgLen: 148 },
        status: 'pending_confirm',
        teacherId: 'u_tch',
        teacherName: '陈立群',
        createdAt: daysFromNow(-0.5),
        confirmedAt: null
      },
      {
        id: 'anom_real_3',
        attemptId: `att_${ex2.id}_u_stu3`,
        examId: ex2.id,
        examTitle: ex2.title,
        studentId: 'u_stu3',
        studentName: '王思远',
        studentNo: '2023013',
        dept: '26网安二区',
        riskLevel: 'high',
        flags: [
          { code: 'gibberish_essay', label: '主观题敷衍乱写', detail: '论述题仅输入“不知道啊啊啊”' },
          { code: 'frequent_switch', label: '高频切屏', detail: '切屏 4 次' }
        ],
        aiSummary: '主观题作答明显敷衍且伴随 4 次切屏，已确认并经由消息队列推送给教师端。',
        metrics: { durationSec: 260, switchCount: 4, sameOptionRatio: 0.65, essayAvgLen: 8 },
        status: 'sent_to_teacher',
        teacherId: 'u_tch',
        teacherName: '陈立群',
        createdAt: daysFromNow(-0.3),
        confirmedAt: daysFromNow(-0.2)
      }
    ];

    s.teacherNotices = [
      {
        id: 'nt_real_1',
        type: 'exam_anomaly',
        title: `王思远（2023013）在「${ex2.title}」存在异常作答`,
        content: '管理员已核实确认：主观题敷衍乱写（仅填写“不知道啊啊啊”）且作答期间切屏 4 次，请及时跟进沟通。',
        studentId: 'u_stu3',
        studentName: '王思远',
        examId: ex2.id,
        sourceLabel: '管理员审核推送（MQ 异步送达）',
        read: false,
        createdAt: daysFromNow(-0.2)
      },
      {
        id: 'nt_real_2',
        type: 'wrong_overdue',
        title: '张予安（2023011）有 1 道考试错题逾期未完成重写',
        content: `《${ex1.title}》有 1 道错题已超过截止重写时间仍未订正，请提醒学员及时完成重写。`,
        studentId: 'u_stu1',
        studentName: '张予安',
        sourceLabel: '错题逾期提醒（MQ 异步送达）',
        read: false,
        createdAt: daysFromNow(-0.5)
      }
    ];
  }

  /**
   * 学员个人主页数据（教师端成员主页路由与 AI 智能体 get_student_profile 工具共用，避免两套口径）
   */
  function buildStudentProfile(s, uid, me = null) {
    const classData = buildClassData(s, null, me);
    const stu = classData.students.find((x) => x.userId === uid);
    if (!stu) return null;
    const prog = s.practiceProgress[uid] || {};
    const bankHistory = s.banks
      .filter((b) => b.published)
      .map((b) => {
        const p0 = prog[b.id] || { practicedIds: [], correctIds: [] };
        const done = Math.min(b.questionCount || 0, (p0.practicedIds || []).length);
        const corr = Math.min(done, (p0.correctIds || []).length);
        return {
          bankId: b.id,
          title: b.title,
          chapterName: b.chapterName,
          done,
          total: b.questionCount || 0,
          rate: b.questionCount ? Math.round((done / b.questionCount) * 100) : 0,
          accuracy: done ? Math.round((corr / done) * 100) : 0
        };
      });
    const examHistory = s.leaderboard
      .filter((r) => r.userId === uid)
      .map((r) => {
        const ex = s.boundExams.find((e) => e.id === r.examId);
        const allRows = s.leaderboard.filter((x) => x.examId === r.examId).slice().sort((a, b) => b.score - a.score);
        const rank = allRows.findIndex((x) => x.userId === uid) + 1;
        return {
          attemptId: r.attemptId,
          examId: r.examId,
          examTitle: ex ? ex.title : '周考',
          score: r.score,
          passed: r.passed,
          rank: rank || '-',
          durationSec: r.durationSec,
          accuracy: r.accuracy
        };
      });
    const anomalies = s.anomalies.filter((a) => a.studentId === uid);
    const wrongs = s.wrongRewrites.filter((w) => w.userId === uid);
    return { student: stu, bankHistory, examHistory, anomalies, wrongCount: wrongs.length };
  }

  /**
   * 教师端 AI 助手 · 基础规则版（仅教学 / 考试数据范围，支持查指定学员 + 5 大分析维度）
   * 用途：1) 旧接口 POST /api/v1/v2/teacher/ai-assistant 保持向后兼容；2) 智能体未配置/异常时的降级兜底
   * 范围外问题（天气、1+1、闲聊等）统一返回固定拒答，不生成学情报告。
   */
  function ruleTeacherAi(s, question, studentId, me = null) {
    const q = String(question || '').trim();
    const classData = buildClassData(s, null, me);
    const targetStu =
      (studentId && classData.students.find((x) => x.userId === studentId)) ||
      classData.students.find((x) => q.includes(x.realName) || (x.studentNo && q.includes(x.studentNo)));

    if (!targetStu && (checkScope(q).offTopic || !isTeacherDomainQuestion(q))) {
      return buildOffScopeReport();
    }

    if (targetStu) {
      const exams = s.leaderboard.filter((r) => r.userId === targetStu.userId);
      const anoms = s.anomalies.filter((a) => a.studentId === targetStu.userId);
      const advice = targetStu.anomalyCount > 0
        ? `建议 **尽快约谈核实** 异常作答原因，并要求先完成对应周次题库基础练习再补考。`
        : targetStu.wrongOverdue > 0
          ? `基础尚可，但有 **${targetStu.wrongOverdue} 道错题逾期未订正**，建议提醒本周内清空错题。`
          : `近期表现稳定，可 **鼓励挑战高阶章节** 并分享学习方法。`;
      const avgText = targetStu.avgExamScore !== null ? `${targetStu.avgExamScore} 分` : '暂无';
      return {
        mode: 'student',
        title: `${targetStu.realName}（${targetStu.studentNo}）学情诊断`,
        summary: [
          `**题库进度 ${targetStu.bankRate}%**：已刷 ${targetStu.bankDone} 题，正确率 ${targetStu.bankAccuracy}%。`,
          exams.length
            ? `**周考均分 ${avgText}**：已参加 ${exams.length} 场周考。`
            : `**尚未参加周考**：暂无周考成绩。`,
          `**错题与异常**：待重写 ${targetStu.wrongPending} 道、逾期 ${targetStu.wrongOverdue} 道，异常记录 ${anoms.length} 条。`
        ].join('\n'),
        metrics: [
          { label: '题库进度', value: `${targetStu.bankRate}%` },
          { label: '周考均分', value: targetStu.avgExamScore !== null ? `${targetStu.avgExamScore}分` : '暂无' },
          { label: '错题逾期', value: `${targetStu.wrongOverdue}道` },
          { label: '异常记录', value: `${anoms.length}条` }
        ],
        highlights: anoms.length ? anoms.map((a) => `**${a.examTitle}**：${a.aiSummary}`) : exams.map((e) => {
          const ex = s.boundExams.find((x) => x.id === e.examId);
          return `**${ex ? ex.title : '周考'}**：得分 ${e.score} 分，用时 ${Math.round(e.durationSec / 60)} 分钟`;
        }),
        advice,
        studentId: targetStu.userId
      };
    }

    if (/异常|作弊|风险|切屏/.test(q)) {
      const activeAnoms = s.anomalies.filter((a) => a.status !== 'dismissed');
      const highRisk = activeAnoms.filter((x) => x.riskLevel === 'high').length;
      const sentCount = activeAnoms.filter((x) => x.status === 'sent_to_teacher').length;
      const pendingCount = activeAnoms.filter((x) => x.status === 'pending_confirm').length;
      return {
        mode: 'anomaly',
        title: '全班异常考试行为专项分析',
        summary: [
          `**共监测到 ${activeAnoms.length} 条异常记录**，其中高风险 **${highRisk} 条**。`,
          `**异常集中在**「全选同一选项」「主观题敷衍乱写」与「高频切屏」。`,
          `**处理进度**：已推送教师 ${sentCount} 条，待核实 ${pendingCount} 条。`
        ].join('\n'),
        metrics: [
          { label: '异常总数', value: `${activeAnoms.length}条` },
          { label: '高风险', value: `${highRisk}条` },
          { label: '已推教师', value: `${sentCount}条` },
          { label: '待核实', value: `${pendingCount}条` }
        ],
        highlights: activeAnoms.map((a) => `**${a.studentName}**（${a.studentNo}）· ${a.examTitle}：${a.flags.map((f) => f.label).join('、')}`),
        advice: '建议 **优先核实高风险学员**，点击成员主页查看其日常刷题与历次周考对比。'
      };
    }

    if (/错题|逾期|落后|未完成/.test(q)) {
      const lagging = classData.students.filter((x) => x.wrongOverdue > 0 || x.bankRate < 50);
      return {
        mode: 'lagging',
        title: '错题逾期与刷题落后督促名单',
        summary: [
          `**${lagging.length} 名学员需督促**：存在错题逾期或题库完成率低于 50%。`,
          `**全班错题重写率 ${classData.summary.wrongRewriteRate}%**，整体订正进度仍可提升。`
        ].join('\n'),
        metrics: [
          { label: '需督促人数', value: `${lagging.length}人` },
          { label: '错题重写率', value: `${classData.summary.wrongRewriteRate}%` },
          { label: '全班刷题率', value: `${classData.summary.avgBankProgress}%` },
          { label: '未读通知', value: `${classData.summary.unreadNoticeCount}条` }
        ],
        highlights: lagging.map((x) => `**${x.realName}**（${x.studentNo}）：题库 ${x.bankRate}%，逾期错题 ${x.wrongOverdue} 道`),
        advice: '建议先在成员页 **关注上述学员**，方便在学情首页重点追踪其本周订正进度。'
      };
    }

    // 默认：全班整体学情诊断
    return {
      mode: 'class',
      title: '全班整体学情 AI 诊断报告',
      summary: [
        `**全班 ${classData.summary.studentCount} 名学员**，周考均分 **${classData.summary.avgExamScore} 分**，参考率 ${classData.summary.weeklyExamRate}%。`,
        `**题库平均完成率 ${classData.summary.avgBankProgress}%**，错题重写率 **${classData.summary.wrongRewriteRate}%**。`
      ].join('\n'),
      metrics: [
        { label: '班级均分', value: `${classData.summary.avgExamScore}分` },
        { label: '题库完成', value: `${classData.summary.avgBankProgress}%` },
        { label: '错题重写', value: `${classData.summary.wrongRewriteRate}%` },
        { label: '异常预警', value: `${classData.summary.totalAnomalies}条` }
      ],
      highlights: classData.examBreakdown.slice(0, 3).map((e) => `**${e.title}**：均分 ${e.avgScore} 分，及格率 ${e.passRate}%，异常 ${e.anomalyCount} 例`),
      advice: '你可以直接 **输入任意学员姓名**（例如“查一下王思远”）获取单人深度画像。'
    };
  }

  /**
   * AI 智能体工具运行上下文：按请求注入当前教师身份与 v2 域现有聚合能力
   * （工具实现见 ai-agent/teacher-tools.js；写操作只有在教师确认后才回调 followStudent / remindStudent）
   */
  function buildAiCtx(s, me) {
    return {
      classData: () => buildClassData(s, null, me),
      studentProfile: (uid) => buildStudentProfile(s, uid, me),
      anomalyView: (examId) => buildAnomalyView(s, examId, me),
      anomalies: () => s.anomalies || [],
      exams: () => s.boundExams || [],
      followStudent: (uid, followed) => {
        const has = s.teacherFollows.includes(uid);
        if (followed && !has) s.teacherFollows.push(uid);
        if (!followed && has) s.teacherFollows.splice(s.teacherFollows.indexOf(uid), 1);
        persist();
        Promise.resolve(cache.del('teacher:overview')).catch(() => {});
        return { userId: uid, followed };
      },
      remindStudent: (uid, message) => {
        const stu = s.studentsMeta.find((x) => x.userId === uid) || {};
        const rec = {
          id: makeId('rmd'),
          studentId: uid,
          studentName: stu.realName || '',
          teacherId: me.id,
          teacherName: me.name || me.realName || me.account || '',
          message: String(message || '').slice(0, 200),
          status: 'unread',
          createdAt: new Date().toISOString()
        };
        if (!Array.isArray(s.studentReminders)) s.studentReminders = [];
        s.studentReminders.unshift(rec);
        persist();
        try {
          mq.publish('notice.student_reminder', { ...rec }, { idempotencyKey: `reminder:${rec.id}` });
        } catch {
          /* MQ 非关键路径，失败不影响提醒落库 */
        }
        return rec;
      },
      buildRuleFallback: (question, studentId) => ruleTeacherAi(s, question, studentId, me)
    };
  }

  async function handle({ p, method, req, res, url, me, expired, body, ok, fail, DB, save, audit }) {
    if (!p.startsWith('/api/v1/v2/')) return false;
    activeUserIds = new Set(((DB && DB.users) || []).map((u) => u.id));
    if (!me || expired) {
      fail(res, 'AUTH_REQUIRED', '请先登录', 401);
      return true;
    }

    /* 混合包反馈问题身份委派：仅指定服务账号可携带 X-YJ-Actor 声明离线登录用户身份 */
    const hybridActor =
      HYBRID_ACTOR_ACCOUNTS.has(String(me.account || '')) && req && req.headers
        ? decodeHybridActor(req.headers['x-yj-actor'])
        : null;
    const fbUser = hybridActor || me;

    /* ==================== 三端实时数据同步通道（SSE 长连接） ====================
       客户端登录后建立一次长连接：服务端任一写入完成后通过 sync-hub 推送到对应角色端，
       断线重连带 ?since=<lastSeq> 只补发遗漏事件（按角色过滤）。 */
    if (p === '/api/v1/v2/sync/stream' && method === 'GET') {
      if (!syncHub || typeof syncHub.connect !== 'function') {
        fail(res, 'SYNC_UNAVAILABLE', '实时同步服务未启用', 503);
        return true;
      }
      const since = Number(url.searchParams.get('since') || 0) || 0;
      /* 混合包按离线登录用户的真实身份订阅（教师可收到自己反馈的回复，管理员可收到新反馈提醒） */
      syncHub.connect(req, res, fbUser, {
        since,
        headers: typeof corsHeaders === 'function' ? corsHeaders(res) : {}
      });
      return true;
    }

    const s = load();

    /* ==================== 反馈问题（学生/教师提交反馈 → 管理员端首页反馈问题收件箱） ==================== */
    if (p === '/api/v1/v2/feedback' && method === 'POST') {
      const b = await body(req);
      const content = String(b.content || '').trim().slice(0, 500);
      if (content.length < 2) {
        fail(res, 'BAD_REQUEST', '请填写至少 2 个字的反馈内容', 400);
        return true;
      }
      if (!Array.isArray(s.feedback)) s.feedback = [];
      const role = fbUser.role || (Array.isArray(fbUser.roles) && fbUser.roles[0]) || 'student';
      const item = {
        id: makeId('fb'),
        userId: fbUser.id,
        realName: fbUser.name || fbUser.realName || fbUser.account || '未知用户',
        account: fbUser.account || '',
        studentNo: fbUser.studentNo || (role === 'student' ? fbUser.account || '' : ''),
        role,
        roleLabel: role === 'admin' ? '管理员' : role === 'teacher' ? '教师' : '学生',
        category: String(b.category || '其他').trim().slice(0, 20) || '其他',
        content,
        createdAt: new Date().toISOString(),
        read: false,
        readAt: '',
        reply: '',
        repliedAt: '',
        replyRead: false
      };
      s.feedback.unshift(item);
      persist();
      /* 实时通知管理员端首页反馈问题按钮刷新未读红点/列表 */
      publishSync('feedback.created', { roles: ['admin'], data: item });
      ok(res, item);
      return true;
    }

    if (p === '/api/v1/v2/feedback/mine' && method === 'GET') {
      const items = (s.feedback || []).filter((x) => x.userId === fbUser.id);
      ok(res, { items, unreadReplyCount: items.filter((x) => x.reply && !x.replyRead).length });
      return true;
    }

    if (p === '/api/v1/v2/feedback/mine/read' && method === 'POST') {
      let changed = false;
      (s.feedback || []).forEach((x) => {
        if (x.userId === fbUser.id && x.reply && !x.replyRead) {
          x.replyRead = true;
          changed = true;
        }
      });
      if (changed) persist();
      ok(res, { ok: true });
      return true;
    }

    /* ==================== 中间件状态 ==================== */
    if (p === '/api/v1/v2/middleware/status' && method === 'GET') {
      ok(res, { redis: cache.status(), mq: mq.status() });
      return true;
    }

    /* ==================== 个人资料（头像 / 简介 / 修改密码，三端通用） ==================== */
    if (p === '/api/v1/v2/profile' && method === 'GET') {
      const prof = (s.userProfiles && s.userProfiles[me.id]) || {};
      ok(res, {
        userId: me.id,
        realName: me.name || me.realName || me.account,
        studentNo: me.studentNo || '',
        dept: me.dept || '',
        avatarUrl: prof.avatarUrl || '',
        bio: prof.bio || '专注警务网络安全与实战考核'
      });
      return true;
    }

    if (p === '/api/v1/v2/profile' && method === 'POST') {
      const b = await body(req);
      s.userProfiles = s.userProfiles || {};
      const prev = s.userProfiles[me.id] || {};
      const avatar = typeof b.avatarUrl === 'string' ? b.avatarUrl.trim().slice(0, 500) : '';
      const next = {
        /* 安全加固：头像地址仅允许 http(s) 绝对地址、站内相对路径或图片 data URL，拒绝 javascript: 等危险协议 */
        avatarUrl: /^(https?:\/\/[^\s"'<>]+|\/(?!\/)[^\s"'<>]*|data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+)$/.test(avatar)
          ? avatar
          : (typeof b.avatarUrl === 'string' ? (prev.avatarUrl || '') : (prev.avatarUrl || '')),
        bio: typeof b.bio === 'string' ? b.bio.trim().slice(0, 120) : prev.bio || ''
      };
      s.userProfiles[me.id] = next;
      persist();
      await cache.delPrefix('leaderboard:');
      ok(res, next);
      return true;
    }

    /* 学员自助修改姓名（2026-12-27）：仅学员可改自己的显示姓名，同步 users / studentsMeta / leaderboard 等副本 */
    if (p === '/api/v1/v2/profile/name' && method === 'POST') {
      if (String(me.role || '') !== 'student' || !hasRole(me, ['student'])) {
        fail(res, 'FORBIDDEN', '仅学员账号可自助修改姓名', 403);
        return true;
      }
      const b = await body(req);
      const raw = String(b.realName ?? b.name ?? '').trim();
      if (!raw) {
        fail(res, 'BAD_REQUEST', '请输入新的姓名', 400);
        return true;
      }
      if (raw.length < 2 || raw.length > 20) {
        fail(res, 'BAD_REQUEST', '姓名长度需为 2–20 个字符', 400);
        return true;
      }
      if (!/^[\u4e00-\u9fa5A-Za-z0-9·]+$/.test(raw)) {
        fail(res, 'BAD_REQUEST', '姓名仅支持中文、字母、数字与间隔号·', 400);
        return true;
      }
      if (/^\d+$/.test(raw)) {
        fail(res, 'BAD_REQUEST', '姓名不能为纯数字', 400);
        return true;
      }
      const userObj = DB && Array.isArray(DB.users) ? DB.users.find((u) => u.id === me.id) : null;
      if (!userObj) {
        fail(res, 'NOT_FOUND', '账号不存在', 404);
        return true;
      }
      const oldName = String(userObj.name || '');
      if (raw === oldName) {
        ok(res, { updated: false, realName: raw });
        return true;
      }
      userObj.name = raw;
      userObj.updatedAt = new Date().toISOString();
      userObj.updatedBy = 'self';
      /* 姓名在 v2 领域数据里有多处副本，一并同步，避免教师端成员 / 排行榜 / 反馈仍显示旧名 */
      if (Array.isArray(s.studentsMeta)) {
        const meta = s.studentsMeta.find((x) => x.userId === userObj.id);
        if (meta) meta.realName = raw;
      }
      if (Array.isArray(s.leaderboard)) {
        s.leaderboard.forEach((r) => {
          if (r && r.userId === userObj.id) r.realName = raw;
        });
      }
      if (Array.isArray(s.feedback)) {
        s.feedback.forEach((f) => {
          if (f && f.userId === userObj.id) f.realName = raw;
        });
      }
      persist();
      if (typeof audit === 'function') {
        audit(raw, userObj.role || 'student', '修改姓名', userObj.id, `学员自助修改姓名：${oldName || '（空）'} → ${raw}`);
      }
      save();
      Promise.resolve(cache.delPrefix('leaderboard:')).catch(() => {});
      Promise.resolve(cache.del('teacher:overview')).catch(() => {});
      ok(res, { updated: true, realName: raw });
      return true;
    }

    if (p === '/api/v1/v2/profile/password' && method === 'POST') {
      const b = await body(req);
      const oldPwd = String(b.oldPassword || '');
      const newPwd = String(b.newPassword || '');
      if (!oldPwd || !newPwd) {
        fail(res, 'BAD_REQUEST', '请输入原密码和新密码', 400);
        return true;
      }
      const { verifyPassword, hashPassword, checkPassword } = require('./auth');
      /* 安全加固（2026-12-15）：改密必须校验原口令（无哈希的联调演示账号走演示口令校验），
         新口令套用统一口令策略（≥10 位且含大小写/数字/符号），改密后吊销该账号已有刷新令牌。 */
      const userObj = DB && Array.isArray(DB.users) ? DB.users.find((u) => u.id === me.id) : null;
      if (!userObj) {
        fail(res, 'NOT_FOUND', '账号不存在', 404);
        return true;
      }
      const oldOk = userObj.passwordHash
        ? verifyPassword(oldPwd, userObj.passwordHash)
        : ((process.env.YJ_SSO_MODE || 'mock') === 'mock' &&
            String(process.env.YJ_MOCK_PASSWORD || '') !== '' &&
            oldPwd === process.env.YJ_MOCK_PASSWORD);
      if (!oldOk) {
        fail(res, 'BAD_REQUEST', '原密码不正确', 400);
        return true;
      }
      const policy = checkPassword(newPwd);
      if (!policy.ok) {
        fail(res, 'BAD_REQUEST', `新密码不符合安全策略：${policy.message}`, 400);
        return true;
      }
      if (userObj.passwordHash && verifyPassword(newPwd, userObj.passwordHash)) {
        fail(res, 'BAD_REQUEST', '新密码不能与原密码相同', 400);
        return true;
      }
      userObj.passwordHash = hashPassword(newPwd);
      userObj.passwordAlgo = 'scrypt';
      userObj.passwordUpdatedAt = new Date().toISOString();
      userObj.mustChangePassword = false;
      /* 吊销该账号所有未吊销的刷新令牌（已签发的短期访问令牌最长 2 小时后自然失效） */
      let revoked = 0;
      if (DB && Array.isArray(DB.sessions)) {
        DB.sessions.forEach((x) => {
          if (x.userId === me.id && !x.revoked) {
            x.revoked = true;
            x.revokedReason = 'password_change';
            revoked += 1;
          }
        });
      }
      if (typeof audit === 'function') {
        audit(me.name || me.account || me.id, me.role || 'student', '修改密码', me.id, `口令已更新（scrypt），吊销 ${revoked} 个已有会话`);
      }
      save();
      ok(res, { updated: true, reauthRequired: true });
      return true;
    }

    /* ==================== 通用埋点 ==================== */
    if (p === '/api/v1/v2/telemetry/event' && method === 'POST') {
      const b = await body(req);
      s.telemetryEvents.unshift({
        id: makeId('ev'),
        type: String(b.type || 'custom'),
        userId: me.id,
        detail: JSON.stringify(b).slice(0, 180),
        createdAt: new Date().toISOString()
      });
      if (s.telemetryEvents.length > 500) s.telemetryEvents.length = 500;
      persist();
      ok(res, { recorded: true });
      return true;
    }

    /* ==================== 学员端接口 ==================== */
    if (p === '/api/v1/v2/student/banks' && method === 'GET') {
      if (!hasRole(me, ['student', 'admin'])) {
        fail(res, 'FORBIDDEN', '无权访问题库', 403);
        return true;
      }
      const userProg = s.practiceProgress[me.id] || {};
      let totalBanks = 0;
      let totalQuestions = 0;
      let totalPracticed = 0;
      let practicedToday = 0;

      const courses = s.courses.map((c) => {
        const chapters = c.chapters
          .map((ch) => {
            const bank = s.banks.find((b) => b.id === ch.bankId && b.published);
            if (!bank) return null;
            totalBanks += 1;
            const prog = userProg[bank.id] || { practicedIds: [], correctIds: [], practicedToday: 0 };
            const qCount = bank.questionCount || 0;
            const pCount = Math.min(qCount, (prog.practicedIds || []).length);
            const cCount = Math.min(pCount, (prog.correctIds || []).length);
            totalQuestions += qCount;
            totalPracticed += pCount;
            practicedToday += prog.practicedToday || 0;
            const exam = s.boundExams.find((e) => e.bankId === bank.id);
            return {
              id: ch.id,
              weekLabel: bank.weekLabel || '',
              name: ch.name,
              bankId: bank.id,
              bankTitle: bank.title,
              questionCount: qCount,
              practicedCount: pCount,
              correctRate: pCount ? Math.round((cCount / pCount) * 100) : 0,
              releasedAt: bank.releasedAt,
              weeklyExamId: exam ? exam.id : null,
              weeklyExamTitle: exam ? exam.title : null,
              examDuration: exam ? exam.duration : 20,
              examStartAt: exam ? exam.startAt : null,
              examEndAt: exam ? exam.endAt : null,
              answerReleased: exam ? isAnswerAutoReleased(exam) : false
            };
          })
          .filter(Boolean);
        return { id: c.id, name: c.name, category: c.category, chapters };
      });

      const myWrongs = s.wrongRewrites.filter((w) => w.userId === me.id);
      ok(res, {
        courses,
        summary: {
          totalBanks,
          totalQuestions,
          practicedToday,
          overallProgress: totalQuestions ? Math.round((totalPracticed / totalQuestions) * 100) : 0,
          pendingWrongCount: myWrongs.filter((w) => w.rewriteStatus !== 'completed').length,
          overdueWrongCount: myWrongs.filter((w) => w.rewriteStatus === 'overdue').length
        }
      });
      return true;
    }

    let m = p.match(/^\/api\/v1\/v2\/student\/banks\/([\w-]+)\/questions$/);
    if (m && method === 'GET') {
      /* 安全加固：与题库列表同口径限定学员/管理员；未发布题库仅管理员可预览，防止草稿题库内容泄露 */
      if (!hasRole(me, ['student', 'admin'])) {
        fail(res, 'FORBIDDEN', '无权访问题库', 403);
        return true;
      }
      const bank = s.banks.find((b) => b.id === m[1]);
      if (!bank || (!bank.published && !hasRole(me, ['admin']))) {
        fail(res, 'NOT_FOUND', '题库不存在或未发布', 404);
        return true;
      }
      const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit')) || 50));
      const allQs = loadBankQuestions(bank.id);
      const prog = (s.practiceProgress[me.id] || {})[bank.id] || { practicedIds: [], correctIds: [] };
      const practicedIds = Array.isArray(prog.practicedIds) ? prog.practicedIds : [];
      const correctIds = Array.isArray(prog.correctIds) ? prog.correctIds : [];
      const list = allQs.slice(0, limit);
      const qIds = new Set(list.map((q) => q.id));

      /* 恢复本轮刷题会话：上次退出时所在的题目 + 每道已作答题目的选择与判定；历史进度无 session 时按进度回填一次 */
      const storedSession = getPracticeSession(prog);
      const session = storedSession || buildLegacyPracticeSession(s, me, bank, list, prog);
      const sessAnswers = {};
      Object.keys(session.answers || {}).forEach((qid) => {
        if (qIds.has(qid)) sessAnswers[qid] = session.answers[qid];
      });
      const sessResults = {};
      list.forEach((q) => {
        const r = session.results && session.results[q.id];
        if (!r) return;
        sessResults[q.id] = {
          correct: !!r.firstCorrect,
          latestCorrect: r.latestCorrect !== undefined ? !!r.latestCorrect : !!r.firstCorrect,
          answer: q.answer,
          analysis: q.analysis || ''
        };
      });
      let lastIndex = 0;
      const savedQid = typeof session.lastQuestionId === 'string' ? session.lastQuestionId : '';
      const savedIdx = savedQid ? list.findIndex((q) => q.id === savedQid) : -1;
      if (savedIdx >= 0) lastIndex = savedIdx;
      else if (Number.isInteger(session.lastIndex) && session.lastIndex >= 0) {
        lastIndex = Math.max(0, Math.min(Math.max(0, list.length - 1), session.lastIndex));
      }

      ok(res, {
        bankId: bank.id,
        bankTitle: bank.title,
        courseName: bank.courseName,
        chapterName: bank.chapterName,
        totalCount: allQs.length,
        questions: list.map((q) => ({
          id: q.id,
          type: q.type,
          stem: q.stem,
          options: q.options || [],
          kpName: q.kpName,
          chapterName: q.chapterName,
          practiced: practicedIds.includes(q.id),
          lastCorrect: correctIds.includes(q.id)
        })),
        progress: {
          lastQuestionId: (list[lastIndex] && list[lastIndex].id) || '',
          lastIndex,
          answers: sessAnswers,
          results: sessResults,
          resumed: Object.keys(sessResults).length > 0
        }
      });
      return true;
    }

    m = p.match(/^\/api\/v1\/v2\/student\/banks\/([\w-]+)\/practice$/);
    if (m && method === 'POST') {
      if (!hasRole(me, ['student', 'admin'])) {
        fail(res, 'FORBIDDEN', '无权访问题库', 403);
        return true;
      }
      const bank = s.banks.find((b) => b.id === m[1]);
      if (!bank || (!bank.published && !hasRole(me, ['admin']))) {
        fail(res, 'NOT_FOUND', '题库不存在或未发布', 404);
        return true;
      }
      const b = await body(req);
      const badFields = findClientScoreFields(b);
      if (badFields.length) {
        fail(res, 'VALIDATION_ERROR', `请求包含客户端评分字段（${badFields.join('、')}）；练习判定只能由服务端生成`, 400);
        return true;
      }
      const qs = loadBankQuestions(bank.id);
      const q = qs.find((x) => x.id === b.questionId);
      if (!q) {
        fail(res, 'NOT_FOUND', '题目不存在', 404);
        return true;
      }
      const correct =
        q.type === 'essay'
          ? String(b.answer || '').trim().length >= 10
          : normalizeAns(b.answer) === normalizeAns(q.answer);

      const ansClean = cleanPracticeAnswer(b.answer);
      const nowIso = new Date().toISOString();
      const clientAt = practiceClientAt(b);
      const indexGiven = Number.isInteger(b.index) && b.index >= 0 ? Math.min(99999, b.index) : null;

      /* 刷题会话：记录本轮作答痕迹与所在题号；首次写入时若尚无会话，先用历史进度回填，避免升级前已练题目丢失痕迹 */
      s.practiceProgress[me.id] = s.practiceProgress[me.id] || {};
      let prog = s.practiceProgress[me.id][bank.id];
      if (!prog) {
        prog = { practicedIds: [], correctIds: [], practicedToday: 0 };
        s.practiceProgress[me.id][bank.id] = prog;
      }
      if (!Array.isArray(prog.practicedIds)) prog.practicedIds = [];
      if (!Array.isArray(prog.correctIds)) prog.correctIds = [];
      const practiceSession = ensurePracticeSession(s, me, bank, qs, prog);
      /* 防乱序：较早动作时刻发出的写入不覆盖较新的题目位置与最新选择 */
      const freshWrite = !(practiceSession.clientAt && clientAt && clientAt < practiceSession.clientAt);
      if (freshWrite) {
        practiceSession.answers[q.id] = ansClean;
        if (indexGiven !== null) practiceSession.lastIndex = indexGiven;
        practiceSession.lastQuestionId = q.id;
        if (clientAt) practiceSession.clientAt = Math.max(practiceSession.clientAt || 0, clientAt);
        practiceSession.updatedAt = nowIso;
      }

      /* 同一题重复选择只做服务端判对错，不重复记成绩、不重复加入错题本 */
      if (b.checkOnly === true) {
        const checked = practiceSession.results[q.id];
        if (checked && freshWrite) {
          checked.latestAnswer = ansClean;
          checked.latestCorrect = correct;
          checked.latestAt = nowIso;
        }
        if (freshWrite) persist();
        ok(res, { correct, answer: q.answer, analysis: q.analysis, checkOnly: true });
        return true;
      }

      /* 首次作答：写入本轮做题痕迹（首次判定口径不变；同题再次提交只更新最新选择） */
      const existed = practiceSession.results[q.id];
      if (!existed) {
        practiceSession.results[q.id] = {
          firstAnswer: ansClean,
          firstCorrect: correct,
          latestAnswer: ansClean,
          latestCorrect: correct,
          firstAt: nowIso,
          latestAt: nowIso
        };
      } else if (freshWrite) {
        existed.latestAnswer = ansClean;
        existed.latestCorrect = correct;
        existed.latestAt = nowIso;
      }

      if (!prog.practicedIds.includes(q.id)) prog.practicedIds.push(q.id);
      if (correct && !prog.correctIds.includes(q.id)) prog.correctIds.push(q.id);
      prog.practicedToday = (prog.practicedToday || 0) + 1;
      s.practiceProgress[me.id][bank.id] = prog;

      let addedToWrongBook = false;
      if (!correct) {
        const existing = s.wrongRewrites.find(
          (w) => w.userId === me.id && w.qid === q.id && (w.sourceType || 'bank') === 'bank' && (!w.sourceTitle || w.sourceTitle === bank.title)
        );
        if (existing) {
          existing.wrongCount += 1;
          existing.myLastAnswer = b.answer;
          existing.rewriteStatus = 'pending';
          existing.rewriteDeadline = daysFromNow(3);
        } else {
          s.wrongRewrites.unshift({
            id: makeId('wr'),
            userId: me.id,
            qid: q.id,
            bankId: bank.id,
            sourceType: 'bank',
            sourceTitle: bank.title,
            courseName: bank.courseName,
            chapterName: bank.chapterName,
            type: q.type,
            stem: q.stem,
            options: q.options || [],
            myLastAnswer: b.answer,
            answer: q.answer,
            analysis: q.analysis,
            wrongCount: 1,
            rewriteDeadline: daysFromNow(3),
            rewriteStatus: 'pending',
            overdueNotified: false
          });
        }
        addedToWrongBook = true;
      }
      persist();
      await cache.del('teacher:overview');
      publishSync('practice.submitted', {
        roles: ['teacher', 'admin'],
        data: {
          userId: me.id,
          studentName: me.name || me.realName || me.account || me.id,
          bankId: bank.id,
          bankTitle: bank.title,
          qid: q.id,
          type: q.type,
          correct,
          addedToWrongBook,
          submittedAt: new Date().toISOString()
        }
      });
      ok(res, { correct, answer: q.answer, analysis: q.analysis, addedToWrongBook });
      return true;
    }

    /* 学员刷题会话：保存退出前所在题目与作答 / 草稿，供「继续刷题」恢复进度与做题痕迹 */
    m = p.match(/^\/api\/v1\/v2\/student\/banks\/([\w-]+)\/session$/);
    if (m && (method === 'PUT' || method === 'POST' || method === 'DELETE')) {
      if (!hasRole(me, ['student', 'admin'])) {
        fail(res, 'FORBIDDEN', '无权访问题库', 403);
        return true;
      }
      const bank = s.banks.find((b) => b.id === m[1]);
      if (!bank || (!bank.published && !hasRole(me, ['admin']))) {
        fail(res, 'NOT_FOUND', '题库不存在或未发布', 404);
        return true;
      }
      const nowIso = new Date().toISOString();
      s.practiceProgress[me.id] = s.practiceProgress[me.id] || {};
      let prog = s.practiceProgress[me.id][bank.id];
      if (!prog) {
        prog = { practicedIds: [], correctIds: [], practicedToday: 0 };
        s.practiceProgress[me.id][bank.id] = prog;
      }
      if (!Array.isArray(prog.practicedIds)) prog.practicedIds = [];
      if (!Array.isArray(prog.correctIds)) prog.correctIds = [];

      if (method === 'DELETE') {
        /* 「再刷一轮」：只清空本轮会话痕迹，保留累计练习进度（practicedIds / correctIds） */
        prog.session = {
          lastQuestionId: '',
          lastIndex: 0,
          answers: {},
          results: {},
          clientAt: 0,
          resetAt: nowIso,
          updatedAt: nowIso
        };
        s.practiceProgress[me.id][bank.id] = prog;
        persist();
        ok(res, { reset: true, updatedAt: nowIso });
        return true;
      }

      const b = await body(req);
      const badFields = findClientScoreFields(b);
      if (badFields.length) {
        fail(res, 'VALIDATION_ERROR', `请求包含客户端评分字段（${badFields.join('、')}）；练习判定只能由服务端生成`, 400);
        return true;
      }
      const qs = loadBankQuestions(bank.id);
      const qIds = new Set(qs.map((q) => q.id));
      /* 首次保存时若尚无会话，同样先按历史进度回填做题痕迹 */
      const session = ensurePracticeSession(s, me, bank, qs, prog);
      const clientAt = practiceClientAt(b);
      if (session.clientAt && clientAt && clientAt < session.clientAt) {
        ok(res, { saved: false, stale: true, updatedAt: session.updatedAt || '' });
        return true;
      }
      if (b.answers && typeof b.answers === 'object' && !Array.isArray(b.answers)) {
        const cleaned = cleanPracticeAnswers(b.answers);
        Object.keys(cleaned).forEach((qid) => {
          if (qIds.has(qid)) session.answers[qid] = cleaned[qid];
        });
      }
      if (typeof b.lastQuestionId === 'string' && qIds.has(b.lastQuestionId)) session.lastQuestionId = b.lastQuestionId;
      const pos = Number.isInteger(b.lastIndex) ? b.lastIndex : Number.isInteger(b.index) ? b.index : null;
      if (pos !== null && pos >= 0) session.lastIndex = Math.min(99999, pos);
      if (clientAt) session.clientAt = Math.max(session.clientAt || 0, clientAt);
      session.updatedAt = nowIso;
      s.practiceProgress[me.id][bank.id] = prog;
      persist();
      ok(res, { saved: true, updatedAt: nowIso });
      return true;
    }

    if (p === '/api/v1/v2/student/wrong-rewrites' && method === 'GET') {
      /* 考试交卷/阅卷确认后产生的错题自动加载到错题本（幂等补同步历史答卷） */
      try {
        syncExamWrongsFromAttempts(DB, me.id);
      } catch {
        /* 同步异常不阻断错题本读取 */
      }
      const now = Date.now();
      let overdueChanged = false;
      const items = s.wrongRewrites
        .filter((w) => w.userId === me.id)
        .map((w) => {
          if (w.rewriteStatus === 'pending' && w.rewriteDeadline && new Date(w.rewriteDeadline).getTime() < now) {
            w.rewriteStatus = 'overdue';
            overdueChanged = true;
          }
          return w;
        });
      if (overdueChanged) persist();
      ok(res, {
        summary: {
          total: items.length,
          pending: items.filter((x) => x.rewriteStatus === 'pending').length,
          overdue: items.filter((x) => x.rewriteStatus === 'overdue').length,
          completed: items.filter((x) => x.rewriteStatus === 'completed').length
        },
        items
      });
      return true;
    }

    m = p.match(/^\/api\/v1\/v2\/student\/wrong-rewrites\/([\w-]+)\/submit$/);
    if (m && method === 'POST') {
      const b = await body(req);
      const badFields = findClientScoreFields(b);
      if (badFields.length) {
        fail(res, 'VALIDATION_ERROR', `请求包含客户端评分字段（${badFields.join('、')}）；错题判定只能由服务端生成`, 400);
        return true;
      }
      /* 错题重写记录优先按 recordId / 来源定位，兼容旧客户端仅传 qid */
      const qid = m[1];
      let w = null;
      if (b.recordId) {
        w = s.wrongRewrites.find((x) => x.userId === me.id && x.id === b.recordId);
      }
      if (!w) {
        const sameQid = s.wrongRewrites.filter((x) => x.userId === me.id && x.qid === qid);
        w =
          sameQid.find(
            (x) =>
              (!b.sourceType || (x.sourceType || 'bank') === b.sourceType) &&
              (!b.sourceTitle || x.sourceTitle === b.sourceTitle)
          ) ||
          sameQid[0] ||
          null;
      }
      if (!w) {
        fail(res, 'NOT_FOUND', '错题记录不存在', 404);
        return true;
      }
      const correct =
        w.type === 'essay'
          ? String(b.answer || '').trim().length >= 10
          : normalizeAns(b.answer) === normalizeAns(w.answer);
      /* 重选核对：只返回服务端判定，不改写错题状态、不增加错误次数 */
      if (b.checkOnly === true) {
        ok(res, { correct, answer: w.answer, analysis: w.analysis, rewriteStatus: w.rewriteStatus, checkOnly: true });
        return true;
      }
      if (correct) w.rewriteStatus = 'completed';
      else {
        w.wrongCount = (w.wrongCount || 1) + 1;
        w.myLastAnswer = b.answer;
      }
      persist();
      await cache.del('teacher:overview');
      publishSync('wrong.submitted', {
        roles: ['teacher', 'admin'],
        data: {
          userId: me.id,
          studentName: me.name || me.realName || me.account || me.id,
          qid: w.qid,
          bankId: w.bankId || '',
          correct,
          rewriteStatus: w.rewriteStatus,
          wrongCount: w.wrongCount || 1,
          submittedAt: new Date().toISOString()
        }
      });
      ok(res, { correct, answer: w.answer, analysis: w.analysis, rewriteStatus: w.rewriteStatus });
      return true;
    }

    if (p === '/api/v1/v2/student/wrong-rewrites/check-overdue' && method === 'POST') {
      const now = Date.now();
      let newlyNotified = 0;
      s.wrongRewrites.forEach((w) => {
        /* 安全加固：逾期检查只处理当前登录学员自己的错题，避免遍历全站记录并冒用他人名义发通知 */
        if (w.userId !== me.id) return;
        if (w.rewriteStatus !== 'completed' && w.rewriteDeadline && new Date(w.rewriteDeadline).getTime() < now) {
          w.rewriteStatus = 'overdue';
          if (!w.overdueNotified) {
            w.overdueNotified = true;
            newlyNotified += 1;
            mq.publish(
              'notice.wrong_overdue',
              {
                title: `${me.name || me.account} 有错题逾期未完成重写`,
                content: `《${w.sourceTitle || w.courseName}》有错题已超过截止重写时间仍未订正，请提醒学员及时完成。`,
                studentId: w.userId,
                studentName: me.name || me.account
              },
              { idempotencyKey: `overdue:${w.userId}:${w.qid}` }
            );
          }
        }
      });
      if (newlyNotified > 0) persist();
      ok(res, { newlyNotified });
      return true;
    }

    if (p === '/api/v1/v2/leaderboard' && method === 'GET') {
      const reqExamId = url.searchParams.get('examId') || '';
      const cacheKey = `leaderboard:${reqExamId || 'default'}`;
      let base = await cache.get(cacheKey);
      let cacheHit = true;
      if (!base) {
        cacheHit = false;
        const exams = s.boundExams.map((e) => ({
          id: e.id,
          title: e.title,
          courseName: e.courseName,
          date: e.createdAt,
          endAt: e.endAt,
          answerReleased: isAnswerAutoReleased(e),
          /* 同名学生场次较多，切换列表用已交卷人数区分每场考试 */
          participantCount: s.leaderboard.filter((x) => x.examId === e.id).length
        }));
        const currentExam =
          exams.find((e) => e.id === reqExamId) ||
          exams.find((e) => s.leaderboard.some((x) => x.examId === e.id)) ||
          exams[0] ||
          null;
        const rows = (currentExam ? s.leaderboard.filter((x) => x.examId === currentExam.id) : s.leaderboard)
          .slice()
          .sort((a, b) => b.score - a.score || a.durationSec - b.durationSec)
          .map((r, i) => ({
            rank: i + 1,
            ...r,
            avatarUrl: (s.userProfiles && s.userProfiles[r.userId] && s.userProfiles[r.userId].avatarUrl) || ''
          }));
        base = { exams, currentExam, items: rows };
        await cache.set(cacheKey, base, 60);
      }
      const rows = base.items || [];
      const mine = rows.find((r) => r.userId === me.id || (me.studentNo && r.studentNo === me.studentNo)) || null;
      const myRank = mine
        ? {
            rank: mine.rank,
            score: mine.score,
            durationSec: mine.durationSec,
            beatPercent: rows.length > 1 ? Math.round(((rows.length - mine.rank) / (rows.length - 1)) * 100) : 100
          }
        : null;
      ok(res, { ...base, myRank, cacheHit, cacheMode: cache.status().mode });
      return true;
    }

    if (p === '/api/v1/v2/student/reports' && method === 'GET') {
      /* D-5：只返回当前学员真实参加过的考试（以 leaderboard 记录为准），
         不再为未参考的考试编造 84 分 / 名次 / 用时等演示兜底值。 */
      const items = [];
      s.boundExams.forEach((ex) => {
        const rows = s.leaderboard.filter((r) => r.examId === ex.id).slice().sort((a, b) => b.score - a.score || a.durationSec - b.durationSec);
        const rankIdx = rows.findIndex((r) => r.userId === me.id);
        if (rankIdx < 0) return;
        const myRow = rows[rankIdx];
        const rank = rankIdx + 1;
        const totalP = rows.length;
        const beatPercent = totalP > 1 ? Math.round(((totalP - rank) / (totalP - 1)) * 100) : 100;
        const wrongCount = (s.wrongRewrites || []).filter(
          (w) => w.userId === me.id && w.sourceType === 'exam' && (w.examId || w.sourceId) === ex.id
        ).length;
        items.push({
          attemptId: myRow.attemptId,
          examId: ex.id,
          examTitle: ex.title,
          courseName: ex.courseName,
          chapterName: ex.chapterName,
          score: myRow.score,
          totalScore: ex.totalScore || 100,
          passed: !!myRow.passed,
          rank,
          durationSec: myRow.durationSec || 0,
          beatPercent,
          totalParticipants: totalP,
          submittedAt: myRow.submittedAt || ex.createdAt,
          endAt: ex.endAt,
          answerReleased: isAnswerAutoReleased(ex),
          wrongCount
        });
      });
      ok(res, { items });
      return true;
    }

    /* 学员端成绩分析报告详情（数据源：leaderboard 成绩 + 真实答卷 attempt；不再使用演示兜底值） */
    m = p.match(/^\/api\/v1\/v2\/student\/reports\/([\w-]+)$/);
    if (m && method === 'GET') {
      const attId = m[1];
      const lbRow = s.leaderboard.find((r) => r.attemptId === attId);
      /* 安全加固（越权修复）：学员只能查看自己的成绩分析报告；排行榜记录不属于当前用户时直接拒绝 */
      const isStaff = hasRole(me, ['teacher', 'admin']);
      if (lbRow && !isStaff && lbRow.userId !== me.id) {
        fail(res, 'FORBIDDEN', '无权查看他人成绩分析报告', 403);
        return true;
      }
      if (!lbRow) {
        /* D-5：没有真实成绩记录时不再编造分数 / 排名 */
        fail(res, 'NOT_FOUND', '暂无该场考试的成绩记录', 404);
        return true;
      }
      const ex = s.boundExams.find((e) => e.id === lbRow.examId);
      if (!ex) {
        fail(res, 'NOT_FOUND', '成绩分析报告不存在', 404);
        return true;
      }
      const released = isAnswerAutoReleased(ex);
      const totalScore = Number(lbRow.score) || 0;
      const examRows = s.leaderboard.filter((r) => r.examId === ex.id).slice().sort((a, b) => b.score - a.score || a.durationSec - b.durationSec);
      const rankIdx = examRows.findIndex((r) => r.attemptId === lbRow.attemptId);
      const myRankNum = rankIdx >= 0 ? rankIdx + 1 : examRows.findIndex((r) => r.userId === lbRow.userId) + 1;
      const totalParticipants = examRows.length;
      const beatPercent = totalParticipants > 1 ? Math.round(((totalParticipants - myRankNum) / (totalParticipants - 1)) * 100) : 100;
      const fullScore = ex.totalScore || 100;
      const passLine = ex.passLine != null ? ex.passLine : Math.round(fullScore * 0.6 * 10) / 10;

      /* 优先取真实答卷（DB.attempts + snapshot）；历史榜单无对应答卷时按题库题面还原，得分按总分比例分摊（仅展示用，不编造作答选项） */
      const realAttempt = (DB && Array.isArray(DB.attempts))
        ? (DB.attempts.find((a) => a.id === lbRow.attemptId)
          || DB.attempts.find((a) => a.examId === ex.id && a.userId === lbRow.userId && a.status === 'graded'))
        : null;
      let details = [];
      if (realAttempt && Array.isArray(realAttempt.details) && realAttempt.details.length) {
        const snaps = Array.isArray(realAttempt.snapshot) ? realAttempt.snapshot : [];
        details = realAttempt.details.map((d) => {
          const snap = snaps.find((x) => x.qid === d.qid) || {};
          return {
            qid: d.qid,
            type: d.type || snap.type,
            stem: snap.stem || '',
            options: Array.isArray(snap.options) ? snap.options : [],
            score: Number(d.score) || 0,
            awarded: Number(d.awarded) || 0,
            myAnswer: d.answer ?? null,
            answer: released ? snap.answer : null,
            analysis: released ? (snap.analysis || '') : '考试结束后可见答案与解析。',
            kpName: snap.kpName || ex.chapterName
          };
        });
      } else {
        const bankQs = loadBankQuestions(ex.bankId);
        const picked = (ex.questionIds && ex.questionIds.length)
          ? ex.questionIds.map((id) => bankQs.find((q) => q.id === id)).filter(Boolean)
          : bankQs.slice(0, 22);
        const fullOf = (q) => (q.type === 'single' ? 4 : q.type === 'multiple' ? 6 : q.type === 'judge' ? 2 : 15);
        const totalFull = picked.reduce((sum, q) => sum + fullOf(q), 0) || 1;
        let remaining = totalScore;
        details = picked.map((q, i) => {
          const full = fullOf(q);
          const isLast = i === picked.length - 1;
          const share = isLast ? remaining : Math.round(((totalScore * full) / totalFull) * 10) / 10;
          const awarded = Math.max(0, Math.min(full, share));
          remaining = Math.round((remaining - awarded) * 10) / 10;
          return {
            qid: q.id,
            type: q.type,
            stem: q.stem,
            options: q.options || [],
            score: full,
            awarded,
            myAnswer: null,
            answer: released ? q.answer : null,
            analysis: released ? q.analysis : '考试结束后可见答案与解析。',
            kpName: q.kpName || ex.chapterName
          };
        });
      }

      const byType = ['single', 'multiple', 'judge', 'essay'].map((t) => {
        const rows = details.filter((d) => d.type === t);
        return {
          type: t,
          label: { single: '单选题', multiple: '多选题', judge: '判断题', essay: '论述题' }[t],
          total: rows.reduce((a, b) => a + b.score, 0),
          awarded: rows.reduce((a, b) => a + b.awarded, 0),
          count: rows.length
        };
      });

      ok(res, {
        attemptId: attId,
        examId: ex.id,
        examTitle: ex.title,
        courseName: ex.courseName,
        chapterName: ex.chapterName,
        status: lbRow.pendingReview ? 'submitted' : 'graded',
        totalScore,
        fullScore,
        passLine,
        rank: myRankNum,
        durationSec: Number(lbRow.durationSec) || 0,
        beatPercent,
        totalParticipants,
        totalPassed: !!lbRow.passed,
        dualPass: !!lbRow.passed,
        level: totalScore >= fullScore * 0.85 ? 'excellent' : totalScore >= passLine ? 'pass' : 'fail',
        submittedAt: lbRow.submittedAt || (realAttempt && realAttempt.submittedAt) || ex.createdAt,
        endAt: ex.endAt,
        answerReleaseAt: ex.endAt,
        answersLocked: !released,
        answerReleased: released,
        byType,
        groups: [
          { id: 'g1', name: ex.chapterName || '核心知识点', rate: Math.min(1, fullScore ? totalScore / fullScore : 0), threshold: 0.6, passed: totalScore >= passLine }
        ],
        details
      });
      return true;
    }

    /* ==================== 管理员端接口 ==================== */
    if (p.startsWith('/api/v1/v2/admin/')) {
      /* 混合包管理员会话（在线令牌为只读服务账号）：按离线登录的管理员身份放行数据同步所需的管理接口 */
      const actorAdmin = !!hybridActor && hybridActor.role === 'admin' && HYBRID_ADMIN_DELEGATE_RE.test(p);
      if (!hasRole(me, ['admin']) && !actorAdmin) {
        fail(res, 'FORBIDDEN', '仅管理员可执行该操作', 403);
        return true;
      }

      /* ==================== 管理员端：创建学员 / 教师账号 ====================
       * 管理员端不另设班级：班级下拉来自现有教学班目录（现有账号归属），不提供新建班级。
       * 学员默认落到「26网安二区」（DEFAULT_STUDENT_CLASS_ID）；教师可挂多个班级。
       */
      if (p === '/api/v1/v2/admin/account-options' && method === 'GET') {
        const classes = classCatalogOf(DB);
        const adminOwn = (me && (me.classId || (Array.isArray(me.classIds) && me.classIds[0]))) || '';
        const defId = classes.some((c) => c.id === DEFAULT_STUDENT_CLASS_ID)
          ? DEFAULT_STUDENT_CLASS_ID
          : (classes.some((c) => c.id === adminOwn) ? adminOwn : (classes[0] ? classes[0].id : ''));
        const defaultClassId = defId;
        ok(res, {
          classes,
          adminClassId: defaultClassId,
          defaultClassId,
          roles: [
            { value: 'student', label: '学员' },
            { value: 'teacher', label: '教师' }
          ],
          passwordPolicy: '选填；留空自动生成 14 位强密码（含大小写字母、数字和符号）'
        });
        return true;
      }

      if (p === '/api/v1/v2/admin/accounts' && method === 'GET') {
        const classes = classCatalogOf(DB);
        /* 全量返回学员 / 教师账号（不再截断前 30 条）：批量导入后 50+ 学员与教师必须都能在管理员端核对；
         * 排序稳定：创建时间倒序 → 账号升序（同批导入 createdAt 相同，避免顺序随机导致教师/学员时有时无） */
        const items = (DB.users || [])
          .filter((u) => u.role === 'student' || u.role === 'teacher')
          .slice()
          .sort(
            (a, b) =>
              String(b.createdAt || '').localeCompare(String(a.createdAt || '')) ||
              String(a.account || '').localeCompare(String(b.account || ''), 'zh-Hans-CN', { numeric: true })
          )
          .map((u) => {
            const ci = classInfoOf(DB, u);
            return {
              id: u.id,
              name: u.name,
              account: u.account,
              role: u.role,
              roleLabel: u.role === 'teacher' ? '教师' : '学员',
              className: ci.className,
              classNames: ci.classNames,
              classId: ci.classId,
              classIds: ci.classIds,
              dept: u.dept || '',
              createdAt: u.createdAt || '',
              createdBy: u.createdBy || ''
            };
          });
        ok(res, { items, classes, total: items.length });
        return true;
      }

      if (p === '/api/v1/v2/admin/accounts' && method === 'POST') {
        const b = await body(req);
        const name = String(b.name || '').trim();
        const account = String(b.account || '').trim();
        const role = b.role === 'teacher' ? 'teacher' : 'student';
        if (!name) {
          fail(res, 'VALIDATION_ERROR', '请填写姓名', 400);
          return true;
        }
        if (name.length > 20) {
          fail(res, 'VALIDATION_ERROR', '姓名不能超过 20 个字符', 400);
          return true;
        }
        if (!account) {
          fail(res, 'VALIDATION_ERROR', '请填写账号', 400);
          return true;
        }
        if (!ACCOUNT_RE.test(account)) {
          fail(res, 'VALIDATION_ERROR', '账号格式不正确：2-32 位，以字母、数字或汉字开头，可含字母、数字、汉字、点、下划线、短横线', 400);
          return true;
        }
        const lowerAccount = account.toLowerCase();
        if ((DB.users || []).some((u) => String(u.account || '').toLowerCase() === lowerAccount)) {
          fail(res, 'CONFLICT', '该账号已存在，请更换账号', 409);
          return true;
        }
        if (role === 'student' && (DB.users || []).some((u) => String(u.studentNo || '') === account)) {
          fail(res, 'CONFLICT', '该学号（账号）已被其他账号占用', 409);
          return true;
        }

        const classes = classCatalogOf(DB);
        const classMap = new Map(classes.map((c) => [c.id, c]));
        const adminOwn = (me && (me.classId || (Array.isArray(me.classIds) && me.classIds[0]))) || '';
        const defaultClassId = classMap.has(DEFAULT_STUDENT_CLASS_ID)
          ? DEFAULT_STUDENT_CLASS_ID
          : (classMap.has(adminOwn) ? adminOwn : (classes[0] ? classes[0].id : ''));
        let studentClass = null;
        let teacherClassIds = [];
        if (role === 'student') {
          const want = String(b.classId || '').trim() || defaultClassId;
          studentClass = classMap.get(want) || null;
          if (!studentClass) {
            fail(res, 'VALIDATION_ERROR', '所选班级不存在，请刷新后重新选择', 400);
            return true;
          }
        } else {
          const raw = Array.isArray(b.classIds) ? b.classIds : (b.classId ? [b.classId] : []);
          teacherClassIds = Array.from(new Set(raw.map((x) => String(x || '').trim()).filter(Boolean)));
          if (!teacherClassIds.length) {
            fail(res, 'VALIDATION_ERROR', '请至少选择一个任教班级', 400);
            return true;
          }
          const bad = teacherClassIds.find((id) => !classMap.has(id));
          if (bad) {
            fail(res, 'VALIDATION_ERROR', '所选班级不存在，请刷新后重新选择', 400);
            return true;
          }
        }

        const rawPassword = String(b.password || '').trim();
        let initialPassword = rawPassword;
        if (rawPassword) {
          const pv = checkPassword(rawPassword);
          if (!pv.ok) {
            const pwdMsg =
              pv.message === '口令过于简单，请更换'
                ? '密码不能以 yj2026 / password / admin / 123456 等简单词开头，请更换更复杂的初始密码'
                : `密码不符合要求：${pv.message || '至少 10 位，且需包含大写字母、小写字母、数字和符号'}（至少 10 位，需同时包含大写字母、小写字母、数字和符号）`;
            fail(res, 'VALIDATION_ERROR', pwdMsg, 400);
            return true;
          }
        } else {
          initialPassword = randomPassword(14);
        }

        const nowIso = new Date().toISOString();
        const actor = (me && `${me.name || me.account || me.id}`) || 'admin';
        const teacherClasses = teacherClassIds.map((id) => classMap.get(id));
        const primaryClass = role === 'student' ? studentClass : teacherClasses[0];
        const avatarColor = ACCOUNT_COLORS[(DB.users || []).length % ACCOUNT_COLORS.length];
        const user = {
          id: makeId('u'),
          account,
          email: '',
          name,
          role,
          roles: [role],
          dept: role === 'student' ? studentClass.dept : '任课教师',
          avatarColor,
          completed: [],
          points: 0,
          studentNo: role === 'student' ? account : null,
          organizationId: (primaryClass && primaryClass.organizationId) || 'org_jw',
          classId: role === 'student' ? studentClass.id : teacherClassIds[0],
          ...(role === 'teacher' ? { classIds: teacherClassIds } : {}),
          permissions: ROLE_PERMISSIONS[role].slice(),
          status: 'active',
          passwordHash: hashPassword(initialPassword),
          passwordAlgo: 'scrypt',
          passwordUpdatedAt: nowIso,
          mustChangePassword: false,
          lastLoginAt: null,
          lastLoginIp: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          createdBy: `user:${(me && me.account) || 'admin'}`,
          updatedBy: `user:${(me && me.account) || 'admin'}`
        };
        DB.users.push(user);

        if (role === 'student') {
          s.studentsMeta = Array.isArray(s.studentsMeta) ? s.studentsMeta : [];
          s.studentsMeta.push({
            userId: user.id,
            realName: name,
            studentNo: account,
            dept: studentClass.dept,
            classId: studentClass.id,
            className: studentClass.name,
            avatarColor
          });
          persist();
        }
        save();
        await cache.del('teacher:overview');
        const classNames = role === 'student' ? [studentClass.name] : teacherClasses.map((c) => c.name);
        audit(actor, 'admin', '创建账号', user.id,
          `${role === 'student' ? '学员' : '教师'} ${name}（${account}）· 班级：${classNames.join('、')}${rawPassword ? '' : ' · 初始密码自动生成'}`);
        publishSync('admin.account', { roles: ['admin'], data: { id: user.id, role, account } });
        ok(res, {
          user: {
            id: user.id,
            name: user.name,
            account: user.account,
            role: user.role,
            roleLabel: role === 'teacher' ? '教师' : '学员',
            classId: user.classId,
            classIds: user.classIds || [],
            className: classNames[0],
            classNames,
            dept: user.dept,
            createdAt: user.createdAt
          },
          initialPassword,
          generatedPassword: !rawPassword
        });
        return true;
      }

      /* 反馈问题 · 管理员端收件箱：列表 / 未读数 / 标记已读 / 回复 */
      if (p === '/api/v1/v2/admin/feedback' && method === 'GET') {
        const items = s.feedback || [];
        ok(res, { unreadCount: items.filter((x) => !x.read).length, items });
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/admin\/feedback\/([\w-]+)\/read$/);
      if (m && method === 'POST') {
        const item = (s.feedback || []).find((x) => x.id === m[1]);
        if (!item) {
          fail(res, 'NOT_FOUND', '反馈记录不存在', 404);
          return true;
        }
        if (!item.read) {
          item.read = true;
          item.readAt = new Date().toISOString();
          persist();
          publishSync('feedback.updated', { roles: ['admin'], data: { id: item.id, read: true, readAt: item.readAt } });
        }
        ok(res, item);
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/admin\/feedback\/([\w-]+)\/reply$/);
      if (m && method === 'POST') {
        const item = (s.feedback || []).find((x) => x.id === m[1]);
        if (!item) {
          fail(res, 'NOT_FOUND', '反馈记录不存在', 404);
          return true;
        }
        const b = await body(req);
        const reply = String(b.reply || '').trim().slice(0, 500);
        if (reply.length < 1) {
          fail(res, 'BAD_REQUEST', '请输入回复内容', 400);
          return true;
        }
        const repliedAt = new Date().toISOString();
        item.reply = reply;
        item.repliedAt = repliedAt;
        item.read = true;
        item.readAt = item.readAt || repliedAt;
        item.replyRead = false;
        persist();
        /* 仅通知提交该反馈的用户；另广播给管理员端同步已读/已回复状态 */
        publishSync('feedback.replied', { userIds: [item.userId], data: item });
        publishSync('feedback.updated', {
          roles: ['admin'],
          data: { id: item.id, read: true, readAt: item.readAt, reply: item.reply, repliedAt: item.repliedAt }
        });
        ok(res, item);
        return true;
      }

      /* 清空模拟数据 */
      if (p === '/api/v1/v2/admin/reset-mock-data' && method === 'POST') {
        s.feedback = [];
        s.plans = [];
        s.banks = [];
        s.boundExams = [];
        s.practiceProgress = {};
        s.wrongRewrites = [];
        s.leaderboard = [];
        s.anomalies = [];
        s.teacherNotices = [];
        if (DB && Array.isArray(DB.exams)) {
          DB.exams = [];
          DB.papers = [];
          save();
        }
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        ok(res, { cleared: true });
        return true;
      }

      /* 上传学习方案压缩包/多格式文件，自动解析划分多周章节与完整真题库 */
      if (p === '/api/v1/v2/admin/plans/upload' && method === 'POST') {
        const b = await body(req);
        if (!b.fileName || !b.base64Content) {
          fail(res, 'BAD_REQUEST', '请上传有效的学习方案压缩包或文件', 400);
          return true;
        }
        let parsed;
        try {
          parsed = parseUploadedPackage({ fileName: b.fileName, base64Content: b.base64Content });
        } catch (e) {
          fail(res, 'BAD_REQUEST', `文件解析失败：${(e && e.message) || '文件格式不正确'}`, 400);
          return true;
        }
        if (!parsed.weeks.length || !parsed.totalQuestions) {
          fail(res, 'BAD_REQUEST', '未能从文件中解析出有效的章节与题目，请检查文件格式与目录结构（如「第01周_章节名/单选题.md」）', 400);
          return true;
        }

        if (b.clearMock) {
          s.courses = [];
          s.plans = [];
          s.banks = [];
          s.boundExams = [];
          s.practiceProgress = {};
          s.wrongRewrites = [];
          s.leaderboard = [];
          s.anomalies = [];
          s.teacherNotices = [];
          if (DB && Array.isArray(DB.exams)) {
            DB.exams = [];
            DB.papers = [];
            save();
          }
        }

        const courseId = b.courseId || 'course_websec';
        const courseName = b.courseName || 'Web 安全';
        const direction = b.direction || '网络安全方向';
        const planId = makeId('plan');
        /* 题号全局唯一：上传题库的题号统一追加方案后缀（如 W01-S001-BE70E4F1），
         * 避免不同方案的 W01-S001 在试卷库 / 主库 DB.questions 中串题（学生开考取到旧题面） */
        const qidSuffix = `-${String(planId).replace(/^plan_/, '').toUpperCase()}`;
        parsed.weeks.forEach((w) => {
          (w.questions || []).forEach((q) => {
            const rawId = String((q && q.id) || '').trim();
            if (rawId && !rawId.endsWith(qidSuffix)) q.id = `${rawId}${qidSuffix}`;
          });
        });
        const planTitle = String(b.title || path.basename(b.fileName, path.extname(b.fileName))).trim();

        const weekSummaries = parsed.weeks.map((w) => {
          const byType = w.questions.reduce((acc, q) => {
            acc[q.type] = (acc[q.type] || 0) + 1;
            return acc;
          }, {});
          return {
            weekKey: w.weekKey,
            weekNo: w.weekNo,
            weekLabel: w.weekLabel,
            chapterName: w.chapterName,
            questionCount: w.questions.length,
            byType
          };
        });

        savePlanPool(planId, parsed.weeks);

        const plan = {
          id: planId,
          title: planTitle,
          courseId,
          courseName,
          direction,
          sourceFile: b.fileName,
          weekCount: parsed.weeks.length,
          totalQuestions: parsed.totalQuestions,
          weeks: weekSummaries,
          chapters: weekSummaries.map((w) => `${w.weekLabel} · ${w.chapterName}`),
          createdAt: new Date().toISOString(),
          status: 'active'
        };
        s.plans.unshift(plan);

        let courseObj = s.courses.find((c) => c.id === courseId);
        if (!courseObj) {
          courseObj = { id: courseId, name: courseName, category: direction, chapters: [] };
          s.courses.push(courseObj);
        }

        const createdBanks = [];
        if (b.autoCreateBanks !== false) {
          parsed.weeks.forEach((w) => {
            const bankId = `bank_${planId}_${w.weekKey.toLowerCase()}`;
            const chId = `ch_${planId}_${w.weekKey.toLowerCase()}`;
            saveBankQuestions(bankId, w.questions);
            const bankMeta = {
              id: bankId,
              planId,
              courseId,
              courseName,
              chapterId: chId,
              weekKey: w.weekKey,
              weekLabel: w.weekLabel,
              chapterName: w.chapterName,
              title: `${w.weekLabel} · ${w.chapterName}题库`,
              weeklySchedule: '周一发放刷题 · 周五 20 分钟周考',
              published: true,
              releasedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              questionCount: w.questions.length
            };
            courseObj.chapters.push({ id: chId, name: `${w.weekLabel} ${w.chapterName}`, bankId });
            createdBanks.push(bankMeta);
          });
          /* 本次上传生成的章节题库按周次顺序置顶，上传完成后在「章节题库」列表中直接可见 */
          if (createdBanks.length) s.banks.unshift(...createdBanks);
        }

        if (b.seedActivity && createdBanks.length > 0) {
          seedActivityFromRealBanks(s, DB, save);
        }

        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');

        ok(res, {
          plan,
          createdBankCount: createdBanks.length,
          totalQuestions: parsed.totalQuestions,
          weeks: weekSummaries
        });
        return true;
      }

      /* 精细化按学习方案 + 选定周次/章节生成题库 */
      if (p === '/api/v1/v2/admin/ai-generate-bank' && method === 'POST') {
        const b = await body(req);
        const plan = s.plans.find((x) => x.id === b.planId);
        if (!plan) {
          fail(res, 'NOT_FOUND', '请先选择有效的学习方案', 404);
          return true;
        }
        const poolWeeks = loadPlanPool(plan.id);
        const wantedKeys = Array.isArray(b.weekKeys) && b.weekKeys.length
          ? b.weekKeys
          : b.weekKey
            ? [b.weekKey]
            : poolWeeks.slice(0, 1).map((w) => w.weekKey);

        let courseObj = s.courses.find((c) => c.id === plan.courseId);
        if (!courseObj) {
          courseObj = { id: plan.courseId, name: plan.courseName, category: plan.direction, chapters: [] };
          s.courses.push(courseObj);
        }

        const generated = [];
        wantedKeys.forEach((wk) => {
          const w = poolWeeks.find((x) => x.weekKey === wk);
          if (!w) return;
          const exist = s.banks.find((x) => x.planId === plan.id && x.weekKey === wk);
          const bankId = exist ? exist.id : `bank_${plan.id}_${wk.toLowerCase()}_${crypto.randomBytes(2).toString('hex')}`;
          const chId = exist ? exist.chapterId : `ch_${plan.id}_${wk.toLowerCase()}`;
          saveBankQuestions(bankId, w.questions);
          const meta = {
            id: bankId,
            planId: plan.id,
            courseId: plan.courseId,
            courseName: plan.courseName,
            chapterId: chId,
            weekKey: w.weekKey,
            weekLabel: w.weekLabel,
            chapterName: w.chapterName,
            title: b.title && wantedKeys.length === 1 ? String(b.title).trim() : `${w.weekLabel} · ${w.chapterName}题库`,
            weeklySchedule: '周一发放刷题 · 周五 20 分钟周考',
            published: true,
            releasedAt: new Date().toISOString(),
            questionCount: w.questions.length
          };
          if (exist) Object.assign(exist, meta);
          else {
            s.banks.unshift(meta);
            if (!courseObj.chapters.some((c) => c.bankId === bankId)) {
              courseObj.chapters.push({ id: chId, name: `${w.weekLabel} ${w.chapterName}`, bankId });
            }
          }
          generated.push(meta);
        });

        persist();
        await cache.del('teacher:overview');
        ok(res, { generated, count: generated.length, totalQuestions: generated.reduce((a, x) => a + x.questionCount, 0) });
        return true;
      }

      /* 题库预览（按题型筛选 + 分页，含完整答案与解析） */
      m = p.match(/^\/api\/v1\/v2\/admin\/banks\/([\w-]+)\/preview$/);
      if (m && method === 'GET') {
        const bank = s.banks.find((b) => b.id === m[1]);
        if (!bank) {
          fail(res, 'NOT_FOUND', '题库不存在', 404);
          return true;
        }
        const typeFilter = url.searchParams.get('type') || '';
        const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
        const pageSize = Math.min(50, Math.max(5, Number(url.searchParams.get('pageSize')) || 20));
        const allQs = loadBankQuestions(bank.id);
        const byType = allQs.reduce((acc, q) => {
          acc[q.type] = (acc[q.type] || 0) + 1;
          return acc;
        }, {});
        const filtered = typeFilter ? allQs.filter((q) => q.type === typeFilter) : allQs;
        ok(res, {
          bank,
          byType,
          total: filtered.length,
          page,
          pageSize,
          items: filtered.slice((page - 1) * pageSize, page * pageSize)
        });
        return true;
      }

      /* 题目难度 AI 评估：管理端选中题库后自动触发；服务端用自带 Key 调 DeepSeek 给每题打 1–5 分，按内容哈希缓存 */
      if (p === '/api/v1/v2/admin/ai/difficulty' && method === 'POST') {
        const b = await body(req);
        const bank = s.banks.find((x) => x.id === b.bankId);
        if (!bank) {
          fail(res, 'NOT_FOUND', '绑定的题库不存在', 404);
          return true;
        }
        const allQs = loadBankQuestions(bank.id);
        if (!allQs.length) {
          fail(res, 'BUSINESS_ERROR', '题库暂无可评估的题目');
          return true;
        }
        const types = normalizeDiffTypes(b.types || DIFF_OBJECTIVE_TYPES);
        const scope = b.scope === 'selected' ? 'selected' : 'pool';
        let pool = allQs;
        if (scope === 'selected' && Array.isArray(b.questionIds) && b.questionIds.length) {
          const wanted = new Set(b.questionIds.map(String));
          pool = allQs.filter((q) => wanted.has(String(q.id)));
        }
        const availableByType = countQuestionTypes(allQs);
        /* 限流 + 同参去重：管理端多处触发或重复点击不重复打 Key */
        const userKey = (req.user && (req.user.id || req.user.account)) || 'admin';
        const dedupKey = `${bank.id}|${scope}|${types.join(',')}|${b.force ? 'f' : 'c'}`;
        if (aiDiffInflight.has(dedupKey)) {
          ok(res, await aiDiffInflight.get(dedupKey));
          return true;
        }
        if (!aiDifficulty.config.available && !b.force) {
          /* 无 Key 时仍返回缓存分（若有），让组卷可用历史评分 */
          const cached = aiDifficulty.getScores(pool.map((q) => q.id));
          ok(res, {
            bankId: bank.id,
            model: aiDifficulty.config.model,
            aiAvailable: false,
            fallbackReason: 'no_api_key',
            cache: { total: pool.length, hit: Object.keys(cached).length, miss: pool.length - Object.keys(cached).length, aiScored: 0, failed: pool.length - Object.keys(cached).length },
            usage: { prompt_tokens: 0, completion_tokens: 0 },
            byType: {},
            items: pool.map((q) => ({ id: String(q.id), type: String(q.type || ''), difficulty: cached[q.id] == null ? 3 : cached[q.id], source: cached[q.id] == null ? 'fallback' : 'cache' })),
            scores: cached
          });
          return true;
        }
        let permitted = true;
        if (!b.force) permitted = allowAiDifficultyCall(userKey);
        const task = (async () => {
          const result = await aiDifficulty.evaluate({
            bankId: bank.id,
            pool,
            types,
            availableByType,
            force: Boolean(b.force)
          });
          const scores = {};
          for (const it of result.items) {
            if (it.source === 'ai' || it.source === 'cache') scores[it.id] = it.difficulty;
          }
          return { ...result, scores, rateLimited: !permitted };
        })();
        aiDiffInflight.set(dedupKey, task);
        try {
          const result = await task;
          if (permitted && typeof audit === 'function') {
            audit(me && (me.name || me.account || me.id) || 'admin', 'admin', 'AI 难度评估', bank.id, `题库 ${bank.title || bank.id} 难度评估：${types.join('/')} · ${result.model || '-'} · AI 评分 ${(result.cache && result.cache.aiScored) || 0} 题`);
          }
          ok(res, result);
        } finally {
          aiDiffInflight.delete(dedupKey);
        }
        return true;
      }

      /* 考卷预览（完整 22 题、分值、参考答案与自动下发时间） */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/([\w-]+)\/preview$/);
      if (m && method === 'GET') {
        const ex = s.boundExams.find((e) => e.id === m[1]);
        if (!ex) {
          fail(res, 'NOT_FOUND', '考卷不存在', 404);
          return true;
        }
        const bankQs = loadBankQuestions(ex.bankId);
        const items = (ex.questionIds && ex.questionIds.length)
          ? ex.questionIds.map((id) => bankQs.find((q) => q.id === id)).filter(Boolean)
          : bankQs.slice(0, 22);
        ok(res, {
          exam: { ...ex, answerReleased: isAnswerAutoReleased(ex) },
          items: items.map((q, idx) => ({
            no: idx + 1,
            score: scoreOfQuestion(q, ex.unitScores, ex.questionDifficulty),
            ...q
          }))
        });
        return true;
      }

      /* 标准周考 · 第一步：生成试卷草稿（只返回 22 题排布，不落库、不发布，供管理员查看与调整题序） */
      if (p === '/api/v1/v2/admin/exams/draft' && method === 'POST') {
        const b = await body(req);
        const bank = s.banks.find((x) => x.id === b.bankId);
        if (!bank) {
          fail(res, 'NOT_FOUND', '绑定的题库不存在', 404);
          return true;
        }
        const allQs = loadBankQuestions(bank.id);
        if (!allQs.length) {
          fail(res, 'BUSINESS_ERROR', '题库暂无可用试题，无法生成试卷');
          return true;
        }
        const composed = composeStandardPaper(allQs, s.wrongRewrites, bank.id, b.counts, b.totalScore, undefined, b.aiScores);
        if (composed.error) {
          fail(res, 'BUSINESS_ERROR', composed.error);
          return true;
        }
        const { picked, expected, available, totalScore, unitScores, questionDifficulty, wrongFreq, wrongBookPickedCount, difficultySource, aiScored } = composed;
        if (!picked.length) {
          fail(res, 'BUSINESS_ERROR', '题库题型不满足标准周考结构，无法生成试卷');
          return true;
        }
        ok(res, {
          bankId: bank.id,
          bankTitle: bank.title,
          title: String(b.title || `${bank.weekLabel || ''} ${bank.chapterName || ''} · 周五 20 分钟周考`).trim(),
          duration: 20,
          totalScore,
          questionOrder: 'default',
          items: picked.map((q, idx) => ({
            no: idx + 1,
            id: q.id,
            type: q.type,
            difficulty: questionDifficulty[String(q.id)] || '',
            stem: q.stem,
            options: q.options || [],
            answer: q.answer,
            analysis: q.analysis || '',
            score: scoreOfQuestion(q, unitScores, questionDifficulty),
            wrongCount: wrongFreq.get(q.id) || 0
          })),
          availableByType: available,
          composition: {
            single: expected.single,
            multiple: expected.multiple,
            judge: expected.judge,
            essay: expected.essay,
            totalQuestions: picked.length,
            totalScore,
            duration: 20,
            wrongBookPickedCount,
            bankId: bank.id,
            bankTitle: bank.title,
            unitScores,
            difficultySource,
            aiScored
          }
        });
        return true;
      }

      /* 标准周考 · 第二步：确认发布（按管理员提交的 questionIds 顺序固定试卷题序，开考不再二次打乱） */
      if (p === '/api/v1/v2/admin/exams/publish' && method === 'POST') {
        const b = await body(req);
        const schedule = parseExamSchedule(b.startAt, b.endAt);
        if (schedule.error) {
          fail(res, 'VALIDATION_ERROR', schedule.error, 400);
          return true;
        }
        const bank = s.banks.find((x) => x.id === b.bankId);
        if (!bank) {
          fail(res, 'NOT_FOUND', '绑定的题库不存在', 404);
          return true;
        }
        const allQs = loadBankQuestions(bank.id);
        const ids = Array.isArray(b.questionIds) ? b.questionIds.map((x) => String(x)) : [];
        if (!ids.length) {
          fail(res, 'BUSINESS_ERROR', '缺少试卷题目排布，请先生成试卷');
          return true;
        }
        if (new Set(ids).size !== ids.length) {
          fail(res, 'BUSINESS_ERROR', '试卷题目存在重复，请重新生成试卷');
          return true;
        }
        const byId = new Map(allQs.map((q) => [q.id, q]));
        const ordered = ids.map((id) => byId.get(id));
        if (ordered.some((q) => !q)) {
          fail(res, 'BUSINESS_ERROR', '试卷包含不属于该题库的题目，请重新生成试卷');
          return true;
        }
        if (ordered.length > MAX_PAPER_TOTAL_QUESTIONS) {
          fail(res, 'BUSINESS_ERROR', `试卷总题量不能超过 ${MAX_PAPER_TOTAL_QUESTIONS} 道`);
          return true;
        }
        /* 整卷题型顺序必须固定为 单选 → 多选 → 判断 → 论述（同题型内部顺序可由管理员自由调整） */
        let lastRank = -1;
        for (const q of ordered) {
          const rank = PAPER_TYPE_RANK[q.type];
          if (rank == null) {
            fail(res, 'BUSINESS_ERROR', '试卷包含未知题型，请重新生成试卷');
            return true;
          }
          if (rank < lastRank) {
            fail(res, 'BUSINESS_ERROR', '试卷题型顺序必须为 单选 → 多选 → 判断 → 论述，请重新调整题序');
            return true;
          }
          lastRank = rank;
        }
        const actualByType = countQuestionTypes(ordered);
        /* 按最终题量 + 确认总分规划各题型统一单题分值；难度标签仅用于展示（AI 评分优先，复杂度兜底） */
        const publishAiScores = b.aiScores && typeof b.aiScores === 'object' && Object.keys(b.aiScores).length
          ? b.aiScores
          : aiDifficulty.getScores(allQs.map((q) => q.id));
        const classified = classifyByDifficulty(allQs, publishAiScores);
        const questionDifficulty = {};
        for (const q of ordered) {
          questionDifficulty[String(q.id)] = classified.map.get(String(q.id)) || 'medium';
        }
        const scorePlan = allocatePaperScoreTable(actualByType, b.totalScore);
        if (scorePlan.error) {
          fail(res, 'BUSINESS_ERROR', scorePlan.error);
          return true;
        }
        const unitScores = scorePlan.unitScores;
        const totalScore = ordered.reduce((sum, q) => sum + scoreOfQuestion(q, unitScores), 0);
        const wrongFreq = wrongFreqMapOf(s.wrongRewrites, bank.id);
        const wrongBookPickedCount = ordered.filter((q) => (wrongFreq.get(q.id) || 0) > 0).length;
        const examMeta = buildV2ExamMeta({
          bank,
          title: b.title,
          orderedQuestions: ordered,
          wrongBookPickedCount,
          startAt: schedule.startAt,
          endAt: schedule.endAt,
          unitScores,
          questionDifficulty
        });
        s.boundExams.unshift(examMeta);
        syncExamToMainDb(DB, save, examMeta, ordered);
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        publishSync('exam.published', {
          roles: ['student', 'teacher', 'admin'],
          data: {
            examId: examMeta.id,
            title: examMeta.title,
            bankId: examMeta.bankId,
            bankTitle: examMeta.bankTitle,
            questionCount: ordered.length,
            customOrder: true,
            startAt: examMeta.startAt,
            endAt: examMeta.endAt,
            publishedAt: examMeta.createdAt
          }
        });
        ok(res, {
          exam: { ...examMeta, answerReleased: isAnswerAutoReleased(examMeta) },
          composition: {
            single: actualByType.single,
            multiple: actualByType.multiple,
            judge: actualByType.judge,
            essay: actualByType.essay,
            totalQuestions: ordered.length,
            totalScore,
            duration: 20,
            wrongBookPickedCount,
            bankId: bank.id,
            bankTitle: bank.title,
            unitScores
          }
        });
        return true;
      }

      /* 试卷库 · 列表：默认只返回正常试卷（待发布 / 已发布），已归档需显式 ?status=archived 查询；已删除永不返回 */
      if (p === '/api/v1/v2/admin/exams/library' && method === 'GET') {
        const statusFilter = String(url.searchParams.get('status') || 'active').trim();
        const active = (s.paperLibrary || []).filter((x) => !isPaperLibraryDeleted(x));
        const picked =
          statusFilter === 'all'
            ? active
            : statusFilter === 'archived'
              ? active.filter((x) => x.status === 'archived')
              : statusFilter === 'draft' || statusFilter === 'published'
                ? active.filter((x) => (x.status || 'draft') === statusFilter)
                : active.filter((x) => x.status !== 'archived');
        const items = picked.map((entry) => {
          const sum = paperLibrarySummary(entry);
          /* 兼容本功能上线前已发布的试卷：试卷条目未存时间时回填关联考试的开放时间 */
          if ((!sum.startAt || !sum.endAt) && entry.publishedExamId) {
            const exam = s.boundExams.find((e) => e.id === entry.publishedExamId);
            if (exam) {
              if (!sum.startAt) sum.startAt = exam.startAt || '';
              if (!sum.endAt) sum.endAt = exam.endAt || '';
            }
          }
          return sum;
        });
        ok(res, {
          items,
          total: items.length,
          draftCount: active.filter((x) => (x.status || 'draft') === 'draft').length,
          publishedCount: active.filter((x) => x.status === 'published').length,
          archivedCount: active.filter((x) => x.status === 'archived').length
        });
        return true;
      }

      /* 试卷库 · 移交入库：把「生成试卷」产出的排布固定保存到试卷库（不发布，学生端不可见） */
      if (p === '/api/v1/v2/admin/exams/library' && method === 'POST') {
        const b = await body(req);
        const bank = s.banks.find((x) => x.id === b.bankId);
        if (!bank) {
          fail(res, 'NOT_FOUND', '绑定的题库不存在', 404);
          return true;
        }
        const allQs = loadBankQuestions(bank.id);
        const checked = validatePaperQuestionIds(allQs, b.questionIds);
        if (checked.error) {
          fail(res, 'BUSINESS_ERROR', checked.error);
          return true;
        }
        const ordered = checked.ordered;
        const plan = planPaperScoring(s, bank, allQs, ordered, b.totalScore, b.aiScores);
        if (plan.error) {
          fail(res, 'BUSINESS_ERROR', plan.error);
          return true;
        }
        if (!Array.isArray(s.paperLibrary)) s.paperLibrary = [];
        const entry = {
          id: makeId('pl'),
          title: String(b.title || `${bank.weekLabel || ''} ${bank.chapterName || ''} · 周五 20 分钟周考`).trim(),
          bankId: bank.id,
          bankTitle: bank.title,
          courseId: bank.courseId || '',
          courseName: bank.courseName || '',
          chapterId: bank.chapterId || '',
          chapterName: bank.chapterName || '',
          questionIds: ordered.map((q) => q.id),
          questionCount: ordered.length,
          totalScore: plan.totalScore,
          duration: 20,
          unitScores: plan.unitScores,
          questionDifficulty: plan.questionDifficulty,
          composition: {
            single: plan.actualByType.single,
            multiple: plan.actualByType.multiple,
            judge: plan.actualByType.judge,
            essay: plan.actualByType.essay,
            totalQuestions: ordered.length,
            totalScore: plan.totalScore,
            duration: 20,
            wrongBookPickedCount: plan.wrongBookPickedCount,
            bankId: bank.id,
            bankTitle: bank.title,
            unitScores: plan.unitScores
          },
          status: 'draft',
          createdAt: new Date().toISOString(),
          publishedAt: '',
          publishedExamId: '',
          publishedExamTitle: ''
        };
        s.paperLibrary.unshift(entry);
        persist();
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '试卷移交试卷库', entry.id, `试卷《${entry.title}》已移交试卷库：${entry.questionCount} 题 / ${entry.totalScore} 分（待发布）`);
        }
        ok(res, { item: paperLibrarySummary(entry) });
        return true;
      }

      /* 试卷库 · 预览：返回完整题序、选项、参考答案、解析与分值 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)$/);
      if (m && method === 'GET') {
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        ok(res, {
          paper: { ...paperLibrarySummary(entry), items: paperLibraryItems(s, entry) },
          composition: entry.composition || {}
        });
        return true;
      }

      /* 试卷库 · 发布试卷：正式生成考试并同步三端，学生端大厅/考试详情即可收到 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)\/publish$/);
      if (m && method === 'POST') {
        const b = await body(req);
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        if (entry.status === 'archived') {
          fail(res, 'BUSINESS_ERROR', '该试卷已归档，请先撤回归档后再发布');
          return true;
        }
        if (entry.status === 'published') {
          fail(res, 'BUSINESS_ERROR', '该试卷已发布，无需重复发布');
          return true;
        }
        /* 管理员在发布时设置的考试时间窗：起始时间 startAt / 截止时间 endAt */
        const schedule = parseExamSchedule(b.startAt, b.endAt);
        if (schedule.error) {
          fail(res, 'VALIDATION_ERROR', schedule.error, 400);
          return true;
        }
        const bank = s.banks.find((x) => x.id === entry.bankId);
        if (!bank) {
          fail(res, 'NOT_FOUND', '来源题库不存在，无法发布该试卷', 404);
          return true;
        }
        const allQs = loadBankQuestions(bank.id);
        const checked = validatePaperQuestionIds(allQs, entry.questionIds);
        if (checked.error) {
          fail(res, 'BUSINESS_ERROR', checked.error);
          return true;
        }
        const ordered = checked.ordered;
        const plan = planPaperScoring(s, bank, allQs, ordered, entry.totalScore, b.aiScores);
        if (plan.error) {
          fail(res, 'BUSINESS_ERROR', plan.error);
          return true;
        }
        const examMeta = buildV2ExamMeta({
          bank,
          title: String(b.title || entry.title || '').trim() || entry.title,
          orderedQuestions: ordered,
          wrongBookPickedCount: plan.wrongBookPickedCount,
          startAt: schedule.startAt,
          endAt: schedule.endAt,
          unitScores: plan.unitScores,
          questionDifficulty: plan.questionDifficulty
        });
        s.boundExams.unshift(examMeta);
        syncExamToMainDb(DB, save, examMeta, ordered);
        entry.status = 'published';
        entry.publishedAt = examMeta.createdAt;
        entry.publishedExamId = examMeta.id;
        entry.publishedExamTitle = examMeta.title;
        entry.startAt = schedule.startAt;
        entry.endAt = schedule.endAt;
        entry.totalScore = plan.totalScore;
        entry.unitScores = plan.unitScores;
        entry.questionDifficulty = plan.questionDifficulty;
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        publishSync('exam.published', {
          roles: ['student', 'teacher', 'admin'],
          data: {
            examId: examMeta.id,
            title: examMeta.title,
            bankId: examMeta.bankId,
            bankTitle: examMeta.bankTitle,
            questionCount: ordered.length,
            customOrder: true,
            fromPaperLibrary: true,
            startAt: examMeta.startAt,
            endAt: examMeta.endAt,
            publishedAt: examMeta.createdAt
          }
        });
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '试卷库发布试卷', examMeta.id, `试卷《${examMeta.title}》从试卷库发布：${ordered.length} 题 / ${plan.totalScore} 分（来源 ${entry.id}，考试时间 ${schedule.startAt} ~ ${schedule.endAt}）`);
        }
        ok(res, {
          item: paperLibrarySummary(entry),
          exam: { ...examMeta, answerReleased: isAnswerAutoReleased(examMeta) },
          composition: {
            single: plan.actualByType.single,
            multiple: plan.actualByType.multiple,
            judge: plan.actualByType.judge,
            essay: plan.actualByType.essay,
            totalQuestions: ordered.length,
            totalScore: plan.totalScore,
            duration: 20,
            wrongBookPickedCount: plan.wrongBookPickedCount,
            bankId: bank.id,
            bankTitle: bank.title,
            unitScores: plan.unitScores
          }
        });
        return true;
      }

      /* 试卷库 · 调整已发布试卷的考试时间（起始 / 截止）：同步更新学生端大厅、考试详情与进行中答卷截止 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)\/schedule$/);
      if (m && method === 'PATCH') {
        const b = await body(req);
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        if (entry.status !== 'published' || !entry.publishedExamId) {
          fail(res, 'BUSINESS_ERROR', '仅已发布的试卷可以调整考试时间');
          return true;
        }
        if (!b.startAt || !b.endAt) {
          fail(res, 'VALIDATION_ERROR', '请设置考试开始时间和截止时间', 400);
          return true;
        }
        const schedule = parseExamSchedule(b.startAt, b.endAt);
        if (schedule.error) {
          fail(res, 'VALIDATION_ERROR', schedule.error, 400);
          return true;
        }
        const examId = entry.publishedExamId;
        entry.startAt = schedule.startAt;
        entry.endAt = schedule.endAt;
        const boundExam = s.boundExams.find((e) => e.id === examId);
        if (boundExam) {
          boundExam.startAt = schedule.startAt;
          boundExam.endAt = schedule.endAt;
          boundExam.updatedAt = new Date().toISOString();
        }
        /* 同步主库 DB.exams：学生端大厅 / 考试详情 / 开考闸门读取该处时间 */
        const mainExam = DB && Array.isArray(DB.exams) ? DB.exams.find((e) => e.id === examId) : null;
        if (mainExam) {
          mainExam.startAt = schedule.startAt;
          mainExam.endAt = schedule.endAt;
          mainExam.updatedAt = new Date().toISOString();
          if (me && me.id) mainExam.updatedBy = me.id;
        }
        /* 进行中的答卷：截止 = min(开考 + 考试时长, 场次截止)，按新场次截止重算，保证与管理员设置同步 */
        let adjustedAttempts = 0;
        if (DB && Array.isArray(DB.attempts)) {
          const durationMin = Number((boundExam && boundExam.duration) || (mainExam && mainExam.duration) || 20) || 20;
          DB.attempts.forEach((a) => {
            if (!a || a.examId !== examId || a.status !== 'answering') return;
            const startMs = new Date(a.startedAt || a.createdAt || Date.now()).getTime();
            const durEndMs = Number.isFinite(startMs) ? startMs + durationMin * 60000 : schedule.endMs;
            a.deadlineAt = new Date(Math.min(durEndMs, schedule.endMs)).toISOString();
            adjustedAttempts += 1;
          });
        }
        if (typeof save === 'function') save();
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        publishSync('exam.status', {
          roles: ['student', 'teacher', 'admin'],
          data: {
            examId,
            title: entry.publishedExamTitle || entry.title,
            status: 'published',
            startAt: schedule.startAt,
            endAt: schedule.endAt,
            scheduleUpdated: true,
            fromPaperLibrary: true,
            updatedAt: new Date().toISOString()
          }
        });
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '调整考试时间', examId, `试卷《${entry.title}》考试时间调整为 ${schedule.startAt} ~ ${schedule.endAt}（进行中答卷 ${adjustedAttempts} 份已同步截止时间）`);
        }
        ok(res, {
          item: paperLibrarySummary(entry),
          exam: { id: examId, startAt: schedule.startAt, endAt: schedule.endAt, adjustedAttempts }
        });
        return true;
      }

      /* 试卷库 · 撤回发布：无答卷时把试卷从学生端/教师端撤下并退回「待发布」，可修改后重新发布 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)\/withdraw$/);
      if (m && method === 'POST') {
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        if (entry.status === 'archived') {
          fail(res, 'BUSINESS_ERROR', '该试卷已归档，请先撤回归档后再重新发布');
          return true;
        }
        if (entry.status !== 'published') {
          fail(res, 'BUSINESS_ERROR', '该试卷尚未发布，无需撤回');
          return true;
        }
        const attempts = libraryPaperAttemptCount(DB, entry);
        if (attempts > 0) {
          fail(res, 'BUSINESS_ERROR', `该试卷已有 ${attempts} 份答卷，不能撤回，请改为归档（保留成绩）`);
          return true;
        }
        const ts = new Date().toISOString();
        const retracted = retractLibraryExam(DB, s, entry);
        entry.status = 'draft';
        entry.publishedAt = '';
        entry.publishedExamId = '';
        entry.publishedExamTitle = '';
        entry.withdrawnAt = ts;
        if (typeof save === 'function') save();
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        if (retracted.examId) {
          publishSync('exam.status', {
            roles: ['student', 'teacher', 'admin'],
            data: {
              examId: retracted.examId,
              title: retracted.title,
              status: 'withdrawn',
              fromPaperLibrary: true,
              updatedAt: ts
            }
          });
        }
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '撤回试卷', entry.id, `试卷《${entry.title}》已撤回发布，退回待发布（原考试 ${retracted.examId || '—'} 已从考试大厅撤下）`);
        }
        ok(res, { item: paperLibrarySummary(entry) });
        return true;
      }

      /* 试卷库 · 归档：从正常列表移入已归档；已发布试卷同时从学生端大厅下架，历史成绩与答卷保留 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)\/archive$/);
      if (m && method === 'POST') {
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        if (entry.status === 'archived') {
          fail(res, 'BUSINESS_ERROR', '该试卷已归档，无需重复归档');
          return true;
        }
        const ts = new Date().toISOString();
        const fromStatus = entry.status || 'draft';
        let examArchived = false;
        if (entry.publishedExamId && DB && Array.isArray(DB.exams)) {
          const exam = DB.exams.find((e) => e.id === entry.publishedExamId);
          if (exam && exam.status !== 'archived') {
            exam.status = 'archived';
            exam.updatedAt = ts;
            if (me && me.id) exam.updatedBy = me.id;
            examArchived = true;
          }
        }
        entry.archivedAt = ts;
        entry.archivedFrom = fromStatus;
        entry.status = 'archived';
        if (examArchived && typeof save === 'function') save();
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        if (examArchived) {
          publishSync('exam.status', {
            roles: ['student', 'teacher', 'admin'],
            data: {
              examId: entry.publishedExamId,
              title: entry.publishedExamTitle || entry.title,
              status: 'archived',
              fromPaperLibrary: true,
              updatedAt: ts
            }
          });
        }
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '归档试卷', entry.id, `试卷《${entry.title}》已归档（归档前状态：${fromStatus}）${examArchived ? '，关联考试已从学生端大厅下架' : ''}`);
        }
        ok(res, { item: paperLibrarySummary(entry) });
        return true;
      }

      /* 试卷库 · 撤回归档：把已归档试卷恢复到「待发布」，重新出现在正常试卷库列表，可再次发布 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)\/restore$/);
      if (m && method === 'POST') {
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        if (entry.status !== 'archived') {
          fail(res, 'BUSINESS_ERROR', '该试卷未归档，无需撤回归档');
          return true;
        }
        entry.status = 'draft';
        entry.archivedAt = '';
        entry.archivedFrom = '';
        /* 归档时关联考试已下架；恢复后作为待发布试卷重新发布会生成新的考试，避免复用已下架场次 */
        entry.publishedAt = '';
        entry.publishedExamId = '';
        entry.publishedExamTitle = '';
        persist();
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '撤回归档', entry.id, `试卷《${entry.title}》已撤回归档，恢复为待发布`);
        }
        ok(res, { item: paperLibrarySummary(entry) });
        return true;
      }

      /* 试卷库 · 删除（软删除）：从正常列表与详情中移除；已有答卷的试卷不允许删除，需归档保留成绩 */
      m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)$/);
      if (m && method === 'DELETE') {
        const entry = (s.paperLibrary || []).find((x) => x.id === m[1]);
        if (isPaperLibraryDeleted(entry)) {
          fail(res, 'NOT_FOUND', '试卷不存在或已删除', 404);
          return true;
        }
        const attempts = libraryPaperAttemptCount(DB, entry);
        if (attempts > 0) {
          fail(res, 'BUSINESS_ERROR', `该试卷已有 ${attempts} 份答卷，不能删除，请使用归档保留成绩`);
          return true;
        }
        const ts = new Date().toISOString();
        const fromStatus = entry.status || 'draft';
        let retracted = { examId: '', title: '' };
        if (entry.publishedExamId) retracted = retractLibraryExam(DB, s, entry);
        entry.status = 'deleted';
        entry.deleted = true;
        entry.deletedAt = ts;
        entry.deletedFrom = fromStatus;
        entry.deletedBy = (me && me.id) || '';
        if (retracted.examId && typeof save === 'function') save();
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        if (retracted.examId) {
          publishSync('exam.status', {
            roles: ['student', 'teacher', 'admin'],
            data: {
              examId: retracted.examId,
              title: retracted.title,
              status: 'withdrawn',
              fromPaperLibrary: true,
              deleted: true,
              updatedAt: ts
            }
          });
        }
        if (typeof audit === 'function') {
          audit((me && (me.name || me.account || me.id)) || 'admin', 'admin', '删除试卷', entry.id, `试卷《${entry.title}》已删除（删除前状态：${fromStatus}）${retracted.examId ? `，关联考试 ${retracted.examId} 已撤下` : ''}`);
        }
        ok(res, { id: entry.id, deleted: true });
        return true;
      }

      /* 兼容旧版客户端：直接按默认题序（单选→多选→判断→论述）组卷并发布，不再按学员自动打乱 */
      if (p === '/api/v1/v2/admin/ai-compose-exam' && method === 'POST') {
        const b = await body(req);
        const schedule = parseExamSchedule(b.startAt, b.endAt);
        if (schedule.error) {
          fail(res, 'VALIDATION_ERROR', schedule.error, 400);
          return true;
        }
        const bank = s.banks.find((x) => x.id === b.bankId);
        if (!bank) {
          fail(res, 'NOT_FOUND', '绑定的题库不存在', 404);
          return true;
        }
        const allQs = loadBankQuestions(bank.id);
        const composed = composeStandardPaper(allQs, s.wrongRewrites, bank.id, b.counts, b.totalScore, undefined, b.aiScores);
        if (composed.error) {
          fail(res, 'BUSINESS_ERROR', composed.error);
          return true;
        }
        const { picked, expected, totalScore: pickedTotalScore, unitScores, questionDifficulty, wrongBookPickedCount } = composed;
        if (!picked.length) {
          fail(res, 'BUSINESS_ERROR', '题库题型不满足标准周考结构，无法生成试卷');
          return true;
        }
        const examMeta = buildV2ExamMeta({
          bank,
          title: b.title,
          orderedQuestions: picked,
          wrongBookPickedCount,
          startAt: schedule.startAt,
          endAt: schedule.endAt,
          unitScores,
          questionDifficulty
        });
        s.boundExams.unshift(examMeta);
        syncExamToMainDb(DB, save, examMeta, picked);
        persist();
        await cache.delPrefix('leaderboard:');
        await cache.del('teacher:overview');
        publishSync('exam.published', {
          roles: ['student', 'teacher', 'admin'],
          data: {
            examId: examMeta.id,
            title: examMeta.title,
            bankId: examMeta.bankId,
            bankTitle: examMeta.bankTitle,
            questionCount: picked.length,
            customOrder: false,
            startAt: examMeta.startAt,
            endAt: examMeta.endAt,
            publishedAt: examMeta.createdAt
          }
        });
        ok(res, {
          exam: { ...examMeta, answerReleased: isAnswerAutoReleased(examMeta) },
          composition: {
            single: expected.single,
            multiple: expected.multiple,
            judge: expected.judge,
            essay: expected.essay,
            totalQuestions: picked.length,
            totalScore: pickedTotalScore,
            duration: 20,
            wrongBookPickedCount,
            bankId: bank.id,
            bankTitle: bank.title,
            unitScores
          }
        });
        return true;
      }

      if (p === '/api/v1/v2/admin/publish-hub' && method === 'GET') {
        const withTypeCounts = url.searchParams.get('typeCounts') === '1';
        const exams = s.boundExams.map((e) => ({ ...e, answerReleased: isAnswerAutoReleased(e) }));
        const planTitleById = new Map((s.plans || []).map((x) => [x.id, x.title]));
        /* 章节题库排序：所属题库包越新越靠前（s.plans 已按上传时间倒序），同一题库包内保持周次顺序；
           这样刚上传的方案生成的全部周题库会直接出现在章节题库列表最上方，无需翻找。 */
        const planIdxById = new Map((s.plans || []).map((x, idx) => [x.id, idx]));
        const orderedBanks = s.banks
          .map((b, idx) => ({ b, idx }))
          .sort((x, y) => {
            const ix = x.b.planId && planIdxById.has(x.b.planId) ? planIdxById.get(x.b.planId) : Number.MAX_SAFE_INTEGER;
            const iy = y.b.planId && planIdxById.has(y.b.planId) ? planIdxById.get(y.b.planId) : Number.MAX_SAFE_INTEGER;
            return ix !== iy ? ix - iy : x.idx - y.idx;
          })
          .map((x) => x.b);
        const banks = orderedBanks.map((b) => ({
          ...b,
          ...(b.planId && planTitleById.has(b.planId) ? { planTitle: planTitleById.get(b.planId) } : {}),
          ...(withTypeCounts ? { typeCounts: countQuestionTypes(loadBankQuestions(b.id)) } : {})
        }));
        ok(res, {
          plans: s.plans,
          banks,
          exams,
          stats: {
            planCount: s.plans.length,
            bankCount: s.banks.length,
            publishedBankCount: s.banks.filter((b) => b.published).length,
            examCount: exams.length,
            releasedAnswerCount: exams.filter((e) => e.answerReleased).length
          }
        });
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/admin\/banks\/([\w-]+)\/publish$/);
      if (m && method === 'POST') {
        const bank = s.banks.find((b) => b.id === m[1]);
        if (!bank) {
          fail(res, 'NOT_FOUND', '题库不存在', 404);
          return true;
        }
        const b = await body(req);
        bank.published = b.published !== false;
        bank.releasedAt = bank.published ? new Date().toISOString() : null;
        persist();
        await cache.del('teacher:overview');
        publishSync('bank.published', {
          roles: ['student', 'teacher', 'admin'],
          data: { bankId: bank.id, title: bank.title, published: bank.published, releasedAt: bank.releasedAt }
        });
        ok(res, { id: bank.id, published: bank.published });
        return true;
      }

      /* 管理员端通知收件箱：页面切换作弊告警等系统自动通知（按答卷去重，已读状态独立于教师端） */
      if (p === '/api/v1/v2/admin/notices' && method === 'GET') {
        const items = s.adminNotices || [];
        ok(res, { unreadCount: items.filter((n) => !n.read).length, items });
        return true;
      }

      /* 管理员端通知全部标为已读（与教师端已读状态独立） */
      if (p === '/api/v1/v2/admin/notices/read-all' && method === 'POST') {
        const at = new Date().toISOString();
        let updated = 0;
        (s.adminNotices || []).forEach((n) => {
          if (!n.read) {
            n.read = true;
            if (!n.readAt) n.readAt = at;
            updated += 1;
          }
        });
        if (updated) {
          persist();
          publishSync('notice.read', { roles: ['admin'], data: { scope: 'admin', all: true, updated } });
        }
        ok(res, { updated, unreadCount: (s.adminNotices || []).filter((n) => !n.read).length });
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/admin\/notices\/([\w-]+)\/read$/);
      if (m && method === 'POST') {
        const nt = (s.adminNotices || []).find((x) => x.id === m[1]);
        if (!nt) {
          fail(res, 'NOT_FOUND', '通知不存在', 404);
          return true;
        }
        /* 支持再次点击已读恢复未读：body.read === false 时取消已读状态 */
        const b = await body(req);
        const wantRead = !(b && b.read === false);
        if (wantRead) {
          if (!nt.read) {
            nt.read = true;
            nt.readAt = new Date().toISOString();
          }
        } else {
          nt.read = false;
          nt.readAt = null;
        }
        persist();
        publishSync('notice.read', { roles: ['admin'], data: { scope: 'admin', noticeId: nt.id, read: !!nt.read } });
        ok(res, nt);
        return true;
      }

      if (p === '/api/v1/v2/admin/anomalies' && method === 'GET') {
        const reqExamId = url.searchParams.get('examId') || 'ALL';
        try { syncAnomaliesFromDB(DB); } catch { /* 汇聚失败不阻断查询 */ }
        ok(res, buildAnomalyView(s, reqExamId));
        return true;
      }

      /* 管理员端异常通知单条已读 / 再次点击恢复未读（与通知收件箱其它通知一致，按管理员独立已读） */
      m = p.match(/^\/api\/v1\/v2\/admin\/anomalies\/([\w-]+)\/read$/);
      if (m && method === 'POST') {
        const item = s.anomalies.find((x) => x.id === m[1]);
        if (!item) {
          fail(res, 'NOT_FOUND', '异常记录不存在', 404);
          return true;
        }
        const b = await body(req);
        const wantRead = !(b && b.read === false);
        item.read = wantRead;
        item.readAt = wantRead ? item.readAt || new Date().toISOString() : null;
        persist();
        publishSync('notice.read', { roles: ['admin'], data: { scope: 'anomaly', anomalyId: item.id, read: wantRead } });
        ok(res, { id: item.id, read: wantRead, readAt: item.readAt });
        return true;
      }

      /* 管理员端异常通知全部标为已读 */
      if (p === '/api/v1/v2/admin/anomalies/read-all' && method === 'POST') {
        const at = new Date().toISOString();
        let updated = 0;
        let changed = 0;
        (s.anomalies || []).forEach((a) => {
          const wasRead = a.read !== undefined ? !!a.read : a.status !== 'pending_confirm';
          if (!wasRead) updated += 1;
          if (a.read !== true || !a.readAt) {
            a.read = true;
            if (!a.readAt) a.readAt = at;
            changed += 1;
          }
        });
        if (changed) persist();
        if (updated) {
          publishSync('notice.read', { roles: ['admin'], data: { scope: 'anomaly', all: true, updated } });
        }
        const unreadCount = (s.anomalies || []).filter((a) => !(a.read !== undefined ? !!a.read : a.status !== 'pending_confirm')).length;
        ok(res, { updated, unreadCount });
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/admin\/anomalies\/([\w-]+)\/confirm$/);
      if (m && method === 'POST') {
        const item = s.anomalies.find((x) => x.id === m[1]);
        if (!item) {
          fail(res, 'NOT_FOUND', '异常记录不存在', 404);
          return true;
        }
        const b = await body(req);
        const feedbackNote = String(b.note || '').trim().slice(0, 400);
        const confirmedAt = new Date().toISOString();
        const rawAction = String(b.action || 'send_teacher');
        const action =
          rawAction === 'dismiss'
            ? 'dismiss'
            : ['withdraw_push', 'withdraw_teacher', 'withdraw'].includes(rawAction)
              ? 'withdraw_push'
              : ['restore', 'undo_dismiss', 'cancel_dismiss'].includes(rawAction)
                ? 'restore'
                : 'send_teacher';
        /* 管理员已核实处置，异常通知同步记为已读 */
        item.read = true;
        if (!item.readAt) item.readAt = confirmedAt;
        /* 教师端对应「管理员已核实」通知匹配：优先按 anomalyId，兼容历史通知按学员+场次匹配 */
        const matchTeacherNotice = (n) =>
          !!n &&
          n.type === 'exam_anomaly' &&
          ((n.anomalyId && n.anomalyId === item.id) ||
            (!n.anomalyId &&
              n.studentId === item.studentId &&
              ((item.examId && n.examId === item.examId) ||
                (item.examTitle && String(n.title || '').includes(item.examTitle)))));
        if (action === 'dismiss') {
          item.status = 'dismissed';
          item.confirmedAt = confirmedAt;
          item.feedbackNote = '';
          publishSync('anomaly.confirmed', {
            roles: ['teacher', 'admin'],
            data: {
              id: item.id,
              examId: item.examId,
              studentId: item.studentId,
              studentName: item.studentName,
              action: 'dismiss',
              confirmedAt
            }
          });
        } else if (action === 'restore') {
          /* 取消忽略：从「已忽略」恢复为「待确认」，可重新推送或再次忽略 */
          item.status = 'pending_confirm';
          item.confirmedAt = null;
          item.feedbackNote = '';
          publishSync('anomaly.confirmed', {
            roles: ['teacher', 'admin'],
            data: {
              id: item.id,
              examId: item.examId,
              studentId: item.studentId,
              studentName: item.studentName,
              action: 'restore',
              confirmedAt
            }
          });
        } else if (action === 'withdraw_push') {
          /* 撤回推送：异常回到「待确认」，同时从教师端收件箱移除已送达的管理员反馈通知并实时通知两端刷新 */
          const removed = [];
          s.teacherNotices = s.teacherNotices.filter((n) => {
            if (!matchTeacherNotice(n)) return true;
            removed.push(n.id);
            return false;
          });
          item.status = 'pending_confirm';
          item.confirmedAt = null;
          item.feedbackNote = '';
          item.pushId = null;
          publishSync('notice.removed', {
            roles: ['teacher', 'admin'],
            data: {
              type: 'exam_anomaly',
              anomalyId: item.id,
              noticeIds: removed,
              studentId: item.studentId,
              examId: item.examId
            }
          });
          publishSync('anomaly.confirmed', {
            roles: ['teacher', 'admin'],
            data: {
              id: item.id,
              examId: item.examId,
              studentId: item.studentId,
              studentName: item.studentName,
              action: 'withdraw_push',
              removedNoticeIds: removed,
              confirmedAt
            }
          });
        } else {
          item.status = 'sent_to_teacher';
          item.confirmedAt = confirmedAt;
          item.feedbackNote = feedbackNote;
          /* 每次推送生成独立幂等编号：撤回后再次推送不会被历史幂等键拦截 */
          const pushId = makeId('push');
          item.pushId = pushId;
          mq.publish(
            'notice.exam_anomaly',
            {
              anomalyId: item.id,
              title: `${item.studentName}（${item.studentNo}）在「${item.examTitle}」存在异常考试行为`,
              content: `管理员已核实确认：${item.aiSummary}`,
              feedbackNote,
              studentId: item.studentId,
              studentName: item.studentName,
              examId: item.examId,
              sourceLabel: feedbackNote ? '管理员审核反馈（含反馈说明）' : '管理员审核反馈（实时同步送达）'
            },
            /* 同一异常每次推送只送达一次；重复点击同一版本不重复送达，补充反馈会更新教师端同一条通知 */
            { idempotencyKey: `anomaly:${item.id}:${pushId}:${feedbackNote}` }
          );
          publishSync('anomaly.confirmed', {
            roles: ['teacher', 'admin'],
            data: {
              id: item.id,
              examId: item.examId,
              studentId: item.studentId,
              studentName: item.studentName,
              action: 'send_teacher',
              note: feedbackNote,
              confirmedAt
            }
          });
        }
        persist();
        await cache.del('teacher:overview');
        ok(res, item);
        return true;
      }
    }

    /* ==================== 教师端接口（学情合并成绩 + 成员个人主页 + 关注 + AI助手 + 通知插件） ==================== */
    if (p.startsWith('/api/v1/v2/teacher/')) {
      if (!hasRole(me, ['teacher', 'admin'])) {
        fail(res, 'FORBIDDEN', '仅教师或管理员可访问', 403);
        return true;
      }

      if (p === '/api/v1/v2/teacher/overview' && method === 'GET') {
        try { syncAnomaliesFromDB(DB); } catch { /* 汇聚失败不阻断查询 */ }
        const scope = teacherClassScope(me);
        /* 挂班教师与陈立群（可见演示账号）按身份实时统计，不共享全局缓存，避免不同教师串数据 */
        if (scope || canSeeLegacyDemoStudents(me)) {
          const data = buildClassData(s, scope, me);
          const catalog = classCatalogOf(DB);
          const ids = scope || [];
          const classNames = ids.map((id) => (catalog.find((c) => c.id === id) || {}).name || id);
          ok(res, { ...data, cacheHit: false, classScope: ids.length ? { classIds: ids, classNames } : null });
          return true;
        }
        const cached = await cache.get('teacher:overview');
        if (cached) {
          ok(res, { ...cached, cacheHit: true });
          return true;
        }
        const data = buildClassData(s, null, me);
        await cache.set('teacher:overview', data, 30);
        ok(res, { ...data, cacheHit: false });
        return true;
      }

      if (p === '/api/v1/v2/teacher/anomalies' && method === 'GET') {
        const reqExamId = url.searchParams.get('examId') || 'ALL';
        try { syncAnomaliesFromDB(DB); } catch { /* 汇聚失败不阻断查询 */ }
        ok(res, buildAnomalyView(s, reqExamId, me));
        return true;
      }

      if (p === '/api/v1/v2/teacher/members' && method === 'GET') {
        try { syncAnomaliesFromDB(DB); } catch { /* 汇聚失败不阻断查询 */ }
        const scope = teacherClassScope(me);
        const data = buildClassData(s, scope, me);
        let classScope = null;
        if (scope) {
          const catalog = classCatalogOf(DB);
          classScope = { classIds: scope, classNames: scope.map((id) => (catalog.find((c) => c.id === id) || {}).name || id) };
        }
        ok(res, {
          items: data.students,
          followedCount: data.students.filter((x) => x.followed).length,
          classScope
        });
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/teacher\/members\/([\w-]+)\/follow$/);
      if (m && method === 'POST') {
        const uid = m[1];
        const idx = s.teacherFollows.indexOf(uid);
        let followed = false;
        if (idx >= 0) {
          s.teacherFollows.splice(idx, 1);
          followed = false;
        } else {
          s.teacherFollows.push(uid);
          followed = true;
        }
        persist();
        await cache.del('teacher:overview');
        publishSync('teacher.follow', { roles: ['teacher', 'admin'], data: { userId: uid, followed, teacherId: me.id } });
        ok(res, { userId: uid, followed });
        return true;
      }

      /* 抖音风学员个人主页：题库练习记录 + 考试成绩记录 + 关注状态 */
      m = p.match(/^\/api\/v1\/v2\/teacher\/members\/([\w-]+)\/profile$/);
      if (m && method === 'GET') {
        try { syncAnomaliesFromDB(DB); } catch { /* 汇聚失败不阻断查询 */ }
        const data = buildStudentProfile(s, m[1], me);
        if (!data) {
          fail(res, 'NOT_FOUND', '学员不存在', 404);
          return true;
        }
        ok(res, data);
        return true;
      }

      /* 教师端 AI 教学助手 · 规则版（旧接口保持向后兼容，返回结构不变） */
      if (p === '/api/v1/v2/teacher/ai-assistant' && method === 'POST') {
        const b = await body(req);
        ok(res, ruleTeacherAi(s, b.question, b.studentId, me));
        return true;
      }

      /* 教师端 AI 教学助手 · DeepSeek 智能体（非流式：一次性返回 steps + report） */
      if (p === '/api/v1/v2/teacher/ai-agent' && method === 'POST') {
        const b = await body(req);
        const question = String(b.question || '').trim();
        if (!question) {
          fail(res, 'BAD_REQUEST', '请输入问题', 400);
          return true;
        }
        try {
          const result = await teacherAiAgent.chat({
            me,
            payload: { ...b, question },
            ctx: buildAiCtx(s, me),
            onEvent: () => {}
          });
          ok(res, result);
        } catch {
          fail(res, 'INTERNAL_ERROR', 'AI 助手执行异常，请稍后重试', 500);
        }
        return true;
      }

      /* 教师端 AI 教学助手 · DeepSeek 智能体（SSE 流式步骤 + 最终报告）
         事件序列：meta → plan → step_start/step_end → action_required(可选) → final；异常时 error */
      if (p === '/api/v1/v2/teacher/ai-agent/stream' && method === 'POST') {
        const b = await body(req);
        const question = String(b.question || '').trim();
        if (!question) {
          fail(res, 'BAD_REQUEST', '请输入问题', 400);
          return true;
        }
        /* SSE 同样需要 CORS 响应头：App 壳（https://localhost）跨域请求 https://<domain>/yjapi 时，
         * 预检通过但实际响应缺 Access-Control-Allow-Origin 会被 WebView/浏览器拦截并断开连接。 */
        const sse = openSse(res, typeof corsHeaders === 'function' ? corsHeaders(res) : {});
        const ac = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.on('close', onClose);
        try {
          await teacherAiAgent.chat({
            me,
            payload: { ...b, question },
            ctx: buildAiCtx(s, me),
            signal: ac.signal,
            onEvent: (event, data) => sse.send(event, data)
          });
        } catch {
          sse.send('error', { code: 'INTERNAL_ERROR', message: 'AI 助手执行异常，请稍后重试' });
        } finally {
          res.removeListener('close', onClose);
          sse.end();
        }
        return true;
      }

      /* 教师端 AI 通用问答 · 服务端代理（客户端只发问题与最近对话，服务端用本地 Key/baseUrl 调 DeepSeek 并流式回传；Key 不出服务端）
         事件序列：meta → delta（增量文本）→ final；异常时 error */
      if (p === '/api/v1/v2/teacher/ai-chat/stream' && method === 'POST') {
        const b = await body(req);
        const question = String(b.question || '').trim();
        if (!question) {
          fail(res, 'BAD_REQUEST', '请输入问题', 400);
          return true;
        }
        const sse = openSse(res, typeof corsHeaders === 'function' ? corsHeaders(res) : {});
        const ac = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.on('close', onClose);
        try {
          await teacherAiAgent.generalChat({
            me,
            payload: { ...b, question },
            signal: ac.signal,
            onEvent: (event, data) => sse.send(event, data)
          });
        } catch {
          sse.send('error', { code: 'INTERNAL_ERROR', message: 'AI 助手执行异常，请稍后重试' });
        } finally {
          res.removeListener('close', onClose);
          sse.end();
        }
        return true;
      }

      /* 写操作确认卡片：教师确认 / 取消（同一教师、5 分钟有效、幂等） */
      m = p.match(/^\/api\/v1\/v2\/teacher\/ai-agent\/actions\/([\w-]+)\/confirm$/);
      if (m && method === 'POST') {
        const r = await teacherAiAgent.confirmAction(m[1], me, buildAiCtx(s, me));
        if (!r.ok) {
          fail(res, r.code || 'ACTION_INVALID', r.message || '动作不可执行', r.httpCode || 400);
          return true;
        }
        ok(res, r.data);
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/teacher\/ai-agent\/actions\/([\w-]+)\/reject$/);
      if (m && method === 'POST') {
        const r = teacherAiAgent.rejectAction(m[1], me);
        if (!r.ok) {
          fail(res, r.code || 'ACTION_INVALID', r.message || '动作不可取消', r.httpCode || 400);
          return true;
        }
        ok(res, r.data);
        return true;
      }

      if (p === '/api/v1/v2/teacher/notices' && method === 'GET') {
        const items = me && !canSeeLegacyDemoStudents(me)
          ? s.teacherNotices.filter((n) => !isLegacyDemoStudent(n))
          : s.teacherNotices;
        ok(res, {
          unreadCount: items.filter((n) => !n.read).length,
          items
        });
        return true;
      }

      /* 全部标为已读跟进：一次性把所有未读通知置为已读（已读通知保留原 readAt） */
      if (p === '/api/v1/v2/teacher/notices/read-all' && method === 'POST') {
        const at = new Date().toISOString();
        let updated = 0;
        (me && !canSeeLegacyDemoStudents(me)
          ? s.teacherNotices.filter((n) => !isLegacyDemoStudent(n))
          : s.teacherNotices
        ).forEach((n) => {
          if (!n.read) {
            n.read = true;
            if (!n.readAt) n.readAt = at;
            updated += 1;
          }
        });
        if (updated) {
          persist();
          await cache.del('teacher:overview');
          publishSync('notice.read', {
            roles: ['teacher', 'admin'],
            data: { scope: 'teacher', all: true, updated }
          });
        }
        ok(res, { updated, unreadCount: s.teacherNotices.filter((n) => !n.read).length });
        return true;
      }

      m = p.match(/^\/api\/v1\/v2\/teacher\/notices\/([\w-]+)\/read$/);
      if (m && method === 'POST') {
        const nt = s.teacherNotices.find((x) => x.id === m[1]);
        if (!nt) {
          fail(res, 'NOT_FOUND', '通知不存在', 404);
          return true;
        }
        /* 支持再次点击已跟进恢复未读：body.read === false 时取消已读状态 */
        const b = await body(req);
        const wantRead = !(b && b.read === false);
        if (wantRead) {
          if (!nt.read) {
            nt.read = true;
            if (!nt.readAt) nt.readAt = new Date().toISOString();
          }
        } else {
          nt.read = false;
          nt.readAt = null;
        }
        persist();
        await cache.del('teacher:overview');
        publishSync('notice.read', {
          roles: ['teacher', 'admin'],
          data: { scope: 'teacher', noticeId: nt.id, type: nt.type, attemptId: nt.attemptId || '', read: !!nt.read }
        });
        ok(res, nt);
        return true;
      }
    }

    fail(res, 'NOT_FOUND', 'V2 接口不存在', 404);
    return true;
  }

  /**
   * 在线答卷成绩同步进 v2 榜单（教师端成员列表 / 学员主页 / 学情总览读取同一份 leaderboard）
   * - 交卷（submitted，待阅卷确认）先按当前得分记一条 pendingReview 记录，教师端可立即看到该场考试记录；
   * - 阅卷确认（graded）后再次调用覆盖为最终成绩；同一学员同一考试只保留一条（与离线引擎口径一致）。
   */
  function syncAttemptLeaderboard(DB, a) {
    if (!a || !a.userId || !a.examId || !a.id) return false;
    if (a.status !== 'graded' && a.status !== 'submitted') return false;
    const s = load();
    if (!Array.isArray(s.leaderboard)) s.leaderboard = [];
    const details = Array.isArray(a.details) ? a.details : [];
    const totalItems = details.length;
    const correctCount = details.filter((d) => Number(d.score || 0) > 0 && Number(d.awarded || 0) >= Number(d.score || 0)).length;
    const user = (DB && Array.isArray(DB.users) ? DB.users.find((u) => u.id === a.userId) : null) || {};
    const meta = (s.studentsMeta || []).find((x) => x.userId === a.userId) || {};
    const started = a.startedAt ? new Date(a.startedAt).getTime() : 0;
    const submitted = a.submittedAt ? new Date(a.submittedAt).getTime() : Date.now();
    const durationSec = Math.max(1, started && submitted >= started ? Math.round((submitted - started) / 1000) : 0);
    const score = Math.round(Number(a.totalScore) || 0);
    const row = {
      examId: a.examId,
      userId: a.userId,
      realName: meta.realName || user.name || user.realName || a.userId,
      studentNo: meta.studentNo || user.studentNo || user.account || '',
      dept: meta.dept || user.dept || '',
      score,
      passed: a.status === 'graded' ? !!a.totalPassed : false,
      durationSec,
      accuracy: totalItems ? Math.round((correctCount / totalItems) * 100) : 0,
      attemptId: a.id,
      submittedAt: new Date(submitted).toISOString(),
      pendingReview: a.status !== 'graded'
    };
    const idx = s.leaderboard.findIndex((r) => r.examId === a.examId && r.userId === a.userId);
    if (idx >= 0) s.leaderboard[idx] = row;
    else s.leaderboard.push(row);
    persist();
    Promise.resolve(cache.delPrefix('leaderboard:')).catch(() => {});
    Promise.resolve(cache.del('teacher:overview')).catch(() => {});
    return true;
  }

  /**
   * 批量导入账号后补齐学员元数据（D-4）
   * - 批量导入此前只写 DB.users，不写 v2-domain.studentsMeta，导致教师端成员 / 学情 / 个人主页（404）看不到该学员、
   *   刷题进度也不展示；这里按 DB.users 的真实字段补齐 / 更新 studentsMeta（学员）或清理非学员的陈旧 meta；
   * - 同步后失效 teacher:overview 与 leaderboard 缓存，保证教师端立即读到。
   */
  function syncImportedAccounts(DB, users) {
    const list = Array.isArray(users) ? users : [];
    if (!list.length) return 0;
    const s = load();
    if (!Array.isArray(s.studentsMeta)) s.studentsMeta = [];
    const catalog = classCatalogOf(DB);
    let changed = 0;
    list.forEach((u) => {
      if (!u || !u.id) return;
      const idx = s.studentsMeta.findIndex((x) => x.userId === u.id);
      if (u.role !== 'student') {
        if (idx >= 0) {
          s.studentsMeta.splice(idx, 1);
          changed += 1;
        }
        return;
      }
      const wantClassId = u.classId || DEFAULT_STUDENT_CLASS_ID;
      const hit = catalog.find((c) => c.id === wantClassId) || catalog.find((c) => c.id === DEFAULT_STUDENT_CLASS_ID) || null;
      const row = {
        userId: u.id,
        realName: u.name || u.account || u.id,
        studentNo: u.studentNo || u.account || '',
        dept: u.dept || (hit && hit.dept) || '',
        classId: hit ? hit.id : wantClassId,
        className: hit ? hit.name : '',
        avatarColor: u.avatarColor || ACCOUNT_COLORS[s.studentsMeta.length % ACCOUNT_COLORS.length]
      };
      if (idx >= 0) s.studentsMeta[idx] = { ...s.studentsMeta[idx], ...row };
      else s.studentsMeta.push(row);
      changed += 1;
    });
    if (changed) {
      persist();
      Promise.resolve(cache.del('teacher:overview')).catch(() => {});
      Promise.resolve(cache.delPrefix('leaderboard:')).catch(() => {});
    }
    return changed;
  }

  return {
    handle,
    classCatalogOf,
    classInfoOf,
    syncImportedAccounts,
    syncAnomaliesFromDB: (DB, opts) => syncAnomaliesFromDB(DB, opts),
    syncExamWrongs: (DB, userId) => syncExamWrongsFromAttempts(DB, userId),
    syncAttemptLeaderboard: (DB, attempt) => syncAttemptLeaderboard(DB, attempt),
    publishCheatAlert,
    publishAnswerAnomaly,
    syncCheatCount,
    syncCheatReview,
    getCheatNoticeState
  };
}

module.exports = { createV2Domain };

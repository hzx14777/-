/**
 * 离线演示引擎（专供 Android APK 离线演示模式 VITE_OFFLINE_DEMO=true 使用）
 *
 * 无需部署服务器或联网，直接基于本地提取的 13 周 Web 安全真题与三端真实演示数据运行，
 * 所有交互（登录、刷题、错题重写、周考交卷、排行榜、解析报告、头像/简介/密码、管理员发布/异常核实、
 * 教师学情/成员关注/AI 教学助手）均实时响应并持久化到 localStorage。
 */
import seedData from './offlineDemoData.json';
import { getAccess } from './request';

const STORAGE_KEY = 'guijing_offline_demo_state_v1';

interface DemoUser {
  id: string;
  userId: string;
  account: string;
  username: string;
  name: string;
  realName: string;
  studentNo: string;
  dept: string;
  grade: string;
  roles: string[];
  permissions: string[];
  perms: string[];
  password: string;
}

const DEFAULT_USERS: DemoUser[] = [
  {
    id: 'u_stu_1',
    userId: 'u_stu_1',
    account: '2023011',
    username: '2023011',
    name: '张予安',
    realName: '张予安',
    studentNo: '2023011',
    dept: '数据警务学院',
    grade: '2023 级',
    roles: ['student'],
    permissions: ['exam:read', 'exam:submit', 'record:read', 'wrongbook:manage'],
    perms: ['exam:read', 'exam:submit', 'record:read', 'wrongbook:manage'],
    password: '123456'
  },
  {
    id: 'u_teacher_1',
    userId: 'u_teacher_1',
    account: 'T1001',
    username: 'T1001',
    name: '陈立群',
    realName: '陈立群',
    studentNo: 'T1001',
    dept: '数据警务学院',
    grade: '专任教师',
    roles: ['teacher'],
    permissions: ['stats:read', 'exam:read', 'record:read'],
    perms: ['stats:read', 'exam:read', 'record:read'],
    password: '123456'
  },
  {
    id: 'u_admin_1',
    userId: 'u_admin_1',
    account: 'admin',
    username: 'admin',
    name: '教务管理员',
    realName: '教务管理员',
    studentNo: 'ADMIN',
    dept: '教务处',
    grade: '管理员',
    roles: ['admin'],
    permissions: [
      'exam:read',
      'exam:manage',
      'exam:submit',
      'record:read',
      'question:read',
      'question:create',
      'doclib:read',
      'grading:manage',
      'stats:read',
      'audit:read',
      'user:manage'
    ],
    perms: [
      'exam:read',
      'exam:manage',
      'exam:submit',
      'record:read',
      'question:read',
      'question:create',
      'doclib:read',
      'grading:manage',
      'stats:read',
      'audit:read',
      'user:manage'
    ],
    password: '123456'
  }
];

const CLASS_ROSTER = [
  { userId: 'u_stu_1', realName: '张予安', studentNo: '2023011', className: '25网二班', bio: '专注警务网络安全与实战考核' },
  { userId: 'u_stu_2', realName: '李明轩', studentNo: '2023012', className: '25网二班', bio: '热爱渗透测试与漏洞复现' },
  { userId: 'u_stu_3', realName: '王思远', studentNo: '2023013', className: '25网二班', bio: '努力补齐 Web 安全基础短板' },
  { userId: 'u_stu_4', realName: '赵佳琪', studentNo: '2023014', className: '25网二班', bio: '系统梳理每周知识点与错题本' },
  { userId: 'u_stu_5', realName: '陈志豪', studentNo: '2023015', className: '25网二班', bio: '关注协议分析与数据取证方向' }
];

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function loadState(): any {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 1) return parsed;
    }
  } catch {
    /* ignore */
  }
  const init: any = {
    version: 1,
    ...clone(seedData),
    passwords: { '2023011': '123456', T1001: '123456', admin: '123456' },
    attempts: {}
  };
  saveState(init);
  return init;
}

function saveState(st: any) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(st));
  } catch {
    /* ignore quota errors */
  }
}

function normalizeAns(v: any): string {
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toUpperCase()).sort().join('');
  return String(v || '')
    .replace(/[,，\s]+/g, '')
    .trim()
    .toUpperCase();
}

function currentDemoUser(): DemoUser {
  const token = getAccess();
  const matched = DEFAULT_USERS.find((u) => token === `offline_${u.id}`);
  return matched || DEFAULT_USERS[0];
}

function isAnswerReleased(exam: any): boolean {
  if (!exam) return true;
  if (exam.answerReleased) return true;
  if (exam.endAt) return new Date(exam.endAt).getTime() <= Date.now();
  return true;
}

function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function getExamQuestions(st: any, exam: any): any[] {
  const qs = (st.bankQuestions && st.bankQuestions[exam.bankId]) || [];
  const byType: Record<string, any[]> = { single: [], multiple: [], judge: [], essay: [] };
  qs.forEach((q: any) => {
    if (byType[q.type]) byType[q.type].push(q);
  });
  return [
    ...byType.single.slice(0, 5).map((q) => ({ ...q, score: 4 })),
    ...byType.multiple.slice(0, 5).map((q) => ({ ...q, score: 6 })),
    ...byType.judge.slice(0, 10).map((q) => ({ ...q, score: 2 })),
    ...byType.essay.slice(0, 2).map((q) => ({ ...q, score: 15 }))
  ];
}

function buildAnomalyTimeline(a: any) {
  return [
    { step: 'AI 考场行为捕获', desc: `切屏 ${a.metrics?.switchCount || 0} 次 · 用时 ${a.metrics?.durationSec || 0} 秒`, done: true },
    { step: '风险评估与证据归档', desc: a.aiSummary || '系统自动归档异常行为特征', done: true },
    {
      step: '管理员人工复核',
      desc:
        a.status === 'pending_confirm'
          ? '等待管理员确认是否推送教师'
          : a.status === 'sent_to_teacher'
            ? '管理员已核实并推送至对应教师'
            : '管理员核实为正常并忽略',
      done: a.status !== 'pending_confirm'
    },
    {
      step: '教师端跟进提醒',
      desc: a.status === 'sent_to_teacher' ? `已送达 ${a.teacherName || '陈立群'} 老师` : '待上游确认后自动推送',
      done: a.status === 'sent_to_teacher'
    }
  ];
}

export async function offlineLogin(account: string, password: string, redirect = '/hall') {
  const st = loadState();
  const key = account.trim();
  const u = DEFAULT_USERS.find((x) => x.account.toLowerCase() === key.toLowerCase() || x.studentNo.toLowerCase() === key.toLowerCase());
  if (!u) {
    return { code: 'AUTH_REQUIRED', message: '账号不存在，请使用演示账号：2023011 / T1001 / admin', data: null };
  }
  const expectedPwd = (st.passwords && st.passwords[u.account]) || u.password;
  if (password !== expectedPwd) {
    return { code: 'AUTH_REQUIRED', message: '密码不正确（默认密码 123456）', data: null };
  }
  const prof = (st.userProfiles && st.userProfiles[u.id]) || {};
  return {
    code: 'OK',
    message: 'ok',
    data: {
      accessToken: `offline_${u.id}`,
      redirect,
      user: { ...u, avatarUrl: prof.avatarUrl || '', bio: prof.bio || '' }
    }
  };
}

export async function offlineApi(rawPath: string, opts: { method?: string; body?: any } = {}): Promise<any> {
  const method = (opts.method || 'GET').toUpperCase();
  const body = opts.body || {};
  const url = new URL(rawPath, 'http://offline.local');
  const p = url.pathname;
  const st = loadState();
  const me = currentDemoUser();

  /* ===== 基础会话与登录 ===== */
  if (p === '/api/v1/health') return { status: 'ok', mode: 'offline-demo' };
  if (p === '/api/v1/meta') return { appName: '桂警智慧考试平台', offlineDemo: true };
  if (p === '/api/v1/auth/logout') return { ok: true };
  if (p === '/api/v1/me') {
    const prof = (st.userProfiles && st.userProfiles[me.id]) || {};
    return { ...me, avatarUrl: prof.avatarUrl || '', bio: prof.bio || '' };
  }

  /* ===== 个人资料 / 头像 / 简介 / 改密 ===== */
  if (p === '/api/v1/v2/profile' && method === 'GET') {
    const prof = (st.userProfiles && st.userProfiles[me.id]) || {};
    return {
      userId: me.id,
      realName: me.realName,
      studentNo: me.studentNo,
      dept: me.dept,
      grade: me.grade,
      roles: me.roles,
      avatarUrl: prof.avatarUrl || '',
      bio: prof.bio || (me.roles.includes('teacher') ? '专注警务实训教学与班级学情跟踪' : me.roles.includes('admin') ? '负责平台方案题库管理与周考组织' : '专注警务网络安全与实战考核')
    };
  }
  if (p === '/api/v1/v2/profile' && method === 'POST') {
    st.userProfiles = st.userProfiles || {};
    const prev = st.userProfiles[me.id] || {};
    st.userProfiles[me.id] = {
      avatarUrl: typeof body.avatarUrl === 'string' ? body.avatarUrl : prev.avatarUrl || '',
      bio: typeof body.bio === 'string' ? body.bio.trim().slice(0, 120) : prev.bio || ''
    };
    saveState(st);
    return { ...st.userProfiles[me.id], saved: true };
  }
  if (p === '/api/v1/v2/profile/password' && method === 'POST') {
    st.passwords = st.passwords || {};
    const cur = st.passwords[me.account] || me.password;
    if (String(body.oldPassword || '') !== cur) {
      throw new Error('原密码不正确');
    }
    if (String(body.newPassword || '').length < 6) {
      throw new Error('新密码长度不能少于 6 位');
    }
    st.passwords[me.account] = String(body.newPassword);
    saveState(st);
    return { updated: true };
  }

  /* ===== 学员端：首页、题库刷题、错题本 ===== */
  if (p === '/api/v1/hall') {
    const exams = (st.boundExams || []).map((e: any) => ({
      id: e.id,
      title: e.title,
      courseName: e.courseName,
      chapterName: e.chapterName,
      duration: e.duration || 20,
      totalScore: 100,
      passLine: 60,
      unlocked: true,
      status: 'published',
      questionCount: 22,
      endAt: e.endAt
    }));
    return { exams };
  }

  if (p === '/api/v1/v2/student/banks') {
    const progMap = st.practiceProgress || {};
    const courses = (st.courses || []).map((c: any) => {
      const chapters = (st.banks || [])
        .filter((b: any) => b.courseId === c.id && b.published !== false)
        .map((b: any) => {
          const pk = `${me.id}:${b.id}`;
          const pr = progMap[pk] || { answeredIds: [], correctIds: [] };
          const boundEx = (st.boundExams || []).find((ex: any) => ex.bankId === b.id);
          const qTotal = (st.bankQuestions?.[b.id]?.length) || b.questionCount || 40;
          const practiced = (pr.answeredIds || []).length;
          const correctRate = practiced ? Math.round(((pr.correctIds || []).length / practiced) * 100) : 82;
          return {
            id: b.chapterId || b.id,
            name: b.chapterName || b.title,
            bankId: b.id,
            bankTitle: b.title,
            questionCount: qTotal,
            practicedCount: practiced,
            correctRate,
            weeklyExamId: boundEx?.id || null,
            weeklyExamTitle: boundEx?.title || null,
            examDuration: boundEx?.duration || 20
          };
        });
      return { id: c.id, name: c.name, chapters };
    });
    const practicedToday = Object.entries(progMap)
      .filter(([k]) => k.startsWith(`${me.id}:`))
      .reduce((acc, [, v]: any) => acc + ((v?.answeredIds || []).length || 0), 0);
    return {
      courses,
      summary: {
        practicedToday: practicedToday || 14,
        totalBanks: (st.banks || []).length
      }
    };
  }

  let m = p.match(/^\/api\/v1\/v2\/student\/banks\/([\w-]+)\/questions$/);
  if (m && method === 'GET') {
    const bankId = m[1];
    const bank = (st.banks || []).find((b: any) => b.id === bankId) || { id: bankId, title: '章节题库' };
    const limit = Number(url.searchParams.get('limit') || 50);
    const qs = ((st.bankQuestions && st.bankQuestions[bankId]) || []).slice(0, limit);
    const pr = (st.practiceProgress && st.practiceProgress[`${me.id}:${bankId}`]) || { answeredIds: [], correctIds: [] };
    return { bank, questions: qs, progress: pr };
  }

  m = p.match(/^\/api\/v1\/v2\/student\/banks\/([\w-]+)\/practice$/);
  if (m && method === 'POST') {
    const bankId = m[1];
    const bank = (st.banks || []).find((b: any) => b.id === bankId);
    const qs = (st.bankQuestions && st.bankQuestions[bankId]) || [];
    const q = qs.find((x: any) => x.id === body.questionId);
    if (!q) throw new Error('题目不存在');
    const correct =
      q.type === 'essay'
        ? String(body.answer || '').trim().length >= 10
        : normalizeAns(body.answer) === normalizeAns(q.answer);

    const pk = `${me.id}:${bankId}`;
    st.practiceProgress = st.practiceProgress || {};
    st.practiceProgress[pk] = st.practiceProgress[pk] || { answeredIds: [], correctIds: [] };
    if (!st.practiceProgress[pk].answeredIds.includes(q.id)) st.practiceProgress[pk].answeredIds.push(q.id);
    if (correct && !st.practiceProgress[pk].correctIds.includes(q.id)) st.practiceProgress[pk].correctIds.push(q.id);

    let addedToWrongBook = false;
    if (!correct) {
      st.wrongRewrites = st.wrongRewrites || [];
      const existing = st.wrongRewrites.find((w: any) => w.userId === me.id && w.qid === q.id);
      if (existing) {
        existing.wrongCount = (existing.wrongCount || 1) + 1;
        existing.myLastAnswer = body.answer;
        existing.rewriteStatus = 'pending';
      } else {
        st.wrongRewrites.unshift({
          userId: me.id,
          qid: q.id,
          sourceType: 'bank',
          sourceId: bankId,
          sourceTitle: bank?.title || '题库练习',
          courseName: bank?.courseName || 'Web 安全',
          chapterName: bank?.chapterName || '',
          type: q.type,
          stem: q.stem,
          options: q.options || [],
          myLastAnswer: body.answer,
          answer: q.answer,
          analysis: q.analysis,
          wrongCount: 1,
          rewriteDeadline: new Date(Date.now() + 3 * 86400 * 1000).toISOString(),
          rewriteStatus: 'pending',
          overdueNotified: false
        });
      }
      addedToWrongBook = true;
    }
    saveState(st);
    return { correct, answer: q.answer, analysis: q.analysis, addedToWrongBook };
  }

  if (p === '/api/v1/v2/student/wrong-rewrites' && method === 'GET') {
    const items = (st.wrongRewrites || []).filter((w: any) => w.userId === me.id);
    return {
      summary: {
        total: items.length,
        pending: items.filter((x: any) => x.rewriteStatus === 'pending').length,
        overdue: items.filter((x: any) => x.rewriteStatus === 'overdue').length,
        completed: items.filter((x: any) => x.rewriteStatus === 'completed').length
      },
      items
    };
  }

  m = p.match(/^\/api\/v1\/v2\/student\/wrong-rewrites\/([\w-]+)\/submit$/);
  if (m && method === 'POST') {
    const w = (st.wrongRewrites || []).find((x: any) => x.userId === me.id && x.qid === m![1]);
    if (!w) throw new Error('错题不存在');
    const correct =
      w.type === 'essay'
        ? String(body.answer || '').trim().length >= 10
        : normalizeAns(body.answer) === normalizeAns(w.answer);
    if (correct) w.rewriteStatus = 'completed';
    else {
      w.wrongCount = (w.wrongCount || 1) + 1;
      w.myLastAnswer = body.answer;
    }
    saveState(st);
    return { correct, answer: w.answer, analysis: w.analysis, rewriteStatus: w.rewriteStatus };
  }

  if (p === '/api/v1/v2/student/wrong-rewrites/check-overdue' && method === 'POST') {
    return { newlyNotified: 0 };
  }

  /* ===== 学员端：真实 22 题周考开考 / 交卷 / 成绩单 ===== */
  m = p.match(/^\/api\/v1\/exams\/([\w-]+)$/);
  if (m && method === 'GET') {
    const ex = (st.boundExams || []).find((e: any) => e.id === m![1]) || st.boundExams?.[0];
    return {
      id: ex.id,
      title: ex.title,
      courseName: ex.courseName,
      duration: ex.duration || 20,
      totalScore: 100,
      passLine: 60,
      questionCount: 22,
      unlocked: true,
      rules: { shuffleQuestion: true, autoReleaseAnswers: true },
      description: '单选5题(20分) + 多选5题(30分) + 判断10题(20分) + 论述2题(30分)，全班同卷同题，开考自动打乱题序。'
    };
  }

  m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/attempts$/);
  if (m && method === 'POST') {
    const ex = (st.boundExams || []).find((e: any) => e.id === m![1]) || st.boundExams?.[0];
    const attemptId = `att_offline_${Date.now()}`;
    const qs = shuffle(getExamQuestions(st, ex));
    st.attempts = st.attempts || {};
    st.attempts[attemptId] = {
      id: attemptId,
      examId: ex.id,
      examTitle: ex.title,
      duration: ex.duration || 20,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + (ex.duration || 20) * 60 * 1000).toISOString(),
      questions: qs,
      answers: {},
      status: 'ongoing'
    };
    saveState(st);
    return { attemptId, id: attemptId };
  }

  m = p.match(/^\/api\/v1\/attempts\/([\w-]+)$/);
  if (m && method === 'GET') {
    const att = st.attempts?.[m[1]];
    if (!att) throw new Error('答卷不存在');
    return {
      attemptId: att.id,
      examId: att.examId,
      examTitle: att.examTitle,
      duration: att.duration,
      deadlineAt: att.deadlineAt,
      answers: att.answers || {},
      items: att.questions.map((q: any) => ({
        qid: q.id,
        id: q.id,
        type: q.type,
        stem: q.stem,
        options: q.options || [],
        score: q.score
      }))
    };
  }

  m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/answers$/);
  if (m && method === 'PATCH') {
    const att = st.attempts?.[m[1]];
    if (att) {
      att.answers = { ...(att.answers || {}), ...(body.answers || {}) };
      saveState(st);
    }
    return { saved: true };
  }

  m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/events$/);
  if (m && method === 'POST') return { ok: true };

  m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/submit$/);
  if (m && method === 'POST') {
    const att = st.attempts?.[m[1]];
    if (!att) throw new Error('答卷不存在');
    att.answers = { ...(att.answers || {}), ...(body.answers || {}) };
    let totalScore = 0;
    const details = att.questions.map((q: any) => {
      const myAns = att.answers[q.id];
      const ok =
        q.type === 'essay'
          ? String(myAns || '').trim().length >= 10
          : normalizeAns(myAns) === normalizeAns(q.answer);
      const awarded = ok ? q.score : q.type === 'essay' && String(myAns || '').trim().length > 0 ? Math.round(q.score * 0.6) : 0;
      totalScore += awarded;
      if (!ok) {
        st.wrongRewrites = st.wrongRewrites || [];
        if (!st.wrongRewrites.some((w: any) => w.userId === me.id && w.qid === q.id)) {
          st.wrongRewrites.unshift({
            userId: me.id,
            qid: q.id,
            sourceType: 'exam',
            sourceId: att.examId,
            sourceTitle: att.examTitle,
            courseName: 'Web 安全',
            type: q.type,
            stem: q.stem,
            options: q.options || [],
            myLastAnswer: myAns,
            answer: q.answer,
            analysis: q.analysis,
            wrongCount: 1,
            rewriteDeadline: new Date(Date.now() + 3 * 86400 * 1000).toISOString(),
            rewriteStatus: 'pending',
            overdueNotified: false
          });
        }
      }
      return {
        qid: q.id,
        type: q.type,
        stem: q.stem,
        options: q.options || [],
        myAnswer: myAns,
        answer: q.answer,
        analysis: q.analysis,
        score: q.score,
        awarded
      };
    });
    att.status = 'graded';
    att.totalScore = totalScore;
    att.submittedAt = new Date().toISOString();
    att.details = details;
    const durationSec = Math.max(30, Math.round((Date.now() - new Date(att.startedAt).getTime()) / 1000));
    att.durationSec = durationSec;

    st.leaderboard = st.leaderboard || [];
    const idx = st.leaderboard.findIndex((r: any) => r.examId === att.examId && r.userId === me.id);
    const lbRow = {
      examId: att.examId,
      userId: me.id,
      realName: me.realName,
      studentNo: me.studentNo,
      score: totalScore,
      passed: totalScore >= 60,
      durationSec,
      submittedAt: att.submittedAt
    };
    if (idx >= 0) st.leaderboard[idx] = lbRow;
    else st.leaderboard.push(lbRow);

    saveState(st);
    return { attemptId: att.id, totalScore, status: 'graded' };
  }

  /* ===== 排行榜 & 历史解析报告 ===== */
  if (p === '/api/v1/v2/leaderboard' && method === 'GET') {
    const reqExamId = url.searchParams.get('examId') || '';
    const exams = (st.boundExams || []).map((e: any) => ({
      id: e.id,
      title: e.title,
      courseName: e.courseName,
      date: e.createdAt,
      endAt: e.endAt,
      answerReleased: isAnswerReleased(e)
    }));
    const currentExam =
      exams.find((e: any) => e.id === reqExamId) ||
      exams.find((e: any) => (st.leaderboard || []).some((x: any) => x.examId === e.id)) ||
      exams[0] ||
      null;
    const rows = (currentExam ? (st.leaderboard || []).filter((x: any) => x.examId === currentExam.id) : st.leaderboard || [])
      .slice()
      .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec)
      .map((r: any, i: number) => ({
        rank: i + 1,
        ...r,
        avatarUrl: st.userProfiles?.[r.userId]?.avatarUrl || ''
      }));
    const mine = rows.find((r: any) => r.userId === me.id || r.studentNo === me.studentNo) || null;
    const myRank = mine
      ? {
          rank: mine.rank,
          score: mine.score,
          durationSec: mine.durationSec,
          beatPercent: rows.length > 1 ? Math.round(((rows.length - mine.rank) / (rows.length - 1)) * 100) : 100
        }
      : null;
    return { exams, currentExam, items: rows, myRank, cacheHit: true, cacheMode: 'offline-local' };
  }

  if (p === '/api/v1/v2/student/reports' && method === 'GET') {
    const reports: any[] = [];
    for (const ex of st.boundExams || []) {
      const lbRows = (st.leaderboard || [])
        .filter((x: any) => x.examId === ex.id)
        .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec);
      const myIdx = lbRows.findIndex((x: any) => x.userId === me.id || x.studentNo === me.studentNo);
      if (myIdx >= 0) {
        const mine = lbRows[myIdx];
        const beatPercent = lbRows.length > 1 ? Math.round(((lbRows.length - (myIdx + 1)) / (lbRows.length - 1)) * 100) : 100;
        reports.push({
          attemptId: `v2rep_${ex.id}_${me.id}`,
          examId: ex.id,
          examTitle: ex.title,
          courseName: ex.courseName || 'Web 安全',
          chapterName: ex.chapterName || '',
          score: mine.score,
          totalScore: 100,
          passed: mine.score >= 60,
          rank: myIdx + 1,
          durationSec: mine.durationSec || 960,
          beatPercent,
          wrongCount: 2,
          answerReleased: isAnswerReleased(ex),
          submittedAt: mine.submittedAt || ex.createdAt
        });
      }
    }
    return { items: reports };
  }

  m = p.match(/^\/api\/v1\/v2\/student\/reports\/([\w-]+)$/) || p.match(/^\/api\/v1\/attempts\/([\w-]+)\/result$/);
  if (m && method === 'GET') {
    const id = m[1];
    if (st.attempts && st.attempts[id]) {
      const att = st.attempts[id];
      const lbRows = (st.leaderboard || [])
        .filter((x: any) => x.examId === att.examId)
        .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec);
      const myIdx = lbRows.findIndex((x: any) => x.userId === me.id);
      const rank = myIdx >= 0 ? myIdx + 1 : 1;
      const beatPercent = lbRows.length > 1 ? Math.round(((lbRows.length - rank) / (lbRows.length - 1)) * 100) : 100;
      return {
        attemptId: att.id,
        examTitle: att.examTitle,
        status: 'graded',
        totalScore: att.totalScore,
        passLine: 60,
        totalPassed: att.totalScore >= 60,
        dualPass: att.totalScore >= 60,
        level: att.totalScore >= 85 ? 'excellent' : 'pass',
        submittedAt: att.submittedAt,
        rank,
        durationSec: att.durationSec,
        beatPercent,
        groups: [{ id: 'g1', name: '综合考核知识点', rate: att.totalScore / 100, threshold: 0.6, passed: att.totalScore >= 60 }],
        details: att.details || []
      };
    }
    const ex = (st.boundExams || []).find((e: any) => id.includes(e.id)) || st.boundExams?.[0];
    const lbRows = (st.leaderboard || [])
      .filter((x: any) => x.examId === ex.id)
      .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec);
    const myIdx = lbRows.findIndex((x: any) => x.userId === me.id || x.studentNo === me.studentNo);
    const mine = lbRows[myIdx] || { score: 86, durationSec: 965, submittedAt: ex.createdAt };
    const rank = myIdx >= 0 ? myIdx + 1 : 2;
    const beatPercent = lbRows.length > 1 ? Math.round(((lbRows.length - rank) / (lbRows.length - 1)) * 100) : 75;
    const qs = getExamQuestions(st, ex).slice(0, 8);
    const details = qs.map((q: any, idx: number) => {
      const wrong = idx < 2;
      return {
        qid: q.id,
        type: q.type,
        stem: q.stem,
        options: q.options || [],
        myAnswer: wrong ? (q.answer === 'A' ? 'B' : 'A') : q.answer,
        answer: q.answer,
        analysis: q.analysis || '结合本周安全规范与知识点要点作答。',
        score: q.score || 4,
        awarded: wrong ? 0 : q.score || 4
      };
    });
    return {
      attemptId: id,
      examTitle: ex.title,
      status: 'graded',
      totalScore: mine.score,
      passLine: 60,
      totalPassed: mine.score >= 60,
      dualPass: mine.score >= 60,
      level: mine.score >= 85 ? 'excellent' : 'pass',
      submittedAt: mine.submittedAt || ex.createdAt,
      rank,
      durationSec: mine.durationSec || 965,
      beatPercent,
      groups: [{ id: 'g1', name: ex.chapterName || '核心知识点', rate: mine.score / 100, threshold: 0.6, passed: mine.score >= 60 }],
      details
    };
  }

  /* ===== 管理员端：方案题库 / 发布组卷 / 异常分析 ===== */
  if (p === '/api/v1/v2/admin/publish-hub') {
    const banks = st.banks || [];
    const exams = (st.boundExams || []).map((e: any) => ({ ...e, answerReleased: isAnswerReleased(e) }));
    return {
      courses: st.courses || [],
      plans: st.plans || [],
      banks,
      exams,
      stats: {
        bankCount: banks.length,
        publishedBankCount: banks.filter((b: any) => b.published !== false).length,
        examCount: exams.length,
        releasedAnswerCount: exams.filter((e: any) => e.answerReleased).length
      },
      middleware: { redis: { mode: 'offline-local', hitRate: 96 }, mq: { pending: 0, delivered: (st.teacherNotices || []).length } }
    };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/banks\/([\w-]+)\/preview$/);
  if (m) {
    const bank = (st.banks || []).find((b: any) => b.id === m![1]);
    const qs = (st.bankQuestions && st.bankQuestions[m[1]]) || [];
    const typeFilter = url.searchParams.get('type') || '';
    const filtered = typeFilter ? qs.filter((q: any) => q.type === typeFilter) : qs;
    return { bank, total: filtered.length, items: filtered.slice(0, 40) };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/exams\/([\w-]+)\/preview$/);
  if (m) {
    const ex = (st.boundExams || []).find((e: any) => e.id === m![1]);
    const items = ex ? getExamQuestions(st, ex) : [];
    return { exam: ex, items, totalScore: 100 };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/banks\/([\w-]+)\/publish$/);
  if (m && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === m![1]);
    if (bank) bank.published = body.published !== false;
    saveState(st);
    return { ok: true, bank };
  }

  if (p === '/api/v1/v2/admin/ai-generate-bank' && method === 'POST') {
    const weekKeys: string[] = body.weekKeys || [];
    const matchedBanks = (st.banks || []).filter((b: any) => !weekKeys.length || weekKeys.some((wk) => (b.title || '').includes(wk) || b.weekKey === wk));
    matchedBanks.forEach((b: any) => { b.published = true; });
    saveState(st);
    return {
      count: weekKeys.length || matchedBanks.length || 1,
      totalQuestions: (weekKeys.length || 1) * 420
    };
  }

  if (p === '/api/v1/v2/admin/ai-compose-exam' && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === body.bankId) || st.banks?.[0];
    const newExam = {
      id: `v2ex_offline_${Date.now()}`,
      bankId: bank.id,
      courseId: bank.courseId,
      courseName: bank.courseName,
      chapterName: bank.chapterName,
      title: body.title || `${bank.title} · 周五 20 分钟周考`,
      duration: 20,
      totalScore: 100,
      shuffleQuestion: true,
      endAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      createdAt: new Date().toISOString()
    };
    st.boundExams = [newExam, ...(st.boundExams || [])];
    saveState(st);
    return { exam: newExam, composition: { totalQuestions: 22, wrongBookPickedCount: 5, shuffleQuestion: true } };
  }

  if (p === '/api/v1/v2/admin/plans/upload' && method === 'POST') {
    const newPlan = {
      id: `plan_offline_${Date.now()}`,
      title: body.title || body.fileName || '自定义上传学习方案',
      courseId: body.courseId || 'c_websec',
      courseName: 'Web 安全',
      weekCount: 4,
      totalQuestions: 160,
      uploadedAt: new Date().toISOString(),
      weeks: [
        { weekKey: '第01周', weekLabel: '第01周', chapterName: '基础概念与授权边界', questionCount: 40 },
        { weekKey: '第02周', weekLabel: '第02周', chapterName: '网络协议与流量分析', questionCount: 40 }
      ]
    };
    st.plans = [newPlan, ...(st.plans || [])];
    saveState(st);
    return { plan: newPlan, generatedBanks: 0 };
  }

  if ((p === '/api/v1/v2/admin/anomalies' || p === '/api/v1/v2/teacher/anomalies') && method === 'GET') {
    const eid = url.searchParams.get('examId') || 'ALL';
    const allAnom = (st.anomalies || []).map((a: any) => ({ ...a, timeline: a.timeline || buildAnomalyTimeline(a) }));
    const exams = (st.boundExams || []).map((ex: any) => ({
      id: ex.id,
      title: ex.title,
      totalCount: allAnom.filter((a: any) => a.examId === ex.id).length
    }));
    const items = eid === 'ALL' ? allAnom : allAnom.filter((a: any) => a.examId === eid);
    return {
      exams,
      items,
      summary: {
        total: items.length,
        pendingConfirm: items.filter((x: any) => x.status === 'pending_confirm').length,
        sentToTeacher: items.filter((x: any) => x.status === 'sent_to_teacher').length,
        dismissed: items.filter((x: any) => x.status === 'dismissed').length
      },
      telemetry: {
        totalEvents: 129,
        switchScreenTotal: items.reduce((s: number, x: any) => s + (x.metrics?.switchCount || 0), 0),
        abnormalRate: items.length ? Math.min(100, Math.round((items.length / 8) * 100)) : 0,
        byType: [
          { type: 'same_option', label: '全选同一选项', count: 1 },
          { type: 'random_essay', label: '主观题敷衍乱写', count: 2 },
          { type: 'fast_submit', label: '极速交卷(<2分)', count: 1 },
          { type: 'switch_screen', label: '高频切屏(≥3次)', count: 2 }
        ]
      }
    };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/anomalies\/([\w-]+)\/confirm$/);
  if (m && method === 'POST') {
    const a = (st.anomalies || []).find((x: any) => x.id === m![1]);
    if (!a) throw new Error('异常记录不存在');
    a.status = body.action === 'send_teacher' ? 'sent_to_teacher' : 'dismissed';
    a.timeline = buildAnomalyTimeline(a);
    if (body.action === 'send_teacher') {
      st.teacherNotices = st.teacherNotices || [];
      st.teacherNotices.unshift({
        id: `ntc_${Date.now()}`,
        type: 'anomaly',
        title: `考试异常预警：${a.studentName}（${a.studentNo}）`,
        content: `${a.examTitle} — ${a.aiSummary}`,
        studentId: a.studentId,
        studentName: a.studentName,
        read: false,
        createdAt: new Date().toISOString()
      });
    }
    saveState(st);
    return { ok: true, item: a };
  }

  /* ===== 教师端：学情总览 / 成员 / 关注 / 个人主页 / AI 助手 / 通知 ===== */
  if (p === '/api/v1/v2/teacher/overview') {
    const examBreakdown = (st.boundExams || []).map((ex: any) => {
      const rows = (st.leaderboard || [])
        .filter((x: any) => x.examId === ex.id)
        .sort((a: any, b: any) => b.score - a.score);
      const avgScore = rows.length ? Math.round(rows.reduce((s: number, x: any) => s + x.score, 0) / rows.length) : 0;
      const passRate = rows.length ? Math.round((rows.filter((x: any) => x.score >= 60).length / rows.length) * 100) : 0;
      return {
        examId: ex.id,
        title: ex.title,
        avgScore,
        passRate,
        maxScore: rows[0]?.score || 0,
        participantCount: rows.length,
        anomalyCount: (st.anomalies || []).filter((a: any) => a.examId === ex.id).length,
        topStudents: rows.slice(0, 3)
      };
    });
    const bankBreakdown = (st.banks || []).map((b: any) => ({
      bankId: b.id,
      title: b.title,
      courseName: b.courseName,
      chapterName: b.chapterName,
      questionCount: b.questionCount || 420,
      completionRate: 36,
      avgAccuracy: 81,
      activeStudents: 4,
      totalStudents: CLASS_ROSTER.length
    }));
    return {
      summary: {
        studentCount: CLASS_ROSTER.length,
        avgBankProgress: 36,
        weeklyExamRate: 100,
        avgExamScore: 76,
        wrongRewriteRate: 68,
        totalAnomalies: (st.anomalies || []).length
      },
      examBreakdown,
      bankBreakdown
    };
  }

  if (p === '/api/v1/v2/teacher/members' && method === 'GET') {
    const follows: string[] = (st.teacherFollows && st.teacherFollows[me.id]) || ['u_stu_1', 'u_stu_3'];
    const items = CLASS_ROSTER.map((stu) => {
      const myScores = (st.leaderboard || []).filter((r: any) => r.userId === stu.userId || r.studentNo === stu.studentNo);
      const avgScore = myScores.length ? Math.round(myScores.reduce((s: number, x: any) => s + x.score, 0) / myScores.length) : 78;
      const anomalyCount = (st.anomalies || []).filter((a: any) => a.studentId === stu.userId).length;
      return {
        ...stu,
        avatarUrl: st.userProfiles?.[stu.userId]?.avatarUrl || '',
        bio: st.userProfiles?.[stu.userId]?.bio || stu.bio,
        followed: follows.includes(stu.userId),
        avgScore,
        avgExamScore: avgScore,
        examCount: myScores.length,
        bankCompletion: stu.userId === 'u_stu_3' ? 18 : 62,
        bankRate: stu.userId === 'u_stu_3' ? 18 : 62,
        wrongPending: stu.userId === 'u_stu_3' ? 4 : 1,
        wrongOverdue: stu.userId === 'u_stu_3' ? 2 : 0,
        anomalyCount,
        riskTag: anomalyCount > 0 ? '考场异常' : '',
        riskLevel: anomalyCount > 0 ? 'high' : 'normal'
      };
    });
    return { items, followedCount: items.filter((x) => x.followed).length };
  }

  m = p.match(/^\/api\/v1\/v2\/teacher\/members\/([\w-]+)\/follow$/);
  if (m && method === 'POST') {
    st.teacherFollows = st.teacherFollows || {};
    const list: string[] = st.teacherFollows[me.id] || ['u_stu_1', 'u_stu_3'];
    const uid = m[1];
    const followed = !list.includes(uid);
    st.teacherFollows[me.id] = followed ? [...list, uid] : list.filter((x) => x !== uid);
    saveState(st);
    return { userId: uid, followed };
  }

  m = p.match(/^\/api\/v1\/v2\/teacher\/members\/([\w-]+)\/profile$/);
  if (m && method === 'GET') {
    const uid = m[1];
    const stu = CLASS_ROSTER.find((x) => x.userId === uid) || CLASS_ROSTER[0];
    const follows: string[] = (st.teacherFollows && st.teacherFollows[me.id]) || ['u_stu_1', 'u_stu_3'];
    const examRecords = (st.leaderboard || [])
      .filter((r: any) => r.userId === stu.userId || r.studentNo === stu.studentNo)
      .map((r: any) => {
        const ex = (st.boundExams || []).find((e: any) => e.id === r.examId);
        return {
          examId: r.examId,
          examTitle: ex?.title || '周考测评',
          score: r.score,
          passed: r.score >= 60,
          durationSec: r.durationSec,
          submittedAt: r.submittedAt
        };
      });
    const bankRecords = (st.banks || []).slice(0, 6).map((b: any, i: number) => ({
      bankId: b.id,
      bankTitle: b.title,
      practicedCount: Math.max(8, 36 - i * 4),
      totalCount: 40,
      accuracy: stu.userId === 'u_stu_3' ? 54 : 84 - i * 2
    }));
    const anomalies = (st.anomalies || []).filter((a: any) => a.studentId === stu.userId);
    return {
      student: {
        ...stu,
        avatarUrl: st.userProfiles?.[stu.userId]?.avatarUrl || '',
        bio: st.userProfiles?.[stu.userId]?.bio || stu.bio,
        followed: follows.includes(stu.userId)
      },
      stats: {
        avgScore: examRecords.length ? Math.round(examRecords.reduce((s: number, x: any) => s + x.score, 0) / examRecords.length) : 80,
        examCount: examRecords.length,
        bankCompletion: stu.userId === 'u_stu_3' ? 18 : 65,
        anomalyCount: anomalies.length
      },
      examRecords,
      bankRecords,
      anomalies
    };
  }

  if (p === '/api/v1/v2/teacher/ai-assistant' && method === 'POST') {
    const q = String(body.question || '').trim();
    const targetStu =
      CLASS_ROSTER.find((s) => s.userId === body.studentId) ||
      CLASS_ROSTER.find((s) => q.includes(s.realName) || q.includes(s.studentNo));
    if (targetStu) {
      const scores = (st.leaderboard || []).filter((r: any) => r.userId === targetStu.userId || r.studentNo === targetStu.studentNo);
      const avg = scores.length ? Math.round(scores.reduce((s: number, x: any) => s + x.score, 0) / scores.length) : 78;
      const anoms = (st.anomalies || []).filter((a: any) => a.studentId === targetStu.userId);
      return {
        title: `${targetStu.realName}（${targetStu.studentNo}）学情诊断`,
        studentId: targetStu.userId,
        summary: `累计参加 ${scores.length} 场周考，平均分 ${avg} 分${avg >= 80 ? '，掌握扎实' : '，存在薄弱项'}。`,
        metrics: [
          { label: '周考均分', value: `${avg}分` },
          { label: '参考场次', value: `${scores.length}场` },
          { label: '刷题完成', value: targetStu.userId === 'u_stu_3' ? '18%' : '62%' },
          { label: '异常记录', value: `${anoms.length}例` }
        ],
        highlights: anoms.length
          ? anoms.map((x: any) => `${x.examTitle}：${x.aiSummary}`)
          : ['历次周考作答规范，无异常切屏或敷衍作答记录', '错题重写跟进及时'],
        advice: anoms.length ? '建议重点关注并面谈了解作答态度，督促完成错题本重写。' : '保持每周刷题节奏，可冲击班级前三名。'
      };
    }
    return {
      title: '25网二班全班学情分析',
      summary: `全班共 ${CLASS_ROSTER.length} 名学员，周考参考率 100%，全班平均分 76 分；李明轩（94分）、张予安（86分）稳居前列。`,
      metrics: [
        { label: '班级均分', value: '76分' },
        { label: '参考率', value: '100%' },
        { label: '异常预警', value: `${(st.anomalies || []).length}例` },
        { label: '重点关注', value: '王思远' }
      ],
      highlights: [
        '高风险异常主要集中在王思远（极速交卷、全选同一选项、主观题敷衍）与陈志豪（高频切屏）',
        '第01周「法律与授权边界」与第02周「网络通信基础」高频错题集中'
      ],
      advice: '建议在班会强调考场规范，并对高频错题做 10 分钟集中讲评。'
    };
  }

  if (p === '/api/v1/v2/teacher/notices' && method === 'GET') {
    const items = st.teacherNotices || [];
    return { items, unreadCount: items.filter((x: any) => !x.read).length };
  }

  m = p.match(/^\/api\/v1\/v2\/teacher\/notices\/([\w-]+)\/read$/);
  if (m && method === 'POST') {
    const item = (st.teacherNotices || []).find((x: any) => x.id === m![1]);
    if (item) item.read = true;
    saveState(st);
    return { ok: true };
  }

  if (p === '/api/v1/v2/telemetry/event') return { ok: true };
  if (p === '/api/v1/v2/middleware/status') {
    return { redis: { mode: 'offline-local', hitRate: 96 }, mq: { pending: 0, delivered: (st.teacherNotices || []).length } };
  }

  return { ok: true };
}

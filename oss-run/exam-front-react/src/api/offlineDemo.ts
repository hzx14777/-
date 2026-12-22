/**
 * 离线演示引擎（专供 Android APK 离线演示模式 VITE_OFFLINE_DEMO=true 使用）
 *
 * 无需部署服务器或联网，直接基于本地提取的 13 周 Web 安全真题与三端真实演示数据运行，
 * 所有交互（登录、刷题、错题重写、周考交卷、排行榜、解析报告、头像/简介/密码、管理员发布/异常核实、
 * 教师学情/成员关注/AI 教学助手）均实时响应并持久化到 localStorage。
 */
import seedData from './offlineDemoData.json';
import { getAccess } from './request';
import {
  allocatePaperScoreTable,
  isPaperScorePlanError,
  PAPER_SCORE_WEIGHTS,
  type PaperScoreType
} from '../utils/paperScorePlan';
import { classifyByDifficulty, questionComplexity } from '../utils/paperDifficulty';

const STORAGE_KEY = 'guijing_offline_demo_state_v2';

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

/**
 * 离线名单查询（混合模式用：在线学员 ID 与离线演示用户 ID 命名不同，
 * 需要按姓名 / 学号映射回离线 ID；在线名单拉取失败时也可直接取离线名单兜底）。
 */
export function offlineMembers() {
  return CLASS_ROSTER.map((s) => ({ ...s }));
}

export function findOfflineMember(q: { userId?: string; realName?: string; studentNo?: string } = {}) {
  return (
    CLASS_ROSTER.find(
      (s) =>
        (!!q.userId && s.userId === q.userId) ||
        (!!q.realName && s.realName === q.realName) ||
        (!!q.studentNo && s.studentNo === q.studentNo)
    ) || null
  );
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

/** 种子数据里的用户 ID 是旧命名（u_stu1 / u_teacher1），统一映射到演示账号 ID（u_stu_1 / u_teacher_1） */
function remapSeedUserIds(v: any): any {
  if (Array.isArray(v)) return v.map(remapSeedUserIds);
  if (v && typeof v === 'object') {
    const out: any = {};
    for (const k of Object.keys(v)) {
      const nk = k.replace(/^u_(stu|teacher|admin)(\d+)$/, 'u_$1_$2');
      out[nk] = remapSeedUserIds(v[k]);
    }
    return out;
  }
  if (typeof v === 'string') return v.replace(/^u_(stu|teacher|admin)(\d+)$/, 'u_$1_$2');
  return v;
}

function loadState(): any {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 2) return parsed;
    }
  } catch {
    /* ignore */
  }
  const init: any = {
    version: 2,
    ...remapSeedUserIds(clone(seedData)),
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

/** 读取离线持久化的 AI 难度评分表（按题库 id）；离线评估用确定性估算生成并写入这里 */
function offlineAiScoresOf(st: any, bankId: string): Record<string, number> | null {
  const doc = st && st.aiDifficulty;
  if (doc && doc[bankId] && doc[bankId].scores && typeof doc[bankId].scores === 'object') return doc[bankId].scores;
  return null;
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

/** 当前离线会话的首选角色（混合包判断是否使用在线 AI 服务账号） */
export function offlineCurrentRole(): string {
  const u = currentDemoUser();
  return (u.roles && u.roles[0]) || '';
}

function isAnswerReleased(exam: any): boolean {
  if (!exam) return true;
  if (exam.answerReleased) return true;
  if (exam.endAt) return new Date(exam.endAt).getTime() <= Date.now();
  return true;
}

/** 标准周考题型结构：单选5题(20分) + 多选5题(30分) + 判断10题(20分) + 论述2题(30分) */
const PAPER_STRUCTURE = [
  { type: 'single', need: 5, score: 4 },
  { type: 'multiple', need: 5, score: 6 },
  { type: 'judge', need: 10, score: 2 },
  { type: 'essay', need: 2, score: 15 }
];
const PAPER_TYPE_ORDER = ['single', 'multiple', 'judge', 'essay'];
const PAPER_TYPE_LABEL: Record<string, string> = { single: '单选', multiple: '多选', judge: '判断', essay: '论述' };
const PAPER_TYPE_RANK: Record<string, number> = { single: 0, multiple: 1, judge: 2, essay: 3 };
const MAX_PAPER_COUNT_PER_TYPE = 50;
const MAX_PAPER_TOTAL_QUESTIONS = 100;

/** 单题分值：新试卷同题型统一分值；旧试卷 unitScores[type] 为对象时兼容旧口径；否则回退标准 4/6/2/15 */
function paperScoreOf(q: any, unitScores?: Record<string, any> | null, questionDifficulty?: Record<string, string> | null): number {
  const type = q && q.type;
  const conf = unitScores && type != null ? unitScores[type] : null;
  if (typeof conf === 'number' && conf > 0) return conf;
  if (conf && typeof conf === 'object') {
    const level = (questionDifficulty && String(q.id) && questionDifficulty[String(q.id)]) || 'medium';
    let v = (conf as any)[level];
    if (v == null) {
      if ((conf as any).medium != null) v = (conf as any).medium;
      else v = Object.values(conf as any).find((x: any) => Number(x) > 0);
    }
    if (Number(v) > 0) return Number(v);
  }
  return PAPER_SCORE_WEIGHTS[type as PaperScoreType] || PAPER_STRUCTURE.find((x) => x.type === type)?.score || 15;
}

function shuffleList<T>(list: T[]): T[] {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function countTypesOf(qs: any[]): Record<string, number> {
  const out: Record<string, number> = { single: 0, multiple: 0, judge: 0, essay: 0 };
  (Array.isArray(qs) ? qs : []).forEach((q: any) => {
    if (q && out[q.type] != null) out[q.type] += 1;
  });
  return out;
}

function resolvePaperCounts(qs: any[], input: any): { counts?: Record<string, number>; available?: Record<string, number>; error?: string } {
  const available = countTypesOf(qs);
  const counts: Record<string, number> = {};
  const explicit = input && typeof input === 'object' ? input : null;
  for (const { type, need } of PAPER_STRUCTURE) {
    const label = PAPER_TYPE_LABEL[type];
    const hasInput = explicit && explicit[type] !== undefined && explicit[type] !== null && explicit[type] !== '';
    const raw = hasInput ? Number(explicit[type]) : Math.min(need, available[type] || 0);
    if (!Number.isInteger(raw) || raw < 0) return { error: `${label}题数量必须为不小于 0 的整数` };
    if (raw > (available[type] || 0)) return { error: `${label}题最多可选 ${available[type] || 0} 道（题库现有 ${available[type] || 0} 道）` };
    if (raw > MAX_PAPER_COUNT_PER_TYPE) return { error: `${label}题单卷最多 ${MAX_PAPER_COUNT_PER_TYPE} 道` };
    counts[type] = raw;
  }
  const total = PAPER_TYPE_ORDER.reduce((sum, t) => sum + counts[t], 0);
  if (total <= 0) return { error: '试卷至少需要 1 道题' };
  if (total > MAX_PAPER_TOTAL_QUESTIONS) return { error: `试卷总题量不能超过 ${MAX_PAPER_TOTAL_QUESTIONS} 道` };
  return { counts, available };
}

function pickOfflinePaper(st: any, bankId: string, countsInput?: any, totalScoreInput?: any, _ratiosInput?: any, aiScoresInput?: any) {
  const qs = (st.bankQuestions && st.bankQuestions[bankId]) || [];
  const wrongFreq = new Map<string, number>();
  (st.wrongRewrites || [])
    .filter((w: any) => w && w.bankId === bankId)
    .forEach((w: any) => wrongFreq.set(w.qid, (wrongFreq.get(w.qid) || 0) + (w.wrongCount || 1)));
  const resolved = resolvePaperCounts(qs, countsInput);
  if (resolved.error) throw new Error(resolved.error);
  const resolvedCounts = resolved.counts || {};
  const aiScores = aiScoresInput && typeof aiScoresInput === 'object' ? aiScoresInput : offlineAiScoresOf(st, bankId);
  const classified = classifyByDifficulty(qs, aiScores);
  /* 按目标总分规划各题型统一单题分值（与后端 paper-score.js 同算法；缺省总分时沿用标准 4/6/2/15） */
  const plan = allocatePaperScoreTable(resolvedCounts, totalScoreInput);
  if (isPaperScorePlanError(plan)) throw new Error(plan.error);
  const picked: any[] = [];
  const counts: Record<string, number> = {};
  const questionDifficulty: Record<string, string> = {};
  /* 抽题仅按题型题量 + 高频错题优先，同题型内随机；难度标签不影响抽题与计分 */
  PAPER_STRUCTURE.forEach(({ type }) => {
    const need = resolvedCounts[type] || 0;
    const chosen = shuffleList(
      qs
        .filter((q: any) => q.type === type)
        .slice()
        .sort((a: any, c: any) => (wrongFreq.get(c.id) || 0) - (wrongFreq.get(a.id) || 0))
        .slice(0, need)
    );
    chosen.forEach((q: any) => {
      questionDifficulty[String(q.id)] = classified.map.get(String(q.id)) || 'medium';
    });
    counts[type] = chosen.length;
    picked.push(...chosen);
  });
  const unitScores = plan.unitScores;
  return {
    picked,
    counts,
    available: resolved.available || {},
    unitScores,
    questionDifficulty,
    totalScore: picked.reduce((sum, q: any) => sum + paperScoreOf(q, unitScores), 0),
    wrongFreq,
    wrongBookPickedCount: picked.filter((q: any) => (wrongFreq.get(q.id) || 0) > 0).length
  };
}

function getExamQuestions(st: any, exam: any): any[] {
  const qs = (st.bankQuestions && st.bankQuestions[exam.bankId]) || [];
  /* 已发布试卷按管理员确认的 questionIds 顺序出题（固定题序） */
  if (exam && Array.isArray(exam.questionIds) && exam.questionIds.length) {
    const byId = new Map<string, any>(qs.map((q: any) => [q.id, q]));
    return exam.questionIds
      .map((id: string) => byId.get(id))
      .filter(Boolean)
      .map((q: any) => ({ ...q, score: paperScoreOf(q, exam.unitScores, exam.questionDifficulty) }));
  }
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

function findOngoingAttempt(st: any, userId: string, examId: string): any {
  const atts = Object.values((st && st.attempts) || {}) as any[];
  return atts.find((a) => a && a.examId === examId && a.userId === userId && a.status === 'answering') || null;
}

function typeDistOf(qs: any[]): Record<string, number> {
  const out: Record<string, number> = {};
  qs.forEach((q) => {
    out[q.type] = (out[q.type] || 0) + 1;
  });
  return out;
}

/** 知识点组：客观题组（70 分）+ 主观题组（30 分），与「双达标」判定口径一致 */
function examGroups() {
  return [
    { id: 'g_obj', name: '客观题组（单选/多选/判断）', threshold: 0.6 },
    { id: 'g_essay', name: '主观题组（论述题）', threshold: 0.6 }
  ];
}

/** 与服务端 server.js#buildAttemptReport 字段对齐的成绩报告（供成绩单/历史报告页使用） */
function buildReport(graded: boolean, totalScore: number, fullScore: number, groups: any[], details: any[]) {
  const scorePercent = fullScore > 0 ? Math.min(100, Math.max(0, Math.round((totalScore / fullScore) * 100))) : 0;
  const wrongCount = details.filter((d: any) => Number(d.awarded || 0) < Number(d.score || 0)).length;
  const notPassedGroupCount = groups.filter((g: any) => !g.passed).length;
  const passed = graded && totalScore >= 60 && notPassedGroupCount === 0;
  const verdict = graded ? (passed ? '双达标通过' : '未达到双达标') : '待教师确认';
  const verdictTip = graded
    ? passed
      ? '总分与知识点组均达标，双达标通过。'
      : notPassedGroupCount > 0
        ? `还有 ${notPassedGroupCount} 个知识点组未达标，可再次作答。`
        : '总分未达及格线，可再次作答。'
    : '答卷已提交，成绩待教师确认后生效。';
  return {
    version: 1,
    state: graded ? (passed ? 'graded_pass' : 'graded_fail') : 'pending_teacher',
    graded,
    passed,
    verdict,
    verdictTip,
    fullScore,
    totalScore,
    scorePercent,
    wrongCount,
    notPassedGroupCount,
    passLine: 60,
    aiReference: null,
    generatedAt: new Date().toISOString()
  };
}

function buildResultPayload(st: any, att: any, me: any) {
  const lbRows = (st.leaderboard || [])
    .filter((x: any) => x.examId === att.examId)
    .slice()
    .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec);
  const myIdx = lbRows.findIndex((x: any) => x.userId === me.id || x.studentNo === me.studentNo);
  const rank = myIdx >= 0 ? myIdx + 1 : 1;
  const beatPercent = lbRows.length > 1 ? Math.round(((lbRows.length - rank) / (lbRows.length - 1)) * 100) : 100;
  const details = att.details || [];
  const fullScore = details.reduce((s: number, d: any) => s + Number(d.score || 0), 0) || 100;
  const groups = att.groups && att.groups.length
    ? att.groups
    : [{ id: 'g_obj', name: '综合考核知识点', rate: (att.totalScore || 0) / 100, threshold: 0.6, passed: (att.totalScore || 0) >= 60 }];
  const report = att.report || buildReport(att.status === 'graded', att.totalScore || 0, fullScore, groups, details);
  return {
    attemptId: att.id,
    examId: att.examId,
    examTitle: att.examTitle,
    courseName: att.courseName || 'Web 安全',
    chapterName: att.chapterName || '',
    status: 'graded',
    totalScore: att.totalScore,
    fullScore,
    passLine: 60,
    totalPassed: (att.totalScore || 0) >= 60,
    dualPass: report.passed === true,
    level: (att.totalScore || 0) >= 85 ? 'excellent' : 'pass',
    submittedAt: att.submittedAt,
    rank,
    durationSec: att.durationSec,
    beatPercent,
    groups,
    details,
    report,
    answersLocked: false
  };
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

/** 学员所属院系：离线名册未带 dept 时用演示账号资料补齐，避免学员主页出现「学号 · 」空栏 */
function deptOf(stu: any): string {
  if (stu && stu.dept) return String(stu.dept);
  const u = DEFAULT_USERS.find((x) => x.id === stu?.userId || (!!stu?.studentNo && x.studentNo === stu.studentNo));
  return u ? [u.dept, u.grade].filter(Boolean).join(' · ') : '';
}

/** 教师关注列表：兼容种子数组与按教师 ID 存储的对象结构，首次操作自动迁移为对象结构 */
function followListOf(st: any, me: any): string[] {
  const tf = st.teacherFollows;
  if (tf && !Array.isArray(tf) && typeof tf === 'object' && Array.isArray(tf[me.id])) return tf[me.id];
  const base: string[] = Array.isArray(tf) ? tf : [];
  return Array.from(new Set<string>(['u_stu_1', 'u_stu_3', ...base]));
}

/**
 * 刷题进度读取：兼容种子数据的嵌套结构（practiceProgress[uid][bankId].practicedIds）
 * 与学生端写入的扁平键（practiceProgress[uid:bankId].answeredIds）。
 */
function practiceOf(st: any, uid: string, bankId: string) {
  const pp = st.practiceProgress || {};
  const flat = pp[`${uid}:${bankId}`];
  const nested = pp[uid] && pp[uid][bankId];
  const answeredIds = Array.from(
    new Set<string>([
      ...((nested && (nested.answeredIds || nested.practicedIds)) || []),
      ...((flat && (flat.answeredIds || flat.practicedIds)) || [])
    ])
  );
  const correctIds = Array.from(
    new Set<string>([
      ...((nested && nested.correctIds) || []),
      ...((flat && flat.correctIds) || [])
    ])
  );
  return { answeredIds, correctIds };
}

function publishedBanksOf(st: any): any[] {
  return (st.banks || []).filter((b: any) => b && b.published !== false);
}

function bankTotalOf(st: any, b: any): number {
  return Number(b.questionCount) || ((st.bankQuestions && st.bankQuestions[b.id]) || []).length || 0;
}

/** 学员刷题汇总：学生端题库页 / 教师端学员列表与个人主页 / 教师学情总览共用同一口径 */
function studentProgressOf(st: any, uid: string) {
  let bankDone = 0;
  let bankCorrect = 0;
  let bankTotal = 0;
  const bankHistory = publishedBanksOf(st).map((b: any) => {
    const total = bankTotalOf(st, b);
    const pr = practiceOf(st, uid, b.id);
    const done = Math.min(total || pr.answeredIds.length, pr.answeredIds.length);
    const corr = Math.min(done, pr.correctIds.length);
    bankDone += done;
    bankCorrect += corr;
    bankTotal += total;
    return {
      bankId: b.id,
      title: b.title,
      chapterName: b.chapterName || '',
      total,
      done,
      rate: total ? Math.min(100, Math.round((done / total) * 100)) : 0,
      accuracy: done ? Math.round((corr / done) * 100) : 0
    };
  });
  return {
    bankDone,
    bankCorrect,
    bankTotal,
    bankRate: bankTotal ? Math.min(100, Math.round((bankDone / bankTotal) * 100)) : 0,
    bankAccuracy: bankDone ? Math.round((bankCorrect / bankDone) * 100) : 0,
    bankHistory
  };
}

/** 学员考试成绩记录：从离线共享榜单实时推导，学生端交卷写入后教师端立即可见 */
function studentExamHistoryOf(st: any, stu: any) {
  const rows = (st.leaderboard || []).filter(
    (r: any) => r && (r.userId === stu.userId || (!!stu.studentNo && r.studentNo === stu.studentNo))
  );
  return rows
    .map((r: any) => {
      const ex = (st.boundExams || []).find((e: any) => e.id === r.examId);
      const allRows = (st.leaderboard || [])
        .filter((x: any) => x && x.examId === r.examId)
        .slice()
        .sort((a: any, b: any) => (b.score || 0) - (a.score || 0) || (a.durationSec || 0) - (b.durationSec || 0));
      const rank = allRows.findIndex((x: any) => x.userId === r.userId) + 1;
      const att = r.attemptId && st.attempts ? st.attempts[r.attemptId] : null;
      const details: any[] = (att && att.details) || [];
      const accuracy =
        typeof r.accuracy === 'number'
          ? r.accuracy
          : details.length
            ? Math.round((details.filter((d: any) => Number(d.awarded) >= Number(d.score)).length / details.length) * 100)
            : 0;
      return {
        attemptId: r.attemptId || `lb_${r.examId}_${r.userId}`,
        examId: r.examId,
        examTitle: (ex && ex.title) || '周考测评',
        score: Number(r.score) || 0,
        passed: r.passed !== undefined ? !!r.passed : (Number(r.score) || 0) >= 60,
        rank: rank || '-',
        accuracy,
        durationSec: Number(r.durationSec) || 0,
        submittedAt: r.submittedAt || ''
      };
    })
    .sort((a: any, b: any) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
}

/** 学员派生统计（错题、关注、异常、均分）——教师端列表、主页与规则版 AI 共用 */
function studentDerivedOf(st: any, stu: any, me: any) {
  const progress = studentProgressOf(st, stu.userId);
  const examHistory = studentExamHistoryOf(st, stu);
  const wrongs = (st.wrongRewrites || []).filter((w: any) => w && w.userId === stu.userId);
  const anomalies = (st.anomalies || []).filter((a: any) => a && a.studentId === stu.userId);
  const follows = followListOf(st, me);
  const avgExamScore = examHistory.length
    ? Math.round(examHistory.reduce((s: number, x: any) => s + x.score, 0) / examHistory.length)
    : null;
  return {
    ...progress,
    examHistory,
    wrongs,
    anomalies,
    followed: follows.includes(stu.userId),
    avgExamScore,
    lastExamScore: examHistory.length ? examHistory[0].score : null,
    examCount: examHistory.length,
    wrongCount: wrongs.length,
    wrongPending: wrongs.filter((w: any) => w.rewriteStatus === 'pending').length,
    wrongOverdue: wrongs.filter((w: any) => w.rewriteStatus === 'overdue').length,
    anomalyCount: anomalies.length
  };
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
  /* 仅用于解析路径与查询串，不发起任何请求；用 https 形式避免出现白名单外的 http:// 字面量 */
  const url = new URL(`https://offline.local${rawPath.startsWith('/') ? rawPath : '/' + rawPath}`);
  const p = url.pathname;
  const st = loadState();
  const me = currentDemoUser();

  /* ===== 基础会话与登录 ===== */
  if (p === '/api/v1/health') return { status: 'ok', mode: 'offline-demo' };
  if (p === '/api/v1/meta') return { appName: '桂警智慧考试平台', offlineDemo: true };
  if (p === '/api/v1/auth/logout' || p === '/api/v1/sso/logout') return { ok: true };
  if (p === '/api/v1/me') {
    const prof = (st.userProfiles && st.userProfiles[me.id]) || {};
    return { ...me, avatarUrl: prof.avatarUrl || '', bio: prof.bio || '' };
  }

  /* ===== 反馈问题：学生 / 教师提交反馈，管理员端首页接收并回复 ===== */
  if (p === '/api/v1/v2/feedback' && method === 'POST') {
    const content = String(body.content || '').trim().slice(0, 500);
    if (content.length < 2) throw new Error('请填写至少 2 个字的反馈内容');
    if (!Array.isArray(st.feedback)) st.feedback = [];
    const role = (me.roles && me.roles[0]) || 'student';
    const item = {
      id: `fb_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      userId: me.id,
      realName: me.realName || me.name || me.account,
      account: me.account || '',
      studentNo: me.studentNo || '',
      role,
      roleLabel: role === 'teacher' ? '教师' : role === 'admin' ? '管理员' : '学生',
      category: String(body.category || '其他').trim().slice(0, 20) || '其他',
      content,
      createdAt: new Date().toISOString(),
      read: false,
      readAt: '',
      reply: '',
      repliedAt: '',
      replyRead: false
    };
    st.feedback.unshift(item);
    saveState(st);
    return item;
  }
  if (p === '/api/v1/v2/feedback/mine' && method === 'GET') {
    const items = (st.feedback || []).filter((x: any) => x.userId === me.id);
    return { items, unreadReplyCount: items.filter((x: any) => x.reply && !x.replyRead).length };
  }
  if (p === '/api/v1/v2/feedback/mine/read' && method === 'POST') {
    let changed = false;
    (st.feedback || []).forEach((x: any) => {
      if (x.userId === me.id && x.reply && !x.replyRead) {
        x.replyRead = true;
        changed = true;
      }
    });
    if (changed) saveState(st);
    return { ok: true };
  }
  if (p === '/api/v1/v2/admin/feedback' && method === 'GET') {
    if (!(me.roles || []).includes('admin')) throw new Error('仅管理员可查看反馈问题');
    const items = st.feedback || [];
    return { unreadCount: items.filter((x: any) => !x.read).length, items };
  }
  const fbReadMatch = p.match(/^\/api\/v1\/v2\/admin\/feedback\/([\w-]+)\/read$/);
  if (fbReadMatch && method === 'POST') {
    if (!(me.roles || []).includes('admin')) throw new Error('仅管理员可执行该操作');
    const item = (st.feedback || []).find((x: any) => x.id === fbReadMatch[1]);
    if (!item) throw new Error('反馈不存在');
    item.read = true;
    item.readAt = new Date().toISOString();
    saveState(st);
    return item;
  }
  const fbReplyMatch = p.match(/^\/api\/v1\/v2\/admin\/feedback\/([\w-]+)\/reply$/);
  if (fbReplyMatch && method === 'POST') {
    if (!(me.roles || []).includes('admin')) throw new Error('仅管理员可执行该操作');
    const reply = String(body.reply || '').trim().slice(0, 500);
    if (!reply) throw new Error('请输入回复内容');
    const item = (st.feedback || []).find((x: any) => x.id === fbReplyMatch[1]);
    if (!item) throw new Error('反馈不存在');
    item.reply = reply;
    item.repliedAt = new Date().toISOString();
    item.read = true;
    item.readAt = item.readAt || item.repliedAt;
    item.replyRead = false;
    saveState(st);
    return item;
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
    const exams = (st.boundExams || []).map((e: any) => {
      const ongoing = findOngoingAttempt(st, me.id, e.id);
      return {
        id: e.id,
        title: e.title,
        courseId: e.courseId,
        courseName: e.courseName,
        chapterName: e.chapterName,
        duration: e.duration || 20,
        totalScore: 100,
        passLine: 60,
        unlocked: true,
        status: 'published',
        questionCount: 22,
        type: 'weekly',
        startAt: e.startAt,
        endAt: e.endAt,
        ongoingAttemptId: ongoing ? ongoing.id : undefined
      };
    });
    return { exams };
  }

  if (p === '/api/v1/v2/student/banks') {
    let practicedTotal = 0;
    const courses = (st.courses || []).map((c: any) => {
      const chapters = (st.banks || [])
        .filter((b: any) => b.courseId === c.id && b.published !== false)
        .map((b: any) => {
          const pr = practiceOf(st, me.id, b.id);
          const boundEx = (st.boundExams || []).find((ex: any) => ex.bankId === b.id);
          const qTotal = bankTotalOf(st, b);
          const practiced = Math.min(qTotal || pr.answeredIds.length, pr.answeredIds.length);
          practicedTotal += practiced;
          const correctRate = practiced ? Math.round((pr.correctIds.length / practiced) * 100) : 0;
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
    return {
      courses,
      summary: {
        practicedToday: practicedTotal,
        totalBanks: publishedBanksOf(st).length
      }
    };
  }

  let m = p.match(/^\/api\/v1\/v2\/student\/banks\/([\w-]+)\/questions$/);
  if (m && method === 'GET') {
    const bankId = m[1];
    const bank = (st.banks || []).find((b: any) => b.id === bankId) || { id: bankId, title: '章节题库' };
    const limit = Number(url.searchParams.get('limit') || 50);
    const qs = ((st.bankQuestions && st.bankQuestions[bankId]) || []).slice(0, limit);
    const pr = practiceOf(st, me.id, bankId);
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

    /* checkOnly：只做判定核对，不写刷题进度与错题本（重选场景由页面调用） */
    if (body.checkOnly) return { correct, answer: q.answer, analysis: q.analysis };

    const pk = `${me.id}:${bankId}`;
    const prev = practiceOf(st, me.id, bankId);
    st.practiceProgress = st.practiceProgress || {};
    const answered = new Set<string>(prev.answeredIds);
    const correctSet = new Set<string>(prev.correctIds);
    answered.add(q.id);
    if (correct) correctSet.add(q.id);
    st.practiceProgress[pk] = {
      answeredIds: Array.from(answered),
      correctIds: Array.from(correctSet),
      updatedAt: new Date().toISOString()
    };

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
    /* checkOnly：只核对答案，不重复写错题状态 */
    if (body.checkOnly) return { correct, answer: w.answer, analysis: w.analysis, rewriteStatus: w.rewriteStatus };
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
    const qs = getExamQuestions(st, ex);
    const ongoing = findOngoingAttempt(st, me.id, ex.id);
    return {
      id: ex.id,
      title: ex.title,
      courseId: ex.courseId,
      courseName: ex.courseName,
      chapterId: ex.chapterId,
      chapterName: ex.chapterName,
      bankId: ex.bankId,
      type: 'weekly',
      duration: ex.duration || 20,
      totalScore: 100,
      passLine: 60,
      questionCount: qs.length,
      unlocked: true,
      lockReason: '',
      lockType: '',
      startAt: ex.startAt,
      endAt: ex.endAt,
      ongoingAttemptId: ongoing ? ongoing.id : null,
      bestAttemptId: null,
      rules: {
        shuffleQuestion: false,
        allowBacktrack: true,
        autoReleaseAnswers: true,
        answerPolicy: 'after_submit',
        cheatLevel: 'medium',
        cheatLeaveLimit: 2
      },
      eligibility: { source: 'none', decision: 'allow', unlockThreshold: 0, progress: 100 },
      groups: examGroups(),
      history: [],
      typeDist: typeDistOf(qs),
      description: '单选5题(20分) + 多选5题(30分) + 判断10题(20分) + 论述2题(30分)，按管理员发布的题序作答。',
      paperDesc: '22 题 · 100 分 · 20 分钟；交卷后客观题立即判分，主观题由本地规则初评。',
      remark: ''
    };
  }

  m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/attempts$/);
  if (m && method === 'POST') {
    const ex = (st.boundExams || []).find((e: any) => e.id === m![1]) || st.boundExams?.[0];
    const existing = findOngoingAttempt(st, me.id, ex.id);
    if (existing) return { attemptId: existing.id, id: existing.id, resumed: true, status: 'answering' };
    const attemptId = `att_offline_${Date.now()}`;
    const qs = getExamQuestions(st, ex).map((q: any) => ({ ...q, qid: q.id }));
    st.attempts = st.attempts || {};
    st.attempts[attemptId] = {
      id: attemptId,
      examId: ex.id,
      examTitle: ex.title,
      courseName: ex.courseName || 'Web 安全',
      chapterName: ex.chapterName || '',
      userId: me.id,
      userName: me.realName,
      duration: ex.duration || 20,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + (ex.duration || 20) * 60 * 1000).toISOString(),
      questions: qs,
      answers: {},
      status: 'answering'
    };
    saveState(st);
    return { attemptId, id: attemptId, status: 'answering' };
  }

  m = p.match(/^\/api\/v1\/attempts\/([\w-]+)$/);
  if (m && method === 'GET') {
    const att = st.attempts?.[m[1]];
    if (!att) throw new Error('答卷不存在');
    const deadlineMs = att.deadlineAt ? new Date(att.deadlineAt).getTime() : Date.now() + att.duration * 60 * 1000;
    const questions = (att.questions || []).map((q: any) => ({
      qid: q.qid || q.id,
      id: q.id || q.qid,
      type: q.type,
      stem: q.stem,
      options: q.options || [],
      score: q.score,
      groupName: q.type === 'essay' ? '主观题组（论述题）' : '客观题组（单选/多选/判断）'
    }));
    return {
      id: att.id,
      attemptId: att.id,
      examId: att.examId,
      examTitle: att.examTitle,
      userName: me.realName,
      status: att.status,
      duration: att.duration,
      startedAt: att.startedAt,
      deadlineAt: att.deadlineAt,
      remainSeconds: att.status === 'answering' ? Math.max(0, Math.round((deadlineMs - Date.now()) / 1000)) : 0,
      allowBacktrack: true,
      answers: att.answers || {},
      questions,
      items: questions,
      groups: examGroups(),
      events: [],
      submitCause: att.submitCause || ''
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
    if (att.status !== 'answering') {
      return { attemptId: att.id, id: att.id, totalScore: att.totalScore, status: att.status, message: '已交卷', already: true };
    }
    att.answers = { ...(att.answers || {}), ...(body.answers || {}) };
    let totalScore = 0;
    let objScore = 0;
    let objFull = 0;
    let essayScore = 0;
    let essayFull = 0;
    const details = att.questions.map((q: any) => {
      const myAns = att.answers[q.id];
      const isEssay = q.type === 'essay';
      const txt = String(myAns || '').trim();
      /* 离线本地判分规则：客观题答案精确匹配；论述题作答完整（≥10 字）得满分，过短按 50% 给分——与 1.2.0 离线演示口径一致 */
      const ok = isEssay ? txt.length >= 10 : normalizeAns(myAns) === normalizeAns(q.answer);
      const awarded = ok ? q.score : isEssay && txt.length > 0 ? Math.round(q.score * 0.5) : 0;
      totalScore += awarded;
      if (isEssay) {
        essayScore += awarded;
        essayFull += q.score;
      } else {
        objScore += awarded;
        objFull += q.score;
      }
      if (!ok) {
        st.wrongRewrites = st.wrongRewrites || [];
        if (!st.wrongRewrites.some((w: any) => w.userId === me.id && w.qid === q.id)) {
          st.wrongRewrites.unshift({
            userId: me.id,
            qid: q.id,
            sourceType: 'exam',
            sourceId: att.examId,
            sourceTitle: att.examTitle,
            courseName: att.courseName || 'Web 安全',
            chapterName: att.chapterName || '',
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
        awarded,
        wrong: awarded < q.score,
        groupName: isEssay ? '主观题组（论述题）' : '客观题组（单选/多选/判断）'
      };
    });
    const groups = [
      {
        id: 'g_obj',
        name: '客观题组（单选/多选/判断）',
        rate: objFull ? objScore / objFull : 0,
        threshold: 0.6,
        passed: objFull > 0 && objScore / objFull >= 0.6
      },
      {
        id: 'g_essay',
        name: '主观题组（论述题）',
        rate: essayFull ? essayScore / essayFull : 0,
        threshold: 0.6,
        passed: essayFull > 0 && essayScore / essayFull >= 0.6
      }
    ];
    const fullScore = details.reduce((s: number, d: any) => s + Number(d.score || 0), 0) || 100;
    att.status = 'graded';
    att.totalScore = totalScore;
    att.fullScore = fullScore;
    att.submittedAt = new Date().toISOString();
    att.details = details;
    att.groups = groups;
    att.report = buildReport(true, totalScore, fullScore, groups, details);
    att.dualPass = att.report.passed;
    const durationSec = Math.max(30, Math.round((Date.now() - new Date(att.startedAt).getTime()) / 1000));
    att.durationSec = durationSec;

    st.leaderboard = st.leaderboard || [];
    const idx = st.leaderboard.findIndex((r: any) => r.examId === att.examId && r.userId === me.id);
    const oks = details.filter((d: any) => !d.wrong).length;
    const lbRow = {
      attemptId: att.id,
      examId: att.examId,
      userId: me.id,
      realName: me.realName,
      studentNo: me.studentNo,
      score: totalScore,
      passed: totalScore >= 60,
      accuracy: details.length ? Math.round((oks / details.length) * 100) : 0,
      durationSec,
      submittedAt: att.submittedAt
    };
    if (idx >= 0) st.leaderboard[idx] = lbRow;
    else st.leaderboard.push(lbRow);

    saveState(st);
    return { attemptId: att.id, id: att.id, totalScore, status: 'graded', message: '已交卷' };
  }

  /* ===== 历史评分报告（/api/v1/records，1.3.0 起替代旧 V2 演示报告） ===== */
  if (p === '/api/v1/records' && method === 'GET') {
    const items: any[] = [];
    const atts = Object.values(st.attempts || {}) as any[];
    atts
      .filter((a) => a && a.userId === me.id && a.status === 'graded')
      .sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')))
      .forEach((att) => {
        const res = buildResultPayload(st, att, me);
        items.push({
          attemptId: att.id,
          examId: att.examId,
          examTitle: att.examTitle,
          courseName: att.courseName || 'Web 安全',
          chapterName: att.chapterName || '',
          score: res.totalScore,
          totalScore: res.totalScore,
          fullScore: res.fullScore,
          status: 'graded',
          canViewReport: true,
          rank: res.rank,
          beatPercent: res.beatPercent,
          durationSec: res.durationSec,
          submittedAt: res.submittedAt,
          wrongCount: res.report.wrongCount,
          report: res.report
        });
      });
    /* 内置演示数据：没有本地答卷的历次周考，用内置榜单成绩生成历史报告（可直接点开查看逐题回顾） */
    const doneExamIds = new Set(items.map((i) => i.examId));
    for (const ex of st.boundExams || []) {
      if (ex.id === 'ex_v2_42f02263' || doneExamIds.has(ex.id)) continue;
      const lbRows = (st.leaderboard || [])
        .filter((x: any) => x.examId === ex.id)
        .slice()
        .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec);
      const myIdx = lbRows.findIndex((x: any) => x.userId === me.id || x.studentNo === me.studentNo);
      if (myIdx < 0) continue;
      const mine = lbRows[myIdx];
      const rank = myIdx + 1;
      const beatPercent = lbRows.length > 1 ? Math.round(((lbRows.length - rank) / (lbRows.length - 1)) * 100) : 100;
      const groups = [{ id: 'g1', name: ex.chapterName || '核心知识点', rate: mine.score / 100, threshold: 0.6, passed: mine.score >= 60 }];
      const report = buildReport(true, mine.score, 100, groups, [{ score: 100, awarded: mine.score }]);
      items.push({
        attemptId: `rep_seed_${ex.id}_${me.id}`,
        examId: ex.id,
        examTitle: ex.title,
        courseName: ex.courseName || 'Web 安全',
        chapterName: ex.chapterName || '',
        score: mine.score,
        totalScore: mine.score,
        fullScore: 100,
        status: 'graded',
        canViewReport: true,
        rank,
        beatPercent,
        durationSec: mine.durationSec || 960,
        submittedAt: mine.submittedAt || ex.startAt || new Date().toISOString(),
        wrongCount: report.wrongCount,
        report
      });
    }
    return { items, total: items.length, page: 1, pageSize: 50 };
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
      answerReleased: isAnswerReleased(e),
      participantCount: (st.leaderboard || []).filter((x: any) => x.examId === e.id).length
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
      return buildResultPayload(st, st.attempts[id], me);
    }
    /* 内置历史成绩：按 attemptId 中的考试 ID 定位考试，生成可查看的成绩单与逐题回顾 */
    const ex = (st.boundExams || []).find((e: any) => id.includes(e.id)) || st.boundExams?.[0];
    const lbRows = (st.leaderboard || [])
      .filter((x: any) => x.examId === ex.id)
      .slice()
      .sort((a: any, b: any) => b.score - a.score || a.durationSec - b.durationSec);
    const myIdx = lbRows.findIndex((x: any) => x.userId === me.id || x.studentNo === me.studentNo);
    const mine = lbRows[myIdx] || { score: 86, durationSec: 965, submittedAt: ex.startAt };
    const totalScore = mine.score;
    const rank = myIdx >= 0 ? myIdx + 1 : 2;
    const beatPercent = lbRows.length > 1 ? Math.round(((lbRows.length - rank) / (lbRows.length - 1)) * 100) : 75;
    const qs = getExamQuestions(st, ex);
    /* 让逐题得分之和等于历史总分：从高到低扣减失分题（保证「只看错题」与总分口径一致） */
    let deficit = Math.max(0, 100 - totalScore);
    const details = qs.map((q: any) => {
      let awarded = q.score;
      if (deficit > 0 && q.score <= deficit) {
        deficit -= q.score;
        awarded = 0;
      }
      return {
        qid: q.id,
        type: q.type,
        stem: q.stem,
        options: q.options || [],
        myAnswer: awarded === 0 ? (q.answer === 'A' ? 'B' : q.answer === 'B' ? 'A' : q.answer === 'T' ? 'F' : q.answer) : q.answer,
        answer: q.answer,
        analysis: q.analysis || '结合本周安全规范与知识点要点作答。',
        score: q.score,
        awarded,
        wrong: awarded < q.score,
        groupName: q.type === 'essay' ? '主观题组（论述题）' : '客观题组（单选/多选/判断）'
      };
    });
    const groups = [{ id: 'g1', name: ex.chapterName || '核心知识点', rate: totalScore / 100, threshold: 0.6, passed: totalScore >= 60 }];
    const report = buildReport(true, totalScore, 100, groups, details);
    return {
      attemptId: id,
      examId: ex.id,
      examTitle: ex.title,
      courseName: ex.courseName || 'Web 安全',
      chapterName: ex.chapterName || '',
      status: 'graded',
      totalScore,
      fullScore: 100,
      passLine: 60,
      totalPassed: totalScore >= 60,
      dualPass: report.passed,
      level: totalScore >= 85 ? 'excellent' : 'pass',
      submittedAt: mine.submittedAt || ex.startAt,
      rank,
      durationSec: mine.durationSec || 965,
      beatPercent,
      groups,
      details,
      report,
      answersLocked: false
    };
  }

  /* ===== 管理员端：方案题库 / 发布组卷 / 异常分析 ===== */
  if (p === '/api/v1/v2/admin/publish-hub') {
    const withTypeCounts = url.searchParams.get('typeCounts') === '1';
    const banks = (st.banks || []).map((b: any) =>
      withTypeCounts ? { ...b, typeCounts: countTypesOf((st.bankQuestions && st.bankQuestions[b.id]) || []) } : b
    );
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
    const byType = countTypesOf(qs);
    const typeFilter = url.searchParams.get('type') || '';
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const pageSize = Math.min(50, Math.max(5, Number(url.searchParams.get('pageSize')) || 20));
    const filtered = typeFilter ? qs.filter((q: any) => q.type === typeFilter) : qs;
    return {
      bank,
      byType,
      total: filtered.length,
      page,
      pageSize,
      items: filtered.slice((page - 1) * pageSize, page * pageSize)
    };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/exams\/([\w-]+)\/preview$/);
  if (m) {
    const ex = (st.boundExams || []).find((e: any) => e.id === m![1]);
    const items = ex ? getExamQuestions(st, ex) : [];
    return { exam: ex, items, totalScore: items.reduce((sum: number, q: any) => sum + Number(q.score || 0), 0) };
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

  /* 离线 AI 难度评估：不联网，用题目复杂度做确定性估算（1–5 分），接口形状与在线一致，界面标「本地估算」 */
  if (p === '/api/v1/v2/admin/ai/difficulty' && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === body.bankId);
    if (!bank) throw new Error('绑定的题库不存在');
    const allQs = (st.bankQuestions && st.bankQuestions[bank.id]) || [];
    const cached = offlineAiScoresOf(st, bank.id);
    if (cached && !body.force) {
      const items = allQs.map((q: any) => ({ id: String(q.id), type: String(q.type || ''), difficulty: cached[String(q.id)] ?? 3, source: 'cache' }));
      return {
        bankId: bank.id, model: 'offline-estimate', aiAvailable: false, fallbackReason: 'offline_demo',
        cache: { total: allQs.length, hit: allQs.length, miss: 0, aiScored: allQs.length, failed: 0 },
        usage: { prompt_tokens: 0, completion_tokens: 0 }, byType: {}, items, scores: cached
      };
    }
    const scores: Record<string, number> = {};
    const items = allQs.map((q: any) => {
      const c = questionComplexity(q);
      const d = Math.max(1, Math.min(5, Math.round((1 + c / 18) * 10) / 10));
      scores[String(q.id)] = d;
      return { id: String(q.id), type: String(q.type || ''), difficulty: d, source: 'offline_estimate' };
    });
    if (!st.aiDifficulty || typeof st.aiDifficulty !== 'object') st.aiDifficulty = {};
    st.aiDifficulty[bank.id] = { scores, at: Date.now() };
    saveState(st);
    return {
      bankId: bank.id, model: 'offline-estimate', aiAvailable: false, fallbackReason: 'offline_demo',
      cache: { total: allQs.length, hit: 0, miss: allQs.length, aiScored: allQs.length, failed: 0 },
      usage: { prompt_tokens: 0, completion_tokens: 0 }, byType: {}, items, scores
    };
  }

  if (p === '/api/v1/v2/admin/exams/draft' && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === body.bankId);
    if (!bank) throw new Error('绑定的题库不存在');
    const {
      picked,
      counts,
      available,
      unitScores,
      questionDifficulty,
      totalScore,
      wrongFreq,
      wrongBookPickedCount
    } = pickOfflinePaper(st, bank.id, body.counts, body.totalScore, undefined, body.aiScores);
    if (!picked.length) throw new Error('题库暂无可用试题，无法生成试卷');
    return {
      bankId: bank.id,
      bankTitle: bank.title,
      title: body.title || `${bank.title} · 周五 20 分钟周考`,
      duration: 20,
      totalScore,
      questionOrder: 'default',
      items: picked.map((q: any, idx: number) => ({
        no: idx + 1,
        id: q.id,
        type: q.type,
        difficulty: questionDifficulty[String(q.id)] || '',
        stem: q.stem,
        options: q.options || [],
        answer: q.answer,
        analysis: q.analysis || '',
        score: paperScoreOf(q, unitScores, questionDifficulty),
        wrongCount: wrongFreq.get(q.id) || 0
      })),
      availableByType: available,
      composition: {
        single: counts.single,
        multiple: counts.multiple,
        judge: counts.judge,
        essay: counts.essay,
        totalQuestions: picked.length,
        totalScore,
        duration: 20,
        wrongBookPickedCount,
        bankId: bank.id,
        bankTitle: bank.title,
        unitScores,
        questionDifficulty
      }
    };
  }

  if (p === '/api/v1/v2/admin/exams/publish' && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === body.bankId);
    if (!bank) throw new Error('绑定的题库不存在');
    const allBankQs = (st.bankQuestions && st.bankQuestions[bank.id]) || [];
    const wrongFreq = new Map<string, number>();
    (st.wrongRewrites || [])
      .filter((w: any) => w && w.bankId === bank.id)
      .forEach((w: any) => wrongFreq.set(w.qid, (wrongFreq.get(w.qid) || 0) + (w.wrongCount || 1)));
    const ids: string[] = Array.isArray(body.questionIds) ? body.questionIds.map((x: any) => String(x)) : [];
    if (!ids.length) throw new Error('缺少试卷题目排布，请先生成试卷');
    const byId = new Map<string, any>(allBankQs.map((q: any) => [q.id, q]));
    const rawOrdered = ids.map((id) => byId.get(id));
    if (new Set(ids).size !== ids.length || rawOrdered.some((q) => !q)) {
      throw new Error('试卷题目排布无效，请重新生成试卷');
    }
    const ordered = rawOrdered as any[];
    if (ordered.length > MAX_PAPER_TOTAL_QUESTIONS) {
      throw new Error(`试卷总题量不能超过 ${MAX_PAPER_TOTAL_QUESTIONS} 道`);
    }
    /* 整卷题型顺序必须固定 单选 → 多选 → 判断 → 论述，仅允许同题型内部调整 */
    let lastRank = -1;
    for (const q of ordered) {
      const rank = PAPER_TYPE_RANK[q.type];
      if (rank == null) throw new Error('试卷包含未知题型，请重新生成试卷');
      if (rank < lastRank) throw new Error('试卷题型顺序必须为 单选 → 多选 → 判断 → 论述，请重新调整题序');
      lastRank = rank;
    }
    const actualByType = countTypesOf(ordered);
    /* 按最终题量 + 管理员确认的总分规划各题型统一单题分值；难度标签仅用于展示（与后端同一算法） */
    const publishAiScores = body.aiScores && typeof body.aiScores === 'object' ? body.aiScores : offlineAiScoresOf(st, bank.id);
    const classified = classifyByDifficulty(allBankQs, publishAiScores);
    const questionDifficulty: Record<string, string> = {};
    for (const q of ordered) {
      questionDifficulty[String(q.id)] = classified.map.get(String(q.id)) || 'medium';
    }
    const scorePlan = allocatePaperScoreTable(actualByType, body.totalScore);
    if (isPaperScorePlanError(scorePlan)) throw new Error(scorePlan.error);
    const unitScores = scorePlan.unitScores;
    const totalScore = ordered.reduce((sum, q) => sum + paperScoreOf(q, unitScores), 0);
    const wrongBookPickedCount = ordered.filter((q) => (wrongFreq.get(q.id) || 0) > 0).length;
    const newExam = {
      id: `v2ex_offline_${Date.now()}`,
      bankId: bank.id,
      bankTitle: bank.title,
      courseId: bank.courseId,
      courseName: bank.courseName,
      chapterId: bank.chapterId,
      chapterName: bank.chapterName,
      title: body.title || `${bank.title} · 周五 20 分钟周考`,
      duration: 20,
      totalScore,
      unitScores,
      questionDifficulty,
      wrongBookPickedCount,
      questionIds: ordered.map((q) => q.id),
      questionOrder: 'custom',
      shuffleQuestion: false,
      startAt: new Date().toISOString(),
      endAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      createdAt: new Date().toISOString()
    };
    st.boundExams = [newExam, ...(st.boundExams || [])];
    saveState(st);
    return {
      exam: newExam,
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
    };
  }

  /* 试卷库（离线）：生成试卷移交入库 → 预览 / 发布 */
  if (p === '/api/v1/v2/admin/exams/library' && method === 'GET') {
    const items = ((st.paperLibrary || []) as any[]).map((e) => ({
      id: e.id,
      title: e.title,
      bankId: e.bankId,
      bankTitle: e.bankTitle,
      courseName: e.courseName || '',
      chapterName: e.chapterName || '',
      questionCount: e.questionCount || (e.questionIds || []).length,
      totalScore: e.totalScore,
      duration: e.duration || 20,
      status: e.status || 'draft',
      createdAt: e.createdAt,
      publishedAt: e.publishedAt || '',
      publishedExamId: e.publishedExamId || '',
      publishedExamTitle: e.publishedExamTitle || ''
    }));
    return { items, total: items.length, draftCount: items.filter((x) => x.status !== 'published').length };
  }

  if (p === '/api/v1/v2/admin/exams/library' && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === body.bankId);
    if (!bank) throw new Error('绑定的题库不存在');
    const allBankQs: any[] = (st.bankQuestions && st.bankQuestions[bank.id]) || [];
    const ids: string[] = Array.isArray(body.questionIds) ? body.questionIds.map((x: any) => String(x)) : [];
    if (!ids.length) throw new Error('缺少试卷题目排布，请先生成试卷');
    const byId = new Map<string, any>(allBankQs.map((q: any) => [q.id, q]));
    const ordered = ids.map((id) => byId.get(id));
    if (new Set(ids).size !== ids.length || ordered.some((q) => !q)) throw new Error('试卷题目排布无效，请重新生成试卷');
    if (ordered.length > MAX_PAPER_TOTAL_QUESTIONS) throw new Error(`试卷总题量不能超过 ${MAX_PAPER_TOTAL_QUESTIONS} 道`);
    let lastRank = -1;
    for (const q of ordered as any[]) {
      const rank = PAPER_TYPE_RANK[q.type];
      if (rank == null) throw new Error('试卷包含未知题型，请重新生成试卷');
      if (rank < lastRank) throw new Error('试卷题型顺序必须为 单选 → 多选 → 判断 → 论述，请重新调整题序');
      lastRank = rank;
    }
    const qs = ordered as any[];
    const actualByType = countTypesOf(qs);
    const scorePlan = allocatePaperScoreTable(actualByType, body.totalScore);
    if (isPaperScorePlanError(scorePlan)) throw new Error(scorePlan.error);
    const unitScores = scorePlan.unitScores;
    const totalScore = qs.reduce((sum, q) => sum + paperScoreOf(q, unitScores), 0);
    const classified = classifyByDifficulty(allBankQs, offlineAiScoresOf(st, bank.id));
    const questionDifficulty: Record<string, string> = {};
    for (const q of qs) questionDifficulty[String(q.id)] = classified.map.get(String(q.id)) || 'medium';
    const wrongFreq = new Map<string, number>();
    (st.wrongRewrites || [])
      .filter((w: any) => w && w.bankId === bank.id)
      .forEach((w: any) => wrongFreq.set(w.qid, (wrongFreq.get(w.qid) || 0) + (w.wrongCount || 1)));
    const wrongBookPickedCount = qs.filter((q) => (wrongFreq.get(q.id) || 0) > 0).length;
    const entry = {
      id: `pl_offline_${Date.now()}`,
      title: String(body.title || `${bank.title} · 周五 20 分钟周考`).trim(),
      bankId: bank.id,
      bankTitle: bank.title,
      courseId: bank.courseId,
      courseName: bank.courseName,
      chapterId: bank.chapterId,
      chapterName: bank.chapterName,
      questionIds: qs.map((q) => q.id),
      questionCount: qs.length,
      totalScore,
      duration: 20,
      unitScores,
      questionDifficulty,
      composition: {
        single: actualByType.single,
        multiple: actualByType.multiple,
        judge: actualByType.judge,
        essay: actualByType.essay,
        totalQuestions: qs.length,
        totalScore,
        duration: 20,
        wrongBookPickedCount,
        bankId: bank.id,
        bankTitle: bank.title,
        unitScores
      },
      status: 'draft',
      createdAt: new Date().toISOString(),
      publishedAt: '',
      publishedExamId: '',
      publishedExamTitle: ''
    };
    st.paperLibrary = [entry, ...((st.paperLibrary || []) as any[])];
    saveState(st);
    return {
      item: {
        id: entry.id,
        title: entry.title,
        bankId: entry.bankId,
        bankTitle: entry.bankTitle,
        courseName: entry.courseName,
        chapterName: entry.chapterName,
        questionCount: entry.questionCount,
        totalScore: entry.totalScore,
        duration: entry.duration,
        status: entry.status,
        createdAt: entry.createdAt,
        publishedAt: '',
        publishedExamId: '',
        publishedExamTitle: ''
      }
    };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)$/);
  if (m && method === 'GET') {
    const entry = ((st.paperLibrary || []) as any[]).find((x) => x.id === m![1]);
    if (!entry) throw new Error('试卷不存在');
    const allBankQs: any[] = (st.bankQuestions && st.bankQuestions[entry.bankId]) || [];
    const byId = new Map<string, any>(allBankQs.map((q: any) => [q.id, q]));
    const wrongFreq = new Map<string, number>();
    (st.wrongRewrites || [])
      .filter((w: any) => w && w.bankId === entry.bankId)
      .forEach((w: any) => wrongFreq.set(w.qid, (wrongFreq.get(w.qid) || 0) + (w.wrongCount || 1)));
    const items = (entry.questionIds || [])
      .map((id: string) => byId.get(id))
      .filter(Boolean)
      .map((q: any, idx: number) => ({
        no: idx + 1,
        id: q.id,
        type: q.type,
        difficulty: (entry.questionDifficulty && entry.questionDifficulty[String(q.id)]) || '',
        stem: q.stem,
        options: q.options || [],
        answer: q.answer,
        analysis: q.analysis || '',
        score: paperScoreOf(q, entry.unitScores),
        wrongCount: wrongFreq.get(q.id) || 0
      }));
    return {
      paper: {
        id: entry.id,
        title: entry.title,
        bankId: entry.bankId,
        bankTitle: entry.bankTitle,
        courseName: entry.courseName || '',
        chapterName: entry.chapterName || '',
        questionCount: entry.questionCount || items.length,
        totalScore: entry.totalScore,
        duration: entry.duration || 20,
        status: entry.status || 'draft',
        createdAt: entry.createdAt,
        publishedAt: entry.publishedAt || '',
        publishedExamId: entry.publishedExamId || '',
        publishedExamTitle: entry.publishedExamTitle || '',
        items
      },
      composition: entry.composition || {}
    };
  }

  m = p.match(/^\/api\/v1\/v2\/admin\/exams\/library\/([\w-]+)\/publish$/);
  if (m && method === 'POST') {
    const entry = ((st.paperLibrary || []) as any[]).find((x) => x.id === m![1]);
    if (!entry) throw new Error('试卷不存在');
    if (entry.status === 'published') throw new Error('该试卷已发布，无需重复发布');
    const bank = (st.banks || []).find((b: any) => b.id === entry.bankId);
    if (!bank) throw new Error('来源题库不存在，无法发布该试卷');
    const newExam = {
      id: `v2ex_offline_${Date.now()}`,
      bankId: bank.id,
      bankTitle: bank.title,
      courseId: bank.courseId,
      courseName: bank.courseName,
      chapterId: bank.chapterId,
      chapterName: bank.chapterName,
      title: String((body && body.title) || entry.title || `${bank.title} · 周五 20 分钟周考`).trim(),
      duration: 20,
      totalScore: entry.totalScore,
      unitScores: entry.unitScores,
      questionDifficulty: entry.questionDifficulty,
      wrongBookPickedCount: entry.composition?.wrongBookPickedCount || 0,
      questionIds: entry.questionIds,
      questionOrder: 'custom',
      shuffleQuestion: false,
      startAt: new Date().toISOString(),
      endAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
      createdAt: new Date().toISOString()
    };
    st.boundExams = [newExam, ...(st.boundExams || [])];
    entry.status = 'published';
    entry.publishedAt = newExam.createdAt;
    entry.publishedExamId = newExam.id;
    entry.publishedExamTitle = newExam.title;
    saveState(st);
    return {
      item: {
        id: entry.id,
        title: entry.title,
        bankId: entry.bankId,
        bankTitle: entry.bankTitle,
        courseName: entry.courseName || '',
        chapterName: entry.chapterName || '',
        questionCount: entry.questionCount,
        totalScore: entry.totalScore,
        duration: entry.duration || 20,
        status: entry.status,
        createdAt: entry.createdAt,
        publishedAt: entry.publishedAt,
        publishedExamId: entry.publishedExamId,
        publishedExamTitle: entry.publishedExamTitle
      },
      exam: newExam,
      composition: entry.composition
    };
  }

  /* 兼容旧调用：直接按默认题序组卷并发布（不再自动打乱） */
  if (p === '/api/v1/v2/admin/ai-compose-exam' && method === 'POST') {
    const bank = (st.banks || []).find((b: any) => b.id === body.bankId) || st.banks?.[0];
    const { picked, totalScore, unitScores, questionDifficulty, wrongBookPickedCount } =
      pickOfflinePaper(st, bank.id, body.counts, body.totalScore, undefined, body.aiScores);
    const newExam = {
      id: `v2ex_offline_${Date.now()}`,
      bankId: bank.id,
      bankTitle: bank.title,
      courseId: bank.courseId,
      courseName: bank.courseName,
      chapterId: bank.chapterId,
      chapterName: bank.chapterName,
      title: body.title || `${bank.title} · 周五 20 分钟周考`,
      duration: 20,
      totalScore,
      unitScores,
      questionDifficulty,
      wrongBookPickedCount,
      questionIds: picked.map((q: any) => q.id),
      questionOrder: 'default',
      shuffleQuestion: false,
      startAt: new Date().toISOString(),
      endAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      createdAt: new Date().toISOString()
    };
    st.boundExams = [newExam, ...(st.boundExams || [])];
    saveState(st);
    return {
      exam: newExam,
      composition: {
        ...countTypesOf(picked),
        totalQuestions: picked.length,
        totalScore,
        duration: 20,
        wrongBookPickedCount,
        shuffleQuestion: false,
        bankId: bank.id,
        bankTitle: bank.title
      }
    };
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
    const note = String(body.note || '').trim().slice(0, 400);
    a.status = body.action === 'send_teacher' ? 'sent_to_teacher' : 'dismissed';
    if (body.action === 'send_teacher') a.feedbackNote = note;
    a.timeline = buildAnomalyTimeline(a);
    if (body.action === 'send_teacher') {
      st.teacherNotices = st.teacherNotices || [];
      st.teacherNotices.unshift({
        id: `ntc_${Date.now()}`,
        type: 'anomaly',
        title: `考试异常预警：${a.studentName}（${a.studentNo}）`,
        content: `${a.examTitle} — ${a.aiSummary}${note ? `（管理员反馈：${note}）` : ''}`,
        feedbackNote: note,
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
    const derivedList = CLASS_ROSTER.map((stu) => studentDerivedOf(st, stu, me));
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
    const bankBreakdown = publishedBanksOf(st).map((b: any) => {
      const total = bankTotalOf(st, b);
      let totalDone = 0;
      let totalCorrect = 0;
      let activeStudents = 0;
      CLASS_ROSTER.forEach((stu) => {
        const pr = practiceOf(st, stu.userId, b.id);
        const done = Math.min(total || pr.answeredIds.length, pr.answeredIds.length);
        const corr = Math.min(done, pr.correctIds.length);
        if (done > 0) activeStudents += 1;
        totalDone += done;
        totalCorrect += corr;
      });
      const denom = total * Math.max(1, CLASS_ROSTER.length);
      return {
        bankId: b.id,
        title: b.title,
        courseName: b.courseName,
        chapterName: b.chapterName,
        questionCount: total,
        completionRate: denom ? Math.min(100, Math.round((totalDone / denom) * 100)) : 0,
        avgAccuracy: totalDone ? Math.round((totalCorrect / totalDone) * 100) : 0,
        activeStudents,
        totalStudents: CLASS_ROSTER.length
      };
    });
    const allWrong = st.wrongRewrites || [];
    const allRows = st.leaderboard || [];
    return {
      summary: {
        studentCount: CLASS_ROSTER.length,
        avgBankProgress: derivedList.length
          ? Math.round(derivedList.reduce((s, d) => s + d.bankRate, 0) / derivedList.length)
          : 0,
        weeklyExamRate: derivedList.length
          ? Math.round((derivedList.filter((d) => d.examHistory.length > 0).length / derivedList.length) * 100)
          : 0,
        avgExamScore: allRows.length
          ? Math.round(allRows.reduce((s: number, r: any) => s + (Number(r.score) || 0), 0) / allRows.length)
          : 0,
        wrongRewriteRate: allWrong.length
          ? Math.round((allWrong.filter((w: any) => w.rewriteStatus === 'completed').length / allWrong.length) * 100)
          : 0,
        totalAnomalies: (st.anomalies || []).length
      },
      examBreakdown,
      bankBreakdown
    };
  }

  if (p === '/api/v1/v2/teacher/members' && method === 'GET') {
    const items = CLASS_ROSTER.map((stu) => {
      const d = studentDerivedOf(st, stu, me);
      return {
        ...stu,
        dept: deptOf(stu),
        avatarUrl: st.userProfiles?.[stu.userId]?.avatarUrl || '',
        bio: st.userProfiles?.[stu.userId]?.bio || stu.bio,
        followed: d.followed,
        bankDone: d.bankDone,
        bankTotal: d.bankTotal,
        bankRate: d.bankRate,
        bankAccuracy: d.bankAccuracy,
        bankCompletion: d.bankRate,
        avgScore: d.avgExamScore,
        avgExamScore: d.avgExamScore,
        lastExamScore: d.lastExamScore,
        examCount: d.examCount,
        wrongPending: d.wrongPending,
        wrongOverdue: d.wrongOverdue,
        wrongCount: d.wrongCount,
        anomalyCount: d.anomalyCount,
        riskTag: d.anomalyCount > 0 ? '考场异常' : d.wrongOverdue > 0 ? `错题逾期${d.wrongOverdue}道` : '',
        riskLevel: d.anomalyCount > 0 ? 'high' : d.wrongOverdue > 0 ? 'medium' : 'normal'
      };
    });
    return { items, followedCount: items.filter((x) => x.followed).length };
  }

  m = p.match(/^\/api\/v1\/v2\/teacher\/members\/([\w-]+)\/follow$/);
  if (m && method === 'POST') {
    if (!st.teacherFollows || Array.isArray(st.teacherFollows) || typeof st.teacherFollows !== 'object') {
      st.teacherFollows = {};
    }
    const list = followListOf(st, me);
    const uid = m[1];
    const followed = !list.includes(uid);
    st.teacherFollows[me.id] = followed ? Array.from(new Set([...list, uid])) : list.filter((x) => x !== uid);
    saveState(st);
    return { userId: uid, followed };
  }

  m = p.match(/^\/api\/v1\/v2\/teacher\/members\/([\w-]+)\/profile$/);
  if (m && method === 'GET') {
    const uid = m[1];
    const stu = CLASS_ROSTER.find((x) => x.userId === uid) || CLASS_ROSTER[0];
    const d = studentDerivedOf(st, stu, me);
    return {
      student: {
        ...stu,
        dept: deptOf(stu),
        avatarUrl: st.userProfiles?.[stu.userId]?.avatarUrl || '',
        bio: st.userProfiles?.[stu.userId]?.bio || stu.bio,
        followed: d.followed,
        bankDone: d.bankDone,
        bankTotal: d.bankTotal,
        bankRate: d.bankRate,
        bankAccuracy: d.bankAccuracy,
        avgExamScore: d.avgExamScore,
        lastExamScore: d.lastExamScore,
        wrongPending: d.wrongPending,
        wrongOverdue: d.wrongOverdue
      },
      /* 学生端页面实际消费字段（与 /teacher/members 及在线版 buildStudentProfile 对齐） */
      examHistory: d.examHistory,
      bankHistory: d.bankHistory,
      anomalies: d.anomalies,
      wrongCount: d.wrongCount,
      stats: {
        avgScore: d.avgExamScore ?? 0,
        examCount: d.examCount,
        bankCompletion: d.bankRate,
        bankAccuracy: d.bankAccuracy,
        anomalyCount: d.anomalyCount
      },
      /* 旧字段名保留兼容 */
      examRecords: d.examHistory,
      bankRecords: d.bankHistory.map((b) => ({
        bankId: b.bankId,
        bankTitle: b.title,
        practicedCount: b.done,
        totalCount: b.total,
        accuracy: b.accuracy
      }))
    };
  }

  /* 教师端 AI 通用问答（离线兜底）：通用问答需要服务端调用 DeepSeek，离线时只给出说明；
     如需学情分析可改问学情类问题，由本地规则生成报告 */
  if (p === '/api/v1/v2/teacher/ai-chat/stream' && method === 'POST') {
    return {
      channel: 'general',
      model: 'offline-rule',
      text: '当前为离线演示模式，无法联网调用 DeepSeek 生成通用回答。请联网后重试，或改问学情分析类问题（如“分析全班本周整体学情”），由本地规则生成报告。',
      fallback: true,
      fallbackReason: '离线演示模式：通用 AI 问答需联网由服务端调用 DeepSeek',
      planText: '离线演示模式：不调用远端大模型'
    };
  }

  if ((p === '/api/v1/v2/teacher/ai-assistant' || p === '/api/v1/v2/teacher/ai-agent/stream') && method === 'POST') {
    const q = String(body.question || '').trim();
    const targetStu =
      CLASS_ROSTER.find((s) => s.userId === body.studentId) ||
      CLASS_ROSTER.find((s) => q.includes(s.realName) || q.includes(s.studentNo));
    /* 教师端 AI 助手仅支持教学 / 考试数据相关问题：范围外统一拒答（不输出天气、1+1 等通用回答） */
    const aiDomainRe =
      /学员|学生|同学|班级|全班|学情|周考|月考|考试|成绩|分数|均分|排名|及格|题库|刷题|错题|订正|重写|异常|作弊|切屏|诚信|答卷|试卷|题目|答题|课程|章节|教学|复习|练习|提醒|关注|通知|作业|表现|掌握|薄弱|预警|风险|面谈|讲评|知识点|正确率|完成率/;
    if (!targetStu && !aiDomainRe.test(q)) {
      const offReport = {
        mode: 'out_of_scope',
        title: '仅支持教学相关事务',
        summary:
          '我是教师端教学与考试数据助手，仅支持学情分析、周考成绩、题库错题、异常作答、学员关注与提醒等教学相关事务，不回答天气、算术等其他问题。请描述您要分析的教学问题，或直接点选学员。',
        metrics: [],
        highlights: [],
        advice: ''
      };
      if (p === '/api/v1/v2/teacher/ai-assistant') return offReport;
      return {
        report: offReport,
        fallback: true,
        fallbackReason: '离线演示模式：非教学问题不回答',
        steps: [],
        actions: [],
        planText: '离线演示模式：该问题不属于教学相关范围，已拒答。'
      };
    }
    let report: any;
    if (targetStu) {
      const d = studentDerivedOf(st, targetStu, me);
      const avg = d.avgExamScore;
      report = {
        mode: 'report',
        title: `${targetStu.realName}（${targetStu.studentNo}）学情诊断`,
        studentId: targetStu.userId,
        summary: `累计参加 ${d.examCount} 场周考${avg !== null ? `，平均分 ${avg} 分${avg >= 80 ? '，掌握扎实' : '，存在薄弱项'}` : '，暂无周考成绩'}；累计刷题 ${d.bankDone} 题（完成率 ${d.bankRate}%，正确率 ${d.bankAccuracy}%），错题 ${d.wrongCount} 道。`,
        metrics: [
          { label: '周考均分', value: avg !== null ? `${avg}分` : '暂无' },
          { label: '参考场次', value: `${d.examCount}场` },
          { label: '刷题完成', value: `${d.bankRate}%` },
          { label: '异常记录', value: `${d.anomalyCount}例` }
        ],
        highlights: d.anomalies.length
          ? d.anomalies.map((x: any) => `${x.examTitle}：${x.aiSummary}`)
          : d.examHistory.length
            ? d.examHistory.slice(0, 3).map((x: any) => `${x.examTitle}：${x.score} 分（班级第 ${x.rank} 名）`)
            : ['暂无历史周考记录', '可结合题库练习情况继续跟进'],
        advice: d.anomalies.length
          ? '建议重点关注并面谈了解作答态度，督促完成错题本重写。'
          : d.wrongOverdue > 0
            ? `有 ${d.wrongOverdue} 道错题逾期未订正，建议提醒本周内清空错题。`
            : '保持每周刷题节奏，可冲击班级前三名。'
      };
    } else {
      const derivedList = CLASS_ROSTER.map((stu) => studentDerivedOf(st, stu, me));
      const allRows = st.leaderboard || [];
      const clsAvg = allRows.length
        ? Math.round(allRows.reduce((s: number, x: any) => s + (Number(x.score) || 0), 0) / allRows.length)
        : 0;
      const examRate = derivedList.length
        ? Math.round((derivedList.filter((d) => d.examHistory.length > 0).length / derivedList.length) * 100)
        : 0;
      const bankAvg = derivedList.length
        ? Math.round(derivedList.reduce((s, d) => s + d.bankRate, 0) / derivedList.length)
        : 0;
      const topRows = allRows
        .slice()
        .sort((a: any, b: any) => (Number(b.score) || 0) - (Number(a.score) || 0))
        .slice(0, 3)
        .map((r: any) => `${r.realName || '学员'}（${r.score}分）`)
        .join('、');
      report = {
        mode: 'report',
        title: '25网二班全班学情分析',
        summary: `全班共 ${CLASS_ROSTER.length} 名学员，周考参考率 ${examRate}%，全班平均分 ${clsAvg} 分${topRows ? `；当前高分学员：${topRows}` : ''}。`,
        metrics: [
          { label: '班级均分', value: `${clsAvg}分` },
          { label: '参考率', value: `${examRate}%` },
          { label: '题库平均完成率', value: `${bankAvg}%` },
          { label: '异常预警', value: `${(st.anomalies || []).length}例` }
        ],
        highlights: [
          topRows ? `当前成绩前列：${topRows}` : '暂无周考成绩记录，可先组织学生完成题库练习',
          `全班题库平均完成率 ${bankAvg}%，错题累计 ${(st.wrongRewrites || []).length} 道`
        ],
        advice: '建议结合题库完成率与错题分布安排集中讲评，并持续关注考场规范。'
      };
    }
    if (p === '/api/v1/v2/teacher/ai-assistant') return report;
    /* 教师端 AI 助手流式接口：离线模式直接以本地规则报告作为 final 事件返回（不访问 DeepSeek） */
    return {
      report,
      fallback: true,
      fallbackReason: '离线演示模式：本地规则生成（无需联网）',
      steps: [
        { index: 1, tool: 'offline_rule', label: '本地学情规则分析', status: 'done', summary: '基于内置演示数据生成诊断报告' }
      ],
      actions: [],
      planText: '离线演示模式：不调用远端大模型，直接使用本地学情规则生成报告。'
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

  /* ===== 其它页面兼容接口（离线模式下返回稳定的空数据/本地数据，避免页面白屏） ===== */
  if (p === '/api/v1/grading/queue' && method === 'GET') return [];
  m = p.match(/^\/api\/v1\/grading\/([\w-]+)$/);
  if (m && method === 'GET') return { attemptId: m[1], items: [] };
  m = p.match(/^\/api\/v1\/grading\/([\w-]+)\/confirm$/);
  if (m && method === 'POST') return { ok: true };
  if (p === '/api/v1/teacher/scores' && method === 'GET') {
    return { items: [], summary: { total: 0, avgScore: 0, passRate: 0 }, total: 0, page: 1, pageSize: 20, schemaVersion: 1, generatedAt: new Date().toISOString() };
  }
  m = p.match(/^\/api\/v1\/teacher\/scores\/([\w-]+)$/);
  if (m && method === 'GET') return { attemptId: m[1], items: [] };
  if (p === '/api/v1/exams' && method === 'GET') {
    const list = (st.boundExams || []).map((e: any) => ({ ...e, status: 'published', passLine: 60, totalScore: 100 }));
    return { items: list, total: list.length, page: 1, pageSize: 50 };
  }
  if (p === '/api/v1/v2/admin/notices' && method === 'GET') {
    const items = st.teacherNotices || [];
    return { items, unreadCount: items.filter((x: any) => !x.read).length };
  }
  m = p.match(/^\/api\/v1\/v2\/admin\/notices\/([\w-]+)\/read$/);
  if (m && method === 'POST') {
    const n = (st.teacherNotices || []).find((x: any) => x.id === m![1]);
    if (n) n.read = true;
    saveState(st);
    return { ok: true };
  }
  m = p.match(/^\/api\/v1\/v2\/teacher\/ai-agent\/actions\/([\w-]+)\/(confirm|reject)$/);
  if (m && method === 'POST') return { ok: true, summary: m[2] === 'confirm' ? '已执行（离线演示）' : '已取消该操作' };
  m = p.match(/^\/api\/v1\/proctor\/attempts\/([\w-]+)$/);
  if (m && method === 'GET') {
    return { attemptId: m[1], status: 'normal', effectiveLeaveCount: 0, cheatTriggered: false, pendingReview: false, warningAckRequired: false, timeline: [] };
  }
  if (p === '/api/v1/proctor/records') return { items: [], total: 0 };
  m = p.match(/^\/api\/v1\/proctor\/records\/([\w-]+)\/review$/);
  if (m && method === 'POST') return { ok: true };
  if (p === '/api/v1/answer-monitor/rules') return { rules: {} };
  if (p === '/api/v1/answer-monitor/records') return { items: [], total: 0 };
  m = p.match(/^\/api\/v1\/answer-monitor\/attempts\/([\w-]+)$/);
  if (m) return { attemptId: m[1], items: [], summary: {} };
  m = p.match(/^\/api\/v1\/stats\/([\w-]+)$/);
  if (m) return { examId: m[1], summary: {}, items: [] };
  if (p === '/api/v1/audit') return { items: [], total: 0, page: 1, pageSize: 20 };
  if (p === '/api/v1/doclib/documents' || p === '/api/v1/publish/documents' || p === '/api/v1/publish/exams' || p === '/api/v1/papers') {
    return { items: [], total: 0, page: 1, pageSize: 20 };
  }
  m = p.match(/^\/api\/v1\/doclib\/documents\/([\w-]+)$/);
  if (m) return { id: m[1], title: '', content: '' };

  return { ok: true };
}

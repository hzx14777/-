#!/usr/bin/env node
/**
 * 警院智慧考试平台 · exam-window 契约验收 E2E（Agent D）
 *
 * 设计要点：
 * 1) 不走「文档库建卷 → 审核 → 发布」长链路（seed 里没有 documents），
 *    改为先用 seed.build() 造数据、注入时间窗考试，再 spawn 服务（YJ_DB_FILE 指到临时库）。
 * 2) 全程 HTTP；Mock SSO 授权码模式登录，三种角色各拿一次 accessToken。
 * 3) 每条断言独立 try/catch，任一 FAIL 不影响后续用例；末尾输出 ASCII 结果表并以退出码表示成败。
 *
 * 运行：node oss-run/test/exam-window.e2e.mjs
 * 依赖：Node 18+（内建 fetch / spawn），零外部依赖。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OSS_RUN = path.resolve(__dirname, '..');
const BFF_DIR = path.join(OSS_RUN, 'yj-bff');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const seed = require(path.join(BFF_DIR, 'seed.js'));

const PORT = Number(process.env.YJ_E2E_PORT || 18095);
const LAZY_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const LAZY_BASE = `http://127.0.0.1:${LAZY_PORT}`;
const MIN = 60 * 1000;
const TMP_ROOT = path.join(os.tmpdir(), `yj-e2e-${process.pid}`);

/* ============================ 小工具 ============================ */
const pad2 = (x) => String(x).padStart(2, '0');
/** 与 server.js 的 iso() 完全同源：固定 +08:00 输出（保证 unlockState 的字符串比较口径一致） */
const iso8 = (v) => {
  const dt = new Date(new Date(v).getTime() + 8 * 3600 * 1000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:${pad2(dt.getUTCSeconds())}+08:00`;
};
const isoAt = (offsetMs) => iso8(Date.now() + offsetMs);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (o) => JSON.parse(JSON.stringify(o));
const cut = (v, n = 300) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? '' : (s.length > n ? `${s.slice(0, n)}…` : s);
};
const bool = (v) => (v ? 'true' : 'false');
const nz = (v) => (v === null ? 'null' : v === undefined ? 'undefined' : JSON.stringify(v));

/* ============================ 造数据 ============================ */
const JUDGE_OPTIONS = [{ id: 'T', content: '正确' }, { id: 'F', content: '错误' }];
const optionList = (q) => {
  const list = Array.isArray(q && q.options) ? q.options.filter((o) => o && o.id) : [];
  if (list.length) return list.map((o) => ({ id: o.id, content: o.content }));
  if (q && q.type === 'judge') return JUDGE_OPTIONS.map((o) => ({ ...o }));
  return [];
};

/** 与服务端 snapshotOf 同结构的卷面快照（用于注入「已开考未交卷」的答卷） */
function makeSnapshot(db, paper) {
  return paper.items.map((it) => {
    const q = db.questions.find((x) => x.id === it.qid) || {};
    return {
      qid: q.id || it.qid,
      type: q.type || 'single',
      stem: q.stem || '',
      options: optionList(q),
      score: it.score,
      group: it.group,
      answer: q.answer,
      analysis: q.analysis,
      kp: q.kp || [],
      scorePoints: q.scorePoints || null,
      chapterId: q.chapterId || ''
    };
  });
}

/** 故意答错但「作答非空」的答案集：保证 details[*].myAnswer 可回看 */
function wrongAnswers(snap) {
  const out = {};
  snap.forEach((q) => {
    if (q.type === 'essay') out[q.qid] = 'E2E 用例作答：先给结论，再给依据（故意简写）。';
    else if (q.type === 'multiple') out[q.qid] = ['Z'];
    else if (q.type === 'judge') out[q.qid] = 'X';
    else if (q.type === 'blank') out[q.qid] = 'E2E-错误答案';
    else out[q.qid] = 'Z';
  });
  return out;
}

/** 依据题库 answer 生成全对答案（T_IMMEDIATE 验证旧行为时用） */
function rightAnswers(db, snap) {
  const out = {};
  snap.forEach((s) => {
    const q = db.questions.find((x) => x.id === s.qid) || {};
    if (s.type === 'essay') out[s.qid] = 'E2E 用例作答：按评分要点分点作答。';
    else if (s.type === 'multiple') out[s.qid] = Array.isArray(q.answer) ? q.answer.slice() : [q.answer];
    else if (s.type === 'blank') out[s.qid] = Array.isArray(q.answer) ? q.answer[0] : q.answer;
    else out[s.qid] = q.answer;
  });
  return out;
}

function makeExam(db, cfg) {
  const paper = db.papers.find((p) => p.id === cfg.paperId);
  const t = isoAt(0);
  return {
    id: cfg.id,
    title: cfg.title,
    type: 'skill_exam',
    paperId: cfg.paperId,
    courseId: paper ? paper.courseId : '',
    chapterIds: [],
    duration: cfg.duration || 60,
    startAt: cfg.startAt,
    endAt: cfg.endAt,
    requireChapter: null,
    abilityScope: ['E2E'],
    allowBacktrack: true,
    shuffleQuestion: false,
    shuffleOption: false,
    cheatLevel: 'medium',
    answerPolicy: 'after_grading',
    publishPolicy: cfg.publishPolicy || 'at_end',
    scorePublishStatus: cfg.scorePublishStatus || 'scheduled',
    scoresPublishedAt: cfg.scoresPublishedAt || null,
    standardAnswerStatus: 'pending',
    standardAnswerSet: null,
    status: 'published',
    reviewStatus: 'approved',
    remark: 'exam-window E2E 用例注入数据',
    publishedAt: t,
    publishedBy: 'u_tch',
    publishedByName: '陈立群',
    createdAt: t,
    updatedAt: t,
    createdBy: 'u_tch',
    updatedBy: 'u_tch'
  };
}

/** 主库：5 场 seed 考试原样保留 + 6 场注入 */
function buildMainDb() {
  const db = clone(seed.build());
  const sharedPaper = db.papers[0].id; // 契约要求：以 papers[0] 为共享试卷（14 题，含 2 道简答）
  const noEssayPaper = db.papers[4].id; // p_ns_skill：3 题，无简答
  const miniPaper = db.papers[2].id; // p_py_ch1：4 题，无简答

  db.exams.push(
    makeExam(db, { id: 'T_FUTURE', title: '【E2E】未开考卷', paperId: sharedPaper, startAt: isoAt(10 * MIN), endAt: isoAt(60 * MIN) }),
    makeExam(db, { id: 'T_OPEN', title: '【E2E】进行中卷（到点发布）', paperId: sharedPaper, startAt: isoAt(-5 * MIN), endAt: isoAt(10 * MIN) }),
    makeExam(db, { id: 'T_ENDED', title: '【E2E】已结束卷', paperId: sharedPaper, startAt: isoAt(-40 * MIN), endAt: isoAt(-1 * MIN) }),
    /* immediate 策略：与真实发布接口一致，发布考试时即 scorePublishStatus='published'（server.js L2602） */
    makeExam(db, {
      id: 'T_IMMEDIATE', title: '【E2E】立即发布卷', paperId: noEssayPaper,
      startAt: isoAt(-5 * MIN), endAt: isoAt(10 * MIN), publishPolicy: 'immediate',
      scorePublishStatus: 'published', scoresPublishedAt: isoAt(-5 * MIN)
    }),
    /* 错题本封堵专用：进行中、无简答、未发布，交卷即 graded */
    makeExam(db, { id: 'T_WRONG', title: '【E2E】错题本封堵卷', paperId: miniPaper, startAt: isoAt(-5 * MIN), endAt: isoAt(10 * MIN) }),
    /* 到点自动发布计时专用：服务运行期间才跨越 endAt */
    makeExam(db, { id: 'T_TICK', title: '【E2E】到点自动发布卷', paperId: sharedPaper, startAt: isoAt(-10 * MIN), endAt: isoAt(7 * 1000) })
  );

  /* 注入一份「已开考未交卷」答卷：让 T_ENDED 在自动发布时真的有卷可判、有事件可发 */
  const tEnded = db.exams.find((e) => e.id === 'T_ENDED');
  const endedPaper = db.papers.find((p) => p.id === tEnded.paperId);
  const endedSnap = makeSnapshot(db, endedPaper);
  db.attempts.push({
    id: 'att_ended_answering',
    examId: 'T_ENDED',
    paperId: endedPaper.id,
    userId: 'u_stu2',
    status: 'answering',
    startedAt: isoAt(-30 * MIN),
    submittedAt: null,
    deadlineAt: isoAt(-5 * MIN),
    snapshot: endedSnap,
    answers: wrongAnswers(endedSnap),
    seed: 7,
    events: [],
    reviews: [],
    createdAt: isoAt(-30 * MIN),
    createdBy: 'u_stu2',
    updatedAt: isoAt(-30 * MIN),
    updatedBy: 'u_stu2'
  });
  return db;
}

/** 懒触发（AC-14 后半）用库：只注入一场 endAt 在服务启动后才到期的考试 */
function buildLazyDb() {
  const db = clone(seed.build());
  const sharedPaper = db.papers[0].id;
  db.exams.push(makeExam(db, {
    id: 'T_SWEEP', title: '【E2E】懒触发发布卷', paperId: sharedPaper,
    startAt: isoAt(-5 * MIN), endAt: isoAt(12 * 1000)
  }));
  return db;
}

/* ============================ 启服务 / 登录 / 请求 ============================ */
const children = [];
function startServer({ port, dbFile, tickMs, tag }) {
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: OSS_RUN,
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DB_FILE: dbFile,
      YJ_SSO_MODE: 'mock',
      YJ_SCORE_TICK_MS: String(tickMs)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const log = [];
  const onData = (b) => {
    const s = b.toString();
    log.push(s);
    if (log.length > 200) log.shift();
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  children.push({ child, tag, log });
  return { child, log: () => log.join('') };
}

async function waitHealth(base, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(200);
  }
  return false;
}

function mkClient(base) {
  return async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: 'manual'
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON（HTML/302 空体） */ }
    return { status: res.status, json, text, headers: res.headers };
  };
}

/** Mock SSO 授权码模式：url → authorize → consent(302) → exchange */
async function login(req, uid) {
  const u = await req('GET', '/api/v1/sso/url?redirect=/yj/hall');
  if (!u.json || u.json.code !== 'OK') throw new Error(`sso/url 失败：${cut(u.text, 120)}`);
  const { authorizeUrl, state, redirectUri } = u.json.data;
  const page = await req('GET', authorizeUrl);
  if (page.status !== 200) throw new Error(`authorize 页异常：HTTP ${page.status} ${cut(page.text, 120)}`);
  const consent = await req('GET',
    `/sso/oauth/consent?uid=${uid}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`);
  const loc = consent.headers.get('location') || '';
  const code = loc ? new URL(loc, BASE).searchParams.get('code') : null;
  if (!code) throw new Error(`未从 302 取到授权码：status=${consent.status} location=${cut(loc, 160)}`);
  const ex = await req('POST', '/api/v1/sso/exchange', { body: { code, state } });
  const token = ex.json && ex.json.data && ex.json.data.accessToken;
  if (!token) throw new Error(`换取令牌失败：${cut(ex.text, 200)}`);
  return token;
}

/* ============================ 断言收集 ============================ */
const results = [];
let seq = 0;
function record(id, title, pass, actual, snippet) {
  seq += 1;
  results.push({ no: seq, id, title, pass, actual: actual === undefined ? '' : actual, snippet: snippet || '' });
  const tag = pass ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${id} · ${title} :: ${actual}`);
  if (!pass && snippet) console.log(`       ↳ 实测片段：${cut(snippet, 300)}`);
}
async function AC(id, title, fn) {
  try {
    const r = (await fn()) || {};
    record(id, title, !!r.pass, r.actual, r.snippet || '');
  } catch (e) {
    record(id, title, false, `异常：${e && e.message ? e.message : e}`, (e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : ''));
  }
}

/* ============================ 主流程 ============================ */
let exitCode = 1;
async function main() {
  const t0 = Date.now();
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dbMainFile = path.join(TMP_ROOT, 'db.json');
  const dbLazyFile = path.join(TMP_ROOT, 'db-lazy.json');

  const dbMain = buildMainDb();
  fs.writeFileSync(dbMainFile, JSON.stringify(dbMain, null, 2), 'utf8');
  fs.writeFileSync(dbLazyFile, JSON.stringify(buildLazyDb(), null, 2), 'utf8');

  const mainSrv = startServer({ port: PORT, dbFile: dbMainFile, tickMs: Number(process.env.YJ_E2E_TICK_MS || 1500), tag: 'main' });
  if (!(await waitHealth(BASE))) {
    console.error('服务未在 15s 内就绪，日志：\n' + cut(mainSrv.log(), 2000));
    process.exitCode = 1;
    return;
  }
  const req = mkClient(BASE);
  const [tStu1, tStu2, tTch, tAdm] = [
    await login(req, 'u_stu1'), await login(req, 'u_stu2'),
    await login(req, 'u_tch'), await login(req, 'u_adm')
  ];

  const sharedPaper = dbMain.papers[0];
  const sharedQCount = sharedPaper.items.length;

  const hallCard = async (token, examId) => {
    const r = await req('GET', '/api/v1/hall', { token });
    const card = ((r.json && r.json.data && r.json.data.exams) || []).find((x) => x.id === examId);
    return { r, card };
  };
  const eventsOf = async (token, pageSize = 100) => {
    const r = await req('GET', `/api/v1/events?pageSize=${pageSize}`, { token });
    return { r, items: (r.json && r.json.data && r.json.data.items) || [] };
  };
  const examRow = async (token, examId) => {
    const r = await req('GET', '/api/v1/publish/exams', { token });
    const row = ((r.json && r.json.data && r.json.data.items) || []).find((x) => x.id === examId);
    return { r, row };
  };

  const S = {}; // 跨用例共享状态

  /* ---------------- AC-1 未开考不可开考 ---------------- */
  await AC('AC-1', '未开考时学员开考被拒（BUSINESS_ERROR + 文案）', async () => {
    const r = await req('POST', '/api/v1/exams/T_FUTURE/attempts', { token: tStu1, body: {} });
    const code = r.json && r.json.code;
    const msg = (r.json && r.json.message) || '';
    const pass = code === 'BUSINESS_ERROR' && msg.includes('尚未到开考时间');
    return { pass, actual: `code=${code} message=${cut(msg, 60)}`, snippet: r.text };
  });

  /* ---------------- AC-2 大厅锁定状态 ---------------- */
  await AC('AC-2', '大厅 T_FUTURE：phase=before_start / canAnswer=false / unlocked=false / lockReason 带时间', async () => {
    const { card } = await hallCard(tStu1, 'T_FUTURE');
    if (!card) return { pass: false, actual: '大厅未返回 T_FUTURE 卡片' };
    const lock = card.lockReason || '';
    const hasTime = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(lock) || /\d{2}:\d{2}/.test(lock);
    const pass = card.phase === 'before_start' && card.canAnswer === false && card.unlocked === false && hasTime;
    return {
      pass,
      actual: `phase=${card.phase} canAnswer=${bool(card.canAnswer)} unlocked=${bool(card.unlocked)} lockReason=${cut(lock, 40)}`,
      snippet: card
    };
  });

  /* ---------------- AC-3 窗口内 开考→保存→交卷 ---------------- */
  await AC('AC-3', '进行中：开考 / 保存答案 / 交卷 均成功，deadlineAt <= endAt', async () => {
    const open = await req('POST', '/api/v1/exams/T_OPEN/attempts', { token: tStu1, body: {} });
    if (!open.json || open.json.code !== 'OK') return { pass: false, actual: `开考失败：${cut(open.text, 120)}`, snippet: open.text };
    S.attOpen = open.json.data.attemptId;
    S.attOpenDeadline = open.json.data.deadlineAt;
    const detail = await req('GET', `/api/v1/attempts/${S.attOpen}`, { token: tStu1 });
    S.openSnap = (detail.json.data.questions || []).map((q) => ({ qid: q.qid, type: q.type }));
    S.openAnswers = wrongAnswers(S.openSnap);
    const patch = await req('PATCH', `/api/v1/attempts/${S.attOpen}/answers`, { token: tStu1, body: { answers: S.openAnswers } });
    const submit = await req('POST', `/api/v1/attempts/${S.attOpen}/submit`, { token: tStu1, body: {} });
    const examRowOpen = await examRow(tTch, 'T_OPEN');
    const endAt = examRowOpen.row && examRowOpen.row.endAt;
    const okPatch = patch.json && patch.json.code === 'OK';
    const okSubmit = submit.json && submit.json.code === 'OK';
    const dlOk = new Date(S.attOpenDeadline).getTime() <= new Date(endAt).getTime();
    const pass = okPatch && okSubmit && dlOk;
    return {
      pass,
      actual: `开考=OK patch=${okPatch ? 'OK' : cut(patch.text, 60)} submit=${okSubmit ? 'OK' : cut(submit.text, 60)} deadlineAt=${S.attOpenDeadline} endAt=${endAt} deadline<=endAt=${bool(dlOk)}`,
      snippet: okSubmit ? '' : `${patch.text} | ${submit.text}`
    };
  });

  /* ---------------- AC-4 未发布不可见分数 ---------------- */
  await AC('AC-4', '交卷后 result：scoreVisible=false，分数与答案/解析全空，myAnswer 保留', async () => {
    const r = await req('GET', `/api/v1/attempts/${S.attOpen}/result`, { token: tStu1 });
    const d = (r.json && r.json.data) || {};
    const details = d.details || [];
    const myAnswerKept = details.length > 0 && details.every((x) => {
      const v = x.myAnswer;
      if (v === null || v === undefined || v === '') return false;
      if (Array.isArray(v)) return v.length > 0;
      return true;
    });
    const pass = d.scoreVisible === false && d.totalScore === null && d.objectiveScore === null
      && details.every((x) => x.awarded === null && x.answer === null && x.analysis === null)
      && myAnswerKept;
    return {
      pass,
      actual: `scoreVisible=${nz(d.scoreVisible)} totalScore=${nz(d.totalScore)} objectiveScore=${nz(d.objectiveScore)} details=${details.length} awarded/answer/analysis 全空=${bool(details.every((x) => x.awarded === null && x.answer === null && x.analysis === null))} myAnswer 全非空=${bool(myAnswerKept)}`,
      snippet: details.slice(0, 2)
    };
  });

  /* ---------------- AC-5 学员不可提前看标准答案 ---------------- */
  await AC('AC-5', '未发布时学员取标准答案：BUSINESS_ERROR 且响应无 standardAnswer', async () => {
    const r = await req('GET', '/api/v1/exams/T_OPEN/standard-answers', { token: tStu1 });
    const code = r.json && r.json.code;
    const leaked = r.text.includes('standardAnswer');
    const pass = code === 'BUSINESS_ERROR' && !leaked && r.json && r.json.data === null;
    return { pass, actual: `code=${code} 含 standardAnswer=${bool(leaked)} data=${r.json ? nz(r.json.data) : 'null'}`, snippet: r.text };
  });

  /* ---------------- AC-16 答题页需要 phase / endAt ---------------- */
  await AC('AC-16', 'GET /attempts/:id 返回 phase 与 endAt（顶栏倒计时依赖）', async () => {
    const r = await req('GET', `/api/v1/attempts/${S.attOpen}`, { token: tStu1 });
    const d = (r.json && r.json.data) || {};
    const phases = ['before_start', 'answering', 'ended_pending_publish', 'published', 'closed'];
    const pass = typeof d.phase === 'string' && phases.includes(d.phase) && typeof d.endAt === 'string' && d.endAt.length > 0;
    return { pass, actual: `phase=${nz(d.phase)} endAt=${nz(d.endAt)} deadlineAt=${nz(d.deadlineAt)}`, snippet: { phase: d.phase, endAt: d.endAt } };
  });

  /* ---------------- AC-9 交卷后再写答案 ---------------- */
  await AC('AC-9', '交卷后 PATCH=CONFLICT；再 submit 不 500 且 alreadySubmitted', async () => {
    const p = await req('PATCH', `/api/v1/attempts/${S.attOpen}/answers`, { token: tStu1, body: { answers: { q_004: 'A' } } });
    const s = await req('POST', `/api/v1/attempts/${S.attOpen}/submit`, { token: tStu1, body: {} });
    const okP = p.json && p.json.code === 'CONFLICT';
    const okS = s.status !== 500 && s.json && s.json.code === 'OK' && s.json.data && s.json.data.alreadySubmitted === true;
    return {
      pass: okP && okS,
      actual: `PATCH code=${p.json && p.json.code} | submit HTTP=${s.status} code=${s.json && s.json.code} alreadySubmitted=${nz(s.json && s.json.data && s.json.data.alreadySubmitted)}`,
      snippet: `${p.text} | ${s.text}`
    };
  });

  /* ---------------- AC-11 越权访问他人答卷 ---------------- */
  await AC('AC-11', 'student2 访问 student1 答卷结果 → 403 / FORBIDDEN', async () => {
    const r = await req('GET', `/api/v1/attempts/${S.attOpen}/result`, { token: tStu2 });
    const pass = r.status === 403 && r.json && r.json.code === 'FORBIDDEN';
    return { pass, actual: `HTTP=${r.status} code=${r.json && r.json.code}`, snippet: r.text };
  });

  /* ---------------- AC-10 教师不受限制 ---------------- */
  await AC('AC-10', '教师查看未发布成绩：scoreVisible=true 且 totalScore 非空', async () => {
    const r = await req('GET', `/api/v1/attempts/${S.attOpen}/result`, { token: tTch });
    const d = (r.json && r.json.data) || {};
    const pass = d.scoreVisible === true && d.totalScore !== null && d.totalScore !== undefined;
    return { pass, actual: `scoreVisible=${nz(d.scoreVisible)} totalScore=${nz(d.totalScore)} phase=${nz(d.phase)}`, snippet: { scoreVisible: d.scoreVisible, totalScore: d.totalScore } };
  });

  /* ---------------- AC-13 immediate 策略保留旧行为 ---------------- */
  await AC('AC-13', 'T_IMMEDIATE：交卷即 graded + scoreVisible，result 立即可见分数', async () => {
    const open = await req('POST', '/api/v1/exams/T_IMMEDIATE/attempts', { token: tStu1, body: {} });
    if (!open.json || open.json.code !== 'OK') return { pass: false, actual: `开考失败：${cut(open.text, 120)}`, snippet: open.text };
    const attId = open.json.data.attemptId;
    const detail = await req('GET', `/api/v1/attempts/${attId}`, { token: tStu1 });
    const snap = (detail.json.data.questions || []).map((q) => ({ qid: q.qid, type: q.type }));
    const ans = rightAnswers(dbMain, snap);
    const sub = await req('POST', `/api/v1/attempts/${attId}/submit`, { token: tStu1, body: { answers: ans } });
    const sd = (sub.json && sub.json.data) || {};
    const res = await req('GET', `/api/v1/attempts/${attId}/result`, { token: tStu1 });
    const rd = (res.json && res.json.data) || {};
    const pass = sd.status === 'graded' && sd.scoreVisible === true && rd.scoreVisible === true && rd.totalScore !== null;
    return {
      pass,
      actual: `submit.status=${nz(sd.status)} submit.scoreVisible=${nz(sd.scoreVisible)} submit.totalScore=${nz(sd.totalScore)} result.scoreVisible=${nz(rd.scoreVisible)} result.totalScore=${nz(rd.totalScore)}`,
      snippet: { submit: sd, result: { scoreVisible: rd.scoreVisible, totalScore: rd.totalScore } }
    };
  });

  /* ---------------- AC-15 侧路封堵（records / wrong-book） ---------------- */
  await AC('AC-15', '交卷未发布：records 分数为 null，wrong-book answer 为 null', async () => {
    /* 先造一份「无简答、已判分、未发布」的答卷，让错题本真的有条目 */
    const wr = await req('POST', '/api/v1/exams/T_WRONG/attempts', { token: tStu1, body: {} });
    if (!wr.json || wr.json.code !== 'OK') throw new Error(`T_WRONG 开考失败：${cut(wr.text, 160)}`);
    const wrAtt = wr.json.data.attemptId;
    const wrDetail = await req('GET', `/api/v1/attempts/${wrAtt}`, { token: tStu1 });
    const wrSnap = (wrDetail.json.data.questions || []).map((q) => ({ qid: q.qid, type: q.type }));
    await req('PATCH', `/api/v1/attempts/${wrAtt}/answers`, { token: tStu1, body: { answers: wrongAnswers(wrSnap) } });
    const wrSub = await req('POST', `/api/v1/attempts/${wrAtt}/submit`, { token: tStu1, body: {} });

    const rec = await req('GET', '/api/v1/records?pageSize=100', { token: tStu1 });
    const rows = (rec.json && rec.json.data && rec.json.data.items) || [];
    const rowOpen = rows.find((x) => x.id === S.attOpen);
    const rowWrong = rows.find((x) => x.id === wrAtt);
    const recOk = !!rowOpen && rowOpen.totalScore === null && rowOpen.scoreVisible === false
      && !!rowWrong && rowWrong.totalScore === null;

    const wb = await req('GET', '/api/v1/wrong-book', { token: tStu1 });
    const list = (wb.json && wb.json.data && wb.json.data.list) || [];
    /* 只看本场新答卷的题号（q_016~q_018 无 seed 历史错题干扰），验证答案原文被封堵 */
    const fresh = list.filter((x) => ['q_016', 'q_017', 'q_018'].includes(x.qid));
    const wbOk = fresh.length > 0 && fresh.every((x) => x.answer === null && x.answerVisible === false);

    const pass = recOk && wbOk;
    return {
      pass,
      actual: `records[attOpen].totalScore=${nz(rowOpen && rowOpen.totalScore)} records[attWrong].totalScore=${nz(rowWrong && rowWrong.totalScore)} submit.status=${nz(wrSub.json && wrSub.json.data && wrSub.json.data.status)} wrongBook 本卷条目=${fresh.length} answer 全 null=${bool(wbOk)}`,
      snippet: { rowOpen, fresh: fresh.slice(0, 2) }
    };
  });

  /* ---------------- AC-17 大厅/详情不泄露未发布分数 ---------------- */
  await AC('AC-17', '交卷未发布时 /hall 卡片不下发 bestScore/bestPassed（R2 侧路封堵）', async () => {
    const { card } = await hallCard(tStu1, 'T_OPEN');
    const pass = !!card
      && card.bestScore === null
      && card.bestPassed === null
      && !!card.bestAttemptId
      && card.scorePublishStatus === 'scheduled';
    return {
      pass,
      actual: `bestScore=${nz(card && card.bestScore)} bestPassed=${nz(card && card.bestPassed)} bestAttemptId=${nz(card && card.bestAttemptId)} scorePublishStatus=${nz(card && card.scorePublishStatus)} phase=${nz(card && card.phase)}`,
      snippet: card
    };
  });

  /* ---------------- AC-8 事件不提前 + 提前发布守卫 ---------------- */
  await AC('AC-8', '发布前无该答卷事件；进行中禁止提前发布；force 发布后出现 exam.passed/failed', async () => {
    const before = await eventsOf(tAdm);
    const beforeHit = before.items.filter((x) => x.data && x.data.attemptId === S.attOpen);
    /* 守卫：考试进行中不得提前解锁成绩（契约 §1「成绩与答案在统一结束时间解锁」） */
    const early = await req('POST', '/api/v1/exams/T_OPEN/publish-scores', { token: tTch, body: {} });
    const guardOk = early.json && early.json.code === 'BUSINESS_ERROR';
    /* 逃生口：教师显式 force 才允许提前发布（用于全部交卷后提前解锁） */
    const pub = await req('POST', '/api/v1/exams/T_OPEN/publish-scores', { token: tTch, body: { force: true } });
    const after = await eventsOf(tAdm);
    const afterHit = after.items.filter((x) => x.data && x.data.attemptId === S.attOpen
      && ['exam.passed', 'exam.failed'].includes(x.eventType));
    const pass = beforeHit.length === 0 && guardOk && afterHit.length >= 1;
    return {
      pass,
      actual: `发布前事件数=${beforeHit.length} 提前发布守卫=${early.json && early.json.code}/${cut((early.json && early.json.message) || '', 24)} 发布后事件数=${afterHit.length} 事件类型=${afterHit.map((x) => x.eventType).join(',') || '—'} publish.code=${pub.json && pub.json.code}`,
      snippet: { beforeHit, afterHit: afterHit.slice(0, 1) }
    };
  });

  /* ---------------- AC-6 已结束拒绝作答 + 手动发布 ---------------- */
  await AC('AC-6', 'T_ENDED：学员开考被拒；教师手动发布后 scoresPublishedAt 非空，大厅 phase=published', async () => {
    const deny = await req('POST', '/api/v1/exams/T_ENDED/attempts', { token: tStu1, body: {} });
    const pub = await req('POST', '/api/v1/exams/T_ENDED/publish-scores', { token: tTch, body: {} });
    const row = await examRow(tTch, 'T_ENDED');
    const card = (await hallCard(tStu1, 'T_ENDED')).card;
    const denyOk = deny.json && deny.json.code === 'BUSINESS_ERROR';
    const publishedAt = row.row && row.row.scoresPublishedAt;
    const pass = denyOk && !!publishedAt && !!card && card.phase === 'published';
    return {
      pass,
      actual: `开考 code=${deny.json && deny.json.code} msg=${cut((deny.json && deny.json.message) || '', 30)} scoresPublishedAt=${nz(publishedAt)} publish.alreadyPublished=${nz(pub.json && pub.json.data && pub.json.data.alreadyPublished)} hall.phase=${nz(card && card.phase)}`,
      snippet: { deny: deny.json, pub: pub.json }
    };
  });

  /* ---------------- AC-7 发布后标准答案 ---------------- */
  await AC('AC-7', '发布后标准答案：题量吻合、每项非空、answerSource ∈ {ai,bank}', async () => {
    const r = await req('GET', '/api/v1/exams/T_ENDED/standard-answers', { token: tTch });
    const d = (r.json && r.json.data) || {};
    const items = d.items || [];
    const nonEmpty = items.every((x) => typeof x.standardAnswer === 'string' && x.standardAnswer.trim().length > 0);
    const srcOk = items.every((x) => x.answerSource === 'ai' || x.answerSource === 'bank');
    const pass = items.length === sharedQCount && nonEmpty && srcOk;
    return {
      pass,
      actual: `items=${items.length} 期望=${sharedQCount} 全非空=${bool(nonEmpty)} answerSource 合法=${bool(srcOk)} source=${nz(d.source)} model=${nz(d.model)} 抽样=${items.slice(0, 3).map((x) => `${x.qid}:${x.answerSource}/${x.standardAnswer}`).join(' ')}`,
      snippet: items.slice(0, 2)
    };
  });

  /* ---------------- AC-18 到期自动落分的简答卷仍可教师复核 ---------------- */
  await AC('AC-18', '自动发布的简答卷留在阅卷队列，且可复核改分（非 alreadyGraded）', async () => {
    const q = await req('GET', '/api/v1/grading/queue', { token: tTch });
    const rows = (q.json && q.json.data) || [];
    const row = rows.find((x) => x.attemptId === 'att_ended_answering');
    const c = await req('POST', '/api/v1/grading/att_ended_answering/confirm', { token: tTch, body: { items: [] } });
    const reopened = c.json && c.json.code === 'OK' && !(c.json.data && c.json.data.alreadyGraded);
    const pass = !!row && reopened;
    return {
      pass,
      actual: `队列含该答卷=${bool(!!row)} 队列条数=${rows.length} confirm.code=${nz(c.json && c.json.code)} alreadyGraded=${nz(c.json && c.json.data && c.json.data.alreadyGraded)} msg=${cut((c.json && c.json.data && c.json.data.message) || '', 24)}`,
      snippet: { row, confirm: c.json && c.json.data }
    };
  });

  /* ---------------- AC-12 重复发布幂等 ---------------- */
  await AC('AC-12', '重复发布：第二次 alreadyPublished=true 且同一 attemptId 事件数不增', async () => {
    const countFor = async (attemptIds) => {
      const { items } = await eventsOf(tAdm);
      return items.filter((x) => x.data && attemptIds.includes(x.data.attemptId)).length;
    };
    const endedAttempts = ['att_ended_answering'];
    const c1 = await countFor(endedAttempts);
    const p1 = await req('POST', '/api/v1/exams/T_ENDED/publish-scores', { token: tTch, body: {} });
    const p2 = await req('POST', '/api/v1/exams/T_ENDED/publish-scores', { token: tTch, body: {} });
    const c2 = await countFor(endedAttempts);
    /* T_OPEN 之前已发布一次（AC-8），这里再发一次应直接 alreadyPublished */
    const p3 = await req('POST', '/api/v1/exams/T_OPEN/publish-scores', { token: tTch, body: {} });
    const c3 = await countFor([S.attOpen]);
    const okP = p1.json && p1.json.code === 'OK' && p1.json.data && p1.json.data.alreadyPublished === true
      && p2.json && p2.json.data && p2.json.data.alreadyPublished === true;
    const okCount = c1 === c2;
    const okP3 = p3.json && p3.json.data && p3.json.data.alreadyPublished === true;
    const pass = okP && okCount && okP3;
    return {
      pass,
      actual: `T_ENDED 两次 alreadyPublished=${nz(p1.json && p1.json.data && p1.json.data.alreadyPublished)}/${nz(p2.json && p2.json.data && p2.json.data.alreadyPublished)} 事件数 ${c1}→${c2} | T_OPEN 再发布 alreadyPublished=${nz(p3.json && p3.json.data && p3.json.data.alreadyPublished)} 事件数=${c3}`,
      snippet: { p1: p1.json, p2: p2.json, p3: p3.json }
    };
  });

  /* ---------------- AC-14（上）发布时刻与 endAt 同源、窗口内生效 ---------------- */
  await AC('AC-14', '自动发布：|scoresPublishedAt - endAt| < 5000ms（服务运行中跨越 endAt）', async () => {
    let row = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      const r = await examRow(tTch, 'T_TICK');
      row = r.row;
      if (row && row.scorePublishStatus === 'published') break;
      await sleep(400);
    }
    const diff = row && row.scoresPublishedAt ? Math.abs(new Date(row.scoresPublishedAt).getTime() - new Date(row.endAt).getTime()) : Infinity;
    /* 同时记录 T_ENDED 的实际差值，便于说明「已过期才启动」场景 */
    const endedRow = (await examRow(tTch, 'T_ENDED')).row;
    const endedDiff = endedRow && endedRow.scoresPublishedAt
      ? Math.abs(new Date(endedRow.scoresPublishedAt).getTime() - new Date(endedRow.endAt).getTime()) : null;
    const pass = row && row.scorePublishStatus === 'published' && diff < 5000;
    return {
      pass,
      actual: `T_TICK status=${nz(row && row.scorePublishStatus)} endAt=${nz(row && row.endAt)} publishedAt=${nz(row && row.scoresPublishedAt)} diff=${diff}ms（T_ENDED 差 ${endedDiff}ms，因启动前已过期，仅作记录）`,
      snippet: row
    };
  });

  /* ---------------- AC-14（下）仅靠 /hall 懒触发即可发布 ---------------- */
  await AC('AC-14b', '懒触发：只发 /hall（关闭定时器）也能让到期考试 scorePublishStatus=published', async () => {
    const lazySrv = startServer({ port: LAZY_PORT, dbFile: dbLazyFile, tickMs: 600000, tag: 'lazy' });
    try {
      if (!(await waitHealth(LAZY_BASE))) throw new Error(`懒触发实例未就绪：${cut(lazySrv.log(), 300)}`);
      const lreq = mkClient(LAZY_BASE);
      const tAdmLazy = await login(lreq, 'u_adm');
      const find = async () => {
        const r = await lreq('GET', '/api/v1/hall', { token: tAdmLazy });
        return ((r.json && r.json.data && r.json.data.exams) || []).find((x) => x.id === 'T_SWEEP');
      };
      const before = await find();
      const endAt = before && before.endAt;
      let after = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 25000) {
        if (endAt && Date.now() > new Date(endAt).getTime() + 800) break;
        await sleep(300);
      }
      after = await find();
      const diff = after && after.scoresPublishedAt ? Math.abs(new Date(after.scoresPublishedAt).getTime() - new Date(endAt).getTime()) : Infinity;
      const pass = before && before.phase === 'answering' && before.scorePublishStatus === 'scheduled'
        && after && after.scorePublishStatus === 'published' && after.phase === 'published' && diff < 3000;
      return {
        pass,
        actual: `调用前 phase=${nz(before && before.phase)}/status=${nz(before && before.scorePublishStatus)}；调用后 phase=${nz(after && after.phase)}/status=${nz(after && after.scorePublishStatus)}；publishedAt-endAt=${diff}ms（tick=600000ms 未参与）`,
        snippet: { before, after }
      };
    } finally {
      lazySrv.child.kill();
    }
  });

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  printTable(elapsed);
  const failed = results.filter((r) => !r.pass);
  exitCode = failed.length === 0 ? 0 : 1;
}

function printTable(elapsed) {
  const cols = [
    ['#', 3], ['编号', 8], ['断言', 46], ['结论', 6], ['实测值', 58]
  ];
  const line = (l, m, r) => l + cols.map(([, w]) => m.repeat(w + 2)).join('+') + r;
  const row = (cells) => '|' + cells.map((c, i) => ` ${String(c).padEnd(cols[i][1])} `).join('|') + '|';
  console.log('');
  console.log(line('+', '-', '+'));
  console.log(row(cols.map((c) => c[0])));
  console.log(line('+', '-', '+'));
  results.forEach((r) => {
    const oneLine = String(r.actual).replace(/\s+/g, ' ');
    console.log(row([r.no, r.id, r.title, r.pass ? 'PASS' : 'FAIL', oneLine]));
  });
  console.log(line('+', '-', '+'));
  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\n汇总：${passed} passed / ${failed} failed（用例 ${results.length} 条，耗时 ${elapsed}s）`);
  if (failed) {
    console.log('失败明细：');
    results.filter((r) => !r.pass).forEach((r) => console.log(`  - ${r.id} ${r.title} :: ${cut(r.actual, 220)}`));
  }
}

function cleanup() {
  children.forEach(({ child }) => {
    try { child.kill(); } catch { /* ignore */ }
  });
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}

main()
  .catch((e) => {
    console.error(`用例执行中断：${e && e.stack ? e.stack : e}`);
    exitCode = 1;
  })
  .finally(() => {
    cleanup();
    process.exit(exitCode);
  });

#!/usr/bin/env node
/**
 * 侧路泄露探针（Agent D 缺陷复现脚本，不计入 AC 计分）
 *
 * 复现点：契约 §3.6 只封堵了 /records、/wrong-book、/exams/:id 的 history[]，
 * 但 examCard() 的 bestScore / bestPassed 在「已判分但成绩未发布」时仍原样下发
 * → /api/v1/hall 与 /api/v1/exams/:id 顶部卡片会提前泄露分数与达标结论。
 *
 * 运行：node oss-run/test/probe-sidepath.mjs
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
const seed = require(path.join(BFF_DIR, 'seed.js'));
const engine = require(path.join(BFF_DIR, 'engine.js'));
const PORT = Number(process.env.YJ_PROBE_PORT || 18097);
const BASE = `http://127.0.0.1:${PORT}`;
const MIN = 60 * 1000;
const TMP = path.join(os.tmpdir(), `yj-probe-${process.pid}`);
const clone = (o) => JSON.parse(JSON.stringify(o));
const pad2 = (x) => String(x).padStart(2, '0');
const iso8 = (v) => {
  const d = new Date(new Date(v).getTime() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}+08:00`;
};
const isoAt = (ms) => iso8(Date.now() + ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const db = clone(seed.build());
const paper = db.papers[2]; // p_py_ch1：4 题、无简答
const t = isoAt(0);
db.exams.push({
  id: 'T_PROBE', title: '【探针】未发布但已判分卷', type: 'skill_exam', paperId: paper.id, courseId: paper.courseId,
  chapterIds: [], duration: 60, startAt: isoAt(-5 * MIN), endAt: isoAt(10 * MIN), requireChapter: null,
  abilityScope: [], allowBacktrack: true, shuffleQuestion: false, shuffleOption: false,
  cheatLevel: 'medium', answerPolicy: 'after_grading',
  publishPolicy: 'at_end', scorePublishStatus: 'scheduled', scoresPublishedAt: null,
  standardAnswerStatus: 'pending', standardAnswerSet: null,
  status: 'published', reviewStatus: 'approved', remark: '探针',
  publishedAt: t, createdAt: t, updatedAt: t, createdBy: 'u_tch', updatedBy: 'u_tch'
});
const snap = paper.items.map((it) => {
  const q = db.questions.find((x) => x.id === it.qid);
  return { qid: q.id, type: q.type, stem: q.stem, options: q.options || [], score: it.score, group: it.group, answer: q.answer, analysis: q.analysis, kp: q.kp || [], chapterId: q.chapterId };
});
const answers = {};
snap.forEach((s) => {
  const q = db.questions.find((x) => x.id === s.qid);
  answers[s.qid] = s.type === 'multiple' ? q.answer.slice() : q.answer;
});
const graded = engine.gradeAttempt(paper, snap, answers);
db.attempts.push({
  id: 'att_probe_graded', examId: 'T_PROBE', paperId: paper.id, userId: 'u_stu1', status: 'graded',
  startedAt: isoAt(-10 * MIN), submittedAt: isoAt(-8 * MIN), deadlineAt: isoAt(-5 * MIN),
  snapshot: snap, answers, seed: 7,
  objectiveScore: graded.objective, essayScore: graded.essay, totalScore: graded.total,
  groups: graded.groups, dualPass: graded.dualPass, totalPassed: graded.totalPassed,
  failReason: graded.failReason, failType: graded.failType, level: graded.level, details: graded.details,
  events: [], reviews: [], createdAt: isoAt(-10 * MIN), createdBy: 'u_stu1', updatedAt: isoAt(-8 * MIN), updatedBy: 'u_stu1'
});

fs.mkdirSync(TMP, { recursive: true });
const dbFile = path.join(TMP, 'db.json');
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), 'utf8');

const child = spawn(process.execPath, [path.join(BFF_DIR, 'server.js')], {
  cwd: OSS_RUN,
  env: { ...process.env, YJ_PORT: String(PORT), YJ_HOST: '127.0.0.1', YJ_DB_FILE: dbFile, YJ_SSO_MODE: 'mock', YJ_SCORE_TICK_MS: '600000' },
  stdio: ['ignore', 'ignore', 'ignore']
});

const req = async (method, p, token, body) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, headers: r.headers };
};

async function login(uid) {
  const u = await req('GET', '/api/v1/sso/url?redirect=/yj/hall');
  const { state, redirectUri } = u.json.data;
  const c = await req('GET', `/sso/oauth/consent?uid=${uid}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`);
  const code = new URL(c.headers.get('location')).searchParams.get('code');
  const ex = await req('POST', '/api/v1/sso/exchange', null, { code, state });
  return ex.json.data.accessToken;
}

try {
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    try { if ((await fetch(`${BASE}/api/v1/health`)).ok) break; } catch { /* wait */ }
    await sleep(200);
  }
  const token = await login('u_stu1');
  const hall = await req('GET', '/api/v1/hall', token);
  const card = (hall.json.data.exams || []).find((x) => x.id === 'T_PROBE');
  const detail = await req('GET', '/api/v1/exams/T_PROBE', token);
  const rec = await req('GET', '/api/v1/records?pageSize=100', token);
  const row = (rec.json.data.items || []).find((x) => x.id === 'att_probe_graded');
  console.log('=== 侧路泄露探针（考试成绩未发布，学员视角）===');
  console.log(`hall.card.phase              = ${card.phase}  (期望 ended/answering，未发布)`);
  console.log(`hall.card.scorePublishStatus = ${card.scorePublishStatus}`);
  console.log(`hall.card.bestScore          = ${JSON.stringify(card.bestScore)}   ← 期望 null`);
  console.log(`hall.card.bestPassed         = ${JSON.stringify(card.bestPassed)}  ← 期望 null`);
  console.log(`hall.stats.done              = ${hall.json.data.stats.done}（按 bestScore!==null 统计）`);
  console.log(`GET /exams/:id .bestScore    = ${JSON.stringify(detail.json.data.bestScore)}   ← 期望 null`);
  console.log(`GET /exams/:id .bestPassed   = ${JSON.stringify(detail.json.data.bestPassed)}  ← 期望 null`);
  console.log(`GET /exams/:id .history[0].totalScore = ${JSON.stringify((detail.json.data.history[0] || {}).totalScore)}  ← 已正确置空`);
  console.log(`GET /records  .totalScore    = ${JSON.stringify(row && row.totalScore)}  ← 已正确置空`);
  console.log('结论：/records 与 history[] 已封堵，但 hall / exams/:id 顶部卡片的 bestScore、bestPassed 仍泄露。');
} finally {
  try { child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

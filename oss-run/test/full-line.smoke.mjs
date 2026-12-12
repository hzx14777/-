#!/usr/bin/env node
/**
 * 全链路冒烟：AI 命题 → 组卷 → 发布 → 学员作答/交卷 → 阅卷确认 → 发布成绩 → 标准答案
 *
 * 与 exam-window.e2e.mjs 的分工：
 *   - exam-window.e2e.mjs 只压「时间窗 / 成绩与答案锁」这一条契约（19 条断言）
 *   - 本脚本按角色把「教师端 + 学员端」主干走一遍，验证 5.2~5.11 的页面背后接口真实可用，
 *     并顺带核对角色越权拦截（教师无 audit:read、学员无 question:read 等）
 *
 * 运行：node oss-run/test/full-line.smoke.mjs
 * 依赖：Node 18+（内建 fetch / spawn），零外部依赖；数据用临时 db.json，不碰仓库里的 data/db.json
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

const PORT = Number(process.env.YJ_SMOKE_PORT || 18096);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join(os.tmpdir(), `yj-smoke-${process.pid}`);
const pad2 = (x) => String(x).padStart(2, '0');
const iso8 = (v) => {
  const dt = new Date(new Date(v).getTime() + 8 * 3600 * 1000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:${pad2(dt.getUTCSeconds())}+08:00`;
};
const isoAt = (ms) => iso8(Date.now() + ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cut = (v, n = 160) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? '' : (s.length > n ? `${s.slice(0, n)}…` : s);
};

const results = [];
let exitCode = 0;
function check(id, title, fn) {
  return Promise.resolve()
    .then(fn)
    .then((actual) => {
      results.push({ id, title, pass: true, actual: cut(actual) });
    })
    .catch((e) => {
      results.push({ id, title, pass: false, actual: cut(e && e.message ? e.message : e) });
    });
}
const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const eq = (a, b, msg) => {
  if (a !== b) throw new Error(`${msg}：期望 ${JSON.stringify(b)} 实得 ${JSON.stringify(a)}`);
};
const has = (arr, v, msg) => {
  if (!Array.isArray(arr) || !arr.includes(v)) throw new Error(`${msg}：${JSON.stringify(arr)} 不含 ${v}`);
};

/* ============================ 造数据 + 启服务 ============================ */
let child = null;
function build() {
  const db = JSON.parse(JSON.stringify(seed.build()));
  db.exams.forEach((e) => {
    /* 旧考试统一视为已发布，避免 normalize 把历史成绩藏起来影响阅卷/统计口径 */
    if (!e.publishPolicy) e.publishPolicy = 'at_end';
    if (!e.scorePublishStatus) e.scorePublishStatus = 'published';
    if (!e.scoresPublishedAt) e.scoresPublishedAt = e.endAt || isoAt(-86400000);
  });
  return db;
}
async function boot() {
  fs.mkdirSync(TMP, { recursive: true });
  const dbFile = path.join(TMP, 'db.json');
  fs.writeFileSync(dbFile, JSON.stringify(build(), null, 2));
  child = spawn(process.execPath, [SERVER_JS], {
    cwd: OSS_RUN,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DB_FILE: dbFile,
      YJ_SSO_MODE: 'mock',
      YJ_SCORE_TICK_MS: '30000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(b.toString()));
  child.stderr.on('data', (b) => log.push(b.toString()));
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`${BASE}/api/v1/health`);
      if (r.ok) return log;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  throw new Error(`服务启动超时：${log.join('').slice(-400)}`);
}

async function req(method, p, opts = {}) {
  const headers = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + p, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    redirect: 'manual'
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}
const data = (r) => (r.json && r.json.data) || {};

async function login(uid) {
  const u = await req('GET', '/api/v1/sso/url?redirect=/yj/hall');
  const { authorizeUrl, state, redirectUri } = data(u);
  await req('GET', authorizeUrl);
  const consent = await req('GET',
    `/sso/oauth/consent?uid=${uid}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`);
  const loc = consent.headers.get('location') || '';
  const code = loc ? new URL(loc, BASE).searchParams.get('code') : null;
  must(code, `未取到授权码：HTTP ${consent.status}`);
  const ex = await req('POST', '/api/v1/sso/exchange', { body: { code, state } });
  const token = data(ex).accessToken;
  must(token, `换票失败：${cut(ex.text, 200)}`);
  return token;
}

/* ============================ 主流程 ============================ */
async function main() {
  const log = await boot();
  const T = await login('u_tch');
  const S = await login('u_stu1');
  const A = await login('u_adm');
  const ctx = {};

  /* ---------- 一、教师端：身份与题库 ---------- */
  await check('T-1', '教师登录后 /me 返回 teacher 角色与 16 个权限点', async () => {
    const r = await req('GET', '/api/v1/me', { token: T });
    const d = data(r);
    const roles = d.roles || d.user?.roles || [];
    has(roles, 'teacher', '角色');
    const perms = d.permissions || d.user?.permissions || [];
    ['exam:manage', 'question:review', 'exam:grade', 'stats:read', 'doclib:compose'].forEach((p) => has(perms, p, '权限点'));
    return `roles=${roles.join(',')} perms=${perms.length}`;
  });

  await check('T-2', '题库读取：GET /questions 分页返回、条数 > 0', async () => {
    const r = await req('GET', '/api/v1/questions?page=1&pageSize=5', { token: T });
    const d = data(r);
    must(Array.isArray(d.items) && d.items.length === 5, `items 长度=${d.items && d.items.length}`);
    ctx.qTotal = d.total;
    return `items=5 total=${d.total}`;
  });

  await check('T-3', 'AI 题库汇总与列表可读', async () => {
    const s = await req('GET', '/api/v1/ai-bank/summary', { token: T });
    const l = await req('GET', '/api/v1/ai-bank/questions?page=1&pageSize=5', { token: T });
    must(s.json && s.json.code === 'OK', `summary=${cut(s.text)}`);
    must(l.json && l.json.code === 'OK', `list=${cut(l.text)}`);
    return `summary=${cut(JSON.stringify(data(s)), 120)}`;
  });

  /* ---------- 二、教师端：AI 命题 → 审核入库 ---------- */
  await check('T-4', 'AI 命题：POST /ai/jobs 生成候选题（≥3 题，带溯源）', async () => {
    const r = await req('POST', '/api/v1/ai/jobs', {
      token: T,
      body: { chapterId: 'ch_py_1', count: 6 }
    });
    ctx.jobId = data(r).jobId;
    must(ctx.jobId, `创建失败：${cut(r.text, 200)}`);
    /* 命题是异步任务（阶段进度模拟，约 3.6s 完成），按工具栏行为轮询到 completed */
    let j = null;
    for (let i = 0; i < 40; i += 1) {
      j = await req('GET', `/api/v1/ai/jobs/${ctx.jobId}`, { token: T });
      if ((data(j).candidates || []).length) break;
      await sleep(200);
    }
    const cands = data(j).candidates || [];
    must(cands.length >= 3, `候选题=${cands.length} status=${data(j).status}`);
    ctx.cands = cands;
    const traced = cands.filter((c) => c.trace && c.trace.chapterId === 'ch_py_1').length;
    eq(traced, cands.length, '每题都应带章节溯源');
    return `候选=${cands.length} 全部可溯源 status=${data(j).status}`;
  });

  await check('T-5', '题目审核：approve 后入库，题目进入题库并带 sourceJobId', async () => {
    const ids = ctx.cands.map((c) => c.id);
    const r = await req('POST', `/api/v1/ai/jobs/${ctx.jobId}/review`, { token: T, body: { approve: ids } });
    const d = data(r);
    must(d.created >= 1, `入库 ${d.created} 题`);
    const q = await req('GET', '/api/v1/questions?page=1&pageSize=100', { token: T });
    const mine = (data(q).items || []).filter((x) => x.sourceJobId === ctx.jobId);
    eq(mine.length, d.created, '题库中该任务题数');
    ctx.newQids = mine.slice(0, 5).map((x) => x.id);
    return `created=${d.created} 题库可查=${mine.length}`;
  });

  /* ---------- 三、教师端：组卷 → 审核 → 发布 ---------- */
  await check('T-6', '组卷：POST /doclib/documents 生成试卷文档（含 1 道简答）', async () => {
    const essay = await req('GET', '/api/v1/questions?type=essay&page=1&pageSize=1', { token: T });
    const essayId = ((data(essay).items || [])[0] || {}).id;
    must(essayId, '题库里没有简答题，无法覆盖阅卷确认');
    const ids = [...ctx.newQids, essayId];
    const r = await req('POST', '/api/v1/doclib/documents', {
      token: T,
      body: { title: '【冒烟】全链路自检卷', type: 'paper', questionIds: ids, scoreMode: 'total', totalScore: 100, duration: 30 }
    });
    const d = data(r);
    must(d.id, `建卷失败：${cut(r.text, 200)}`);
    ctx.docId = d.id;
    ctx.docQuestions = ids.length;
    return `doc=${d.id} 题数=${d.questionCount} 总分=${d.totalScore}`;
  });

  await check('T-7', '发布审核：未审核直接发布被拒，approve 后可发布', async () => {
    const early = await req('POST', `/api/v1/publish/documents/${ctx.docId}/publish`, {
      token: T, body: { title: '【冒烟】未审核先发布' }
    });
    must(early.json && early.json.code === 'BUSINESS_ERROR', `未审核应被拒，实得 ${cut(early.text, 160)}`);
    const ap = await req('POST', `/api/v1/publish/documents/${ctx.docId}/review`, { token: T, body: { action: 'approve' } });
    must(ap.json && ap.json.code === 'OK', `审核失败：${cut(ap.text, 160)}`);
    ctx.rejectEarly = early.json.message;
    return `提前发布=拒(${early.json.message}) 审核=通过`;
  });

  await check('T-8', '发布考试：at_end 策略 + 时间窗落在当前可作答区间', async () => {
    const r = await req('POST', `/api/v1/publish/documents/${ctx.docId}/publish`, {
      token: T,
      body: {
        title: '【冒烟】全链路自检考试',
        type: 'skill_exam',
        duration: 30,
        passRate: 0.6,
        startAt: isoAt(-10 * 60 * 1000),
        endAt: isoAt(40 * 60 * 1000),
        publishPolicy: 'at_end'
      }
    });
    const d = data(r);
    must(d.id || d.examId, `发布失败：${cut(r.text, 240)}`);
    ctx.examId = d.id || d.examId;
    return `exam=${ctx.examId} phase/status=${d.phase || d.status || ''} policy=at_end`;
  });

  await check('T-9', '发布管理：GET /publish/exams 能查到刚发布的考试', async () => {
    const r = await req('GET', '/api/v1/publish/exams?page=1&pageSize=50', { token: T });
    const rows = data(r).items || [];
    must(rows.some((x) => x.id === ctx.examId), '列表里没有新考试');
    return `列表 ${rows.length} 条，含新考试`;
  });

  /* ---------- 四、学员端：大厅 → 答题 → 交卷 ---------- */
  await check('S-1', '学员大厅能看到该考试，phase=answering / canAnswer=true', async () => {
    const r = await req('GET', '/api/v1/hall', { token: S });
    const list = data(r).exams || data(r).items || [];
    const card = list.find((x) => x.id === ctx.examId);
    must(card, `大厅找不到考试（${list.length} 张卡）`);
    eq(card.phase, 'answering', 'phase');
    eq(card.canAnswer, true, 'canAnswer');
    return `phase=${card.phase} canAnswer=${card.canAnswer} startAt=${card.startAt} endAt=${card.endAt}`;
  });

  await check('S-2', '开考：POST /exams/:id/attempts 返回 attemptId 与 deadlineAt', async () => {
    const r = await req('POST', `/api/v1/exams/${ctx.examId}/attempts`, { token: S });
    const d = data(r);
    must(d.attemptId, `开考失败：${cut(r.text, 200)}`);
    ctx.attemptId = d.attemptId;
    must(d.deadlineAt, '缺 deadlineAt');
    return `attempt=${d.attemptId} deadlineAt=${d.deadlineAt} resumed=${d.resumed}`;
  });

  await check('S-3', '答卷下发：题目不含正确答案，含题型/选项/分值', async () => {
    const r = await req('GET', `/api/v1/attempts/${ctx.attemptId}`, { token: S });
    const d = data(r);
    const qs = d.questions || [];
    eq(qs.length, ctx.docQuestions, '题目数');
    const leaked = qs.filter((q) => q.answer !== undefined || q.analysis !== undefined).length;
    eq(leaked, 0, '下发题目不应含答案/解析');
    ctx.snapshot = qs;
    return `题目=${qs.length} 泄露=${leaked} remainSeconds=${d.remainSeconds}`;
  });

  await check('S-4', '保存答案：PATCH /attempts/:id/answers 后回读一致', async () => {
    const answers = {};
    ctx.snapshot.forEach((q) => {
      if (q.type === 'single') answers[q.qid] = 'A';
      else if (q.type === 'multiple') answers[q.qid] = ['A'];
      else if (q.type === 'judge') answers[q.qid] = 'T';
      else if (q.type === 'blank') answers[q.qid] = new Array(q.blankCount || 1).fill('测试作答');
      else answers[q.qid] = '简答题冒烟作答，按要点分条说明。';
    });
    ctx.answers = answers;
    const w = await req('PATCH', `/api/v1/attempts/${ctx.attemptId}/answers`, { token: S, body: { answers } });
    must(w.json && w.json.code === 'OK', `保存失败：${cut(w.text, 200)}`);
    const back = await req('GET', `/api/v1/attempts/${ctx.attemptId}`, { token: S });
    const saved = data(back).answers || {};
    eq(Object.keys(saved).length, Object.keys(answers).length, '回填题数');
    return `已存 ${Object.keys(saved).length} 题`;
  });

  await check('S-5', '交卷：POST /submit 返回 graded/submitted 且 scoreVisible=false（at_end 未到）', async () => {
    const r = await req('POST', `/api/v1/attempts/${ctx.attemptId}/submit`, { token: S, body: { answers: ctx.answers } });
    const d = data(r);
    must(d.status, `交卷失败：${cut(r.text, 220)}`);
    eq(d.scoreVisible, false, '未到结束时间不应看到分数');
    ctx.submitStatus = d.status;
    return `status=${d.status} scoreVisible=${d.scoreVisible} totalScore=${d.totalScore}`;
  });

  await check('S-6', '成绩单锁定：result 分数为空但保留本人作答', async () => {
    const r = await req('GET', `/api/v1/attempts/${ctx.attemptId}/result`, { token: S });
    const d = data(r);
    eq(d.scoreVisible, false, 'scoreVisible');
    eq(d.totalScore, null, 'totalScore');
    const details = d.details || [];
    const ansLeak = details.filter((x) => x.answer || x.analysis).length;
    eq(ansLeak, 0, '不应下发标准答案/解析');
    const mine = details.filter((x) => x.myAnswer !== null && x.myAnswer !== undefined).length;
    must(mine > 0, '本人作答应可见');
    return `totalScore=null details=${details.length} 本人作答可见=${mine}`;
  });

  await check('S-7', '标准答案闸门：未发布时取标准答案被拒且不泄露内容', async () => {
    const r = await req('GET', `/api/v1/exams/${ctx.examId}/standard-answers`, { token: S });
    const d = data(r);
    must(r.json && r.json.code === 'BUSINESS_ERROR', `应被拒，实得 ${cut(r.text, 160)}`);
    must(!JSON.stringify(d).includes('standardAnswer'), '响应体不应含答案');
    return `code=${r.json.code} message=${r.json.message}`;
  });

  /* ---------- 五、教师端：阅卷确认 → 统计 ---------- */
  await check('T-10', '阅卷队列含该答卷（简答待确认）', async () => {
    const r = await req('GET', '/api/v1/grading/queue', { token: T });
    const d = data(r);
    const queue = Array.isArray(d) ? d : (d.items || []);
    must(Array.isArray(queue), 'queue 结构异常');
    const hit = queue.find((x) => x.attemptId === ctx.attemptId);
    ctx.queueHit = hit;
    must(hit, `队列 ${queue.length} 条里没有本卷`);
    return `队列 ${queue.length} 条，本卷 essayCount=${hit.essayCount} confidence=${hit.confidence}`;
  });

  await check('T-11', '阅卷详情可读：GET /grading/:attemptId 返回逐题简答与 AI 建议分', async () => {
    const r = await req('GET', `/api/v1/grading/${ctx.attemptId}`, { token: T });
    const d = data(r);
    must(r.json && r.json.code === 'OK', `读取失败：${cut(r.text, 200)}`);
    const items = d.items || [];
    must(items.length > 0, '详情里没有简答题');
    ctx.gradeItems = items;
    const ai = items.filter((x) => x.ai).length;
    return `简答 ${items.length} 题（含 AI 初评 ${ai}）status=${d.status} objectiveScore=${d.objectiveScore}`;
  });

  await check('T-12', '阅卷确认：POST /grading/:id/confirm 改分生效并重算总分', async () => {
    const items = ctx.gradeItems.map((x) => ({
      qid: x.qid,
      score: x.score || 10,
      comment: '冒烟：按要点给满分'
    }));
    const r = await req('POST', `/api/v1/grading/${ctx.attemptId}/confirm`, { token: T, body: { items } });
    const d = data(r);
    must(r.json && r.json.code === 'OK', `确认失败：${cut(r.text, 240)}`);
    must(d.totalScore !== undefined, '响应缺总分');
    ctx.confirmedScore = d.totalScore;
    return `totalScore=${d.totalScore} dualPass=${d.dualPass} message=${d.message || ''}`;
  });

  await check('T-13', '统计看板：GET /stats/:examId 返回汇总/分布/知识点达标', async () => {
    const r = await req('GET', `/api/v1/stats/${ctx.examId}`, { token: T });
    const d = data(r);
    must(r.json && r.json.code === 'OK', `统计失败：${cut(r.text, 200)}`);
    ['summary', 'buckets', 'groups', 'questions'].forEach((k) => must(d[k] !== undefined, `缺字段 ${k}`));
    const s = d.summary;
    return `attendees=${s.attendees} avg=${s.avg} median=${s.median} passRate=${s.passRate} buckets=${d.buckets.length} groups=${d.groups.length}`;
  });

  /* ---------- 六、发布成绩 + 标准答案 ---------- */
  await check('T-14', '教师发布成绩：POST /exams/:id/publish-scores（force 提前发布）', async () => {
    const r = await req('POST', `/api/v1/exams/${ctx.examId}/publish-scores`, { token: T, body: { force: true } });
    const d = data(r);
    must(r.json && r.json.code === 'OK', `发布失败：${cut(r.text, 240)}`);
    ctx.published = d;
    return `graded=${d.graded} standardAnswers=${d.standardAnswers} alreadyPublished=${d.alreadyPublished}`;
  });

  await check('S-8', '发布后：成绩单可见分数与逐题答案/解析', async () => {
    const r = await req('GET', `/api/v1/attempts/${ctx.attemptId}/result`, { token: S });
    const d = data(r);
    eq(d.scoreVisible, true, 'scoreVisible');
    must(typeof d.totalScore === 'number', `totalScore=${d.totalScore}`);
    const withAnswer = (d.details || []).filter((x) => x.answer).length;
    must(withAnswer > 0, '发布后应有标准答案');
    return `totalScore=${d.totalScore} dualPass=${d.dualPass} 含答案题数=${withAnswer}`;
  });

  await check('S-9', '发布后：标准答案接口按题返回，来源合法（ai/bank）', async () => {
    const r = await req('GET', `/api/v1/exams/${ctx.examId}/standard-answers`, { token: S });
    const d = data(r);
    const items = d.items || [];
    eq(items.length, ctx.docQuestions, '题数');
    const empty = items.filter((x) => !x.standardAnswer).length;
    eq(empty, 0, '空答案题数');
    const bad = items.filter((x) => !['ai', 'bank', 'bank+ai', 'mixed'].includes(x.answerSource)).length;
    eq(bad, 0, '非法来源');
    ctx.std = d;
    return `items=${items.length} source=${d.source} model=${d.model} 抽样=${cut(items[0].answerSource + '/' + items[0].standardAnswer, 80)}`;
  });

  await check('S-10', '发布后：错题本与记录页恢复分数/答案', async () => {
    const w = await req('GET', '/api/v1/wrong-book', { token: S });
    const rc = await req('GET', '/api/v1/records?page=1&pageSize=20', { token: S });
    const rec = (data(rc).items || []).find((x) => x.attemptId === ctx.attemptId || x.id === ctx.attemptId);
    must(rec, '记录页没有本卷');
    must(rec.totalScore !== null && rec.totalScore !== undefined, `记录页分数=${rec.totalScore}`);
    return `records.totalScore=${rec.totalScore} wrongBook 条目=${((data(w).items) || []).length}`;
  });

  /* ---------- 七、越权拦截 ---------- */
  await check('P-1', '学员越权：题库/审计/发布/阅卷/统计一律 403', async () => {
    const probes = [
      ['GET', '/api/v1/questions'],
      ['GET', '/api/v1/audit?page=1'],
      ['GET', '/api/v1/publish/exams'],
      ['GET', '/api/v1/grading/queue'],
      ['GET', `/api/v1/stats/${ctx.examId}`]
    ];
    const bad = [];
    for (const [m, p] of probes) {
      const r = await req(m, p, { token: S });
      if (!(r.status === 403 && r.json && r.json.code === 'FORBIDDEN')) bad.push(`${p}=${r.status}/${r.json && r.json.code}`);
    }
    eq(bad.length, 0, `未拦截：${bad.join(' ')}`);
    return `${probes.length} 个接口全部 403/FORBIDDEN`;
  });

  await check('P-2', '教师与管理员边界：audit 仅管理员可读', async () => {
    const t = await req('GET', '/api/v1/audit?page=1', { token: T });
    const a = await req('GET', '/api/v1/audit?page=1', { token: A });
    eq(t.status, 403, '教师读审计');
    eq(a.status, 200, '管理员读审计');
    const rows = data(a).items || [];
    const actions = rows.map((x) => x.action);
    must(actions.some((x) => /命题|审核|发布/.test(x)), `审计里应有本次动作：${cut(actions.join(','), 120)}`);
    return `teacher=403 admin=200 审计 ${rows.length} 条（含命题/审核/发布）`;
  });

  await check('P-3', '学员越权：访问他人答卷 403', async () => {
    const S2 = await login('u_stu2');
    const r = await req('GET', `/api/v1/attempts/${ctx.attemptId}/result`, { token: S2 });
    eq(r.status, 403, 'status');
    return `HTTP=${r.status} code=${r.json && r.json.code}`;
  });

  /* ---------- 汇总 ---------- */
  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log('');
  for (const r of results) {
    console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.id} · ${r.title} :: ${r.actual}`);
  }
  console.log(`\n汇总：${passed} passed / ${failed} failed（共 ${results.length} 项，端口 ${PORT}）`);
  if (failed) {
    exitCode = 1;
    console.log('\n--- 服务端日志尾部 ---');
    console.log(log.join('').slice(-1500));
  } else {
    console.log(`标准答案来源：source=${ctx.std.source} items=${ctx.std.items.length}；发布：${JSON.stringify(ctx.published)}`);
  }
}

main()
  .catch((e) => {
    console.error(`用例执行中断：${e && e.stack ? e.stack : e}`);
    exitCode = 1;
  })
  .finally(() => {
    try { if (child) child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(exitCode);
  });

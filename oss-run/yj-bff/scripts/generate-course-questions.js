#!/usr/bin/env node
/**
 * 课程结业卷 · 批量命题（走 AI 命题工作台的正式链路）
 *
 * 为什么不在脚本里复制一套出题模板：genCandidates 是平台的命题引擎（含自检、题干去重、
 * 溯源摘要），脚本里再写一份必然与线上行为漂移。这里改为调本机 HTTP 接口：
 *   1) 教师登录拿 accessToken
 *   2) 对每个章节 POST /api/v1/ai/jobs（count=10，默认题型配比）
 *   3) 轮询任务直到候选下发，再 POST /api/v1/ai/jobs/:id/review 全部通过
 * 题目由服务端写库，脚本本身不碰 db.json。
 *
 * 幂等：审核入库按题干（全库精确匹配）去重，重复执行只会新增缺失的题目，created 为 0 属正常。
 *
 * 用法（服务运行中执行）：
 *   node scripts/generate-course-questions.js [--base http://127.0.0.1] [--course lc2,lc3] [--dry-run]
 */
const fs = require('node:fs');
const path = require('node:path');

const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
const ACCOUNT = process.env.YJ_TEACHER_ACCOUNT || 'T1001';
const PASSWORD = process.env.YJ_TEACHER_PASSWORD || '123456';

function arg(name, def = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const BASE = (arg('base', process.env.SMOKE_BASE || 'http://127.0.0.1')).replace(/\/$/, '');
const DRY = process.argv.includes('--dry-run');
const ONLY = arg('course', '').split(',').map((s) => s.trim()).filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, { method = 'GET', token = '', body } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      token ? { Authorization: `Bearer ${token}` } : {}
    ),
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
}

function loadDb() {
  if (!fs.existsSync(DB_FILE)) throw new Error(`找不到数据文件：${DB_FILE}`);
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

async function main() {
  const db = loadDb();
  const courses = db.courses
    .filter((c) => String(c.id).startsWith('lc'))
    .filter((c) => !ONLY.length || ONLY.includes(c.id));
  if (!courses.length) {
    console.error('没有待处理的课程（需要 lc* 课程，可先用 sync-learning-courses.js 同步目录）');
    process.exit(2);
  }

  const targets = [];
  courses.forEach((c) => {
    const chapters = db.chapters.filter((x) => x.courseId === c.id).sort((a, b) => (a.order || 0) - (b.order || 0));
    chapters.forEach((ch) => targets.push({ course: c, chapter: ch }));
  });
  console.log(`目标：${courses.length} 门课 / ${targets.length} 个章节（${BASE}）`);
  if (DRY) {
    targets.forEach((t) => console.log(`  - ${t.course.id} ${t.course.name} / ${t.chapter.id} ${t.chapter.name}（${t.chapter.kps.length} 知识点）`));
    return;
  }

  const login = await api('/api/v1/auth/password/login', { method: 'POST', body: { account: ACCOUNT, password: PASSWORD } });
  const token = (login.json && login.json.data && login.json.data.accessToken) || '';
  if (!token) {
    console.error(`登录失败（HTTP ${login.status}）：${JSON.stringify(login.json).slice(0, 200)}`);
    process.exit(1);
  }

  let totalCreated = 0;
  for (const t of targets) {
    const job = await api('/api/v1/ai/jobs', { method: 'POST', token, body: { chapterId: t.chapter.id, count: 10 } });
    const jobId = job.json && job.json.data && job.json.data.jobId;
    if (!jobId) {
      console.error(`  ✗ ${t.chapter.id} 建任务失败：${JSON.stringify(job.json).slice(0, 160)}`);
      continue;
    }
    let cands = [];
    for (let i = 0; i < 12; i++) {
      await sleep(700);
      const one = await api(`/api/v1/ai/jobs/${jobId}`, { token });
      const d = (one.json && one.json.data) || {};
      cands = d.candidates || [];
      if (cands.length) break;
    }
    if (!cands.length) {
      console.error(`  ✗ ${t.chapter.id} 超时未产出候选（job=${jobId}）`);
      continue;
    }
    const ids = cands.map((c) => c.id);
    const rev = await api(`/api/v1/ai/jobs/${jobId}/review`, { method: 'POST', token, body: { approve: ids, reject: [] } });
    const created = (rev.json && rev.json.data && rev.json.data.created) || 0;
    totalCreated += created;
    console.log(`  ✓ ${t.course.name} / ${t.chapter.name}：候选 ${cands.length}，入库 ${created}`);
  }
  console.log(`完成：新增题目 ${totalCreated} 道`);
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

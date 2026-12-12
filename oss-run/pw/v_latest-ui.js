/**
 * 浏览器级验收（当前主线 topic/exam-window）：教师端页面渲染 + 学员答题/交卷真实交互
 *
 * 与 API 级测试的分工：exam-window.e2e.mjs 证明接口契约，full-line.smoke.mjs 证明主干接口可用，
 * 本脚本补最后一层——真实浏览器里点进去能不能用（页面是否 403/404、有无 JS 报错、按钮是否可点）。
 *
 * 运行：node oss-run/pw/v_latest-ui.js
 * 依赖：playwright（oss-run/pw/node_modules）+ 本机 chromium；服务由脚本自己拉起（临时 db，不碰 data/db.json）
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OSS_RUN = path.resolve(__dirname, '..');
const SERVER = path.join(OSS_RUN, 'yj-bff', 'server.js');
const seed = require(path.join(OSS_RUN, 'yj-bff', 'seed.js'));
const PORT = Number(process.env.YJ_UI_PORT || 18097);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = 'C:/Users/24243/Desktop/考试项目/output/verify-latest';
const TMP = path.join(os.tmpdir(), `yj-ui-${process.pid}`);

const rows = [];
let child = null;
const ok = (id, title, extra = '') => rows.push({ id, title, pass: true, extra });
const bad = (id, title, extra = '') => rows.push({ id, title, pass: false, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const db = JSON.parse(JSON.stringify(seed.build()));
  /* 历史考试按「已发布」处理，避免 normalize 把存量成绩藏起来，本脚本只关心页面能否渲染 */
  db.exams.forEach((e) => {
    e.publishPolicy = e.publishPolicy || 'at_end';
    e.scorePublishStatus = 'published';
    e.scoresPublishedAt = e.scoresPublishedAt || e.endAt || new Date().toISOString();
  });
  const dbFile = path.join(TMP, 'db.json');
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
  child = spawn(process.execPath, [SERVER], {
    cwd: OSS_RUN,
    env: { ...process.env, YJ_PORT: String(PORT), YJ_HOST: '127.0.0.1', YJ_DB_FILE: dbFile, YJ_SSO_MODE: 'mock' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(b.toString()));
  child.stderr.on('data', (b) => log.push(b.toString()));
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/v1/health`);
      if (r.ok) return log;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  throw new Error(`服务启动超时：${log.join('').slice(-300)}`);
}

/* ===================== 接口侧准备数据（走 Mock SSO 换票，与浏览器同一套） ===================== */
async function apiReq(method, p, token, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}
async function apiLogin(uid) {
  const u = await apiReq('GET', '/api/v1/sso/url?redirect=/yj/hall');
  const { authorizeUrl, state, redirectUri } = (u.json && u.json.data) || {};
  await apiReq('GET', authorizeUrl);
  const c = await apiReq('GET', `/sso/oauth/consent?uid=${uid}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`);
  const code = new URL(c.headers.get('location'), BASE).searchParams.get('code');
  const ex = await apiReq('POST', '/api/v1/sso/exchange', null, { code, state });
  return ex.json.data.accessToken;
}
/** 造一场「进行中 + at_end（成绩结束才发布）」的考试，供学员端真实走一遍答题/交卷/锁定 */
async function makeLiveExam() {
  const t = await apiLogin('u_tch');
  const qs = await apiReq('GET', '/api/v1/questions?page=1&pageSize=20', t);
  const items = (qs.json.data.items || []).slice(0, 4);
  const doc = await apiReq('POST', '/api/v1/doclib/documents', t, {
    title: '【UI 验收】成绩待发布自检卷', type: 'paper',
    questionIds: items.map((x) => x.id), scoreMode: 'per-question', scorePerQuestion: 10, duration: 20
  });
  const docId = doc.json.data.id;
  await apiReq('POST', `/api/v1/publish/documents/${docId}/review`, t, { action: 'approve' });
  const pub = await apiReq('POST', `/api/v1/publish/documents/${docId}/publish`, t, {
    title: '【UI 验收】成绩待发布自检考试', type: 'skill_exam', duration: 20, passRate: 0.6,
    startAt: new Date(Date.now() - 5 * 60000).toISOString(),
    endAt: new Date(Date.now() + 25 * 60000).toISOString(),
    publishPolicy: 'at_end'
  });
  return pub.json.data.id || pub.json.data.examId;
}

/** Mock 认证中心：点「前往统一认证中心登录」→ 选身份 → 回调落大厅 */
async function login(ctx, who) {
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errs.push(`console: ${m.text().slice(0, 160)}`));
  await page.goto(`${BASE}/yj/login`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /前往统一认证中心登录/ }).click();
  await page.waitForURL(/\/sso\/oauth\/authorize/, { timeout: 15000 });
  await page.locator('a.b', { hasText: who }).first().click();
  await page.waitForURL(/\/yj\/(hall|sso\/callback)/, { timeout: 20000 });
  await page.waitForTimeout(1200);
  return { page, errs };
}

async function main() {
  const log = await boot();
  const browser = await chromium.launch({ headless: true });

  /* ================= 教师端 ================= */
  const tctx = await browser.newContext({ viewport: { width: 1560, height: 940 } });
  const { page: tp, errs: terr } = await login(tctx, 'T1001');
  await tp.waitForTimeout(800);
  await tp.screenshot({ path: `${SHOTS}/t0-hall.png`, fullPage: false });

  const navLabels = await tp.locator('.yj-nav-label').allInnerTexts();
  if (navLabels.length >= 8) ok('U-1', '教师端侧栏菜单渲染', navLabels.length + ' 项：' + navLabels.join('/'));
  else bad('U-1', '教师端侧栏菜单渲染', `只渲染 ${navLabels.length} 项：${navLabels.join('/')}`);

  const pages = [
    ['/yj/hall', '考试大厅'],
    ['/yj/wrong', '错题本'],
    ['/yj/admission', '准入资格'],
    ['/yj/workbench', 'AI 命题工作台'],
    ['/yj/ai-bank', 'AI 题库'],
    ['/yj/doclib', '文档库'],
    ['/yj/publish', '考试发布'],
    ['/yj/grading', '阅卷中心'],
    ['/yj/manage', '考试管理']
  ];
  const badPages = [];
  for (const [p, name] of pages) {
    const before = terr.length;
    await tp.goto(BASE + p, { waitUntil: 'networkidle' });
    await tp.waitForTimeout(700);
    const body = await tp.locator('body').innerText();
    const is403 = /无访问权限|403|没有权限/.test(body);
    const is404 = /页面不存在|404/.test(body);
    const newErr = terr.slice(before);
    if (is403 || is404 || newErr.length) badPages.push(`${name}(${is403 ? '403' : is404 ? '404' : newErr[0].slice(0, 60)})`);
    await tp.screenshot({ path: `${SHOTS}/t-${p.split('/').pop()}.png` });
  }
  if (!badPages.length) ok('U-2', '教师端 9 个业务页全部可打开且无 JS 报错', pages.map((x) => x[1]).join('/'));
  else bad('U-2', '教师端页面存在异常', badPages.join('，'));

  /* 页面里真实存在的功能点：抽查按钮/表头，避免「页面能开但内容是空的」 */
  await tp.goto(`${BASE}/yj/grading`, { waitUntil: 'networkidle' });
  await tp.waitForTimeout(600);
  const gradeText = await tp.locator('body').innerText();
  const gradeKeys = ['待阅', '置信度', '客观', '确认'].filter((k) => gradeText.includes(k));
  if (gradeKeys.length >= 2) ok('U-3', '阅卷中心有实际队列内容', `命中关键字：${gradeKeys.join('/')}`);
  else bad('U-3', '阅卷中心内容缺失', `关键字命中 ${gradeKeys.join('/') || '无'}`);

  await tp.goto(`${BASE}/yj/publish`, { waitUntil: 'networkidle' });
  await tp.waitForTimeout(600);
  const tab = tp.getByRole('tab', { name: /已发布考试管理/ }).first();
  if (await tab.count()) {
    await tab.click();
    await tp.waitForTimeout(700);
  }
  const pubText = await tp.locator('body').innerText();
  const pubKeys = ['成绩发布', '待阅卷', '发布状态'].filter((k) => pubText.includes(k));
  if (pubKeys.length >= 2) ok('U-4', '考试发布页「已发布考试管理」含成绩发布列', `命中：${pubKeys.join('/')}`);
  else bad('U-4', '考试发布页缺成绩发布列', `命中 ${pubKeys.join('/') || '无'}`);

  /* ================= 学员端：答题 → 交卷 ================= */
  const sctx = await browser.newContext({ viewport: { width: 1560, height: 940 } });
  const { page: sp, errs: serr } = await login(sctx, '2023011');
  await sp.waitForTimeout(800);
  await sp.screenshot({ path: `${SHOTS}/s0-hall.png` });

  if (await sp.locator('.yj-hero-title').count()) ok('U-5', '学员大厅渲染主视觉卡', await sp.locator('.yj-hero-title').first().innerText());
  else bad('U-5', '学员大厅无主视觉卡', '');

  /* 选一场尚未作答的考试：e_ns_skill（u_stu1 无作答记录） */
  const liveExamId = await makeLiveExam();
  await sp.goto(`${BASE}/yj/exam/${liveExamId}`, { waitUntil: 'networkidle' });
  await sp.waitForTimeout(700);
  const detailText = await sp.locator('body').innerText();
  await sp.screenshot({ path: `${SHOTS}/s1-detail.png` });
  if (/判定规则|双达标/.test(detailText)) ok('U-6', '考试详情页含判定规则（双达标）区块', '');
  else bad('U-6', '考试详情页缺判定规则', detailText.slice(0, 80));

  const startBtn = sp.getByRole('button', { name: /开始考试|重新开始|继续答题/ }).first();
  if (!(await startBtn.count())) {
    bad('U-7', '详情页有可点的开考按钮', `按钮文案：${(await sp.locator('button').allInnerTexts()).join('|')}`);
  } else {
    const label = (await startBtn.innerText()).trim();
    await startBtn.click();
    await sp.waitForURL(/\/yj\/(answer|exam)\//, { timeout: 20000 }).catch(() => {});
    await sp.waitForTimeout(1500);
    const url = sp.url();
    if (/\/yj\/answer\//.test(url)) {
      ok('U-7', '点击开考后进入答题页', `${label} → ${url.replace(BASE, '')}`);
      await sp.screenshot({ path: `${SHOTS}/s2-answer.png` });

      /* 作答第一题：单选点选项 / 简答填文本域 */
      const option = sp.locator('.yj-opt, .yj-option, label.ant-radio-wrapper, .ant-radio-wrapper').first();
      if (await option.count()) {
        await option.click({ timeout: 5000 }).catch(() => {});
        await sp.waitForTimeout(600);
      }
      const answeredText = await sp.locator('body').innerText();
      const sheetHit = /已答\s*\d+\s*\/\s*\d+/.exec(answeredText);
      if (sheetHit) ok('U-8', '答题页有答题卡与已答计数', sheetHit[0]);
      else bad('U-8', '答题页缺已答计数', answeredText.match(/答题卡[^\n]*/)?.[0] || '');

      if (/自动保存/.test(answeredText)) ok('U-9', '答题页展示自动保存状态', (answeredText.match(/答案[^\n]*保存[^\n]*/) || [''])[0].slice(0, 40));
      else bad('U-9', '答题页无自动保存提示', '');

      /* 交卷：点「交卷」→ 二次确认 → 确认交卷 */
      const submit = sp.getByRole('button', { name: /^交卷/ }).first();
      if (!(await submit.count())) {
        bad('U-10', '答题页有交卷按钮', (await sp.locator('button').allInnerTexts()).join('|'));
      } else {
        await submit.click();
        await sp.waitForTimeout(800);
        const modal = await sp.locator('.ant-modal-content, .ant-modal').count();
        await sp.screenshot({ path: `${SHOTS}/s3-submit-confirm.png` });
        if (modal) ok('U-10', '交卷有二次确认弹窗', '');
        else bad('U-10', '交卷无二次确认', '');
        const confirm = sp.getByRole('button', { name: /确认交卷|确定|确认/ }).last();
        await confirm.click({ timeout: 8000 }).catch(() => {});
        await sp.waitForTimeout(2500);
        const after = sp.url();
        const afterText = await sp.locator('body').innerText();
        await sp.screenshot({ path: `${SHOTS}/s4-after-submit.png` });
        if (/\/yj\/result\//.test(after) || /成绩|已交卷/.test(afterText)) {
          ok('U-11', '交卷后跳转成绩单/交卷成功提示', `${after.replace(BASE, '')}`);
        } else {
          bad('U-11', '交卷后未跳转', `${after.replace(BASE, '')} ${afterText.slice(0, 80)}`);
        }
        const lockHit = /成绩与标准答案待发布/.test(afterText) && /距成绩发布/.test(afterText);
        const scoreLeak = /总分\s*\d/.test(afterText) || /得分率\s*\d/.test(afterText);
        if (lockHit && !scoreLeak) {
          ok('U-12', '未到结束时间：成绩单显示「成绩与标准答案待发布」倒计时，且无分数泄露',
            (afterText.match(/\d{2}:\d{2}:\d{2}/) || [''])[0] + ' 倒计时');
        } else {
          bad('U-12', '成绩锁定卡异常', `lock=${lockHit} leak=${scoreLeak} ${afterText.slice(0, 100)}`);
        }

        if (serr.length) bad('U-13', '学员端全程无 JS 报错', serr.slice(0, 2).join(' | '));
        else ok('U-13', '学员端全程无 JS 报错', '');
      }
    } else {
      bad('U-7', '点击开考后进入答题页', `按钮「${label}」点击后停在 ${url.replace(BASE, '')}，提示：${(await sp.locator('body').innerText()).slice(0, 120)}`);
    }
  }

  await browser.close();

  const passed = rows.filter((r) => r.pass).length;
  console.log('');
  rows.forEach((r) => console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.id} · ${r.title} :: ${r.extra}`));
  console.log(`\n汇总：${passed} passed / ${rows.length - passed} failed`);
  if (passed !== rows.length) {
    console.log('\n--- 服务端日志 ---');
    console.log(log.join('').slice(-800));
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(passed === rows.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  try { if (child) child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});

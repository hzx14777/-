/* 学生端答题页验收：可返回上一题/已答题（可回查修改）+ 简答题输入框无占位文字 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/answer-backtrack-test';
const DATA = path.join(TMP, 'data');
const PORT = 18131;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-answer-backtrack';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    const src = path.join(BFF, 'data', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
}

async function api(p, token, body, method) {
  const res = await fetch(API_BASE + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: `Bearer ${token}` } : {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', (d) => { log += String(d); });
  server.stderr.on('data', (d) => { log += String(d); });

  const browser = await chromium.launch({ headless: true });
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${BASE}/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('在线测试服务启动', up, up ? '' : log.slice(-400));
    if (!up) return;

    /* 管理员发布一份新周考（走移动端周考发布链路 → 同步主库考试） */
    const admLogin = await api('/api/v1/auth/password/login', '', { account: 'admin', password: '123456' });
    const admToken = admLogin.data?.data?.accessToken || '';
    const counts = { single: 5, multiple: 5, judge: 10, essay: 2 };
    const draft = await api('/api/v1/v2/admin/exams/draft', admToken, { bankId: BANK, title: '回查验收周考', counts, totalScore: 100 });
    const items = draft.data?.data?.items || [];
    check('管理员生成 22 题草稿', draft.data?.code === 'OK' && items.length === 22, `items=${items.length}`);
    const pub = await api('/api/v1/v2/admin/exams/publish', admToken, {
      bankId: BANK,
      title: '回查验收周考',
      totalScore: 100,
      questionIds: items.map((q) => q.id)
    });
    const exam = pub.data?.data?.exam;
    check('管理员发布新周考', pub.data?.code === 'OK' && !!exam?.id, JSON.stringify(pub.data).slice(0, 140));
    if (!exam?.id) return;

    /* 学生开考拿 attemptId */
    const stuLogin = await api('/api/v1/auth/password/login', '', { account: '2023011', password: '123456' });
    const stuToken = stuLogin.data?.data?.accessToken || '';
    const start = await api(`/api/v1/exams/${exam.id}/attempts`, stuToken, {});
    const attemptId = start.data?.data?.attemptId;
    check('学生开考成功', start.data?.code === 'OK' && !!attemptId, JSON.stringify(start.data).slice(0, 160));
    if (!attemptId) return;

    const att = await api(`/api/v1/attempts/${attemptId}`, stuToken);
    const attData = att.data?.data;
    const qs = attData?.questions || [];
    const essayIndex = qs.findIndex((q) => q.type === 'essay');
    check('答卷接口下发 allowBacktrack=true（可回查）', attData?.allowBacktrack === true, String(attData?.allowBacktrack));
    check('答卷含 22 题且含简答题', qs.length === 22 && essayIndex >= 0, `total=${qs.length} essayIndex=${essayIndex}`);

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    /* 学生 UI 登录（建立会话）后进入答卷页 */
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(800);
    await page.locator('input').nth(0).fill('2023011');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.goto(`${BASE}/answer/${attemptId}`, { waitUntil: 'load', timeout: 30000 });
    await page.locator('.m-qcard').waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);

    const qno = async () => norm(await page.locator('.m-qno').innerText());
    const headText = norm(await page.locator('.m-exam-bar').innerText());
    check('顶栏显示「可回查」而非「禁止回查」', /可回查/.test(headText) && !/禁止回查/.test(headText), headText.slice(0, 80));
    check('初始位于第 01 题且「上一题」不可点', (await qno()) === '01' && (await page.locator('.m-exam-nav').first().isDisabled()));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-q1-back-enabled.png'), fullPage: false });

    /* 第 1 题作答（单选 A） → 下一题 → 上一题，应回到第 1 题且答案保留 */
    const firstOpt = page.locator('.m-opts .m-opt').first();
    const firstOptText = norm(await firstOpt.innerText());
    await firstOpt.click();
    await page.waitForTimeout(300);
    check('第 1 题选中答案高亮', (await page.locator('.m-opts .m-opt.on').count()) === 1);

    await page.locator('.m-exam-nav.primary').click();
    await page.waitForTimeout(500);
    check('点「下一题」进入第 02 题', (await qno()) === '02', await qno());
    const prevBtn = page.locator('.m-exam-nav').first();
    check('第 02 题「上一题」按钮已启用', !(await prevBtn.isDisabled()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-q2-prev-enabled.png'), fullPage: false });

    await prevBtn.click();
    await page.waitForTimeout(500);
    check('点「上一题」可回到第 01 题', (await qno()) === '01', await qno());
    const onText = norm(await page.locator('.m-opts .m-opt.on').innerText());
    check('回到第 01 题后原答案仍保留', onText === firstOptText, onText);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-back-q1-answer-kept.png'), fullPage: false });

    /* 第 1 题修改答案（换成 B）→ 下一题 → 答题卡跳回第 1 题，应显示修改后的答案 */
    await page.locator('.m-opts .m-opt').nth(1).click();
    await page.waitForTimeout(300);
    await page.locator('.m-exam-nav.primary').click();
    await page.waitForTimeout(400);
    await page.locator('.m-exam-sheet-btn').click();
    await page.locator('.m-sheet-scroll').waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
    check('答题卡已记录第 1 题已答', (await page.locator('.m-sheet-cell.done').count()) === 1, String(await page.locator('.m-sheet-cell.done').count()));
    await page.locator('.m-sheet-cell').first().click();
    await page.waitForTimeout(600);
    const changed = norm(await page.locator('.m-opts .m-opt.on').innerText());
    check('答题卡可跳回第 01 题且修改后的答案生效', (await qno()) === '01' && changed !== firstOptText, changed);

    /* 简答题：答题卡跳到简答题，输入框无占位提示文字 */
    await page.locator('.m-exam-sheet-btn').click();
    await page.locator('.m-sheet-scroll').waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
    await page.locator('.m-sheet-cell').nth(essayIndex).click();
    await page.waitForTimeout(700);
    check('答题卡可跳到简答题', (await qno()) === String(essayIndex + 1).padStart(2, '0'), await qno());
    const ta = page.locator('.m-qcard textarea');
    const ph = await ta.getAttribute('placeholder');
    const taVal = await ta.inputValue();
    check('简答题输入框无占位提示文字', (await ta.count()) === 1 && (ph === null || ph === '') && taVal === '', `placeholder=${JSON.stringify(ph)}`);
    const bodyText = norm(await page.locator('.m-qcard').innerText());
    check('简答题不再显示「按采分点分条作答…」提示文案', !/按采分点分条作答/.test(bodyText), bodyText.slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-essay-no-placeholder.png'), fullPage: false });

    /* 回到上一题：从简答题也能回看前面的判断题 */
    await page.locator('.m-exam-nav').first().click();
    await page.waitForTimeout(500);
    check('简答题点「上一题」可回看上一题', (await qno()) === String(essayIndex).padStart(2, '0'), await qno());

    check('页面无运行时报错', errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) {
    check('在线测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

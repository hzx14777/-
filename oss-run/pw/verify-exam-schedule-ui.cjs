/* 验收：管理员端「发布试卷」设置考试开始/截止时间、已发布试卷「修改时间」→ 学生端大厅/详情自动同步（未开始 / 进行中 / 已结束） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `sched-ui-${Date.now()}`);
const PORT = 18132;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-exam-schedule';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const TITLE = `考试时间验收卷·${Date.now().toString().slice(-6)}`;

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');
const floorMin = (ms) => Math.floor(ms / 60000) * 60000;
function toLocalInput(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmt(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

let token = '';
async function api(p, body, method) {
  const res = await fetch(API_BASE + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: `Bearer ${token}` } : {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

function libraryItem(id) {
  return api('/api/v1/v2/admin/exams/library?status=all').then((r) => {
    const items = (r.data && r.data.data && r.data.data.items) || [];
    return items.find((x) => x.id === id);
  });
}

async function loginUI(page, account) {
  let ok = false;
  for (let attempt = 0; attempt < 3 && !ok; attempt += 1) {
    await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    try {
      await page.locator('input').first().waitFor({ timeout: 20000 });
      ok = true;
    } catch (e) {
      console.log(`LOGIN WAIT RETRY ${attempt + 1}: url=${page.url()} body=${norm(await page.locator('body').innerText().catch(() => '')).slice(0, 160)}`);
      await page.waitForTimeout(1500);
    }
  }
  if (!ok) throw new Error('登录页未渲染出输入框');
  await page.waitForTimeout(700);
  await page.locator('input').nth(0).fill(account);
  await page.locator('input[type=password]').fill('123456');
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(2400);
}

(async () => {
  copyTree(path.join(BFF, 'data'), DATA);
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });

  const browser = await chromium.launch({ headless: true });
  let failedCount = 0;
  try {
    let up = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const r = await fetch(`${API_BASE}/api/v1/health`);
        if (r.ok) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, up ? '' : serverLog.slice(-300));
    if (!up) return;

    const adminLogin = await api('/api/v1/auth/password/login', { account: 'admin', password: '123456' });
    token = (adminLogin.data && adminLogin.data.data && adminLogin.data.data.accessToken) || '';
    check('管理员 API 登录', !!token);

    /* 预置：把 10 道题的试卷移交到试卷库（待发布） */
    const qs = JSON.parse(fs.readFileSync(path.join(BFF, 'data', 'v2-banks', `${BANK}.json`), 'utf8'));
    const byType = (t, n) => qs.filter((q) => q.type === t).slice(0, n).map((q) => q.id);
    const qids = [...byType('single', 4), ...byType('multiple', 3), ...byType('judge', 3)];
    const created = await api('/api/v1/v2/admin/exams/library', { bankId: BANK, title: TITLE, questionIds: qids, totalScore: 60 });
    const paperId = created.data && created.data.data && created.data.data.item && created.data.data.item.id;
    check('预置待发布试卷到试卷库', !!paperId, paperId || JSON.stringify(created.data).slice(0, 160));
    if (!paperId) return;

    /* ============ 管理员端 ============ */
    const adminCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const adminPage = await adminCtx.newPage();
    const adminErrors = [];
    adminPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) adminErrors.push(m.text()); });
    adminPage.on('pageerror', (e) => adminErrors.push('PAGEERROR: ' + e.message));
    await loginUI(adminPage, 'admin');
    await adminPage.goto(`${BASE}/workbench?mode=compose`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.zm-seg').first().waitFor({ timeout: 15000 });
    await adminPage.locator('.zm-seg button').filter({ hasText: '试卷库' }).click();
    const adminCard = adminPage.locator('.paper-lib-card').filter({ hasText: TITLE }).first();
    await adminCard.waitFor({ timeout: 12000 });
    await adminPage.waitForTimeout(500);

    check('试卷库卡片显示待发布与「发布试卷」按钮', /待发布/.test(norm(await adminCard.innerText())) && (await adminCard.getByRole('button', { name: '发布试卷' }).count()) === 1);

    /* 1) 打开发布抽屉：时间输入、快捷截止、说明 */
    await adminCard.getByRole('button', { name: '发布试卷' }).click();
    const drawer = adminPage.locator('.ant-drawer-content').filter({ has: adminPage.locator('.exam-sched') }).last();
    await adminPage.locator('.exam-sched').waitFor({ timeout: 8000 });
    await adminPage.waitForTimeout(500);
    const drawerText = norm(await adminPage.locator('.x-drawer-content, .ant-drawer-content').last().innerText());
    const startInput = adminPage.locator('.exam-sched input[type=datetime-local]').nth(0);
    const endInput = adminPage.locator('.exam-sched input[type=datetime-local]').nth(1);
    check('点击发布试卷弹出时间设置抽屉（开始时间 / 截止时间）', /发布试卷/.test(drawerText) && /设置考试开始时间与截止时间/.test(drawerText) && (await startInput.count()) === 1 && (await endInput.count()) === 1, drawerText.slice(0, 80));
    check('抽屉包含截止快捷按钮与截止口径说明', /2 小时/.test(drawerText) && /1 天/.test(drawerText) && /2 天/.test(drawerText) && /7 天/.test(drawerText) && /较早者/.test(drawerText));
    check('开始/截止默认预填（开始约当前时间，截止晚于开始）', (await startInput.inputValue()).length === 16 && (await endInput.inputValue()).length === 16 && (await endInput.inputValue()) > (await startInput.inputValue()), `${await startInput.inputValue()} ~ ${await endInput.inputValue()}`);
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '01-publish-drawer.png'), fullPage: false });

    /* 2) 校验：截止早于或等于开始 → 抽屉内提示错误，不发布 */
    const t0 = Date.now();
    const startA = floorMin(t0 + 2 * 3600e3);
    const endA = startA + 3600e3;
    await startInput.fill(toLocalInput(startA));
    await endInput.fill(toLocalInput(startA - 3600e3));
    await adminPage.getByRole('button', { name: '确认发布' }).click();
    await adminPage.waitForTimeout(500);
    const errText = norm(await adminPage.locator('.exam-sched-error').innerText().catch(() => ''));
    const stillDraft = await libraryItem(paperId);
    check('截止早于开始时提示「截止时间必须晚于开始时间」且不发布', /截止时间必须晚于开始时间/.test(errText) && stillDraft && stillDraft.status === 'draft', errText);

    await endInput.fill(toLocalInput(startA));
    await adminPage.getByRole('button', { name: '确认发布' }).click();
    await adminPage.waitForTimeout(500);
    const errText2 = norm(await adminPage.locator('.exam-sched-error').innerText().catch(() => ''));
    check('截止等于开始时同样提示错误', /截止时间必须晚于开始时间/.test(errText2) && (await adminPage.locator('.exam-sched').count()) === 1, errText2);

    /* 3) 快捷截止：点「1 天」→ 截止 = 开始 + 24 小时 */
    await adminPage.locator('.exam-sched-quick button').filter({ hasText: '1 天' }).click();
    await adminPage.waitForTimeout(300);
    check('快捷截止「1 天」按所选开始时间 +24 小时填写', (await endInput.inputValue()) === toLocalInput(startA + 24 * 3600e3), `${await startInput.inputValue()} ~ ${await endInput.inputValue()}`);

    /* 4) 设置未来时间并发布：开始 = 2 小时后，截止 = 3 小时后 */
    await startInput.fill(toLocalInput(startA));
    await endInput.fill(toLocalInput(endA));
    await adminPage.getByRole('button', { name: '确认发布' }).click();
    await adminPage.locator('.exam-sched').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await adminPage.waitForTimeout(1800);
    const afterPublish = await libraryItem(paperId);
    check('确认发布成功：试卷已发布且记录开始/截止时间', !!afterPublish && afterPublish.status === 'published' && new Date(afterPublish.startAt).getTime() === startA && new Date(afterPublish.endAt).getTime() === endA, afterPublish ? `${afterPublish.startAt} ~ ${afterPublish.endAt}` : 'no item');
    const examId = (afterPublish && afterPublish.publishedExamId) || '';
    const cardText1 = norm(await adminCard.innerText());
    check('发布后试卷库卡片显示考试时间与「修改时间」按钮', /已发布/.test(cardText1) && cardText1.includes(`考试时间：${fmt(startA)} ~ ${fmt(endA)}`) && (await adminCard.getByRole('button', { name: '修改时间' }).count()) === 1, cardText1.slice(0, 160));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '02-published-card.png'), fullPage: false });

    /* ============ 学生端（未开始） ============ */
    const stuCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const stuPage = await stuCtx.newPage();
    const stuErrors = [];
    stuPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) stuErrors.push(m.text()); });
    stuPage.on('pageerror', (e) => stuErrors.push('PAGEERROR: ' + e.message));
    await loginUI(stuPage, '2023011');
    await stuPage.goto(`${BASE}/hall`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.zm-hero').first().waitFor({ timeout: 15000 });
    await stuPage.waitForTimeout(800);
    const hero = stuPage.locator('article.zm-hero').filter({ hasText: TITLE }).first();
    await hero.waitFor({ timeout: 10000 });
    const heroText1 = norm(await hero.innerText());
    check('学生大厅主卡显示考试开始/截止时间（与管理员设置一致）', heroText1.includes(`开始 ${fmt(startA)}`) && heroText1.includes(`截止 ${fmt(endA)}`), heroText1.slice(0, 140));
    const tag1 = norm(await hero.locator('.zm-hero-tag').innerText());
    check('学生大厅未到开始时间显示「未开始」', /未开始/.test(tag1), tag1);
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '03-student-hall-upcoming.png'), fullPage: false });

    await hero.locator('.zm-hero-btn').click();
    await stuPage.waitForURL(/\/exam\//, { timeout: 10000 });
    await stuPage.locator('.m-field-grid').first().waitFor({ timeout: 12000 });
    await stuPage.waitForTimeout(600);
    const detailText1 = norm(await stuPage.locator('.m-card').first().innerText());
    check('学生考试详情分别显示开始时间与截止时间', /开始时间/.test(detailText1) && /截止时间/.test(detailText1) && detailText1.includes(fmt(startA)) && detailText1.includes(fmt(endA)), detailText1.slice(0, 200));
    const startBtn1 = stuPage.locator('.m-actionbar button').last();
    const btnText1 = norm(await startBtn1.innerText());
    const btnDisabled1 = await startBtn1.isDisabled();
    check('未开始时开考按钮置灰并提示「尚未到考试开始时间」', btnDisabled1 && /尚未到考试开始时间/.test(btnText1), `${btnText1} / disabled=${btnDisabled1}`);
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '04-student-detail-upcoming.png'), fullPage: false });

    /* ============ 管理员修改时间：调整到当前开放窗口内 ============ */
    const t1 = Date.now();
    const startB = floorMin(t1 - 5 * 60e3);
    const endB = floorMin(t1 + 2 * 3600e3);
    await adminCard.getByRole('button', { name: '修改时间' }).click();
    await adminPage.locator('.exam-sched').waitFor({ timeout: 8000 });
    await adminPage.waitForTimeout(400);
    const adjText = norm(await adminPage.locator('.ant-drawer-content').last().innerText());
    check('修改时间抽屉预填当前设置（标题「调整考试时间」）', /调整考试时间/.test(adjText) && /修改后学生端同步更新/.test(adjText) && (await adminPage.locator('.exam-sched input[type=datetime-local]').nth(0).inputValue()) === toLocalInput(startA) && (await adminPage.locator('.exam-sched input[type=datetime-local]').nth(1).inputValue()) === toLocalInput(endA), adjText.slice(0, 80));
    await adminPage.locator('.exam-sched input[type=datetime-local]').nth(0).fill(toLocalInput(startB));
    await adminPage.locator('.exam-sched input[type=datetime-local]').nth(1).fill(toLocalInput(endB));
    await adminPage.getByRole('button', { name: '保存时间' }).click();
    await adminPage.locator('.exam-sched').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await adminPage.waitForTimeout(1800);
    const afterAdjust = await libraryItem(paperId);
    check('保存时间成功：试卷库记录更新为新的开始/截止', !!afterAdjust && new Date(afterAdjust.startAt).getTime() === startB && new Date(afterAdjust.endAt).getTime() === endB, afterAdjust ? `${afterAdjust.startAt} ~ ${afterAdjust.endAt}` : 'no item');
    const cardText2 = norm(await adminCard.innerText());
    check('保存后试卷库卡片时间同步更新', cardText2.includes(`考试时间：${fmt(startB)} ~ ${fmt(endB)}`), cardText2.slice(0, 140));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '05-admin-adjusted.png'), fullPage: false });

    /* 学生端（详情页停留，不手动刷新）：自动同步新时间并解锁开考 */
    const synced = await stuPage
      .waitForFunction((t) => document.body.innerText.includes(t), fmt(startB), { timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    check('学生详情页自动同步新的考试开始时间', synced, `expect ${fmt(startB)}`);
    await stuPage.waitForTimeout(800);
    const detailText2 = norm(await stuPage.locator('.m-card').first().innerText());
    check('学生详情页截止时间同步为新的截止时间', detailText2.includes(fmt(startB)) && detailText2.includes(fmt(endB)), detailText2.slice(0, 200));
    const startBtn2 = stuPage.locator('.m-actionbar button').last();
    const btnText2 = norm(await startBtn2.innerText());
    const btnDisabled2 = await startBtn2.isDisabled();
    check('到达开始时间后开考按钮自动解锁为「开始考试」', !btnDisabled2 && /开始考试/.test(btnText2), `${btnText2} / disabled=${btnDisabled2}`);
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '06-student-detail-ongoing.png'), fullPage: false });

    /* 学生返回大厅：主卡时间同步、按钮变为查看详情（开始后可考） */
    await stuPage.goto(`${BASE}/hall`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.zm-hero').first().waitFor({ timeout: 15000 });
    await stuPage.waitForTimeout(800);
    const hero2 = stuPage.locator('article.zm-hero').filter({ hasText: TITLE }).first();
    await hero2.waitFor({ timeout: 10000 });
    const heroText2 = norm(await hero2.innerText());
    check('学生大厅主卡同步新的开始/截止时间', heroText2.includes(`开始 ${fmt(startB)}`) && heroText2.includes(`截止 ${fmt(endB)}`), heroText2.slice(0, 140));

    /* ============ 管理员把截止时间调到过去 → 学生端已结束 ============ */
    const t2 = Date.now();
    const startC = floorMin(t2 - 2 * 3600e3);
    const endC = floorMin(t2 - 60e3);
    await adminCard.getByRole('button', { name: '修改时间' }).click();
    await adminPage.locator('.exam-sched').waitFor({ timeout: 8000 });
    await adminPage.waitForTimeout(400);
    await adminPage.locator('.exam-sched input[type=datetime-local]').nth(0).fill(toLocalInput(startC));
    await adminPage.locator('.exam-sched input[type=datetime-local]').nth(1).fill(toLocalInput(endC));
    await adminPage.getByRole('button', { name: '保存时间' }).click();
    await adminPage.locator('.exam-sched').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await adminPage.waitForTimeout(1800);
    const afterEnd = await libraryItem(paperId);
    check('调整截止到过去时间成功', !!afterEnd && new Date(afterEnd.endAt).getTime() === endC, afterEnd ? afterEnd.endAt : 'no item');
    const cardText3 = norm(await adminCard.innerText());
    check('管理员端卡片显示已过去的新时间', cardText3.includes(`考试时间：${fmt(startC)} ~ ${fmt(endC)}`), cardText3.slice(0, 140));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '07-admin-ended.png'), fullPage: false });

    await stuPage.goto(`${BASE}/hall`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.zm-hero').first().waitFor({ timeout: 15000 });
    await stuPage.waitForTimeout(800);
    const hero3 = stuPage.locator('article.zm-hero').filter({ hasText: TITLE }).first();
    await hero3.waitFor({ timeout: 10000 });
    const heroText3 = norm(await hero3.innerText());
    const tag3 = norm(await hero3.locator('.zm-hero-tag').innerText());
    check('学生大厅超过截止后显示「已结束」并同步最终时间', /已结束/.test(tag3) && heroText3.includes(`开始 ${fmt(startC)}`) && heroText3.includes(`截止 ${fmt(endC)}`), `${tag3} | ${heroText3.slice(0, 120)}`);
    await hero3.locator('.zm-hero-btn').click();
    await stuPage.waitForURL(/\/exam\//, { timeout: 10000 });
    await stuPage.locator('.m-field-grid').first().waitFor({ timeout: 12000 });
    await stuPage.waitForTimeout(600);
    const startBtn3 = stuPage.locator('.m-actionbar button').last();
    const btnText3 = norm(await startBtn3.innerText());
    const btnDisabled3 = await startBtn3.isDisabled();
    check('学生详情页截止后按钮置灰并提示「考试已结束」', btnDisabled3 && /考试已结束/.test(btnText3), `${btnText3} / disabled=${btnDisabled3}`);
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '08-student-ended.png'), fullPage: false });

    /* 控制台无报错 */
    const filteredAdminErr = adminErrors.filter((e) => !/ResizeObserver|antd: compatible|Warning: \[antd/i.test(e));
    const filteredStuErr = stuErrors.filter((e) => !/ResizeObserver|antd: compatible|Warning: \[antd/i.test(e));
    check('管理员端无控制台错误', filteredAdminErr.length === 0, filteredAdminErr.slice(0, 3).join(' || '));
    check('学生端无控制台错误', filteredStuErr.length === 0, filteredStuErr.slice(0, 3).join(' || '));

    void examId;
  } finally {
    await browser.close();
    server.kill();
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  failedCount = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failedCount}/${results.length} PASS`);
  if (failedCount > 0) process.exit(1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

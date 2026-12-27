/* 端到端验收：管理员生成账号 → 管理员发布考试 → 新账号参考 → 答题/刷题数据同步 → 答案发布时机
 *
 * 隔离环境：复制 oss-run/yj-bff/data 到 .workbuddy/tmp/account-exam-sync-<ts>，独立端口 18171，
 * 使用当前 dist（1.6.21）与真实移动端 UI（390×844）+ 接口/落盘/SSE 四路对账。
 *
 * 覆盖：
 *  A 管理员端「创建账号」（UI）→ 新学员账号可用于登录（初始口令）；落库 users/studentsMeta；SSE admin.account
 *  B 管理员端「发布试卷」（/workbench 试卷库 → 发布 → 设置开始/截止时间）→ 落库 library/exams/boundExams；SSE exam.published
 *  C 新账号登录学生端 → 大厅可见新考试 → 开考 → 作答（对/错/空混合）→ 交卷 →
 *      DB.attempts / v2 leaderboard / 考试错题 / SSE exam.submitted / 教师端与管理员端可见 / 学生报告页
 *  D 学生刷题（答错 1 题 + 答对 1 题）→ practiceProgress / bank 错题 / SSE practice.submitted / 教师端同步 / 错题本 / 重进恢复
 *  E 答案开放口径（D-1 确认保留 + D-2 对齐）与重考限制（D-3）：
 *      管理端文案/主库 answerPolicy/v2 报告统一为「交卷后可见答案与解析」；
 *      未到截止时间交卷后成绩单与 v2 报告均可见答案；已交卷学员再次开考被拒、详情页只提供查看成绩入口
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const STAMP = Date.now().toString(36).slice(-5);
const DATA = path.join(TMP, `account-exam-sync-${STAMP}`);
const PORT = 18171;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-account-exam-sync';
const BANK = 'bank_plan_3ffedf5f_w01';
const TITLE = `账号同步验收卷·${STAMP}`;
const STU_NAME = `同步验收学员${STAMP}`;
const STU_ACC = `s${STAMP}01`;
const ADMIN_PWD = '123456';
const TEACHER_ACC = 'T1001';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
const facts = {};
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra: String(extra || '') });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + String(extra).slice(0, 220) : ''}`);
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 5000, step = 200) {
  const end = Date.now() + timeout;
  for (;;) {
    try { if (await fn()) return true; } catch { /* retry */ }
    if (Date.now() > end) return false;
    await sleep(step);
  }
}
const readDb = () => JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8'));
const readV2 = () => {
  const j = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
  return j.s || j;
};
async function api(method, p, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(API_BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json, code: json && json.code, data: json && json.data };
}
async function apiLogin(account, password) {
  const r = await api('POST', '/api/v1/auth/password/login', '', { account, password });
  return (r.data && r.data.accessToken) || '';
}
function openSse(token, tag) {
  const ctrl = new AbortController();
  const events = [];
  (async () => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/v2/sync/stream?since=0`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
        signal: ctrl.signal
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = '';
          let data = '';
          raw.split('\n').forEach((line) => {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          });
          if (ev === 'sync' && data) {
            try { events.push(JSON.parse(data)); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* closed */ }
  })();
  return { events, close: () => ctrl.abort(), tag };
}
async function uiLogin(page, account, password) {
  await page.goto(`${BASE}/login`, { waitUntil: 'load', timeout: 30000 });
  await sleep(900);
  await page.locator('input').nth(0).fill(account);
  await page.locator('input[type=password]').fill(password);
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await sleep(2400);
}
const consoleErrors = [];
function watchErrors(page, tag) {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/favicon|net::ERR_|Failed to load resource|ResizeObserver|antd: compatible|Warning: \[antd/i.test(t)) return;
    consoleErrors.push(`[${tag}] ${t}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`[${tag}] PAGEERROR: ${e.message}`));
}
async function shot(page, name) {
  try { await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false }); } catch { /* ignore */ }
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
      YJ_AI_GRADING_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });

  const browser = await chromium.launch({ headless: true });
  let adminSse = null;
  let teacherSse = null;
  try {
    let up = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const r = await fetch(`${API_BASE}/api/v1/health`);
        if (r.ok) { up = true; break; }
      } catch { /* wait */ }
      await sleep(250);
    }
    check('S0 隔离测试服务启动（独立数据副本 + 18171 端口）', up, up ? '' : serverLog.slice(-300));
    if (!up) return;

    /* ---------- 题库与发布计划（测试数据准备，不参与被测逻辑） ---------- */
    const rawBank = JSON.parse(fs.readFileSync(path.join(BFF, 'data', 'v2-banks', `${BANK}.json`), 'utf8'));
    const bankQs = Array.isArray(rawBank) ? rawBank : (rawBank.questions || []);
    const byType = (t, n) => bankQs.filter((q) => q.type === t).slice(0, n);
    const examQs = [...byType('single', 4), ...byType('multiple', 3), ...byType('judge', 3)];
    const bookByQid = new Map(bankQs.map((q) => [q.id, q]));
    facts.bankTotal = bankQs.length;

    const initDb = readDb();
    const initV2 = readV2();
    facts.init = {
      users: initDb.users.length,
      attempts: (initDb.attempts || []).length,
      exams: (initDb.exams || []).length,
      boundExams: (initV2.boundExams || []).length,
      studentsMeta: (initV2.studentsMeta || []).length,
      leaderboard: (initV2.leaderboard || []).length,
      wrongRewrites: (initV2.wrongRewrites || []).length
    };

    const adminToken = await apiLogin('admin', ADMIN_PWD);
    const teacherToken = await apiLogin(TEACHER_ACC, ADMIN_PWD);
    check('S1 管理员/教师 API 登录', !!adminToken && !!teacherToken);
    adminSse = openSse(adminToken, 'admin');
    teacherSse = openSse(teacherToken, 'teacher');
    await sleep(900); /* 等 SSE hello */

    const adminCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const adminPage = await adminCtx.newPage();
    watchErrors(adminPage, 'admin');
    await uiLogin(adminPage, 'admin', ADMIN_PWD);
    check('A1 管理员 UI 登录（默认落在发布页）', /\/publish$/.test(new URL(adminPage.url()).pathname), adminPage.url());

    /* ================= A. 管理员端生成账号（UI） ================= */
    await adminPage.goto(`${BASE}/me`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.m-pf-link-row').first().waitFor({ timeout: 15000 });
    await sleep(600);
    const meText = norm(await adminPage.locator('body').innerText());
    const entry = adminPage.locator('.m-pf-link-row').filter({ hasText: '创建学员 / 教师账号' });
    check('A2 「我的」页出现「创建学员 / 教师账号」入口', /创建学员 \/ 教师账号/.test(meText) && (await entry.count()) === 1, meText.match(/创建学员[^填]{0,30}/)?.[0] || '');
    await entry.click();
    await adminPage.waitForURL(/\/accounts\/create/, { timeout: 10000 });
    await adminPage.locator('.acc-form').waitFor({ timeout: 10000 });
    await sleep(700);
    const createText = norm(await adminPage.locator('body').innerText());
    check('A3 创建账号页：默认「学员」角色、班级 26网安二区、密码留空自动生成 14 位',
      /创建学员 \/ 教师账号/.test(createText) && /学员/.test(norm(await adminPage.locator('.acc-role-seg .on').innerText()))
      && /26网安二区/.test(createText)
      && /留空将自动生成 14 位强密码/.test(await adminPage.locator('input[placeholder*="14 位"]').getAttribute('placeholder') || ''),
      createText.slice(0, 70));
    await adminPage.locator('input[placeholder="请输入学员姓名"]').fill(STU_NAME);
    await adminPage.locator('input[placeholder^="如 2023021"]').fill(STU_ACC);
    await shot(adminPage, '01-account-create-form.png');
    await adminPage.locator('.acc-submit').click();
    await adminPage.locator('.acc-success').waitFor({ timeout: 12000 });
    await sleep(500);
    const successText = norm(await adminPage.locator('.acc-success').innerText());
    const initPwd = norm(await adminPage.locator('.acc-pwd').innerText());
    facts.student = { account: STU_ACC, name: STU_NAME, initialPassword: initPwd };
    check('A4 创建成功回执：学员账号创建成功 + 账号 + 14 位初始密码 + 仅显示一次提示',
      /学员账号创建成功/.test(successText) && successText.includes(STU_ACC) && initPwd.length === 14
      && /初始密码仅在此处显示一次/.test(successText),
      `pwdLen=${initPwd.length}`);
    await shot(adminPage, '02-account-created.png');
    const recentText = norm(await adminPage.locator('.acc-recent').innerText().catch(() => ''));
    check('A5 「最近创建的账号」出现新学员（姓名/账号）', recentText.includes(STU_NAME) && recentText.includes(STU_ACC), recentText.slice(0, 90));

    await sleep(900);
    const dbAfterA = readDb();
    const v2AfterA = readV2();
    const stuUser = (dbAfterA.users || []).find((u) => u.account === STU_ACC);
    const stuMeta = (v2AfterA.studentsMeta || []).find((x) => x.studentNo === STU_ACC || (stuUser && x.userId === stuUser.id));
    facts.student.userId = (stuUser && stuUser.id) || '';
    check('A6 落库 users：role=student、classId=cls_2026_wa2、口令为 scrypt 哈希（无明文密码字段）',
      !!stuUser && stuUser.role === 'student' && stuUser.classId === 'cls_2026_wa2'
      && /^scrypt\$16384\$8\$1\$/.test(String(stuUser.passwordHash || '')) && !('password' in stuUser),
      stuUser ? `id=${stuUser.id}` : 'no user');
    const dbRaw = fs.readFileSync(path.join(DATA, 'db.json'), 'utf8');
    check('A7 库内不出现初始密码明文', !!initPwd && !dbRaw.includes(initPwd));
    check('A8 落库 studentsMeta：新学员进入班级成员元数据', !!stuMeta && stuMeta.classId === 'cls_2026_wa2' && stuMeta.realName === STU_NAME,
      stuMeta ? JSON.stringify({ userId: stuMeta.userId, classId: stuMeta.classId }) : 'no meta');
    check('A9 管理员 SSE 收到 admin.account', await until(() => adminSse.events.some((e) => e.topic === 'admin.account' && e.data && e.data.account === STU_ACC), 3000),
      adminSse.events.map((e) => e.topic).join(','));

    /* ================= B. 管理员端发布考试（UI） ================= */
    const libCreate = await api('POST', '/api/v1/v2/admin/exams/library', adminToken, {
      bankId: BANK,
      title: TITLE,
      questionIds: examQs.map((q) => q.id),
      totalScore: 60
    });
    const paperId = libCreate.data && libCreate.data.item && libCreate.data.item.id;
    check('B1 预置待发布试卷到试卷库（4 单选 + 3 多选 + 3 判断，共 10 题 / 60 分）', libCreate.status === 200 && !!paperId, `paperId=${paperId || JSON.stringify(libCreate.json).slice(0, 140)}`);
    if (!paperId) return;
    facts.paper = { paperId, title: TITLE };

    await adminPage.goto(`${BASE}/workbench?mode=compose`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.zm-seg').first().waitFor({ timeout: 15000 });
    await sleep(900);
    await adminPage.locator('.zm-seg button').filter({ hasText: '试卷库' }).click();
    const adminCard = adminPage.locator('.paper-lib-card').filter({ hasText: TITLE }).first();
    await adminCard.waitFor({ timeout: 12000 });
    await sleep(500);
    check('B2 试卷库卡片显示「待发布」与「发布试卷」按钮', /待发布/.test(norm(await adminCard.innerText())) && (await adminCard.getByRole('button', { name: '发布试卷' }).count()) === 1);

    await adminCard.getByRole('button', { name: '发布试卷' }).click();
    await adminPage.locator('.exam-sched').waitFor({ timeout: 8000 });
    await sleep(500);
    const drawerText = norm(await adminPage.locator('.ant-drawer-content').last().innerText());
    const startInput = adminPage.locator('.exam-sched input[type=datetime-local]').nth(0);
    const endInput = adminPage.locator('.exam-sched input[type=datetime-local]').nth(1);
    facts.publishDrawerText = drawerText.slice(0, 400);
    check('B3 发布抽屉：仅设置考试开始/截止时间（无独立的「答案发布方式/答案发布时间」选项）',
      /设置考试开始时间与截止时间/.test(drawerText) && (await startInput.count()) === 1 && (await endInput.count()) === 1
      && !/(答案|解析).{0,6}(发布方式|发布选项|发布时机|立即发布|交卷后发布)/.test(drawerText)
      && !/答案发布/.test(drawerText),
      drawerText.slice(0, 120));
    await shot(adminPage, '03-publish-drawer.png');

    const tPub = Date.now();
    const startA = floorMin(tPub - 10 * 60e3);
    const endA = floorMin(tPub + 2 * 3600e3);
    facts.schedule = { startA, endA };
    await startInput.fill(toLocalInput(startA));
    await endInput.fill(toLocalInput(endA));
    await adminPage.getByRole('button', { name: '确认发布' }).click();
    await adminPage.locator('.exam-sched').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await sleep(1800);
    const lib1 = (await api('GET', '/api/v1/v2/admin/exams/library?status=all', adminToken)).data;
    const libItem1 = ((lib1 && lib1.items) || []).find((x) => x.id === paperId);
    const examId = (libItem1 && libItem1.publishedExamId) || '';
    facts.examId = examId;
    check('B4 确认发布成功：试卷库已发布且记录开始/截止时间',
      !!libItem1 && libItem1.status === 'published' && new Date(libItem1.startAt).getTime() === startA && new Date(libItem1.endAt).getTime() === endA,
      libItem1 ? `${libItem1.startAt} ~ ${libItem1.endAt}` : 'no item');
    await sleep(700);
    const cardText = norm(await adminCard.innerText());
    check('B5 发布后卡片显示「已发布」+ 考试时间 + 「修改时间」按钮', /已发布/.test(cardText) && /修改时间/.test(cardText) && cardText.includes(fmt(startA)),
      cardText.slice(0, 140));
    await shot(adminPage, '04-published-card.png');
    if (!examId) {
      check('B6 发布结果包含 publishedExamId', false, JSON.stringify(libItem1 || {}).slice(0, 160));
      return;
    }

    await sleep(700);
    const dbAfterB = readDb();
    const v2AfterB = readV2();
    const mainExam = (dbAfterB.exams || []).find((e) => e.id === examId);
    const boundExam = (v2AfterB.boundExams || []).find((e) => e.id === examId);
    facts.mainExam = mainExam ? { id: mainExam.id, status: mainExam.status, endAt: mainExam.endAt, answerPolicy: mainExam.answerPolicy, duration: mainExam.duration, totalScore: mainExam.totalScore } : null;
    check('B6 主库 DB.exams 新增该考试：status=published、起止时间一致、answerPolicy=after_submit（交卷后可见答案）',
      !!mainExam && mainExam.status === 'published' && new Date(mainExam.endAt).getTime() === endA
      && mainExam.answerPolicy === 'after_submit' && new Date(mainExam.startAt).getTime() === startA,
      JSON.stringify(facts.mainExam));
    check('B7 v2 boundExams 新增该考试（10 题、题序固定、学生端可见）',
      !!boundExam && (boundExam.questionIds || []).length === 10 && new Date(boundExam.endAt).getTime() === endA,
      boundExam ? `q=${(boundExam.questionIds || []).length} end=${boundExam.endAt}` : 'no boundExam');
    check('B8 管理员 SSE 收到 exam.published（含 examId/title/startAt/endAt）',
      await until(() => adminSse.events.some((e) => e.topic === 'exam.published' && e.data && e.data.examId === examId), 3000),
      adminSse.events.map((e) => e.topic).join(','));

    /* 管理员端「发布」页：绑定周考卡片 + 预览考卷的「答案开放策略」文案 */
    await adminPage.goto(`${BASE}/publish`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.zm-tab').first().waitFor({ timeout: 15000 });
    await sleep(900);
    await adminPage.locator('.zm-tab').filter({ hasText: '绑定周考' }).click();
    const pubExamCard = adminPage.locator('.kb-exam-item').filter({ hasText: TITLE }).first();
    await pubExamCard.waitFor({ timeout: 12000 });
    await sleep(500);
    const pubExamText = norm(await pubExamCard.innerText());
    facts.publishCenterCard = pubExamText.slice(0, 200);
    check('B9 发布中心·绑定周考：新考试卡片显示「交卷后可见答案」+「答案与解析：学员交卷后可见」',
      /交卷后可见答案/.test(pubExamText) && /答案与解析：学员交卷后可见/.test(pubExamText),
      pubExamText.slice(0, 120));
    await shot(adminPage, '05-admin-publish-center-exam.png');
    await pubExamCard.getByRole('button', { name: /预览考卷/ }).click();
    await adminPage.locator('.ant-drawer-content').filter({ hasText: '答案开放策略' }).first().waitFor({ timeout: 8000 }).catch(() => {});
    await sleep(500);
    const previewDrawer = norm(await adminPage.locator('.ant-drawer-content').last().innerText());
    facts.previewPolicyText = (previewDrawer.match(/答案开放策略[^题]{0,90}/) || [''])[0];
    check('B10 考卷预览抽屉：「答案开放策略：学员交卷后可见标准答案与解析」（管理端口径与学员端实际一致）',
      /答案开放策略：学员交卷后可见标准答案与解析/.test(previewDrawer),
      facts.previewPolicyText);
    await shot(adminPage, '06-admin-exam-preview-policy.png');
    await adminPage.keyboard.press('Escape');
    await sleep(600);

    /* ================= C. 新账号登录 → 参加考试 → 答题数据同步 ================= */
    const stuCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const stuPage = await stuCtx.newPage();
    watchErrors(stuPage, 'student');
    await uiLogin(stuPage, STU_ACC, initPwd);
    check('C1 新账号（初始口令）UI 登录成功，进入学生端大厅', /\/hall$/.test(new URL(stuPage.url()).pathname), stuPage.url());
    await stuPage.locator('.zm-hero, .hm-ch-row').first().waitFor({ timeout: 15000 });
    await sleep(1200);
    const hallText = norm(await stuPage.locator('body').innerText());
    check('C2 学生大厅出现管理员刚发布的考试（标题 + 截止时间）', hallText.includes(TITLE) && hallText.includes(fmt(endA)),
      hallText.includes(TITLE) ? (facts.hallHeroText = (hallText.match(new RegExp(TITLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^]{0,80}')) || [''])[0]) : 'TITLE not found');
    await shot(stuPage, '07-student-hall.png');

    const stuToken = await apiLogin(STU_ACC, initPwd);
    check('C3 新账号 API 登录（同口令）', !!stuToken);

    await stuPage.goto(`${BASE}/exam/${examId}`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.m-actionbar').waitFor({ timeout: 15000 });
    await sleep(700);
    const detailText = norm(await stuPage.locator('body').innerText());
    const startBtn = stuPage.locator('.m-actionbar button').last();
    const startBtnText = norm(await startBtn.innerText());
    const startDisabled = await startBtn.isDisabled();
    check('C4 考试详情页：新账号可开考（按钮为「开始考试」且可点）', /开始考试/.test(startBtnText) && !startDisabled && detailText.includes(TITLE),
      `${startBtnText} / disabled=${startDisabled}`);
    facts.examDetailAnswerRule = (detailText.match(/成绩生效后可见解析|交卷后可见解析/) || [''])[0];
    await shot(stuPage, '08-student-exam-detail.png');
    await startBtn.click();
    await stuPage.waitForURL(/\/answer\//, { timeout: 15000 });
    await stuPage.locator('.m-qcard').waitFor({ timeout: 15000 });
    await sleep(900);
    const attemptId = new URL(stuPage.url()).pathname.split('/').pop();
    facts.attemptId = attemptId;
    check('C5 开考成功并进入答题页（生成答卷 attemptId）', !!attemptId && /^att/.test(attemptId), attemptId);

    const attRes = await api('GET', `/api/v1/attempts/${attemptId}`, stuToken);
    const attData = (attRes.data) || {};
    const aQuestions = attData.questions || [];
    const shuffleApplied = aQuestions.map((q) => q.qid).join(',') !== examQs.map((q) => q.id).join(',');
    check('C6 答卷按发布题序下发 10 题（与管理员发布排布一致，无序乱）', aQuestions.length === 10 && !shuffleApplied, `total=${aQuestions.length} shuffle=${shuffleApplied}`);
    /* 答题前答案不泄露：接口与页面均不含答案 */
    const attRaw = JSON.stringify(attData);
    const preBody = norm(await stuPage.locator('body').innerText());
    const leak = /"answer"\s*:\s*"[^"]+"/.test(attRaw) && !/"answer"\s*:\s*null/.test(attRaw);
    check('C7 作答中（未交卷）答卷接口/答题页不下发标准答案与解析',
      !leak && (await stuPage.locator('.m-qcard .m-analysis').count()) === 0 && !/参考答案：/.test(preBody),
      `apiHasAnswer=${leak}`);
    await shot(stuPage, '09-answer-before-submit.png');

    /* 作答计划（按题型）：
     *  - 单选：前 3 题答对，第 4 题故意答错
     *  - 多选：全部留空（不得分）
     *  - 判断：前 2 题答对，第 3 题故意答错 */
    const plan = [];
    let singleSeen = 0;
    let judgeSeen = 0;
    for (let i = 0; i < aQuestions.length; i += 1) {
      const aq = aQuestions[i];
      const bq = bookByQid.get(aq.qid) || {};
      const right = bq.answer;
      if (aq.type === 'single') {
        singleSeen += 1;
        const ids = (bq.options || []).map((o) => o.id);
        const wantRight = singleSeen <= 3;
        const pick = wantRight ? right : (ids.find((x) => x !== right) || ids[0]);
        plan.push({ i, qid: aq.qid, type: aq.type, action: 'pick', pick, expectCorrect: wantRight, right });
      } else if (aq.type === 'multiple') {
        plan.push({ i, qid: aq.qid, type: aq.type, action: 'skip', expectCorrect: false, right });
      } else if (aq.type === 'judge') {
        judgeSeen += 1;
        const wantRight = judgeSeen <= 2;
        const pick = wantRight ? right : (right === 'T' ? 'F' : 'T');
        plan.push({ i, qid: aq.qid, type: aq.type, action: 'pick', pick, expectCorrect: wantRight, right });
      } else {
        plan.push({ i, qid: aq.qid, type: aq.type, action: 'skip', expectCorrect: false, right });
      }
    }
    facts.plan = plan.map((p) => `${p.i + 1}:${p.type}:${p.expectCorrect ? '对' : '错/空'}:${p.qid}`);

    const total = aQuestions.length;
    let answerStepFailed = '';
    for (const step of plan) {
      const qno = norm(await stuPage.locator('.m-qno').innerText());
      if (qno !== pad(step.i + 1)) { answerStepFailed = `题号不符 expect=${pad(step.i + 1)} got=${qno}`; break; }
      if (step.action === 'pick') {
        if (step.type === 'single') {
          const opt = stuPage.locator('.m-opts .m-opt').filter({ has: stuPage.locator('.m-opt-k', { hasText: new RegExp(`^${step.pick}$`) }) }).first();
          await opt.click();
        } else if (step.type === 'judge') {
          /* 判断题按可见文案点击（正确=T / 错误=F），不依赖 DOM 顺序 */
          const label = step.pick === 'T' ? '正确' : '错误';
          if (step.i === plan.find((x) => x.type === 'judge').i) {
            facts.judgeOptionOrder = (await stuPage.locator('.m-opts .m-opt .m-opt-t').allInnerTexts()).map(norm);
          }
          await stuPage.locator('.m-opts .m-opt').filter({ has: stuPage.locator('.m-opt-t', { hasText: new RegExp(`^${label}$`) }) }).first().click();
        }
        await sleep(260);
      }
      if (step.i === 2) await shot(stuPage, '10-answer-q3-right.png');
      if (step.i === 3) await shot(stuPage, '11-answer-q4-wrong.png');
      const navBtn = stuPage.locator('.m-exam-nav.primary');
      if (step.i < total - 1) {
        await navBtn.click();
        await sleep(360);
      } else {
        const navText = norm(await navBtn.innerText());
        check('C8 最后一题底部按钮显示「提交」', /提交/.test(navText), navText);
        await navBtn.click();
      }
    }
    check('C9 按计划完成 10 题作答（7 题已答：4 单选 + 3 判断；3 道多选留空）', !answerStepFailed, answerStepFailed || facts.plan.join(' '));

    const confirmModal = stuPage.locator('.ant-modal-confirm');
    await confirmModal.waitFor({ timeout: 8000 });
    const modalText = norm(await confirmModal.innerText());
    check('C10 交卷确认弹窗：确认交卷 + 已答 7/10 题、3 题未作答',
      /确认交卷/.test(modalText) && /已答 7 \/ 10 题/.test(modalText) && /还有 3 题未作答/.test(modalText),
      modalText.slice(0, 110));
    await shot(stuPage, '12-submit-confirm-modal.png');
    const tSubmit = Date.now();
    await confirmModal.locator('.ant-btn-primary').click();
    await stuPage.waitForURL(/\/result\//, { timeout: 15000 });
    await sleep(1800);
    check('C11 交卷成功并跳转成绩单页 /result/:attemptId', new URL(stuPage.url()).pathname.endsWith(attemptId), stuPage.url());

    /* ---------- 主库成绩单接口 + 判分对账 ---------- */
    const resApi = await api('GET', `/api/v1/attempts/${attemptId}/result`, stuToken);
    const resData = resApi.data || {};
    facts.resultAtFuture = {
      status: resData.status,
      totalScore: resData.totalScore,
      passed: resData.report && resData.report.passed,
      canSeeAnswer: resData.canSeeAnswer,
      answersLocked: resData.answersLocked,
      answerNonEmpty: (resData.details || []).filter((d) => d.answer !== null && d.answer !== undefined && d.answer !== '').length,
      analysisNonEmpty: (resData.details || []).filter((d) => d.analysis).length,
      totalDetails: (resData.details || []).length
    };
    /* 预期分数：按主库试卷 items 分值（发布时分配）+ 标准答案计算 */
    const dbNow = readDb();
    const paperObj = (dbNow.papers || []).find((p) => p.id === `paper_${examId}` || p.id === mainExam.paperId) || {};
    const scoreByQid = new Map((paperObj.items || []).map((it) => [it.qid, it.score]));
    facts.paperItems = (paperObj.items || []).map((it) => `${it.qid}:${it.score}`);
    let expectedScore = 0;
    const expectWrongQids = [];
    plan.forEach((p) => {
      if (p.expectCorrect) expectedScore += Number(scoreByQid.get(p.qid) || 0);
      else expectWrongQids.push(p.qid);
    });
    facts.expectedScore = expectedScore;
    facts.expectedWrongQids = expectWrongQids;
    check('C12 服务端判分与预期一致：总分 = Σ答对题分值（错题/空题 0 分）',
      resData.status === 'graded' && Number(resData.totalScore) === expectedScore && (resData.details || []).length === 10
      && resData.details.every((d) => (expectWrongQids.includes(d.qid) ? Number(d.awarded) === 0 : Number(d.awarded) === Number(scoreByQid.get(d.qid)))),
      `total=${resData.totalScore} expected=${expectedScore} status=${resData.status}`);
    check('C13 成绩单 details 记录每题「我的答案」（多选留空为空、单选/判断为所选选项）',
      resData.details.every((d) => {
        const p = plan.find((x) => x.qid === d.qid);
        if (!p) return false;
        if (p.action === 'skip') return !d.myAnswer || (Array.isArray(d.myAnswer) && !d.myAnswer.length) || d.myAnswer === '' ;
        return Array.isArray(d.myAnswer) ? d.myAnswer.includes(p.pick) : String(d.myAnswer) === String(p.pick);
      }),
      resData.details.map((d) => `${d.qid}:${JSON.stringify(d.myAnswer)}`).slice(0, 3).join(' '));

    const resultUiText = norm(await stuPage.locator('body').innerText());
    check('C14 成绩单页展示总分与通过结论（分数/总分/达标结论）',
      resultUiText.includes(String(expectedScore)) && /成绩已生效/.test(resultUiText) && /(通过|未通过|及格|不及格|达标|未达标)/.test(resultUiText),
      `expectScoreShown=${resultUiText.includes(String(expectedScore))}`);
    facts.resultUiBeforeEnd = {
      hasAnswerWord: /参考答案|标准答案|正确答案/.test(resultUiText),
      hasCorrectAnswerLabel: /正确答案/.test(resultUiText),
      hasAnalysisWord: /解析/.test(resultUiText),
      sample: (resultUiText.match(/我的答案[^。]{0,30}正确答案[^。]{0,20}/) || [''])[0]
    };
    await shot(stuPage, '13-result-page.png');
    const ansEl = stuPage.locator('text=/参考答案|标准答案|正确答案/').first();
    if (await ansEl.count()) {
      try {
        await ansEl.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await sleep(400);
        await shot(stuPage, '13b-result-answers.png');
      } catch { /* ignore */ }
    }

    /* ---------- SSE：交卷事件 ---------- */
    const adminSubmitted = await until(() => adminSse.events.some((e) => e.topic === 'exam.submitted' && e.data && e.data.attemptId === attemptId), 3000);
    const adminEv = adminSse.events.find((e) => e.topic === 'exam.submitted' && e.data && e.data.attemptId === attemptId);
    const sseLatency = adminEv ? new Date(adminEv.at).getTime() - tSubmit : -1;
    facts.submitSseLatencyMs = sseLatency;
    check('C15 管理员 SSE 收到 exam.submitted（服务端发布时刻与交卷相差 ≤2s，含 attemptId/userId/score/status=graded）',
      adminSubmitted && !!adminEv && adminEv.data.userId === facts.student.userId && Number(adminEv.data.totalScore) === expectedScore && adminEv.data.status === 'graded'
      && sseLatency >= 0 && sseLatency <= 2000,
      adminEv ? `latency=${sseLatency}ms ` + JSON.stringify({ score: adminEv.data.totalScore, status: adminEv.data.status, cause: adminEv.data.submitCause }) : 'no event');
    const teacherSubmitted = await until(() => teacherSse.events.some((e) => e.topic === 'exam.submitted' && e.data && e.data.attemptId === attemptId), 3000);
    const tchEv = teacherSse.events.find((e) => e.topic === 'exam.submitted' && e.data && e.data.attemptId === attemptId);
    check('C16 教师 SSE 收到 exam.submitted（同一事件）', teacherSubmitted && !!tchEv && tchEv.data.userId === facts.student.userId,
      tchEv ? JSON.stringify({ score: tchEv.data.totalScore, name: tchEv.data.studentName }) : 'no event');

    /* ---------- 落盘对账：attempts / leaderboard / 考试错题 ---------- */
    await sleep(1100);
    const dbAfterC = readDb();
    const v2AfterC = readV2();
    const attRec = (dbAfterC.attempts || []).find((a) => a.id === attemptId);
    facts.attemptDb = attRec ? { status: attRec.status, totalScore: attRec.totalScore, userId: attRec.userId, answers: Object.keys(attRec.answers || {}).length, details: (attRec.details || []).length } : null;
    check('C17 答题落库 db.attempts：1 条记录、userId=新学员、status=graded、分数正确、10 条 details、已保存 7 题答案',
      !!attRec && attRec.userId === facts.student.userId && attRec.status === 'graded' && Number(attRec.totalScore) === expectedScore
      && (attRec.details || []).length === 10 && Object.keys(attRec.answers || {}).length === 7,
      JSON.stringify(facts.attemptDb));
    const lbRow = (v2AfterC.leaderboard || []).find((r) => r.attemptId === attemptId);
    facts.leaderboardRow = lbRow || null;
    check('C18 成绩同步进 v2 榜单 leaderboard：该学员本次考试 1 条（score=预期、attemptId 对应、pendingReview=false、姓名=新学员）',
      !!lbRow && lbRow.userId === facts.student.userId && lbRow.examId === examId && Number(lbRow.score) === expectedScore && lbRow.realName === STU_NAME && lbRow.pendingReview === false,
      lbRow ? JSON.stringify({ score: lbRow.score, passed: lbRow.passed, accuracy: lbRow.accuracy, durationSec: lbRow.durationSec }) : 'no row');
    const examWrongs = (v2AfterC.wrongRewrites || []).filter((w) => w.userId === facts.student.userId && w.sourceType === 'exam' && w.examId === examId);
    const examWrongQids = examWrongs.map((w) => w.qid).sort();
    facts.examWrongs = { count: examWrongs.length, qids: examWrongQids, statuses: examWrongs.map((w) => w.rewriteStatus) };
    check('C19 考试错题同步进错题本 wrongRewrites：与未得满分题目一一对应（含标准答案/解析/待重写）',
      examWrongs.length > 0 && expectWrongQids.every((q) => examWrongQids.includes(q)) && examWrongs.every((w) => w.answer !== undefined && w.rewriteStatus === 'pending'),
      `db=${examWrongQids.join(',')} expect=${expectWrongQids.join(',')}`);

    /* ---------- 教师端 / 管理端 接口对账 ---------- */
    const tMembers = await api('GET', '/api/v1/v2/teacher/members', teacherToken);
    const tmItems = (tMembers.data && tMembers.data.items) || [];
    const tmStu = tmItems.find((x) => x.userId === facts.student.userId);
    facts.teacherMember = tmStu ? { bankDone: tmStu.bankDone, bankAccuracy: tmStu.bankAccuracy, avgExamScore: tmStu.avgExamScore, examCount: tmStu.examCount, wrongPending: tmStu.wrongPending, lastExamScore: tmStu.lastExamScore } : null;
    check('C20 教师端 /v2/teacher/members 含新学员且已反映本次成绩（examCount=1、均分/最近分=预期、待重写错题=考试错题数）',
      !!tmStu && tmStu.examCount === 1 && Number(tmStu.avgExamScore) === expectedScore && Number(tmStu.lastExamScore) === expectedScore && tmStu.wrongPending === examWrongs.length,
      JSON.stringify(facts.teacherMember));
    const tProfile = await api('GET', `/api/v1/v2/teacher/members/${facts.student.userId}/profile`, teacherToken);
    const pd = tProfile.data || {};
    const pdExam = (pd.examHistory || []).find((x) => x.examId === examId);
    check('C21 教师端学员主页 /profile：考试记录含本场（标题/分数/正确率/排名）',
      !!pdExam && pdExam.examTitle === TITLE && Number(pdExam.score) === expectedScore && Number(pdExam.rank) === 1,
      pdExam ? JSON.stringify(pdExam) : JSON.stringify((pd.examHistory || []).slice(0, 2)));
    const tOverview = await api('GET', '/api/v1/v2/teacher/overview', teacherToken);
    const ovExam = ((tOverview.data && tOverview.data.examBreakdown) || []).find((x) => x.examId === examId);
    check('C22 教师端学情 /v2/teacher/overview：本场参考人数=1、均分=预期、最高分=预期',
      !!ovExam && ovExam.participantCount === 1 && Number(ovExam.avgScore) === expectedScore && Number(ovExam.maxScore) === expectedScore,
      ovExam ? JSON.stringify({ p: ovExam.participantCount, avg: ovExam.avgScore, max: ovExam.maxScore, passRate: ovExam.passRate }) : 'no breakdown');

    const lbAdmin = await api('GET', `/api/v1/v2/leaderboard?examId=${encodeURIComponent(examId)}`, adminToken);
    const lbAdminRow = ((lbAdmin.data && lbAdmin.data.items) || []).find((r) => r.userId === facts.student.userId);
    check('C23 管理端数据接口 /v2/leaderboard?examId=：已含新学员本场成绩（rank=1、score=预期）', lbAdmin.status === 200 && !!lbAdminRow && Number(lbAdminRow.score) === expectedScore && lbAdminRow.rank === 1,
      lbAdminRow ? JSON.stringify({ rank: lbAdminRow.rank, score: lbAdminRow.score, name: lbAdminRow.realName }) : `status=${lbAdmin.status}`);
    const tMembersAdmin = await api('GET', '/api/v1/v2/teacher/members', adminToken);
    const admStu = ((tMembersAdmin.data && tMembersAdmin.data.items) || []).find((x) => x.userId === facts.student.userId);
    check('C24 管理端可读取同一份学员数据：/v2/teacher/members 200 且包含新学员（成绩/错题同步）',
      tMembersAdmin.status === 200 && !!admStu && Number(admStu.avgExamScore) === expectedScore,
      `status=${tMembersAdmin.status}`);
    const hubAdmin = await api('GET', '/api/v1/v2/admin/publish-hub', adminToken);
    const hubExams = (hubAdmin.data && hubAdmin.data.exams) || [];
    check('C25 管理端发布中心 /v2/admin/publish-hub：已发布考试计数 +1 且包含新考试',
      hubAdmin.status === 200 && hubExams.some((e) => e.id === examId) && Number(((hubAdmin.data || {}).stats || {}).examCount) === facts.init.boundExams + 1,
      `examCount=${((hubAdmin.data || {}).stats || {}).examCount}`);

    /* ---------- 教师端 UI（真实页面） ---------- */
    const tchCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const tchPage = await tchCtx.newPage();
    watchErrors(tchPage, 'teacher');
    await uiLogin(tchPage, TEACHER_ACC, ADMIN_PWD);
    check('C26 教师端 UI 登录进入「全班学情」', /\/teacher-overview$/.test(new URL(tchPage.url()).pathname), tchPage.url());
    await tchPage.locator('section.m-card').first().waitFor({ timeout: 15000 });
    await sleep(1200);
    const ovCard = tchPage.locator('section.m-card').filter({ hasText: TITLE }).first();
    await ovCard.waitFor({ timeout: 12000 });
    const ovCardText = norm(await ovCard.innerText());
    check('C27 教师端学情页：新考试卡片显示「1人参考」、均分/最高分=预期',
      /1人参考/.test(ovCardText) && ovCardText.includes(`均分 ${expectedScore}`) && ovCardText.includes(`最高 ${expectedScore}分`),
      ovCardText.slice(0, 140));
    await ovCard.locator('button').first().click();
    await sleep(600);
    const ovOpenText = norm(await ovCard.innerText());
    check('C28 展开本场详情：本场前三名出现新学员姓名+账号+分数', ovOpenText.includes(STU_NAME) && ovOpenText.includes(STU_ACC) && ovOpenText.includes(`${expectedScore}分`),
      ovOpenText.slice(0, 180));
    await shot(tchPage, '14-teacher-overview-exam.png');

    await tchPage.goto(`${BASE}/teacher-members`, { waitUntil: 'load', timeout: 30000 });
    await tchPage.locator('.m-card').filter({ hasText: '全部学员' }).first().waitFor({ timeout: 1000 }).catch(() => {});
    await sleep(1500);
    const memberRow = tchPage.locator('div[role=button]').filter({ hasText: STU_NAME }).first();
    await memberRow.waitFor({ timeout: 12000 });
    const memberRowText = norm(await memberRow.innerText());
    check('C29 教师端学员列表：新学员行显示「周考均分 预期分」与错题数',
      memberRowText.includes(`周考均分 ${expectedScore}`) && new RegExp(`错题 ${examWrongs.length}`).test(memberRowText),
      memberRowText.slice(0, 110));
    await shot(tchPage, '15-teacher-members.png');
    await memberRow.click();
    await tchPage.waitForURL(new RegExp(`/teacher-members/${facts.student.userId}$`), { timeout: 10000 });
    await sleep(1500);
    const profileText = norm(await tchPage.locator('body').innerText());
    check('C30 教师端学员个人主页：考试成绩 Tab 出现本场记录（标题+分数）',
      profileText.includes(`考试成绩 (1)`) && profileText.includes(TITLE) && profileText.includes(`${expectedScore}`),
      profileText.slice(0, 160));
    await shot(tchPage, '16-teacher-member-detail-exam.png');

    /* ---------- 学生端「报告」页 ---------- */
    await stuPage.goto(`${BASE}/reports`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.m-rp-card').first().waitFor({ timeout: 15000 });
    await sleep(900);
    const reportsText = norm(await stuPage.locator('body').innerText());
    check('C31 学生端「报告」页出现本场记录（标题+分数）', reportsText.includes(TITLE) && reportsText.includes(String(expectedScore)),
      reportsText.slice(0, 140));
    await shot(stuPage, '17-student-reports.png');

    /* ================= E（上半）未到截止时间：答案是否已发布？ ================= */
    const v2RepBefore = await api('GET', `/api/v1/v2/student/reports/${attemptId}`, stuToken);
    const rdBefore = v2RepBefore.data || {};
    facts.v2ReportBeforeEnd = {
      status: v2RepBefore.status,
      answerReleased: rdBefore.answerReleased,
      answersLocked: rdBefore.answersLocked,
      answerNonNull: (rdBefore.details || []).filter((d) => d.answer !== null && d.answer !== undefined && d.answer !== '').length,
      analysisSample: ((rdBefore.details || [])[0] || {}).analysis || '',
      totalScore: rdBefore.totalScore,
      endAt: rdBefore.endAt
    };
    check('E1 v2 报告接口（未到截止时间）：交卷后即开放，answerReleased=true、answersLocked=false、答案与解析全部非空',
      v2RepBefore.status === 200 && rdBefore.answerReleased === true && rdBefore.answersLocked === false
      && (rdBefore.details || []).length === 10
      && (rdBefore.details || []).every((d) => d.answer !== null && d.answer !== undefined && d.answer !== '' && !!d.analysis),
      JSON.stringify({ released: rdBefore.answerReleased, locked: rdBefore.answersLocked, nonNull: facts.v2ReportBeforeEnd.answerNonNull }));

    check('E2 主库成绩单（未到截止时间）：交卷后立即可见标准答案与解析（D-1 确认口径）',
      resData.canSeeAnswer === true && resData.answersLocked === false
      && facts.resultAtFuture.answerNonEmpty === 10 && facts.resultAtFuture.analysisNonEmpty === 10,
      `canSeeAnswer=${resData.canSeeAnswer} answersLocked=${resData.answersLocked} 非空答案=${facts.resultAtFuture.answerNonEmpty}/10 非空解析=${facts.resultAtFuture.analysisNonEmpty}/10`);
    check('E3 学生成绩单页面（未到截止时间）：直接展示「我的答案 / 正确答案」（D-1 确认口径）',
      facts.resultUiBeforeEnd.hasAnswerWord === true && facts.resultUiBeforeEnd.hasCorrectAnswerLabel === true,
      JSON.stringify(facts.resultUiBeforeEnd));

    /* ================= D-3：已交卷不可重考（堵住「看答案 → 重考刷分」） ================= */
    const retakeApi = await api('POST', `/api/v1/exams/${examId}/attempts`, stuToken, {});
    facts.retakeAttempt = { status: retakeApi.status, code: retakeApi.code, message: retakeApi.json && retakeApi.json.message };
    check('D3-1 学员交卷后再次开考被服务端拒绝（每人限作答一次）',
      retakeApi.code === 'BUSINESS_ERROR' && /已交卷|不可重新开考|限作答一次/.test(String(retakeApi.json && retakeApi.json.message))
      && !(retakeApi.data && retakeApi.data.attemptId),
      JSON.stringify(facts.retakeAttempt));
    const retakeDb = readDb();
    facts.retakeAttemptCount = (retakeDb.attempts || []).filter((a) => a.examId === examId).length;
    check('D3-2 拒绝后未产生新答卷（该场答卷数仍为 1）', facts.retakeAttemptCount === 1, `attempts=${facts.retakeAttemptCount}`);
    await stuPage.goto(`${BASE}/exam/${examId}`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.m-actionbar .ant-btn-primary').waitFor({ timeout: 12000 });
    await sleep(700);
    const retakeBtnText = norm(await stuPage.locator('.m-actionbar .ant-btn-primary').innerText());
    facts.retakeBtnText = retakeBtnText;
    check('D3-3 考试详情页按钮变为「已交卷 · 查看成绩」', /已交卷/.test(retakeBtnText) && /查看成绩/.test(retakeBtnText), retakeBtnText);
    const detailBody = norm(await stuPage.locator('body').innerText());
    check('D3-4 考试详情页规则文案说明「交卷后可见答案与解析」且不再承诺重考',
      /交卷后可见答案与解析/.test(detailBody) && !/再考一次|取历次最高分|不限次数/.test(detailBody),
      (detailBody.match(/题序[^。]{0,60}/) || [''])[0]);
    await stuPage.locator('.m-actionbar .ant-btn-primary').click();
    await stuPage.waitForURL(new RegExp(`/result/${attemptId}`), { timeout: 10000 }).catch(() => {});
    check('D3-5 点击后跳转成绩页 /result/:attemptId（不重新开考）', new URL(stuPage.url()).pathname.endsWith(`/result/${attemptId}`), stuPage.url());

    /* ================= D. 刷题同步（UI + 数据） ================= */
    await stuPage.goto(`${BASE}/hall`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.hm-ch-row').first().waitFor({ timeout: 15000 });
    await sleep(1100);
    const week1Row = stuPage.locator('.hm-ch-row').filter({ hasText: '第01周' }).first();
    await week1Row.waitFor({ timeout: 10000 });
    const week1Before = norm(await week1Row.innerText());
    facts.practiceBefore = week1Before.slice(0, 90);
    await week1Row.locator('.hm-ch-btn').click();
    await stuPage.waitForURL(new RegExp(`/practice/${BANK}`), { timeout: 10000 });
    await stuPage.locator('.kb-flash-card').waitFor({ timeout: 15000 });
    await sleep(900);
    const pStem1 = norm(await stuPage.locator('.kb-flash-stem').innerText());
    const pQ1 = bankQs.find((q) => norm(q.stem) === pStem1) || null;
    check('D1 学生端从大厅第01周进入刷题页（/practice/…）并载入第 1 题（按题干匹配题库）',
      !!pQ1 && pStem1.length > 0, `${pQ1 ? pQ1.id + '/' + pQ1.type : 'unknown'} ${pStem1.slice(0, 30)}`);
    facts.practiceListFirst = pQ1 ? pQ1.id : '';
    const clickPracticeOpt = async (optId) => {
      const btn = stuPage.locator('.kb-flash-card button').filter({ has: stuPage.locator('b', { hasText: new RegExp('^' + String(optId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.$') }) }).first();
      await btn.click();
    };
    /* 第 1 题故意答错：判断题选与标准答案相反的选项；单选选非正确答案项 */
    if (pQ1) {
      const wrongId = pQ1.type === 'judge'
        ? (pQ1.answer === 'T' ? 'F' : 'T')
        : (((pQ1.options || []).find((o) => o.id !== pQ1.answer) || { id: 'A' }).id);
      await clickPracticeOpt(wrongId);
      await sleep(1100);
    }
    const card1Text = norm(await stuPage.locator('.kb-flash-card').innerText());
    check('D2 刷题第 1 题故意答错：即时判定答错并展示参考答案/解析（练习即判即显）',
      /回答有误|回答错误|答错/.test(card1Text) && /参考答案/.test(card1Text) && /解析/.test(card1Text),
      card1Text.slice(0, 130));
    await shot(stuPage, '18-practice-q1-wrong.png');
    await stuPage.locator('.kb-pill-btn.pri').filter({ hasText: '下一题' }).click();
    await sleep(700);
    const pStem2 = norm(await stuPage.locator('.kb-flash-stem').innerText());
    const pQ2Real = bankQs.find((q) => norm(q.stem) === pStem2 && pStem2 !== pStem1) || null;
    check('D3 「下一题」进入第 2 题', !!pQ2Real && pStem2 !== pStem1, `${pQ2Real ? pQ2Real.id + '/' + pQ2Real.type : 'unknown'} ${pStem2.slice(0, 30)}`);
    if (pQ2Real && (pQ2Real.type === 'judge' || pQ2Real.type === 'single')) {
      await clickPracticeOpt(pQ2Real.answer);
      await sleep(1100);
      const card2Text = norm(await stuPage.locator('.kb-flash-card').innerText());
      check('D4 刷题第 2 题选择正确项：判定「回答正确」', /回答正确/.test(card2Text), card2Text.slice(0, 110));
      await shot(stuPage, '19-practice-q2-right.png');
    } else {
      check('D4 刷题第 2 题选择正确项：判定「回答正确」', false, pQ2Real ? `第2题题型=${pQ2Real.type}，脚本未处理` : '第2题未匹配题库');
    }
    await sleep(900);
    const v2AfterD = readV2();
    const prog = ((v2AfterD.practiceProgress || {})[facts.student.userId] || {})[BANK] || {};
    const practiced = prog.practicedIds || [];
    const correctIds = prog.correctIds || [];
    facts.practiceProgress = { practiced: practiced.length, correct: correctIds.length, q1: pQ1 && pQ1.id, q2: pQ2Real && pQ2Real.id };
    check('D5 刷题进度落库 practiceProgress[新学员][第01周]：已练 2 题（practicedIds=2）、答对 1 题（correctIds=1）',
      practiced.length === 2 && correctIds.length === 1 && !!pQ1 && practiced.includes(pQ1.id) && (!pQ2Real || (practiced.includes(pQ2Real.id) && correctIds.includes(pQ2Real.id) && !correctIds.includes(pQ1.id))),
      JSON.stringify(facts.practiceProgress));
    const bankWrong = (v2AfterD.wrongRewrites || []).find((w) => w.userId === facts.student.userId && pQ1 && w.qid === pQ1.id && (w.sourceType || 'bank') === 'bank');
    facts.bankWrong = bankWrong ? { id: bankWrong.id, qid: bankWrong.qid, sourceType: bankWrong.sourceType, wrongCount: bankWrong.wrongCount, rewriteStatus: bankWrong.rewriteStatus } : null;
    check('D6 刷题错题落库 wrongRewrites：第 1 题写入错题本（sourceType=bank、wrongCount=1、pending、带标准答案/解析）',
      !!bankWrong && bankWrong.wrongCount === 1 && bankWrong.rewriteStatus === 'pending' && !!bankWrong.answer && !!bankWrong.analysis,
      JSON.stringify(facts.bankWrong));
    const practiceEvsAdmin = adminSse.events.filter((e) => e.topic === 'practice.submitted' && e.data && e.data.userId === facts.student.userId);
    const practiceEvsTeacher = teacherSse.events.filter((e) => e.topic === 'practice.submitted' && e.data && e.data.userId === facts.student.userId);
    facts.practiceSse = { admin: practiceEvsAdmin.length, teacher: practiceEvsTeacher.length };
    const evWrong = practiceEvsAdmin.find((e) => e.data.qid === pQ1.id);
    const evRight = pQ2Real ? practiceEvsAdmin.find((e) => e.data.qid === pQ2Real.id) : null;
    check('D7 SSE 刷题事件：管理员与教师均收到 practice.submitted（2 条：q1 correct=false+addedToWrongBook=true；q2 correct=true）',
      practiceEvsAdmin.length === 2 && practiceEvsTeacher.length === 2
      && !!evWrong && evWrong.data.correct === false && evWrong.data.addedToWrongBook === true
      && (!pQ2Real || (!!evRight && evRight.data.correct === true && evRight.data.addedToWrongBook === false)),
      `admin=${practiceEvsAdmin.length} teacher=${practiceEvsTeacher.length}`);

    const tMembers2 = await api('GET', '/api/v1/v2/teacher/members', teacherToken);
    const tmStu2 = ((tMembers2.data && tMembers2.data.items) || []).find((x) => x.userId === facts.student.userId);
    facts.teacherMemberAfterPractice = tmStu2 ? { bankDone: tmStu2.bankDone, bankAccuracy: tmStu2.bankAccuracy, bankRate: tmStu2.bankRate, avgExamScore: tmStu2.avgExamScore, wrongPending: tmStu2.wrongPending } : null;
    check('D8 教师端数据同步：该学员 bankDone=2、bankAccuracy=50、均分仍为预期、待重写错题为考试错题+刷题错题',
      !!tmStu2 && tmStu2.bankDone === 2 && tmStu2.bankAccuracy === 50 && Number(tmStu2.avgExamScore) === expectedScore
      && tmStu2.wrongPending === examWrongs.length + 1,
      JSON.stringify(facts.teacherMemberAfterPractice));
    const tProfile2 = await api('GET', `/api/v1/v2/teacher/members/${facts.student.userId}/profile`, teacherToken);
    const bkRow = ((tProfile2.data && tProfile2.data.bankHistory) || []).find((b) => b.bankId === BANK);
    check('D9 教师端学员主页 /profile：题库记录第01周已练 2 题、正确率 50%',
      !!bkRow && bkRow.done === 2 && bkRow.accuracy === 50, bkRow ? JSON.stringify(bkRow) : 'no bank row');

    /* 学生端：刷新大厅/重登后进度保留；错题本出现新错题 */
    await stuPage.goto(`${BASE}/hall`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.locator('.hm-ch-row').first().waitFor({ timeout: 15000 });
    await sleep(1100);
    const week1After = norm(await stuPage.locator('.hm-ch-row').filter({ hasText: '第01周' }).first().innerText());
    check('D10 学生端大厅第01周刷新后显示已练 2 题（进度持久化/跨端一致）', /已练 2\s*\/\s*420 题/.test(week1After) && /继续刷题/.test(week1After), week1After.slice(0, 80));
    await shot(stuPage, '20-student-hall-after-practice.png');
    await stuPage.goto(`${BASE}/wrong`, { waitUntil: 'load', timeout: 30000 });
    await sleep(1800);
    const wrongBody = norm(await stuPage.locator('body').innerText());
    const wrongStemSnippet = String((pQ1 && pQ1.stem) || '').replace(/[“”"]/g, '').slice(0, 8);
    check('D11 学生端错题本出现刷题错题（题干可见）', wrongBody.includes(String((pQ1 && pQ1.stem) || '').slice(0, 10)) || wrongBody.includes(wrongStemSnippet) || wrongBody.includes('第01周'),
      wrongBody.slice(0, 140));
    await shot(stuPage, '21-student-wrongbook.png');
    const swr = await api('GET', '/api/v1/v2/student/wrong-rewrites', stuToken);
    const swrItems = (swr.data && swr.data.items) || [];
    check('D12 学生错题接口 /v2/student/wrong-rewrites：含考试错题 + 刷题错题（共 exam+1 条，均 pending）',
      swrItems.length === examWrongs.length + 1 && swrItems.some((w) => pQ1 && w.qid === pQ1.id && w.sourceType === 'bank') && swrItems.every((w) => w.rewriteStatus === 'pending'),
      `total=${swrItems.length} summary=${JSON.stringify((swr.data || {}).summary || {})}`);

    /* 教师端 UI 再验：成员行与个人主页题库记录 */
    await tchPage.goto(`${BASE}/teacher-members`, { waitUntil: 'load', timeout: 30000 });
    await sleep(1600);
    const memberRow2 = tchPage.locator('div[role=button]').filter({ hasText: STU_NAME }).first();
    await memberRow2.waitFor({ timeout: 12000 });
    const memberRow2Text = norm(await memberRow2.innerText());
    facts.memberRowAfterPractice = memberRow2Text.slice(0, 120);
    check('D13 教师端学员列表（刷新）：该学员行同步显示刷题进度与更新后的错题数',
      memberRow2Text.includes(`错题 ${examWrongs.length + 1}`) && new RegExp(`题库 \\d+%`).test(memberRow2Text),
      memberRow2Text.slice(0, 110));
    await shot(tchPage, '22-teacher-members-after-practice.png');
    await memberRow2.click();
    await tchPage.waitForURL(new RegExp(`/teacher-members/${facts.student.userId}$`), { timeout: 10000 });
    await sleep(1500);
    const profileText2 = norm(await tchPage.locator('body').innerText());
    await tchPage.locator('.zm-seg button').filter({ hasText: /题库进度/ }).first().click().catch(() => {});
    await sleep(1000);
    const profileBankText = norm(await tchPage.locator('body').innerText());
    check('D14 教师端学员主页「题库进度」Tab：第01周已刷 2/420 题、正确率 50%（刷题记录同步可见）',
      /题库进度/.test(profileBankText) && /已刷 2\s*\/\s*420\s*题/.test(profileBankText) && /正确率 50%/.test(profileBankText) && /第01周/.test(profileBankText),
      profileBankText.slice(0, 240));
    await shot(tchPage, '23-teacher-member-detail-bank.png');

    /* ================= E（下半）管理员把截止时间调到过去 → 答案开放 ================= */
    await adminPage.goto(`${BASE}/workbench?mode=compose`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.zm-seg').first().waitFor({ timeout: 15000 });
    await sleep(900);
    await adminPage.locator('.zm-seg button').filter({ hasText: '试卷库' }).click();
    const adminCard2 = adminPage.locator('.paper-lib-card').filter({ hasText: TITLE }).first();
    await adminCard2.waitFor({ timeout: 12000 });
    await sleep(500);
    const t2 = Date.now();
    const startC = floorMin(t2 - 3 * 3600e3);
    const endC = floorMin(t2 - 60e3);
    await adminCard2.getByRole('button', { name: '修改时间' }).click();
    await adminPage.locator('.exam-sched').waitFor({ timeout: 8000 });
    await sleep(500);
    await adminPage.locator('.exam-sched input[type=datetime-local]').nth(0).fill(toLocalInput(startC));
    await adminPage.locator('.exam-sched input[type=datetime-local]').nth(1).fill(toLocalInput(endC));
    await adminPage.getByRole('button', { name: '保存时间' }).click();
    await adminPage.locator('.exam-sched').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await sleep(1800);
    const lib2 = await api('GET', '/api/v1/v2/admin/exams/library?status=all', adminToken);
    const libItem2 = (((lib2.data || {}).items) || []).find((x) => x.id === paperId);
    const examAfterEnd = ((readDb().exams || []).find((e) => e.id === examId)) || {};
    facts.scheduleAfterAdjust = { endC, libEndAt: libItem2 && libItem2.endAt, mainEndAt: examAfterEnd.endAt, mainAnswerPolicy: examAfterEnd.answerPolicy };
    check('E4 管理员端「修改时间」把截止时间调到过去：试卷库/主库考试 endAt 同步更新，answerPolicy 统一为 after_submit',
      !!libItem2 && new Date(libItem2.endAt).getTime() === endC && new Date(examAfterEnd.endAt).getTime() === endC
      && examAfterEnd.answerPolicy === 'after_submit',
      JSON.stringify(facts.scheduleAfterAdjust));

    /* 截止后：v2 报告解锁 */
    await sleep(700);
    const v2RepAfter = await api('GET', `/api/v1/v2/student/reports/${attemptId}`, stuToken);
    const rdAfter = v2RepAfter.data || {};
    facts.v2ReportAfterEnd = {
      status: v2RepAfter.status,
      answerReleased: rdAfter.answerReleased,
      answersLocked: rdAfter.answersLocked,
      answerNonNull: (rdAfter.details || []).filter((d) => d.answer !== null && d.answer !== undefined && d.answer !== '').length,
      analysisSample: ((rdAfter.details || [])[0] || {}).analysis || ''
    };
    check('E5 截止时间到点后 v2 报告接口：answerReleased=true、answersLocked=false、标准答案与解析全部开放',
      v2RepAfter.status === 200 && rdAfter.answerReleased === true && rdAfter.answersLocked === false
      && (rdAfter.details || []).length === 10 && (rdAfter.details || []).every((d) => d.answer !== null && !!d.analysis)
      && !/考试时间结束后系统将自动开放标准答案与解析/.test(facts.v2ReportAfterEnd.analysisSample),
      JSON.stringify({ released: rdAfter.answerReleased, locked: rdAfter.answersLocked, nonNull: facts.v2ReportAfterEnd.answerNonNull }));
    const resAfter = await api('GET', `/api/v1/attempts/${attemptId}/result`, stuToken);
    facts.resultAfterEnd = { canSeeAnswer: (resAfter.data || {}).canSeeAnswer, answersLocked: (resAfter.data || {}).answersLocked };
    check('E6 截止后主库成绩单仍可见答案（canSeeAnswer=true）', !!resAfter.data && resAfter.data.canSeeAnswer === true,
      JSON.stringify(facts.resultAfterEnd));

    /* 管理端发布中心：卡片变「已开放答案」、预览变「已到考试结束时间，系统已自动开放答案」 */
    await adminPage.goto(`${BASE}/publish`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.zm-tab').first().waitFor({ timeout: 15000 });
    await sleep(900);
    await adminPage.locator('.zm-tab').filter({ hasText: '绑定周考' }).click();
    const pubExamCard2 = adminPage.locator('.kb-exam-item').filter({ hasText: TITLE }).first();
    await pubExamCard2.waitFor({ timeout: 12000 });
    await sleep(500);
    const pubExamText2 = norm(await pubExamCard2.innerText());
    facts.publishCenterCardAfterEnd = pubExamText2.slice(0, 200);
    check('E7 管理端发布中心：截止后仍显示「交卷后可见答案 / 答案与解析：学员交卷后可见」（口径不随截止时间跳变）',
      /交卷后可见答案/.test(pubExamText2) && /学员交卷后可见/.test(pubExamText2),
      pubExamText2.slice(0, 120));
    await shot(adminPage, '24-admin-publish-center-after-end.png');
    await pubExamCard2.getByRole('button', { name: /预览考卷/ }).click();
    await adminPage.locator('.ant-drawer-content').filter({ hasText: '答案开放策略' }).first().waitFor({ timeout: 8000 }).catch(() => {});
    await sleep(500);
    const previewDrawer2 = norm(await adminPage.locator('.ant-drawer-content').last().innerText());
    check('E8 考卷预览抽屉：显示「答案开放策略：学员交卷后可见标准答案与解析」', /答案开放策略：学员交卷后可见标准答案与解析/.test(previewDrawer2),
      (previewDrawer2.match(/答案开放策略[^]{0,60}/) || [''])[0]);
    await adminPage.keyboard.press('Escape');

    /* 控制台错误 */
    check('F1 全流程页面无 JS 运行时错误（三端）', consoleErrors.length === 0, consoleErrors.slice(0, 4).join(' || '));

  } catch (e) {
    check('脚本执行未抛异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
    console.error(e);
  } finally {
    if (adminSse) adminSse.close();
    if (teacherSse) teacherSse.close();
    await browser.close().catch(() => {});
    server.kill();
    await sleep(400);
  }

  const failed = results.filter((r) => !r.pass);
  const report = {
    title: '管理员生成账号 → 发布考试 → 答题/刷题数据同步 → 答案发布时机 实测报告',
    at: new Date().toISOString(),
    titleUsed: TITLE,
    dataDir: DATA,
    facts,
    summary: { total: results.length, passed: results.length - failed.length, failed: failed.length },
    results
  };
  fs.writeFileSync(path.join(SHOT_DIR, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
  console.log('REPORT:', path.join(SHOT_DIR, 'report.json'));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

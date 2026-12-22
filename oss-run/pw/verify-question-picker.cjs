/* 验收：生成试卷页「按题库题目出题」→ 题库全部题目按第1题、第2题排列 → 点题看详情 → 右侧圆框勾选 → 组卷 → 移交试卷库 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `picker-test-${Date.now()}`);
const PORT = 18113;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-question-picker';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const TITLE = `按题库选题验收卷·${Date.now().toString().slice(-6)}`;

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
  const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK}.json`), 'utf8'));
  const items = {};
  bankQs.forEach((q, i) => {
    items[String(q.id)] = { inputHash: 'test', score: 1 + (i % 5), model: 'deepseek-chat', at: new Date().toISOString() };
  });
  fs.writeFileSync(path.join(DATA, 'ai-difficulty-cache.json'), JSON.stringify({ version: 1, items }), 'utf8');
  return bankQs;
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

(async () => {
  const bankQs = prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '1',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });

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
    check('测试服务启动', up, serverLog.slice(-300));
    if (!up) return;

    const login = await api('/api/v1/auth/password/login', { account: 'admin', password: '123456' });
    token = login.data?.data?.accessToken || '';
    check('管理员登录成功', login.data?.code === 'OK' && !!token, '');

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
        localStorage.removeItem('yj_workbench_ai_difficulty_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);

    /* 1. 组卷页入口按钮 */
    const entry = page.locator('.paper-pick-entry');
    check('组卷页新增「按题库题目出题」入口', (await entry.count()) === 1 && /按题库题目出题/.test(norm(await entry.innerText())), norm(await entry.first().innerText()).slice(0, 80));
    const entryBox = await entry.boundingBox();
    check('入口按钮在 390px 视口内完整显示', !!entryBox && entryBox.x >= 0 && entryBox.x + entryBox.width <= 390, entryBox ? `x=${entryBox.x.toFixed(1)} w=${entryBox.width.toFixed(1)}` : 'none');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-compose-entry.png'), fullPage: false });

    await entry.click();
    const drawer = page.locator('.ant-drawer-content').last();
    await drawer.waitFor({ timeout: 10000 });
    await page.waitForTimeout(300);
    const drawerTitle0 = norm(await drawer.locator('.paper-drawer-title').innerText());
    check('点击入口进入题库选题抽屉', /按题库题目出题/.test(drawerTitle0) && /来源题库|题库/.test(drawerTitle0), drawerTitle0);

    /* 2. 题库全部 420 题逐页加载完成，第1题…第420题连续排列 */
    await page.waitForFunction(
      () => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length >= 420,
      null,
      { timeout: 25000 }
    );
    await page.waitForTimeout(500);
    const drawerTitle = norm(await drawer.locator('.paper-drawer-title').innerText());
    check('抽屉标题显示全部 420 题加载完成', /共 420 题/.test(drawerTitle), drawerTitle);
    const itemCount = await drawer.locator('.paper-pick-item').count();
    check('题库全部 420 题均已加载展示', itemCount === 420, `count=${itemCount}`);
    const firstNo = norm(await drawer.locator('.paper-pick-no').first().innerText());
    const secondNo = norm(await drawer.locator('.paper-pick-no').nth(1).innerText());
    const lastNo = norm(await drawer.locator('.paper-pick-no').last().innerText());
    check('题目按 第 1 题、第 2 题… 连续编号', firstNo === '第 1 题' && secondNo === '第 2 题' && lastNo === '第 420 题', `${firstNo} / ${secondNo} / ${lastNo}`);
    const circleCount = await drawer.locator('.paper-pick-circle').count();
    check('每道题右侧均有圆形勾选框', circleCount === 420, `circles=${circleCount}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-picker-list.png'), fullPage: false });

    /* 3. 点击第一题查看详情（题干/选项/参考答案/解析） */
    const firstItem = drawer.locator('.paper-pick-item').first();
    const firstStem = norm(await firstItem.locator('.paper-q-stem').innerText());
    check('第一题初始未展开详情', (await firstItem.locator('.paper-q-detail').count()) === 0, '');
    await firstItem.locator('.paper-q-content').click();
    await page.waitForTimeout(350);
    const detailCount = await firstItem.locator('.paper-q-detail').count();
    const detailText = detailCount ? norm(await firstItem.locator('.paper-q-detail').innerText()) : '';
    check('点击第一题后展开详细题目', detailCount === 1 && /参考答案/.test(detailText) && /解析/.test(detailText), `${firstStem.slice(0, 20)} → ${detailText.slice(0, 70)}`);
    const firstFullStem = norm(await firstItem.locator('.paper-q-stem').innerText());
    check('展开后题目高亮并完整显示参考答案与解析', (await firstItem.getAttribute('class') || '').includes('open') && firstFullStem.includes(firstStem.slice(0, 12)) && (await firstItem.locator('.paper-q-answer').count()) === 1, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-first-detail.png'), fullPage: false });

    /* 4. 右侧圆框：位置在题目右侧，勾选后计数 +1，且不触发展开 */
    await firstItem.locator('.paper-q-content').click();
    await page.waitForTimeout(250);
    const contentBox = await firstItem.locator('.paper-q-content').boundingBox();
    const circleBox = await firstItem.locator('.paper-pick-circle').boundingBox();
    check('圆框位于题目右侧', !!contentBox && !!circleBox && circleBox.x >= contentBox.x + contentBox.width, circleBox && contentBox ? `contentRight=${(contentBox.x + contentBox.width).toFixed(1)} circleX=${circleBox.x.toFixed(1)}` : 'none');
    const firstCircle = firstItem.locator('.paper-pick-circle');
    await firstCircle.click();
    await page.waitForTimeout(350);
    check('勾选第一题后圆框变为已选状态', (await firstCircle.getAttribute('aria-checked')) === 'true' && /on/.test(await firstCircle.getAttribute('class') || ''), '');
    check('勾选圆框不会误触发题目展开', (await firstItem.locator('.paper-q-detail').count()) === 0, '');
    let footText = norm(await drawer.locator('.paper-pick-foot').innerText());
    check('底部显示已选 1 题且组卷按钮可用', /1 题/.test(footText) && (await drawer.locator('.paper-pick-submit').isEnabled()), footText);

    /* 5. 再跨题型勾选：按题库实际顺序定位 单选/多选/论述 各一题（第1题本身为判断） */
    const firstOfType = {};
    bankQs.forEach((q, i) => {
      if (firstOfType[q.type] === undefined) firstOfType[q.type] = i;
    });
    const pickIdx = ['single', 'multiple', 'essay'].map((t) => firstOfType[t]).filter((i) => typeof i === 'number' && i !== 0);
    check('题库包含单选/多选/判断/论述四种题型', Object.keys(firstOfType).sort().join(',') === 'essay,judge,multiple,single', JSON.stringify(firstOfType));
    for (const i of pickIdx) {
      await drawer.locator('.paper-pick-item').nth(i).locator('.paper-pick-circle').click();
      await page.waitForTimeout(120);
    }
    await page.waitForTimeout(350);
    footText = norm(await drawer.locator('.paper-pick-foot').innerText());
    check('勾选 4 题后底部计数与按钮文案更新', /4 题/.test(footText) && /组卷（4 题）/.test(footText), footText);
    const submitBtn = drawer.locator('.paper-pick-submit');
    await page.screenshot({ path: path.join(SHOT_DIR, '04-picked.png'), fullPage: false });

    await submitBtn.click();
    await page.waitForTimeout(800);
    check('点击组卷后关闭选题抽屉', (await page.locator('.ant-drawer-content:visible').count()) === 1, '');

    /* 6. 进入题序抽屉：按题型固定顺序排布（单选→多选→判断→论述），第1题(判断)不因先勾选而靠前 */
    const arrange = page.locator('.ant-drawer-content').last();
    await arrange.locator('.paper-drawer-title').waitFor({ timeout: 8000 });
    const arrangeTitle = norm(await arrange.locator('.paper-drawer-title').innerText());
    check('组卷后进入题序调整抽屉（4 题 / 100 分）', /调整试卷题序/.test(arrangeTitle) && /共 4 题 · 100 分/.test(arrangeTitle), arrangeTitle);
    const arrangeItems = arrange.locator('.paper-q-item');
    const arrangeCount = await arrangeItems.count();
    check('题序抽屉展示所选 4 题', arrangeCount === 4, `count=${arrangeCount}`);
    const tags = await arrange.locator('.paper-q-item .paper-q-meta .kb-tag').allInnerTexts();
    const groupOrder = await arrange.locator('.paper-q-group-hd b').allInnerTexts();
    check('整卷按 单选→多选→判断→论述 固定顺序分组', groupOrder.join('>') === '单选题>多选题>判断题>论述题', groupOrder.join('>'));
    const scoreText = norm(await arrange.locator('.paper-summary-tags').innerText());
    check('题型统计与所选题目一致', /单选 1 题/.test(scoreText) && /多选 1 题/.test(scoreText) && /判断 1 题/.test(scoreText) && /论述 1 题/.test(scoreText), scoreText);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-arrange.png'), fullPage: false });

    /* 7. 移交试卷库 → 预览校验题序和答案 → 发布 → 学生端大厅收到 */
    await arrange.locator('.kb-pill-btn.pri').click();
    await page.waitForTimeout(2200);
    const libCard = page.locator('.paper-lib-card').filter({ hasText: TITLE }).first();
    // 考试名称默认沿用来源题库名，这里用试卷库第一张新卡片定位
    const newCard = page.locator('.paper-lib-card').first();
    await newCard.waitFor({ timeout: 10000 });
    const newCardText = norm(await newCard.innerText());
    check('所选题目已生成试卷并进入试卷库（待发布 4 题 100 分）', /待发布/.test(newCardText) && /4 题 · 100 分 · 20 分钟/.test(newCardText), newCardText.slice(0, 120));
    check('试卷库出现即可预览/发布', (await newCard.getByRole('button', { name: '预览' }).count()) === 1 && (await newCard.getByRole('button', { name: '发布试卷' }).count()) === 1, '');

    await newCard.getByRole('button', { name: '预览' }).click();
    await page.locator('.ant-drawer-content').last().waitFor({ timeout: 10000 });
    await page.waitForTimeout(1200);
    const previewDrawer = page.locator('.ant-drawer-content').last();
    const previewGroups = await previewDrawer.locator('.paper-q-group-hd b').allInnerTexts();
    const previewNos = await previewDrawer.locator('.paper-q-no').allInnerTexts();
    check('试卷预览按题型顺序展示 4 题', previewDrawer && (await previewDrawer.locator('.paper-q-item').count()) === 4 && previewNos.join(',') === '1,2,3,4', `nos=${previewNos.join(',')}`);
    check('试卷预览分组顺序正确', previewGroups.join('>') === '单选题>多选题>判断题>论述题', previewGroups.join('>'));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-library-preview.png'), fullPage: false });
    await previewDrawer.getByRole('button', { name: '关闭预览' }).click();
    await page.waitForTimeout(500);

    await newCard.getByRole('button', { name: '发布试卷' }).click();
    await page.locator('.ant-modal-confirm').waitFor({ timeout: 8000 });
    await page.getByRole('button', { name: /确认发布/ }).click();
    await page.waitForTimeout(2300);
    const newCardText2 = norm(await newCard.innerText());
    check('发布后试卷状态变为已发布', /已发布/.test(newCardText2) && /学生端已收到考试/.test(newCardText2), newCardText2.slice(0, 120));

    const hallResp = await api('/api/v1/v2/admin/exams/library');
    const newPaperId = (hallResp.data?.data?.items || []).find((x) => x.status === 'published' && x.questionCount === 4)?.id;
    check('服务端试卷库已落库 4 题已发布试卷', !!newPaperId, newPaperId || 'not found');

    check('无控制台报错', errors.length === 0, errors.slice(0, 2).join(' || '));
  } catch (e) {
    console.error('ERROR', (e && e.stack) || e);
    results.push({ name: 'EXC', pass: false, extra: String(e && e.message) });
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((x) => !x.pass).length;
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - fail} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();

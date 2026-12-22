/* 验收：按题库选题抽屉「按题型筛选」（全部 / 单选 / 多选 / 判断 / 论述）→ 只显示所选题型 → 跨筛选勾选保留 → 组卷题序 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `picker-filter-${Date.now()}`);
const PORT = 18117;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-question-filter';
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
  const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK}.json`), 'utf8'));
  const items = {};
  bankQs.forEach((q, i) => {
    items[String(q.id)] = { inputHash: 'test', score: 1 + (i % 5), model: 'deepseek-chat', at: new Date().toISOString() };
  });
  fs.writeFileSync(path.join(DATA, 'ai-difficulty-cache.json'), JSON.stringify({ version: 1, items }), 'utf8');
  return bankQs;
}

(async () => {
  const bankQs = prepareData();
  const typeCounts = {};
  const firstNos = {};
  bankQs.forEach((q, i) => {
    typeCounts[q.type] = (typeCounts[q.type] || 0) + 1;
    if (firstNos[q.type] === undefined) firstNos[q.type] = i + 1;
  });
  const total = bankQs.length;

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

    await page.locator('.paper-pick-entry').click();
    const drawer = page.locator('.ant-drawer-content').last();
    await drawer.waitFor({ timeout: 10000 });
    await page.waitForFunction(
      () => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length >= 420,
      null,
      { timeout: 25000 }
    );
    await page.waitForTimeout(500);

    const chips = drawer.locator('.paper-pick-chip');
    const chipTexts = (await chips.allInnerTexts()).map(norm);
    check(
      '选题抽屉新增题型筛选栏：全部 / 单选 / 多选 / 判断 / 论述',
      chipTexts.length === 5 &&
        /^全部\s*420$/.test(chipTexts[0]) &&
        /^单选\s*100$/.test(chipTexts[1]) &&
        /^多选\s*100$/.test(chipTexts[2]) &&
        /^判断\s*200$/.test(chipTexts[3]) &&
        /^论述\s*20$/.test(chipTexts[4]),
      chipTexts.join(' | ')
    );
    check('默认选中「全部」，展示题库全部 420 题', /on/.test((await chips.nth(0).getAttribute('class')) || '') && (await drawer.locator('.paper-pick-item').count()) === total, `count=${await drawer.locator('.paper-pick-item').count()}`);

    const chipOf = (label) => chips.filter({ hasText: label });

    /* 1. 点击「判断」→ 只显示判断题（200 题），题号保持题库原始题号 */
    await chipOf('判断').click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === n,
      typeCounts.judge,
      { timeout: 8000 }
    );
    await page.waitForTimeout(350);
    let items = drawer.locator('.paper-pick-item');
    let count = await items.count();
    const judgeTags = await drawer.locator('.paper-pick-item .paper-q-meta .kb-tag:first-child').allInnerTexts();
    check('点击「判断」后仅显示判断题', count === typeCounts.judge && judgeTags.every((t) => norm(t) === '判断'), `count=${count} tags=${[...new Set(judgeTags.map(norm))].join(',')}`);
    const judgeNos = [norm(await items.first().locator('.paper-pick-no').innerText()), norm(await items.last().locator('.paper-pick-no').innerText())];
    check('筛选后题号仍为题库原始题号（第 1 题 ~ 第 200 题）', judgeNos[0] === `第 ${firstNos.judge} 题` && judgeNos[1] === `第 ${firstNos.judge + typeCounts.judge - 1} 题`, judgeNos.join(' ~ '));
    check('「判断」筛选按钮高亮且说明文案同步', /on/.test((await chipOf('判断').getAttribute('class')) || '') && /已筛选判断题 200 道/.test(norm(await drawer.locator('.paper-pick-top').innerText())), norm(await drawer.locator('.paper-pick-top').innerText()).slice(0, 90));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-filter-judge.png'), fullPage: false });

    /* 2. 筛选栏滚动吸顶并始终可点 */
    const bodyBox = await drawer.locator('.ant-drawer-body').boundingBox();
    await drawer.locator('.ant-drawer-body').evaluate((el) => { el.scrollTop = 900; });
    await page.waitForTimeout(300);
    const barBox = await drawer.locator('.paper-pick-filter-bar').boundingBox();
    check('列表滚动后题型筛选栏吸顶常驻', !!bodyBox && !!barBox && barBox.y >= bodyBox.y - 1 && barBox.y <= bodyBox.y + 20, barBox && bodyBox ? `barY=${barBox.y.toFixed(1)} bodyY=${bodyBox.y.toFixed(1)}` : 'none');

    /* 3. 判断题筛选下：展开第一题详情 → 勾选第 1 题 */
    const firstJudge = items.first();
    await firstJudge.locator('.paper-q-content').click();
    await page.waitForTimeout(320);
    check('筛选后的题目仍可点击查看详情', (await firstJudge.locator('.paper-q-detail').count()) === 1 && /参考答案/.test(norm(await firstJudge.locator('.paper-q-detail').innerText())), '');
    await firstJudge.locator('.paper-pick-circle').click();
    await page.waitForTimeout(250);
    check('判断题筛选下勾选第 1 题成功', /1 题/.test(norm(await drawer.locator('.paper-pick-foot').innerText())), norm(await drawer.locator('.paper-pick-foot').innerText()));

    /* 4. 点击「单选」→ 只显示单选题（100 题，题库第 201 ~ 300 题），切筛选后展开项收起、已选保留 */
    await chipOf('单选').click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === n,
      typeCounts.single,
      { timeout: 8000 }
    );
    await page.waitForTimeout(350);
    items = drawer.locator('.paper-pick-item');
    count = await items.count();
    const singleTags = await drawer.locator('.paper-pick-item .paper-q-meta .kb-tag:first-child').allInnerTexts();
    const singleNos = [norm(await items.first().locator('.paper-pick-no').innerText()), norm(await items.last().locator('.paper-pick-no').innerText())];
    check('点击「单选」后仅显示单选题', count === typeCounts.single && singleTags.every((t) => norm(t) === '单选'), `count=${count} tags=${[...new Set(singleTags.map(norm))].join(',')}`);
    check('单选题题号为题库原始题号（第 201 题 ~ 第 300 题）', singleNos[0] === `第 ${firstNos.single} 题` && singleNos[1] === `第 ${firstNos.single + typeCounts.single - 1} 题`, singleNos.join(' ~ '));
    check('切换筛选后展开详情自动收起且已选 1 题保留', (await drawer.locator('.paper-q-detail').count()) === 0 && /1 题/.test(norm(await drawer.locator('.paper-pick-foot').innerText())), norm(await drawer.locator('.paper-pick-foot').innerText()));
    await items.first().locator('.paper-pick-circle').click();
    await page.waitForTimeout(250);
    check('单选筛选下勾选 1 题后底部累计 2 题', /2 题/.test(norm(await drawer.locator('.paper-pick-foot').innerText())), norm(await drawer.locator('.paper-pick-foot').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-filter-single.png'), fullPage: false });

    /* 5. 点击「多选」→ 只显示多选题（100 题，题库第 301 ~ 400 题），勾选 1 题 */
    await chipOf('多选').click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === n,
      typeCounts.multiple,
      { timeout: 8000 }
    );
    await page.waitForTimeout(350);
    items = drawer.locator('.paper-pick-item');
    count = await items.count();
    const multiTags = await drawer.locator('.paper-pick-item .paper-q-meta .kb-tag:first-child').allInnerTexts();
    const multiFirstNo = norm(await items.first().locator('.paper-pick-no').innerText());
    check('点击「多选」后仅显示多选题', count === typeCounts.multiple && multiTags.every((t) => norm(t) === '多选') && multiFirstNo === `第 ${firstNos.multiple} 题`, `count=${count} first=${multiFirstNo}`);
    await items.first().locator('.paper-pick-circle').click();
    await page.waitForTimeout(250);
    check('多选筛选下勾选 1 题后底部累计 3 题', /3 题/.test(norm(await drawer.locator('.paper-pick-foot').innerText())), norm(await drawer.locator('.paper-pick-foot').innerText()));

    /* 6. 点击「论述」→ 只显示论述题（20 题，题库第 401 ~ 420 题），勾选 1 题 */
    await chipOf('论述').click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === n,
      typeCounts.essay,
      { timeout: 8000 }
    );
    await page.waitForTimeout(350);
    items = drawer.locator('.paper-pick-item');
    count = await items.count();
    const essayTags = await drawer.locator('.paper-pick-item .paper-q-meta .kb-tag:first-child').allInnerTexts();
    check('点击「论述」后仅显示论述题', count === typeCounts.essay && essayTags.every((t) => norm(t) === '论述'), `count=${count} tags=${[...new Set(essayTags.map(norm))].join(',')}`);
    await items.first().locator('.paper-pick-circle').click();
    await page.waitForTimeout(250);
    check('论述筛选下勾选 1 题后底部累计 4 题', /4 题/.test(norm(await drawer.locator('.paper-pick-foot').innerText())), norm(await drawer.locator('.paper-pick-foot').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-filter-essay.png'), fullPage: false });

    /* 7. 切回「全部」：恢复 420 题，跨筛选勾选的 4 题保持勾选且分散在原题号位置 */
    await chipOf('全部').click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === n,
      total,
      { timeout: 8000 }
    );
    await page.waitForTimeout(400);
    items = drawer.locator('.paper-pick-item');
    const checkedNos = [];
    const allNos = await drawer.locator('.paper-pick-no').allInnerTexts();
    const allChecked = await drawer.locator('.paper-pick-circle').evaluateAll((els) => els.map((el) => el.getAttribute('aria-checked') === 'true'));
    allChecked.forEach((on, i) => { if (on) checkedNos.push(norm(allNos[i])); });
    const expectNos = [`第 ${firstNos.judge} 题`, `第 ${firstNos.single} 题`, `第 ${firstNos.multiple} 题`, `第 ${firstNos.essay} 题`];
    check('切回「全部」恢复 420 题且跨筛选已选 4 题保留', (await items.count()) === total && checkedNos.join(',') === expectNos.join(','), `checked=${checkedNos.join(',')}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-all-picked.png'), fullPage: false });

    /* 8. 直接用这 4 题组卷：进入题序抽屉，按 单选→多选→判断→论述 分组，各 1 题 */
    await drawer.locator('.paper-pick-submit').click();
    await page.waitForTimeout(800);
    const arrange = page.locator('.ant-drawer-content').last();
    await arrange.locator('.paper-drawer-title').waitFor({ timeout: 8000 });
    const arrangeTitle = norm(await arrange.locator('.paper-drawer-title').innerText());
    check('筛选勾选后点击组卷进入题序调整抽屉（4 题 / 100 分）', /调整试卷题序/.test(arrangeTitle) && /共 4 题 · 100 分/.test(arrangeTitle), arrangeTitle);
    const groupOrder = (await arrange.locator('.paper-q-group-hd b').allInnerTexts()).join('>');
    const scoreText = norm(await arrange.locator('.paper-summary-tags').innerText());
    check('组卷按 单选→多选→判断→论述 分组且各 1 题', groupOrder === '单选题>多选题>判断题>论述题' && /单选 1 题/.test(scoreText) && /多选 1 题/.test(scoreText) && /判断 1 题/.test(scoreText) && /论述 1 题/.test(scoreText), `${groupOrder} | ${scoreText}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-arrange.png'), fullPage: false });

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

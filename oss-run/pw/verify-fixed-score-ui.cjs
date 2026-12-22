/* 移动端 390×844 实测：组卷页仅保留题量，按题型固定分值统计；无总分输入、难度配比与 AI 评估展示 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/fixed-score-ui';
const DATA = path.join(TMP, 'data');
const PORT = 18101;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-fixed-score';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json', 'ai-difficulty-cache.json']) {
    const src = path.join(BFF, 'data', f);
    if (fs.existsSync(src) && !fs.existsSync(path.join(DATA, f))) fs.copyFileSync(src, path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) {
      if (!fs.existsSync(path.join(dst, f))) fs.copyFileSync(path.join(src, f), path.join(dst, f));
    }
  }
}

(async () => {
  prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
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
    for (let i = 0; i < 60; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/yj/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, serverLog.slice(-200));
    if (!up) return;

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    const aiRequests = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    page.on('request', (r) => { if (/\/admin\/ai\/difficulty/.test(r.url())) aiRequests.push(r.url()); });

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.evaluate(() => { try { localStorage.removeItem('yj_workbench_paper_counts_v1'); } catch { /* ignore */ } });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);

    check('总分输入框已移除', (await page.locator('.paper-total-input').count()) === 0, '');
    check('难度配比区域已移除', (await page.locator('.paper-difficulty-box').count()) === 0 && !(await page.getByText('难度配比', { exact: false }).count()), '');
    check('AI 难度评估状态已移除', (await page.locator('.paper-ai-status').count()) === 0 && !(await page.getByText('AI 难度评估', { exact: false }).count()), '');
    check('组卷页不再请求 AI 难度评估接口', aiRequests.length === 0, aiRequests.join(' | '));

    const hd0 = norm(await page.locator('.paper-card-hd').innerText());
    check('页头展示由题量累计的总分', /总分 100 分 · 20 分钟/.test(hd0), hd0);

    const tiles = page.locator('.paper-type-tile');
    check('展示五个题型题量卡（含填空）', (await tiles.count()) === 5, String(await tiles.count()));
    const texts0 = (await tiles.allInnerTexts()).map(norm);
    check(
      '默认各题型固定分值展示正确',
      /5题.*单选 20分.*每题 4 分/.test(texts0[0]) &&
      /5题.*多选 30分.*每题 6 分/.test(texts0[1]) &&
      /10题.*判断 20分.*每题 2 分/.test(texts0[2]) &&
      /0题.*填空 0分.*每题 5 分/.test(texts0[3]) &&
      /2题.*论述 30分.*每题 15 分/.test(texts0[4]),
      texts0.join(' | ')
    );
    const hint0 = norm(await page.locator('.paper-type-hint').innerText());
    check('提示行说明按题型固定分值', /每题分值按题型固定，不随难度或题目变化/.test(hint0) && /单选→多选→判断→填空→论述/.test(hint0), hint0);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-fixed-score-page.png'), fullPage: false });

    await page.getByRole('button', { name: '增加单选题' }).click();
    await page.waitForTimeout(400);
    const hd1 = norm(await page.locator('.paper-card-hd').innerText());
    const texts1 = (await tiles.allInnerTexts()).map(norm);
    check('加一道单选后总分按固定分值累加到 104', /总分 104 分/.test(hd1), hd1);
    check('加题后仅对应题型小计变化，其他题型分值不变', /6题.*单选 24分.*每题 4 分/.test(texts1[0]) && /5题.*多选 30分.*每题 6 分/.test(texts1[1]) && /10题.*判断 20分.*每题 2 分/.test(texts1[2]) && /2题.*论述 30分.*每题 15 分/.test(texts1[4]), texts1.join(' | '));

    await page.locator('.m-card').getByRole('button', { name: /发布试卷/ }).last().click();
    await page.locator('.paper-q-list [data-sort-id]').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    const groupHeads = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('草稿分组头同题型统一分值（无按难度区间）', groupHeads.length > 0 && groupHeads.every((t) => /每题 \d+ 分/.test(t) && !/按难度/.test(t)), groupHeads.join(' | '));
    const draftTags = await page.locator('.paper-q-list .paper-q-meta .kb-tag').allInnerTexts();
    check('草稿题目不展示难度标签', !draftTags.some((t) => ['简单', '中档', '困难'].includes(norm(t))), draftTags.slice(0, 12).join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-fixed-score-draft.png'), fullPage: false });

    await page.reload({ waitUntil: 'load' });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    check('刷新后题量与累计总分保持', /总分 104 分/.test(norm(await page.locator('.paper-card-hd').innerText())) && /6题/.test(norm(await page.locator('.paper-type-tile').first().innerText())), '');
    check('页面无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('UI 测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

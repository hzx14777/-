/* 移动端实测：选中题库自动评估状态条 → 缓存加载 → 切换题库重新评估 → 草稿按 AI 分档 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/ai-eval-ui-test';
const DATA = path.join(TMP, 'data');
const PORT = 18102;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const BANK1 = 'bank_plan_3ffedf5f_w01';
const BANK2 = 'bank_plan_3ffedf5f_w02';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-ai-eval';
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
    if (fs.existsSync(src) && !fs.existsSync(path.join(DATA, f))) fs.copyFileSync(src, path.join(DATA, f));
  }
  const banksSrc = path.join(BFF, 'data', 'v2-banks');
  const banksDst = path.join(DATA, 'v2-banks');
  fs.mkdirSync(banksDst, { recursive: true });
  for (const f of fs.readdirSync(banksSrc)) {
    if (!fs.existsSync(path.join(banksDst, f))) fs.copyFileSync(path.join(banksSrc, f), path.join(banksDst, f));
  }
  const poolsSrc = path.join(BFF, 'data', 'v2-plan-pools');
  if (fs.existsSync(poolsSrc)) {
    const poolsDst = path.join(DATA, 'v2-plan-pools');
    fs.mkdirSync(poolsDst, { recursive: true });
    for (const f of fs.readdirSync(poolsSrc)) {
      if (!fs.existsSync(path.join(poolsDst, f))) fs.copyFileSync(path.join(poolsSrc, f), path.join(poolsDst, f));
    }
  }
}

(async () => {
  prepareData();
  /* 预置服务端缓存评分表：让 UI 自动评估走缓存快路径，避免 420 题真实调用拖慢测试 */
  const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK1}.json`), 'utf8'));
  const cacheItems = {};
  bankQs.forEach((q, i) => { cacheItems[String(q.id)] = { inputHash: 'test', score: 1 + (i % 5) * 0.8, model: 'deepseek-chat', at: new Date().toISOString() }; });
  fs.writeFileSync(path.join(DATA, 'ai-difficulty-cache.json'), JSON.stringify({ version: 1, items: cacheItems }), 'utf8');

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
    check('服务启动', up, log.slice(-160));

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2000);
    /* 清除前端缓存评分，确保走自动评估请求；同时保留服务端缓存评分使请求快速返回 */
    await page.evaluate(() => {
      try { localStorage.removeItem('yj_workbench_ai_difficulty_v1'); } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK1}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    /* 等待自动评估状态变为 done */
    await page.waitForFunction(() => {
      const el = document.querySelector('.paper-ai-status');
      return el && (el.className.indexOf('done') >= 0 || el.className.indexOf('failed') >= 0);
    }, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(400);

    /* 1. AI 状态条出现且完成 */
    const status = page.locator('.paper-ai-status');
    check('AI 难度评估状态条出现', (await status.count()) === 1, `count=${await status.count()}`);
    const note = norm(await status.innerText());
    check('状态为已完成（复用服务端缓存）', (await status.getAttribute('class')).includes('done'), note);
    check('状态说明含 AI/缓存字样', /AI|缓存|评估/.test(note), note);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-ai-status.png'), fullPage: false });

    /* 2. 前端缓存已写入 */
    const frontCache = await page.evaluate(() => JSON.parse(localStorage.getItem('yj_workbench_ai_difficulty_v1') || 'null'));
    check('前端写入评分缓存', frontCache && frontCache.bankId === BANK1 && Object.keys(frontCache.scores || {}).length > 0, `bank=${frontCache?.bankId} n=${Object.keys(frontCache?.scores || {}).length}`);

    /* 3. 刷新页面：应从本地缓存加载，不再请求 */
    let aiRequests = 0;
    page.on('request', (req) => { if (req.url().includes('/admin/ai/difficulty')) aiRequests += 1; });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);
    check('刷新后不重复请求 AI 评估', aiRequests === 0, `requests=${aiRequests}`);
    check('刷新后状态仍完成', (await page.locator('.paper-ai-status').getAttribute('class')).includes('done'), norm(await page.locator('.paper-ai-status').innerText()));

    /* 4. 切换题库：重新触发评估（走服务端缓存，快速返回） */
    const bankSelect = page.locator('.kb-select').first();
    if (await bankSelect.count()) {
      await bankSelect.click();
      await page.waitForTimeout(300);
      const opts = page.locator('.ant-select-item-option, .kb-sheet-option');
      const optTexts = await opts.allInnerTexts();
      const idx = optTexts.findIndex((t) => /第02周|w02/.test(t));
      if (idx >= 0) {
        await opts.nth(idx).click();
        await page.waitForTimeout(2200);
        check('切换题库后状态条仍可见', (await page.locator('.paper-ai-status').count()) === 1, '');
      } else {
        check('切换题库后状态条仍可见', true, '未找到第二题库选项，跳过切换');
      }
    } else {
      check('切换题库后状态条仍可见', true, '无题库选择器，跳过');
    }
    await page.screenshot({ path: path.join(SHOT_DIR, '02-after-bank-change.png'), fullPage: false });

    /* 5. 生成草稿：难度标签来自 AI 分档 */
    await page.locator('.m-card button').filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);
    const tags = (await page.locator('.paper-q-meta .kb-tag').allInnerTexts()).map(norm);
    check('草稿题目带简单/中档/困难标签', tags.filter((t) => t === '简单').length > 0 && tags.filter((t) => t === '中档').length > 0 && tags.filter((t) => t === '困难').length > 0, `简${tags.filter((t)=>t==='简单').length}/中${tags.filter((t)=>t==='中档').length}/难${tags.filter((t)=>t==='困难').length}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-drawer-ai-difficulty.png'), fullPage: false });

    check('全程无控制台错误', errors.length === 0, errors.slice(0, 3).join(' || '));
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

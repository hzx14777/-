/* 离线混合包（dist-app）实测：难度配比 + 按总分赋分 + 离线草稿/发布/刷新记忆 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const BASE = 'http://127.0.0.1:18098';
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-difficulty-ratio';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(DIST, u === '/' ? 'index.html' : u);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
  res.writeHead(200, { 'Content-Type': types[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

(async () => {
  await new Promise((r) => server.listen(18098, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1200);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
        localStorage.removeItem('yj_workbench_difficulty_ratios_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);

    const ratioInputs = page.locator('.paper-difficulty-field input');
    check('离线包无 AI 面板', (await page.locator('.paper-ai-box').count()) === 0, '');
    check('离线包难度配比面板含 9 个输入', (await ratioInputs.count()) === 9, String(await ratioInputs.count()));
    check('离线包默认配比 50/30/20', JSON.stringify(await ratioInputs.evaluateAll((els) => els.map((e) => Number(e.value)))) === JSON.stringify([50,30,20,50,30,20,50,30,20]), '');
    const tiles = page.locator('.paper-type-tile');
    const tileTexts = await tiles.allInnerTexts();
    check('离线包默认按难度赋分（单选3/4/7、论述17）', /简3题×3分/.test(tileTexts[0]) && /难1题×7分/.test(tileTexts[0]) && /每题 17 分/.test(tileTexts[3]), tileTexts.map(norm).join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '07-offline-default.png'), fullPage: false });

    await ratioInputs.nth(0).fill('80');
    await page.waitForTimeout(500);
    check('离线包自动配平 80/12/8', JSON.stringify((await ratioInputs.evaluateAll((els) => els.map((e) => Number(e.value)))).slice(0, 3)) === JSON.stringify([80,12,8]), '');
    const totalInput = page.locator('.paper-total-input');
    await totalInput.click();
    await totalInput.fill('120');
    await totalInput.press('Enter');
    await page.waitForTimeout(550);
    check('离线包总分 120 生效', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    check('离线包论述每题 20 分', /每题 20 分/.test((await tiles.allInnerTexts())[3]), '');

    const cardButtons = page.locator('.m-card button');
    await cardButtons.filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const title = norm(await page.locator('.paper-drawer-title').innerText());
    check('离线草稿 22 题 / 120 分', /共 22 题 · 120 分/.test(title), title);
    const tags = (await page.locator('.paper-q-meta .kb-tag').allInnerTexts()).map(norm);
    check('离线草稿带难度标签', tags.includes('简单') && tags.includes('中档') && tags.includes('困难'), `简${tags.filter((t)=>t==='简单').length}/中${tags.filter((t)=>t==='中档').length}/难${tags.filter((t)=>t==='困难').length}`);
    check('离线草稿分值合计 120', tags.filter((t) => /^\d+ 分$/.test(t)).reduce((s, t) => s + Number(t.split(' ')[0]), 0) === 120, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '08-offline-drawer.png'), fullPage: false });
    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(900);
    check('离线发布成功 120 分', /共 22 题 \/ 120 分/.test(norm(await page.locator('.paper-published-tip').innerText())), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '09-offline-published.png'), fullPage: false });

    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);
    check('离线刷新后总分 120 与配比 80/12/8 保持', (await page.locator('.paper-total-input').inputValue()) === '120' && JSON.stringify((await page.locator('.paper-difficulty-field input').evaluateAll((els) => els.map((e) => Number(e.value)))).slice(0, 3)) === JSON.stringify([80,12,8]), '');
    const realErrors = errors.filter((t) => !/8\.134\.60\.240|CORS policy|ERR_FAILED|Failed to load resource|net::ERR/.test(t));
    check('离线无功能性控制台错误（忽略在线探测噪声）', realErrors.length === 0, realErrors.slice(0, 3).join(' || ') || `all=${errors.length}`);
  } catch (e) {
    check('离线测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

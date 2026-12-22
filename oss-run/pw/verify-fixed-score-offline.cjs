/* 离线混合包（dist-app）实测：组卷页按题型固定分值统计，无总分输入/难度配比/AI 展示 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const BASE = 'http://127.0.0.1:18102';
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-fixed-score-offline';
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
  await new Promise((r) => server.listen(18102, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|api\/v1/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1500);
    await page.evaluate(() => { try { localStorage.removeItem('yj_workbench_paper_counts_v1'); } catch { /* ignore */ } });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);

    check('离线包总分输入框已移除', (await page.locator('.paper-total-input').count()) === 0, '');
    check('离线包难度配比与 AI 状态已移除', (await page.locator('.paper-difficulty-box').count()) === 0 && (await page.locator('.paper-ai-status').count()) === 0, '');
    const hd0 = norm(await page.locator('.paper-card-hd').innerText());
    check('离线包页头展示固定分值累计总分', /总分 100 分 · 20 分钟/.test(hd0), hd0);

    const tiles = page.locator('.paper-type-tile');
    const texts0 = (await tiles.allInnerTexts()).map(norm);
    check('离线包展示五个题型固定分值', texts0.length === 5 && /每题 4 分/.test(texts0[0]) && /每题 6 分/.test(texts0[1]) && /每题 2 分/.test(texts0[2]) && /每题 5 分/.test(texts0[3]) && /每题 15 分/.test(texts0[4]), texts0.join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-offline-fixed-score.png'), fullPage: false });

    await page.getByRole('button', { name: '增加单选题' }).click();
    await page.waitForTimeout(300);
    check('离线包加题后总分按固定分值累加', /总分 104 分/.test(norm(await page.locator('.paper-card-hd').innerText())), '');

    await page.locator('.m-card').getByRole('button', { name: /发布试卷/ }).last().click();
    await page.locator('.paper-q-list [data-sort-id]').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(250);
    const groupHeads = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('离线包草稿分组头同题型统一分值', groupHeads.length > 0 && groupHeads.every((t) => /每题 \d+ 分/.test(t) && !/按难度/.test(t)), groupHeads.join(' | '));

    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(700);
    check('离线包发布成功', await page.getByText('试卷已发布', { exact: false }).count() > 0, '');
    check('离线包页面无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('离线 UI 测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

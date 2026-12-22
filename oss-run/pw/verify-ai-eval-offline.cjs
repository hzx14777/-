/* 离线混合包（dist-app）实测：AI 评估状态条（本地估算）→ 草稿按估算分档 → 刷新缓存 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const BASE = 'http://127.0.0.1:18103';
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-ai-eval';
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
  await new Promise((r) => server.listen(18103, '127.0.0.1', r));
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
        localStorage.removeItem('yj_workbench_ai_difficulty_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForFunction(() => {
      const el = document.querySelector('.paper-ai-status');
      return el && (el.className.indexOf('done') >= 0 || el.className.indexOf('failed') >= 0);
    }, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(400);

    const status = page.locator('.paper-ai-status');
    check('离线状态条出现', (await status.count()) === 1, `count=${await status.count()}`);
    const note = norm(await status.innerText());
    check('离线状态为完成', (await status.getAttribute('class')).includes('done'), note);
    const frontCache = await page.evaluate(() => JSON.parse(localStorage.getItem('yj_workbench_ai_difficulty_v1') || 'null'));
    check('离线写入评分缓存', frontCache && Object.keys(frontCache.scores || {}).length > 0, `n=${Object.keys(frontCache?.scores || {}).length}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-offline-status.png'), fullPage: false });

    /* 草稿按离线估算分档 */
    await page.locator('.m-card button').filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);
    const tags = (await page.locator('.paper-q-meta .kb-tag').allInnerTexts()).map(norm);
    check('离线草稿带难度标签', tags.filter((t) => t === '简单').length > 0 && tags.filter((t) => t === '中档').length > 0, `简${tags.filter((t)=>t==='简单').length}/中${tags.filter((t)=>t==='中档').length}/难${tags.filter((t)=>t==='困难').length}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-offline-drawer.png'), fullPage: false });

    /* 离线模式会先探测在线登录（CORS 噪声），过滤后断言功能性错误为 0 */
    const realErrors = errors.filter((e) => !/CORS|Failed to load resource|ERR_FAILED|8\.134\.60\.240/.test(e));
    check('全程无功能性控制台错误', realErrors.length === 0, realErrors.slice(0, 3).join(' || '));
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

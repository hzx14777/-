/* 验证：混合包（dist-app）教师端「完整榜单」按所点场次精确跳转（离线数据引擎） */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18123;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-leaderboard-exam';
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
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|api\/v1|CORS/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(700);
    await page.locator('input').nth(0).fill('T1001');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2000);
    check('混合包教师登录进入全班学情', /\/teacher-overview$/.test(new URL(page.url()).pathname), page.url());

    /* 默认榜单落在 5 人场；改点 3 人场（第02周）验证按 examId 精确进入 */
    const card3 = page.locator('section.m-card').filter({ hasText: '网络通信基础' }).filter({ hasText: '3人参考' }).first();
    await card3.waitFor({ timeout: 15000 });
    await card3.locator('button').first().click();
    await page.waitForTimeout(500);
    await card3.locator('button').filter({ hasText: '完整榜单' }).click();
    await page.waitForURL(/\/leaderboard\?examId=ex_real_086b0a4e/, { timeout: 8000 });
    await page.waitForTimeout(1300);
    const pill = norm(await page.locator('.lb-count-pill').innerText());
    const hero = norm(await page.locator('.lb-hero').innerText());
    check('混合包：点 3 人场卡片进入 3 人榜（URL 带 examId）', /examId=ex_real_086b0a4e/.test(page.url()) && pill === '3 人已交卷', `${pill} | ${page.url()}`);
    check('混合包：榜首为李明轩 91 分', /李明轩/.test(hero) && /91/.test(hero), hero.slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-offline-3people.png'), fullPage: false });

    /* 切换抽屉也应按场次切换并同步 URL */
    await page.locator('.lb-exam-trigger').click();
    await page.locator('.lb-sheet-list').waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    const opts = page.locator('.lb-sheet-list .lb-opt');
    const sheetText = norm(await page.locator('.lb-sheet-list').innerText());
    check('混合包：切换列表显示各场已交卷人数', /5 人已交卷/.test(sheetText) && /3 人已交卷/.test(sheetText), sheetText.slice(0, 120));
    await opts.filter({ hasText: '法律与授权边界' }).filter({ hasText: '5 人已交卷' }).first().click();
    await page.waitForURL(/examId=ex_real_f13b90bf/, { timeout: 8000 });
    await page.waitForTimeout(1300);
    const pill2 = norm(await page.locator('.lb-count-pill').innerText());
    check('混合包：抽屉切换后进入 5 人场榜单', pill2 === '5 人已交卷', pill2);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-offline-switched-5people.png'), fullPage: false });

    check('混合包：页面无 JS 运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('脚本执行未抛异常', false, String(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
  process.exit(failed.length ? 1 : 0);
})();

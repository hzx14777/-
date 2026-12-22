/* 验证：教师端「完整榜单」精确跳转到所点考试的排行榜（Web dist + 本地隔离 BFF）
 * 场景：存在多场同名考试，默认榜单落在 1 人场；点击 5 人场卡片必须进入 5 人榜，而不是默认场。
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/leaderboard-exam-test';
const DATA = path.join(TMP, 'data');
const PORT = 18096;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-leaderboard-exam';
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
  const banksSrc = path.join(BFF, 'data', 'v2-banks');
  const banksDst = path.join(DATA, 'v2-banks');
  fs.mkdirSync(banksDst, { recursive: true });
  for (const f of fs.readdirSync(banksSrc)) fs.copyFileSync(path.join(banksSrc, f), path.join(banksDst, f));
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
        const r = await fetch(`http://127.0.0.1:${PORT}/yj/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('本地隔离服务启动', up, log.slice(-200));
    if (!up) throw new Error('server not up');

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(800);
    await page.locator('input').nth(0).fill('T1001');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2200);
    check('教师登录进入全班学情', /\/teacher-overview$/.test(new URL(page.url()).pathname), page.url());

    const card5 = page.locator('section.m-card').filter({ hasText: '第01周 Web安全周考（法律与授权边界）' }).filter({ hasText: '5人参考' }).first();
    await card5.waitFor({ timeout: 15000 });
    check('学情列表存在 5 人参考场次', (await card5.count()) === 1);
    await card5.locator('button').first().click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-teacher-overview-expanded.png'), fullPage: false });
    await card5.locator('button').filter({ hasText: '完整榜单' }).click();
    await page.waitForURL(/\/leaderboard\?examId=ex_real_f13b90bf/, { timeout: 8000 });
    await page.waitForTimeout(1400);
    check('点击「完整榜单」URL 带入对应 examId', /examId=ex_real_f13b90bf/.test(page.url()), page.url());

    const pill = norm(await page.locator('.lb-count-pill').innerText());
    const heroText = norm(await page.locator('.lb-hero').innerText());
    const listText = norm(await page.locator('.lb-body').innerText());
    check('榜单显示 5 人已交卷（非默认 1 人场）', pill === '5 人已交卷', pill);
    check('榜首为 5 人场第一名李明轩 94 分', /李明轩/.test(heroText) && /94/.test(heroText), heroText.slice(0, 120));
    check(' 本场概况参考人数为 5、最高分 94', /参考人数/.test(listText) && /\b5\b/.test(listText) && /94/.test(listText), listText.slice(-100));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-leaderboard-5people.png'), fullPage: false });

    /* 切换考试抽屉：同名场次用已交卷人数与截止时间区分 */
    await page.locator('.lb-exam-trigger').click();
    await page.locator('.lb-sheet-list').waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    const opts = page.locator('.lb-sheet-list .lb-opt');
    const optCount = await opts.count();
    const sheetText = norm(await page.locator('.lb-sheet-list').innerText());
    check('切换列表展示每场已交卷人数', optCount >= 5 && /5 人已交卷/.test(sheetText) && /1 人已交卷/.test(sheetText), `opts=${optCount}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-exam-picker.png'), fullPage: false });

    const opt3 = opts.filter({ hasText: '网络通信基础' }).first();
    await opt3.click();
    await page.waitForURL(/examId=ex_real_086b0a4e/, { timeout: 8000 });
    await page.waitForTimeout(1400);
    const pill2 = norm(await page.locator('.lb-count-pill').innerText());
    const hero2 = norm(await page.locator('.lb-hero').innerText());
    check('抽屉切换场次后榜单变为 3 人场且 URL 同步', pill2 === '3 人已交卷' && /91/.test(hero2), `${pill2} | ${hero2.slice(0, 80)}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-switched-exam.png'), fullPage: false });

    /* 刷新后仍停留在切换后的场次 */
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1600);
    const pill3 = norm(await page.locator('.lb-count-pill').innerText());
    check('刷新后仍停留在所切场次（3 人场）', pill3 === '3 人已交卷', pill3);

    check('页面无 JS 运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('脚本执行未抛异常', false, String(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
  } finally {
    await browser.close().catch(() => {});
    server.kill();
    await new Promise((r) => setTimeout(r, 300));
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
  process.exit(failed.length ? 1 : 0);
})();

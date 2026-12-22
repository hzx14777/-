/*
 * 学生端首页 · 周考轮播验收（dist-app + 本地模拟 BFF）
 *
 * 验证：管理员发放的多场考试（大厅 /api/v1/hall 中已发布且标题去重后）全部出现在首页蓝色主卡轮播中，
 * 可左右滑动/点击圆点切换，进度计数与当前卡片同步，卡片按钮跳转正确。
 *
 * 用法：node pw/verify-hall-exam-carousel.cjs
 * 环境变量：HALL_BFF（默认 http://127.0.0.1:18099）、HALL_PASS（默认 123456）
 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18125;
const BASE = `http://127.0.0.1:${PORT}`;
const BFF = process.env.HALL_BFF || 'http://127.0.0.1:18099';
const PASS = process.env.HALL_PASS || '123456';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-hall-carousel';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const ROUTE_RE = new RegExp('http://8[.]134[.]60[.]240/yjapi/.*');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon'
};
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(DIST, u === '/' ? 'index.html' : u);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
  res.writeHead(200, {
    'Content-Type': types[path.extname(f).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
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
    const login = await (
      await fetch(BFF + '/api/v1/auth/password/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '2023011', password: PASS })
      })
    ).json();
    if (login.code !== 'OK') throw new Error('测试登录失败: ' + login.code + ' ' + login.message);
    const tok = login.data.accessToken;
    const hall = await (await fetch(BFF + '/api/v1/hall', { headers: { Authorization: 'Bearer ' + tok } })).json();
    const hallExams = (hall.data && hall.data.exams) || [];
    /* 期望：按标题去重（优先保留有进行中答卷的场次），与页面轮播逻辑一致 */
    const ordered = [...hallExams].sort(
      (a, b) => Number(!!b.ongoingAttemptId) - Number(!!a.ongoingAttemptId)
    );
    const seen = new Set();
    const expectTitles = [];
    const expectIds = [];
    ordered.forEach((e) => {
      const k = String(e.title || '').trim();
      if (!k || seen.has(k)) return;
      seen.add(k);
      expectTitles.push(e.title);
      expectIds.push(e.id);
    });
    check('大厅接口返回已发布考试（去重后 >= 2 场）', expectTitles.length >= 2, `${expectTitles.length} 场: ${expectTitles.join(' / ')}`);

    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await ctx.route(ROUTE_RE, async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname.includes('/sync/stream')) return route.abort();
      const target = BFF + u.pathname.replace(/^\/yjapi/, '') + u.search;
      const headers = { ...req.headers() };
      delete headers.host;
      delete headers['content-length'];
      try {
        const resp = await fetch(target, {
          method: req.method(),
          headers,
          body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData()
        });
        const buf = Buffer.from(await resp.arrayBuffer());
        const out = {};
        resp.headers.forEach((v, k) => {
          if (!/^(transfer-encoding|content-encoding|content-length|connection)$/i.test(k)) out[k] = v;
        });
        await route.fulfill({ status: resp.status, headers: out, body: buf });
      } catch (e) {
        await route.fulfill({
          status: 502,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: 'PROXY_ERR', message: String(e) })
        });
      }
    });

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(700);
    await page.locator('input').nth(0).fill('2023011');
    await page.locator('input[type=password]').fill(PASS);
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2600);

    const track = page.locator('.zm-hero-track');
    await track.waitFor({ timeout: 15000 });
    const slides = page.locator('.zm-hero-track > .zm-hero');
    const slideCount = await slides.count();
    const titles = [];
    for (let i = 0; i < slideCount; i += 1) {
      titles.push(norm(await slides.nth(i).locator('.hm-hero-title').innerText()));
    }
    check(
      '首页轮播展示全部去重后的考试（不再只显示 1 场）',
      slideCount === expectTitles.length && expectTitles.every((t) => titles.includes(t)),
      `页面 ${slideCount} 场：${titles.join(' / ')}`
    );
    check(
      '第一张卡片为最新场次且含完整信息（题量/分数/时长/按钮）',
      slideCount > 0 &&
        (await slides.nth(0).innerText()).includes(expectTitles[0]) &&
        /\d+\s*题/.test(norm(await slides.nth(0).innerText())) &&
        /\d+\s*分/.test(norm(await slides.nth(0).innerText())) &&
        /\d+\s*分钟/.test(norm(await slides.nth(0).innerText())) &&
        /查看考试详情|继续考试/.test(norm(await slides.nth(0).innerText())),
      norm(await slides.nth(0).innerText()).slice(0, 100)
    );

    const dots = page.locator('.zm-hero-dot');
    const dotCount = await dots.count();
    check('圆点数量与考试场次一致', dotCount === slideCount && dotCount >= 2, `dots=${dotCount}`);
    check('初始计数为 1 / N', norm(await page.locator('.zm-hero-count').innerText()).startsWith(`1 / ${slideCount}`), norm(await page.locator('.zm-hero-count').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-hall-carousel.png'), fullPage: false });

    /* 模拟左右滑动：横向滚动首屏轨道，滚动吸附后当前圆点/计数应切到第 2 场 */
    await track.evaluate((el) => {
      const second = el.children[1];
      el.scrollTo({ left: second.offsetLeft, behavior: 'auto' });
    });
    await page.waitForTimeout(700);
    const countAfterSwipe = norm(await page.locator('.zm-hero-count').innerText());
    check(
      '横向滑动后切到第 2 场（计数与高亮圆点同步）',
      countAfterSwipe.startsWith(`2 / ${slideCount}`) &&
        (await dots.nth(1).getAttribute('aria-selected')) === 'true' &&
        (await dots.nth(0).getAttribute('aria-selected')) === 'false',
      countAfterSwipe
    );
    const scrollLeft = await track.evaluate((el) => el.scrollLeft);
    check('滑动后轨道实际滚动到第 2 张卡片位置', scrollLeft > 100, `scrollLeft=${scrollLeft}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-second-slide.png'), fullPage: false });

    /* 点击最后一个圆点：滚动到最后一场，按钮点击应跳到对应考试详情 */
    const lastIdx = slideCount - 1;
    await dots.nth(lastIdx).click();
    await page.waitForTimeout(800);
    check(
      '点击圆点可直达最后一场',
      norm(await page.locator('.zm-hero-count').innerText()).startsWith(`${slideCount} / ${slideCount}`) &&
        (await track.evaluate((el) => Math.round(el.scrollLeft))) > 100,
      norm(await page.locator('.zm-hero-count').innerText())
    );
    await slides.nth(lastIdx).locator('.zm-hero-btn').click();
    await page.waitForTimeout(1200);
    const dest = new URL(page.url()).pathname;
    const expectDest = expectIds[lastIdx];
    check('点击卡片按钮跳转到对应考试详情/答题页', new RegExp(`/(exam|answer)/${expectDest}$`).test(dest), dest);

    check(
      '无功能性控制台错误',
      errors.filter((e) => !/Failed to load resource|net::ERR|sync/i.test(e)).length === 0,
      errors.slice(0, 2).join(' | ') || 'ok'
    );
  } catch (e) {
    check('首页周考轮播验收执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

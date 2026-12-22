/*
 * 混合包反馈问题联通验收（dist-app + 本地模拟 BFF）
 *
 * 用 Playwright 拦截 App 壳发往在线 BFF 的请求并转发到本地隔离实例（模拟线上 http://8.134.60.240/yjapi）：
 * 1. 学生端「反馈问题」提交 → 管理员端「反馈问题」收到（张予安 / 学生）
 * 2. 教师端「反馈问题」提交 → 归属真实教师（陈立群 / 教师，而非服务账号 ai_tutor）
 * 3. 管理员端回复教师反馈 + 标记已读 → 教师端「我的反馈」看到回复
 * 4. 界面文案全部为「反馈问题」，无「联系客服 / 客服消息」残留
 *
 * 前置：本地 BFF 测试实例监听 18099（YJ_DATA_DIR 指向隔离数据、YJ_APP_ALLOW_INSECURE_HTTP=1）。
 * 用法：node pw/verify-feedback-hybrid.cjs
 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18121;
const BASE = `http://127.0.0.1:${PORT}`;
const BFF = process.env.FB_BFF || 'http://127.0.0.1:18099';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-feedback-hybrid';
fs.mkdirSync(SHOT_DIR, { recursive: true });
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
    const onlineSeen = [];
    page.on('console', (m) => {
      if (m.type() === 'error' && !/favicon|net::ERR_|CORS/i.test(m.text())) errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    /* 把 App 发往在线 BFF 的请求转发到本地隔离实例（SSE 长连接直接中断，由界面兜底轮询/主动刷新） */
    await ctx.route(/http:\/\/8\.134\.60\.240\/yjapi\/.*/, async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname.includes('/sync/stream')) return route.abort();
      const target = BFF + u.pathname.replace(/^\/yjapi/, '') + u.search;
      const headers = { ...req.headers(), 'x-forwarded-proto': 'https' };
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
        if (/\/api\/v1\/v2\/(admin\/)?feedback/.test(u.pathname)) {
          onlineSeen.push({ method: req.method(), path: u.pathname, actor: req.headers()['x-yj-actor'] ? 'yes' : 'no', status: resp.status });
        }
        await route.fulfill({ status: resp.status, headers: out, body: buf });
      } catch (e) {
        await route.fulfill({ status: 502, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'PROXY_ERR', message: String(e) }) });
      }
    });

    const login = async (account) => {
      await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(700);
      await page.locator('input').nth(0).fill(account);
      await page.locator('input[type=password]').fill('123456');
      await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
      await page.waitForTimeout(2200);
    };
    const logout = async () => {
      await page.goto(BASE + '/me', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(900);
      await page.getByRole('button', { name: /退出登录/ }).click();
      const modal = page.locator('.ant-modal-confirm');
      await modal.waitFor({ timeout: 5000 });
      await modal.locator('button').filter({ hasText: /退出登录/ }).click();
      await page.waitForURL(/\/login/, { timeout: 8000 });
      await page.waitForTimeout(600);
    };
    const submitFeedback = async (selector, chip, text) => {
      await page.locator(selector).click();
      await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
      await page.waitForTimeout(500);
      await page.locator('.support-drawer .support-chip').filter({ hasText: chip }).click();
      await page.locator('.support-drawer .support-textarea').fill(text);
      await page.locator('.support-drawer .support-submit').click();
      await page.waitForTimeout(1300);
    };

    /* ========== 1. 学生端 ========== */
    await login('2023011');
    check('学生登录进入题库首页', /\/hall$/.test(new URL(page.url()).pathname), page.url());
    const stuBtn = page.locator('.zm-top .support-btn');
    check('学生端入口文案为「反馈问题」', (await stuBtn.count()) === 1 && /^反馈问题(\s*\d+\+?)?$/.test(norm(await stuBtn.innerText())), norm(await stuBtn.innerText()));
    await stuBtn.click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    const stuTitle = norm(await page.locator('.support-drawer .ant-drawer-title').innerText());
    check('学生端抽屉标题为「反馈问题」', stuTitle === '反馈问题', stuTitle);
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(400);
    await submitFeedback('.zm-top .support-btn', '账号登录', '学生端反馈：考试中途页面卡住（混合包联通验收）');
    const stuMine = norm(await page.locator('.support-drawer .support-list').innerText());
    check('学生提交反馈成功显示在「我的反馈」', /学生端反馈：考试中途页面卡住/.test(stuMine) && /待管理员处理/.test(stuMine), stuMine.slice(0, 80));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-student-feedback.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(300);
    await logout();

    /* ========== 2. 教师端 ========== */
    await login('T1001');
    check('教师登录进入学情首页', /\/teacher-overview$/.test(new URL(page.url()).pathname), page.url());
    const teaBtn = page.locator('.kb-topbar .support-btn');
    check('教师端入口已移到顶部标题栏右上角，学情卡内无入口', (await page.locator('.kb-me-hero .support-btn').count()) === 0 && (await teaBtn.count()) === 1, 'topbar=' + (await teaBtn.count()));
    const teaHeader = await page.locator('.kb-topbar').evaluate((el) => {
      const box = (x) => x.getBoundingClientRect().toJSON();
      return { header: box(el), btn: box(el.querySelector('.support-btn')), title: box(el.querySelector('.m-title')) };
    });
    const teaTitleCx = teaHeader.title.x + teaHeader.title.width / 2;
    const headerCx = teaHeader.header.x + teaHeader.header.width / 2;
    check(
      '教师端入口贴标题栏右侧、标题保持居中且互不重叠',
      teaHeader.btn.x + teaHeader.btn.width > teaHeader.header.x + teaHeader.header.width - 24 &&
        teaHeader.title.x + teaHeader.title.width < teaHeader.btn.x &&
        Math.abs(teaTitleCx - headerCx) <= 2,
      `headerCx=${headerCx.toFixed(1)} titleCx=${teaTitleCx.toFixed(1)} btnX=${teaHeader.btn.x.toFixed(1)} titleRight=${(teaHeader.title.x + teaHeader.title.width).toFixed(1)} btnW=${teaHeader.btn.width.toFixed(1)}`
    );
    check('教师端入口文案为「反馈问题」', /^反馈问题(\s*\d+\+?)?$/.test(norm(await teaBtn.innerText())), norm(await teaBtn.innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02a-teacher-entry-position.png'), fullPage: false });
    await submitFeedback('.kb-topbar .support-btn', '题库/试卷问题', '教师端反馈：题库里有一道题答案有误（混合包联通验收）');
    const teaMine = norm(await page.locator('.support-drawer .support-list').innerText());
    check('教师提交反馈成功显示在「我的反馈」', /教师端反馈：题库里有一道题答案有误/.test(teaMine) && /待管理员处理/.test(teaMine), teaMine.slice(0, 80));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-teacher-feedback.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(300);
    await logout();

    /* ========== 3. 管理员端 ========== */
    await login('admin');
    await page.waitForTimeout(900);
    check('管理员登录进入发布首页', /\/publish$/.test(new URL(page.url()).pathname), page.url());
    const admBtn = page.locator('.zm-top .support-btn.admin');
    check('管理员端入口文案为「反馈问题」', (await admBtn.count()) === 1 && /^反馈问题(\s*\d+\+?)?$/.test(norm(await admBtn.innerText())), norm(await admBtn.innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-admin-badge.png'), fullPage: false });
    await admBtn.click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(1200);
    const admTitle = norm(await page.locator('.support-drawer .ant-drawer-title').innerText());
    check('管理员端抽屉标题为「反馈问题」', admTitle === '反馈问题', admTitle);
    const inbox = norm(await page.locator('.support-drawer .support-list').innerText());
    check('管理员端收到学生反馈（张予安/学生）', /张予安/.test(inbox) && /学生端反馈：考试中途页面卡住/.test(inbox), inbox.slice(0, 90));
    check('管理员端收到教师反馈且归属真实教师（陈立群/教师）', /陈立群/.test(inbox) && /教师端反馈：题库里有一道题答案有误/.test(inbox) && !/AI教学助手/.test(inbox), inbox.slice(0, 160));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-admin-inbox-both.png'), fullPage: false });

    /* 回复教师反馈（按正文定位卡片） */
    const teaCard = page.locator('.support-drawer .support-item').filter({ hasText: '教师端反馈：题库里有一道题答案有误' }).first();
    await teaCard.locator('.support-mini-btn.pri').click();
    await page.locator('.support-drawer .support-reply-box .support-textarea').fill('已核实并修正该题答案，感谢反馈（混合包联通验收）');
    await page.locator('.support-drawer .support-reply-box .support-submit').click();
    await page.waitForTimeout(1300);
    const repliedCard = norm(await page.locator('.support-drawer .support-item').filter({ hasText: '教师端反馈：题库里有一道题答案有误' }).first().innerText());
    check('管理员回复教师反馈成功', /已核实并修正该题答案/.test(repliedCard) && /已回复/.test(repliedCard), repliedCard.slice(0, 100));

    /* 标记学生反馈已读 */
    const stuCard = page.locator('.support-drawer .support-item').filter({ hasText: '学生端反馈：考试中途页面卡住' }).first();
    if ((await stuCard.locator('.support-mini-btn').filter({ hasText: '标为已读' }).count()) > 0) {
      await stuCard.locator('.support-mini-btn').filter({ hasText: '标为已读' }).click();
      await page.waitForTimeout(900);
    }
    const afterRead = norm(await page.locator('.support-drawer .support-item').filter({ hasText: '学生端反馈：考试中途页面卡住' }).first().innerText());
    check('管理员标记学生反馈已读', !/未读/.test(afterRead), afterRead.slice(0, 80));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-admin-replied.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(300);
    await logout();

    /* ========== 4. 教师端看到管理员回复 ========== */
    await login('T1001');
    const teaBadge = await page.locator('.kb-topbar .support-btn .support-badge').innerText().catch(() => '');
    check('教师端入口显示未读回复红点 1', teaBadge === '1', teaBadge);
    await page.locator('.kb-topbar .support-btn').click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(1000);
    const teaReply = norm(await page.locator('.support-drawer .support-list').innerText());
    check('教师看到管理员回复且状态为已回复', /管理员已回复/.test(teaReply) && /管理员回复/.test(teaReply) && /已核实并修正该题答案/.test(teaReply), teaReply.slice(0, 110));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-teacher-sees-reply.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(300);

    check('反馈在线请求均携带 X-YJ-Actor 身份头', onlineSeen.filter((x) => x.path.includes('/feedback')).every((x) => x.actor === 'yes'), JSON.stringify(onlineSeen.slice(0, 4)));
    check('无功能性控制台错误', errors.filter((e) => !/Failed to load resource|net::ERR|WebSocket|sync/i.test(e)).length === 0, errors.slice(0, 3).join(' | ') || 'ok');
  } catch (e) {
    check('混合包测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

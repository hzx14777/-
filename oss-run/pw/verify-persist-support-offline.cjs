/* 离线混合包验收：退出后台重开保持登录 + 学生/教师反馈问题 → 管理员端首页反馈问题接收与回复 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18120;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-persist-support-offline';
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

    const login = async (account) => {
      await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(700);
      await page.locator('input').nth(0).fill(account);
      await page.locator('input[type=password]').fill('123456');
      await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
      await page.waitForTimeout(1600);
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
    const simulateAppRestart = async () => {
      /* 模拟 App 退后台被系统回收后重新打开：WebView 的 sessionStorage 清空，仅 localStorage 留存 */
      await page.evaluate(() => sessionStorage.clear());
      await page.reload({ waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(1300);
    };

    /* ========== 1. 学生登录 → 反馈问题提交 → 重启保持登录 ========== */
    await login('2023011');
    check('学生登录后进入题库首页', /\/hall$/.test(new URL(page.url()).pathname), page.url());
    const stuBtn = page.locator('.zm-top .support-btn');
    check('学生端首页右上角有「反馈问题」按钮', (await stuBtn.count()) === 1 && /反馈问题/.test(norm(await stuBtn.innerText())), norm(await stuBtn.innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-student-home-support.png'), fullPage: false });

    await stuBtn.click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(500);
    await page.locator('.support-drawer .support-chip').filter({ hasText: '账号登录' }).click();
    await page.locator('.support-drawer .support-textarea').fill('登录后退到后台再点进来需要重新登录，请尽快修复');
    await page.locator('.support-drawer .support-submit').click();
    await page.waitForTimeout(900);
    const myItems = page.locator('.support-drawer .support-item.mine');
    const myText = norm(await page.locator('.support-drawer .support-list').innerText());
    check('学生提交反馈成功并出现在我的反馈', (await myItems.count()) === 1 && /登录后退到后台再点进来需要重新登录/.test(myText) && /待管理员处理/.test(myText), myText.slice(0, 80));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-student-feedback-submitted.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(400);

    await simulateAppRestart();
    const persistStu = await page.evaluate(() => ({
      path: location.pathname,
      access: localStorage.getItem('yj_offline_access'),
      user: localStorage.getItem('yj_offline_user') || ''
    }));
    check('学生退后台重开仍进入原账号（不跳登录页）', persistStu.path === '/hall' && persistStu.access === 'offline_u_stu_1' && /张予安/.test(persistStu.user) && (await page.locator('.zm-top .support-btn').count()) === 1, JSON.stringify({ ...persistStu, user: persistStu.user.slice(0, 40) }));
    await page.locator('.zm-top .support-btn').click();
    await page.waitForTimeout(500);
    const afterRestartMine = norm(await page.locator('.support-drawer .support-list').innerText());
    check('重开后本人反馈记录仍在', /登录后退到后台再点进来需要重新登录/.test(afterRestartMine), afterRestartMine.slice(0, 60));
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(300);

    await logout();

    /* ========== 2. 管理员登录 → 首页收到反馈问题并回复 ========== */
    await login('admin');
    check('管理员登录进入发布首页', /\/publish$/.test(new URL(page.url()).pathname), page.url());
    const adminBtn = page.locator('.zm-top .support-btn.admin');
    await page.waitForTimeout(600);
    const adminBadge = await adminBtn.locator('.support-badge').innerText().catch(() => '');
    check('管理员首页右上角「反馈问题」显示未读红点 1', (await adminBtn.count()) === 1 && adminBadge === '1', adminBadge);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-admin-inbox-badge.png'), fullPage: false });

    await adminBtn.click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(700);
    const inboxText = norm(await page.locator('.support-drawer .support-list').innerText());
    check('管理员反馈问题收到学生反馈', /张予安/.test(inboxText) && /学生/.test(inboxText) && /账号登录/.test(inboxText) && /登录后退到后台再点进来需要重新登录/.test(inboxText), inboxText.slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-admin-inbox-student.png'), fullPage: false });

    const firstItem = page.locator('.support-drawer .support-item').first();
    await firstItem.locator('.support-mini-btn.pri').click();
    await page.locator('.support-reply-box .support-textarea').fill('已收到，最新版本已修复退出后台需重新登录的问题，请更新后重试。');
    await page.locator('.support-reply-box .support-submit').click();
    await page.waitForTimeout(1000);
    const repliedText = norm(await page.locator('.support-drawer .support-item').first().innerText());
    check('管理员回复成功并标记已回复', /已收到，最新版本已修复/.test(repliedText) && /我的回复/.test(repliedText) && /已回复/.test(repliedText), repliedText.slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-admin-replied.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(400);

    await logout();

    /* ========== 3. 教师登录 → 反馈问题提交 → 重启保持登录 ========== */
    await login('T1001');
    check('教师登录进入学情首页', /\/teacher-overview$/.test(new URL(page.url()).pathname), page.url());
    const teaBtn = page.locator('.kb-me-hero .support-btn');
    check('教师端首页右上角有「反馈问题」按钮', (await teaBtn.count()) === 1 && /反馈问题/.test(norm(await teaBtn.innerText())), norm(await teaBtn.innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-teacher-home-support.png'), fullPage: false });

    await teaBtn.click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(500);
    await page.locator('.support-drawer .support-chip').filter({ hasText: '功能建议' }).click();
    await page.locator('.support-drawer .support-textarea').fill('题库预览加载较慢，希望优化一下体验');
    await page.locator('.support-drawer .support-submit').click();
    await page.waitForTimeout(900);
    const teaMine = norm(await page.locator('.support-drawer .support-list').innerText());
    check('教师提交反馈成功', /题库预览加载较慢/.test(teaMine) && /待管理员处理/.test(teaMine), teaMine.slice(0, 80));
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(400);

    await simulateAppRestart();
    const persistTea = await page.evaluate(() => ({
      path: location.pathname,
      access: localStorage.getItem('yj_offline_access'),
      user: localStorage.getItem('yj_offline_user') || ''
    }));
    check('教师退后台重开仍进入原账号（不跳登录页）', persistTea.path === '/teacher-overview' && persistTea.access === 'offline_u_teacher_1' && /陈立群/.test(persistTea.user) && (await page.locator('.kb-me-hero .support-btn').count()) === 1, JSON.stringify({ ...persistTea, user: persistTea.user.slice(0, 40) }));
    await logout();

    /* ========== 4. 学生查看管理员回复；管理员再次登录看到教师反馈 ========== */
    await login('2023011');
    await page.locator('.zm-top .support-btn').click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(800);
    const replySeen = norm(await page.locator('.support-drawer .support-list').innerText());
    check('学生看到管理员回复且状态为已回复', /管理员已回复/.test(replySeen) && /管理员回复/.test(replySeen) && /最新版本已修复退出后台需重新登录/.test(replySeen), replySeen.slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '07-student-sees-reply.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await login('admin');
    await page.waitForTimeout(700);
    const badge2 = await page.locator('.zm-top .support-btn.admin .support-badge').innerText().catch(() => '');
    await page.locator('.zm-top .support-btn.admin').click();
    await page.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await page.waitForTimeout(700);
    const allInbox = norm(await page.locator('.support-drawer .support-list').innerText());
    check('管理员再次进入看到学生已回复 + 教师新反馈（未读 1）', badge2 === '1' && /张予安/.test(allInbox) && /陈立群/.test(allInbox) && /教师/.test(allInbox) && /题库预览加载较慢/.test(allInbox), `badge=${badge2}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '08-admin-inbox-both.png'), fullPage: false });
    await page.locator('.support-drawer .ant-drawer-close').click();
    await page.waitForTimeout(300);

    await simulateAppRestart();
    const persistAdmin = await page.evaluate(() => ({ path: location.pathname, access: localStorage.getItem('yj_offline_access') }));
    check('管理员退后台重开仍进入原账号', persistAdmin.path === '/publish' && persistAdmin.access === 'offline_u_admin_1' && (await page.locator('.zm-top .support-btn.admin').count()) === 1, JSON.stringify(persistAdmin));

    check('离线流程无功能性控制台错误', errors.length === 0, errors.slice(0, 3).join(' | ') || 'ok');
  } catch (e) {
    check('离线测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

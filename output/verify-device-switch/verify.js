/**
 * 验收脚本：admin/123456 登录 + 手机版⇄电脑版双向切换
 *
 * 运行：NODE_PATH=<考试项目>/oss-run/pw/node_modules node verify.js
 */
const { chromium, devices } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const BASE = 'http://127.0.0.1';
const OUT = __dirname;
const log = (...a) => console.log(...a);
const fails = [];
function check(name, ok, extra = '') {
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  → ' + extra : ''}`);
  if (!ok) fails.push(name);
}

async function login(p) {
  await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await p.waitForTimeout(600);
  await p.locator('#gh-acc').fill('admin');
  await p.locator('#gh-pwd').fill('123456');
  await p.locator('button.gh-signin').click();
  await p.waitForURL(/\/yj\/hall/, { timeout: 30000 });
  await p.waitForTimeout(1500);
}

async function deviceAttr(p) {
  return p.evaluate(() => document.documentElement.getAttribute('data-device'));
}
async function overflow(p) {
  return p.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth
  }));
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errs = [];

  /* ---------------- 1. 手机端 ---------------- */
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const p = await ctx.newPage();
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));

  await login(p);
  check('admin/123456 登录成功', /\/yj\/hall/.test(p.url()), p.url());
  check('默认进入手机版', (await deviceAttr(p)) === 'mobile');
  check('手机版底部 Tab 渲染', await p.locator('.m-tabbar').isVisible());
  const sidebarOnMobile = await p.locator('.yj-side').count();
  check('手机版无桌面侧栏', sidebarOnMobile === 0);
  await p.screenshot({ path: path.join(OUT, 'm1-hall-mobile.png'), fullPage: false });

  /* 管理员权限：抽屉里能看到全部菜单 */
  await p.locator('.m-icon-btn').click();
  await p.waitForTimeout(600);
  const drawerLabels = await p.locator('.m-nav-item span').allInnerTexts();
  check('手机抽屉含管理员菜单（审计/管理）', drawerLabels.includes('审计与事件') && drawerLabels.includes('考试管理'), drawerLabels.join('|'));
  await p.screenshot({ path: path.join(OUT, 'm2-drawer.png'), fullPage: false });

  /* ---------------- 2. 手机 → 电脑版 ---------------- */
  await p.getByText('切换到电脑版', { exact: true }).click();
  await p.waitForTimeout(1200);
  check('切换后进入电脑版', (await deviceAttr(p)) === 'desktop');
  check('切换后地址不变（仍是 /yj/hall）', /\/yj\/hall$/.test(p.url()), p.url());
  check('电脑版侧栏/顶栏渲染', (await p.locator('.yj-shell').count()) === 1);
  const backBtn = p.locator('.yj-dev-btn');
  check('顶栏出现「切换回手机版」入口', (await backBtn.count()) === 1 && (await backBtn.innerText()).includes('切换回手机版'));
  const ov1 = await overflow(p);
  check('电脑版在 390px 无横向溢出', ov1.doc <= ov1.win + 1, `doc=${ov1.doc} win=${ov1.win}`);
  await p.screenshot({ path: path.join(OUT, 'm3-hall-desktop-on-phone.png'), fullPage: false });

  /* 账号菜单里也有切换项 */
  await p.locator('.yj-me').click();
  await p.waitForTimeout(500);
  const menuText = await p.locator('.ant-dropdown-menu').innerText();
  check('账号菜单含「切换回手机版」', menuText.includes('切换回手机版'), menuText.replace(/\n/g, ' | '));
  check('账号菜单含「恢复自动判定」', menuText.includes('恢复自动判定'));
  await p.screenshot({ path: path.join(OUT, 'm4-account-menu.png'), fullPage: false });
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);

  /* ---------------- 3. 电脑版 → 手机版（可反复） ---------------- */
  await backBtn.click();
  await p.waitForTimeout(1000);
  check('切回手机版', (await deviceAttr(p)) === 'mobile');
  check('切回后底部 Tab 恢复', await p.locator('.m-tabbar').isVisible());

  for (let i = 1; i <= 2; i += 1) {
    await p.locator('.m-icon-btn').click();
    await p.waitForTimeout(500);
    await p.getByText('切换到电脑版', { exact: true }).click();
    await p.waitForTimeout(900);
    const d = (await deviceAttr(p)) === 'desktop' && (await p.locator('.yj-dev-btn').count()) === 1;
    await p.locator('.yj-dev-btn').click();
    await p.waitForTimeout(900);
    const m = (await deviceAttr(p)) === 'mobile' && (await p.locator('.m-tabbar').isVisible());
    check(`第 ${i} 轮双向切换正常`, d && m, `desktop=${d} mobile=${m}`);
  }

  /* ---------------- 4. /me：当前页面在两端都成立 ---------------- */
  await p.goto(BASE + '/yj/me', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  check('/yj/me 手机版渲染「我的」', (await p.locator('.m-profile').count()) === 1);
  await p.screenshot({ path: path.join(OUT, 'm5-me-mobile.png'), fullPage: false });

  await p.getByRole('button', { name: '使用电脑版' }).click();
  await p.waitForTimeout(1200);
  check('在 /me 切到电脑版后仍是 /me（不跳转、不 404）', /\/yj\/me$/.test(p.url()), p.url());
  check('电脑版 /me 渲染账号与显示设置', (await p.getByText('账号与显示设置').count()) >= 1);
  check('电脑版 /me 有「切换回手机版」按钮', (await p.getByRole('button', { name: /切换回手机版/ }).count()) >= 1);
  const ov2 = await overflow(p);
  check('电脑版 /me 无横向溢出', ov2.doc <= ov2.win + 1, `doc=${ov2.doc} win=${ov2.win}`);
  await p.screenshot({ path: path.join(OUT, 'm6-me-desktop.png'), fullPage: true });

  await p.getByRole('button', { name: /切换回手机版/ }).first().click();
  await p.waitForTimeout(1000);
  check('从电脑版 /me 切回手机版', (await deviceAttr(p)) === 'mobile' && /\/yj\/me$/.test(p.url()));

  /* ---------------- 5. 登录态与业务状态保持 ---------------- */
  const hasToken = await p.evaluate(() => !!sessionStorage.getItem('yj_access'));
  const storageKeys = await p.evaluate(() => Object.keys(localStorage));
  check('切换后未丢登录态（未跳登录页）', !/\/login/.test(p.url()), p.url());
  check('访问令牌仍在会话内（sessionStorage）', hasToken);
  log('     localStorage keys:', storageKeys.join(', '));

  /* 导航仍可用：手机版进入考试大厅卡片详情再返回 */
  await p.locator('.m-tabbar a').first().click();
  await p.waitForTimeout(1500);
  const cardCount = await p.locator('.m-exam-card').count();
  check('手机版大厅考试卡片渲染', cardCount > 0, 'cards=' + cardCount);
  await p.locator('.m-exam-card').first().click();
  await p.waitForTimeout(1500);
  const detailOk = /\/yj\/exam\//.test(p.url());
  check('手机版卡片可进入详情（导航未失效）', detailOk, p.url());
  await p.goBack();
  await p.waitForTimeout(1200);
  check('返回大厅正常', /\/yj\/hall$/.test(p.url()), p.url());

  /* ---------------- 6. ?device=desktop 强制参数 + 手动切换 ---------------- */
  await p.goto(BASE + '/yj/hall?device=desktop', { waitUntil: 'load' });
  await p.waitForTimeout(1000);
  check('?device=desktop 生效', (await deviceAttr(p)) === 'desktop');
  await p.locator('.yj-dev-btn').click();
  await p.waitForTimeout(800);
  check('手动切换后清掉 device 参数', !/device=/.test(p.url()), p.url());
  await p.reload({ waitUntil: 'load' });
  await p.waitForTimeout(1200);
  check('刷新后仍是手机版（不被参数拉回）', (await deviceAttr(p)) === 'mobile');

  /* 恢复自动判定 */
  await p.goto(BASE + '/yj/me', { waitUntil: 'load' });
  await p.waitForTimeout(900);
  await p.evaluate(() => localStorage.removeItem('yj_device_pref'));
  await p.reload({ waitUntil: 'load' });
  await p.waitForTimeout(1000);
  check('清除偏好后自动判定仍为手机版', (await deviceAttr(p)) === 'mobile');

  /* ---------------- 7. PC 回归（1440） ---------------- */
  const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const dp = await deskCtx.newPage();
  dp.on('console', (m) => { if (m.type() === 'error') errs.push('pc: ' + m.text()); });
  dp.on('pageerror', (e) => errs.push('pc pageerror: ' + e.message));
  await login(dp);
  check('PC 默认电脑版', (await deviceAttr(dp)) === 'desktop');
  check('PC 无「切换回手机版」按钮（不打扰桌面用户）', (await dp.locator('.yj-dev-btn').count()) === 0);
  check('PC 侧栏可见', await dp.locator('.yj-side').first().isVisible());
  check('PC 无移动端 Tab', (await dp.locator('.m-tabbar').count()) === 0);
  const navCount = await dp.locator('.yj-nav-item').count();
  check('PC 管理员菜单 10 项', navCount === 10, 'nav=' + navCount);
  const ov3 = await overflow(dp);
  check('PC 无横向溢出', ov3.doc <= ov3.win + 1, `doc=${ov3.doc} win=${ov3.win}`);
  await dp.screenshot({ path: path.join(OUT, 'p1-hall-1440.png'), fullPage: false });

  /* PC 上菜单可点、页面正常（回归） */
  await dp.locator('.yj-nav-item', { hasText: '考试管理' }).click();
  await dp.waitForTimeout(1500);
  check('PC 导航到考试管理正常', /\/yj\/manage$/.test(dp.url()) && (await dp.locator('.yj-shell').count()) === 1, dp.url());

  check('无 JS 报错', errs.length === 0, errs.slice(0, 3).join(' ;; '));

  await browser.close();
  fs.writeFileSync(path.join(OUT, 'verify.json'), JSON.stringify({ fails, errs }, null, 2));
  log(`\n===== ${fails.length === 0 ? 'ALL PASS' : 'FAILED: ' + fails.join(', ')} =====`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error('EXCEPTION', e);
  process.exit(2);
});

/**
 * 视图切换验收：电脑端 ⇄ 手机版
 *
 * 覆盖用户要求的四点：
 * 1) 切换入口：电脑的顶栏有两段式控件，手机切到电脑版后有「切换回手机版」；
 * 2) 当前视图状态标识：顶栏「当前视图 X」+ 账号菜单状态行 + 手机版顶栏「手机版视图」+ 抽屉状态行；
 * 3) 布局样式适配：电脑上预览手机版时收进 430px 设备框并居中，底部 Tab / 抽屉同框；
 * 4) 交互一致性：URL、登录态、页面位置不变，可反复双向切换，刷新后保持。
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = 'http://127.0.0.1';
const OUT = __dirname;
const ACC = { account: '管理员', password: '123456' };
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) });
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  [' + detail + ']' : ''}`);
}

async function login(page) {
  await page.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await page.locator('#gh-acc').fill(ACC.account);
  await page.locator('#gh-pwd').fill(ACC.password);
  await page.locator('button.gh-signin').click();
  await page.waitForURL(/\/yj\/hall/, { timeout: 20000 });
  await page.waitForTimeout(900);
}

/** 手机版设备框的关键几何量 */
async function frameMetrics(page) {
  return page.evaluate(() => {
    const shell = document.querySelector('.m-shell');
    const tab = document.querySelector('.m-tabbar');
    const root = document.documentElement;
    const r = shell ? shell.getBoundingClientRect() : null;
    const t = tab ? tab.getBoundingClientRect() : null;
    return {
      hasShell: !!shell,
      shellLeft: r ? Math.round(r.left) : -1,
      shellWidth: r ? Math.round(r.width) : -1,
      tabLeft: t ? Math.round(t.left) : -1,
      tabWidth: t ? Math.round(t.width) : -1,
      vw: window.innerWidth,
      doc: root.scrollWidth,
      device: root.getAttribute('data-device')
    };
  });
}

async function desktopState(page) {
  return page.evaluate(() => {
    const on = document.querySelector('.yj-vs-opt.on');
    const cur = document.querySelector('.yj-vs-cur');
    const opts = [...document.querySelectorAll('.yj-vs-opt')].map((b) => b.textContent.trim());
    const back = document.querySelector('.yj-dev-btn');
    return {
      hasShell: !!document.querySelector('.yj-shell'),
      opts,
      current: on ? on.textContent.trim() : '',
      curLabel: cur ? cur.textContent.trim() : '',
      backBtn: back ? back.textContent.trim() : '',
      doc: document.documentElement.scrollWidth,
      vw: window.innerWidth,
      device: document.documentElement.getAttribute('data-device')
    };
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];

  /* ---------------- 一、电脑 1440：入口 + 状态标识 + 切到手机版 ---------------- */
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text());
  });

  await login(page);
  await page.waitForTimeout(800);

  let d = await desktopState(page);
  check('电脑端默认渲染电脑版外壳', d.hasShell && d.device === 'desktop', JSON.stringify({ hasShell: d.hasShell, device: d.device }));
  check('顶栏有视图切换器且含两个选项', d.opts.length === 2 && d.opts.join('/') === '电脑版/手机版', d.opts.join(' | '));
  check('当前视图标识为「电脑版」且高亮唯一', d.current === '电脑版' && d.curLabel === '当前视图', `current=${d.current} label=${d.curLabel}`);
  check('电脑端不显示手机专用的紧凑按钮', d.backBtn === '', `backBtn=${d.backBtn}`);
  await page.screenshot({ path: path.join(OUT, 'vs-1-desktop.png') });

  /* 账号菜单里的状态行 */
  await page.locator('.yj-me').click();
  await page.waitForTimeout(500);
  const menuStatus = await page.locator('.yj-menu-status').first().innerText().catch(() => '');
  const menuItems = await page.locator('.ant-dropdown-menu-item').allInnerTexts();
  check('账号菜单含「当前视图 电脑版」状态行', /当前视图/.test(menuStatus) && /电脑版/.test(menuStatus), menuStatus.replace(/\s+/g, ' '));
  check('账号菜单含「切换到手机版视图」入口', menuItems.some((t) => /切换到手机版视图/.test(t)), menuItems.join(' | '));
  await page.screenshot({ path: path.join(OUT, 'vs-2-account-menu.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  /* 切到手机版 */
  const urlBefore = page.url();
  await page.locator('.yj-vs-opt', { hasText: '手机版' }).click();
  await page.waitForTimeout(1200);

  let m = await frameMetrics(page);
  check('点击「手机版」后渲染手机版外壳', m.hasShell && m.device === 'mobile', JSON.stringify({ hasShell: m.hasShell, device: m.device }));
  check('地址未变化（不跳转、不换 URL）', page.url() === urlBefore, page.url());
  check('未丢失登录态（仍在受保护页）', !/\/login/.test(page.url()), page.url());
  check('设备框宽度收在 430px', m.shellWidth > 0 && m.shellWidth <= 431, `shellWidth=${m.shellWidth}`);
  check(
    '设备框水平居中',
    Math.abs(m.shellLeft - Math.round((m.vw - m.shellWidth) / 2)) <= 2,
    `left=${m.shellLeft} vw=${m.vw} width=${m.shellWidth}`
  );
  check('底部 Tab 与设备框同宽同位置', Math.abs(m.tabWidth - m.shellWidth) <= 1 && Math.abs(m.tabLeft - m.shellLeft) <= 1, `tab=${m.tabLeft}/${m.tabWidth}`);
  check('电脑预览时无横向溢出', m.doc <= m.vw, `doc=${m.doc} vw=${m.vw}`);
  check('顶栏出现「手机版视图」状态标识', await page.locator('.m-view-tag').isVisible(), '');
  check('顶栏出现返回电脑版的图标入口', await page.locator('.m-view-back').isVisible(), '');
  await page.screenshot({ path: path.join(OUT, 'vs-3-mobile-frame.png') });

  /* 移动版考试详情：吸底操作栏也必须在框内（fixed 元素不能逃出设备框） */
  await page.goto(BASE + '/yj/exam/e_lc1_final', { waitUntil: 'load' });
  await page.waitForTimeout(1600);
  const barBox = await page.locator('.m-actionbar').boundingBox();
  const barMetrics = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: innerWidth }));
  check(
    '吸底操作栏与设备框同宽同位置',
    barBox && Math.abs(Math.round(barBox.x) - m.shellLeft) <= 1 && barBox.width <= 431,
    JSON.stringify(barBox && { x: Math.round(barBox.x), w: Math.round(barBox.width) })
  );
  check('考试详情页在框内无横向溢出', barMetrics.doc <= barMetrics.vw, JSON.stringify(barMetrics));
  await page.screenshot({ path: path.join(OUT, 'vs-8-frame-exam.png') });

  await page.goto(BASE + '/yj/hall', { waitUntil: 'load' });
  await page.waitForTimeout(1200);

  /* 抽屉在框内 */
  await page.locator('.m-icon-btn').first().click();
  await page.waitForTimeout(700);
  const drawerBox = await page.locator('.m-drawer .ant-drawer-content-wrapper').boundingBox();
  const drawerStatus = await page.locator('.m-nav-status').first().innerText().catch(() => '');
  check('抽屉左边缘不超出设备框', drawerBox && drawerBox.x >= m.shellLeft - 2, JSON.stringify(drawerBox && { x: Math.round(drawerBox.x), w: Math.round(drawerBox.width) }));
  check('抽屉含「当前视图 手机版」状态行', /当前视图/.test(drawerStatus) && /手机版/.test(drawerStatus), drawerStatus.replace(/\s+/g, ' '));
  await page.screenshot({ path: path.join(OUT, 'vs-4-mobile-drawer.png') });

  /* 抽屉里切回电脑版 */
  await page.locator('.m-nav-item', { hasText: '切换到电脑版' }).click();
  await page.waitForTimeout(1200);
  d = await desktopState(page);
  check('抽屉「切换到电脑版」回到电脑版外壳', d.hasShell && d.device === 'desktop', JSON.stringify({ hasShell: d.hasShell, device: d.device }));
  check('切回后地址仍是原页面', page.url() === urlBefore, page.url());
  check('切回后当前视图标识为「电脑版」', d.current === '电脑版', d.current);
  const backNav = await page.locator('.yj-nav .yj-nav-item').count();
  check('切回后侧栏导航仍在（管理员 11 项）', backNav === 11, 'nav=' + backNav);

  /* ---------------- 二、反复双向切换（带页面位置） ---------------- */
  await page.goto(BASE + '/yj/wrong', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  const holdUrl = page.url();
  let roundsOk = true;
  for (let i = 0; i < 3; i += 1) {
    await page.locator('.yj-vs-opt', { hasText: '手机版' }).click();
    await page.waitForTimeout(900);
    const mm = await frameMetrics(page);
    const okMobile = mm.hasShell && mm.device === 'mobile' && page.url() === holdUrl;
    await page.locator('.m-view-back').click();
    await page.waitForTimeout(900);
    const dd = await desktopState(page);
    const okDesktop = dd.hasShell && dd.device === 'desktop' && page.url() === holdUrl;
    if (!okMobile || !okDesktop) roundsOk = false;
    console.log(`    第 ${i + 1} 轮：去手机版=${okMobile ? 'OK' : 'NO'}，回电脑版=${okDesktop ? 'OK' : 'NO'}，URL=${page.url()}`);
  }
  check('连续 3 轮双向切换，页面与状态均保持', roundsOk, `url=${page.url()}`);

  /* 刷新保持所选视图 */
  await page.locator('.yj-vs-opt', { hasText: '手机版' }).click();
  await page.waitForTimeout(800);
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1500);
  m = await frameMetrics(page);
  check('刷新后仍保持手机版（不被拉回）', m.hasShell && m.device === 'mobile' && m.shellWidth <= 431, JSON.stringify({ device: m.device, w: m.shellWidth }));
  check('刷新后登录态保持', !/\/login/.test(page.url()), page.url());

  /* 手机版页面内的操作仍可用（Tab 导航 + 抽屉菜单） */
  await page.locator('.m-tab', { hasText: '错题' }).click();
  await page.waitForTimeout(1200);
  check('设备框内 Tab 导航正常', /\/yj\/wrong/.test(page.url()), page.url());
  await page.locator('.m-icon-btn').first().click();
  await page.waitForTimeout(600);
  const navCount = await page.locator('.m-nav .m-nav-item').count();
  check('设备框内抽屉菜单项完整（10 项 + 账号操作）', navCount >= 10, 'items=' + navCount);
  await page.screenshot({ path: path.join(OUT, 'vs-5-frame-drawer-items.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  /* 恢复自动判定，回到电脑版默认 */
  await page.evaluate(() => localStorage.removeItem('yj_device_pref'));
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1200);
  d = await desktopState(page);
  check('清除偏好后按设备恢复电脑版', d.hasShell && d.device === 'desktop', d.device);

  /* ---------------- 三、真机（390）双向切换 ---------------- */
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  });
  const ph = await phoneCtx.newPage();
  ph.on('pageerror', (e) => errors.push('phone pageerror: ' + e.message));
  ph.on('console', (mt) => {
    if (mt.type() === 'error') errors.push('phone console: ' + mt.text());
  });
  await login(ph);
  let pm = await frameMetrics(ph);
  check('手机默认手机版且不套设备框', pm.device === 'mobile' && pm.shellWidth === 390, `w=${pm.shellWidth}`);
  check('真机不显示「手机版视图」标识', !(await ph.locator('.m-view-tag').isVisible()), '');
  check('真机不显示顶栏电脑版按钮', (await ph.locator('.m-view-back').count()) === 0, '');

  await ph.locator('.m-icon-btn').first().click();
  await ph.waitForTimeout(600);
  await ph.locator('.m-nav-item', { hasText: '切换到电脑版' }).click();
  await ph.waitForTimeout(1200);
  let pd = await desktopState(ph);
  check('手机切到电脑版后顶栏出现「切换回手机版」', pd.backBtn === '切换回手机版', `backBtn=${pd.backBtn}`);
  check('手机电脑版下无横向溢出', pd.doc <= pd.vw + 1, `doc=${pd.doc} vw=${pd.vw}`);
  await ph.screenshot({ path: path.join(OUT, 'vs-6-phone-desktop.png') });

  await ph.locator('.yj-dev-btn').click();
  await ph.waitForTimeout(1000);
  pm = await frameMetrics(ph);
  check('点「切换回手机版」回到手机版', pm.device === 'mobile' && pm.hasShell, JSON.stringify({ device: pm.device }));

  /* 手机端连续 3 轮 */
  let pRounds = true;
  for (let i = 0; i < 3; i += 1) {
    await ph.locator('.m-icon-btn').first().click();
    await ph.waitForTimeout(400);
    await ph.locator('.m-nav-item', { hasText: '切换到电脑版' }).click();
    await ph.waitForTimeout(900);
    const okD = (await desktopState(ph)).backBtn === '切换回手机版';
    await ph.locator('.yj-dev-btn').click();
    await ph.waitForTimeout(900);
    const okM = (await frameMetrics(ph)).device === 'mobile';
    if (!okD || !okM) pRounds = false;
  }
  check('手机端连续 3 轮双向切换正常', pRounds && /\/yj\/hall/.test(ph.url()), ph.url());
  await ph.screenshot({ path: path.join(OUT, 'vs-7-phone-mobile.png') });

  /* ---------------- 四、报错与溢出总检查 ---------------- */
  check('全程无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' ; '));

  await browser.close();

  const summary = { total: results.length, passed: results.length - failed, failed };
  fs.writeFileSync(path.join(OUT, 'verify-view-switch.json'), JSON.stringify({ summary, results }, null, 2));
  console.log('\n==== 汇总 ====');
  console.log(JSON.stringify(summary));
  process.exit(failed ? 1 : 0);
})();

const { chromium, devices } = require('playwright');
const BASE = 'http://127.0.0.1';

/** 手机视口 + 电脑版布局下，逐页检查横向溢出（innerWidth 被撑大说明浏览器缩小铺满，同样是问题） */
(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  const p = await ctx.newPage();
  await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await p.locator('#gh-acc').fill('admin');
  await p.locator('#gh-pwd').fill('123456');
  await p.locator('button.gh-signin').click();
  await p.waitForURL(/\/yj\/hall/);
  await p.waitForTimeout(800);
  await p.evaluate(() => localStorage.setItem('yj_device_pref', 'desktop'));

  const routes = ['/yj/hall', '/yj/exam/e_lc1_final', '/yj/me', '/yj/manage', '/yj/publish', '/yj/audit', '/yj/ai-bank', '/yj/grading', '/yj/doclib', '/yj/wrong', '/yj/admission', '/yj/workbench', '/yj/stats/e_lc1_final', '/yj/result/att_seed_02'];
  let bad = 0;
  for (const route of routes) {
    await p.goto(BASE + route, { waitUntil: 'load' });
    await p.waitForTimeout(1600);
    const r = await p.evaluate(() => ({ vw: window.innerWidth, doc: document.documentElement.scrollWidth, device: document.documentElement.getAttribute('data-device') }));
    const ok = r.vw === 390 && r.doc <= 391;
    if (!ok) bad += 1;
    console.log(`${ok ? 'OK  ' : 'BAD '} ${route}  vw=${r.vw} doc=${r.doc} device=${r.device}`);
  }
  console.log(bad === 0 ? '\n所有页面在 390 视口下无横向溢出' : `\n${bad} 个页面仍有溢出`);
  await b.close();
})();

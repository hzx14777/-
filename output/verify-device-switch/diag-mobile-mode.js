const { chromium, devices } = require('playwright');
const BASE = 'http://127.0.0.1';
(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await p.locator('#gh-acc').fill('admin');
  await p.locator('#gh-pwd').fill('123456');
  await p.locator('button.gh-signin').click();
  await p.waitForURL(/\/yj\/hall/);
  await p.waitForTimeout(1000);
  for (const route of ['/yj/hall', '/yj/wrong', '/yj/me', '/yj/admission', '/yj/exam/e_lc1_final']) {
    await p.goto(BASE + route, { waitUntil: 'load' });
    await p.waitForTimeout(1500);
    const r = await p.evaluate(() => ({ vw: window.innerWidth, doc: document.documentElement.scrollWidth, d: document.documentElement.getAttribute('data-device'), tab: !!document.querySelector('.m-tabbar') }));
    console.log(`/yj${route}`, JSON.stringify(r), r.vw === 390 && r.doc <= 391 && r.d === 'mobile' ? 'OK' : 'BAD');
  }
  await p.goto(BASE + '/yj/me', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.screenshot({ path: __dirname + '/m13-me-mobile.png' });
  console.log('errors:', errs.length ? errs.slice(0, 3) : 'none');
  await b.close();
})();

const { chromium, devices } = require('playwright');
const BASE = 'http://127.0.0.1';
const OUT = __dirname;
(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  const p = await ctx.newPage();
  await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await p.locator('#gh-acc').fill('admin');
  await p.locator('#gh-pwd').fill('123456');
  await p.locator('button.gh-signin').click();
  await p.waitForURL(/\/yj\/hall/);
  await p.evaluate(() => localStorage.setItem('yj_device_pref', 'desktop'));
  for (const [route, name] of [['/yj/manage', 'm11-manage-desktop-on-phone'], ['/yj/workbench', 'm12-workbench-desktop-on-phone']]) {
    await p.goto(BASE + route, { waitUntil: 'load' });
    await p.waitForTimeout(1800);
    await p.screenshot({ path: `${OUT}/${name}.png` });
  }
  await b.close();
})();

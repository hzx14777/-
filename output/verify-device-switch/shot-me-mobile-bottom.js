const { chromium, devices } = require('playwright');
const BASE = 'http://127.0.0.1';
(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  const p = await ctx.newPage();
  await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await p.locator('#gh-acc').fill('admin');
  await p.locator('#gh-pwd').fill('123456');
  await p.locator('button.gh-signin').click();
  await p.waitForURL(/\/yj\/hall/);
  await p.goto(BASE + '/yj/me', { waitUntil: 'load' });
  await p.waitForTimeout(1500);
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await p.waitForTimeout(500);
  await p.screenshot({ path: __dirname + '/m14-me-mobile-bottom.png' });
  await b.close();
})();

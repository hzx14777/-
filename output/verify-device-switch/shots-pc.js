const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1';
const OUT = __dirname;
(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await p.locator('#gh-acc').fill('admin');
  await p.locator('#gh-pwd').fill('123456');
  await p.locator('button.gh-signin').click();
  await p.waitForURL(/\/yj\/hall/);
  await p.waitForTimeout(1500);
  for (const [route, name] of [['/yj/exam/e_lc1_final', 'pc1-exam-detail'], ['/yj/manage', 'pc2-manage'], ['/yj/publish', 'pc3-publish'], ['/yj/workbench', 'pc4-workbench']]) {
    await p.goto(BASE + route, { waitUntil: 'load' });
    await p.waitForTimeout(1800);
    await p.screenshot({ path: `${OUT}/${name}.png` });
    const m = await p.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: window.innerWidth }));
    console.log(name, JSON.stringify(m));
  }
  await b.close();
})();

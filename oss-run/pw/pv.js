const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push(String(e).slice(0,200)));
  p.on('console', m => { if (m.type()==='error') errs.push(m.text().slice(0,200)); });
  await p.goto('http://127.0.0.1:5301/yj/hall', { waitUntil: 'networkidle', timeout: 30000 });
  await p.waitForTimeout(1200);
  console.log('url:', p.url());
  await p.screenshot({ path: 'C:/Users/24243/Desktop/考试项目/output/_pv-login.png' });
  console.log('text:', (await p.locator('body').innerText()).slice(0, 500).replace(/\n/g,' | '));
  console.log('errs:', JSON.stringify(errs));
  await b.close();
})();

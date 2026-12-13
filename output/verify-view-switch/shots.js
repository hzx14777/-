const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1';
const OUT = __dirname;
(async () => {
  const b = await chromium.launch({ headless: true });
  const login = async (p) => {
    await p.goto(BASE + '/yj/login', { waitUntil: 'load' });
    await p.locator('#gh-acc').fill('管理员');
    await p.locator('#gh-pwd').fill('123456');
    await p.locator('button.gh-signin').click();
    await p.waitForURL(/\/yj\/hall/);
    await p.waitForTimeout(1000);
  };

  // 1440 电脑：默认视图
  let ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  let p = await ctx.newPage();
  await login(p);
  await p.screenshot({ path: `${OUT}/s1-desktop-default.png` });

  // 切手机版，等 toast 消失、滚到顶
  await p.locator('.yj-vs-opt', { hasText: '手机版' }).click();
  await p.waitForTimeout(3200);
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.waitForTimeout(400);
  await p.screenshot({ path: `${OUT}/s2-frame-1440.png` });

  // 抽屉
  await p.locator('.m-icon-btn').first().click();
  await p.waitForTimeout(700);
  await p.screenshot({ path: `${OUT}/s3-frame-drawer.png` });
  await p.keyboard.press('Escape');
  await p.waitForTimeout(500);

  // 手机版里的考试详情
  await p.goto(BASE + '/yj/exam/e_lc1_final', { waitUntil: 'load' });
  await p.waitForTimeout(1800);
  await p.screenshot({ path: `${OUT}/s4-frame-exam.png` });
  const m1 = await p.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: innerWidth }));
  console.log('1440 exam frame', JSON.stringify(m1));
  await ctx.close();

  // 1024 / 768：设备框是否仍居中
  for (const w of [1024, 768]) {
    const c = await b.newContext({ viewport: { width: w, height: 820 } });
    const q = await c.newPage();
    await login(q);
    await q.evaluate(() => localStorage.setItem('yj_device_pref', 'mobile'));
    await q.goto(BASE + '/yj/hall', { waitUntil: 'load' });
    await q.waitForTimeout(1600);
    const m = await q.evaluate(() => {
      const r = document.querySelector('.m-shell').getBoundingClientRect();
      return { w: Math.round(r.width), left: Math.round(r.left), vw: innerWidth, doc: document.documentElement.scrollWidth };
    });
    console.log('width', w, JSON.stringify(m));
    await q.screenshot({ path: `${OUT}/s5-frame-${w}.png` });
    await c.close();
  }

  // 1440 登录页在手机版偏好下是什么样（不应套框/不应错乱）
  const c2 = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const q2 = await c2.newPage();
  await q2.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await q2.evaluate(() => localStorage.setItem('yj_device_pref', 'mobile'));
  await q2.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await q2.waitForTimeout(1200);
  const ml = await q2.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: innerWidth, device: document.documentElement.getAttribute('data-device'), shell: !!document.querySelector('.m-shell') }));
  console.log('login(mobile pref)', JSON.stringify(ml));
  await q2.screenshot({ path: `${OUT}/s6-login-mobile-pref.png` });
  await c2.close();

  await b.close();
})();

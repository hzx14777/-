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
  await p.waitForTimeout(1200);

  /* 切到电脑版 */
  await p.evaluate(() => localStorage.setItem('yj_device_pref', 'desktop'));
  await p.goto(BASE + '/yj/me', { waitUntil: 'load' });
  await p.waitForTimeout(1500);
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.waitForTimeout(300);
  await p.screenshot({ path: OUT + '/m7-me-desktop-top.png' });

  /* 顶栏与内容是否重叠：顶栏下沿 vs 首个卡片上沿 */
  const geo = await p.evaluate(() => {
    const bar = document.querySelector('.yj-topbar').getBoundingClientRect();
    const first = document.querySelector('.yj-content .yj-section, .yj-content > div > div').getBoundingClientRect();
    return { barBottom: bar.bottom, contentTop: first.top, topbarH: bar.height, sticky: getComputedStyle(document.querySelector('.yj-topbar')).position };
  });
  console.log('geometry', JSON.stringify(geo));

  /* 大厅：统计卡布局 */
  await p.goto(BASE + '/yj/hall', { waitUntil: 'load' });
  await p.waitForTimeout(1600);
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.screenshot({ path: OUT + '/m8-hall-desktop-top.png' });
  await p.evaluate(() => window.scrollTo(0, 800));
  await p.waitForTimeout(400);
  await p.screenshot({ path: OUT + '/m9-hall-desktop-scrolled.png' });

  /* 详情页（手机在电脑版下点开考试） */
  await p.goto(BASE + '/yj/exam/e_lc1_final', { waitUntil: 'load' });
  await p.waitForTimeout(1600);
  await p.screenshot({ path: OUT + '/m10-exam-desktop-on-phone.png' });

  await b.close();
})();

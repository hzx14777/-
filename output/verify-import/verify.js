/* 账户导入端到端验收：预检 → 允许弱口令复检 → 正式导入 → 失败重试 → 汇总与登录验证 */
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = 'http://127.0.0.1';
const OUT = __dirname;
const CSV = [
  '账号,姓名,角色,密码,部门',
  'imp101,导入学员甲,学生,123456,数据警务学院 · 2023 级',
  'imp102,导入教师乙,教师,Abc@123456,数据警务学院 · 教研办',
  '学员,覆盖测试,学生,123456,',
  'bad!!,非法账号,学生,Abc@123456,',
  'imp103,弱口令丙,学生,123456,'
].join('\n');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

  await page.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await page.locator('#gh-acc').fill('管理员');
  await page.locator('#gh-pwd').fill('123456');
  await page.locator('button.gh-signin').click();
  await page.waitForURL(/\/yj\/hall/);
  await page.waitForTimeout(800);

  const navLabels = await page.locator('.yj-nav-label').allInnerTexts();
  check('管理员菜单出现「账户导入」', navLabels.includes('账户导入'), navLabels.join(' / '));

  await page.goto(BASE + '/yj/accounts/import', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  check('账户导入页可打开', /账户导入/.test(await page.locator('body').innerText()));

  /* 直接粘贴数据（等价于上传文件解析后的文本） */
  await page.locator('textarea').first().fill(CSV);
  await page.getByRole('button', { name: /预\s*检/ }).click();
  await page.waitForTimeout(1200);

  const kpi = async () => {
    const vals = await page.locator('.yj-kpi-value').allInnerTexts();
    return vals.map((v) => v.replace(/\s/g, ''));
  };
  let k = await kpi();
  check('预检汇总：5 行 / 可创建 1 / 跳过 1 / 失败 3', k[0] === '5行' && k[1] === '1行' && k[2] === '1行' && k[3] === '3行', k.join(' | '));

  const rowsText = await page.locator('.ant-table-tbody').innerText();
  check('重复账号标注「账号已存在」', /账号已存在/.test(rowsText));
  check('非法账号标注格式原因', /账号格式不合法/.test(rowsText));
  check('弱口令标注口令策略', /口令不满足策略/.test(rowsText));

  await page.screenshot({ path: `${OUT}/import-1-preview.png`, fullPage: true });

  /* 放开弱口令 → 重新预检 */
  await page.getByText('允许弱口令（测试用）').click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: /预\s*检/ }).click();
  await page.waitForTimeout(1200);
  k = await kpi();
  check('允许弱口令后：可创建 3 / 跳过 1 / 失败 1', k[1] === '3行' && k[2] === '1行' && k[3] === '1行', k.join(' | '));

  /* 正式导入 */
  await page.getByRole('button', { name: /确认导入/ }).click();
  await page.waitForTimeout(1800);
  k = await kpi();
  check('导入结果：成功 3 / 跳过 1 / 失败 1', k[1] === '3行' && k[2] === '1行' && k[3] === '1行', k.join(' | '));
  const afterImport = await page.locator('.ant-table-tbody').innerText();
  check('明细出现「已创建」', /已创建/.test(afterImport));
  await page.screenshot({ path: `${OUT}/import-2-done.png`, fullPage: true });

  /* 失败重试：成功行不会重复创建（按已存在跳过），失败行仍是失败 */
  const retryBtn = page.getByRole('button', { name: /重试失败行/ });
  check('失败后出现「重试失败行」入口', await retryBtn.count() > 0);
  if (await retryBtn.count()) {
    await retryBtn.first().click();
    await page.waitForTimeout(1800);
    k = await kpi();
    check('重试后：成功 0 / 跳过 4 / 失败 1（幂等，无重复建号）', k[1] === '0行' && k[2] === '4行' && k[3] === '1行', k.join(' | '));
    await page.screenshot({ path: `${OUT}/import-3-retry.png`, fullPage: true });
  }

  check('页面无 JS 报错', errs.length === 0, errs.slice(0, 2).join(' | '));
  await ctx.close();

  /* 手机/APK 竖屏 */
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mp = await mctx.newPage();
  await mp.goto(BASE + '/yj/login', { waitUntil: 'load' });
  await mp.locator('#gh-acc').fill('管理员');
  await mp.locator('#gh-pwd').fill('123456');
  await mp.locator('button.gh-signin').click();
  await mp.waitForURL(/\/yj\/(hall|me)/);
  await mp.evaluate(() => localStorage.setItem('yj_device_pref', 'desktop'));
  await mp.goto(BASE + '/yj/accounts/import', { waitUntil: 'load' });
  await mp.waitForTimeout(1500);
  const m = await mp.evaluate(() => ({ vw: window.innerWidth, doc: document.documentElement.scrollWidth }));
  check('390 宽（手机/APK 电脑版布局）无横向溢出', m.doc <= m.vw + 1, JSON.stringify(m));
  await mp.screenshot({ path: `${OUT}/import-4-mobile.png`, fullPage: true });
  await mctx.close();
  await browser.close();

  /* 导入的账号必须能登录 */
  const login = async (a, p) => {
    const r = await fetch(BASE + '/api/v1/auth/password/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: a, password: p })
    });
    return r.json();
  };
  const l1 = await login('imp101', '123456');
  check('导入账号 imp101/123456 可登录', l1.code === 'OK' && l1.data.user.roles[0] === 'student', l1.code);
  const l2 = await login('imp102', 'Abc@123456');
  check('导入账号 imp102 可登录且为教师', l2.code === 'OK' && l2.data.user.roles[0] === 'teacher', l2.code);
  const l3 = await login('imp103', '123456');
  check('导入账号 imp103 可登录', l3.code === 'OK', l3.code);

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 汇总: ${pass}/${results.length} PASS =====`);
  fs.writeFileSync(`${OUT}/verify-import.json`, JSON.stringify({ at: new Date().toISOString(), pass, total: results.length, results }, null, 2));
  process.exit(pass === results.length ? 0 : 1);
})();

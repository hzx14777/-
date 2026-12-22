/* 隔离实例(18099) 实测：管理员端「生成试卷 → 移交试卷库 → 试卷库预览 → 发布试卷 → 学生端收到考试」全链路 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:18099/yj';
const BFF = process.env.TEST_BFF || 'http://127.0.0.1:18099';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-paper-library';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const out = [];
const check = (n, ok, extra = '') => {
  out.push({ n, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${n}${extra ? ' | ' + extra : ''}`);
};
const TITLE = `试卷库验收·UI测试卷·${Date.now().toString().slice(-6)}`;

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  try {
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1000);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2200);

    await page.goto(BASE + '/workbench?mode=compose', { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(800);

    const segText = (await page.locator('.zm-seg').innerText()).replace(/\s+/g, ' ').trim();
    check('分段切换包含 发布题库 / 生成试卷 / 试卷库', /发布题库/.test(segText) && /生成试卷/.test(segText) && /试卷库/.test(segText), segText);

    const composeBtnText = (await page.locator('.m-card button').filter({ hasText: /生成试卷|发布试卷/ }).last().innerText()).trim();
    check('组卷主按钮已改为「生成试卷」', composeBtnText === '生成试卷', composeBtnText);

    await page.locator('.m-card input.ant-input').last().fill(TITLE);
    await page.locator('.m-card button').filter({ hasText: /^生成试卷$/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const drawerTitle = (await page.locator('.paper-drawer-title').innerText()).replace(/\s+/g, ' ').trim();
    check('生成草稿后进入题序确认抽屉', /共 \d+ 题 · \d+ 分/.test(drawerTitle), drawerTitle);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-compose-arrange.png'), fullPage: false });

    const saveBtn = page.getByRole('button', { name: /移交到试卷库/ });
    check('抽屉主按钮为「移交到试卷库」', (await saveBtn.count()) > 0);
    await saveBtn.click();
    await page.waitForTimeout(2200);

    // 自动切到试卷库并出现刚生成的试卷
    const libCard = page.locator('.paper-lib-card').filter({ hasText: TITLE }).first();
    await libCard.waitFor({ timeout: 10000 });
    const libText = (await libCard.innerText()).replace(/\s+/g, ' ').trim();
    check('移交后自动进入试卷库并显示新试卷（待发布）', /待发布/.test(libText) && /\d+ 题 · 100 分 · 20 分钟/.test(libText), libText.slice(0, 120));
    check('试卷库提供预览与发布按钮', (await libCard.getByRole('button', { name: '预览' }).count()) === 1 && (await libCard.getByRole('button', { name: '发布试卷' }).count()) === 1);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-library.png'), fullPage: false });

    // 预览
    await libCard.getByRole('button', { name: '预览' }).click();
    await page.locator('.ant-drawer-content').last().waitFor({ timeout: 10000 });
    await page.waitForTimeout(1200);
    const previewTitle = (await page.locator('.ant-drawer-content').last().locator('.paper-drawer-title').innerText()).replace(/\s+/g, ' ').trim();
    check('试卷库预览抽屉打开', /试卷预览/.test(previewTitle) && /22 题/.test(previewTitle), previewTitle);
    const qCount = await page.locator('.ant-drawer-content').last().locator('.paper-q-item').count();
    check('预览展示完整 22 题排布', qCount === 22, `q=${qCount}`);
    await page.locator('.ant-drawer-content').last().locator('.paper-q-item .paper-q-content').first().click();
    await page.waitForTimeout(300);
    const answerText = (await page.locator('.ant-drawer-content').last().locator('.paper-q-answer').first().innerText()).replace(/\s+/g, ' ').trim();
    check('预览题目可展开查看参考答案', /参考答案/.test(answerText), answerText.slice(0, 50));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-preview.png'), fullPage: false });
    await page.locator('.ant-drawer-content').last().getByRole('button', { name: '关闭预览' }).click();
    await page.waitForTimeout(500);

    // 发布
    await libCard.getByRole('button', { name: '发布试卷' }).click();
    await page.locator('.ant-modal-confirm').waitFor({ timeout: 8000 });
    const confirmText = (await page.locator('.ant-modal-confirm').innerText()).replace(/\s+/g, ' ').trim();
    check('发布前确认弹窗提示学生端将收到考试', /发布试卷/.test(confirmText) && /学生端/.test(confirmText), confirmText.slice(0, 110));
    await page.getByRole('button', { name: /确认发布/ }).click();
    await page.waitForTimeout(2500);
    const libText2 = (await libCard.innerText()).replace(/\s+/g, ' ').trim();
    check('发布后试卷状态变为已发布，学生端已收到考试', /已发布/.test(libText2) && /学生端已收到考试/.test(libText2), libText2.slice(0, 140));
    check('已发布试卷不再显示发布按钮', (await libCard.getByRole('button', { name: '发布试卷' }).count()) === 0);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-published.png'), fullPage: false });

    // 服务端校验：学生端大厅出现该考试
    const loginResp = await fetch(BFF + '/api/v1/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '2023011', password: '123456' })
    });
    const loginJson = await loginResp.json();
    const stuToken = loginJson && loginJson.data && loginJson.data.accessToken;
    let hallHas = false;
    let hallExamId = '';
    if (stuToken) {
      const hallResp = await fetch(BFF + '/api/v1/hall', { headers: { Authorization: 'Bearer ' + stuToken } });
      const hallJson = await hallResp.json();
      const list = (hallJson && hallJson.data && hallJson.data.exams) || [];
      const found = list.find((e) => e.title === TITLE);
      hallHas = !!found;
      hallExamId = found ? found.id : '';
    }
    check('学生端大厅接口已返回新发布的考试', hallHas, hallExamId || 'not found');

    // 学生端页面校验：首页轮播中可见新考试
    const stuCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const stuPage = await stuCtx.newPage();
    await stuPage.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await stuPage.waitForTimeout(900);
    await stuPage.locator('input').nth(0).fill('2023011');
    await stuPage.locator('input[type=password]').fill('123456');
    await stuPage.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await stuPage.waitForTimeout(2600);
    const heroTexts = await stuPage.locator('.zm-hero').allInnerTexts();
    const studentSees = heroTexts.some((t) => t.includes(TITLE));
    check('学生端首页轮播已收到新发布的考试', studentSees, `heroes=${heroTexts.length}`);
    if (studentSees) {
      // 滑动到包含该考试的卡片：点击圆点逐步切换查找（最多 12 页）
      const track = stuPage.locator('.zm-hero-track').first();
      const dots = stuPage.locator('.zm-hero-dot');
      const dotCount = await dots.count();
      for (let i = 0; i < dotCount; i += 1) {
        await dots.nth(i).click();
        await stuPage.waitForTimeout(350);
        const cur = (await track.innerText()).replace(/\s+/g, ' ').trim();
        if (cur.includes(TITLE)) break;
      }
    }
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '05-student-hall.png'), fullPage: false });
    await stuCtx.close();

    check('无控制台报错', errors.length === 0, errors.slice(0, 2).join(' || '));
  } catch (e) {
    console.error('ERROR', (e && e.stack) || e);
    out.push({ n: 'EXC', ok: false });
  } finally {
    await browser.close();
  }
  const fail = out.filter((x) => !x.ok).length;
  console.log(`\nSUMMARY total=${out.length} pass=${out.length - fail} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();

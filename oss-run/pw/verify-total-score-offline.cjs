/* 离线混合包（dist-app）实测：总分输入 + 分值自动规划 + 离线草稿/发布/刷新记忆 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:18098';
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-total-score';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1200);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
      } catch (e) { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    const totalInput = page.locator('.paper-total-input');
    await totalInput.waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    const tiles = page.locator('.paper-type-tile');
    const tileAll = async () => Promise.all([0, 1, 2, 3].map(async (i) => norm(await tiles.nth(i).innerText())));
    const expectTiles = async (step, exp) => {
      const texts = await tileAll();
      check(`${step}：${exp.join(' / ')}`, exp.every((e, i) => texts[i].includes(e)), texts.join(' | '));
    };
    const setTotal = async (v) => {
      await totalInput.click();
      await totalInput.fill(String(v));
      await totalInput.press('Enter');
      await page.waitForTimeout(500);
    };

    check('离线包默认总分 100', (await totalInput.inputValue()) === '100', await totalInput.inputValue());
    await expectTiles('默认 100 分', ['5题 + 单选 20分 每题 4 分', '5题 + 多选 30分 每题 6 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 30分 每题 15 分']);

    await setTotal(120);
    check('离线包设置 120 分', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    await expectTiles('总分 120', ['5题 + 单选 20分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 40分 每题 20 分']);

    /* 总分 120 下加单选 1 题 → 6/5/10/2，分值 4/8/2/18 */
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(450);
    await expectTiles('总分 120 + 单选 6 题', ['6题 + 单选 24分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 36分 每题 18 分']);
    check('加题后总分保持 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    await page.screenshot({ path: path.join(SHOT_DIR, '09-offline-120-count6.png'), fullPage: false });

    /* 生成草稿 → 发布（离线引擎同样按总分规划分值） */
    const cardButtons = page.locator('.m-card button');
    await cardButtons.filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(600);
    const title = norm(await page.locator('.paper-drawer-title').innerText());
    check('离线草稿抽屉 23 题 / 120 分', /共 23 题 · 120 分 · 20 分钟/.test(title), title);
    const hd = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('离线草稿分组头每题分值 4/8/2/18', /每题 4 分/.test(hd[0]) && /每题 8 分/.test(hd[1]) && /每题 2 分/.test(hd[2]) && /每题 18 分/.test(hd[3]), hd.join(' || '));
    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(900);
    const tip = norm(await page.locator('.paper-published-tip').innerText());
    check('离线发布成功提示 共 23 题 / 120 分', /共 23 题 \/ 120 分/.test(tip), tip);
    await page.screenshot({ path: path.join(SHOT_DIR, '10-offline-published.png'), fullPage: false });

    /* 刷新后记住总分与规划分值 */
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await totalInput.waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    check('离线刷新后总分仍为 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    await expectTiles('离线刷新后保持', ['6题 + 单选 24分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 36分 每题 18 分']);

    const realErrors = errors.filter((t) => !/8\.134\.60\.240|CORS policy|ERR_FAILED|Failed to load resource|net::ERR/.test(t));
    check('离线流程无功能性控制台错误（忽略在线探测 CORS）', realErrors.length === 0, realErrors.slice(0, 3).join(' || ') || `all=${errors.length}`);
  } catch (e) {
    check('离线测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

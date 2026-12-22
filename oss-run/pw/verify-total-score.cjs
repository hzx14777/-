/* 本地 390×844 实测：组卷页总分输入框 → 各题型每题分值自动规划、异常校验、草稿失效、发布与刷新记忆 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:18097/yj';
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-total-score';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function login(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(1000);
  await page.locator('input').nth(0).fill('admin');
  await page.locator('input[type=password]').fill('123456');
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(2200);
  return { ctx, page, errors };
}

async function toastSeen(page, re, timeout = 3000) {
  try {
    await page.getByText(re).first().waitFor({ timeout });
    return true;
  } catch {
    return false;
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const { page, errors } = await login(browser);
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
    const tileText = async (i) => norm(await tiles.nth(i).innerText());
    const allTiles = async () => Promise.all([0, 1, 2, 3].map((i) => tileText(i)));
    const inv = async (step) => {
      const texts = await allTiles();
      check(
        `${step}：四题型题量/小计/每题分值`,
        invExpect.every((e, i) => texts[i].includes(e)),
        texts.join(' | ')
      );
    };
    let invExpect = [];
    const expectInv = (single, multiple, judge, essay) => {
      invExpect = [single, multiple, judge, essay];
    };
    const setTotal = async (v) => {
      await totalInput.click();
      await totalInput.fill(String(v));
      await totalInput.press('Enter');
      await page.waitForTimeout(550);
    };
    const lsTotal = async () => page.evaluate(() => { try { return localStorage.getItem('yj_workbench_paper_total_v1'); } catch { return null; } });

    /* 1. 默认：总分 100，4/6/2/15 */
    check('总分输入框存在且在 390px 视口内', (await totalInput.count()) === 1 && (await totalInput.inputValue()) === '100', 'value=' + (await totalInput.inputValue()));
    const inputBox = await totalInput.boundingBox();
    check('总分输入框未被裁剪/溢出', !!inputBox && inputBox.x >= 0 && inputBox.x + inputBox.width <= 380 && inputBox.width >= 36, inputBox ? `x=${inputBox.x.toFixed(1)} w=${inputBox.width.toFixed(1)}` : 'none');
    expectInv('5题 + 单选 20分 每题 4 分', '5题 + 多选 30分 每题 6 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 30分 每题 15 分');
    await inv('默认 100 分');
    const hint0 = norm(await page.locator('.paper-type-hint').innerText());
    check('提示行显示共 22 题并说明改总分自动规划', /共 22 题/.test(hint0) && /改总分自动规划单题分值/.test(hint0), hint0);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-default-100.png'), fullPage: false });

    /* 2. 总分 120：单选4/多选8/判断2/论述20 */
    await setTotal(120);
    check('输入 120 后输入框保持 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    expectInv('5题 + 单选 20分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 40分 每题 20 分');
    await inv('总分 120');
    check('总分 120 写入本地记忆', (await lsTotal()) === '120', String(await lsTotal()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-total-120.png'), fullPage: false });

    /* 3. 非法输入：过低、空、超上限 → 提示并还原 */
    await setTotal(5);
    check('总分 5 过低被拒并提示范围', await toastSeen(page, /总分不能低于 42 分/), '');
    check('过低输入后还原为 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    expectInv('5题 + 单选 20分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 40分 每题 20 分');
    await inv('非法输入后分值不变');

    await totalInput.click();
    await totalInput.fill('');
    await totalInput.blur();
    await page.waitForTimeout(450);
    check('空总分提示并还原 120', (await toastSeen(page, /请输入整数总分/)) && (await totalInput.inputValue()) === '120', await totalInput.inputValue());

    await setTotal(1001);
    check('总分 1001 超上限被拒', await toastSeen(page, /总分不能超过 1000 分/), '');
    check('超上限后还原为 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());

    /* 4. 奇数总分 101：客观题放宽为整数分值，合计恰为 101 */
    await setTotal(101);
    expectInv('5题 + 单选 20分 每题 4 分', '5题 + 多选 35分 每题 7 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 26分 每题 13 分');
    await inv('总分 101（奇数放宽）');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-total-101-odd.png'), fullPage: false });

    /* 5. 回到 100 并加单选 1 题：总分保持 100，分值自动重排（论述 15→13） */
    await setTotal(100);
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(500);
    expectInv('6题 + 单选 24分 每题 4 分', '5题 + 多选 30分 每题 6 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 26分 每题 13 分');
    await inv('加单选至 6 题（总分保持 100）');
    check('加题后总分仍为 100', (await totalInput.inputValue()) === '100', await totalInput.inputValue());
    const hint1 = norm(await page.locator('.paper-type-hint').innerText());
    check('加题后提示行共 23 题', /共 23 题/.test(hint1), hint1);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-count6-total100.png'), fullPage: false });

    /* 6. 生成草稿：抽屉按新分值展示 */
    const cardButtons = page.locator('.m-card button');
    await cardButtons.filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const title0 = norm(await page.locator('.paper-drawer-title').innerText());
    check('草稿抽屉标题 23 题 / 100 分', /共 23 题 · 100 分 · 20 分钟/.test(title0), title0);
    const hd0 = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('草稿分组头：单选 6 题每题 4 分 / 论述 2 题每题 13 分', hd0.length === 4 && /单选题 6 题 · 每题 4 分/.test(hd0[0]) && /论述题 2 题 · 每题 13 分/.test(hd0[3]), hd0.join(' || '));
    const tags0 = (await page.locator('.paper-q-meta .kb-tag').allInnerTexts()).map(norm);
    check('题目分值标签显示 4 分与 13 分', tags0.filter((t) => t === '4 分').length === 6 && tags0.filter((t) => t === '13 分').length === 2, `4分×${tags0.filter((t) => t === '4 分').length} 13分×${tags0.filter((t) => t === '13 分').length}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-drawer-100.png'), fullPage: false });

    /* 7. 返回修改后改总分 → 旧草稿失效 */
    await page.getByRole('button', { name: '返回修改' }).click();
    await page.waitForTimeout(450);
    check('返回后显示待发布草稿提示（23 题 / 100 分）', /23 题 \/ 100 分/.test(norm(await page.locator('.paper-draft-pending').innerText())), '');
    await setTotal(120);
    check('修改总分提示旧草稿需重新生成', await toastSeen(page, /总分已设为 120 分，各题型单题分值已重新规划/), '');
    check('旧草稿失效（待发布提示消失）', (await page.locator('.paper-draft-pending').count()) === 0, '');
    expectInv('6题 + 单选 24分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 36分 每题 18 分');
    await inv('总分 120 + 6/5/10/2');
    check('总分 120 新值写入本地记忆', (await lsTotal()) === '120', String(await lsTotal()));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-total120-count6.png'), fullPage: false });

    /* 8. 重新生成草稿并发布：23 题 / 120 分，论述每题 18 分 */
    await cardButtons.filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const title1 = norm(await page.locator('.paper-drawer-title').innerText());
    check('新草稿抽屉标题 23 题 / 120 分', /共 23 题 · 120 分 · 20 分钟/.test(title1), title1);
    const hd1 = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('新草稿分组头：单选每题 4 分 / 多选每题 8 分 / 判断每题 2 分 / 论述每题 18 分', /每题 4 分/.test(hd1[0]) && /每题 8 分/.test(hd1[1]) && /每题 2 分/.test(hd1[2]) && /每题 18 分/.test(hd1[3]), hd1.join(' || '));
    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(1500);
    const tip = norm(await page.locator('.paper-published-tip').innerText());
    check('发布成功提示 共 23 题 / 120 分', /共 23 题 \/ 120 分/.test(tip), tip);
    await page.screenshot({ path: path.join(SHOT_DIR, '07-published-120.png'), fullPage: false });

    /* 9. 刷新后保持题量 6/5/10/2 与总分 120 及规划分值 */
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await totalInput.waitFor({ timeout: 10000 });
    await page.waitForTimeout(600);
    check('刷新后总分输入框为 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    expectInv('6题 + 单选 24分 每题 4 分', '5题 + 多选 40分 每题 8 分', '10题 + 判断 20分 每题 2 分', '2题 + 论述 36分 每题 18 分');
    await inv('刷新后保持规划结果');
    const hint2 = norm(await page.locator('.paper-type-hint').innerText());
    check('刷新后共 23 题', /共 23 题/.test(hint2), hint2);
    await page.screenshot({ path: path.join(SHOT_DIR, '08-after-reload.png'), fullPage: false });

    check('全程无控制台错误', errors.length === 0, errors.slice(0, 3).join(' || '));
  } catch (e) {
    check('测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

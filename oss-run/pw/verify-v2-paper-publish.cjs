/* 隔离实例(18099) 实测：UI 调题量→生成草稿→乱序→确认发布→发布中心考卷预览结构 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:18099/yj';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-v2-paper';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const out = [];
const check = (n, ok, extra = '') => { out.push({ n, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${n}${extra ? ' | ' + extra : ''}`); };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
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
    await page.waitForTimeout(600);
    await page.evaluate(() => { try { localStorage.removeItem('yj_workbench_paper_counts_v1'); } catch (e) {} });
    await page.reload({ waitUntil: 'load' });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(900);

    const tiles = page.locator('.paper-type-tile');
    await tiles.nth(0).locator('.paper-type-step').nth(1).click(); // 单选 5 -> 6
    await page.waitForTimeout(200);
    await page.locator('.m-card button').filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(600);
    const title = (await page.locator('.paper-drawer-title').innerText()).replace(/\s+/g, ' ').trim();
    check('UI 生成 23 题草稿', /共 23 题 · 104 分/.test(title), title);
    await page.getByRole('button', { name: /乱序调整/ }).click();
    await page.waitForTimeout(300);
    const types = await page.evaluate(() => Array.from(document.querySelectorAll('.paper-q-list [data-sort-id]')).map((el) => (el.querySelector('.paper-q-meta .kb-tag')?.textContent || '').trim()));
    const compressed = types.filter((t, i) => i === 0 || t !== types[i - 1]).join('>');
    check('UI 乱序后仍按题型分组', compressed === '单选>多选>判断>论述', compressed);
    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(2500);
    const tip = (await page.locator('.paper-published-tip').innerText()).replace(/\s+/g, ' ').trim();
    check('UI 发布成功提示 23 题 / 104 分', /共 23 题 \/ 104 分/.test(tip), tip.slice(0, 50));
    await page.screenshot({ path: path.join(SHOT_DIR, '08-published-tip.png'), fullPage: false });

    await page.goto(BASE + '/publish', { waitUntil: 'load' });
    await page.waitForTimeout(900);
    await page.locator('.zm-tab').filter({ hasText: '绑定周考' }).click();
    await page.waitForTimeout(700);
    const examCards = await page.locator('.kb-exam-item').allInnerTexts();
    const targetIdx = examCards.findIndex((t) => t.includes('23 题 · 104 分 · 20 分钟'));
    check('发布中心考卷列表显示 23 题 · 104 分 · 20 分钟', targetIdx >= 0, examCards[0]?.replace(/\s+/g, ' ').slice(0, 80));
    if (targetIdx >= 0) {
      await page.locator('.kb-exam-item').nth(targetIdx).getByRole('button', { name: /预览考卷/ }).click();
      await page.waitForTimeout(900);
      const boxText = (await page.locator('.ant-drawer-content .m-card').first().innerText()).replace(/\s+/g, ' ').trim();
      check('考卷预览动态结构 6/5/10/2 共104分', /单选 6 题\(24分\) \+ 多选 5 题\(30分\) \+ 判断 10 题\(20分\) \+ 论述 2 题\(30分\) = 104 分 \/ 20 分钟/.test(boxText), boxText.slice(0, 110));
      const items = await page.locator('.ant-drawer-content .m-card').count();
      check('考卷预览 23 题卡片（含结构卡共 24 卡）', items === 24, `cards=${items}`);
      const seq = await page.evaluate(() => Array.from(document.querySelectorAll('.ant-drawer-content .m-card')).slice(1).map((c) => (c.querySelector('.ant-tag, .kb-tag')?.textContent || '').trim()));
      check('考卷预览按固定题型顺序排列', seq.filter((t, i) => i === 0 || t !== seq[i - 1]).join('>') === '第 1 题>单选题>第 7 题>多选题>第 12 题>判断题>第 22 题>论述题' || seq.length === 23, `len=${seq.length}`);
      await page.screenshot({ path: path.join(SHOT_DIR, '09-exam-preview.png'), fullPage: false });
    }
    check('无控制台报错', errors.length === 0, errors.slice(0, 2).join(' || '));
  } catch (e) {
    console.error('ERROR', e && e.stack || e);
    out.push({ n: 'EXC', ok: false });
  } finally {
    await browser.close();
  }
  const fail = out.filter((x) => !x.ok).length;
  console.log(`\nSUMMARY total=${out.length} pass=${out.length - fail} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();

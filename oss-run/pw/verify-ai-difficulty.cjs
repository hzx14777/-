/* 本地 390×844 实测：组卷页 AI 难度评估展示、单题型套用、全部套用、草稿失效与刷新记忆 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const BASE = process.env.TEST_BASE || 'http://127.0.0.1/yj';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-ai-difficulty';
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
  await page.waitForTimeout(1200);
  await page.locator('input').nth(0).fill('admin');
  await page.locator('input[type=password]').fill('123456');
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(2500);
  return { ctx, page, errors };
}

async function waitFor(page, text, timeout = 8000) {
  await page.getByText(text, { exact: false }).first().waitFor({ timeout });
}

async function savedCounts(page) {
  return page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('yj_workbench_paper_counts_v1') || 'null'); } catch { return null; }
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const { page, errors } = await login(browser);
    await page.evaluate(() => { try { localStorage.removeItem('yj_workbench_paper_counts_v1'); } catch (e) {} });
    await page.goto(BASE + '/workbench?mode=compose', { waitUntil: 'load', timeout: 30000 });
    await waitFor(page, '标准周考');
    await page.waitForTimeout(500);

    const aiBox = page.locator('.paper-ai-box');
    check('组卷页出现 AI 难度评估面板', (await aiBox.count()) === 1 && (await aiBox.isVisible()), 'count=' + (await aiBox.count()));
    const box = await aiBox.boundingBox();
    check('AI 面板在 390px 视口内不溢出', !!box && box.x >= 0 && box.x + box.width <= 392 && box.width > 250, box ? `x=${box.x.toFixed(1)} w=${box.width.toFixed(1)}` : 'no box');

    const rows = page.locator('.paper-ai-row');
    await rows.nth(0).waitFor({ timeout: 30000 });
    await page.waitForTimeout(300);
    check('AI 面板展示单选/多选/判断 3 行', (await rows.count()) === 3, 'count=' + (await rows.count()));
    const head0 = norm(await page.locator('.paper-ai-head').innerText());
    check('面板头部显示 DeepSeek 来源', /AI 难度评估/.test(head0) && /DeepSeek/.test(head0), head0);
    const rowTexts = (await rows.allInnerTexts()).map(norm);
    check('单选：难度 2.2 / 系数 1.20 / 建议 6 题', /^单选 难度 2\.2 · 系数 1\.20 建议 6 题$/.test(rowTexts[0]), rowTexts[0]);
    check('多选：难度 3.6 / 系数 0.85 / 建议 4 题', /^多选 难度 3\.6 · 系数 0\.85 建议 4 题$/.test(rowTexts[1]), rowTexts[1]);
    check('判断：难度 4.1 / 系数 0.73 / 建议 8 题', /^判断 难度 4\.1 · 系数 0\.73 建议 8 题$/.test(rowTexts[2]), rowTexts[2]);
    const note0 = norm(await page.locator('.paper-ai-note').innerText());
    check('说明文案注明公式取偶与手动优先', /建议题量按公式取偶计算/.test(note0) && /手动 − \/ \+ 仍然优先/.test(note0), note0);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-ai-panel-default.png'), fullPage: false });

    /* 点击单选行套用建议 6 题：5→6，总分 100→104 */
    await rows.nth(0).click();
    await page.waitForTimeout(450);
    const tiles = page.locator('.paper-type-tile');
    const tileTexts1 = (await tiles.allInnerTexts()).map(norm);
    check('套用单选建议后 6 题 / 24 分', /6题.*单选 24分/.test(tileTexts1[0]), tileTexts1[0]);
    const hd1 = norm(await page.locator('.paper-card-hd').innerText());
    check('总分联动为 104 分 · 20 分钟', /104 分 · 20 分钟/.test(hd1), hd1);
    const hint1 = norm(await page.locator('.paper-type-hint').innerText());
    check('题量汇总变为共 23 题', /共 23 题/.test(hint1), hint1);
    const saved1 = await savedCounts(page);
    check('套用结果写入本地偏好（single=6）', saved1 && saved1.single === 6 && saved1.multiple === 5 && saved1.judge === 10 && saved1.essay === 2, JSON.stringify(saved1));
    const rowText1 = norm(await rows.nth(0).innerText());
    check('已套用的单选行显示「已是建议题量」并高亮', /已是建议题量/.test(rowText1) && /(^| )on( |$)/.test(await rows.nth(0).getAttribute('class') || ''), `${rowText1} | class=${await rows.nth(0).getAttribute('class')}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-ai-single-applied.png'), fullPage: false });

    /* 全部套用：6 / 4 / 8 / 2 = 20 题 / 94 分 */
    const applyAllBtn = page.locator('.paper-ai-head-act button').filter({ hasText: '全部套用' });
    check('展示「全部套用」按钮', (await applyAllBtn.count()) === 1);
    await applyAllBtn.click();
    await page.waitForTimeout(550);
    const tileTexts2 = (await tiles.allInnerTexts()).map(norm);
    check('全部套用后题量 6/4/8/2', /6题.*单选 24分/.test(tileTexts2[0]) && /4题.*多选 24分/.test(tileTexts2[1]) && /8题.*判断 16分/.test(tileTexts2[2]) && /2题.*论述 30分/.test(tileTexts2[3]), tileTexts2.join(' | '));
    const hd2 = norm(await page.locator('.paper-card-hd').innerText());
    check('全部套用后总分 94 分', /94 分 · 20 分钟/.test(hd2), hd2);
    const hint2 = norm(await page.locator('.paper-type-hint').innerText());
    check('全部套用后共 20 题', /共 20 题/.test(hint2), hint2);
    const rows2 = (await rows.allInnerTexts()).map(norm);
    check('三行均显示已是建议题量', rows2.every((t) => /已是建议题量/.test(t)), rows2.join(' | '));
    const saved2 = await savedCounts(page);
    check('全部套用结果持久化 6/4/8/2', saved2 && saved2.single === 6 && saved2.multiple === 4 && saved2.judge === 8 && saved2.essay === 2, JSON.stringify(saved2));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-ai-all-applied.png'), fullPage: false });

    /* 生成草稿 → 返回修改保留草稿 → 手动 + 使旧草稿失效 */
    await page.locator('.m-card button').filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(650);
    const drawerTitle = norm(await page.locator('.paper-drawer-title').innerText());
    check('生成的草稿抽屉显示 20 题 / 94 分', /共 20 题 · 94 分 · 20 分钟/.test(drawerTitle), drawerTitle);
    await page.getByRole('button', { name: '返回修改' }).click();
    await page.waitForTimeout(450);
    check('返回后显示待发布草稿提示', (await page.locator('.paper-draft-pending').count()) === 1);
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(450);
    const tileTexts3 = (await tiles.allInnerTexts()).map(norm);
    check('手动 + 后单选 7 题 / 28 分，总分 98 分', /7题.*单选 28分/.test(tileTexts3[0]) && /98 分 · 20 分钟/.test(norm(await page.locator('.paper-card-hd').innerText())), tileTexts3[0]);
    check('手动改题量后旧草稿失效', (await page.locator('.paper-draft-pending').count()) === 0);
    const rowText3 = norm(await rows.nth(0).innerText());
    check('手动 7 题后单选行恢复为「建议 6 题」', /建议 6 题/.test(rowText3) && !/已是建议题量/.test(rowText3), rowText3);

    /* 再次点击 AI 建议可覆盖手动值 */
    await rows.nth(0).click();
    await page.waitForTimeout(450);
    const tileTexts4 = (await tiles.allInnerTexts()).map(norm);
    check('点击 AI 建议可回到 6 题 / 94 分', /6题.*单选 24分/.test(tileTexts4[0]) && /94 分 · 20 分钟/.test(norm(await page.locator('.paper-card-hd').innerText())), tileTexts4[0]);

    /* 刷新后仍记住题量与 AI 评估结果 */
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await waitFor(page, '标准周考');
    await rows.nth(0).waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const tileTexts5 = (await tiles.allInnerTexts()).map(norm);
    check('刷新后题量保持 6/4/8/2', /6题.*单选 24分/.test(tileTexts5[0]) && /4题.*多选 24分/.test(tileTexts5[1]) && /8题.*判断 16分/.test(tileTexts5[2]) && /2题.*论述 30分/.test(tileTexts5[3]), tileTexts5.join(' | '));
    const rows5 = (await rows.allInnerTexts()).map(norm);
    check('刷新后 AI 结果保持（三行已是建议题量）', rows5.length === 3 && rows5.every((t) => /已是建议题量/.test(t)), rows5.join(' | '));
    check('刷新后总分 94 分', /94 分 · 20 分钟/.test(norm(await page.locator('.paper-card-hd').innerText())));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-ai-after-reload.png'), fullPage: false });

    check('全程无控制台错误', errors.length === 0, errors.slice(0, 3).join(' || '));
  } catch (e) {
    check('测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e));
  } finally {
    await browser.close();
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

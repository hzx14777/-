/* 本地 390×844 实测：发布组卷题量可调 / 同题型内乱序与拖拽 / 题库预览加载更多 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const BASE = process.env.TEST_BASE || 'http://127.0.0.1/yj';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-v2-paper';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}

async function login(browser, account, password) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.locator('input').nth(0).fill(account);
  await page.locator('input[type=password]').fill(password);
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(2500);
  return { ctx, page, errors };
}

function typeSequence(types) {
  return types.filter((t, i) => i === 0 || t !== types[i - 1]);
}

async function waitFor(page, text, timeout = 8000) {
  await page.getByText(text, { exact: false }).first().waitFor({ timeout });
}

async function getDraftOrder(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.paper-q-list [data-sort-id]')).map((el) => ({
      id: el.getAttribute('data-sort-id'),
      type: (el.querySelector('.paper-q-meta .kb-tag')?.textContent || '').trim(),
      no: (el.querySelector('.paper-q-no')?.textContent || '').trim()
    }))
  );
}

async function dragWithMouse(page, itemIndex, targetY, useHandle = false) {
  const item = page.locator('.paper-q-list [data-sort-id]').nth(itemIndex);
  const box = await item.boundingBox();
  if (!box) throw new Error('item box missing ' + itemIndex);
  const startX = useHandle ? box.x + box.width - 18 : box.x + box.width / 2;
  const startY = box.y + (useHandle ? 22 : Math.min(28, box.height / 2));
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  if (!useHandle) await page.waitForTimeout(420);
  await page.mouse.move(startX, startY + 12, { steps: 3 });
  await page.waitForTimeout(80);
  await page.mouse.move(startX, targetY, { steps: 18 });
  await page.waitForTimeout(160);
  await page.mouse.up();
  await page.waitForTimeout(350);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    /* ---------- 1. 发布组卷页（只生成草稿，不发布写入） ---------- */
    const { ctx, page, errors } = await login(browser, 'admin', '123456');
    await page.evaluate(() => { try { localStorage.removeItem('yj_workbench_paper_counts_v1'); } catch (e) {} });
    await page.goto(BASE + '/workbench?mode=compose', { waitUntil: 'load', timeout: 30000 });
    await waitFor(page, '标准周考');
    await page.waitForTimeout(600);

    const tiles = page.locator('.paper-type-tile');
    check('4个题型题量卡渲染', (await tiles.count()) === 4, `count=${await tiles.count()}`);
    const tileText0 = (await tiles.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    check('默认题量 5/5/10/2 且分值 20/30/20/30', /5题.*单选 20分/.test(tileText0[0]) && /5题.*多选 30分/.test(tileText0[1]) && /10题.*判断 20分/.test(tileText0[2]) && /2题.*论述 30分/.test(tileText0[3]), tileText0.join(' | '));
    const hd0 = (await page.locator('.paper-card-hd').innerText()).replace(/\s+/g, ' ').trim();
    check('页头默认 100 分 · 20 分钟', /100 分 · 20 分钟/.test(hd0), hd0);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-compose-default.png'), fullPage: false });

    /* 单选 5 -> 6 */
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(250);
    const tileText1 = (await tiles.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    check('单选 + 后变为 6 题 / 24 分', /6题.*单选 24分/.test(tileText1[0]), tileText1[0]);
    const hd1 = (await page.locator('.paper-card-hd').innerText()).replace(/\s+/g, ' ').trim();
    check('页头总分动态变为 104 分', /104 分 · 20 分钟/.test(hd1), hd1);
    const hint1 = (await page.locator('.paper-type-hint').innerText()).replace(/\s+/g, ' ').trim();
    check('题量汇总变为共 23 题', /共 23 题/.test(hint1), hint1);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-compose-single-6.png'), fullPage: false });

    /* 减回 5 再 加回 6，确认自由加减 */
    await tiles.nth(0).locator('.paper-type-step').nth(0).click();
    await page.waitForTimeout(150);
    const tileTextBack = (await tiles.allInnerTexts())[0].replace(/\s+/g, ' ').trim();
    check('单选 − 可回到 5 题 / 20 分', /5题.*单选 20分/.test(tileTextBack), tileTextBack);
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(150);

    /* 生成试卷草稿（注意区分顶部「发布试卷」分段 tab 与卡片内主按钮） */
    await page.locator('.m-card button').filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const drawerTitle = (await page.locator('.paper-drawer-title').innerText()).replace(/\s+/g, ' ').trim();
    check('抽屉标题动态显示 23 题 / 104 分', /共 23 题 · 104 分 · 20 分钟/.test(drawerTitle), drawerTitle);

    let order = await getDraftOrder(page);
    check('草稿题量 23 题', order.length === 23, `len=${order.length}`);
    const typeSeq = typeSequence(order.map((x) => x.type));
    check('整卷题型顺序 单选→多选→判断→论述', typeSeq.join('>') === '单选>多选>判断>论述', typeSeq.join('>'));
    const groupHds = (await page.locator('.paper-q-group-hd').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    check('抽屉按题型分组显示 4 个分组头', groupHds.length === 4 && /单选/.test(groupHds[0]) && /多选/.test(groupHds[1]) && /判断/.test(groupHds[2]) && /论述/.test(groupHds[3]), groupHds.join(' | '));
    const summaryTags = (await page.locator('.paper-summary-tags').innerText()).replace(/\s+/g, ' ').trim();
    check('抽屉摘要题量 单选6 多选5 判断10 论述2', /单选 6 题.*多选 5 题.*判断 10 题.*论述 2 题/.test(summaryTags), summaryTags);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-drawer-grouped.png'), fullPage: false });

    /* 乱序调整：仅题型内部变化，题型顺序不变 */
    const singlesBefore = order.filter((x) => x.type === '单选').map((x) => x.id);
    await page.getByRole('button', { name: /乱序调整/ }).click();
    await page.waitForTimeout(350);
    order = await getDraftOrder(page);
    const typeSeq2 = typeSequence(order.map((x) => x.type));
    const singlesAfter = order.filter((x) => x.type === '单选').map((x) => x.id);
    check('乱序后整卷题型顺序不变', typeSeq2.join('>') === '单选>多选>判断>论述', typeSeq2.join('>'));
    check('乱序后单选组内部顺序发生变化且题目集合不变', singlesBefore.join(',') !== singlesAfter.join(',') && singlesBefore.slice().sort().join(',') === singlesAfter.slice().sort().join(','), `${singlesBefore.join(',')} -> ${singlesAfter.join(',')}`);
    const numbering = order.map((x) => x.no).join(',');
    check('题号连续 1..23', numbering === Array.from({ length: 23 }, (_, i) => String(i + 1)).join(','), numbering.slice(0, 40));

    /* 拖拽：单选组第1题拖到最底部（跨到多选/判断/论述区域）→ 应被限制在单选组内（落到第6位） */
    const beforeDrag = order.map((x) => x.id);
    const lastItemBox = await page.locator('.paper-q-list [data-sort-id]').nth(22).boundingBox();
    await dragWithMouse(page, 0, lastItemBox.y + lastItemBox.height / 2, false);
    order = await getDraftOrder(page);
    const afterDrag = order.map((x) => x.id);
    const typeSeq3 = typeSequence(order.map((x) => x.type));
    check('跨题型拖拽被限制：首题落到单选组末尾（第6位）', afterDrag[5] === beforeDrag[0] && typeSeq3.join('>') === '单选>多选>判断>论述', `pos=${afterDrag.indexOf(beforeDrag[0]) + 1} seq=${typeSeq3.join('>')}`);

    /* 拖拽：使用右侧抓手将单选组最后一个（第6位）拖回组首（第1位） */
    const singleIdsBefore2 = order.filter((x) => x.type === '单选').map((x) => x.id);
    const firstBox = await page.locator('.paper-q-list [data-sort-id]').nth(0).boundingBox();
    await dragWithMouse(page, 5, firstBox.y + firstBox.height / 2, true);
    order = await getDraftOrder(page);
    const singleIdsAfter2 = order.filter((x) => x.type === '单选').map((x) => x.id);
    check('抓手可在同题型内拖到组首', singleIdsAfter2[0] === singleIdsBefore2[singleIdsBefore2.length - 1] && typeSequence(order.map((x) => x.type)).join('>') === '单选>多选>判断>论述', `${singleIdsBefore2.join(',')} -> ${singleIdsAfter2.join(',')}`);

    /* 键盘 Ctrl+方向键：跨组时不能越界 */
    const firstIdBeforeKey = order[0].id;
    const content0 = page.locator('.paper-q-content').nth(0);
    await content0.focus();
    await content0.press('Control+ArrowUp');
    await page.waitForTimeout(200);
    const orderAfterKey = await getDraftOrder(page);
    check('键盘上移不会越过单选组边界', orderAfterKey[0].id === firstIdBeforeKey && typeSequence(orderAfterKey.map((x) => x.type)).join('>') === '单选>多选>判断>论述', orderAfterKey.slice(0, 2).map((x) => x.no + ':' + x.type).join(','));

    await page.screenshot({ path: path.join(SHOT_DIR, '04-drawer-after-drag.png'), fullPage: false });

    /* 返回修改 → 草稿待发布态 */
    await page.getByRole('button', { name: '返回修改' }).click();
    await page.waitForTimeout(500);
    const pendingText = (await page.locator('.paper-draft-pending').innerText()).replace(/\s+/g, ' ').trim();
    check('返回后草稿提示显示 23 题 / 104 分', /试卷草稿已生成（23 题 \/ 104 分）/.test(pendingText), pendingText.slice(0, 60));
    const stored = await page.evaluate(() => localStorage.getItem('yj_workbench_paper_counts_v1'));
    check('题量偏好已写入 localStorage', stored && JSON.parse(stored).single === 6, String(stored));

    /* 刷新页面：题量偏好保持 6 题（草稿不落库，不要求保留） */
    await page.reload({ waitUntil: 'load' });
    await waitFor(page, '标准周考');
    await page.waitForTimeout(1200);
    const tileAfterReload = (await page.locator('.paper-type-tile').allInnerTexts())[0].replace(/\s+/g, ' ').trim();
    check('刷新后单选仍为 6 题（记住调整）', /6题.*单选 24分/.test(tileAfterReload), tileAfterReload);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-compose-after-reload.png'), fullPage: false });

    /* ---------- 2. 题库预览加载更多（方案题库页） ---------- */
    await page.goto(BASE + '/ai-bank', { waitUntil: 'load' });
    await waitFor(page, '章节题库');
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: /预览题库/ }).first().click();
    await page.locator('.bank-preview-count').waitFor({ timeout: 10000 });
    await page.waitForTimeout(400);
    const cnt0 = (await page.locator('.bank-preview-count').innerText()).replace(/\s+/g, ' ').trim();
    const cards0 = await page.locator('.ant-drawer-content .m-card').count();
    check('题库预览显示 共 420 题 / 首屏 30 题', /共 420 题 · 已显示 30 题/.test(cnt0) && cards0 === 30, `${cnt0} cards=${cards0}`);
    const moreBtn0 = (await page.locator('.bank-preview-more button').innerText()).replace(/\s+/g, ' ').trim();
    check('加载更多按钮显示剩余题数', /加载更多（还剩 390 题）/.test(moreBtn0), moreBtn0);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-bank-preview-first-page.png'), fullPage: false });
    await page.locator('.bank-preview-more button').click();
    await page.waitForTimeout(800);
    const cnt1 = (await page.locator('.bank-preview-count').innerText()).replace(/\s+/g, ' ').trim();
    const cards1 = await page.locator('.ant-drawer-content .m-card').count();
    check('点击加载更多后已显示 60 题且卡片追加', /已显示 60 题/.test(cnt1) && cards1 === 60, `${cnt1} cards=${cards1}`);
    const moreBtn1 = (await page.locator('.bank-preview-more button').innerText()).replace(/\s+/g, ' ').trim();
    check('剩余题数更新为 360', /还剩 360 题/.test(moreBtn1), moreBtn1);
    await page.screenshot({ path: path.join(SHOT_DIR, '07-bank-preview-loaded-60.png'), fullPage: false });

    /* 切到单选筛选：重新按 单选 分页 */
    await page.locator('.ant-drawer-content .m-chip').filter({ hasText: /^单选/ }).click();
    await page.waitForTimeout(800);
    const cnt2 = (await page.locator('.bank-preview-count').innerText()).replace(/\s+/g, ' ').trim();
    const cards2 = await page.locator('.ant-drawer-content .m-card').count();
    check('筛选单选后显示共 100 题 / 已显示 30 题', /共 100 题 · 已显示 30 题/.test(cnt2) && cards2 === 30, `${cnt2} cards=${cards2}`);
    await page.locator('.bank-preview-more button').click();
    await page.waitForTimeout(700);
    const cnt3 = (await page.locator('.bank-preview-count').innerText()).replace(/\s+/g, ' ').trim();
    check('单选筛选下加载更多到 60 题', /共 100 题 · 已显示 60 题/.test(cnt3), cnt3);
    await page.locator('.ant-drawer-close').click();
    await page.waitForTimeout(300);

    /* ---------- 3. 发布中心题库预览同样支持加载更多 ---------- */
    await page.goto(BASE + '/publish', { waitUntil: 'load' });
    await waitFor(page, '题库发放');
    await page.waitForTimeout(800);
    await page.locator('.kb-pill-btn').filter({ hasText: /^预览$/ }).first().click();
    await page.locator('.bank-preview-count').waitFor({ timeout: 10000 });
    await page.waitForTimeout(400);
    const pcnt0 = (await page.locator('.bank-preview-count').innerText()).replace(/\s+/g, ' ').trim();
    check('发布中心题库预览 共 420 题 / 已显示 25 题', /共 420 题 · 已显示 25 题/.test(pcnt0), pcnt0);
    await page.locator('.bank-preview-more button').click();
    await page.waitForTimeout(800);
    const pcnt1 = (await page.locator('.bank-preview-count').innerText()).replace(/\s+/g, ' ').trim();
    check('发布中心加载更多后 已显示 50 题', /已显示 50 题/.test(pcnt1), pcnt1);

    check('全程无控制台报错', errors.length === 0, errors.slice(0, 3).join(' || '));
    await ctx.close();
  } catch (e) {
    console.error('TEST ERROR:', e && e.stack || e);
    results.push({ name: 'EXCEPTION', pass: false, extra: String(e && e.message || e) });
  } finally {
    await browser.close();
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
  if (failed.length) process.exitCode = 1;
})();

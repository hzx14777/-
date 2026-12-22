/**
 * 第三批移动端验收（AI 命题工作台 / 文档库）
 * BASE 走本机 BFF，admin/123456。全程只做「可回滚」的动作：
 * 生成的试卷在用例末尾经 UI 删除；AI 命题任务用接口 mock，不写入题库。
 */
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/mobile-batch3';
fs.mkdirSync(OUT, { recursive: true });

let pass = 0;
let fail = 0;
const errors = [];
const badAssets = [];

function ck(cond, name, extra = '') {
  if (cond) {
    pass++;
    console.log('PASS', name);
  } else {
    fail++;
    console.log('FAIL', name, extra);
  }
}

async function login(ctx) {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  p.on('response', (r) => {
    const u = r.url();
    if (r.status() >= 400 && /\/assets\/|\.js$|\.css$/.test(u)) badAssets.push(`${r.status()} ${u}`);
  });
  await p.goto(`${BASE}/yj/login`, { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(800);
  await p.locator('input').first().fill('admin');
  await p.locator('input[type=password]').fill('123456');
  await p.locator('button').filter({ hasText: '登' }).first().click();
  await p.waitForURL((u) => !/\/login/.test(u.toString()), { timeout: 60000 });
  await p.waitForTimeout(1500);
  return p;
}

async function go(p, route, wait = 2000) {
  await p.goto(`${BASE}/yj/${route}`, { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(wait);
}

const openDrawer = (p) => p.locator('.ant-drawer-open').last();

(async () => {
  const browser = await chromium.launch({ headless: true });

  /* ---------------- 移动端 ---------------- */
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  const p = await login(mctx);

  /* ---------- 文档库：选题组卷 ---------- */
  await go(p, 'doclib');
  ck((await p.locator('.m-unsupported').count()) === 0, '文档库不再走电脑端兜底');
  ck((await p.locator('.m-sc-title h2').innerText()).includes('文档库'), '移动页标题为「文档库」');
  const tabLabels = await p.locator('.m-dl-tabs .m-chip').allInnerTexts();
  ck(tabLabels.length === 2 && tabLabels.join('|').includes('选题组卷'), '两个页签：选题组卷 / 试卷练习库', tabLabels.join('|'));
  const courseChips = await p.locator('.m-dl-cat-row').first().locator('.m-chip').count();
  ck(courseChips >= 2, '学科 chips 已渲染（含全部）', String(courseChips));
  const scope0 = await p.locator('.m-dl-scope').innerText();
  ck(/共\s*\d+\s*题/.test(scope0), '分类范围显示题目总数', scope0);
  const cards = await p.locator('.m-dl-card').count();
  ck(cards > 0, '题目卡已渲染', String(cards));
  const ovf0 = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ck(ovf0 <= 1, '390 宽无横向溢出', String(ovf0));
  await p.screenshot({ path: `${OUT}/01-文档库-选题组卷.png`, fullPage: false });

  // 选学科 → 出现章节
  const firstCourse = p.locator('.m-dl-cat-row').first().locator('.m-chip').nth(1);
  const courseName = await firstCourse.innerText();
  await firstCourse.click();
  await p.waitForTimeout(900);
  ck((await p.locator('.m-dl-cat-row').count()) >= 2, '选学科后出现章节 chips');
  const chapterChip = p.locator('.m-dl-cat-row').nth(1).locator('.m-chip').nth(1);
  const hasChapter = (await chapterChip.count()) > 0;
  ck(hasChapter, '章节 chips 可选');
  if (hasChapter) {
    const chName = await chapterChip.innerText();
    await chapterChip.click();
    await p.waitForTimeout(900);
    const scope1 = await p.locator('.m-dl-scope').innerText();
    ck(scope1.includes(chName.trim().split(' ')[0]), '点章节后范围含该章节名', scope1);
    await p.screenshot({ path: `${OUT}/02-文档库-分类下钻.png`, fullPage: false });
  }

  // 勾选题目 → 组卷篮 → 生成试卷
  const addBtn = p.locator('.m-dl-card .m-mg-act.primary:not([disabled])').first();
  const addCount = await addBtn.count();
  ck(addCount > 0, '存在可加入组卷篮的题目');
  if (addCount > 0) {
    await addBtn.click();
    await p.waitForTimeout(400);
    ck((await p.locator('.m-dl-bar').count()) === 1, '勾选后出现吸底组卷篮');
    const barText = await p.locator('.m-dl-bar-info').innerText();
    ck(/1\s*题/.test(barText.replace(/\s+/g, ' ')), '组卷篮计数为 1', barText);
    await p.screenshot({ path: `${OUT}/02b-文档库-吸底组卷篮.png`, fullPage: false });

    await p.locator('.m-dl-bar .m-gr-submit').click();
    await p.waitForTimeout(700);
    const basket = openDrawer(p);
    ck((await basket.count()) > 0, '组卷篮面板打开');
    ck((await basket.locator('.m-dl-basket-item').count()) === 1, '组卷篮内列出 1 道题');
    await p.screenshot({ path: `${OUT}/03-文档库-组卷篮.png`, fullPage: false });

    await basket.locator('button', { hasText: '生成试卷' }).first().click();
    await p.waitForTimeout(700);
    const compose = openDrawer(p);
    const titleVal = await compose.locator('input').first().inputValue();
    ck(titleVal.includes('试卷'), '组卷表单名称默认「xx试卷 日期」', titleVal);
    ck((await compose.locator('.m-pb-two input').first().inputValue()) === '1 题', '题量显示 1 题');
    await p.screenshot({ path: `${OUT}/04-文档库-组卷参数.png`, fullPage: false });

    await compose.locator('.m-gr-submit').click();
    await p.waitForTimeout(2600);
    const previewDrawer = openDrawer(p);
    ck((await p.locator('.m-dl-preview .yj-paper').count()) > 0, '生成后自动打开试卷预览');
    const paperText = await p.locator('.m-dl-preview .yj-paper').innerText();
    ck(paperText.includes('姓名'), '预览渲染试卷抬头（押印栏）');
    ck((await p.locator('.m-dl-preview-foot .m-mg-act').count()) === 3, '预览底部有 HTML / Word / 打印');
    await p.screenshot({ path: `${OUT}/05-文档库-试卷预览.png`, fullPage: false });
    await p.locator('.m-drawer .ant-drawer-close').last().click();
    await p.waitForTimeout(600);

    // 生成后自动切到「试卷/练习库」
    ck((await p.locator('.m-dl-tabs .m-chip.on').innerText()).includes('练习库'), '生成后切到试卷 / 练习库页签');
    const docStatText = await p.locator('.m-dl-stats').innerText();
    ck(/5/.test(docStatText), '文档总数 +1（4 → 5）', docStatText.replace(/\s+/g, ' '));
    await p.waitForTimeout(800);
    await p.screenshot({ path: `${OUT}/06-文档库-试卷练习库.png`, fullPage: false });

    // 删除刚生成的文档（回滚本轮数据）
    const firstDocCard = p.locator('.m-dl-page-plain .m-mg-card').first();
    const firstDocTitle = await firstDocCard.locator('.m-mg-top b').innerText();
    ck(firstDocTitle.trim() === titleVal.trim(), '新建文档排在列表首位', `${firstDocTitle} vs ${titleVal}`);
    await firstDocCard.locator('.m-mg-act.danger').click();
    await p.waitForTimeout(600);
    await p.locator('.ant-modal-confirm-btns .ant-btn-dangerous, .ant-modal-confirm-btns .ant-btn-primary').last().click();
    await p.waitForTimeout(1800);
    const docStatAfter = await p.locator('.m-dl-stats').innerText();
    ck(/4/.test(docStatAfter.replace(/\s+/g, ' ')), '删除后文档总数回到 4', docStatAfter.replace(/\s+/g, ' '));
  }

  // 导出面板
  const docCard2 = p.locator('.m-dl-page-plain .m-mg-card').first();
  await docCard2.locator('button', { hasText: '导出' }).click();
  await p.waitForTimeout(600);
  const exportSheet = openDrawer(p);
  const exportText = await exportSheet.innerText();
  ck(exportText.includes('HTML') && exportText.includes('Word'), '导出面板提供 HTML / Word 两种方式');
  await p.locator('.m-drawer .ant-drawer-close').last().click();
  await p.waitForTimeout(400);

  // 预览既有文档
  await docCard2.locator('button', { hasText: '预览' }).click();
  await p.waitForTimeout(1400);
  const paper2 = await p.locator('.m-dl-preview .yj-paper').innerText();
  ck(paper2.length > 80, '既有试卷预览有正文内容', String(paper2.length));
  const ovfPreview = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ck(ovfPreview <= 1, '预览页无横向溢出', String(ovfPreview));
  await p.screenshot({ path: `${OUT}/07-文档库-既有试卷预览.png`, fullPage: false });
  await p.locator('.m-drawer .ant-drawer-close').last().click();
  await p.waitForTimeout(400);

  // 管理员新增题目表单
  await p.locator('.m-dl-tabs .m-chip').first().click();
  await p.waitForTimeout(800);
  await p.locator('.m-mg-link').first().click();
  await p.waitForTimeout(700);
  const qDrawer = openDrawer(p);
  const qText = await qDrawer.innerText();
  ck(qText.includes('题干') && qText.includes('知识点') && qText.includes('正确答案'), '新增题目表单字段齐全', qText.slice(0, 60));
  await p.screenshot({ path: `${OUT}/08-文档库-新增题目.png`, fullPage: false });
  await qDrawer.locator('button', { hasText: '取消' }).first().click();
  await p.waitForTimeout(500);

  /* ---------- AI 命题工作台 ---------- */
  // 接口 mock：命题任务与审核只走 mock，保证不写入真实题库
  const candidates = [
    {
      id: 'cand-mock-1',
      type: 'single',
      difficulty: 'easy',
      stem: '在关系数据库中，用于唯一标识一条记录的约束是（　）。',
      options: [
        { id: 'A', content: '主键' },
        { id: 'B', content: '外键' },
        { id: 'C', content: '索引' },
        { id: 'D', content: '视图' }
      ],
      answer: 'A',
      analysis: '主键唯一且非空，用于唯一标识一行记录。',
      issues: []
    },
    {
      id: 'cand-mock-2',
      type: 'judge',
      difficulty: 'medium',
      stem: '索引越多，数据库写入性能越好。',
      options: [{ id: 'T', content: '正确' }, { id: 'F', content: '错误' }],
      answer: 'F',
      analysis: '索引会增加写入维护成本。',
      issues: [{ text: '与题库题目相似度 0.93，建议复核' }]
    }
  ];
  let jobCalls = 0;
  let reviewPayload = null;
  await p.route('**/api/v1/ai/jobs', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'OK', message: 'success', data: { jobId: 'job-mock-1' } })
    });
  });
  await p.route('**/api/v1/ai/jobs/job-mock-1', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    jobCalls++;
    const body =
      jobCalls < 3
        ? { status: 'running', progress: { percent: 40, stage: '生成候选', done: false }, candidates: [] }
        : { status: 'completed', progress: { percent: 100, done: true }, candidates };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'OK', message: 'success', data: body }) });
  });
  await p.route('**/api/v1/ai/jobs/job-mock-1/review', async (route) => {
    reviewPayload = JSON.parse(route.request().postData() || '{}');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'OK', message: 'success', data: { created: 1, rejected: 1 } })
    });
  });

  await go(p, 'workbench');
  ck((await p.locator('.m-unsupported').count()) === 0, '命题工作台不再走电脑端兜底');
  ck((await p.locator('.m-wb-step').count()) === 3, '三步步骤条渲染 3 段');
  ck((await p.locator('.m-wb-course').count()) > 0, '课程卡已渲染', String(await p.locator('.m-wb-course').count()));
  await p.screenshot({ path: `${OUT}/09-命题工作台-选章节.png`, fullPage: false });

  await p.locator('.m-wb-course').first().click();
  await p.waitForTimeout(1200);
  const chapCount = await p.locator('.m-wb-chapter').count();
  ck(chapCount > 0, '选课程后列出章节', String(chapCount));
  await p.locator('.m-wb-chapter').first().click();
  await p.waitForTimeout(1200);
  ck((await p.locator('.m-wb-chapter.on').count()) === 1, '章节选中态生效');
  const nextBtn = p.locator('.m-wb-foot .m-gr-submit');
  ck(await nextBtn.isEnabled(), '选中章节后「下一步」可用');
  await nextBtn.click();
  await p.waitForTimeout(700);

  ck((await p.locator('.m-wb-count b').innerText()) === '10', '题量默认 10');
  ck((await p.locator('.m-dl-cat-chips .m-chip').count()) > 0, '知识点 chips 已渲染');
  const kpBtn = p.locator('.m-dl-cat-chips .m-chip').first();
  await kpBtn.click();
  await p.waitForTimeout(300);
  ck((await p.locator('.m-dl-cat-chips .m-chip.on').count()) === 1, '知识点可多选（选中态）');
  await p.locator('.m-wb-count-btn').last().click();
  ck((await p.locator('.m-wb-count b').innerText()) === '11', '题量 +1 生效');
  await p.screenshot({ path: `${OUT}/10-命题工作台-参数.png`, fullPage: false });

  await p.locator('.m-wb-foot .m-gr-submit').click();
  await p.waitForTimeout(600);
  const progText = await p.locator('.m-wb-page').innerText();
  ck(progText.includes('可以离开本页面') && /%/.test(progText), '进入进度态并提示可离开页面', progText.slice(0, 40));
  await p.screenshot({ path: `${OUT}/11-命题工作台-进度.png`, fullPage: false });

  // 离开页面 → 返回：sessionStorage 续上任务（PC 会丢）
  await go(p, 'hall', 1200);
  await go(p, 'workbench', 1600);
  ck((await p.locator('.m-wb-step.on').innerText()).includes('审核'), '离开后返回仍停在审核步（任务续上）');
  await p.waitForTimeout(2200);
  ck((await p.locator('.m-wb-cand').count()) === 2, '候选题卡渲染 2 道', String(await p.locator('.m-wb-cand').count()));
  const candText = await p.locator('.m-wb-cand').first().innerText();
  ck(candText.includes('答案') && candText.includes('自检通过'), '候选卡含答案与自检结论', candText.slice(0, 40));
  ck((await p.locator('.m-wb-cand').nth(1).innerText()).includes('相似度'), '命中告警的候选卡显示告警文案');
  await p.screenshot({ path: `${OUT}/12-命题工作台-审核.png`, fullPage: false });

  // 逐题：第二题淘汰
  await p.locator('.m-wb-cand').nth(1).locator('.m-wb-verdict button').filter({ hasText: '淘汰' }).click();
  await p.waitForTimeout(300);
  ck((await p.locator('.m-wb-cand.reject').count()) === 1, '淘汰后卡片进入 invalid 态（reject）');
  const headText = await p.locator('.m-wb-review-head').innerText();
  ck(/通过\s*1/.test(headText.replace(/\s+/g, ' ')) && /淘汰\s*1/.test(headText.replace(/\s+/g, ' ')), '顶部统计同步为 1 通过 / 1 淘汰', headText.replace(/\s+/g, ' '));

  await p.locator('.m-wb-foot .m-gr-submit').click();
  await p.waitForTimeout(1800);
  ck(!!reviewPayload, '提交审核已发出请求');
  if (reviewPayload) {
    ck(reviewPayload.approve.length === 1 && reviewPayload.approve[0] === 'cand-mock-1', 'approve 载荷正确', JSON.stringify(reviewPayload));
    ck(reviewPayload.reject.length === 1 && reviewPayload.reject[0].id === 'cand-mock-2' && !!reviewPayload.reject[0].reason, 'reject 载荷含 id 与原因', JSON.stringify(reviewPayload));
  }
  ck(/\/yj\/ai-bank/.test(p.url()), '审核完成后跳转 AI 题库', p.url());

  /* ---------------- 桌面端（PC 渲染不受影响） ---------------- */
  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const dp = await login(dctx);
  await dp.goto(`${BASE}/yj/doclib`, { waitUntil: 'load' });
  await dp.waitForTimeout(2200);
  ck((await dp.locator('.yj-doclib').count()) === 1, '桌面 /doclib 仍是三栏（分类树 + 表格 + 组卷篮）');
  ck((await dp.locator('.ant-tree').count()) > 0, '桌面分类树仍在');
  ck((await dp.locator('.m-dl-tabs').count()) === 0, '桌面无移动端页签');
  await dp.screenshot({ path: `${OUT}/13-桌面-文档库.png`, fullPage: false });

  await dp.goto(`${BASE}/yj/workbench`, { waitUntil: 'load' });
  await dp.waitForTimeout(2200);
  ck((await dp.locator('.yj-steps').count()) === 1, '桌面 /workbench 仍是步骤条版式');
  ck((await dp.locator('.m-wb-steps').count()) === 0, '桌面无移动端胶囊步骤条');
  await dp.screenshot({ path: `${OUT}/14-桌面-命题工作台.png`, fullPage: false });

  const menuCount = await dp.locator('.yj-nav-item, .yj-side a, aside a').count();
  ck(menuCount === 11, '桌面侧栏仍是 11 个入口', String(menuCount));

  /* ---------------- 汇总 ---------------- */
  const realErrors = errors.filter((t) => !/favicon|ResizeObserver/i.test(t));
  ck(realErrors.length === 0, '两端 0 JS 报错', realErrors.slice(0, 3).join(' | '));
  ck(badAssets.length === 0, '0 静态资源加载失败', badAssets.slice(0, 3).join(' | '));

  console.log(`\n==== ${pass} PASS / ${fail} FAIL ====`);
  if (realErrors.length) console.log('JS errors:', realErrors.slice(0, 5));
  if (badAssets.length) console.log('bad assets:', badAssets.slice(0, 5));

  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('SCRIPT ERROR', e);
  process.exit(2);
});

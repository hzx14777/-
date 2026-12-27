/* 验收：教师端「消息通知」卡片默认收起仅保留「题型标签 + 标题 + 下三角箭头」，点击展开详细内容 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `notice-collapse-${Date.now()}`);
const PORT = 18119;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-notice-collapse';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    const src = path.join(BFF, 'data', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
  const d = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
  return {
    total: (d.teacherNotices || []).length,
    unread: (d.teacherNotices || []).filter((n) => !n.read).length,
    titles: (d.teacherNotices || []).map((n) => n.title)
  };
}

async function apiLogin(account) {
  const res = await fetch(`${API_BASE}/api/v1/auth/password/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password: '123456' })
  });
  const j = await res.json().catch(() => null);
  return j?.data?.accessToken || '';
}
async function apiGet(p, token) {
  const res = await fetch(API_BASE + p, { headers: { Authorization: `Bearer ${token}` } });
  return res.json().catch(() => null);
}

async function uiLogin(ctx, account) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(900);
  await page.locator('input').nth(0).fill(account);
  await page.locator('input[type=password]').fill('123456');
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(1800);
  return { page, errors };
}

(async () => {
  const init = prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });

  const browser = await chromium.launch({ headless: true });
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${BASE}/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, serverLog.slice(-200));
    if (!up) return;

    const token = await apiLogin('T1001');
    check('教师账号登录接口成功，通知共 6 条 5 条未读', !!token && init.total === 6 && init.unread === 5, JSON.stringify({ total: init.total, unread: init.unread }));

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const { page, errors } = await uiLogin(ctx, 'T1001');
    await page.goto(`${BASE}/teacher-notices`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('.kb-exam-item').length >= 6, null, { timeout: 15000 });
    await page.waitForTimeout(500);

    const items = page.locator('.kb-exam-item');
    const heads = page.locator('.kb-exam-item .notice-collapse-head');

    /* 1. 初始全部收起：只有标题行，无正文/来源/时间/按钮，且每张卡片带下三角箭头 */
    const collapsed = {
      items: await items.count(),
      heads: await heads.count(),
      bodies: await page.locator('.notice-collapse-body').count(),
      meta: await page.locator('.kb-exam-item .kb-exam-meta').count(),
      foot: await page.locator('.kb-exam-item .kb-exam-foot').count(),
      btns: await page.locator('.kb-exam-item .kb-pill-btn').count(),
      carets: await page.locator('.kb-exam-item .notice-caret').count(),
      openCarets: await page.locator('.kb-exam-item .notice-caret.open').count()
    };
    check('6 张通知卡片默认全部收起（无正文 / 学员来源 / 时间 / 跟进按钮）', collapsed.items === 6 && collapsed.bodies === 0 && collapsed.meta === 0 && collapsed.foot === 0 && collapsed.btns === 0, JSON.stringify(collapsed));
    check('每张卡片右侧都有下三角箭头且初始未旋转', collapsed.carets === 6 && collapsed.openCarets === 0, `carets=${collapsed.carets} open=${collapsed.openCarets}`);
    const firstHeadText = norm(await heads.first().innerText());
    const firstHasTag = /错题逾期|考试作弊告警|异常作答提醒|考试异常预警/.test(firstHeadText);
    check('收起卡片仅保留「题型标签 + 标题」', firstHasTag && firstHeadText.length > 4, firstHeadText.slice(0, 60));
    const headBox = await heads.first().boundingBox();
    const itemBox = await items.first().boundingBox();
    check('收起后卡片仅保留标签行 + 标题，高度明显变矮（不超过 150px）', !!headBox && !!itemBox && itemBox.height <= 150, `itemH=${Math.round(itemBox?.height || 0)} headH=${Math.round(headBox?.height || 0)}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-collapsed.png') });

    /* 以页面实际顺序定位「错题逾期」与「作弊告警」卡片下标 */
    const headTexts = [];
    for (let i = 0; i < 6; i += 1) headTexts.push(norm(await heads.nth(i).innerText()));
    const overdueIdx = Math.max(0, headTexts.findIndex((t) => /错题逾期/.test(t)));
    const cheatIdx = Math.max(0, headTexts.findIndex((t) => /作弊告警/.test(t)));

    /* 2. 点击第一张卡片的箭头/标题行 → 展开详细信息，箭头旋转 */
    await heads.first().click();
    await page.locator('.notice-collapse-body').first().waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    const expanded = {
      bodies: await page.locator('.notice-collapse-body').count(),
      meta: await items.first().locator('.kb-exam-meta').count(),
      contentText: norm(await items.first().locator('.notice-collapse-body').innerText()),
      aria: await heads.first().getAttribute('aria-expanded'),
      caretOpen: await items.first().locator('.notice-caret.open').count()
    };
    check('点击第一张卡片后展开：正文、学员/来源、时间与「标记已跟进」按钮出现', expanded.bodies === 1 && expanded.meta === 1 && expanded.contentText.length > 20 && /标记已跟进|已跟进/.test(expanded.contentText), expanded.contentText.slice(0, 50));
    check('展开后箭头容器标识 aria-expanded=true 且箭头旋转', expanded.aria === 'true' && expanded.caretOpen === 1, `aria=${expanded.aria} caret=${expanded.caretOpen}`);
    check('展开第 1 张时其余 5 张仍保持收起', (await page.locator('.kb-exam-item').nth(1).locator('.notice-collapse-body').count()) === 0, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '02-first-expanded.png') });

    /* 3. 可同时展开多张，互不影响 */
    await heads.nth(1).click();
    await page.waitForTimeout(300);
    check('点击第二张卡片可独立展开（多张同时展开）', (await page.locator('.notice-collapse-body').count()) === 2 && (await heads.nth(1).getAttribute('aria-expanded')) === 'true', `bodies=${await page.locator('.notice-collapse-body').count()}`);

    /* 4. 再次点击第一张 → 收起，第二张保持展开 */
    await heads.first().click();
    await page.waitForTimeout(300);
    check('再次点击第一张收起详情，第二张不受影响', (await page.locator('.notice-collapse-body').count()) === 1 && (await heads.nth(1).getAttribute('aria-expanded')) === 'true' && (await heads.first().getAttribute('aria-expanded')) === 'false', '');
    await heads.nth(1).click();
    await page.waitForTimeout(250);

    /* 5. 展开「错题逾期」卡片，验证内部「标记已跟进 ↔ 已跟进」仍可用且展开状态保持 */
    const overdueItem = items.nth(overdueIdx);
    await heads.nth(overdueIdx).click();
    await overdueItem.locator('.notice-collapse-body').waitFor({ timeout: 5000 });
    await overdueItem.locator('.kb-pill-btn.pri').click();
    await overdueItem.locator('.kb-pill-btn.done').waitFor({ timeout: 6000 });
    await page.waitForTimeout(450);
    check('展开卡片内点「标记已跟进」变为「已跟进」，卡片保持展开', norm(await overdueItem.locator('.kb-pill-btn.done').innerText()) === '已跟进' && (await overdueItem.locator('.notice-collapse-body').count()) === 1 && (await overdueItem.locator('.kb-tag.blue').count()) === 0, '');
    await overdueItem.locator('.kb-pill-btn.done').click();
    await overdueItem.locator('.kb-pill-btn.pri').waitFor({ timeout: 6000 });
    await page.waitForTimeout(450);
    check('再次点「已跟进」恢复未读，卡片仍保持展开并重新显示未读标记', (await overdueItem.locator('.kb-tag.blue').count()) === 1 && (await overdueItem.locator('.notice-collapse-body').count()) === 1, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-overdue-expanded.png') });

    /* 6. 展开一张作弊告警卡片查看详细信息，并确认箭头再次点击可收起 */
    const cheatItem = items.nth(cheatIdx);
    await heads.nth(cheatIdx).click();
    await cheatItem.locator('.kb-exam-foot').waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    const cheatBody = norm(await cheatItem.locator('.notice-collapse-body').innerText());
    check('作弊告警卡片展开后显示考生、考试与判定信息', /考生：/.test(cheatBody) && /考试：/.test(cheatBody) && /触发方式：/.test(cheatBody), cheatBody.slice(0, 60));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-cheat-expanded.png') });
    await heads.nth(cheatIdx).click();
    await page.waitForTimeout(300);
    check('再次点击作弊告警标题行可收起', (await cheatItem.locator('.notice-collapse-body').count()) === 0 && (await cheatItem.locator('.notice-caret.open').count()) === 0, '');

    /* 7. 「全部已读」 → 全部标为已跟进；已展开卡片保持展开 */
    await page.locator('.notice-read-all').click();
    await page.waitForFunction(() => !document.querySelector('.kb-exam-item .kb-tag.blue'), null, { timeout: 8000 });
    await page.waitForTimeout(500);
    const api = await apiGet('/api/v1/v2/teacher/notices', token);
    const expandedNow = await page.locator('.notice-collapse-body').count();
    check('点「全部已读」后 6 条全部已跟进，已展开的卡片仍保持展开', api?.data?.unreadCount === 0 && (api?.data?.items || []).every((n) => n.read) && expandedNow >= 1, `unread=${api?.data?.unreadCount} expanded=${expandedNow}`);
    check('全部已跟进后卡片仍保持收起式标题行（未读数清零、全部已读按钮置灰）', /全部已跟进/.test(await page.locator('.m-card').first().innerText()) && !(await page.locator('.notice-read-all').isEnabled()), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '05-all-read.png') });

    /* 8. 筛选切换后仍为收起态（除已展开的那张） */
    await page.locator('.m-chip').filter({ hasText: '错题重写逾期' }).click();
    await page.waitForTimeout(400);
    const overdueCards = await page.locator('.kb-exam-item').count();
    const overdueFilterOpen = await page.locator('.kb-exam-item .notice-collapse-body').count();
    check('切换到「错题重写逾期」筛选后列表仅为该类型且保持收起/展开状态一致', overdueCards === 2 && overdueFilterOpen <= 1, `cards=${overdueCards} open=${overdueFilterOpen}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-filter-overdue.png') });

    check('教师端无控制台报错', errors.length === 0, errors.slice(0, 2).join(' || '));
    await ctx.close();
  } catch (e) {
    console.error('ERROR', (e && e.stack) || e);
    results.push({ name: 'EXC', pass: false, extra: String(e && e.message) });
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((x) => !x.pass).length;
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - fail} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();

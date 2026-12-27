/* 验收：教师端「消息通知」标记已跟进可再次点击恢复未读 + 全部已读；管理员端「通知收件箱」标记已读同样可恢复 + 全部已读 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `notice-toggle-${Date.now()}`);
const PORT = 18118;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-notice-toggle';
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
    teacherUnread: (d.teacherNotices || []).filter((n) => !n.read).length,
    teacherTotal: (d.teacherNotices || []).length,
    adminUnread: (d.adminNotices || []).filter((n) => !n.read).length,
    adminTotal: (d.adminNotices || []).length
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
    check('测试服务启动', up, serverLog.slice(-300));
    if (!up) return;

    const teacherToken = await apiLogin('T1001');
    const adminToken = await apiLogin('admin');
    check('教师 / 管理员登录接口均成功', !!teacherToken && !!adminToken, '');
    check('初始数据：教师端 5 未读 / 6 条，管理员端 3 未读 / 3 条', init.teacherUnread === 5 && init.teacherTotal === 6 && init.adminUnread === 3 && init.adminTotal === 3, JSON.stringify(init));

    /* ================= 教师端：消息通知 ================= */
    const tctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const { page: tpage, errors: terrors } = await uiLogin(tctx, 'T1001');
    await tpage.goto(`${BASE}/teacher-notices`, { waitUntil: 'load', timeout: 30000 });
    await tpage.waitForFunction(() => document.querySelectorAll('.kb-exam-item').length >= 6, null, { timeout: 15000 });
    await tpage.waitForTimeout(500);
    /* 卡片默认收起，逐张展开标题行查看详情与「标记已跟进」按钮 */
    const tHeads = tpage.locator('.kb-exam-item .notice-collapse-head');
    const tHeadCount = await tHeads.count();
    for (let i = 0; i < tHeadCount; i += 1) { await tHeads.nth(i).click(); await tpage.waitForTimeout(60); }
    await tpage.waitForTimeout(350);

    const tHead = tpage.locator('.m-card').first();
    const tHeadText = () => tHead.innerText().then(norm);
    const tItems = tpage.locator('.kb-exam-item');
    let unreadTags = await tpage.locator('.kb-exam-item .kb-tag.blue').count();
    let priBtns = await tpage.locator('.kb-exam-item .kb-pill-btn.pri').count();
    let doneBtns = await tpage.locator('.kb-exam-item .kb-pill-btn.done').count();
    check('教师端通知中心展示 5 条未读，未读卡片为「标记已跟进」按钮', /5 条未读/.test(await tHeadText()) && unreadTags === 5 && priBtns === 5, `head=${(await tHeadText()).slice(0, 40)} unreadTags=${unreadTags} pri=${priBtns}`);
    check('已跟进的卡片显示可点击的「已跟进」按钮（非纯文字）', doneBtns === 1 && norm(await tpage.locator('.kb-exam-item .kb-pill-btn.done').first().innerText()) === '已跟进', `done=${doneBtns}`);
    check('通知中心头部提供「全部已读」按钮', (await tpage.locator('.notice-read-all').count()) === 1 && /全部已读/.test(norm(await tpage.locator('.notice-read-all').innerText())) && (await tpage.locator('.notice-read-all').isEnabled()), norm(await tpage.locator('.notice-read-all').innerText()));
    await tpage.screenshot({ path: path.join(SHOT_DIR, '01-teacher-initial.png'), fullPage: false });

    /* 1. 点击第一张未读卡片的「标记已跟进」→ 变为可点击的「已跟进」 */
    const tFirst = tItems.first();
    await tFirst.locator('.kb-pill-btn.pri').click();
    await tFirst.locator('.kb-pill-btn.done').waitFor({ timeout: 6000 });
    await tpage.waitForTimeout(450);
    check('教师端点「标记已跟进」后按钮变为「已跟进」且卡片未读标记消失', norm(await tFirst.locator('.kb-pill-btn.done').innerText()) === '已跟进' && (await tFirst.locator('.kb-tag.blue').count()) === 0 && /4 条未读/.test(await tHeadText()), `head=${await tHeadText()}`);
    let tApi = await apiGet('/api/v1/v2/teacher/notices', teacherToken);
    const firstNotice = (tApi?.data?.items || [])[0];
    check('服务端已记录该通知 read=true（已读跟进）', firstNotice && firstNotice.read === true && !!firstNotice.readAt, `${firstNotice?.id} read=${firstNotice?.read}`);
    await tpage.screenshot({ path: path.join(SHOT_DIR, '02-teacher-marked.png'), fullPage: false });

    /* 2. 再次点击「已跟进」→ 恢复为未读，按钮回到「标记已跟进」 */
    await tFirst.locator('.kb-pill-btn.done').click();
    await tFirst.locator('.kb-pill-btn.pri').waitFor({ timeout: 6000 });
    await tpage.waitForTimeout(450);
    check('再次点击「已跟进」恢复为未读，按钮回到「标记已跟进」', norm(await tFirst.locator('.kb-pill-btn.pri').innerText()) === '标记已跟进' && (await tFirst.locator('.kb-tag.blue').count()) === 1 && /5 条未读/.test(await tHeadText()), `head=${await tHeadText()}`);
    tApi = await apiGet('/api/v1/v2/teacher/notices', teacherToken);
    check('服务端已恢复该通知 read=false', tApi?.data?.items?.[0]?.read === false && !tApi?.data?.items?.[0]?.readAt, `read=${tApi?.data?.items?.[0]?.read}`);

    /* 3. 点击「全部已读」→ 全部通知标为已跟进 */
    await tpage.locator('.notice-read-all').click();
    await tpage.waitForFunction(() => !document.querySelector('.kb-exam-item .kb-tag.blue'), null, { timeout: 8000 });
    await tpage.waitForTimeout(500);
    const tAllDone = await tpage.locator('.kb-exam-item .kb-pill-btn.done').count();
    const tAllUnread = await tpage.locator('.kb-exam-item .kb-tag.blue').count();
    tApi = await apiGet('/api/v1/v2/teacher/notices', teacherToken);
    const tAllReadServer = (tApi?.data?.items || []).every((n) => n.read);
    check('教师端点「全部已读」后 6 条通知全部标为已跟进', tAllDone === 6 && tAllUnread === 0 && /全部已跟进/.test(await tHeadText()), `done=${tAllDone} unread=${tAllUnread} head=${await tHeadText()}`);
    check('服务端教师通知全部 read=true 且 unreadCount=0', tAllReadServer && tApi?.data?.unreadCount === 0, `unreadCount=${tApi?.data?.unreadCount}`);
    check('全部已跟进后「全部已读」按钮置灰不可重复点击', !(await tpage.locator('.notice-read-all').isEnabled()), '');
    await tpage.screenshot({ path: path.join(SHOT_DIR, '03-teacher-all-read.png'), fullPage: false });

    /* 4. 全部已读后仍可单独点「已跟进」恢复未读 → 再点「全部已读」再次清零 */
    await tItems.first().locator('.kb-pill-btn.done').click();
    await tItems.first().locator('.kb-pill-btn.pri').waitFor({ timeout: 6000 });
    await tpage.waitForTimeout(450);
    tApi = await apiGet('/api/v1/v2/teacher/notices', teacherToken);
    check('全部已读后仍可点击「已跟进」恢复单条未读', /1 条未读/.test(await tHeadText()) && tApi?.data?.unreadCount === 1 && (await tpage.locator('.notice-read-all').isEnabled()), `head=${await tHeadText()} unread=${tApi?.data?.unreadCount}`);
    await tpage.locator('.notice-read-all').click();
    await tpage.waitForFunction(() => !document.querySelector('.kb-exam-item .kb-tag.blue'), null, { timeout: 8000 });
    await tpage.waitForTimeout(450);
    tApi = await apiGet('/api/v1/v2/teacher/notices', teacherToken);
    check('恢复未读后再次点「全部已读」再次全部标为已跟进', tApi?.data?.unreadCount === 0, `unread=${tApi?.data?.unreadCount}`);
    check('教师端无控制台报错', terrors.length === 0, terrors.slice(0, 2).join(' || '));
    await tctx.close();

    /* ================= 管理员端：异常分析 → 通知收件箱 ================= */
    const actx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const { page: apage, errors: aerrors } = await uiLogin(actx, 'admin');
    await apage.goto(`${BASE}/anomalies`, { waitUntil: 'load', timeout: 30000 });
    await apage.getByText('通知收件箱', { exact: false }).first().waitFor({ timeout: 15000 });
    await apage.waitForTimeout(700);
    const inbox = apage.locator('.m-card.notice-inbox').first();
    const inboxText = () => inbox.innerText().then(norm);
    /* 统一通知收件箱：异常（3 条，2 条待确认未读）+ 作弊告警（3 条未读，已与页面切换记录合并） = 6 条 / 5 条未读 */
    check('管理员端通知收件箱初始 5 条未读、6 条统一通知，且全部默认折叠', /5 条未读/.test(await inboxText()) && (await inbox.locator('.notice-inbox-item').count()) === 6 && (await inbox.locator('.notice-inbox-body').count()) === 0, (await inboxText()).slice(0, 40));
    check('管理员端通知收件箱提供「全部已读」按钮', (await inbox.locator('.notice-read-all').count()) === 1 && (await inbox.locator('.notice-read-all').isEnabled()), norm(await inbox.locator('.notice-read-all').innerText()));
    await apage.screenshot({ path: path.join(SHOT_DIR, '04-admin-initial.png'), fullPage: false });

    /* 5a. 管理员端单条异常通知（待确认）标记已读 ↔ 恢复未读 */
    const w1Row = inbox.locator('.notice-inbox-item').filter({ hasText: /王思远（2023013）.*第01周/ }).first();
    await w1Row.locator('.notice-inbox-head').click();
    await w1Row.locator('.notice-read-toggle.pri').waitFor({ timeout: 4000 });
    await w1Row.locator('.notice-read-toggle.pri').click();
    await w1Row.locator('.notice-read-toggle.done').waitFor({ timeout: 6000 });
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && /4 条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(400);
    let aAnomApi = await apiGet('/api/v1/v2/admin/anomalies?examId=ALL', adminToken);
    let w1Server = (aAnomApi?.data?.items || []).find((a) => a.id === 'anom_real_1');
    check('管理员端异常通知点「标记已读」：未读数 5→4，服务端 anomaly.read=true，按钮变为可点击「已读」', w1Server?.read === true && !!w1Server?.readAt && (await w1Row.locator('.notice-read-toggle.done').count()) === 1, `read=${w1Server?.read}`);
    await w1Row.locator('.notice-read-toggle.done').click();
    await w1Row.locator('.notice-read-toggle.pri').waitFor({ timeout: 6000 });
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && /5 条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(400);
    aAnomApi = await apiGet('/api/v1/v2/admin/anomalies?examId=ALL', adminToken);
    w1Server = (aAnomApi?.data?.items || []).find((a) => a.id === 'anom_real_1');
    check('管理员端再次点击异常「已读」恢复未读：未读数 4→5，服务端 anomaly.read=false', w1Server?.read === false && !w1Server?.readAt && (await w1Row.locator('.notice-read-toggle.pri').count()) === 1, `read=${w1Server?.read}`);

    /* 5b. 管理员端单条作弊告警通知标记已读 ↔ 恢复未读 */
    const cheatRow = inbox.locator('.notice-inbox-item').filter({ hasText: /张予安（2023011）.*第01周/ }).first();
    await cheatRow.locator('.notice-inbox-head').click();
    await cheatRow.locator('.notice-read-toggle.pri').waitFor({ timeout: 4000 });
    await cheatRow.locator('.notice-read-toggle.pri').click();
    await cheatRow.locator('.notice-read-toggle.done').waitFor({ timeout: 6000 });
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && /4 条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(400);
    let aApi = await apiGet('/api/v1/v2/admin/notices', adminToken);
    check('管理员端作弊告警点「标记已读」后变为可点击「已读」，未读数 5→4，服务端 unreadCount=2', /4 条未读/.test(await inboxText()) && (await cheatRow.locator('.notice-read-toggle.done').count()) === 1 && aApi?.data?.unreadCount === 2 && (aApi?.data?.items || []).filter((n) => n.type === 'exam_cheat' && n.read).length === 1, `unread=${aApi?.data?.unreadCount}`);
    await cheatRow.locator('.notice-read-toggle.done').click();
    await cheatRow.locator('.notice-read-toggle.pri').waitFor({ timeout: 6000 });
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && /5 条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(400);
    aApi = await apiGet('/api/v1/v2/admin/notices', adminToken);
    check('管理员端再次点击作弊告警「已读」恢复未读，按钮回到「标记已读」，服务端 unreadCount=3', aApi?.data?.unreadCount === 3 && (await cheatRow.locator('.notice-read-toggle.pri').count()) === 1, `unread=${aApi?.data?.unreadCount}`);
    await apage.screenshot({ path: path.join(SHOT_DIR, '05-admin-marked.png'), fullPage: false });

    /* 6. 管理员端「全部已读」→ 异常与通知全部已读；再点「已读」可恢复；再全部已读 */
    await inbox.locator('.notice-read-all').click();
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && !card.querySelector('.notice-inbox-dot:not(.off)') && !/条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '') && !!card.querySelector('.notice-read-all:disabled');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(450);
    aApi = await apiGet('/api/v1/v2/admin/notices', adminToken);
    aAnomApi = await apiGet('/api/v1/v2/admin/anomalies?examId=ALL', adminToken);
    check('管理员端点「全部已读」后异常通知与系统通知全部已读且按钮置灰', (aApi?.data?.items || []).every((n) => n.read) && aApi?.data?.unreadCount === 0 && (aAnomApi?.data?.items || []).every((a) => a.read === true) && (await cheatRow.locator('.notice-read-toggle.done').count()) === 1 && !(await apage.locator('.notice-read-all').isEnabled()), `noticeUnread=${aApi?.data?.unreadCount}`);
    await apage.screenshot({ path: path.join(SHOT_DIR, '06-admin-all-read.png'), fullPage: false });

    await cheatRow.locator('.notice-read-toggle.done').click();
    await cheatRow.locator('.notice-read-toggle.pri').waitFor({ timeout: 6000 });
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && /1 条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '') && !!card.querySelector('.notice-read-all:not(:disabled)');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(450);
    aApi = await apiGet('/api/v1/v2/admin/notices', adminToken);
    check('管理员端全部已读后仍可点击「已读」恢复单条未读', aApi?.data?.unreadCount === 1 && (await apage.locator('.notice-read-all').isEnabled()), `unread=${aApi?.data?.unreadCount}`);
    await inbox.locator('.notice-read-all').click();
    await apage.waitForFunction(() => {
      const card = document.querySelector('.m-card.notice-inbox');
      return card && !/条未读/.test(card.querySelector('.notice-inbox-top')?.textContent || '') && !!card.querySelector('.notice-read-all:disabled');
    }, null, { timeout: 8000 });
    await apage.waitForTimeout(450);
    aApi = await apiGet('/api/v1/v2/admin/notices', adminToken);
    aAnomApi = await apiGet('/api/v1/v2/admin/anomalies?examId=ALL', adminToken);
    check('管理员端恢复未读后再次点「全部已读」再次全部已读', aApi?.data?.unreadCount === 0 && (aAnomApi?.data?.items || []).every((a) => a.read === true), `unread=${aApi?.data?.unreadCount}`);
    check('管理员端无控制台报错', aerrors.length === 0, aerrors.slice(0, 2).join(' || '));
    await actx.close();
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

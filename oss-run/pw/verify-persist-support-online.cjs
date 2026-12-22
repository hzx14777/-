/* 在线 Web + BFF 验收：客服接口权限/存储、三端入口、学生提交后管理员端首页实时收到并回复 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/persist-support-online-test';
const DATA = path.join(TMP, 'data');
const PORT = 18121;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-persist-support-online';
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
  /* 从干净的客服反馈数据开始 */
  const v2File = path.join(DATA, 'v2-domain.json');
  if (fs.existsSync(v2File)) {
    const j = JSON.parse(fs.readFileSync(v2File, 'utf8'));
    j.feedback = [];
    fs.writeFileSync(v2File, JSON.stringify(j, null, 2), 'utf8');
  }
}

async function api(p, token, body, method) {
  const res = await fetch(API_BASE + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: `Bearer ${token}` } : {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', (d) => { log += String(d); });
  server.stderr.on('data', (d) => { log += String(d); });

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
    check('在线测试服务启动', up, up ? '' : log.slice(-400));
    if (!up) return;

    /* ========== 1. BFF 接口与权限 ========== */
    const login = async (account) => (await api('/api/v1/auth/password/login', '', { account, password: '123456' })).data?.data?.accessToken || '';
    const stuToken = await login('2023011');
    const teaToken = await login('T1001');
    const admToken = await login('admin');
    check('三端账号均可登录在线 BFF', !!stuToken && !!teaToken && !!admToken, '');

    const bad = await api('/api/v1/v2/feedback', stuToken, { content: 'a' });
    check('空/过短反馈被拒绝（400）', bad.status === 400 && bad.data?.code === 'BAD_REQUEST', `${bad.status} ${bad.data?.code}`);

    const sub1 = await api('/api/v1/v2/feedback', stuToken, { category: '题库/试卷问题', content: '在线接口测试：题库里有一道题答案疑似有误' });
    check('学生可提交客服反馈', sub1.data?.code === 'OK' && sub1.data?.data?.roleLabel === '学生' && sub1.data?.data?.read === false, sub1.data?.data?.id || '');
    const sub2 = await api('/api/v1/v2/feedback', teaToken, { category: '功能建议', content: '在线接口测试：希望增加导出成绩功能' });
    check('教师可提交客服反馈', sub2.data?.code === 'OK' && sub2.data?.data?.roleLabel === '教师', sub2.data?.data?.id || '');

    const forbid = await api('/api/v1/v2/admin/feedback', stuToken);
    check('非管理员不能读取反馈问题（403）', forbid.status === 403 && forbid.data?.code === 'FORBIDDEN', `${forbid.status} ${forbid.data?.code}`);

    const admList = await api('/api/v1/v2/admin/feedback', admToken);
    check('管理员收到 2 条反馈且未读数 2', admList.data?.code === 'OK' && admList.data?.data?.unreadCount === 2 && admList.data?.data?.items?.length === 2, JSON.stringify({ unread: admList.data?.data?.unreadCount, total: admList.data?.data?.items?.length }));

    const fid = sub1.data?.data?.id;
    const rep = await api(`/api/v1/v2/admin/feedback/${fid}/reply`, admToken, { reply: '在线接口测试：已核实并修正该题答案，感谢反馈' });
    check('管理员回复成功并自动标记已读', rep.data?.code === 'OK' && rep.data?.data?.reply === '在线接口测试：已核实并修正该题答案，感谢反馈' && rep.data?.data?.read === true, rep.data?.data?.repliedAt || '');
    const mine = await api('/api/v1/v2/feedback/mine', stuToken);
    check('学生端可看到管理员回复且未读回复 1', mine.data?.code === 'OK' && mine.data?.data?.unreadReplyCount === 1 && mine.data?.data?.items?.[0]?.reply === '在线接口测试：已核实并修正该题答案，感谢反馈', JSON.stringify({ unread: mine.data?.data?.unreadReplyCount }));
    const readMine = await api('/api/v1/v2/feedback/mine/read', stuToken, {});
    const mine2 = await api('/api/v1/v2/feedback/mine', stuToken);
    check('标记回复已读后未读清零', readMine.data?.code === 'OK' && mine2.data?.data?.unreadReplyCount === 0, '');

    const admList2 = await api('/api/v1/v2/admin/feedback', admToken);
    check('管理员端未读数剩余 1（教师新反馈）', admList2.data?.data?.unreadCount === 1, '');

    /* ========== 2. 在线 Web 三端 UI + 跨设备实时到达 ========== */
    const newCtx = async () => browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const uiLogin = async (ctx, account, landingRe) => {
      const page = await ctx.newPage();
      await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(800);
      await page.locator('input').nth(0).fill(account);
      await page.locator('input[type=password]').fill('123456');
      await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
      await page.waitForTimeout(1800);
      if (landingRe && !landingRe.test(page.url())) await page.waitForTimeout(1200);
      return page;
    };

    const admCtx = await newCtx();
    const admPage = await uiLogin(admCtx, 'admin', /\/publish$/);
    check('在线管理员登录进入发布页且显示反馈问题入口', /\/publish$/.test(new URL(admPage.url()).pathname) && (await admPage.locator('.zm-top .support-btn.admin').count()) === 1, admPage.url());
    await admPage.waitForTimeout(900);
    const badgeBefore = await admPage.locator('.zm-top .support-btn.admin .support-badge').innerText().catch(() => '');
    check('在线管理员首页未读红点初始为 1', badgeBefore === '1', badgeBefore);
    await admPage.screenshot({ path: path.join(SHOT_DIR, '01-online-admin-badge.png'), fullPage: false });

    const stuCtx = await newCtx();
    const stuPage = await uiLogin(stuCtx, '2023011', /\/hall$/);
    check('在线学生首页右上角有反馈问题入口', /\/hall$/.test(new URL(stuPage.url()).pathname) && (await stuPage.locator('.zm-top .support-btn').count()) === 1, stuPage.url());
    await stuPage.locator('.zm-top .support-btn').click();
    await stuPage.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await stuPage.waitForTimeout(400);
    await stuPage.locator('.support-drawer .support-textarea').fill('在线 UI 实时测试：考试中断后无法继续作答');
    await stuPage.locator('.support-drawer .support-submit').click();
    await stuPage.waitForTimeout(900);
    check('在线学生 UI 提交反馈成功', /在线 UI 实时测试/.test(norm(await stuPage.locator('.support-drawer .support-list').innerText())), '');
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '02-online-student-submitted.png'), fullPage: false });

    /* 管理员页面不刷新，等待 SSE 实时把未读数从 1 推到 2 */
    let badgeAfter = '';
    for (let i = 0; i < 30; i += 1) {
      badgeAfter = await admPage.locator('.zm-top .support-btn.admin .support-badge').innerText().catch(() => '');
      if (badgeAfter === '2') break;
      await admPage.waitForTimeout(250);
    }
    check('学生提交后管理员首页未读红点实时变为 2（未刷新）', badgeAfter === '2', badgeAfter);

    await admPage.locator('.zm-top .support-btn.admin').click();
    await admPage.locator('.support-drawer .ant-drawer-content').waitFor({ timeout: 6000 });
    await admPage.waitForTimeout(800);
    const admDrawerText = norm(await admPage.locator('.support-drawer .support-list').innerText());
    check('在线管理员反馈问题列表含学生/教师/实时新反馈', /张予安/.test(admDrawerText) && /陈立群/.test(admDrawerText) && /在线 UI 实时测试/.test(admDrawerText), admDrawerText.slice(0, 120));
    await admPage.screenshot({ path: path.join(SHOT_DIR, '03-online-admin-inbox.png'), fullPage: false });

    const newItem = admPage.locator('.support-drawer .support-item').filter({ hasText: '在线 UI 实时测试' }).first();
    await newItem.locator('.support-mini-btn.pri').click();
    await newItem.locator('.support-reply-box .support-textarea').fill('在线回复：已定位到考试中断问题，请更新应用后重试');
    await newItem.locator('.support-reply-box .support-submit').click();
    await admPage.waitForTimeout(1000);
    check('在线管理员 UI 回复成功', /在线回复：已定位到考试中断问题/.test(norm(await newItem.innerText())) && /已回复/.test(norm(await newItem.innerText())), '');

    await stuPage.waitForTimeout(1200);
    const stuDrawerAfter = norm(await stuPage.locator('.support-drawer .support-list').innerText());
    check('学生端实时看到管理员回复', /在线回复：已定位到考试中断问题/.test(stuDrawerAfter) && /管理员已回复/.test(stuDrawerAfter), stuDrawerAfter.slice(0, 100));
    await stuPage.screenshot({ path: path.join(SHOT_DIR, '04-online-student-reply.png'), fullPage: false });

    const teaCtx = await newCtx();
    const teaPage = await uiLogin(teaCtx, 'T1001', /\/teacher-overview$/);
    check('在线教师首页右上角有反馈问题入口', /\/teacher-overview$/.test(new URL(teaPage.url()).pathname) && (await teaPage.locator('.kb-me-hero .support-btn').count()) === 1, teaPage.url());
    await teaPage.screenshot({ path: path.join(SHOT_DIR, '05-online-teacher-home.png'), fullPage: false });
  } catch (e) {
    check('在线测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

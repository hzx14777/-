/* 验收：通知收件箱折叠展开、三端底部导航去蓝色焦点框、管理员端创建学员/教师账号 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `account-ui-${Date.now()}`);
const PORT = 18134;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-account-ui';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const STAMP = Date.now().toString().slice(-6);
const STU_ACC = `2023${STAMP.slice(-3)}`;
const TCH_ACC = `T2${STAMP.slice(-3)}`;
const STU_NAME = '验收学员甲';
const TCH_NAME = '验收教师甲';

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function loginUI(page, account) {
  let ok = false;
  for (let attempt = 0; attempt < 3 && !ok; attempt += 1) {
    await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    try {
      await page.locator('input').first().waitFor({ timeout: 20000 });
      ok = true;
    } catch {
      await page.waitForTimeout(1500);
    }
  }
  if (!ok) throw new Error('登录页未渲染出输入框');
  await page.waitForTimeout(700);
  await page.locator('input').nth(0).fill(account);
  await page.locator('input[type=password]').fill('123456');
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(2400);
}

async function apiLogin(account, password) {
  const res = await fetch(API_BASE + '/api/v1/auth/password/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password })
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, token: json && json.data && json.data.accessToken, json };
}

(async () => {
  copyTree(path.join(BFF, 'data'), DATA);
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });

  const browser = await chromium.launch({ headless: true });
  let failedCount = 0;
  try {
    let up = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const r = await fetch(`${API_BASE}/api/v1/health`);
        if (r.ok) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, up ? '' : serverLog.slice(-300));
    if (!up) return;

    const adminCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const adminPage = await adminCtx.newPage();
    const adminErrors = [];
    adminPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) adminErrors.push(m.text()); });
    adminPage.on('pageerror', (e) => adminErrors.push('PAGEERROR: ' + e.message));
    await loginUI(adminPage, 'admin');

    /* ============ 1. 管理员「我的」入口 + 创建账号页 ============ */
    await adminPage.goto(`${BASE}/me`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.m-pf-link-row').first().waitFor({ timeout: 15000 });
    const meText = norm(await adminPage.locator('body').innerText());
    check('管理员「我的」页出现「创建学员 / 教师账号」入口', /创建学员 \/ 教师账号/.test(meText) && /批量导入账号/.test(meText), meText.slice(0, 80));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '01-admin-me-entry.png'), fullPage: false });

    await adminPage.locator('.m-pf-link-row').first().click();
    await adminPage.waitForURL(/\/accounts\/create/, { timeout: 10000 });
    await adminPage.locator('.acc-form').waitFor({ timeout: 10000 });
    await adminPage.waitForTimeout(500);
    const pageText = norm(await adminPage.locator('body').innerText());
    check('进入创建账号页（标题与三个必填项提示）', /创建学员 \/ 教师账号/.test(pageText) && /姓名/.test(pageText) && /账号/.test(pageText) && /所在班级/.test(pageText));
    const nameBox = await adminPage.locator('#acc-name').boundingBox();
    const accBox = await adminPage.locator('#acc-account').boundingBox();
    const classBox = await adminPage.locator('.acc-class-list').boundingBox();
    check('表单顺序：姓名 → 账号 → 所在班级', !!nameBox && !!accBox && !!classBox && nameBox.y < accBox.y && accBox.y < classBox.y, `${nameBox && Math.round(nameBox.y)} / ${accBox && Math.round(accBox.y)} / ${classBox && Math.round(classBox.y)}`);
    check('默认选中「学员账号」', /on/.test(await adminPage.locator('.acc-role-seg button').first().getAttribute('class') || ''));
    const selectedCls = norm(await adminPage.locator('.acc-class-item.on').innerText().catch(() => ''));
    check('学员默认班级为 26网安二区（默认班级标记）', /26网安二区/.test(selectedCls) && /默认班级/.test(selectedCls), selectedCls);
    const clsCount = await adminPage.locator('.acc-class-item').count();
    check('所在班级仅保留唯一选项「26网安二区」', clsCount === 1 && /26网安二区/.test(norm(await adminPage.locator('.acc-class-list').innerText())) && !/数据警务学院|网络安全学院/.test(norm(await adminPage.locator('.acc-class-list').innerText())), `count=${clsCount}`);
    check('管理员端不另设班级（无新建班级入口）', !/新建班级|创建班级|新增班级/.test(pageText));
    const pwdPh = await adminPage.locator('#acc-pwd').getAttribute('placeholder');
    check('初始密码说明与选填提示可见', /初始密码（选填）/.test(pageText) && /自动生成 14 位强密码/.test(pwdPh || '') && /至少 10 位/.test(pageText), pwdPh || '');
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '02-create-form-student.png'), fullPage: false });

    /* 校验：空表单提交 */
    await adminPage.locator('.acc-submit').click();
    await adminPage.waitForTimeout(300);
    const errEmpty = norm(await adminPage.locator('.acc-err').innerText().catch(() => ''));
    check('未填写姓名时提示「请填写姓名」', /请填写姓名/.test(errEmpty), errEmpty);

    /* 创建学员：仅填姓名 + 账号，班级保持默认 */
    await adminPage.locator('#acc-name').fill(STU_NAME);
    await adminPage.locator('#acc-account').fill(STU_ACC);
    await adminPage.locator('.acc-submit').click();
    await adminPage.locator('.acc-success').waitFor({ timeout: 12000 });
    await adminPage.waitForTimeout(600);
    const successText = norm(await adminPage.locator('.acc-success').innerText());
    const initPwd = norm(await adminPage.locator('.acc-pwd').innerText());
    check('创建学员成功并展示账号与初始密码', successText.includes(STU_NAME) && successText.includes(STU_ACC) && /学员/.test(successText) && initPwd.length >= 10 && /26网安二区/.test(successText), initPwd);
    check('成功回执提示初始密码仅显示一次', /仅在此处显示一次/.test(successText));
    const recentText = norm(await adminPage.locator('.acc-recent').innerText());
    check('最近创建账号列表出现新学员', recentText.includes(STU_NAME) && recentText.includes(STU_ACC));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '03-create-success-student.png'), fullPage: false });

    /* 用新学员账号 + 初始密码登录 */
    const stuLogin = await apiLogin(STU_ACC, initPwd);
    check('新学员使用初始密码可正常登录', stuLogin.status === 200 && !!stuLogin.token, `status=${stuLogin.status}`);
    if (stuLogin.token) {
      const res = await fetch(`${API_BASE}/api/v1/me`, { headers: { Authorization: `Bearer ${stuLogin.token}` } });
      const me = (await res.json()).data;
      check('新学员会话班级与默认班级一致', me && me.classId === 'cls_2026_wa2' && /26网安二区/.test(me.className || ''), JSON.stringify({ classId: me && me.classId, className: me && me.className }));
    }

    /* 创建教师：唯一班级可选 */
    await adminPage.getByRole('button', { name: '继续创建' }).click();
    await adminPage.waitForTimeout(300);
    await adminPage.locator('.acc-role-seg button').filter({ hasText: '教师账号' }).click();
    await adminPage.waitForTimeout(300);
    const teacherFormText = norm(await adminPage.locator('.acc-form').innerText());
    check('切换教师账号后显示「任教班级」且提示当前仅开放一个班级', /任教班级/.test(teacherFormText) && /当前仅开放/.test(teacherFormText) && /26网安二区/.test(teacherFormText));
    await adminPage.locator('#acc-name').fill(TCH_NAME);
    await adminPage.locator('#acc-account').fill(TCH_ACC);
    /* 单选唯一班级 */
    const clsItems = adminPage.locator('.acc-class-item');
    await clsItems.first().click();
    await adminPage.waitForTimeout(250);
    const onCount = await adminPage.locator('.acc-class-item.on').count();
    check('教师可选择任教班级（唯一选项 26网安二区）', onCount === 1, `selected=${onCount}`);
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '04-create-form-teacher.png'), fullPage: false });
    await adminPage.locator('.acc-submit').click();
    await adminPage.locator('.acc-success').waitFor({ timeout: 12000 });
    await adminPage.waitForTimeout(600);
    const tSuccess = norm(await adminPage.locator('.acc-success').innerText());
    const tPwd = norm(await adminPage.locator('.acc-pwd').innerText());
    check('创建教师成功并显示任教班级「26网安二区」', tSuccess.includes(TCH_NAME) && tSuccess.includes(TCH_ACC) && /26网安二区/.test(tSuccess) && !/数据警务学院|网络安全学院/.test(tSuccess), tSuccess.slice(0, 120));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '05-create-success-teacher.png'), fullPage: false });

    const tLogin = await apiLogin(TCH_ACC, tPwd);
    check('新教师使用初始密码可正常登录', tLogin.status === 200 && !!tLogin.token, `status=${tLogin.status}`);
    if (tLogin.token) {
      const res = await fetch(`${API_BASE}/api/v1/me`, { headers: { Authorization: `Bearer ${tLogin.token}` } });
      const me = (await res.json()).data;
      check('新教师账号挂载班级「26网安二区」（classIds/classNames）', me && Array.isArray(me.classIds) && me.classIds.length === 1 && me.classIds[0] === 'cls_2026_wa2' && Array.isArray(me.classNames) && me.classNames[0] === '26网安二区', JSON.stringify(me && me.classIds));
    }

    /* ============ 2. 通知收件箱：默认收起，点击下三角展开全部内容 ============ */
    await adminPage.goto(`${BASE}/anomalies`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.locator('.notice-inbox').waitFor({ timeout: 15000 });
    await adminPage.waitForTimeout(700);
    const items = await adminPage.locator('.notice-inbox-item').count();
    const bodyBefore = await adminPage.locator('.notice-inbox-body').count();
    const inboxCollapsedText = norm(await adminPage.locator('.notice-inbox').innerText());
    check('通知收件箱默认折叠（无展开详情区）', items >= 2 && bodyBefore === 0, `items=${items}, body=${bodyBefore}`);
    check('折叠态只突出标签 / 状态 / 标题（隐藏长详情）', /作弊告警/.test(inboxCollapsedText) && /待复核/.test(inboxCollapsedText) && !/系统已立即自动提交该答卷并锁定作答状态/.test(inboxCollapsedText));
    const caretCount = await adminPage.locator('.notice-inbox-caret').count();
    check('每条通知带下三角箭头', caretCount === items, `caret=${caretCount}`);
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '06-inbox-collapsed.png'), fullPage: false });

    await adminPage.locator('.notice-inbox-head').first().click();
    await adminPage.locator('.notice-inbox-body').first().waitFor({ timeout: 6000 });
    await adminPage.waitForTimeout(500);
    const expandedText = norm(await adminPage.locator('.notice-inbox-body').first().innerText());
    const caretOpen = await adminPage.locator('.notice-inbox-caret.open').count();
    check('点击下三角展开显示全部详细内容与操作按钮', /系统已立即自动提交该答卷并锁定作答状态/.test(expandedText) && /撤销误报/.test(expandedText) && /标记已读/.test(expandedText) && caretOpen >= 1, expandedText.slice(0, 60));
    await adminPage.screenshot({ path: path.join(SHOT_DIR, '07-inbox-expanded.png'), fullPage: false });

    await adminPage.locator('.notice-inbox-head').first().click();
    await adminPage.waitForTimeout(400);
    check('再次点击可收起详情', (await adminPage.locator('.notice-inbox-body').count()) === 0);

    /* ============ 3. 三端底部导航点击后不出现蓝色焦点框 ============ */
    async function navOutlineCheck(page, tabs, label) {
      let bad = '';
      for (const tab of tabs) {
        const el = page.locator('.m-tabbar .kb-tab').filter({ hasText: tab }).first();
        await el.click();
        await page.waitForTimeout(450);
        const style = await el.evaluate((node) => {
          const cs = getComputedStyle(node);
          const active = document.activeElement;
          const acs = active ? getComputedStyle(active) : null;
          return {
            outlineStyle: cs.outlineStyle,
            outlineWidth: cs.outlineWidth,
            focusTag: active ? active.tagName : '',
            focusOutline: acs ? `${acs.outlineStyle}/${acs.outlineWidth}` : '',
            focusShadow: acs ? acs.boxShadow : '',
            tap: cs.getPropertyValue('-webkit-tap-highlight-color')
          };
        });
        const ok = style.outlineStyle === 'none' || style.outlineWidth === '0px';
        const activeOk = !style.focusOutline || style.focusOutline.includes('none') || style.focusOutline.includes('0px');
        if (!ok || !activeOk) bad += `${tab}:${JSON.stringify(style)};`;
      }
      check(`${label}底部导航点击后无蓝色焦点框`, !bad, bad);
    }
    await navOutlineCheck(adminPage, ['方案题库', '发布组卷', '异常分析', '我的'], '管理员端');

    /* 学员端底部导航 */
    const stuCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const stuPage = await stuCtx.newPage();
    const stuErrors = [];
    stuPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) stuErrors.push(m.text()); });
    stuPage.on('pageerror', (e) => stuErrors.push('PAGEERROR: ' + e.message));
    await loginUI(stuPage, '2023011');
    await navOutlineCheck(stuPage, ['错题', '榜单', '题库', '我的'], '学员端');
    await stuPage.goto(`${BASE}/me`, { waitUntil: 'load', timeout: 30000 });
    await stuPage.waitForTimeout(700);
    const stuMe = norm(await stuPage.locator('body').innerText());
    check('学员「我的」显示所在班级', /所在班级：/.test(stuMe), stuMe.slice(0, 80));

    /* 教师端底部导航 */
    const tchCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const tchPage = await tchCtx.newPage();
    const tchErrors = [];
    tchPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) tchErrors.push(m.text()); });
    tchPage.on('pageerror', (e) => tchErrors.push('PAGEERROR: ' + e.message));
    await loginUI(tchPage, 'T1001');
    await navOutlineCheck(tchPage, ['学员', 'AI 助手', '我的'], '教师端');

    check('管理员端控制台无报错', adminErrors.length === 0, adminErrors.slice(0, 2).join(' | '));
    check('学员端控制台无报错', stuErrors.length === 0, stuErrors.slice(0, 2).join(' | '));
    check('教师端控制台无报错', tchErrors.length === 0, tchErrors.slice(0, 2).join(' | '));
  } catch (e) {
    failedCount += 1;
    console.log('FATAL', e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n') : e);
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const failed = results.filter((r) => !r.pass).length + failedCount;
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - results.filter((r) => !r.pass).length} fail=${failed}`);
  process.exit(failed ? 1 : 0);
})();

/* 三角色测试账号验收：API 权限矩阵 + 前端菜单/页面 + 截图 */
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = 'http://127.0.0.1';
const OUT = __dirname;
const ACCOUNTS = [
  { account: '学员', role: 'student', expectMenu: ['考试大厅', '错题本', '准入资格'] },
  { account: '教师', role: 'teacher', expectMenu: ['考试大厅', '错题本', '准入资格', 'AI 命题工作台', 'AI 题库', '文档库', '考试发布', '阅卷中心', '考试管理'] },
  { account: '管理员', role: 'admin', expectMenu: ['考试大厅', '考试发布', '考试管理', '审计与事件'] }
];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function apiLogin(account, password) {
  const r = await fetch(BASE + '/api/v1/auth/password/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password })
  });
  const j = await r.json();
  return { status: r.status, body: j };
}

async function apiGet(path, token) {
  const r = await fetch(BASE + path, { headers: { Authorization: 'Bearer ' + token } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

(async () => {
  console.log('===== 一、API 层：登录与权限矩阵 =====');
  const tokens = {};
  for (const a of ACCOUNTS) {
    const r = await apiLogin(a.account, '123456');
    const user = r.body.data && r.body.data.user;
    check(`${a.account}/123456 登录`, r.status === 200 && r.body.code === 'OK' && !!user,
      user ? `roles=${user.roles} perms=${(user.permissions || []).length}` : r.body.message);
    if (user) {
      tokens[a.role] = r.body.data.accessToken;
      const expectPerms = { student: 7, teacher: 16, admin: 21 }[a.role];
      check(`  ${a.account} 权限点数量 ${expectPerms}`, (user.permissions || []).length === expectPerms, `实际 ${(user.permissions || []).length}`);
      check(`  ${a.account} 角色 = ${a.role}`, (user.roles || [])[0] === a.role, (user.roles || []).join(','));
    }
  }
  /* 邮箱登录（同一账号的另一入口） */
  const em = await apiLogin('xueyuan@jy.edu.cn', '123456');
  check('学员 可用邮箱 xueyuan@jy.edu.cn 登录', em.status === 200 && em.body.code === 'OK', em.body.message);

  const matrix = [
    { path: '/api/v1/audit', label: '审计日志（audit:read）', expect: { student: 403, teacher: 403, admin: 200 } },
    { path: '/api/v1/exams/e_lc1_final/admission', label: '准入名单（stats:read）', expect: { student: 403, teacher: 200, admin: 200 } }
  ];
  for (const m of matrix) {
    for (const role of ['student', 'teacher', 'admin']) {
      const r = await apiGet(m.path, tokens[role]);
      check(`${role} 访问${m.label} → ${m.expect[role]}`, r.status === m.expect[role], `实际 ${r.status}`);
    }
  }
  for (const role of ['student', 'teacher', 'admin']) {
    const r = await apiGet('/api/v1/me', tokens[role]);
    check(`${role} /me 正常`, r.status === 200 && !!r.body.data, `实际 ${r.status}`);
  }

  console.log('\n===== 二、UI 层：登录 → 菜单 → 页面 =====');
  const browser = await chromium.launch({ headless: true });
  for (const a of ACCOUNTS) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

    await page.goto(BASE + '/yj/login', { waitUntil: 'load' });
    await page.locator('#gh-acc').fill(a.account);
    await page.locator('#gh-pwd').fill('123456');
    await page.locator('button.gh-signin').click();
    try {
      await page.waitForURL(/\/yj\/(hall|me)/, { timeout: 12000 });
    } catch {
      check(`${a.account} 登录后进入平台`, false, '仍停留在 ' + page.url());
    }
    await page.waitForTimeout(1600);
    check(`${a.account} 登录后 URL`, /\/yj\//.test(page.url()), page.url());

    const labels = await page.locator('.yj-nav-label').allInnerTexts();
    check(`${a.account} 菜单项（${a.expectMenu.length} 项应全部命中）`,
      a.expectMenu.every((x) => labels.includes(x)),
      '实际: ' + labels.join(' / '));

    /* 越权菜单不应出现 */
    const forbid = { student: ['审计与事件', '考试管理', 'AI 命题工作台'], teacher: ['审计与事件'], admin: [] }[a.role];
    check(`${a.account} 无越权菜单`, forbid.every((x) => !labels.includes(x)), forbid.length ? '不应出现: ' + forbid.join(',') : '（管理员全量）');

    const shot = `${OUT}/acc-${a.role}-hall.png`;
    await page.screenshot({ path: shot });
    console.log('      截图:', shot);

    /* 直接访问越权路由：不应白屏/崩溃，应被守卫挡住 */
    const guard = { student: '/yj/audit', teacher: '/yj/audit', admin: '/yj/audit' }[a.role];
    if (a.role !== 'admin') {
      await page.goto(BASE + guard, { waitUntil: 'load' });
      await page.waitForTimeout(1200);
      const body = await page.locator('body').innerText();
      check(`${a.account} 直接访问 ${guard} 被拦截`, /无权|没有权限|403|不存在|返回/i.test(body) || !/审计与事件/.test(body),
        body.replace(/\s+/g, ' ').slice(0, 60));
    } else {
      await page.goto(BASE + guard, { waitUntil: 'load' });
      await page.waitForTimeout(1600);
      const body = await page.locator('body').innerText();
      check('管理员访问 /yj/audit 正常', /审计/.test(body), body.replace(/\s+/g, ' ').slice(0, 60));
      await page.screenshot({ path: `${OUT}/acc-admin-audit.png` });
    }

    check(`${a.account} 无 JS 报错`, errs.length === 0, errs.slice(0, 2).join(' | '));
    await ctx.close();
  }
  await browser.close();

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 汇总: ${pass}/${results.length} PASS =====`);
  fs.writeFileSync(`${OUT}/verify-accounts.json`, JSON.stringify({ at: new Date().toISOString(), pass, total: results.length, results }, null, 2));
  process.exit(pass === results.length ? 0 : 1);
})();

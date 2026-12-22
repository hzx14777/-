/* 验证：混合包（离线 App + 在线同步）管理员发布试卷后，学生端能看到新试卷
 * 复现根因：离线管理员在线令牌为只读服务账号 ai_tutor，/v2/admin/* 返回 403 后回退本地离线数据，
 * 只写入管理员手机本地，学生端在线数据看不到；修复后在线同步请求携带 X-YJ-Actor 管理员身份，
 * 服务端按白名单放行发布接口，发布直接落库并同步到学生端大厅。
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const FRONT = path.join(ROOT, 'exam-front-react');
const BFF = path.join(ROOT, 'yj-bff');
const DIST = path.join(FRONT, 'dist-app');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/admin-publish-test';
const DATA = path.join(TMP, 'data');
const PORT = 18098;
const WEB_PORT = 18124;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-admin-publish-sync';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const webServer = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(DIST, u === '/' ? 'index.html' : u);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
  res.writeHead(200, { 'Content-Type': types[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});

/* 读取混合包内置服务账号（与 dist-app 构建一致），仅用于本地隔离数据初始化 */
function svcCreds() {
  const txt = fs.readFileSync(path.join(FRONT, '.env.app-hybrid'), 'utf8');
  const pick = (k) => (txt.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1]?.trim() || '';
  return { account: pick('VITE_AI_SERVICE_ACCOUNT'), password: pick('VITE_AI_SERVICE_PASSWORD') };
}

const UNIQUE_TITLE = `第01周 · 法律与授权边界题库 · 周五 20 分钟周考（同步验收）`;
let results = [];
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
  const banksSrc = path.join(BFF, 'data', 'v2-banks');
  const banksDst = path.join(DATA, 'v2-banks');
  fs.mkdirSync(banksDst, { recursive: true });
  for (const f of fs.readdirSync(banksSrc)) fs.copyFileSync(path.join(banksSrc, f), path.join(banksDst, f));
  /* 在隔离库中补齐与混合包内置凭据一致的服务账号 ai_tutor（teacher 角色，只读） */
  const { hashPassword } = require(path.join(BFF, 'auth.js'));
  const svc = svcCreds();
  const db = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8'));
  const idx = db.users.findIndex((u) => u.account === svc.account);
  const rec = {
    id: 'u_ai_tutor',
    account: svc.account,
    name: 'AI教学助手',
    role: 'teacher',
    roles: ['teacher'],
    dept: '教务处',
    status: 'active',
    permissions: [],
    passwordHash: hashPassword(svc.password),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  if (idx >= 0) db.users[idx] = { ...db.users[idx], ...rec };
  else db.users.push(rec);
  fs.writeFileSync(path.join(DATA, 'db.json'), JSON.stringify(db, null, 2));
  return svc;
}

(async () => {
  const svc = prepareData();
  const before = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
  const beforeExamCount = (before.boundExams || []).length;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_HYBRID_ACTOR_ACCOUNTS: svc.account,
      YJ_DIST: path.join(FRONT, 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', (d) => { log += String(d); });
  server.stderr.on('data', (d) => { log += String(d); });
  await new Promise((r) => webServer.listen(WEB_PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/yj/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('本地隔离服务启动', up, log.slice(-200));
    if (!up) throw new Error('server not up');

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    const apiLog = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|api\/v1|CORS|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    /* 把 App 发往线上 BFF 的请求转发到本地隔离实例（SSE 直接中断由页面兜底） */
    await ctx.route(/http:\/\/8\.134\.60\.240\/yjapi\/.*/, async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname.includes('/sync/stream')) return route.abort();
      const target = `http://127.0.0.1:${PORT}` + u.pathname.replace(/^\/yjapi/, '') + u.search;
      const headers = { ...req.headers(), 'x-forwarded-proto': 'https' };
      delete headers.host;
      delete headers['content-length'];
      try {
        const resp = await fetch(target, { method: req.method(), headers, body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData() });
        const buf = Buffer.from(await resp.arrayBuffer());
        const out = {};
        resp.headers.forEach((v, k) => { if (!/^(transfer-encoding|content-encoding|content-length|connection)$/i.test(k)) out[k] = v; });
        if (/\/v2\/admin\//.test(u.pathname)) {
          apiLog.push(`${req.method()} ${u.pathname.replace(/^\/yjapi/, '')} -> ${resp.status} actor=${req.headers()['x-yj-actor'] ? 'yes' : 'no'}`);
        }
        await route.fulfill({ status: resp.status, headers: out, body: buf });
      } catch (e) {
        await route.fulfill({ status: 502, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'PROXY_ERR', message: String(e) }) });
      }
    });

    const login = async (account) => {
      await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(700);
      await page.locator('input').nth(0).fill(account);
      await page.locator('input[type=password]').fill('123456');
      await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
      await page.waitForTimeout(2400);
    };
    const logout = async () => {
      await page.goto(BASE + '/me', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(900);
      await page.getByRole('button', { name: /退出登录/ }).click();
      const modal = page.locator('.ant-modal-confirm');
      await modal.waitFor({ timeout: 5000 });
      await modal.locator('button').filter({ hasText: /退出登录/ }).click();
      await page.waitForURL(/\/login/, { timeout: 8000 });
      await page.waitForTimeout(600);
    };

    /* ===== 1. 管理员离线登录（混合包）→ 进入发布组卷 ===== */
    await login('admin');
    check('混合包管理员登录进入发布首页', /\/publish$/.test(new URL(page.url()).pathname), page.url());
    await page.goto(BASE + '/workbench?mode=compose', { waitUntil: 'load', timeout: 30000 });
    await page.locator('.paper-card-hd').filter({ hasText: '标准周考' }).waitFor({ timeout: 12000 });
    await page.waitForTimeout(1800);
    const titleInput = page.locator('.m-card input.ant-input').first();
    await titleInput.fill(UNIQUE_TITLE);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-admin-workbench-form.png'), fullPage: false });

    await page.getByRole('button', { name: '发布试卷', exact: true }).last().click();
    const confirmBtn = page.getByRole('button', { name: /确认发布试卷/ });
    await confirmBtn.waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-admin-draft-drawer.png'), fullPage: false });
    await confirmBtn.click();
    await page.waitForTimeout(2200);
    const bodyText = norm(await page.locator('body').innerText());
    check('管理员端发布成功提示', /试卷已发布/.test(bodyText), bodyText.match(/试卷已发布[^。]*/)?.[0] || '');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-admin-published.png'), fullPage: false });

    /* 服务端已落库（而非仅保存在管理员手机本地离线数据） */
    const afterFile = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
    const newExam = (afterFile.boundExams || []).find((e) => e.title === UNIQUE_TITLE);
    check('发布已落到服务端数据（场次 +1 且包含新试卷）', (afterFile.boundExams || []).length === beforeExamCount + 1 && !!newExam, `before=${beforeExamCount} after=${(afterFile.boundExams || []).length}`);
    const pubLog = apiLog.filter((x) => /exams\/draft|exams\/publish|publish-hub/.test(x));
    check('管理接口在线请求携带 X-YJ-Actor 且不再 403', pubLog.some((x) => /exams\/publish -> 200 actor=yes/.test(x)) && !pubLog.some((x) => / -> 403/.test(x)), pubLog.slice(-4).join(' ; '));

    /* 未登录 actor 的只读服务账号（仅 ai_tutor 令牌）访问管理接口仍应 403 */
    const svcLogin = await fetch(`http://127.0.0.1:${PORT}/api/v1/auth/password/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: svc.account, password: svc.password, redirect: '/hall' }) }).then((r) => r.json());
    const svcToken = svcLogin?.data?.accessToken;
    const plainAdmin = await fetch(`http://127.0.0.1:${PORT}/api/v1/v2/admin/publish-hub`, { headers: { Authorization: `Bearer ${svcToken}` } });
    check('服务账号裸令牌访问管理接口仍返回 403', plainAdmin.status === 403, String(plainAdmin.status));
    const actorAdmin = await fetch(`http://127.0.0.1:${PORT}/api/v1/v2/admin/publish-hub`, { headers: { Authorization: `Bearer ${svcToken}`, 'X-YJ-Actor': Buffer.from(JSON.stringify({ id: 'u_adm_test', role: 'admin', account: 'admin', realName: '平台管理员' })).toString('base64url') } });
    check('携带管理员 actor 访问发布中心返回 200', actorAdmin.status === 200, String(actorAdmin.status));
    const highRisk = await fetch(`http://127.0.0.1:${PORT}/api/v1/v2/admin/reset-mock-data`, { method: 'POST', headers: { Authorization: `Bearer ${svcToken}`, 'Content-Type': 'application/json', 'X-YJ-Actor': Buffer.from(JSON.stringify({ id: 'u_adm_test', role: 'admin', account: 'admin', realName: '平台管理员' })).toString('base64url') }, body: '{}' });
    check('高风险接口（重置数据）不在放行白名单内仍 403', highRisk.status === 403, String(highRisk.status));

    await logout();

    /* ===== 2. 学生登录 → 大厅显示刚发布的试卷 ===== */
    await login('2023011');
    check('学生登录进入题库大厅', /\/hall$/.test(new URL(page.url()).pathname), page.url());
    await page.locator('.zm-hero-track').waitFor({ timeout: 12000 });
    await page.waitForTimeout(1800);
    const heroText = norm(await page.locator('.zm-hero-track').innerText());
    check('学生端大厅出现刚发布的新试卷', heroText.includes(UNIQUE_TITLE), heroText.slice(0, 160));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-student-hall-new-exam.png'), fullPage: false });
    check('页面无 JS 运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('脚本执行未抛异常', false, String(e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
  } finally {
    await browser.close().catch(() => {});
    server.kill();
    webServer.close();
    await new Promise((r) => setTimeout(r, 300));
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
  process.exit(failed.length ? 1 : 0);
})();

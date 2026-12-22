/* 验收：混合包（dist-app）管理员在生成试卷页「按题库题目出题」→ 在线题库预览逐题加载 → 勾选组卷 → 进入题序抽屉 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `picker-hybrid-${Date.now()}`);
const PORT = 18115;
const WEB_PORT = 18116;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-question-picker-hybrid';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const webServer = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(DIST, u === '/' ? 'index.html' : u);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
  res.writeHead(200, { 'Content-Type': types[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function svcCreds() {
  const txt = fs.readFileSync(path.join(ROOT, 'exam-front-react', '.env.app-hybrid'), 'utf8');
  const pick = (k) => (txt.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1]?.trim() || '';
  return { account: pick('VITE_AI_SERVICE_ACCOUNT'), password: pick('VITE_AI_SERVICE_PASSWORD') };
}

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
  /* 在隔离库中补齐混合包内置在线服务账号 ai_tutor（teacher 只读；管理端写/查由 X-YJ-Actor 代理） */
  const { hashPassword } = require(path.join(BFF, 'auth.js'));
  const svc = svcCreds();
  const dbPath = path.join(DATA, 'db.json');
  const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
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
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
  const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK}.json`), 'utf8'));
  const items = {};
  bankQs.forEach((q, i) => {
    items[String(q.id)] = { inputHash: 'test', score: 1 + (i % 5), model: 'deepseek-chat', at: new Date().toISOString() };
  });
  fs.writeFileSync(path.join(DATA, 'ai-difficulty-cache.json'), JSON.stringify({ version: 1, items }), 'utf8');
}

(async () => {
  prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '1',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });
  await new Promise((r) => webServer.listen(WEB_PORT, '127.0.0.1', r));

  const browser = await chromium.launch({ headless: true });
  const apiLog = [];
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/api/v1/health`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, serverLog.slice(-200));
    if (!up) return;

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    await ctx.route(/http:\/\/8\.134\.60\.240\/yjapi\/.*/, async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname.includes('/sync/stream')) return route.abort();
      const target = `http://127.0.0.1:${PORT}` + u.pathname.replace(/^\/yjapi/, '') + u.search;
      try {
        const resp = await fetch(target, { method: req.method(), headers: req.headers(), body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData() });
        const buf = Buffer.from(await resp.arrayBuffer());
        if (/\/admin\/banks\/.*\/preview|\/admin\/exams\/library/.test(u.pathname)) {
          apiLog.push(`${req.method()} ${u.pathname.replace(/^\/yjapi/, '')} -> ${resp.status} actor=${req.headers()['x-yj-actor'] ? 'yes' : 'no'}`);
        }
        await route.fulfill({ status: resp.status, headers: { 'content-type': resp.headers.get('content-type') || 'application/json' }, body: buf });
      } catch (e) {
        await route.fulfill({ status: 502, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'PROXY_ERR', message: String(e) }) });
      }
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|502/.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1600);
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);

    const entry = page.locator('.paper-pick-entry');
    check('混合包生成试卷页显示「按题库题目出题」入口', (await entry.count()) === 1 && /按题库题目出题/.test(norm(await entry.innerText())), norm(await entry.first().innerText()));
    await entry.click();
    const drawer = page.locator('.ant-drawer-content').last();
    await drawer.waitFor({ timeout: 10000 });
    await page.waitForFunction(
      () => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length >= 420,
      null,
      { timeout: 25000 }
    );
    await page.waitForTimeout(400);
    const count = await drawer.locator('.paper-pick-item').count();
    const nos = [norm(await drawer.locator('.paper-pick-no').first().innerText()), norm(await drawer.locator('.paper-pick-no').last().innerText())];
    check('混合包经在线题库预览加载全部 420 题并按 第 N 题 编号', count === 420 && nos[0] === '第 1 题' && nos[1] === '第 420 题', `count=${count} ${nos.join('/')}`);
    check('在线题库预览请求携带管理员代理身份且成功', apiLog.some((l) => /preview -> 200 actor=yes/.test(l)), apiLog.slice(0, 3).join(' | '));

    /* 混合包内置按题型筛选：点「判断」只显示判断题，切回「全部」恢复 420 题 */
    const chips = drawer.locator('.paper-pick-chip');
    check('混合包选题抽屉显示题型筛选栏', (await chips.count()) === 5, `chips=${await chips.count()}`);
    await chips.filter({ hasText: '判断' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === 200, null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const judgeTags = await drawer.locator('.paper-pick-item .paper-q-meta .kb-tag:first-child').allInnerTexts();
    check('混合包点击「判断」仅显示判断题', judgeTags.length === 200 && judgeTags.every((t) => norm(t) === '判断'), `count=${judgeTags.length}`);
    await chips.filter({ hasText: '全部' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.ant-drawer-content .paper-pick-item').length === 420, null, { timeout: 8000 });
    await page.waitForTimeout(300);
    check('混合包切回「全部」恢复 420 题', (await drawer.locator('.paper-pick-item').count()) === 420, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '01b-hybrid-picker-filter.png'), fullPage: false });

    const first = drawer.locator('.paper-pick-item').first();
    await first.locator('.paper-q-content').click();
    await page.waitForTimeout(300);
    check('混合包点击第 1 题可查看详细题目', (await first.locator('.paper-q-detail').count()) === 1 && /参考答案/.test(norm(await first.locator('.paper-q-detail').innerText())), '');
    await first.locator('.paper-pick-circle').click();
    await page.waitForTimeout(250);
    check('混合包勾选右侧圆框后底部显示 1 题', /1 题/.test(norm(await drawer.locator('.paper-pick-foot').innerText())), norm(await drawer.locator('.paper-pick-foot').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-hybrid-picker.png'), fullPage: false });

    await drawer.locator('.paper-pick-submit').click();
    await page.waitForTimeout(800);
    const arrange = page.locator('.ant-drawer-content').last();
    const title = norm(await arrange.locator('.paper-drawer-title').innerText());
    check('混合包组卷后进入题序调整抽屉', /调整试卷题序/.test(title) && /共 1 题 · 100 分/.test(title), title);
    check('无控制台报错', errors.length === 0, errors.slice(0, 2).join(' || '));
  } catch (e) {
    console.error('ERROR', (e && e.stack) || e);
    results.push({ name: 'EXC', pass: false, extra: String(e && e.message) });
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
    try { webServer.close(); } catch { /* ignore */ }
  }
  const fail = results.filter((x) => !x.pass).length;
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - fail} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();

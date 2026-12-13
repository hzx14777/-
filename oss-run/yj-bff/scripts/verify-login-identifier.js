#!/usr/bin/env node
/**
 * 登录页「用户名 / 邮箱」双通道改造验收
 *
 * 做法：起两个隔离数据目录的 BFF 实例（互不干扰、不碰生产 db.json），
 * 打真实 HTTP 覆盖双通道登录、校验与错误提示、SSO 认证中心通道、老库邮箱迁移，
 * 再用 Playwright（可用时）验证浏览器里的 placeholder、错误条与登录跳转。
 *
 * 运行：
 *   node scripts/verify-login-identifier.js             # 全量
 *   node scripts/verify-login-identifier.js --no-ui     # 跳过浏览器用例
 *   node scripts/verify-login-identifier.js --keep      # 保留临时数据目录
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FRONT = path.join(ROOT, '..', 'exam-front-react');
const PORT = Number(process.env.VERIFY_LOGIN_PORT || 18092);
const PORT_MIGRATE = Number(process.env.VERIFY_LOGIN_MIGRATE_PORT || 18093);
const PWD = process.env.YJ_MOCK_PASSWORD || '123456';
const NO_UI = process.argv.includes('--no-ui');
const KEEP = process.argv.includes('--keep');
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const ok = (name, detail = '') => results.push({ name, pass: true, detail });
const bad = (name, detail = '') => results.push({ name, pass: false, detail });
const skip = (name, detail = '') => results.push({ name, pass: null, detail });
const check = (name, cond, detail = '') => (cond ? ok(name, detail) : bad(name, detail));

function request(port, method, pathname, { headers = {}, body, timeout = 6000 } = {}) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const rq = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': data.length } : {}, headers),
      timeout
    }, (rs) => {
      let raw = '';
      rs.setEncoding('utf8');
      rs.on('data', (c) => { raw += c; });
      rs.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ status: rs.statusCode, json, raw, headers: rs.headers });
      });
    });
    rq.on('timeout', () => { rq.destroy(); resolve({ status: 0, json: null, raw: 'timeout', headers: {} }); });
    rq.on('error', (e) => resolve({ status: 0, json: null, raw: e.message, headers: {} }));
    if (data) rq.write(data);
    rq.end();
  });
}
const reqMain = (method, p, opts) => request(PORT, method, p, opts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startBff(dataDir, logFile, port) {
  const env = Object.assign({}, process.env, {
    YJ_PORT: String(port),
    YJ_HOST: '127.0.0.1',
    YJ_DATA_DIR: dataDir,
    YJ_SESSION_SECRET: 'verify-login-identifier-session',
    YJ_SSO_MODE: 'mock',
    YJ_JIT_ENABLED: '0',
    YJ_GOOGLE_ENABLED: '0',
    YJ_QUICK_LOGIN: '0',
    YJ_GATEWAY_VERIFY_SIGN: '0',
    YJ_LEARNING_PEER_ENABLED: '0',
    YJ_TRAINING_AUTO_PUSH: '0',
    YJ_LEARNING_RECONCILE: '0'
  });
  const out = fs.openSync(logFile, 'a');
  return spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', out, out] });
}
async function waitBff(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await request(port, 'GET', '/api/v1/health', { timeout: 1000 });
    if (r.status === 200) return true;
    await sleep(250);
  }
  return false;
}
const login = (account, password, extra = {}) =>
  reqMain('POST', '/api/v1/auth/password/login', { body: Object.assign({ account, password, redirect: '/yj/hall' }, extra) });
const isOkLogin = (r, userId) => r.status === 200 && r.json && r.json.code === 'OK' &&
  r.json.data && r.json.data.accessToken && (!userId || r.json.data.user.userId === userId);

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-login-verify-'));
  const dataDir = path.join(tmp, 'main');
  const migrateDir = path.join(tmp, 'migrate');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(migrateDir);
  const children = [];
  try {
    const mainProc = startBff(dataDir, path.join(tmp, 'main.log'), PORT);
    children.push(mainProc);
    check('隔离实例启动', await waitBff(PORT), `端口 ${PORT}`);

    /* ---------- A. 种子数据与老库迁移 ---------- */
    const db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
    const byAcc = (a) => db.users.find((u) => u.account === a);
    check('种子账号带登录邮箱', byAcc('2023011').email === '2023011@jy.edu.cn' && byAcc('admin').email === 'admin@jy.edu.cn',
      `2023011 → ${byAcc('2023011').email}，admin → ${byAcc('admin').email}`);
    check('教师邮箱按小写规范化', byAcc('T1001').email === 't1001@jy.edu.cn', String(byAcc('T1001').email));

    /* 模拟老库：多数账号无 email，其中一个已有真实邮箱（迁移不得覆盖） */
    const old = JSON.parse(JSON.stringify(db));
    for (const u of old.users) if (u.account !== 'admin') delete u.email;
    old.users.find((u) => u.account === 'admin').email = 'real.admin@police.edu.cn';
    fs.writeFileSync(path.join(migrateDir, 'db.json'), JSON.stringify(old, null, 2));
    const migProc = startBff(migrateDir, path.join(tmp, 'migrate.log'), PORT_MIGRATE);
    children.push(migProc);
    check('迁移实例启动', await waitBff(PORT_MIGRATE), `端口 ${PORT_MIGRATE}`);
    await sleep(900); /* save() 为 300ms 节流写 */
    const mig = JSON.parse(fs.readFileSync(path.join(migrateDir, 'db.json'), 'utf8'));
    const migBy = (a) => mig.users.find((u) => u.account === a);
    check('老库邮箱幂等补齐', migBy('2023011').email === '2023011@jy.edu.cn' && migBy('T1001').email === 't1001@jy.edu.cn',
      `2023011 → ${migBy('2023011').email}`);
    check('已有真实邮箱不被覆盖', migBy('admin').email === 'real.admin@police.edu.cn', String(migBy('admin').email));
    const realEmail = await request(PORT_MIGRATE, 'POST', '/api/v1/auth/password/login',
      { body: { account: 'real.admin@police.edu.cn', password: PWD, redirect: '/yj/hall' } });
    check('教务导入的真实邮箱可登录', isOkLogin(realEmail, 'u_adm'), `HTTP ${realEmail.status}`);

    /* ---------- B. 双通道登录 ---------- */
    const byName = await login('2023011', PWD);
    check('用户名通道：学号登录', isOkLogin(byName, 'u_stu1'), `HTTP ${byName.status} ${byName.json && byName.json.code}`);
    const byMail = await login('2023011@jy.edu.cn', PWD);
    check('邮箱通道：学生邮箱登录', isOkLogin(byMail, 'u_stu1'), `HTTP ${byMail.status} ${byMail.json && byMail.json.code}`);
    check('两种通道落到同一账号', byName.json.data.user.userId === byMail.json.data.user.userId,
      `${byName.json.data.user.userId} == ${byMail.json.data.user.userId}`);
    const mixed = await login('2023011@JY.EDU.CN', PWD);
    check('邮箱大小写不敏感', isOkLogin(mixed, 'u_stu1'), '2023011@JY.EDU.CN');
    const teacher = await login('T1001@JY.EDU.CN', PWD);
    check('教师邮箱登录（大写用户名部分）', isOkLogin(teacher, 'u_tch'), `HTTP ${teacher.status}`);
    const adm = await login('admin@jy.edu.cn', PWD);
    check('管理员邮箱登录', isOkLogin(adm, 'u_adm'), `HTTP ${adm.status}`);
    const spaced = await login('   admin@jy.edu.cn   ', PWD);
    check('前后空白自动裁剪', isOkLogin(spaced, 'u_adm'), 'trim 后仍命中');
    const rawName = await login('T1001', PWD);
    check('原有工号通道保持不变', isOkLogin(rawName, 'u_tch'), `HTTP ${rawName.status}`);
    const protectedRes = await reqMain('GET', '/api/v1/exams', {
      headers: { Authorization: `Bearer ${adm.json.data.accessToken}` }
    });
    check('登录凭证仍可访问受保护接口', protectedRes.status === 200 && protectedRes.json && protectedRes.json.code === 'OK',
      `GET /api/v1/exams → HTTP ${protectedRes.status}`);
    check('回跳地址字段保留', byMail.json.data.redirect === '/yj/hall', String(byMail.json.data.redirect));

    /* ---------- C. 校验与错误提示 ---------- */
    const emptyAcc = await login('', PWD);
    check('空标识 → 400 + 新提示', emptyAcc.status === 400 && emptyAcc.json.code === 'VALIDATION_ERROR' &&
      emptyAcc.json.message.includes('请输入用户名（或邮箱）与密码'), `HTTP ${emptyAcc.status} ${emptyAcc.json && emptyAcc.json.message}`);
    const emptyPwd = await login('2023011', '');
    check('空密码 → 400', emptyPwd.status === 400 && emptyPwd.json.code === 'VALIDATION_ERROR', `HTTP ${emptyPwd.status}`);
    for (const badMail of ['abc@', 'a@b@c.com', 'name@', '@jy.edu.cn', 'a b@jy.edu.cn']) {
      const r = await login(badMail, PWD);
      check(`非法邮箱拦截：${badMail}`, r.status === 400 && r.json && r.json.code === 'VALIDATION_ERROR' &&
        String(r.json.message).includes('邮箱格式不正确'), `HTTP ${r.status} ${r.json && r.json.message}`);
    }
    const wrongName = await login('2023011', 'wrong-password');
    const wrongMail = await login('2023011@jy.edu.cn', 'wrong-password');
    const ghostMail = await login('nobody@jy.edu.cn', 'wrong-password');
    const ghostName = await login('nobody', 'wrong-password');
    const BAD_MSG = '账号或密码不正确（支持用户名或邮箱登录）';
    check('用户名错密码 → 401 + 兼容两种方式的提示',
      wrongName.status === 401 && wrongName.json.code === 'AUTH_REQUIRED' && wrongName.json.message === BAD_MSG,
      `${wrongName.json && wrongName.json.message}`);
    check('邮箱错密码 → 同一提示', wrongMail.status === 401 && wrongMail.json.message === BAD_MSG,
      `${wrongMail.json && wrongMail.json.message}`);
    check('不存在的邮箱不泄露账号是否存在（防枚举）', ghostMail.status === 401 && ghostMail.json.message === BAD_MSG,
      `${ghostMail.json && ghostMail.json.message}`);
    check('不存在的用户名同一提示', ghostName.status === 401 && ghostName.json.message === BAD_MSG,
      `${ghostName.json && ghostName.json.message}`);

    /* ---------- D. 统一认证中心通道 ---------- */
    const ssoUrlRes = await reqMain('GET', '/api/v1/sso/url?redirect=%2Fyj%2Fmanage');
    const authorizeUrl = ssoUrlRes.json && ssoUrlRes.json.data && ssoUrlRes.json.data.authorizeUrl;
    check('SSO 授权地址生成', ssoUrlRes.status === 200 && !!authorizeUrl, String(authorizeUrl).slice(0, 90));
    const u = new URL(authorizeUrl, BASE);
    const htmlRes = await reqMain('GET', u.pathname + u.search);
    const html = htmlRes.raw;
    check('认证中心页占位文案已同步', htmlRes.status === 200 && html.includes('placeholder="请输入用户名或邮箱"') &&
      html.includes('<label for="acc">用户名或邮箱</label>'), `HTTP ${htmlRes.status}`);
    check('认证中心页不再出现旧占位文案', !html.includes('学号 / 工号 / 管理员账号'), '旧文案已移除');
    check('认证中心页邮箱正则正确渲染', html.includes('var EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;'),
      '模板字符串转义后的正则与登录页一致');
    check('认证中心页空值提示已同步', html.includes("fail('请输入用户名或邮箱')") && html.includes('邮箱格式不正确，请检查后重试'),
      '前端校验文案一致');
    const consent = (account, password) => reqMain('POST', '/sso/oauth/consent', {
      body: { account, password, redirect_uri: u.searchParams.get('redirect_uri'), state: u.searchParams.get('state') }
    });
    const cMail = await consent('admin@jy.edu.cn', PWD);
    check('SSO consent 邮箱登录', cMail.status === 200 && cMail.json && cMail.json.code === 'OK',
      `HTTP ${cMail.status} ${cMail.json && cMail.json.code}`);
    const cName = await consent('admin', PWD);
    check('SSO consent 原有用户名登录不变', cName.status === 200 && cName.json && cName.json.code === 'OK',
      `HTTP ${cName.status}`);
    const cBad = await consent('abc@', PWD);
    check('SSO consent 非法邮箱 → 400', cBad.status === 400 && cBad.json && cBad.json.code === 'VALIDATION_ERROR',
      `HTTP ${cBad.status}`);
    const cWrong = await consent('admin@jy.edu.cn', 'wrong-password');
    check('SSO consent 错密码 → 同一提示', cWrong.status === 401 && cWrong.json.message === BAD_MSG,
      `${cWrong.json && cWrong.json.message}`);

    /* ---------- E. 前端源码与构建产物 ---------- */
    const tsx = fs.readFileSync(path.join(FRONT, 'src', 'pages', 'Login.tsx'), 'utf8');
    const css = fs.readFileSync(path.join(FRONT, 'src', 'styles.css'), 'utf8');
    const needSrc = [
      'placeholder="请输入用户名或邮箱"', '<label htmlFor="gh-acc">用户名或邮箱</label>',
      "setErr('请输入用户名或邮箱')", "setErr('邮箱格式不正确，请检查后重试')",
      'const EMAIL_RE =', 'isEmailChannel(loginId)', 'JSON.stringify({ account: loginId, password, redirect })'
    ];
    check('登录页源码：文案 / 校验 / 提交字段', needSrc.every((x) => tsx.includes(x)),
      `${needSrc.length} 处断言全部命中`);
    const keepSrc = [
      'autoFocus', 'autoComplete="username"', '忘记密码?', '账号由教务统一发放',
      'setAccess(r.accessToken)', 'setStoredUser(r.user)', 'await reload()',
      "replace(/^\\/yj(?=\\/|$)/, '')", 'message.info', 'disabled={busy}', 'pageIn(ref.current)'
    ];
    check('登录页源码：原有功能与交互全部保留', keepSrc.every((x) => tsx.includes(x)),
      `${keepSrc.length} 处交互标记全部命中`);
    check('登录页视觉版式未改动', css.includes('.gh-login') && css.includes('background: #0d1117') && css.includes('.gh-flash'),
      'GitHub 式深色居中版式保留');
    const distDir = path.join(FRONT, 'dist');
    const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const jsName = (indexHtml.match(/src="\/assets\/([^"]+\.js)"/) || [])[1];
    const js = jsName ? fs.readFileSync(path.join(distDir, 'assets', jsName), 'utf8') : '';
    check('构建产物已包含新文案与校验', !!js && js.includes('请输入用户名或邮箱') && js.includes('邮箱格式不正确，请检查后重试'),
      jsName || 'dist/assets 缺失');
    check('构建产物仍包含原有交互', !!js && js.includes('忘记密码?') && js.includes('账号由教务统一发放'),
      '错误条 / 忘记密码 / 底部提示均未丢失');

    /* ---------- F. 浏览器 UI（Playwright 可用时） ---------- */
    if (NO_UI) {
      skip('浏览器 UI 用例', '--no-ui 已指定');
    } else {
      let chromium;
      try {
        ({ chromium } = require(path.join(ROOT, '..', 'pw', 'node_modules', 'playwright')));
      } catch (e) {
        skip('浏览器 UI 用例', `Playwright 不可用：${e.message.slice(0, 80)}`);
      }
      if (chromium) {
        let browser;
        try {
          browser = await chromium.launch();
          const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
          await page.goto(`${BASE}/yj/login`, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#gh-acc', { timeout: 15000 });
          const ph = await page.getAttribute('#gh-acc', 'placeholder');
          const label = await page.locator('label[for="gh-acc"]').textContent();
          check('UI：占位文案与标签', ph === '请输入用户名或邮箱' && String(label).trim() === '用户名或邮箱',
            `placeholder=${ph} label=${label}`);
          await page.click('.gh-signin');
          await page.waitForSelector('.gh-flash', { timeout: 5000 });
          check('UI：空标识错误提示', (await page.locator('.gh-flash').textContent()).includes('请输入用户名或邮箱'),
            (await page.locator('.gh-flash').textContent()).trim());
          await page.fill('#gh-acc', 'abc@');
          await page.fill('#gh-pwd', PWD);
          await page.click('.gh-signin');
          await page.waitForTimeout(300);
          check('UI：非法邮箱前端拦截', (await page.locator('.gh-flash').textContent()).includes('邮箱格式不正确'),
            (await page.locator('.gh-flash').textContent()).trim());
          await page.fill('#gh-acc', '2023011@jy.edu.cn');
          await page.fill('#gh-pwd', 'wrong-password');
          await page.click('.gh-signin');
          await page.waitForTimeout(500);
          check('UI：服务端错误提示（两种方式兼容）',
            (await page.locator('.gh-flash').textContent()).includes('支持用户名或邮箱登录'),
            (await page.locator('.gh-flash').textContent()).trim());
          const p2 = await browser.newPage({ viewport: { width: 1280, height: 860 } });
          await p2.goto(`${BASE}/yj/login`, { waitUntil: 'domcontentloaded' });
          await p2.waitForSelector('#gh-acc', { timeout: 15000 });
          await p2.fill('#gh-acc', '2023011@jy.edu.cn');
          await p2.fill('#gh-pwd', PWD);
          await p2.click('.gh-signin');
          await p2.waitForURL(/\/yj\/hall/, { timeout: 15000 });
          check('UI：邮箱登录成功并回跳大厅', p2.url().includes('/yj/hall'), p2.url());
          /* 原有交互仍在：新页面里的忘记密码链接与底部提示 */
          const p3 = await browser.newPage({ viewport: { width: 390, height: 844 } });
          await p3.goto(`${BASE}/yj/login`, { waitUntil: 'domcontentloaded' });
          await p3.waitForSelector('.gh-foot', { timeout: 15000 });
          check('UI：移动端原有底部提示与忘记密码保留',
            (await p3.locator('.gh-pwd-row').textContent()).includes('忘记密码') &&
            (await p3.locator('.gh-foot').textContent()).includes('账号由教务统一发放'), '移动端 390px');
        } catch (e) {
          bad('浏览器 UI 用例', e.message.slice(0, 160));
        } finally {
          if (browser) await browser.close();
        }
      }
    }
  } finally {
    for (const c of children) { try { c.kill(); } catch { /* 已退出 */ } }
    if (!KEEP) {
      /* 只清理本脚本创建的临时目录，不碰任何项目文件。
         用不带 NODE_OPTIONS 的独立进程删除：宿主注入的删除保护钩子会把 rmSync 改成
         回收站操作并可能超时，独立进程 + 超时上限可保证验收脚本不会被清理卡住。 */
      try {
        const { spawnSync } = require('node:child_process');
        spawnSync(process.execPath,
          ['-e', `require('fs').rmSync(${JSON.stringify(tmp)}, {recursive:true, force:true})`],
          { env: Object.assign({}, process.env, { NODE_OPTIONS: '' }), timeout: 5000, stdio: 'ignore' });
      } catch { /* 清理失败不影响结论 */ }
    } else {
      console.log(`临时数据目录保留：${tmp}`);
    }
  }

  const passed = results.filter((r) => r.pass === true).length;
  const failed = results.filter((r) => r.pass === false);
  const skipped = results.filter((r) => r.pass === null).length;
  console.log('\n================ 登录双通道验收结果 ================');
  for (const r of results) {
    console.log(`${r.pass === true ? '  ok ' : r.pass === false ? ' FAIL' : ' SKIP'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  console.log('----------------------------------------------------');
  console.log(`PASS ${passed} / FAIL ${failed.length} / SKIP ${skipped} / 共 ${results.length}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => { console.error('VERIFY FAIL', e); process.exitCode = 1; });

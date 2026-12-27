/* 验收：管理员端「批量导入账号」页面（移动端 390×844）
 *
 * 覆盖测试方案 IMP-01 ~ IMP-12 的界面链路：
 *  1) 「我的」入口 → /accounts/import，标题/步骤/上限提示；
 *  2) 选择 CSV 文件（选择文件 → 回显文件名与行数）→ 预检：
 *     统计四格（总行数/可创建/跳过/失败）、原因分布、筛选 chips、逐行状态与原因、全为弱口令时的提示卡；
 *     预检不写库（读隔离库确认）；
 *  3) 确认导入（二次确认弹窗）→ 导入结果：统计、明细、失败行提示、底栏按钮切换为「重新预检 / 重试失败行」；
 *     新账号通过 API 验证可登录（学员/教师）、弱口令行未落库、审计留痕、库内 scrypt 哈希无明文；
 *  4) 重试失败行（幂等）：已有行按「已跳过」处理，失败行仍失败，不重复创建；
 *  5) 重新预检 → 全部失败为弱口令时出现「允许弱口令并重新校验」→ 可创建 1 行 → 确认导入 → 成功，弱口令账号可登录；
 *  6) 导出报告（下载内容含 BOM 表头与逐行结论）、下载模板；
 *  7) 无「账号」列的表头 → 预检不展示结果区并弹出「未识别到表头」错误提示；
 *  8) 全程管理员端控制台无异常报错（忽略本次故意触发的 400 资源错误）。
 *
 * 运行：node oss-run/pw/verify-accounts-import-ui.cjs
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const STAMP = Date.now().toString(36).slice(-5);
const DATA = path.join(TMP, `accounts-import-ui-${Date.now()}`);
const PORT = 18136;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-accounts-import-ui';
const DL_DIR = path.join(SHOT_DIR, 'downloads');
fs.mkdirSync(DL_DIR, { recursive: true });

const STU_ACC = `i${STAMP}a`;
const TCH_ACC = `i${STAMP}b`;
const WEAK_ACC = `i${STAMP}c`;
const STU_NAME = '导入验收学员';
const TCH_NAME = '导入验收教师';
const WEAK_NAME = '弱口令学员';
const STRONG = 'Abc@123456';
const TCH_PWD = 'Teach@123456';
const CSV_FILE = path.join(TMP, `accounts-import-${STAMP}.csv`);
const CSV_TEXT = [
  '账号,姓名,角色,密码,班级',
  `${STU_ACC},${STU_NAME},学生,${STRONG},cls_2026_wa2`,
  `${TCH_ACC},${TCH_NAME},教师,${TCH_PWD},cls_2026_wa2`,
  `${WEAK_ACC},${WEAK_NAME},学生,123456,cls_2026_wa2`
].join('\r\n');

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
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 });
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

async function api(method, p, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(API_BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}
async function apiLogin(account, password) {
  const r = await api('POST', '/api/v1/auth/password/login', { body: { account, password } });
  return { status: r.status, token: r.json && r.json.data && r.json.data.accessToken };
}
const readDb = () => JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8'));
const userInDb = (acc) => (readDb().users || []).find((u) => u.account === acc);

/** 读取导入页统计四格：{ 总行数: '3', 可创建: '2', 跳过: '0', 失败: '1' } */
async function readStats(page, scope) {
  const cells = await scope.locator('.m-im-stats .m-sc-stat').allInnerTexts();
  const out = {};
  cells.forEach((raw) => {
    const t = norm(raw);
    const m = t.match(/^(.+?)\s*(\d+)\s*行$/);
    if (m) out[m[1]] = Number(m[2]);
  });
  return out;
}

/** 滚动到目标块后截当前视口（移动端模拟下 fullPage 截图会触发 Chromium 视口重排，导致页面状态异常，故统一用视口截图） */
async function shotAt(page, selector, name) {
  try {
    await page.locator(selector).first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(320);
  } catch { /* ignore */ }
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
}

(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(CSV_FILE, CSV_TEXT, 'utf8');
  copyTree(path.join(BFF, 'data'), DATA);
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: DATA,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_GRADING_ENABLED: '0',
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
    check('测试服务启动（隔离数据副本）', up, up ? '' : serverLog.slice(-300));
    if (!up) return;

    const adminCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await adminCtx.newPage();
    const pageErrors = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      if (/favicon|net::ERR_/i.test(t)) return;
      if (/Failed to load resource.*400/.test(t)) return; /* 故意触发的表头非法 400 */
      pageErrors.push(t);
    });
    page.on('pageerror', (e) => pageErrors.push('PAGEERROR: ' + e.message));
    await loginUI(page, 'admin');

    /* ============ 1. 入口与页面骨架 ============ */
    await page.goto(`${BASE}/me`, { waitUntil: 'load', timeout: 30000 });
    await page.locator('.m-pf-link-row').first().waitFor({ timeout: 15000 });
    const meText = norm(await page.locator('body').innerText());
    check('「我的」页出现「批量导入账号」入口（说明含 CSV 模板）', /批量导入账号/.test(meText) && /CSV 模板/.test(meText), meText.match(/批量导入账号[^我]{0,40}/)?.[0] || '');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-admin-me-entry.png'), fullPage: false });

    await page.locator('.m-pf-link-row').filter({ hasText: '批量导入账号' }).click();
    await page.waitForURL(/\/accounts\/import/, { timeout: 10000 });
    await page.locator('.m-im-page').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const headText = norm(await page.locator('.m-im-page').innerText());
    check('进入批量导入页（标题/副标题/四个步骤）', /账户导入/.test(headText) && /批量建号：先预检再入库，逐行给出原因/.test(headText)
      && ['选数据', '选项', '预检', '导入'].every((s) => headText.includes(s)));
    check('默认：重复策略=跳过保留、默认口令留空、未勾选允许弱口令', /跳过，保留原账号/.test(headText) && /留空表示每行必须自带密码/.test(await page.locator('.m-im-pwd input').getAttribute('placeholder') || '')
      && (await page.locator('.m-im-mode.on').innerText()).includes('跳过') && !(await page.locator('.m-im-sw').getAttribute('class') || '').includes('on'));
    await page.waitForFunction(() => /单次上限 2000 行/.test(document.querySelector('.m-im-meta')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
    check('行数上限来自后端（显示单次上限 2000 行）', /单次上限 2000 行/.test(norm(await page.locator('.m-im-meta').innerText())), norm(await page.locator('.m-im-meta').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-import-page.png'), fullPage: false });

    /* ============ 2. 选择文件 → 回显 ============ */
    await page.locator('.m-im-filein').setInputFiles(CSV_FILE);
    await page.waitForTimeout(600);
    const pickedText = norm(await page.locator('.m-im-picked').innerText());
    const taVal = await page.locator('.m-im-textarea').inputValue();
    check('选择 CSV 文件后回显文件名与内容', pickedText.includes(path.basename(CSV_FILE)) && taVal.includes('账号,姓名,角色,密码,班级') && taVal.split(/\r?\n/).length >= 4, pickedText);
    check('元信息显示已识别 3 行（含表头）', /已识别约 3 行（含表头）/.test(norm(await page.locator('.m-im-meta').innerText())), norm(await page.locator('.m-im-meta').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-file-picked.png'), fullPage: false });

    /* ============ 3. 预检（dryRun，不写库） ============ */
    await page.locator('.m-im-bar .m-mg-act').click();
    await page.locator('#m-im-check').waitFor({ timeout: 12000 });
    await page.waitForTimeout(600);
    const checkText = norm(await page.locator('#m-im-check').innerText());
    const pStats = await readStats(page, page.locator('#m-im-check'));
    check('预检结果区块标题与「未写库」提示', /3\. 预检结果/.test(checkText) && /未写库，确认后才生效/.test(checkText) && /重复策略：跳过保留；预检不写库。/.test(checkText));
    check('预检统计四格：总行数 3 / 可创建 2 / 跳过 0 / 失败 1', pStats['总行数'] === 3 && pStats['可创建'] === 2 && pStats['跳过'] === 0 && pStats['失败'] === 1, JSON.stringify(pStats));
    check('原因分布显示「口令不满足策略 × 1」', /原因分布/.test(checkText) && /口令不满足策略/.test(checkText) && /× 1|×1/.test(checkText), checkText.match(/原因分布[^当]{0,80}/)?.[0] || '');
    check('筛选 chips：全部 3 / 成功 2 / 跳过 0 / 失败 1', await page.locator('#m-im-check .m-im-filters .m-chip').count() === 4
      && /全部 3/.test(checkText) && /成功 2/.test(checkText) && /失败 1/.test(checkText));
    check('逐行明细 3 行：2 个「可创建」+ 1 个「不可导入」', await page.locator('#m-im-check .m-im-row').count() === 3
      && await page.locator('#m-im-check .m-im-row .m-badge').filter({ hasText: /^可创建$/ }).count() === 2
      && await page.locator('#m-im-check .m-im-row.bad').count() === 1);
    const badRow = norm(await page.locator('#m-im-check .m-im-row.bad').innerText());
    check('失败行显示行号/账号/原因/明细', badRow.includes(WEAK_ACC) && /#4/.test(badRow) && /不可导入/.test(badRow) && /口令不满足策略/.test(badRow) && /至少 10 位/.test(badRow), badRow.slice(0, 110));
    check('失败行全部为口令问题时出现提示卡「失败行全部是口令不合规」', await page.locator('.m-im-warn').count() === 1
      && /失败行全部是口令不合规/.test(norm(await page.locator('.m-im-warn').innerText()))
      && /允许弱口令并重新校验/.test(norm(await page.locator('.m-im-warn').innerText())));
    check('底栏按钮：预检 + 确认导入（2 行），且确认按钮可用', (await page.locator('.m-im-bar .m-mg-act').innerText()).includes('预检')
      && /确认导入（2 行）/.test(await page.locator('.m-im-bar .m-gr-submit').innerText())
      && !(await page.locator('.m-im-bar .m-gr-submit').isDisabled()));
    await shotAt(page, '#m-im-check', '04-preview.png');
    await shotAt(page, '#m-im-check .m-im-list', '04b-preview-rows.png');

    /* 预检未写库（读隔离库确认） */
    await page.waitForTimeout(500);
    check('预检不写库：库中尚无本次 3 个账号', !userInDb(STU_ACC) && !userInDb(TCH_ACC) && !userInDb(WEAK_ACC));

    /* 筛选「失败」只看坏行，再切回全部（chips 在吸底栏覆盖区，直接派发 DOM click） */
    await page.locator('#m-im-check .m-im-filters .m-chip').filter({ hasText: /失败/ }).evaluate((el) => el.click());
    await page.waitForTimeout(400);
    check('点「失败」chips 仅显示 1 条失败行', await page.locator('#m-im-check .m-im-row').count() === 1
      && (norm(await page.locator('#m-im-check .m-im-row').innerText()).includes(WEAK_ACC)));
    await page.locator('#m-im-check .m-im-filters .m-chip').filter({ hasText: /全部/ }).evaluate((el) => el.click());
    await page.waitForTimeout(400);
    check('切回「全部」恢复 3 行', await page.locator('#m-im-check .m-im-row').count() === 3);

    /* ============ 4. 确认导入（二次确认弹窗） ============ */
    await page.locator('.m-im-bar .m-gr-submit').click();
    await page.locator('.ant-modal-confirm').waitFor({ timeout: 6000 });
    await page.waitForTimeout(400);
    const modalText = norm(await page.locator('.ant-modal-confirm').innerText());
    check('弹出二次确认：「确认导入 2 个账号」并说明写库与审计', /确认导入 2 个账号/.test(modalText) && /scrypt/.test(modalText) && /账户批量导入/.test(modalText) && /再想想/.test(modalText), modalText.slice(0, 90));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-confirm-modal.png'), fullPage: false });
    await page.locator('.ant-modal-confirm .ant-btn-primary').click();
    await page.locator('#m-im-result').waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);

    const resText = norm(await page.locator('#m-im-result').innerText());
    const rStats = await readStats(page, page.locator('#m-im-result'));
    check('导入结果区块：标题/已写入账号库/新建 2 行的说明', /4\. 导入结果/.test(resText) && /已写入账号库/.test(resText) && /含新建 2 行、更新 0 行/.test(resText), resText.slice(0, 80));
    check('结果统计：总行数 3 / 成功 2 / 跳过 0 / 失败 1', rStats['总行数'] === 3 && rStats['成功'] === 2 && rStats['跳过'] === 0 && rStats['失败'] === 1, JSON.stringify(rStats));
    check('结果明细：2 个「已创建」+ 1 个「失败」，失败行仍给出原因', await page.locator('#m-im-result .m-im-row .m-badge').filter({ hasText: /^已创建$/ }).count() === 2
      && await page.locator('#m-im-result .m-im-row.bad').count() === 1
      && /口令不满足策略/.test(norm(await page.locator('#m-im-result .m-im-row.bad').innerText())));
    check('失败行提示「失败行不必手改文件」与底栏「重试失败行（1）」', /失败行不必手改文件/.test(norm(await page.locator('.m-im-tip').innerText()))
      && /重试失败行（1）/.test(await page.locator('.m-im-bar .m-gr-submit').innerText())
      && (await page.locator('.m-im-bar .m-mg-act').innerText()).includes('重新预检'));
    await shotAt(page, '#m-im-result', '06-import-result.png');
    await shotAt(page, '#m-im-result .m-im-list', '06b-import-result-rows.png');

    /* 落库核验：库内 scrypt 哈希、无明文；弱口令行未落库；审计一条 */
    await page.waitForTimeout(700);
    const uStu = userInDb(STU_ACC);
    const uTch = userInDb(TCH_ACC);
    check('库中已创建学员/教师，口令为 scrypt 哈希且无明文', !!uStu && !!uTch
      && String(uStu.passwordHash).startsWith('scrypt$16384$8$1$') && String(uTch.passwordHash).startsWith('scrypt$16384$8$1$')
      && uStu.password === undefined && uTch.password === undefined && uStu.role === 'student' && uTch.role === 'teacher',
      `student=${!!uStu}, teacher=${!!uTch}`);
    check('弱口令行未落库（库中无该账号）', !userInDb(WEAK_ACC));
    const adminApi = await apiLogin('admin', '123456');
    const auditRes = await api('GET', '/api/v1/audit?page=1&pageSize=20', { token: adminApi.token });
    const auditHit = ((auditRes.json && auditRes.json.data && auditRes.json.data.items) || []).find((x) => x.action === '账户批量导入' && /新增 2 · 更新 0 · 跳过 0 · 失败 1/.test(x.detail || ''));
    check('审计记录「账户批量导入」：新增 2 / 跳过 0 / 失败 1', !!auditHit, auditHit ? auditHit.detail : '未找到审计记录');

    /* 新账号 API 实测：学员、教师可登录；弱口令账号不可登录 */
    const sLogin = await apiLogin(STU_ACC, STRONG);
    const tLogin = await apiLogin(TCH_ACC, TCH_PWD);
    const wLogin = await apiLogin(WEAK_ACC, '123456');
    check('新学员使用行内口令可登录且角色为 student', sLogin.status === 200 && !!sLogin.token
      && (await api('GET', '/api/v1/me', { token: sLogin.token })).json.data.roles.includes('student'));
    check('新教师使用行内口令可登录且角色为 teacher', tLogin.status === 200 && !!tLogin.token
      && (await api('GET', '/api/v1/me', { token: tLogin.token })).json.data.roles.includes('teacher'));
    check('弱口令账号未创建，无法登录', wLogin.status === 401, `status=${wLogin.status}`);

    /* ============ 5. 重试失败行（幂等） ============ */
    await page.locator('.m-im-bar .m-gr-submit').click();
    await page.waitForTimeout(1400);
    const retryText = norm(await page.locator('#m-im-result').innerText());
    const retryStats = await readStats(page, page.locator('#m-im-result'));
    check('重试失败行后：已有 2 行「已跳过」、失败仍 1 行、无新建（幂等）', retryStats['成功'] === 0 && retryStats['跳过'] === 2 && retryStats['失败'] === 1
      && /含新建 0 行、更新 0 行/.test(retryText)
      && await page.locator('#m-im-result .m-im-row').filter({ hasText: '已跳过' }).count() === 2
      && (await page.locator('#m-im-result .m-im-row.skip').count()) === 2, JSON.stringify(retryStats));
    check('重试后库中账号数不变（未重复创建）', (readDb().users || []).filter((u) => [STU_ACC, TCH_ACC].includes(u.account)).length === 2 && !userInDb(WEAK_ACC));
    await shotAt(page, '#m-im-result', '07-retry-failed.png');

    /* ============ 6. 重新预检 → 允许弱口令并重新校验 → 导入 1 行 ============ */
    await page.locator('.m-im-bar .m-mg-act').click();
    await page.locator('#m-im-check').waitFor({ timeout: 12000 });
    await page.waitForTimeout(500);
    const pre2 = await readStats(page, page.locator('#m-im-check'));
    check('重新预检：可创建 0 / 跳过 2 / 失败 1，确认导入按钮禁用', pre2['可创建'] === 0 && pre2['跳过'] === 2 && pre2['失败'] === 1
      && await page.locator('.m-im-bar .m-gr-submit').isDisabled() && /确认导入/.test(await page.locator('.m-im-bar .m-gr-submit').innerText()), JSON.stringify(pre2));

    await page.locator('.m-im-warn .m-gr-submit').click();
    await page.waitForTimeout(1400);
    const pre3 = await readStats(page, page.locator('#m-im-check'));
    check('点「允许弱口令并重新校验」后：可创建 1 / 跳过 2 / 失败 0', pre3['可创建'] === 1 && pre3['跳过'] === 2 && pre3['失败'] === 0, JSON.stringify(pre3));
    check('允许弱口令后「允许弱口令」开关为开启态', (await page.locator('.m-im-sw').getAttribute('class') || '').includes('on'));
    await shotAt(page, '.m-im-warn', '08-allow-weak-preview.png');

    await page.locator('.m-im-bar .m-gr-submit').click();
    await page.locator('.ant-modal-confirm').waitFor({ timeout: 6000 });
    await page.waitForTimeout(350);
    check('二次确认：「确认导入 1 个账号」', /确认导入 1 个账号/.test(norm(await page.locator('.ant-modal-confirm').innerText())));
    await page.locator('.ant-modal-confirm .ant-btn-primary').click();
    await page.locator('#m-im-result').waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);
    const res3Stats = await readStats(page, page.locator('#m-im-result'));
    check('弱口令行导入完成：成功 1 行、失败 0 行，明细为「已创建」', res3Stats['成功'] === 1 && res3Stats['失败'] === 0 && res3Stats['跳过'] === 2
      && await page.locator('#m-im-result .m-im-row').filter({ hasText: '已创建' }).count() === 1, JSON.stringify(res3Stats));
    const wAfter = await apiLogin(WEAK_ACC, '123456');
    check('允许弱口令后弱口令账号已落库且可登录（记录当前策略行为）', wAfter.status === 200 && !!userInDb(WEAK_ACC), `status=${wAfter.status}`);
    await shotAt(page, '#m-im-result', '09-weak-imported.png');

    /* ============ 7. 导出报告（下载） ============ */
    const barBtn = page.locator('.m-im-bar .m-gr-submit');
    check('全部成功后底栏按钮变为「导出报告」', /导出报告/.test(await barBtn.innerText()), await barBtn.innerText());
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), barBtn.click()]);
    const reportPath = path.join(DL_DIR, dl.suggestedFilename());
    await dl.saveAs(reportPath);
    const report = fs.readFileSync(reportPath, 'utf8');
    check('导出报告文件名与内容（BOM + 表头 + 3 行结论）', /^账户导入报告-\d{4}-\d{2}-\d{2}\.csv$/.test(dl.suggestedFilename())
      && report.startsWith('\uFEFF') && report.includes('行号,账号,姓名,角色,结果,原因,明细')
      && report.includes(WEAK_ACC) && /已创建/.test(report) && /已跳过/.test(report), dl.suggestedFilename());

    /* ============ 8. 下载模板 ============ */
    const tplBtn = page.locator('#m-im-data .m-mg-acts .m-mg-act').first();
    const [dlTpl] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), tplBtn.click()]);
    const tplPath = path.join(DL_DIR, dlTpl.suggestedFilename());
    await dlTpl.saveAs(tplPath);
    const tpl = fs.readFileSync(tplPath, 'utf8');
    check('下载模板：文件名与表头正确（账号,姓名,角色,密码,部门,邮箱,学号）', dlTpl.suggestedFilename() === '账户导入模板.csv'
      && tpl.startsWith('\uFEFF账号,姓名,角色,密码,部门,邮箱,学号'), dlTpl.suggestedFilename());

    /* ============ 9. 表头非法：预检被拒并提示 ============ */
    await page.locator('.m-im-textarea').fill('姓名,密码\n张三,Abc@123456');
    await page.waitForTimeout(400);
    await page.locator('.m-im-bar .m-mg-act').click();
    await page.waitForTimeout(1500);
    const bodyAfterBad = norm(await page.locator('body').innerText());
    check('无「账号」列的表头：不展示预检结果，并提示「未识别到表头」', await page.locator('#m-im-check').count() === 0
      && await page.locator('.m-im-warn').count() === 0
      && /未识别到表头/.test(bodyAfterBad), (bodyAfterBad.match(/未识别到表头[^。]{0,30}/) || [''])[0]);
    check('非法预检后库中账号数不变（未误建）', !userInDb(`${WEAK_ACC}x`) && (readDb().users || []).filter((u) => u.account === '张三').length === 0);
    await page.screenshot({ path: path.join(SHOT_DIR, '10-bad-header.png'), fullPage: false });

    check('管理员端控制台无异常报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  } catch (e) {
    failedCount += 1;
    console.log('FATAL', e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n') : e);
    try {
      const pages = browser.contexts().flatMap((c) => c.pages());
      if (pages[0]) await pages[0].screenshot({ path: path.join(SHOT_DIR, '99-fatal.png'), fullPage: true });
    } catch { /* ignore */ }
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(CSV_FILE, { force: true }); } catch { /* ignore */ }
  }
  const failed = results.filter((r) => !r.pass).length + failedCount;
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - results.filter((r) => !r.pass).length} fail=${failed}`);
  process.exit(failed ? 1 : 0);
})();

/* 验收：默认收起题量/总分设置（仅小按钮，AI 难度评估状态条隐藏），正常直接组卷；点击按钮可展开调整 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/setup-collapsed-test';
const DATA = path.join(TMP, 'data');
const PORT = 18107;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-setup-collapsed';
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
  const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK}.json`), 'utf8'));
  const items = {};
  bankQs.forEach((q, i) => {
    items[String(q.id)] = { inputHash: 'test', score: 1 + (i % 5), model: 'deepseek-chat', at: new Date().toISOString() };
  });
  fs.writeFileSync(path.join(DATA, 'ai-difficulty-cache.json'), JSON.stringify({ version: 1, items }), 'utf8');
}

let token = '';
async function api(p, body, method) {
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
      YJ_AI_DIFFICULTY_ENABLED: '1',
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

    const login = await api('/api/v1/auth/password/login', { account: 'admin', password: '123456' });
    token = login.data?.data?.accessToken || '';
    check('管理员登录成功', login.data?.code === 'OK' && !!token, '');

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    const reqBodies = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    page.on('request', (r) => {
      if (/\/admin\/exams\/(draft|publish)$/.test(r.url())) {
        try { reqBodies.push({ url: r.url(), body: JSON.parse(r.postData() || '{}') }); } catch { /* ignore */ }
      }
    });
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
        localStorage.removeItem('yj_workbench_ai_difficulty_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(900);

    /* 默认收起态 */
    const toggle = page.locator('.paper-setup-toggle');
    check('默认显示“设置题目数量”小按钮', (await toggle.count()) === 1 && /设置题目数量/.test(norm(await toggle.innerText())) && (await toggle.getAttribute('aria-expanded')) === 'false', norm(await toggle.innerText()));
    check('题量/总分设置默认隐藏', (await page.locator('.paper-total-input').count()) === 0 && (await page.locator('.paper-type-grid').count()) === 0 && (await page.locator('.paper-setup-panel').count()) === 0, '');
    check('AI 难度评估状态条已隐藏', (await page.locator('.paper-ai-status').count()) === 0 && !(await page.getByText('AI 难度评估', { exact: false }).count()), '');
    check('难度配比仍不存在', !(await page.getByText('难度配比', { exact: false }).count()), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-default-collapsed.png'), fullPage: false });

    /* 不展开直接正常组卷 → 默认 20 题 / 100 分 */
    await page.locator('.m-card button').filter({ hasText: /^(发布试卷|重新生成试卷)$/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);
    const reqDefault = [...reqBodies].reverse().find((x) => /\/exams\/draft$/.test(x.url));
    check('正常组卷请求默认 22 题（5/5/10/2）/ 100 分', !!reqDefault && reqDefault.body.totalScore === 100 && reqDefault.body.counts?.single === 5 && reqDefault.body.counts?.multiple === 5 && reqDefault.body.counts?.judge === 10 && reqDefault.body.counts?.essay === 2, reqDefault ? JSON.stringify(reqDefault.body.counts) + ' total=' + reqDefault.body.totalScore : 'none');
    const drawerTitle = norm(await page.locator('.paper-drawer-title').innerText());
    check('直接组卷生成 22 题 / 100 分草稿', /共 22 题 · 100 分 · 20 分钟/.test(drawerTitle), drawerTitle);
    const hds = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('默认草稿分值 4/6/2/15', hds.length === 4 && /每题 4 分/.test(hds[0]) && /每题 6 分/.test(hds[1]) && /每题 2 分/.test(hds[2]) && /每题 15 分/.test(hds[3]), hds.join(' || '));
    await page.getByRole('button', { name: /返回修改/ }).click();
    await page.waitForTimeout(500);

    /* 展开设置 */
    await toggle.click();
    await page.waitForTimeout(500);
    const totalInput = page.locator('.paper-total-input');
    const tiles = page.locator('.paper-type-tile');
    check('点击按钮展开完整设置', (await page.locator('.paper-setup-panel').count()) === 1 && (await totalInput.count()) === 1 && (await tiles.count()) === 4 && (await toggle.getAttribute('aria-expanded')) === 'true' && /收起设置/.test(norm(await toggle.innerText())), norm(await toggle.innerText()));
    check('展开后总分为 100', (await totalInput.inputValue()) === '100', await totalInput.inputValue());
    const tileTexts = (await tiles.allInnerTexts()).map(norm);
    check('展开后默认分值 4/6/2/15', /每题 4 分/.test(tileTexts[0]) && /每题 6 分/.test(tileTexts[1]) && /每题 2 分/.test(tileTexts[2]) && /每题 15 分/.test(tileTexts[3]), tileTexts.join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-expanded.png'), fullPage: false });

    await totalInput.click();
    await totalInput.fill('120');
    await totalInput.press('Enter');
    await page.waitForTimeout(600);
    const tile120 = (await tiles.allInnerTexts()).map(norm);
    check('改总分 120：每题 5/7/2/20 分', (await totalInput.inputValue()) === '120' && /每题 5 分/.test(tile120[0]) && /每题 7 分/.test(tile120[1]) && /每题 2 分/.test(tile120[2]) && /每题 20 分/.test(tile120[3]), tile120.join(' | '));
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(600);
    const tile6 = (await tiles.allInnerTexts()).map(norm);
    check('加 1 道单选：每题 4/8/2/18 分且总分 120', (await totalInput.inputValue()) === '120' && /每题 4 分/.test(tile6[0]) && /每题 8 分/.test(tile6[1]) && /每题 2 分/.test(tile6[2]) && /每题 18 分/.test(tile6[3]), tile6.join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-adjusted-120.png'), fullPage: false });

    /* 收起后保留设置，再次组卷按 23 题 / 120 分 */
    await toggle.click();
    await page.waitForTimeout(400);
    check('可再次收起设置', (await page.locator('.paper-setup-panel').count()) === 0 && (await page.locator('.paper-total-input').count()) === 0 && /设置题目数量/.test(norm(await toggle.innerText())), '');
    await page.locator('.m-card button').filter({ hasText: /重新生成试卷|发布试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);
    const reqAdj = [...reqBodies].reverse().find((x) => /\/exams\/draft$/.test(x.url));
    check('调整后组卷按 23 题 / 120 分', !!reqAdj && reqAdj.body.totalScore === 120 && reqAdj.body.counts?.single === 6, reqAdj ? JSON.stringify(reqAdj.body.counts) + ' total=' + reqAdj.body.totalScore : 'none');
    const title2 = norm(await page.locator('.paper-drawer-title').innerText());
    check('调整后草稿 23 题 / 120 分', /共 23 题 · 120 分/.test(title2), title2);

    const realErrors = errors.filter((e) => !/Failed to load resource.*(401|404)/i.test(e));
    check('全程无控制台错误', realErrors.length === 0, realErrors.slice(0, 3).join(' || '));
  } catch (e) {
    check('测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

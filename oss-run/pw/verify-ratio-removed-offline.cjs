/* 离线混合包（dist-app）验收：保留总分输入 + 离线 AI 难度估算，移除难度配比与按难度计分，同题型统一分值 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18107;
const BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-ratio-removed-offline';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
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

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|api\/v1|CORS/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1500);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
        localStorage.removeItem('yj_workbench_ai_difficulty_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);

    const toggle = page.locator('.paper-setup-toggle');
    check('离线包默认收起设置并显示小按钮', (await toggle.count()) === 1 && /设置题目数量/.test(norm(await toggle.innerText())) && (await page.locator('.paper-total-input').count()) === 0 && (await page.locator('.paper-type-grid').count()) === 0, norm(await toggle.innerText()));
    check('离线包隐藏 AI 难度评估状态条且无难度配比', (await page.locator('.paper-ai-status').count()) === 0 && !(await page.getByText('AI 难度评估', { exact: false }).count()) && !(await page.getByText('难度配比', { exact: false }).count()), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '00-offline-collapsed.png'), fullPage: false });
    await toggle.click();
    await page.waitForTimeout(500);
    const totalInput = page.locator('.paper-total-input');
    check('离线包点击按钮展开总分设置', (await totalInput.count()) === 1 && (await totalInput.inputValue()) === '100', await totalInput.inputValue());

    const tiles = page.locator('.paper-type-tile');
    const tileAll = async () => (await tiles.allInnerTexts()).map(norm);
    let t = await tileAll();
    check('离线包默认 100 分 4/6/2/15', t.length === 4 && /每题 4 分/.test(t[0]) && /每题 6 分/.test(t[1]) && /每题 2 分/.test(t[2]) && /每题 15 分/.test(t[3]), t.join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-offline-restored.png'), fullPage: false });

    const setTotal = async (v) => {
      await totalInput.click();
      await totalInput.fill(String(v));
      await totalInput.press('Enter');
      await page.waitForTimeout(550);
    };
    await setTotal(120);
    t = await tileAll();
    check('离线包 120 分规划为 5/7/2/20', /每题 5 分/.test(t[0]) && /每题 7 分/.test(t[1]) && /每题 2 分/.test(t[2]) && /每题 20 分/.test(t[3]), t.join(' | '));

    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(500);
    t = await tileAll();
    check('离线包加单选至 6 题后 4/8/2/18', (await totalInput.inputValue()) === '120' && /每题 4 分/.test(t[0]) && /每题 8 分/.test(t[1]) && /每题 2 分/.test(t[2]) && /每题 18 分/.test(t[3]), t.join(' | '));

    await page.locator('.m-card').getByRole('button', { name: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(600);
    const title = norm(await page.locator('.paper-drawer-title').innerText());
    check('离线草稿标题 23 题 / 120 分', /共 23 题 · 120 分 · 20 分钟/.test(title), title);
    const hd = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('离线草稿分组头每题 4/8/2/18 且无难度区间', hd.length === 4 && /每题 4 分/.test(hd[0]) && /每题 8 分/.test(hd[1]) && /每题 2 分/.test(hd[2]) && /每题 18 分/.test(hd[3]) && !hd.some((x) => /按难度|–/.test(x)), hd.join(' || '));
    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(900);
    const tip = norm(await page.locator('.paper-published-tip').innerText());
    check('离线发布成功共 23 题 / 120 分', /共 23 题 \/ 120 分/.test(tip), tip);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-offline-published.png'), fullPage: false });

    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    check('离线刷新后保持收起', (await page.locator('.paper-total-input').count()) === 0 && (await page.locator('.paper-setup-toggle').count()) === 1, '');
    await page.locator('.paper-setup-toggle').click();
    await page.waitForTimeout(500);
    check('离线刷新后保持 120 分', (await page.locator('.paper-total-input').inputValue()) === '120', await page.locator('.paper-total-input').inputValue());
    check('离线流程无功能性控制台错误', errors.length === 0, errors.slice(0, 3).join(' | ') || 'ok');
  } catch (e) {
    check('离线测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

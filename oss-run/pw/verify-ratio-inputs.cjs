/* 验证三处新交互：①难度配比默认折叠，点 + 展开；②占比输入 0 时输入数字替换前导 0（无 05）；③上/下三角按当前值 10% 增减，每次点击只调一次 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/ratio-input-test';
const DATA = path.join(TMP, 'data');
const PORT = 18099;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-ratio-inputs';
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
    if (fs.existsSync(src) && !fs.existsSync(path.join(DATA, f))) fs.copyFileSync(src, path.join(DATA, f));
  }
  const banksSrc = path.join(BFF, 'data', 'v2-banks');
  const banksDst = path.join(DATA, 'v2-banks');
  fs.mkdirSync(banksDst, { recursive: true });
  for (const f of fs.readdirSync(banksSrc)) {
    if (!fs.existsSync(path.join(banksDst, f))) fs.copyFileSync(path.join(banksSrc, f), path.join(banksDst, f));
  }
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
      YJ_AI_DIFFICULTY_ENABLED: '0',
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
    for (let i = 0; i < 60; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/yj/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('本地服务启动', up, log.slice(-200));

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2000);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
        localStorage.removeItem('yj_workbench_difficulty_ratios_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);

    const box = page.locator('.paper-difficulty-box');
    const toggle = page.locator('.paper-difficulty-toggle');
    const body = page.locator('.paper-difficulty-body');
    const ratioInputs = box.locator('.paper-difficulty-field input');
    const allRatios = async () => ratioInputs.evaluateAll((els) => els.map((e) => Number(e.value)));

    /* 1. 默认折叠：只有一个展开按钮，无输入框 */
    check('难度配比默认折叠（正文隐藏）', (await body.count()) === 0, `body=${await body.count()}`);
    check('折叠态显示展开加号按钮', (await toggle.count()) === 1 && (await toggle.innerText()).includes('+'), norm(await toggle.innerText()));
    check('折叠态无比例输入框', (await ratioInputs.count()) === 0, String(await ratioInputs.count()));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-collapsed.png'), fullPage: false });

    /* 2. 点击 + 展开，出现 9 个输入框，默认 50/30/20 */
    await toggle.click();
    await page.waitForTimeout(400);
    check('点击 + 后展开正文', (await body.count()) === 1 && (await toggle.innerText()).includes('−'), norm(await toggle.innerText()));
    check('展开后 9 个比例输入框', (await ratioInputs.count()) === 9, String(await ratioInputs.count()));
    check('默认配比 50/30/20', JSON.stringify(await allRatios()) === JSON.stringify([50,30,20,50,30,20,50,30,20]), JSON.stringify(await allRatios()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-expanded.png'), fullPage: false });

    /* 3. 前导 0：先把单选简单置 0，再输入 60，应显示 60 而非 060 */
    const first = ratioInputs.nth(0);
    await first.fill('0');
    await page.waitForTimeout(300);
    check('先把单选简单置 0', (await first.inputValue()) === '0', await first.inputValue());
    await first.click();
    await first.press('End');
    await first.type('60', { delay: 60 });
    await page.waitForTimeout(350);
    const afterType = await first.inputValue();
    check('值为 0 时输入 60 直接替换，无前导 0（60 而非 060）', afterType === '60', afterType);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-no-leading-zero.png'), fullPage: false });

    /* 4. 上下三角步进：当前值 50 时点上 → 55，点下 → 45；每次点击只调一次 */
    const midInput = ratioInputs.nth(1); // 单选-中档，当前 20（50/30/20 因 simple=60 重排后变化，另取一个干净值）
    // 先把单选简单改回 50，得到标准 50/30/20
    await first.fill('50');
    await page.waitForTimeout(300);
    const before = Number(await midInput.inputValue());
    const upBtn = page.locator('.paper-difficulty-cell').nth(1).locator('.paper-difficulty-stepper button').nth(0);
    const downBtn = page.locator('.paper-difficulty-cell').nth(1).locator('.paper-difficulty-stepper button').nth(1);
    await upBtn.click();
    await page.waitForTimeout(300);
    const afterUp = Number(await midInput.inputValue());
    check(`点上三角按当前值 10% 增加（${before}→${Math.max(0, Math.min(100, before + Math.max(1, Math.round(before * 0.1))))}）`, afterUp === Math.max(0, Math.min(100, before + Math.max(1, Math.round(before * 0.1)))), `${before}→${afterUp}`);
    await downBtn.click();
    await page.waitForTimeout(300);
    const afterDown = Number(await midInput.inputValue());
    check(`点下三角按当前值 10% 减少（${afterUp}→${Math.max(0, Math.min(100, afterUp - Math.max(1, Math.round(afterUp * 0.1))))}）`, afterDown === Math.max(0, Math.min(100, afterUp - Math.max(1, Math.round(afterUp * 0.1)))), `${afterUp}→${afterDown}`);
    // 再点一次上，验证单次点击只调一次（不连跳）
    await upBtn.click();
    await page.waitForTimeout(300);
    const afterUp2 = Number(await midInput.inputValue());
    check('每次点击只调整一次（不长按连跳）', afterUp2 === afterDown + Math.max(1, Math.round(afterDown * 0.1)), `${afterDown}→${afterUp2}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-stepper.png'), fullPage: false });

    /* 5. 收起后正文隐藏但配比数据保留 */
    const beforeCollapse = await allRatios();
    await toggle.click();
    await page.waitForTimeout(300);
    check('点 − 收起正文', (await body.count()) === 0 && (await toggle.innerText()).includes('+'), norm(await toggle.innerText()));
    await toggle.click();
    await page.waitForTimeout(300);
    check('重新展开后配比数据保留（未被收起重置）', JSON.stringify(await allRatios()) === JSON.stringify(beforeCollapse), `收起前 ${JSON.stringify(beforeCollapse)} / 展开后 ${JSON.stringify(await allRatios())}`);

    check('全程无控制台错误', errors.length === 0, errors.slice(0, 3).join(' || '));
  } catch (e) {
    check('UI 测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

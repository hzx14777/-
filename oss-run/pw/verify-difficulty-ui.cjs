/* 移动端 390×844 实测：难度配比输入 → 题量/分值联动 → 草稿难度标签 → 发布 → 刷新记忆；AI 面板已移除 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/ratio-ui-test';
const DATA = path.join(TMP, 'data');
const PORT = 18097;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-difficulty-ratio';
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
    await page.waitForTimeout(1000);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2200);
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

    /* 1. AI 面板彻底移除，难度配比面板出现 */
    check('AI 难度评估面板已移除', (await page.locator('.paper-ai-box').count()) === 0 && !(await page.getByText('AI 难度评估').count()), '');
    const box = page.locator('.paper-difficulty-box');
    check('难度配比面板存在', (await box.count()) === 1 && /难度配比/.test(await box.innerText()), '');
    const ratioInputs = box.locator('.paper-difficulty-field input');
    check('共有 9 个比例输入框（3 题型 × 3 档）', (await ratioInputs.count()) === 9, String(await ratioInputs.count()));
    const allRatios = async () => ratioInputs.evaluateAll((els) => els.map((e) => Number(e.value)));
    check('默认配比 50/30/20', JSON.stringify(await allRatios()) === JSON.stringify([50,30,20,50,30,20,50,30,20]), JSON.stringify(await allRatios()));
    const totalInput = page.locator('.paper-total-input');
    check('默认总分 100', (await totalInput.inputValue()) === '100', await totalInput.inputValue());
    const tiles = page.locator('.paper-type-tile');
    const tileTexts = await tiles.allInnerTexts();
    check(
      '默认分值按难度分档（单选 3/4/7 · 多选 4/7/10 · 判断 1/2/3 · 论述 17）',
      /简3题×3分/.test(tileTexts[0]) && /中1题×4分/.test(tileTexts[0]) && /难1题×7分/.test(tileTexts[0]) &&
      /简3题×4分/.test(tileTexts[1]) && /难1题×10分/.test(tileTexts[1]) &&
      /简5题×1分/.test(tileTexts[2]) && /难2题×3分/.test(tileTexts[2]) && /每题 17 分/.test(tileTexts[3]),
      tileTexts.map(norm).join(' | ')
    );
    check('题型小计合计 100', [20, 29, 17, 34].every((v, i) => tileTexts[i].includes(`${v}分`)), tileTexts.map(norm).join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-default-ratios.png'), fullPage: false });

    /* 2. 修改单选简单占比 50 → 80，其余两档自动配平 12/8 */
    await ratioInputs.nth(0).fill('80');
    await page.waitForTimeout(550);
    check('改一档其余两档自动配平（80/12/8）', JSON.stringify((await allRatios()).slice(0, 3)) === JSON.stringify([80,12,8]), JSON.stringify((await allRatios()).slice(0, 3)));
    const t2 = await tiles.allInnerTexts();
    check('配比变化后分值重排（单选 4 题简单 ×3 分、1 题中档 ×5 分）', /简4题×3分/.test(t2[0]) && /中1题×5分/.test(t2[0]) && /难0题/.test(t2[0]) === false, norm(t2[0]));
    check('配比写入本地记忆', JSON.parse(await page.evaluate(() => localStorage.getItem('yj_workbench_difficulty_ratios_v1'))).single.easy === 80, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '02-single-easy-80.png'), fullPage: false });

    /* 3. 总分改成 120，各难度分值继续按总分重排 */
    await totalInput.click();
    await totalInput.fill('120');
    await totalInput.press('Enter');
    await page.waitForTimeout(550);
    check('总分改为 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());
    const t3 = await tiles.allInnerTexts();
    check('总分 120 下论述每题 20 分', /每题 20 分/.test(t3[3]), norm(t3[3]));
    check('总分 120 下比例保持 80/12/8', JSON.stringify((await allRatios()).slice(0, 3)) === JSON.stringify([80,12,8]), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-total-120.png'), fullPage: false });

    /* 4. 非法总分仍被拦截并还原 */
    await totalInput.click();
    await totalInput.fill('5');
    await totalInput.press('Enter');
    await page.waitForTimeout(450);
    check('过低总分被拒且还原 120', (await totalInput.inputValue()) === '120', await totalInput.inputValue());

    /* 5. 生成草稿：难度标签与按难度分值展示 */
    const cardButtons = page.locator('.m-card button');
    await cardButtons.filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(700);
    const title = norm(await page.locator('.paper-drawer-title').innerText());
    check('草稿抽屉 22 题 / 120 分', /共 22 题 · 120 分/.test(title), title);
    const heads = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('分组头显示按难度赋分', heads.length === 4 && heads.slice(0, 3).every((h) => /按难度/.test(h)), heads.join(' || '));
    const tags = (await page.locator('.paper-q-meta .kb-tag').allInnerTexts()).map(norm);
    check('题目带简单/中档/困难标签', tags.filter((t) => t === '简单').length > 0 && tags.filter((t) => t === '中档').length > 0 && tags.filter((t) => t === '困难').length > 0, `简${tags.filter((t)=>t==='简单').length}/中${tags.filter((t)=>t==='中档').length}/难${tags.filter((t)=>t==='困难').length}`);
    const scores = tags.filter((t) => /^\d+ 分$/.test(t)).map((t) => Number(t.split(' ')[0]));
    check('草稿题目分值合计 120', scores.reduce((a, b) => a + b, 0) === 120, String(scores.reduce((a, b) => a + b, 0)));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-drawer-difficulty.png'), fullPage: false });

    /* 6. 发布并刷新：配比与总分记忆 */
    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(1500);
    const tip = norm(await page.locator('.paper-published-tip').innerText());
    check('发布成功 22 题 / 120 分', /共 22 题 \/ 120 分/.test(tip), tip);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-published.png'), fullPage: false });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);
    check('刷新后总分仍为 120', (await page.locator('.paper-total-input').inputValue()) === '120', '');
    check('刷新后配比仍为 80/12/8', JSON.stringify((await page.locator('.paper-difficulty-field input').evaluateAll((els) => els.map((e) => Number(e.value)))).slice(0, 3)) === JSON.stringify([80,12,8]), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '06-after-reload.png'), fullPage: false });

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

/* 验收：学员端退出刷题保留进度与做题痕迹，「继续刷题」直接回到退出前那道题并还原之前题目的作答痕迹 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `practice-resume-ui-${Date.now()}`);
const PORT = 18141;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-practice-resume';
const BANK = 'bank_plan_3ffedf5f_w02';
const BANK_TITLE = '第02周 · 网络通信基础题库';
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
    fs.copyFileSync(path.join(BFF, 'data', f), path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
  const domainFile = path.join(DATA, 'v2-domain.json');
  const d = JSON.parse(fs.readFileSync(domainFile, 'utf8'));
  d.practiceProgress = d.practiceProgress || {};
  /* 还原截图现场：u_stu1 第02周已练 3 题（J001/J002 答错选 T、J003 答对选 T），退出后没有任何会话痕迹 */
  d.practiceProgress.u_stu1 = d.practiceProgress.u_stu1 || {};
  d.practiceProgress.u_stu1[BANK] = {
    practicedIds: ['W02-J001', 'W02-J002', 'W02-J003'],
    correctIds: ['W02-J003'],
    practicedToday: 3
  };
  d.wrongRewrites = (d.wrongRewrites || []).filter(
    (w) =>
      !(
        w.userId === 'u_stu1' &&
        (w.sourceType || 'bank') === 'bank' &&
        ['W02-J001', 'W02-J002', 'W02-J003', 'W02-J004', 'W02-J005', 'W02-J006', 'W02-J007'].includes(w.qid)
      )
  );
  const mkWrong = (qid) => ({
    id: `wr_ui_test_${qid}`,
    userId: 'u_stu1',
    qid,
    bankId: BANK,
    sourceType: 'bank',
    sourceTitle: BANK_TITLE,
    type: 'judge',
    myLastAnswer: 'T',
    answer: 'F',
    analysis: '',
    wrongCount: 1,
    rewriteStatus: 'pending',
    rewriteDeadline: new Date(Date.now() + 3 * 86400000).toISOString()
  });
  d.wrongRewrites.unshift(mkWrong('W02-J001'), mkWrong('W02-J002'));
  fs.writeFileSync(domainFile, JSON.stringify(d, null, 2), 'utf8');
}

async function uiLogin(ctx, account) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(900);
  await page.locator('input').nth(0).fill(account);
  await page.locator('input[type=password]').fill('123456');
  await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(1800);
  return { page, errors };
}

async function waitPractice(page) {
  await page.locator('.kb-flash-card').waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
}
async function progressText(page) {
  return norm(await page.locator('.kb-flash-progress').innerText());
}
async function stemText(page) {
  return norm(await page.locator('.kb-flash-stem').innerText());
}
async function optButton(page, text) {
  return page.locator('.kb-flash-card button').filter({ hasText: text }).first();
}
async function optColor(page, text) {
  const b = await optButton(page, text);
  return b.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { border: cs.borderTopColor, bg: cs.backgroundColor };
  });
}
function isRed(c) {
  return /rgb\(239,\s*68,\s*68\)/.test(c.border) && /rgb\(254,\s*242,\s*242\)/.test(c.bg);
}
function isGreen(c) {
  return /rgb\(16,\s*185,\s*129\)/.test(c.border) && /rgb\(236,\s*253,\s*245\)/.test(c.bg);
}
async function cardText(page) {
  return norm(await page.locator('.kb-flash-card').innerText());
}
async function rowOf(page) {
  return page.locator('.hm-ch-row').filter({ hasText: '第02周' }).first();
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
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += String(d)));
  server.stderr.on('data', (d) => (serverLog += String(d)));

  const browser = await chromium.launch({ headless: true });
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${BASE}/login`);
        if (r.status < 500) {
          up = true;
          break;
        }
      } catch {
        /* wait */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, serverLog.slice(-200));
    if (!up) return;

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const { page, errors } = await uiLogin(ctx, '2023011');
    await page.waitForFunction(() => document.querySelectorAll('.hm-ch-row').length > 0, null, { timeout: 15000 });
    await page.waitForTimeout(500);

    /* 1. 学员端首页：第02周显示已练 3/420，按钮为「继续刷题」 */
    let row = await rowOf(page);
    let rowText = norm(await row.innerText());
    check('首页第02周显示「已练 3/420 题」且按钮为「继续刷题」', /已练 3\/420 题/.test(rowText) && /继续刷题/.test(norm(await row.locator('.hm-ch-btn').innerText())), rowText.slice(0, 60));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-hall-before.png') });

    /* 2. 点击「继续刷题」：直接进入退出前那道（第 4 题），带恢复提示 */
    await row.locator('.hm-ch-btn').click();
    await waitPractice(page);
    let pt = await progressText(page);
    let st = await stemText(page);
    let ct = await cardText(page);
    check('点击「继续刷题」直接进入第 4 题（退出前所在位置之后的续刷题）', /4\s*\/\s*50/.test(pt) && st === '网页文字和图片可以通过网络传输。', `${pt} | ${st}`);
    check('顶部显示已恢复上次进度提示（已做 3 题，从第 4 题继续）', /已恢复上次刷题进度/.test(ct) && /已做 3 题/.test(ct) && /从第 4 题继续/.test(ct), ct.slice(0, 70));
    check('当前未作答的第 4 题不显示判定/解析', (await page.locator('.kb-flash-card .m-analysis').count()) === 0, '');
    await page.screenshot({ path: path.join(SHOT_DIR, '02-resume-at-q4.png') });

    /* 3. 回看前面做过的题：做题痕迹完整还原 */
    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(350);
    pt = await progressText(page);
    st = await stemText(page);
    ct = await cardText(page);
    let cT = await optColor(page, '正确');
    check('上一题 → 第 3 题：答对题目选中项为绿色，显示「回答正确」与解析', /3\s*\/\s*50/.test(pt) && st === '多种设备可以通过网络通信。' && isGreen(cT) && /回答正确/.test(ct) && /参考答案：正确/.test(ct), `border=${cT.border}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-q3-restored-correct.png') });

    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(350);
    pt = await progressText(page);
    st = await stemText(page);
    ct = await cardText(page);
    cT = await optColor(page, '正确');
    check('上一题 → 第 2 题：答错题目保留我的选择（T 标红），显示「回答有误」与参考答案', /2\s*\/\s*50/.test(pt) && st === '网络中的数据都必然公开可读。' && isRed(cT) && /回答有误/.test(ct) && /参考答案：错误/.test(ct), `border=${cT.border}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-q2-restored-wrong.png') });

    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(350);
    pt = await progressText(page);
    st = await stemText(page);
    cT = await optColor(page, '正确');
    check('上一题 → 第 1 题：同样保留答错痕迹（T 标红）', /1\s*\/\s*50/.test(pt) && st === '安装浏览器会自动提供互联网连接。' && isRed(cT), `border=${cT.border}`);

    /* 4. 答题卡：已做 3/50，第 1/2 题红色、第 3 题绿色 */
    await page.locator('button').filter({ hasText: /答题卡/ }).first().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    const drawerTitle = norm(await page.locator('.ant-drawer-title').innerText());
    const gridBtns = page.locator('.ant-drawer-body button');
    const colors = [];
    for (let i = 0; i < 4; i += 1) {
      colors.push(await gridBtns.nth(i).evaluate((el) => getComputedStyle(el).backgroundColor));
    }
    check('答题卡标题显示「已做 3/50 题」，1/2 红色、3 绿色、4 未做灰色', drawerTitle === '答题卡（已做 3/50 题）' && /rgb\(254,\s*242,\s*242\)/.test(colors[0]) && /rgb\(254,\s*242,\s*242\)/.test(colors[1]) && /rgb\(236,\s*253,\s*245\)/.test(colors[2]) && /rgb\(245,\s*247,\s*250\)/.test(colors[3]), `${drawerTitle} | ${colors.join(' ')}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-answer-sheet-restored.png') });
    await gridBtns.nth(3).click();
    await page.waitForTimeout(450);
    check('答题卡点第 4 题回到第 4 题', /4\s*\/\s*50/.test(await progressText(page)), '');

    /* 5. 作答第 4 题（选错 F），切到第 5 题后退出 */
    await (await optButton(page, '错误')).click();
    await page.waitForFunction(() => /回答有误/.test(document.querySelector('.kb-flash-card')?.innerText || ''), null, { timeout: 8000 });
    await page.waitForTimeout(300);
    let cF = await optColor(page, '错误');
    check('第 4 题选 F（错）后 F 标红并显示「回答有误，首次作答已计入题库错题」', isRed(cF) && /回答有误，首次作答已计入题库错题/.test(await cardText(page)), '');
    await page.locator('.kb-pill-btn.pri').filter({ hasText: '下一题' }).click();
    await page.waitForTimeout(450);
    pt = await progressText(page);
    st = await stemText(page);
    check('点「下一题」来到第 5 题', /5\s*\/\s*50/.test(pt) && st === '连上同一个网络就可以任意读取他人资料。', `${pt} | ${st}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-at-q5-before-exit.png') });

    /* 点击顶部返回退出刷题页 */
    await page.locator('.kb-top-btn').click();
    await page.waitForFunction(() => document.querySelectorAll('.hm-ch-row').length > 0, null, { timeout: 10000 });
    await page.waitForTimeout(700);
    row = await rowOf(page);
    rowText = norm(await row.innerText());
    check('退出后首页第02周更新为「已练 4/420 题」并仍为「继续刷题」', /已练 4\/420 题/.test(rowText) && /继续刷题/.test(norm(await row.locator('.hm-ch-btn').innerText())), rowText.slice(0, 60));
    await page.screenshot({ path: path.join(SHOT_DIR, '07-hall-after-exit.png') });

    /* 6. 再次点击「继续刷题」：直接回到退出前的第 5 题，第 4 题痕迹保留 */
    await row.locator('.hm-ch-btn').click();
    await waitPractice(page);
    pt = await progressText(page);
    st = await stemText(page);
    ct = await cardText(page);
    check('再次「继续刷题」直接回到退出前的第 5 题（连上同一个网络…）', /5\s*\/\s*50/.test(pt) && st === '连上同一个网络就可以任意读取他人资料。', `${pt} | ${st}`);
    check('恢复提示更新为已做 4 题、从第 5 题继续', /已做 4 题/.test(ct) && /从第 5 题继续/.test(ct), ct.slice(0, 80));
    await page.screenshot({ path: path.join(SHOT_DIR, '08-continue-back-at-q5.png') });

    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(400);
    pt = await progressText(page);
    st = await stemText(page);
    ct = await cardText(page);
    cF = await optColor(page, '错误');
    check('回看第 4 题：保留退出前所选的 F（标红）与「回答有误」判定、解析', /4\s*\/\s*50/.test(pt) && st === '网页文字和图片可以通过网络传输。' && isRed(cF) && /回答有误/.test(ct) && /参考答案：正确/.test(ct), `border=${cF.border}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '09-q4-trace-kept.png') });

    /* 7. 第 5 题选对 F 后刷新页面：仍停留在第 5 题并保留绿色痕迹 */
    await page.locator('.kb-pill-btn.pri').filter({ hasText: '下一题' }).click();
    await page.waitForTimeout(350);
    await (await optButton(page, '错误')).click();
    await page.waitForFunction(() => /回答正确/.test(document.querySelector('.kb-flash-card')?.innerText || ''), null, { timeout: 8000 });
    await page.waitForTimeout(400);
    cF = await optColor(page, '错误');
    await page.reload({ waitUntil: 'load' });
    await waitPractice(page);
    pt = await progressText(page);
    st = await stemText(page);
    ct = await cardText(page);
    cF = await optColor(page, '错误');
    check('作答第 5 题后刷新页面：仍停留在第 5 题，保留绿色选中与「回答正确」', /5\s*\/\s*50/.test(pt) && st === '连上同一个网络就可以任意读取他人资料。' && isGreen(cF) && /回答正确/.test(ct) && /参考答案：错误/.test(ct), `${pt} | ${st}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '10-after-reload-q5-correct.png') });

    /* 8. 未作答切到第 7 题后退出：继续刷题应停在退出所在的第 7 题（不要求先作答） */
    await page.locator('.kb-pill-btn.pri').filter({ hasText: '下一题' }).click();
    await page.waitForTimeout(300);
    await page.locator('.kb-pill-btn.pri').filter({ hasText: '下一题' }).click();
    await page.waitForTimeout(450);
    pt = await progressText(page);
    st = await stemText(page);
    check('未作答连续点「下一题」来到第 7 题', /7\s*\/\s*50/.test(pt) && st === '能通信就表示已获全部数据权限。', `${pt} | ${st}`);
    await page.locator('.kb-top-btn').click();
    await page.waitForFunction(() => document.querySelectorAll('.hm-ch-row').length > 0, null, { timeout: 10000 });
    await page.waitForTimeout(700);
    await (await rowOf(page)).locator('.hm-ch-btn').click();
    await waitPractice(page);
    pt = await progressText(page);
    st = await stemText(page);
    ct = await cardText(page);
    check('退出后继续刷题停在未作答的第 7 题（退出前所在题目）', /7\s*\/\s*50/.test(pt) && st === '能通信就表示已获全部数据权限。' && /已做 5 题/.test(ct) && /从第 7 题继续/.test(ct), `${pt} | ${st} | ${ct.slice(0, 50)}`);
    await page.locator('button').filter({ hasText: /答题卡/ }).first().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    const drawerTitle2 = norm(await page.locator('.ant-drawer-title').innerText());
    check('答题卡统计为「已做 5/50 题」', drawerTitle2 === '答题卡（已做 5/50 题）', drawerTitle2);
    await page.screenshot({ path: path.join(SHOT_DIR, '11-resume-at-q7.png') });

    check('全程无浏览器控制台报错', errors.length === 0, errors.slice(0, 3).join(' || '));
  } finally {
    await browser.close();
    server.kill();
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响结果 */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  fs.writeFileSync(
    path.join(SHOT_DIR, 'verify-result.json'),
    JSON.stringify({ total: results.length, passed, failed, results }, null, 2),
    'utf8'
  );
  console.log(`\n${passed}/${results.length} PASS`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

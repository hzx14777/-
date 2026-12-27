/* 验收（离线/混合包 dist-app）：离线模式下退出刷题同样保留进度与做题痕迹，继续刷题恢复至退出题 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const WEB_PORT = 18142;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const BANK = 'bank_plan_3ffedf5f_w02';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-practice-resume-offline';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon'
};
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
const isRed = (b) => /rgb\(239,\s*68,\s*68\)/.test(b);
const isGreen = (b) => /rgb\(16,\s*185,\s*129\)/.test(b);

async function waitPractice(page) {
  await page.locator('.kb-flash-card').waitFor({ timeout: 15000 });
  await page.waitForTimeout(350);
}
const prog = async (page) => norm(await page.locator('.kb-flash-progress').innerText());
const stem = async (page) => norm(await page.locator('.kb-flash-stem').innerText());
const card = async (page) => norm(await page.locator('.kb-flash-card').innerText());
async function optBorder(page, idx) {
  return page.locator('.kb-flash-card button').nth(idx).evaluate((el) => getComputedStyle(el).borderTopColor);
}

(async () => {
  await new Promise((r) => webServer.listen(WEB_PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    /* 断开外网：混合包在线同步失败后回退到本地离线引擎 */
    await ctx.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith(BASE)) return route.continue();
      return route.abort();
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('2023011');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForFunction(() => document.querySelectorAll('.hm-ch-row').length > 0, null, { timeout: 15000 });
    await page.waitForTimeout(600);

    /* 注入离线历史进度：u_stu_1 第02周已练 3 题（S001/S002 答错选 A、S003 答对选 C） */
    const injected = await page.evaluate((bank) => {
      const key = 'guijing_offline_demo_state_v2';
      const st = JSON.parse(localStorage.getItem(key) || 'null');
      if (!st) return 'no-state';
      st.practiceProgress = st.practiceProgress || {};
      delete st.practiceProgress[`u_stu_1:${bank}`];
      if (st.practiceProgress.u_stu_1) delete st.practiceProgress.u_stu_1[bank];
      st.practiceProgress.u_stu_1 = st.practiceProgress.u_stu_1 || {};
      st.practiceProgress.u_stu_1[bank] = {
        practicedIds: ['W02-S001', 'W02-S002', 'W02-S003'],
        correctIds: ['W02-S003'],
        practicedToday: 3
      };
      st.wrongRewrites = (st.wrongRewrites || []).filter(
        (w) => !(w.userId === 'u_stu_1' && w.bankId === bank && ['W02-S001', 'W02-S002', 'W02-S003', 'W02-S004'].includes(w.qid))
      );
      const mk = (qid, ans, right) => ({
        id: `wr_off_${qid}`,
        userId: 'u_stu_1',
        qid,
        bankId: bank,
        sourceId: bank,
        sourceType: 'bank',
        sourceTitle: '第02周 · 网络通信基础题库',
        type: 'single',
        myLastAnswer: ans,
        answer: right,
        analysis: '离线演示解析',
        wrongCount: 1,
        rewriteStatus: 'pending',
        rewriteDeadline: new Date(Date.now() + 3 * 86400000).toISOString()
      });
      st.wrongRewrites.unshift(mk('W02-S001', 'A', 'C'), mk('W02-S002', 'A', 'D'));
      localStorage.setItem(key, JSON.stringify(st));
      return 'ok';
    }, BANK);
    check('离线演示状态已注入历史进度', injected === 'ok', injected);

    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelectorAll('.hm-ch-row').length > 0, null, { timeout: 15000 });
    await page.waitForTimeout(600);

    let row = page.locator('.hm-ch-row').filter({ hasText: '网络通信基础' }).first();
    let rowText = norm(await row.innerText());
    check('离线首页网络通信基础章节显示已练 3 题且按钮为「继续刷题」', /已练 3\//.test(rowText) && /继续刷题/.test(rowText), rowText.slice(0, 60));

    await row.locator('.hm-ch-btn').click();
    await waitPractice(page);
    let pt = await prog(page);
    let st = await stem(page);
    let ct = await card(page);
    check('离线继续刷题直接进入第 4 题并提示恢复进度', /4\s*\/\s*40/.test(pt) && st.includes('网络·数据') && /已恢复上次刷题进度/.test(ct) && /已做 3 题/.test(ct), `${pt} | ${st}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-offline-resume-q4.png') });

    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(350);
    let bThird = await optBorder(page, 2);
    check('离线回看第 3 题：正确选项 C 标绿并显示解析', /3\s*\/\s*40/.test(await prog(page)) && isGreen(bThird) && /回答正确/.test(await card(page)), bThird);

    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(350);
    let bFirst = await optBorder(page, 0);
    check('离线回看第 2 题：答错时我的选择 A 标红并显示「回答有误」', /2\s*\/\s*40/.test(await prog(page)) && isRed(bFirst) && /回答有误/.test(await card(page)), bFirst);

    /* 答题卡跳到第 4 题并作答（选 A 错误） */
    await page.locator('button').filter({ hasText: /答题卡/ }).first().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    const drawerTitle = norm(await page.locator('.ant-drawer-title').innerText());
    check('离线答题卡显示已做 3/40 题', drawerTitle === '答题卡（已做 3/40 题）', drawerTitle);
    await page.locator('.ant-drawer-body button').nth(3).click();
    await page.waitForTimeout(450);
    await page.locator('.kb-flash-card button').nth(0).click();
    await page.waitForFunction(() => /回答有误/.test(document.querySelector('.kb-flash-card')?.innerText || ''), null, { timeout: 8000 });
    await page.waitForTimeout(350);
    check('离线第 4 题作答后显示判定与解析', /回答有误/.test(await card(page)) && isRed(await optBorder(page, 0)), '');
    await page.locator('.kb-pill-btn.pri').filter({ hasText: '下一题' }).click();
    await page.waitForTimeout(450);
    check('离线点下一题来到第 5 题', /5\s*\/\s*40/.test(await prog(page)), await prog(page));
    await page.locator('.kb-top-btn').click();
    await page.waitForFunction(() => document.querySelectorAll('.hm-ch-row').length > 0, null, { timeout: 10000 });
    await page.waitForTimeout(700);
    row = page.locator('.hm-ch-row').filter({ hasText: '网络通信基础' }).first();
    rowText = norm(await row.innerText());
    check('离线退出后首页更新为已练 4 题', /已练 4\//.test(rowText), rowText.slice(0, 50));

    await row.locator('.hm-ch-btn').click();
    await waitPractice(page);
    pt = await prog(page);
    st = await stem(page);
    ct = await card(page);
    check('离线再次继续刷题回到退出前的第 5 题并提示已做 4 题', /5\s*\/\s*40/.test(pt) && /已做 4 题/.test(ct) && /从第 5 题继续/.test(ct), `${pt} | ${ct.slice(0, 60)}`);
    await page.locator('.kb-pill-btn.gray').filter({ hasText: '上一题' }).click();
    await page.waitForTimeout(400);
    bFirst = await optBorder(page, 0);
    check('离线回看第 4 题：保留所选 A 的红色痕迹与解析', /4\s*\/\s*40/.test(await prog(page)) && isRed(bFirst) && /回答有误/.test(await card(page)), bFirst);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-offline-q4-trace.png') });

    const stored = await page.evaluate((bank) => {
      const st = JSON.parse(localStorage.getItem('guijing_offline_demo_state_v2') || 'null');
      const flat = st && st.practiceProgress && st.practiceProgress[`u_stu_1:${bank}`];
      const sess = flat && flat.session;
      return {
        hasSession: !!sess,
        lastQuestionId: sess && sess.lastQuestionId,
        results: sess && Object.keys(sess.results || {}),
        answer4: sess && sess.answers && sess.answers['W02-S004']
      };
    }, BANK);
    check('离线本地存储保存了本轮会话：位置第 4 题、4 条做题痕迹', stored.hasSession && stored.lastQuestionId === 'W02-S004' && stored.results.length === 4 && stored.answer4 === 'A', JSON.stringify(stored));
    check('离线模式无页面脚本异常', errors.length === 0, errors.slice(0, 2).join(' || '));
  } finally {
    await browser.close();
    webServer.close();
  }
  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  fs.writeFileSync(path.join(SHOT_DIR, 'verify-result.json'), JSON.stringify({ total: results.length, passed, failed, results }, null, 2), 'utf8');
  console.log(`\n${passed}/${results.length} PASS`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

/* 离线混合包验收：教师端 AI 助手「新对话」行为（空对话提示 / 保留上下文另开新对话 / 历史对话切回与删除） */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18130;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-teacher-ai';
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
    await page.waitForTimeout(700);
    await page.locator('input').nth(0).fill('T1001');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForURL(/\/teacher-overview/, { timeout: 10000 });
    await page.waitForTimeout(600);

    await page.getByRole('link', { name: /AI 助手/ }).click();
    await page.waitForURL(/\/teacher-ai/, { timeout: 8000 });
    await page.waitForTimeout(700);

    const readStore = () => page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.indexOf('yj_teacher_ai_chat_v2') === 0);
      if (!keys.length) return { keys: 0, activeCount: 0, sessionCount: 0, titles: [] };
      let d = null;
      try { d = JSON.parse(localStorage.getItem(keys[0]) || 'null'); } catch { /* ignore */ }
      return {
        keys: keys.length,
        activeCount: d && Array.isArray(d.activeMessages) ? d.activeMessages.length : 0,
        sessionCount: d && Array.isArray(d.sessions) ? d.sessions.length : 0,
        titles: d && Array.isArray(d.sessions) ? d.sessions.map((s) => s.title) : []
      };
    });

    /* ===== 1. 基础页面：简洁、无提问 ===== */
    const tool0 = norm(await page.locator('.tai-toolbar').innerText());
    check('初始工具条：状态 + 新对话，无历史入口', /新对话/.test(tool0) && (await page.locator('.tai-hist-btn').count()) === 0, tool0);
    check('开场引导与欢迎语正常显示', (await page.locator('.tai-prompt').count()) >= 4 && /AI 教学助手/.test(norm(await page.locator('.tai-thread').innerText())));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-offline-ai-home.png'), fullPage: false });

    /* ===== 2. 当前没有任何提问时点「新对话」：弹出提示，不改变页面 ===== */
    await page.locator('.tai-new-btn').click();
    await page.waitForTimeout(450);
    const toastText = norm(await page.locator('.ant-message').innerText().catch(() => ''));
    check('空对话点「新对话」弹出提示「当前已是新对话页面」', /当前已是新对话页面/.test(toastText), toastText);
    check('空对话点「新对话」不产生对话/不写存储',
      (await page.locator('.tai-user-bubble').count()) === 0 && (await page.locator('.tai-starter').count()) === 1 && (await readStore()).keys === 0,
      JSON.stringify(await readStore()));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-offline-new-chat-toast.png'), fullPage: false });
    await page.waitForTimeout(3200);

    /* ===== 3. 第一段对话 ===== */
    await page.locator('.tai-prompt').filter({ hasText: '分析全班本周整体学情' }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector('.tai-report');
      return el && el.innerText.trim().length > 10;
    }, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(700);
    const q1Thread = norm(await page.locator('.tai-thread').innerText());
    check('第一段对话：提问与学情回答正常', /分析全班本周整体学情/.test(q1Thread) && (await page.locator('.tai-report').count()) >= 1, q1Thread.slice(0, 90));
    await page.waitForTimeout(500);
    const store1 = await readStore();
    check('第一段对话已落盘', store1.activeCount >= 2 && store1.keys === 1, JSON.stringify({ ...store1, titles: undefined }));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-offline-q1-answered.png'), fullPage: false });

    /* ===== 4. 有上下文时点「新对话」：保留上一段，另开全新对话 ===== */
    await page.locator('.tai-new-btn').click();
    await page.waitForTimeout(700);
    const afterNew = norm(await page.locator('.tai-thread').innerText());
    const store2 = await readStore();
    const histBtn = page.locator('.tai-hist-btn');
    check('有上下文点「新对话」后进入全新空白对话',
      /AI 教学助手/.test(afterNew) && !/分析全班本周整体学情/.test(afterNew) && (await page.locator('.tai-user-bubble').count()) === 0 && (await page.locator('.tai-starter').count()) === 1,
      afterNew.slice(0, 70));
    check('上一段上下文已保留在历史对话（计数 1）',
      store2.sessionCount === 1 && store2.activeCount === 0 && (await histBtn.count()) === 1 && /历史对话/.test(norm(await histBtn.innerText())) && /1/.test(norm(await histBtn.innerText())),
      JSON.stringify(store2));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-offline-new-empty-with-history.png'), fullPage: false });

    /* ===== 5. 新对话中提出第二个问题，与上一段互不混杂 ===== */
    await page.locator('.tai-prompt').filter({ hasText: '汇总全班高风险异常作答' }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector('.tai-report');
      return el && el.innerText.trim().length > 10;
    }, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(700);
    const q2Thread = norm(await page.locator('.tai-thread').innerText());
    check('第二段对话只包含新问题，不串上一段内容',
      /汇总全班高风险异常作答/.test(q2Thread) && !/分析全班本周整体学情/.test(q2Thread),
      q2Thread.slice(0, 90));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-offline-q2-new-chat.png'), fullPage: false });

    /* ===== 6. 再点新对话：两段对话都在历史中 ===== */
    await page.locator('.tai-new-btn').click();
    await page.waitForTimeout(700);
    check('第二段对话也被保留（历史计数 2）', /2/.test(norm(await page.locator('.tai-hist-btn').innerText())), norm(await page.locator('.tai-hist-btn').innerText()));

    /* ===== 7. 打开历史对话抽屉并切回第一段 ===== */
    await page.locator('.tai-hist-btn').click();
    await page.locator('.tai-history-drawer .ant-drawer-content').waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
    const items = page.locator('.tai-history-item');
    check('历史对话抽屉列出两段对话', (await items.count()) === 2 && /汇总全班高风险异常作答/.test(norm(await items.nth(0).innerText())) && /分析全班本周整体学情/.test(norm(await items.nth(1).innerText())),
      norm(await page.locator('.tai-history-list').innerText()).slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-offline-history-drawer.png'), fullPage: false });

    await items.filter({ hasText: '分析全班本周整体学情' }).click();
    await page.waitForTimeout(900);
    const back1 = norm(await page.locator('.tai-thread').innerText());
    check('点历史对话可切回第一段完整上下文',
      /分析全班本周整体学情/.test(back1) && (await page.locator('.tai-report').count()) >= 1 && !/汇总全班高风险异常作答/.test(back1),
      back1.slice(0, 80));
    check('切换后第二段仍保留在历史（计数 1）', /1/.test(norm(await page.locator('.tai-hist-btn').innerText())), norm(await page.locator('.tai-hist-btn').innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '07-offline-switched-back-q1.png'), fullPage: false });

    /* ===== 8. 切到学情页再返回 / 刷新：当前段与历史都保留 ===== */
    await page.getByRole('link', { name: /学情/ }).click();
    await page.waitForURL(/\/teacher-overview/, { timeout: 8000 });
    await page.waitForTimeout(500);
    await page.getByRole('link', { name: /AI 助手/ }).click();
    await page.waitForURL(/\/teacher-ai/, { timeout: 8000 });
    await page.waitForTimeout(800);
    check('切页返回仍停留在当前对话且历史入口仍在',
      /分析全班本周整体学情/.test(norm(await page.locator('.tai-thread').innerText())) && (await page.locator('.tai-hist-btn').count()) === 1);

    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1300);
    check('刷新后当前对话与历史对话都保留',
      /分析全班本周整体学情/.test(norm(await page.locator('.tai-thread').innerText())) && (await page.locator('.tai-hist-btn').count()) === 1 && /1/.test(norm(await page.locator('.tai-hist-btn').innerText())));
    await page.screenshot({ path: path.join(SHOT_DIR, '08-offline-after-reload.png'), fullPage: false });

    /* ===== 9. 删除历史对话 ===== */
    await page.locator('.tai-hist-btn').click();
    await page.locator('.tai-history-drawer .ant-drawer-content').waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
    await page.locator('.tai-history-del').first().click();
    await page.waitForTimeout(500);
    check('可删除历史对话，删除后列表为空且入口隐藏',
      (await page.locator('.tai-history-item').count()) === 0 && /暂无历史对话/.test(norm(await page.locator('.tai-history-drawer').innerText())));
    await page.locator('.tai-history-drawer .ant-drawer-close').click();
    await page.waitForTimeout(500);
    check('删除全部历史后历史入口自动隐藏', (await page.locator('.tai-hist-btn').count()) === 0);

    check('页面无运行时报错', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('验收脚本执行异常', false, e.message);
  } finally {
    await browser.close();
    server.close();
    const pass = results.filter((r) => r.pass).length;
    console.log(`\nSUMMARY ${pass}/${results.length}`);
    if (pass !== results.length) process.exitCode = 1;
  }
})();

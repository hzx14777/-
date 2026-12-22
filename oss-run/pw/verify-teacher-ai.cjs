/* 离线混合包验收：教师端 AI 助手简洁对话页 + 切页/重开保留对话 + 新对话清空 */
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
    check('教师登录进入学情首页', /\/teacher-overview$/.test(new URL(page.url()).pathname), page.url());

    await page.getByRole('link', { name: /AI 助手/ }).click();
    await page.waitForURL(/\/teacher-ai/, { timeout: 8000 });
    await page.waitForTimeout(600);
    check('进入 AI 助手页面', /\/teacher-ai$/.test(new URL(page.url()).pathname), page.url());

    /* ===== 1. 豆包式简洁界面：头部、开场引导、无冗长状态条/气泡卡片 ===== */
    const header = norm(await page.locator('.tai-toolbar').innerText());
    const pageTitle = norm(await page.locator('.m-title').innerText());
    check('顶部为全局标题 + 简洁工具条（状态 + 新对话）', pageTitle === 'AI 教学助手' && /新对话/.test(header) && /(在线|基础模式|连接中)/.test(header), `${pageTitle} / ${header}`);
    check('开场显示「你可以这样问」快捷提问', /你可以这样问/.test(norm(await page.locator('.tai-starter').innerText()))
      && (await page.locator('.tai-prompt').count()) >= 4);
    const welcomeText = norm(await page.locator('.tai-thread').innerText());
    check('欢迎语简洁且无旧版卡片头', /AI 教学助手/.test(welcomeText) && (await page.locator('.kb-tag.blue').count()) === 0 && (await page.locator('.m-card').count()) === 0, welcomeText.slice(0, 80));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-offline-ai-home.png'), fullPage: false });

    /* ===== 2. 提问后得到学情分析回答 ===== */
    await page.locator('.tai-prompt').filter({ hasText: '分析全班本周整体学情' }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector('.tai-report');
      return el && el.innerText.trim().length > 10;
    }, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(700);
    const hasReport = (await page.locator('.tai-report').count()) >= 1;
    const userBubble = norm(await page.locator('.tai-user-bubble').first().innerText());
    const threadText = norm(await page.locator('.tai-thread').innerText());
    check('用户提问显示在右侧浅蓝气泡', /分析全班本周整体学情/.test(userBubble), userBubble);
    check('学情分析回答以简洁正文呈现（有报告且无旧版 AI 卡片标签）', hasReport && /全班|学情|均分|风险|建议/.test(threadText) && (await page.locator('.kb-tag.blue').count()) === 0, threadText.slice(0, 140));
    check('分析过程默认折叠为「查看分析过程」', (await page.locator('.tai-steps').count()) >= 1 && /查看分析过程/.test(norm(await page.locator('.tai-steps summary').first().innerText())));
    check('出现对话后快捷提问自动收起', (await page.locator('.tai-starter').count()) === 0);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-offline-agent-answer.png'), fullPage: false });

    /* ===== 3. 切到其他功能再返回：对话仍在 ===== */
    await page.getByRole('link', { name: /学情/ }).click();
    await page.waitForURL(/\/teacher-overview/, { timeout: 8000 });
    await page.waitForTimeout(500);
    await page.getByRole('link', { name: /AI 助手/ }).click();
    await page.waitForURL(/\/teacher-ai/, { timeout: 8000 });
    await page.waitForTimeout(800);
    const afterSwitchText = norm(await page.locator('.tai-thread').innerText());
    check('切到学情页再返回，上次提问与回答仍保留',
      /分析全班本周整体学情/.test(afterSwitchText) && (await page.locator('.tai-report').count()) >= 1 && (await page.locator('.tai-user-bubble').count()) >= 1,
      afterSwitchText.slice(0, 120));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-offline-after-switch.png'), fullPage: false });

    /* ===== 4. 刷新/重开应用：对话仍保留 ===== */
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1200);
    const afterReloadText = norm(await page.locator('.tai-thread').innerText());
    const stored = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.indexOf('yj_teacher_ai_chat_v1') === 0);
      const raw = keys.length ? localStorage.getItem(keys[0]) : '';
      let parsed = null;
      try { parsed = JSON.parse(raw || 'null'); } catch { /* ignore */ }
      return { keys, count: parsed && parsed.messages ? parsed.messages.length : 0, hasSession: !!(parsed && parsed.sessionId) };
    });
    check('刷新后仍停留在 AI 助手且对话完整保留',
      /\/teacher-ai$/.test(new URL(page.url()).pathname) && /分析全班本周整体学情/.test(afterReloadText) && stored.count >= 2 && stored.hasSession,
      JSON.stringify({ path: new URL(page.url()).pathname, count: stored.count, hasSession: stored.hasSession }));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-offline-after-reload.png'), fullPage: false });

    /* ===== 5. 通用问答离线兜底：只显示简洁说明，不暴露内部过程 ===== */
    const input = page.locator('.tai-composer input');
    await input.fill('用通俗的话解释什么是零信任架构');
    await page.locator('.tai-send').click();
    await page.waitForTimeout(1600);
    const generalText = norm(await page.locator('.tai-thread').innerText());
    check('离线通用问答显示简洁兜底说明', /离线演示模式/.test(generalText) && /DeepSeek/.test(generalText), generalText.slice(-140));
    check('不再显示内部过程文案（不调用远端大模型等）', !/不调用远端大模型|正在由服务端调用|DeepSeek 问答/.test(generalText));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-offline-general-fallback.png'), fullPage: false });

    /* ===== 6. 新对话：清空并恢复开场引导 ===== */
    await page.locator('.tai-new-btn').click();
    await page.waitForTimeout(600);
    const cleared = norm(await page.locator('.tai-thread').innerText());
    const storedAfter = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.indexOf('yj_teacher_ai_chat_v1') === 0).length);
    check('点「新对话」后清空记录并回到开场引导',
      !/分析全班本周整体学情/.test(cleared) && (await page.locator('.tai-user-bubble').count()) === 0 && (await page.locator('.tai-starter').count()) === 1,
      cleared.slice(0, 80));
    check('新对话后本地记录已清理', storedAfter === 0, `keys=${storedAfter}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-offline-new-chat.png'), fullPage: false });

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

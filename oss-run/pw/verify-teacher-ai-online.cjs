/* 在线 Web + BFF 验收：教师端 AI 助手豆包式简洁回答（真实 DeepSeek）+ 切页/刷新保留对话 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/teacher-ai-online-test';
const DATA = path.join(TMP, 'data');
const PORT = 18131;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-teacher-ai-online';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json', 'ai-agent-audit.jsonl']) {
    const src = path.join(BFF, 'data', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(DATA, f));
  }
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
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${BASE}/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('在线测试服务启动', up, up ? '' : log.slice(-400));
    if (!up) return;

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|CORS/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(800);
    await page.locator('input').nth(0).fill('T1001');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(2000);
    check('教师登录进入学情首页', /\/teacher-overview$/.test(new URL(page.url()).pathname), page.url());

    await page.getByRole('link', { name: /AI 助手/ }).click();
    await page.waitForURL(/\/teacher-ai/, { timeout: 8000 });
    await page.waitForTimeout(1200);
    const tool = norm(await page.locator('.tai-toolbar').innerText());
    check('AI 助手页头部简洁（状态 + 新对话）', /新对话/.test(tool) && /DeepSeek 在线/.test(tool), tool);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-online-ai-home.png'), fullPage: false });

    /* 空对话点「新对话」：提示当前已是新对话页面 */
    await page.locator('.tai-new-btn').click();
    await page.waitForTimeout(450);
    const emptyToast = norm(await page.locator('.ant-message').innerText().catch(() => ''));
    check('空对话点「新对话」弹出提示', /当前已是新对话页面/.test(emptyToast), emptyToast);
    await page.waitForTimeout(3200);

    /* 提问：通用问答，走 DeepSeek 流式 */
    const q = '用通俗的话解释什么是零信任架构';
    await page.locator('.tai-composer input').fill(q);
    await page.locator('.tai-send').click();
    await page.waitForFunction(() => {
      const send = document.querySelector('.tai-send');
      const bubbles = document.querySelectorAll('.tai-user-bubble');
      const body = document.querySelector('.tai-ai-body');
      const thinking = document.querySelector('.tai-thinking');
      return bubbles.length >= 1 && body && body.innerText.trim().length > 40 && !thinking && send && !send.disabled;
    }, { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const userText = norm(await page.locator('.tai-user-bubble').first().innerText());
    const aiBody = page.locator('.tai-ai-body').last();
    const answer = norm(await aiBody.innerText());
    check('提问显示在用户气泡', userText === q, userText);
    check('DeepSeek 返回有效回答', /零信任/.test(answer) && answer.length >= 60, `len=${answer.length} | ${answer.slice(0, 120)}`);
    check('回答简洁（不超过 420 字，且无套话开头）',
      answer.length <= 420 && !/^(好的|当然可以|没问题|当然)/.test(answer) && !/希望(对你|这些).*帮助/.test(answer),
      `len=${answer.length}`);
    const answerOnly = norm(await aiBody.innerText());
    check('不显示内部过程/通道徽标', !/正在由服务端调用|DeepSeek 问答|AI 教学助手/.test(answerOnly), answerOnly.slice(0, 80));
    check('流式回答以纯文本呈现（非卡片）', (await page.locator('.tai-thread .m-card').count()) === 0 && (await aiBody.locator('.tai-md').count()) === 1);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-online-answer.png'), fullPage: false });

    /* 切到学情页再返回：对话保留 */
    await page.getByRole('link', { name: /学情/ }).click();
    await page.waitForURL(/\/teacher-overview/, { timeout: 8000 });
    await page.waitForTimeout(600);
    await page.getByRole('link', { name: /AI 助手/ }).click();
    await page.waitForURL(/\/teacher-ai/, { timeout: 8000 });
    await page.waitForTimeout(1000);
    const afterSwitch = norm(await page.locator('.tai-thread').innerText());
    check('切页返回后保留完整问答', /零信任/.test(afterSwitch) && /零信任架构/.test(afterSwitch) && (await page.locator('.tai-user-bubble').count()) === 1,
      afterSwitch.slice(0, 100));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-online-after-switch.png'), fullPage: false });

    /* 刷新页面：对话仍在 */
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1600);
    const afterReload = norm(await page.locator('.tai-thread').innerText());
    const storeInfo = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.indexOf('yj_teacher_ai_chat_v2') === 0);
      const raw = keys.length ? localStorage.getItem(keys[0]) : '';
      let parsed = null;
      try { parsed = JSON.parse(raw || 'null'); } catch { /* ignore */ }
      const active = parsed && Array.isArray(parsed.activeMessages) ? parsed.activeMessages.length : 0;
      const archived = parsed && Array.isArray(parsed.sessions)
        ? parsed.sessions.reduce((n, s) => n + (Array.isArray(s.messages) ? s.messages.length : 0), 0)
        : 0;
      return { keys: keys.length, active, archived, count: active + archived };
    });
    check('刷新后对话完整保留在本地', /零信任/.test(afterReload) && storeInfo.count >= 2, JSON.stringify(storeInfo));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-online-after-reload.png'), fullPage: false });

    /* 新对话：保留当前上下文并另开空白对话；历史可切回 */
    await page.locator('.tai-new-btn').click();
    await page.waitForTimeout(700);
    check('新对话进入空白对话并恢复引导', (await page.locator('.tai-user-bubble').count()) === 0 && (await page.locator('.tai-starter').count()) === 1);
    const histBtnOnline = page.locator('.tai-hist-btn');
    check('原对话已保留在历史入口', (await histBtnOnline.count()) === 1 && /历史对话/.test(norm(await histBtnOnline.innerText())));
    await page.screenshot({ path: path.join(SHOT_DIR, '05-online-new-chat-history.png'), fullPage: false });
    await histBtnOnline.click();
    await page.locator('.tai-history-drawer .ant-drawer-content').waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
    const hItems = page.locator('.tai-history-item');
    check('历史抽屉列出刚才的对话', (await hItems.count()) === 1 && /零信任/.test(norm(await hItems.first().innerText())), norm(await hItems.first().innerText()));
    await page.screenshot({ path: path.join(SHOT_DIR, '06-online-history-drawer.png'), fullPage: false });
    await hItems.first().click();
    await page.waitForTimeout(800);
    check('切回后原问答完整恢复', /零信任/.test(norm(await page.locator('.tai-thread').innerText())) && (await page.locator('.tai-user-bubble').count()) === 1 && (await page.locator('.tai-starter').count()) === 0);

    check('页面无运行时报错', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('验收脚本执行异常', false, e.message);
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
    const pass = results.filter((r) => r.pass).length;
    console.log(`\nSUMMARY ${pass}/${results.length}`);
    if (pass !== results.length) {
      console.log('SERVER_LOG_TAIL ' + log.slice(-600));
      process.exitCode = 1;
    }
  }
})();

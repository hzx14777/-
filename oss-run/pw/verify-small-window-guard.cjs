/*
 * 防作弊 · 防小窗守护 验收（dist-app + 本地模拟 BFF + 模拟原生事件）
 *
 * 用 window.__YjNativeEmit('examGuard', …) 模拟 Android 原生层上报：
 * 1. 无障碍精确检测：overlay（closed=true）→ 首次仅警告；确认后第二次 → 自动交卷并锁定；
 * 2. 无无障碍时的窗口失焦兜底：window_blur 重复触发只计一次，window_focus 回来后再次失焦才计第二轮；
 * 3. 校验服务端计数与最终答卷状态（独立于切屏计数）。
 *
 * 前置：本地 BFF 监听 18099（测试库已配置 2023011/123456 口令）；dist-app 已构建。
 * 用法：node pw/verify-small-window-guard.cjs
 */
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const DIST = path.join(ROOT, 'exam-front-react', 'dist-app');
const PORT = 18122;
const BASE = `http://127.0.0.1:${PORT}`;
const BFF = process.env.GW_BFF || 'http://127.0.0.1:18099';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-small-window';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon'
};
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

async function apiLogin(account, password = '123456') {
  const r = await fetch(BFF + '/api/v1/auth/password/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password })
  });
  const j = await r.json();
  if (j.code !== 'OK') throw new Error(`login ${account} ${j.code} ${j.message}`);
  return j.data.accessToken;
}
async function apiCall(tok, p, { method = 'GET', body } = {}) {
  const r = await fetch(BFF + p, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: body ? JSON.stringify(body) : undefined
  });
  return r.json();
}
async function startAttempt(tok, examIds = ['e_ns_ch1', 'e_ns_skill', 'e_py_ch1', 'e_py_skill', 'e_dp_admission']) {
  for (const ex of examIds) {
    const j = await apiCall(tok, `/api/v1/exams/${ex}/attempts`, { method: 'POST', body: {} });
    if (j && j.code === 'OK') return j.data.attemptId;
  }
  throw new Error('没有可开考的考试');
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  try {
    const stuTok = await apiLogin('2023011');
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await ctx.route(/http:\/\/8\.134\.60\.240\/yjapi\/.*/, async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname.includes('/sync/stream')) return route.abort();
      const target = BFF + u.pathname.replace(/^\/yjapi/, '') + u.search;
      const headers = { ...req.headers() };
      delete headers.host;
      delete headers['content-length'];
      try {
        const resp = await fetch(target, {
          method: req.method(),
          headers,
          body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData()
        });
        const buf = Buffer.from(await resp.arrayBuffer());
        const out = {};
        resp.headers.forEach((v, k) => {
          if (!/^(transfer-encoding|content-encoding|content-length|connection)$/i.test(k)) out[k] = v;
        });
        await route.fulfill({ status: resp.status, headers: out, body: buf });
      } catch (e) {
        await route.fulfill({ status: 502, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'PROXY_ERR', message: String(e) }) });
      }
    });

    const login = async (account) => {
      await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(700);
      await page.locator('input').nth(0).fill(account);
      await page.locator('input[type=password]').fill('123456');
      await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
      await page.waitForTimeout(2400);
    };
    const emitGuard = (payload) => page.evaluate((p) => window.__YjNativeEmit('examGuard', p), payload);

    await login('2023011');

    /* ========== 场景一：无障碍精确检测（overlay 事件） ========== */
    const attempt1 = await startAttempt(stuTok);
    await page.goto(`${BASE}/answer/${attempt1}`, { waitUntil: 'load', timeout: 30000 });
    await page.locator('.m-exam').waitFor({ timeout: 15000 });
    await page.waitForTimeout(1200);

    /* 模拟：抖音极速版小窗被无障碍服务检测到并已由返回键关闭 */
    await emitGuard({ type: 'overlay', source: 'accessibility', packageName: 'com.ss.android.ugc.aweme.lite', closed: true });
    const warnModal = page.locator('.ant-modal-confirm').last();
    await warnModal.locator('.ant-modal-confirm-title').filter({ hasText: '警告：检测到开启小窗' }).waitFor({ timeout: 8000 });
    const warnText = norm(await warnModal.innerText());
    check(
      '首次小窗弹出警告（第1次/仅警告/再次将自动交卷）',
      /第 1 次检测到开启小窗\/悬浮窗/.test(warnText) && /本次仅作 警告/.test(warnText) && /再次开启小窗\/悬浮窗将判定为 作弊嫌疑/.test(warnText) && /立即自动交卷并锁定作答/.test(warnText),
      warnText.slice(0, 120)
    );
    check('警告按钮为「我已关闭小窗，继续作答」', /我已关闭小窗，继续作答/.test(warnText));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-first-warning.png'), fullPage: false });

    let s1 = (await apiCall(stuTok, `/api/v1/attempts/${attempt1}`)).data;
    check('首次小窗后服务端：overlayCount=1、未自动交卷、切屏计数仍为0', s1.proctor.overlayCount === 1 && s1.proctor.overlayWarningRequired === true && !s1.proctor.autoSubmitted && s1.proctor.effectiveLeaveCount === 0 && s1.status === 'answering', JSON.stringify({ o: s1.proctor.overlayCount, w: s1.proctor.overlayWarningRequired, st: s1.status, leave: s1.proctor.effectiveLeaveCount }));

    await warnModal.locator('button').filter({ hasText: /我已关闭小窗/ }).click();
    await page.waitForTimeout(900);
    s1 = (await apiCall(stuTok, `/api/v1/attempts/${attempt1}`)).data;
    check('确认警告后服务端记录 ack 且不再要求弹窗', s1.proctor.overlayWarningRequired === false && !!s1.proctor.overlayWarningAckAt, JSON.stringify({ w: s1.proctor.overlayWarningRequired, ack: !!s1.proctor.overlayWarningAckAt }));

    /* 第二次打开小窗 → 服务端自动交卷 */
    await emitGuard({ type: 'overlay', source: 'accessibility', packageName: 'com.ss.android.ugc.aweme.lite', closed: true });
    const autoModal = page.locator('.ant-modal-confirm').last();
    await autoModal.locator('.ant-modal-confirm-title').filter({ hasText: '已自动交卷：再次检测到开启小窗' }).waitFor({ timeout: 8000 });
    const autoText = norm(await autoModal.innerText());
    check(
      '第二次小窗立即弹出自动交卷提示（第2次/已锁定）',
      /第 2 次检测到开启小窗\/悬浮窗/.test(autoText) && /答卷已锁定，无法再修改/.test(autoText) && /已答内容保留并参与评分/.test(autoText),
      autoText.slice(0, 120)
    );
    await page.screenshot({ path: path.join(SHOT_DIR, '02-auto-submitted.png'), fullPage: false });

    const s2 = (await apiCall(stuTok, `/api/v1/attempts/${attempt1}`)).data;
    check('第二次小窗后服务端：自动交卷、答案锁定、触发方式=floating_window', s2.proctor.overlayCount === 2 && s2.proctor.autoSubmitted === true && s2.proctor.cheatTriggerMethod === 'floating_window' && s2.status !== 'answering', JSON.stringify({ o: s2.proctor.overlayCount, auto: s2.proctor.autoSubmitted, m: s2.proctor.cheatTriggerMethod, st: s2.status, cause: s2.submitCause }));

    await autoModal.locator('button').filter({ hasText: /查看成绩单/ }).click();
    await page.waitForTimeout(1200);
    check('点击查看成绩单跳转结果页', /\/result\//.test(new URL(page.url()).pathname), page.url());
    await page.screenshot({ path: path.join(SHOT_DIR, '03-result-after-auto.png'), fullPage: false });

    /* ========== 场景二：无无障碍失焦兜底去重 + 焦点恢复后重新布防 ========== */
    await page.goto(BASE + '/me', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    const attempt2 = await startAttempt(stuTok);
    await page.goto(`${BASE}/answer/${attempt2}`, { waitUntil: 'load', timeout: 30000 });
    await page.locator('.m-exam').waitFor({ timeout: 15000 });
    await page.waitForTimeout(1200);

    await emitGuard({ type: 'window_blur', source: 'window_focus' });
    const warn2 = page.locator('.ant-modal-confirm').last();
    await warn2.locator('.ant-modal-confirm-title').filter({ hasText: '警告：检测到开启小窗' }).waitFor({ timeout: 8000 });
    const warn2Text = norm(await warn2.innerText());
    check('失焦兜底同样触发首次小窗警告', /第 1 次检测到开启小窗\/悬浮窗/.test(warn2Text), warn2Text.slice(0, 80));

    /* 同一轮内重复失焦（未恢复焦点）：不应重复计次 */
    await emitGuard({ type: 'window_blur', source: 'window_focus' });
    await page.waitForTimeout(700);
    let b1 = (await apiCall(stuTok, `/api/v1/attempts/${attempt2}`)).data;
    check('同一轮重复失焦只计 1 次', b1.proctor.overlayCount === 1 && b1.status === 'answering', JSON.stringify({ o: b1.proctor.overlayCount, st: b1.status }));

    await warn2.locator('button').filter({ hasText: /我已关闭小窗/ }).click();
    await page.waitForTimeout(800);

    /* 焦点恢复 → 再次失焦：新一轮，计第 2 次 → 自动交卷 */
    await emitGuard({ type: 'window_focus', source: 'window_focus' });
    await page.waitForTimeout(200);
    await emitGuard({ type: 'window_blur', source: 'window_focus' });
    const auto2 = page.locator('.ant-modal-confirm').last();
    await auto2.locator('.ant-modal-confirm-title').filter({ hasText: '已自动交卷：再次检测到开启小窗' }).waitFor({ timeout: 8000 });
    const b2 = (await apiCall(stuTok, `/api/v1/attempts/${attempt2}`)).data;
    check('焦点恢复后再次失焦计为第 2 次并自动交卷', b2.proctor.overlayCount === 2 && b2.proctor.autoSubmitted === true && b2.status !== 'answering', JSON.stringify({ o: b2.proctor.overlayCount, auto: b2.proctor.autoSubmitted, st: b2.status }));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-blur-second-auto.png'), fullPage: false });

    /* 答卷结算后页面不再作答 */
    await auto2.locator('button').filter({ hasText: /查看成绩单/ }).click();
    await page.waitForTimeout(1200);
    check('失焦兜底场景二次后进入结果页', /\/result\//.test(new URL(page.url()).pathname), page.url());

    check('无功能性控制台错误', errors.filter((e) => !/Failed to load resource|net::ERR|sync/i.test(e)).length === 0, errors.slice(0, 3).join(' | ') || 'ok');
  } catch (e) {
    check('小窗防作弊验收执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

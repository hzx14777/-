/* 验收：移动端底栏一级页面触控左右滑动切换（左滑下一页 / 右滑上一页 / 同步高亮 / 首末页不越界 / 防误触 / 保留点击） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `swipe-nav-${Date.now()}`);
const PORT = 18142;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-swipe-nav';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + String(extra).replace(/\s+/g, ' ').slice(0, 170) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
}

const normPath = (s) => String(s || '').replace(/^\/yj(?=\/|$)/, '') || '/';

async function getState(page) {
  return page.evaluate(() => {
    const strip = (p) => String(p || '').replace(/^\/yj(?=\/|$)/, '') || '/';
    const tabs = [...document.querySelectorAll('.m-tabbar .kb-tab')].map((a) => ({
      href: strip(a.getAttribute('href') || ''),
      label: ((a.lastElementChild && a.lastElementChild.textContent) || '').trim()
    }));
    const on = [...document.querySelectorAll('.m-tabbar .kb-tab.on')];
    return {
      path: strip(location.pathname),
      onCount: on.length,
      onHref: on[0] ? strip(on[0].getAttribute('href') || '') : '',
      onLabel: on[0] ? ((on[0].lastElementChild && on[0].lastElementChild.textContent) || '').trim() : '',
      tabs,
      scrollY: window.scrollY
    };
  });
}

async function waitOn(page, expectedPath, expectedLabel, timeout = 8000) {
  try {
    await page.waitForFunction(
      ({ p, l }) => {
        const strip = (s) => String(s || '').replace(/^\/yj(?=\/|$)/, '') || '/';
        const on = document.querySelectorAll('.m-tabbar .kb-tab.on');
        if (strip(location.pathname) !== p || on.length !== 1) return false;
        const a = on[0];
        if (strip(a.getAttribute('href') || '') !== p) return false;
        const label = ((a.lastElementChild && a.lastElementChild.textContent) || '').trim();
        return !l || label === l;
      },
      { p: expectedPath, l: expectedLabel },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function touchSwipe(page, cdp, x0, y0, x1, y1, { steps = 10, stepMs = 16 } = {}) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
  for (let i = 1; i <= steps; i += 1) {
    const x = x0 + ((x1 - x0) * i) / steps;
    const y = y0 + ((y1 - y0) * i) / steps;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    await sleep(stepMs);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/* 找到内容区中一个适合起手的位置：不在输入框/横向滚动容器/拖拽排序区域，且位于视口内、底栏之上 */
async function startPoint(page, prefer) {
  return page.evaluate((mode) => {
    const root = document.querySelector('.m-content');
    if (!root) return null;
    const IGNORE = 'input,textarea,select,[contenteditable="true"],[contenteditable=""],[data-swipe-nav="off"],[data-drag-handle],[data-sort-id],.paper-q-item,.paper-q-grip';
    const blocked = (el) => {
      if (el.closest(IGNORE)) return true;
      for (let n = el; n && n !== root.parentElement; n = n.parentElement) {
        if (n instanceof HTMLElement) {
          const cs = getComputedStyle(n);
          if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'overlay') && n.scrollWidth - n.clientWidth > 2) return true;
          if (cs.touchAction === 'none') return true;
        }
      }
      return false;
    };
    const W = innerWidth;
    const H = innerHeight;
    const xs =
      mode === 'right'
        ? [W - 70, W - 95, W * 0.72, W * 0.62]
        : mode === 'left'
          ? [70, 95, W * 0.28, W * 0.38]
          : [Math.round(W / 2), Math.round(W / 2) + 16, Math.round(W / 2) - 16];
    const fracs = mode === 'mid' ? [0.62, 0.55, 0.7, 0.48, 0.76, 0.42] : [0.55, 0.45, 0.65, 0.38, 0.72, 0.3, 0.78, 0.25];
    for (const frac of fracs) {
      const y = Math.round(105 + (H - 105 - 95) * frac);
      for (const x0 of xs) {
        const x = Math.round(x0);
        const el = document.elementFromPoint(x, y);
        if (!el || !root.contains(el)) continue;
        if (blocked(el)) continue;
        return { x, y };
      }
    }
    return null;
  }, prefer);
}

/* 找到可起手且所在元素不是按钮/链接/卡片可点区域的纯文本位置（用于「轻触不该切页」） */
async function neutralTapPoint(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.m-content');
    if (!root) return null;
    const INTERACTIVE = 'button,a,[role="button"],[role="tab"],input,textarea,select,label,[data-sort-id],[data-drag-handle],.paper-q-item';
    const W = innerWidth;
    const H = innerHeight;
    for (let i = 0; i < 40; i += 1) {
      const x = Math.round(30 + ((i * 37) % (W - 60)));
      const y = Math.round(110 + ((i * 53) % (H - 300)));
      const el = document.elementFromPoint(x, y);
      if (!el || !root.contains(el)) continue;
      if (el.closest(INTERACTIVE)) continue;
      if (el.closest('.m-tabbar,.m-topbar')) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'svg' || tag === 'path' || tag === 'img' || tag === 'i') continue;
      return { x, y };
    }
    return null;
  });
}

async function uiLogin(browser, account, errors) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|net::ERR_|Failed to load resource/i.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
  await page.locator('#gh-acc').waitFor({ timeout: 15000 });
  await page.locator('#gh-acc').fill(account);
  await page.locator('#gh-pwd').fill('123456');
  await page.locator('.gh-signin').click();
  await page.waitForFunction(() => !!document.querySelector('.m-tabbar .kb-tab'), null, { timeout: 15000 });
  await page.waitForTimeout(600);
  return { ctx, page };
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
      await sleep(250);
    }
    check('测试服务启动', up, serverLog.slice(-200));
    if (!up) return;

    /* ==================== 管理员端：发布 → 方案题库 → 发布组卷 → 异常分析 → 我的 ==================== */
    const aErrors = [];
    const { ctx: actx, page: apage } = await uiLogin(browser, 'admin', aErrors);
    const acdp = await actx.newCDPSession(apage);
    let st = await getState(apage);
    check('管理员端初始在「发布」且 5 个底栏页面', st.path === '/publish' && st.onLabel === '发布' && st.onCount === 1 && st.tabs.length === 5, `${st.path} / ${st.onLabel} / ${st.tabs.map((t) => t.label).join('|')}`);
    await apage.screenshot({ path: path.join(SHOT_DIR, '01-admin-publish.png') });

    /* 首屏右滑（上一页）不越界 */
    let pt = await startPoint(apage, 'left');
    await touchSwipe(apage, acdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
    await apage.waitForTimeout(420);
    st = await getState(apage);
    check('管理员端首屏右滑不越界（仍为「发布」且高亮不变）', st.path === '/publish' && st.onHref === '/publish' && st.onLabel === '发布' && st.onCount === 1, `${st.path} / ${st.onLabel}`);
    await apage.screenshot({ path: path.join(SHOT_DIR, '02-admin-first-edge.png') });

    /* 左滑逐页前进：发布 → 方案题库 → 发布组卷 → 异常分析 → 我的，每步校验高亮同步 */
    const adminNext = [
      ['/ai-bank', '方案题库'],
      ['/workbench', '发布组卷'],
      ['/anomalies', '异常分析'],
      ['/me', '我的']
    ];
    for (const [expectPath, expectLabel] of adminNext) {
      pt = await startPoint(apage, 'right');
      if (!pt) { check(`管理员端左滑前找到起手点 → ${expectLabel}`, false); break; }
      await touchSwipe(apage, acdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
      const ok = await waitOn(apage, expectPath, expectLabel);
      await apage.waitForTimeout(250);
      st = await getState(apage);
      check(`管理员端左滑切到「${expectLabel}」并同步高亮`, ok && st.path === expectPath && st.onLabel === expectLabel && st.onCount === 1, `${st.path} / ${st.onLabel} / 起手(${pt.x},${pt.y})`);
      const n = adminNext.findIndex((x) => x[0] === expectPath) + 1;
      await apage.screenshot({ path: path.join(SHOT_DIR, `0${2 + n}-admin-${expectPath.slice(1)}.png`) });
      await apage.waitForTimeout(350);
    }

    /* 末屏左滑（下一页）不越界 */
    pt = await startPoint(apage, 'right');
    await touchSwipe(apage, acdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
    await apage.waitForTimeout(450);
    st = await getState(apage);
    check('管理员端末屏左滑不越界（仍为「我的」且高亮不变）', st.path === '/me' && st.onHref === '/me' && st.onLabel === '我的' && st.onCount === 1, `${st.path} / ${st.onLabel}`);

    /* 右滑逐页后退：我的 → 异常分析 → 发布组卷 → 方案题库 → 发布 */
    const adminPrev = [
      ['/anomalies', '异常分析'],
      ['/workbench', '发布组卷'],
      ['/ai-bank', '方案题库'],
      ['/publish', '发布']
    ];
    for (const [expectPath, expectLabel] of adminPrev) {
      pt = await startPoint(apage, 'left');
      if (!pt) { check(`管理员端右滑前找到起手点 → ${expectLabel}`, false); break; }
      await touchSwipe(apage, acdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
      const ok = await waitOn(apage, expectPath, expectLabel);
      await apage.waitForTimeout(250);
      st = await getState(apage);
      check(`管理员端右滑切到「${expectLabel}」并同步高亮`, ok && st.path === expectPath && st.onLabel === expectLabel && st.onCount === 1, `${st.path} / ${st.onLabel}`);
      await apage.waitForTimeout(300);
    }
    pt = await startPoint(apage, 'left');
    await touchSwipe(apage, acdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
    await apage.waitForTimeout(420);
    st = await getState(apage);
    check('管理员端回到首屏后再右滑仍不越界', st.path === '/publish' && st.onLabel === '发布', `${st.path} / ${st.onLabel}`);

    /* 保留点击切换：点击底栏「异常分析」仍正常切页 */
    await apage.locator('.m-tabbar .kb-tab').filter({ hasText: '异常分析' }).click();
    check('底栏点击切换逻辑保留（点「异常分析」）', await waitOn(apage, '/anomalies', '异常分析'), JSON.stringify(await getState(apage)).slice(0, 120));
    await apage.waitForTimeout(900);

    /* 防误触 1：轻触不切页 */
    let neu = await neutralTapPoint(apage);
    if (neu) {
      await apage.touchscreen.tap(neu.x, neu.y);
      await apage.waitForTimeout(450);
      st = await getState(apage);
      check('轻触/点按不触发切页', st.path === '/anomalies' && st.onLabel === '异常分析', `${st.path} @(${neu.x},${neu.y})`);
    } else {
      check('轻触/点按不触发切页', false, '未找到中性触点');
    }

    /* 防误触 2：小幅横溜（30px）不切页 */
    pt = await startPoint(apage, 'right');
    await touchSwipe(apage, acdp, pt.x, pt.y, pt.x - 30, pt.y);
    await apage.waitForTimeout(450);
    st = await getState(apage);
    check('小幅横滑 30px 不触发切页', st.path === '/anomalies' && st.onLabel === '异常分析', st.path);

    /* 防误触 3：斜向滑动（dx=80, dy=60，横向不占明显优势）不切页 */
    pt = await startPoint(apage, 'right');
    await touchSwipe(apage, acdp, pt.x, pt.y, pt.x - 80, pt.y + 60);
    await apage.waitForTimeout(450);
    st = await getState(apage);
    check('斜向滑动（dx=80, dy=60）不触发切页', st.path === '/anomalies' && st.onLabel === '异常分析', st.path);

    /* 防误触 4：慢速长拖（>900ms）不视为滑动手势 */
    pt = await startPoint(apage, 'right');
    await touchSwipe(apage, acdp, pt.x, pt.y, pt.x - 190, pt.y, { steps: 30, stepMs: 40 });
    await apage.waitForTimeout(450);
    st = await getState(apage);
    check('长期按住慢拖（约 1.2s）不触发切页', st.path === '/anomalies' && st.onLabel === '异常分析', st.path);

    /* 不影响原有纵向滚动：在可滚动页面竖向拖动 → 页面滚动、不切页（异常分析页内容高度 1008 > 视口 844） */
    await apage.waitForTimeout(1200);
    await apage.evaluate(() => window.scrollTo(0, 0));
    const scrollInfo = await apage.evaluate(() => ({ scrollH: document.documentElement.scrollHeight, innerH: innerHeight }));
    pt = await startPoint(apage, 'mid');
    const beforeY = (await getState(apage)).scrollY;
    await touchSwipe(apage, acdp, pt.x, pt.y, pt.x, Math.max(120, pt.y - 240), { steps: 12, stepMs: 16 });
    await apage.waitForTimeout(600);
    st = await getState(apage);
    check('竖向滑动不切页且页面可正常纵向滚动', scrollInfo.scrollH > scrollInfo.innerH + 40 && st.path === '/anomalies' && st.onLabel === '异常分析' && st.scrollY > beforeY + 40, `path=${st.path} scrollY ${beforeY}→${st.scrollY} scrollH=${scrollInfo.scrollH} 起手(${pt.x},${pt.y})`);
    await apage.evaluate(() => window.scrollTo(0, 0));
    await apage.waitForTimeout(250);

    /* 横向滚动容器（标签 / 筛选胶囊条）上起手：不切页，仍用于横向滚动 */
    const probeStrip = () => apage.evaluate(() => {
      const root = document.querySelector('.m-content');
      if (!root) return null;
      const candidates = [...root.querySelectorAll('.anom-status-chips,.m-chips,.zm-tabs,.m-dl-cat-chips,.support-chips,.notice-dist-chips')].filter((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth - el.clientWidth > 20 && r.width > 80 && r.height > 10;
      });
      const all = candidates.length ? candidates : [...root.querySelectorAll('*')].filter((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth - el.clientWidth > 20 && r.width > 80 && r.height > 10;
      });
      const el = all[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      el.setAttribute('data-swipe-probe', '1');
      const r = el.getBoundingClientRect();
      return { cls: String(el.className).slice(0, 40), left: r.left, right: r.right, top: r.top, bottom: r.bottom, scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    let stripInfo = await probeStrip();
    let stripPath = '/anomalies';
    let stripLabel = '异常分析';
    if (!stripInfo) {
      /* 新版异常分析页状态胶囊在当前数据下未溢出时，改用「方案题库」页的横向标签条验证 */
      await apage.locator('.m-tabbar .kb-tab').filter({ hasText: '方案题库' }).click();
      await waitOn(apage, '/ai-bank', '方案题库');
      await apage.waitForTimeout(1100);
      stripInfo = await probeStrip();
      stripPath = '/ai-bank';
      stripLabel = '方案题库';
    }
    if (stripInfo) {
      await apage.waitForTimeout(250);
      const r = await apage.evaluate(() => {
        const el = document.querySelector('[data-swipe-probe="1"]');
        const b = el.getBoundingClientRect();
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, scrollLeft: el.scrollLeft };
      });
      const sy = Math.round((r.top + r.bottom) / 2);
      const sx = Math.round(Math.min(370, r.right - 24));
      const ex = Math.max(20, sx - 150);
      await touchSwipe(apage, acdp, sx, sy, ex, sy);
      await apage.waitForTimeout(600);
      const after = await apage.evaluate(() => {
        const el = document.querySelector('[data-swipe-probe="1"]');
        return el ? { scrollLeft: el.scrollLeft } : null;
      });
      st = await getState(apage);
      check('起点在横向滚动容器上：不切页且保留横向滚动', st.path === stripPath && st.onLabel === stripLabel && !!after && after.scrollLeft > r.scrollLeft + 5, `page=${stripPath} cls=${stripInfo.cls} scrollLeft ${r.scrollLeft}→${after && after.scrollLeft} path=${st.path}`);
      await apage.evaluate(() => {
        const el = document.querySelector('[data-swipe-probe="1"]');
        if (el) el.removeAttribute('data-swipe-probe');
      });
    } else {
      check('起点在横向滚动容器上：不切页且保留横向滚动', false, '未找到横向滚动容器');
    }
    if (stripPath !== '/anomalies') {
      await apage.locator('.m-tabbar .kb-tab').filter({ hasText: '异常分析' }).click();
      await waitOn(apage, '/anomalies', '异常分析');
      await apage.waitForTimeout(900);
    }

    /* 二级页面不触发滑动切页（教师端二级页 /teacher-notices 用 http page 直接进入另行验证） */
    await apage.screenshot({ path: path.join(SHOT_DIR, '08-admin-anomalies-final.png') });
    check('管理员端无控制台报错', aErrors.length === 0, aErrors.slice(0, 2).join(' || '));
    await actx.close();

    /* ==================== 教师端：学情 → 学员 → AI 助手 → 我的 ==================== */
    const tErrors = [];
    const { ctx: tctx, page: tpage } = await uiLogin(browser, 'T1001', tErrors);
    const tcdp = await tctx.newCDPSession(tpage);
    st = await getState(tpage);
    check('教师端初始在「学情」且 4 个底栏页面', st.path === '/teacher-overview' && st.onLabel === '学情' && st.tabs.length === 4, `${st.path} / ${st.onLabel} / ${st.tabs.map((t) => t.label).join('|')}`);
    await tpage.screenshot({ path: path.join(SHOT_DIR, '10-teacher-overview.png') });

    pt = await startPoint(tpage, 'left');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
    await tpage.waitForTimeout(420);
    st = await getState(tpage);
    check('教师端首屏右滑不越界', st.path === '/teacher-overview' && st.onLabel === '学情', st.path);

    const teacherNext = [
      ['/teacher-members', '学员'],
      ['/teacher-ai', 'AI 助手'],
      ['/me', '我的']
    ];
    for (const [expectPath, expectLabel] of teacherNext) {
      pt = await startPoint(tpage, 'right');
      if (!pt) { check(`教师端左滑前找到起手点 → ${expectLabel}`, false); break; }
      await touchSwipe(tpage, tcdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
      const ok = await waitOn(tpage, expectPath, expectLabel);
      await tpage.waitForTimeout(250);
      st = await getState(tpage);
      check(`教师端左滑切到「${expectLabel}」并同步高亮`, ok && st.path === expectPath && st.onLabel === expectLabel && st.onCount === 1, `${st.path} / ${st.onLabel} / 起手(${pt.x},${pt.y})`);
      await tpage.waitForTimeout(350);
    }
    await tpage.screenshot({ path: path.join(SHOT_DIR, '11-teacher-me.png') });

    pt = await startPoint(tpage, 'right');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
    await tpage.waitForTimeout(420);
    st = await getState(tpage);
    check('教师端末屏左滑不越界', st.path === '/me' && st.onLabel === '我的', st.path);

    pt = await startPoint(tpage, 'left');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
    const okBack = await waitOn(tpage, '/teacher-ai', 'AI 助手');
    await tpage.waitForTimeout(300);
    st = await getState(tpage);
    check('教师端右滑返回「AI 助手」并同步高亮', okBack && st.path === '/teacher-ai' && st.onLabel === 'AI 助手', `${st.path} / ${st.onLabel}`);
    await tpage.screenshot({ path: path.join(SHOT_DIR, '12-teacher-ai.png') });

    /* 教师端二级页（消息通知）不触发滑动切页 */
    await tpage.goto(BASE + '/teacher-notices', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await tpage.waitForTimeout(900);
    const tnBefore = await getState(tpage);
    pt = await startPoint(tpage, 'right');
    if (pt) {
      await touchSwipe(tpage, tcdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
      await tpage.waitForTimeout(500);
    }
    const tnAfter = await getState(tpage);
    check('二级页面（教师端消息通知）左右滑不触发切页', !!pt && tnAfter.path === tnBefore.path && tnAfter.path === '/teacher-notices', `${tnBefore.path} → ${tnAfter.path}`);
    check('教师端无控制台报错', tErrors.length === 0, tErrors.slice(0, 2).join(' || '));
    await tctx.close();

    /* ==================== 学生端：题库 → 错题 → 榜单 → 我的 ==================== */
    const sErrors = [];
    const { ctx: sctx, page: spage } = await uiLogin(browser, '2023013', sErrors);
    const scdp = await sctx.newCDPSession(spage);
    st = await getState(spage);
    check('学生端初始在「题库」且 4 个底栏页面', st.path === '/hall' && st.onLabel === '题库' && st.tabs.length === 4, `${st.path} / ${st.onLabel} / ${st.tabs.map((t) => t.label).join('|')}`);
    await spage.screenshot({ path: path.join(SHOT_DIR, '20-student-hall.png') });

    /* 学生端首页原有周考轮播（.zm-hero-track 原生横向滚动）上起手：不切页，仍用于切换轮播 */
    const heroInfo = await spage.evaluate(() => {
      const el = document.querySelector('.zm-hero-track');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, top: r.top, bottom: r.bottom, right: r.right };
    });
    if (heroInfo && heroInfo.scrollWidth - heroInfo.clientWidth > 20) {
      const hy = Math.round((heroInfo.top + heroInfo.bottom) / 2);
      const hx = Math.round(Math.min(360, heroInfo.right - 30));
      await touchSwipe(spage, scdp, hx, hy, Math.max(30, hx - 220), hy);
      await spage.waitForTimeout(800);
      const heroAfter = await spage.evaluate(() => {
        const el = document.querySelector('.zm-hero-track');
        return el ? { scrollLeft: el.scrollLeft } : null;
      });
      st = await getState(spage);
      check('学生端首页轮播上横滑：不切页且保留原有轮播滑动', st.path === '/hall' && st.onLabel === '题库' && !!heroAfter && heroAfter.scrollLeft > heroInfo.scrollLeft + 10, `scrollLeft ${heroInfo.scrollLeft}→${heroAfter && heroAfter.scrollLeft} path=${st.path}`);
    } else {
      check('学生端首页轮播上横滑：不切页且保留原有轮播滑动', false, '未找到可滚动轮播');
    }
    await spage.screenshot({ path: path.join(SHOT_DIR, '20b-student-hero-swiped.png') });

    pt = await startPoint(spage, 'left');
    await touchSwipe(spage, scdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
    await spage.waitForTimeout(420);
    st = await getState(spage);
    check('学生端首屏右滑不越界', st.path === '/hall' && st.onLabel === '题库', st.path);

    const studentNext = [
      ['/wrong', '错题'],
      ['/leaderboard', '榜单'],
      ['/me', '我的']
    ];
    for (const [expectPath, expectLabel] of studentNext) {
      pt = await startPoint(spage, 'right');
      if (!pt) { check(`学生端左滑前找到起手点 → ${expectLabel}`, false); break; }
      await touchSwipe(spage, scdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
      const ok = await waitOn(spage, expectPath, expectLabel);
      await spage.waitForTimeout(250);
      st = await getState(spage);
      check(`学生端左滑切到「${expectLabel}」并同步高亮`, ok && st.path === expectPath && st.onLabel === expectLabel && st.onCount === 1, `${st.path} / ${st.onLabel} / 起手(${pt.x},${pt.y})`);
      if (expectPath === '/me') await spage.screenshot({ path: path.join(SHOT_DIR, '21-student-me.png') });
      await spage.waitForTimeout(350);
    }

    pt = await startPoint(spage, 'right');
    await touchSwipe(spage, scdp, pt.x, pt.y, Math.max(40, pt.x - 235), pt.y);
    await spage.waitForTimeout(420);
    st = await getState(spage);
    check('学生端末屏左滑不越界', st.path === '/me' && st.onLabel === '我的', st.path);

    pt = await startPoint(spage, 'left');
    await touchSwipe(spage, scdp, pt.x, pt.y, Math.min(370, pt.x + 235), pt.y);
    const okSBack = await waitOn(spage, '/leaderboard', '榜单');
    await spage.waitForTimeout(300);
    st = await getState(spage);
    check('学生端右滑返回「榜单」并同步高亮', okSBack && st.path === '/leaderboard' && st.onLabel === '榜单', `${st.path} / ${st.onLabel}`);
    await spage.screenshot({ path: path.join(SHOT_DIR, '22-student-leaderboard.png') });

    /* 学生端点击切换仍正常 */
    await spage.locator('.m-tabbar .kb-tab').filter({ hasText: '题库' }).click();
    check('学生端底栏点击切换逻辑保留（点「题库」）', await waitOn(spage, '/hall', '题库'), JSON.stringify(await getState(spage)).slice(0, 120));
    check('学生端无控制台报错', sErrors.length === 0, sErrors.slice(0, 2).join(' || '));
    await sctx.close();
  } catch (e) {
    console.error('ERROR', (e && e.stack) || e);
    results.push({ name: 'EXC', pass: false });
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((x) => !x.pass).length;
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - fail} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();

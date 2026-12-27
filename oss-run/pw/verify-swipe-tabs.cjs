/* 验收：移动端左右滑动切换「同页标签」（教师端学情三视图 / 学生端课程与错题 / 管理员端发布·题库·组卷·异常），
   底栏与页面保持不变、首末标签不越界、点击与防误触与原有横向轮播均正常 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `swipe-tabs-${Date.now()}`);
const PORT = 18146;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-swipe-tabs';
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
  /* 测试副本补足多门课程，便于验证学生端课程标签左右滑（不改线上数据） */
  const domPath = path.join(DATA, 'v2-domain.json');
  if (fs.existsSync(domPath)) {
    const dom = JSON.parse(fs.readFileSync(domPath, 'utf8'));
    const base = (dom.courses || [])[0];
    if (base && (dom.courses || []).length < 3) {
      dom.courses = [
        ...dom.courses,
        { ...base, id: 'course_test_dev', name: '应用开发' },
        { ...base, id: 'course_test_forensic', name: '电子取证' }
      ];
      fs.writeFileSync(domPath, JSON.stringify(dom, null, 2));
    }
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
    const tabs = [...document.querySelectorAll('.m-tabbar .kb-tab')].map((a) => strip(a.getAttribute('href') || ''));
    const onNav = [...document.querySelectorAll('.m-tabbar .kb-tab.on')].map((a) => strip(a.getAttribute('href') || ''));
    const groups = [...document.querySelectorAll('[data-swipe-tabs]')].filter((g) => {
      const r = g.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(g).display !== 'none';
    });
    const g = groups[0] || null;
    const btns = g ? [...g.querySelectorAll(':scope > button, :scope > [role="tab"], :scope > a')] : [];
    const active = btns.findIndex((b) => b.classList.contains('on') || b.getAttribute('aria-selected') === 'true');
    return {
      path: strip(location.pathname),
      navs: tabs,
      onNav: onNav[0] || '',
      groupCount: groups.length,
      labels: btns.map((b) => (b.textContent || '').trim().replace(/\s+/g, ' ')),
      active,
      header: (document.querySelector('.kb-me-hero h2') || {}).textContent || '',
      scrollY: window.scrollY
    };
  });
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

/* 内容区起手点：避开输入框、拖拽区、非目标横向滚动容器；允许从主标签条起手 */
async function startPoint(page, prefer = 'mid') {
  return page.evaluate((mode) => {
    const root = document.querySelector('.m-content');
    if (!root) return null;
    const IGNORE = 'input,textarea,select,[contenteditable="true"],[contenteditable=""],[data-swipe-nav="off"],[data-drag-handle],[data-sort-id],.paper-q-item,.paper-q-grip';
    const allow = document.querySelector('[data-swipe-tabs]');
    const blocked = (el) => {
      if (el.closest(IGNORE)) return true;
      for (let n = el; n && n !== root.parentElement; n = n.parentElement) {
        if (n === allow) return false;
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
    const xs = mode === 'right' ? [W - 70, W - 95, W * 0.72] : mode === 'left' ? [70, 95, W * 0.28] : [Math.round(W / 2), Math.round(W / 2) + 16];
    const fracs = [0.55, 0.45, 0.65, 0.38, 0.72, 0.3, 0.78, 0.25];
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

/* 主标签条内的起手点（用于验证「直接在红框标签上左右滑」） */
async function tabBarPoint(page) {
  return page.evaluate(() => {
    const g = document.querySelector('[data-swipe-tabs]');
    if (!g) return null;
    const r = g.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
}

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
      if (el.closest(INTERACTIVE) || el.closest('.m-tabbar,.m-topbar')) continue;
      if (['svg', 'path', 'img', 'i'].includes(el.tagName.toLowerCase())) continue;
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

/* 一组通用的「同页标签左右滑」断言 */
async function verifyTabSwipe(page, cdp, tag, { expectPath, expectHeader, shotPrefix }) {
  const st0 = await getState(page);
  check(`${tag}：主标签条存在且 ≥2 个标签`, st0.groupCount >= 1 && st0.labels.length >= 2, `${st0.labels.join('|')} / active=${st0.active}`);
  check(`${tag}：路由与底栏高亮保持一致`, st0.path === expectPath && st0.onNav === expectPath, `${st0.path} / ${st0.onNav}`);
  if (shotPrefix) await page.screenshot({ path: path.join(SHOT_DIR, `${shotPrefix}-01-initial.png`) });
  if (st0.labels.length < 2) {
    const pt = await startPoint(page, 'right');
    await touchSwipe(page, cdp, pt.x, pt.y, Math.max(20, pt.x - 235), pt.y);
    await page.waitForTimeout(250);
    const st = await getState(page);
    check(`${tag}：仅 1 个标签时左右滑不切底栏页`, st.path === expectPath && st.onNav === expectPath && st.active === 0, `${st.path} / active=${st.active}`);
    return st;
  }

  /* 右滑到首标签边界，再左滑逐项切换 */
  for (let i = 0; i < st0.labels.length; i += 1) {
    const pt = await startPoint(page, 'left');
    await touchSwipe(page, cdp, pt.x, pt.y, Math.min(375, pt.x + 235), pt.y);
    await page.waitForTimeout(260);
  }
  let st = await getState(page);
  check(`${tag}：连续右滑停在首个标签且不越界`, st.active === 0 && st.path === expectPath && st.onNav === expectPath, `active=${st.active} / ${st.path}`);

  for (let idx = 1; idx < st0.labels.length; idx += 1) {
    const pt = await startPoint(page, 'right');
    await touchSwipe(page, cdp, pt.x, pt.y, Math.max(20, pt.x - 235), pt.y);
    await page.waitForTimeout(280);
    st = await getState(page);
    check(`${tag}：左滑切到「${st0.labels[idx]}」（页面不变）`, st.active === idx && st.path === expectPath && st.onNav === expectPath && (!expectHeader || st.header === expectHeader), `active=${st.active} / labels=${st.labels.join('|')} / ${st.path}`);
    if (shotPrefix) await page.screenshot({ path: path.join(SHOT_DIR, `${shotPrefix}-${String(idx + 1).padStart(2, '0')}-tab-${idx}.png`) });
  }

  /* 末标签左滑不越界 */
  let pt = await startPoint(page, 'right');
  await touchSwipe(page, cdp, pt.x, pt.y, Math.max(20, pt.x - 235), pt.y);
  await page.waitForTimeout(280);
  st = await getState(page);
  check(`${tag}：末标签左滑不越界`, st.active === st0.labels.length - 1 && st.path === expectPath, `active=${st.active}`);

  /* 直接在标签条上右滑也能切回上一个标签 */
  const barPt = await tabBarPoint(page);
  const beforeBar = await getState(page);
  await touchSwipe(page, cdp, barPt.x - 40, barPt.y, barPt.x + 90, barPt.y);
  await page.waitForTimeout(280);
  st = await getState(page);
  check(`${tag}：直接在标签条上右滑切回上一个`, st.active === st0.labels.length - 2 && st.path === expectPath, `active ${beforeBar.active}→${st.active} / barPt=${JSON.stringify(barPt)}`);

  /* 右滑回第一个，再验证点击切换仍可用 */
  for (let i = 0; i < st0.labels.length; i += 1) {
    const p = await startPoint(page, 'left');
    await touchSwipe(page, cdp, p.x, p.y, Math.min(375, p.x + 235), p.y);
    await page.waitForTimeout(220);
  }
  st = await getState(page);
  check(`${tag}：右滑回到首个标签`, st.active === 0, `active=${st.active}`);
  await page.locator('[data-swipe-tabs] > button').nth(1).evaluate((el) => el.click());
  await page.waitForTimeout(180);
  st = await getState(page);
  check(`${tag}：点击标签仍正常切换`, st.active === 1 && st.path === expectPath, `active=${st.active}`);
  return st;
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

    /* ==================== 教师端：学情页三视图（截图红框部分） ==================== */
    const tErrors = [];
    const { ctx: tctx, page: tpage } = await uiLogin(browser, 'T1001', tErrors);
    const tcdp = await tctx.newCDPSession(tpage);
    const ts = await getState(tpage);
    check('教师端初始为学情页 /teacher-overview', ts.path === '/teacher-overview' && ts.onNav === '/teacher-overview');
    await verifyTabSwipe(tpage, tcdp, '教师端学情', { expectPath: '/teacher-overview', expectHeader: '全班学情总览', shotPrefix: 'teacher-overview' });

    /* 防误触：轻触、小位移、斜向、慢拖、竖向滚动均不切换标签 */
    let pt = await neutralTapPoint(tpage);
    await touchSwipe(tpage, tcdp, pt.x, pt.y, pt.x + 12, pt.y + 2, { steps: 3, stepMs: 16 });
    await tpage.waitForTimeout(250);
    let st = await getState(tpage);
    check('教师端：轻触/小位移不切标签', st.active === 1 && st.path === '/teacher-overview', `active=${st.active}`);

    pt = await startPoint(tpage, 'mid');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, pt.x - 30, pt.y + 4, { steps: 6, stepMs: 16 });
    await tpage.waitForTimeout(250);
    st = await getState(tpage);
    check('教师端：30px 小滑不切标签', st.active === 1, `active=${st.active}`);

    pt = await startPoint(tpage, 'mid');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, pt.x - 80, pt.y + 60, { steps: 8, stepMs: 16 });
    await tpage.waitForTimeout(250);
    st = await getState(tpage);
    check('教师端：斜向滑动不切标签', st.active === 1, `active=${st.active}`);

    pt = await startPoint(tpage, 'mid');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, pt.x - 180, pt.y, { steps: 30, stepMs: 45 });
    await tpage.waitForTimeout(250);
    st = await getState(tpage);
    check('教师端：慢速拖动不切标签', st.active === 1, `active=${st.active}`);

    const beforeY = st.scrollY;
    pt = await startPoint(tpage, 'mid');
    await touchSwipe(tpage, tcdp, pt.x, pt.y, pt.x + 2, pt.y - 220, { steps: 12, stepMs: 16 });
    await tpage.waitForTimeout(450);
    st = await getState(tpage);
    check('教师端：竖向滑动不切标签（仍可纵向滚动）', st.active === 1 && st.scrollY !== beforeY, `active=${st.active} / scrollY ${beforeY}→${st.scrollY}`);

    /* 底栏点击仍可切页 */
    await tpage.locator('.m-tabbar .kb-tab[href$="/teacher-members"]').click();
    await tpage.waitForTimeout(450);
    st = await getState(tpage);
    check('教师端：底栏点击切换仍正常', st.path === '/teacher-members' && st.onNav === '/teacher-members', `${st.path} / ${st.onNav}`);
    await verifyTabSwipe(tpage, tcdp, '教师端学员', { expectPath: '/teacher-members', shotPrefix: 'teacher-members' });

    /* ==================== 学生端：课程切换 + 错题分类 + 首页轮播保留 ==================== */
    const sErrors = [];
    const { ctx: sctx, page: spage } = await uiLogin(browser, '2023013', sErrors);
    const scdp = await sctx.newCDPSession(spage);
    await verifyTabSwipe(spage, scdp, '学生端课程', { expectPath: '/hall', shotPrefix: 'student-hall' });

    /* 学生首页周考轮播横滑仍走原生横向滚动，不误切课程标签 */
    const before = await spage.evaluate(() => {
      const track = document.querySelector('.zm-hero-track');
      const r = track ? track.getBoundingClientRect() : null;
      return {
        active: [...document.querySelectorAll('[data-swipe-tabs] > button')].findIndex((b) => b.classList.contains('on')),
        left: (track || {}).scrollLeft || 0,
        width: (track || {}).scrollWidth || 0,
        cards: document.querySelectorAll('.zm-hero-track > .zm-hero').length,
        y: r ? Math.round(r.top + r.height / 2) : 400
      };
    });
    if (before.cards > 1) {
      await touchSwipe(spage, scdp, 320, before.y, 70, before.y, { steps: 12, stepMs: 16 });
      await spage.waitForTimeout(450);
      const after = await spage.evaluate(() => ({
        active: [...document.querySelectorAll('[data-swipe-tabs] > button')].findIndex((b) => b.classList.contains('on')),
        left: (document.querySelector('.zm-hero-track') || {}).scrollLeft || 0
      }));
      check('学生端：周考轮播横滑保留且不误切课程标签', after.left > before.left && after.active === before.active, `scrollLeft ${before.left}→${after.left} / active ${before.active}→${after.active}`);
    } else {
      check('学生端：周考轮播存在（本数据仅 1 场，跳过横滑）', true);
    }

    await spage.locator('.m-tabbar .kb-tab[href$="/wrong"]').click();
    await spage.waitForTimeout(450);
    await verifyTabSwipe(spage, scdp, '学生端错题分类', { expectPath: '/wrong', shotPrefix: 'student-wrong' });

    /* ==================== 管理员端：发布 / 方案题库 / 发布组卷 / 异常筛选 ==================== */
    const aErrors = [];
    const { ctx: actx, page: apage } = await uiLogin(browser, 'admin', aErrors);
    const acdp = await actx.newCDPSession(apage);
    await verifyTabSwipe(apage, acdp, '管理员端发布', { expectPath: '/publish', shotPrefix: 'admin-publish' });

    for (const [href, label, tag, shot] of [
      ['/ai-bank', '方案题库', '管理员端方案题库', 'admin-aibank'],
      ['/workbench', '发布组卷', '管理员端发布组卷', 'admin-workbench'],
      ['/anomalies', '异常分析', '管理员端异常分析', 'admin-anomalies']
    ]) {
      await apage.locator(`.m-tabbar .kb-tab[href$="${href}"]`).click();
      await apage.waitForTimeout(500);
      await verifyTabSwipe(apage, acdp, tag, { expectPath: href, shotPrefix: shot });
    }

    check('教师端无控制台错误', tErrors.length === 0, tErrors.slice(0, 3).join(' ; '));
    check('学生端无控制台错误', sErrors.length === 0, sErrors.slice(0, 3).join(' ; '));
    check('管理员端无控制台错误', aErrors.length === 0, aErrors.slice(0, 3).join(' ; '));

    await tctx.close();
    await sctx.close();
    await actx.close();
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n总计 ${pass}/${results.length} PASS`);
  process.exitCode = pass === results.length ? 0 : 1;
})();

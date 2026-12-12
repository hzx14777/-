const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const SHOT = 'C:/Users/24243/Desktop/考试项目/output/verify-teacher-service';
if (!fs.existsSync(SHOT)) fs.mkdirSync(SHOT, { recursive: true });

const PJS = ['hall', 'wrong', 'admission', 'workbench', 'ai-bank', 'doclib', 'publish', 'manage', 'audit'];

function norm(s) { return (s || '').replace(/\s+/g, ' ').trim(); }
function struct(s) { return norm(s).replace(/\d+/g, '#'); }

async function snap(p) {
  return await p.evaluate(() => {
    const txt = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const skip = (s) => !s || s === '?' || s === '•';
    const uniq = (arr) => [...new Set(arr.filter(Boolean))];
    const q = (sel) => [...document.querySelectorAll(sel)].map(txt);
    return {
      docTitle: document.title,
      menu: uniq(q('.ant-menu-item, .ant-menu-submenu-title, aside .ant-menu-item, .yj-sider .ant-menu-item')),
      headings: uniq(q('h1,h2,h3,h4,h5')),
      cardTitles: uniq(q('.ant-card-head-title')),
      th: uniq(q('thead th')),
      buttons: uniq(q('button, .ant-btn')),
      selects: uniq(q('.ant-select-selection-item, .ant-select-selection-placeholder')),
      segmented: uniq(q('.ant-segmented-item-label, .ant-radio-button-wrapper')),
      tabs: uniq(q('.ant-tabs-tab, .ant-tabs-tab-btn')),
      statLabels: uniq(q('.ant-statistic-title, .ant-descriptions-item-label, .ant-card-meta-title')),
      placeholders: uniq([...document.querySelectorAll('input')].map(e => e.getAttribute('placeholder')).filter(Boolean)),
      text: (document.body.innerText || '').replace(/\s+/g, ' ')
    };
  });
}

async function login(page, base, errs) {
  await page.goto(base + '/yj/login', { waitUntil: 'load', timeout: 60000 });
  await page.waitForTimeout(1400);
  await page.locator('input').nth(0).fill('huangzhenxuan');
  await page.locator('input[type=password]').fill('1qaz0plm');
  await page.locator('button').filter({ hasText: '登' }).first().click();
  await page.waitForURL(/\/yj\/hall/, { timeout: 60000 });
  await page.waitForTimeout(2600);
}

async function run(port, label, doShots) {
  const base = 'http://localhost:' + port;
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ viewport: { width: 1512, height: 980 } });
  const page = await ctx.newPage();
  const rep = { label, port, base, errors: [], http: [], pages: [], menus: [], snap: {}, shots: [] };
  let cur = 'boot';

  page.on('pageerror', e => rep.errors.push({ page: cur, type: 'pageerror', msg: String(e.message || e).slice(0, 400) }));
  page.on('console', m => { if (m.type() === 'error') rep.errors.push({ page: cur, type: 'console.error', msg: m.text().slice(0, 400) }); });
  page.on('response', r => {
    if (r.status() >= 400) rep.http.push({ page: cur, status: r.status(), url: r.url().slice(0, 200) });
  });

  await login(page, base, rep.errors);

  // ---- A1/A2 menus on hall
  cur = 'hall';
  const menu = await page.evaluate(() => [...document.querySelectorAll('.ant-menu-item')].map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean));
  rep.menus = menu;
  if (doShots) {
    const f = SHOT + '/' + (label === 'base' ? 'base-hall-full.png' : 'new-hall-full.png');
    await page.screenshot({ path: f, fullPage: true });
    rep.shots.push(f);
  }

  // ---- A4 every page
  for (const r of PJS) {
    cur = r;
    const before = rep.errors.length;
    try {
      await page.goto(base + '/yj/' + r, { waitUntil: 'load', timeout: 60000 });
      await page.waitForTimeout(r === 'hall' ? 2600 : 3000);
      const info = await page.evaluate(() => ({
        title: document.title,
        h1: [...document.querySelectorAll('h1,h2,.ant-page-header-heading-title')].map(e => (e.innerText || '').trim()).filter(Boolean).slice(0, 4),
        len: (document.body.innerText || '').replace(/\s+/g, ' ').trim().length,
        hasMain: !!document.querySelector('main, .ant-layout-content, .ant-card, table'),
        head: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120)
      }));
      info.route = r; info.url = page.url(); info.errs = rep.errors.length - before;
      rep.pages.push(info);
      if (doShots && (r === 'publish')) {
        const f = SHOT + '/' + (label === 'base' ? 'base-publish-full.png' : 'new-publish-full.png');
        await page.screenshot({ path: f, fullPage: true });
        rep.shots.push(f);
      }
      if (['publish', 'manage', 'audit'].includes(r)) {
        rep.snap[label + ':' + r] = await snap(page);
        // second tab, if any
        const tabs = await page.locator('.ant-tabs-tab-btn, .ant-tabs-tab').count();
        if (tabs > 1) {
          try {
            await page.locator('.ant-tabs-tab-btn, .ant-tabs-tab').nth(1).click({ force: true });
            await page.waitForTimeout(2800);
            rep.snap[label + ':' + r + ':tab2'] = await snap(page);
          } catch (e) { rep.errors.push({ page: r + '/tab2', type: 'clickfail', msg: String(e.message).slice(0, 200) }); }
        }
      }
    } catch (e) {
      rep.pages.push({ route: r, error: String(e.message).slice(0, 300) });
    }
  }

  // ---- A3 /grading 404 (modified only)
  if (label !== 'base') {
    cur = 'grading';
    const before = rep.errors.length;
    await page.goto(base + '/yj/grading', { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(3000);
    const g = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body.innerText || '').replace(/\s+/g, ' ').trim(),
      len: (document.body.innerText || '').replace(/\s+/g, ' ').trim().length
    }));
    g.errs = rep.errors.length - before;
    rep.grading = g;
    if (doShots) {
      const f = SHOT + '/new-grading-404.png';
      await page.screenshot({ path: f, fullPage: true });
      rep.shots.push(f);
    }
  } else {
    cur = 'grading';
    try {
      await page.goto(base + '/yj/grading', { waitUntil: 'load', timeout: 60000 });
      await page.waitForTimeout(3000);
      rep.grading = await page.evaluate(() => ({
        url: location.href, title: document.title,
        text: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        len: (document.body.innerText || '').replace(/\s+/g, ' ').trim().length
      }));
    } catch (e) { rep.grading = { error: String(e.message).slice(0, 200) }; }
  }

  await b.close();
  return rep;
}

function diffArr(a, b) {
  const A = new Set(a || []), B = new Set(b || []);
  return { removed: [...A].filter(x => !B.has(x)), added: [...B].filter(x => !A.has(x)) };
}

(async () => {
  const base = await run(5210, 'base', true);
  const nw = await run(5211, 'new', true);
  const out = { base, new: nw };

  const cmp = { menu: diffArr(base.menus, nw.menus), pages: {}, meta: {} };
  const keys = Object.keys(base.snap).concat(Object.keys(nw.snap));
  for (const k of [...new Set(keys)]) {
    const A = base.snap[k] || {}, B = nw.snap[k] || {};
    const d = { rawDiffs: {}, structDiffs: {} };
    for (const f of ['menu', 'headings', 'cardTitles', 'th', 'buttons', 'selects', 'segmented', 'tabs', 'statLabels', 'placeholders']) {
      const ra = diffArr(A[f], B[f]);
      const sa = diffArr((A[f] || []).map(struct), (B[f] || []).map(struct));
      const onlyRaw = (ra.removed.length || ra.added.length);
      if (onlyRaw) d.rawDiffs[f] = ra;
      if (sa.removed.length || sa.added.length) d.structDiffs[f] = sa;
    }
    const ta = (A.text || '').replace(/\d+/g, '#'), tb = (B.text || '').replace(/\d+/g, '#');
    d.textStructEqual = ta === tb;
    if (!d.textStructEqual) {
      let i = 0; while (i < ta.length && i < tb.length && ta[i] === tb[i]) i++;
      d.textFirstDiff = { at: i, base: ta.slice(Math.max(0, i - 60), i + 120), new: tb.slice(Math.max(0, i - 60), i + 120) };
    }
    cmp.pages[k] = d;
  }
  out.compare = cmp;
  fs.writeFileSync(SHOT + '/report.json', JSON.stringify(out, null, 2), 'utf8');

  // console summary
  const pr = (s) => console.log(s);
  pr('=== MENU ===');
  pr('base(' + base.menus.length + '): ' + base.menus.join(' | '));
  pr('new (' + nw.menus.length + '): ' + nw.menus.join(' | '));
  pr('removed: ' + JSON.stringify(cmp.menu.removed) + ' added: ' + JSON.stringify(cmp.menu.added));
  pr('=== GRADING 404 (new) ===');
  pr(JSON.stringify(nw.grading));
  pr('=== GRADING (base) ===');
  pr(JSON.stringify(base.grading));
  pr('=== PAGES ===');
  for (const r of [['BASE', base], ['NEW', nw]]) {
    pr('--' + r[0]);
    for (const pg of r[1].pages) pr('  ' + (pg.route || '?') + ' | ' + (pg.title || '') + ' | len=' + pg.len + ' | h=' + JSON.stringify(pg.h1) + ' | errs=' + pg.errs + (pg.error ? ' | ERR ' + pg.error : ''));
  }
  pr('=== STRUCT DIFFS ===');
  for (const k of Object.keys(cmp.pages)) {
    const d = cmp.pages[k];
    const s = Object.keys(d.structDiffs), r2 = Object.keys(d.rawDiffs);
    pr(k + ': structDiff=' + (s.length ? JSON.stringify(d.structDiffs) : 'NONE') + ' | rawOnly=' + (r2.length ? JSON.stringify(d.rawDiffs) : 'none') + ' | textStructEqual=' + d.textStructEqual);
  }
  pr('=== ERRORS ===');
  pr('base errors: ' + base.errors.length + ' http>=400: ' + base.http.length);
  pr(JSON.stringify(base.errors.slice(0, 8)));
  pr(JSON.stringify(base.http.slice(0, 8)));
  pr('new errors: ' + nw.errors.length + ' http>=400: ' + nw.http.length);
  pr(JSON.stringify(nw.errors.slice(0, 8)));
  pr(JSON.stringify(nw.http.slice(0, 8)));
  pr('=== SHOTS ===');
  pr([...base.shots, ...nw.shots].join('\n'));
})();

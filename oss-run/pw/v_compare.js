const { chromium } = require('playwright');
const fs = require('fs');
const OUT = 'C:/Users/24243/Desktop/考试项目/output/verify-teacher-service';
const BASE = 'http://localhost:5210/yj';
const NEW  = 'http://localhost:5211/yj';

const snapshot = async (p) => p.evaluate(() => {
  const txt = s => (s || '').replace(/\s+/g, ' ').trim();
  const uniq = a => [...new Set(a.filter(Boolean))];
  return {
    menu: uniq([...document.querySelectorAll('.yj-nav-label')].map(e => txt(e.innerText))),
    h: uniq([...document.querySelectorAll('.yj-page-title, .yj-page-sub, h1, h2')].map(e => txt(e.innerText))).slice(0, 6),
    th: uniq([...document.querySelectorAll('thead th')].map(e => txt(e.innerText))),
    btn: uniq([...document.querySelectorAll('button')].map(e => txt(e.innerText)))
          .filter(t => t && t.length < 14),
    chip: uniq([...document.querySelectorAll('.yj-chip')].map(e => txt(e.innerText).replace(/\d+/g, '').trim())),
    label: uniq([...document.querySelectorAll('.yj-kpi, .yj-stat-card, .yj-stat')].map(e => txt(e.innerText).replace(/[\d.,%]+/g, '#').trim())).slice(0, 10),
    tabs: uniq([...document.querySelectorAll('.ant-tabs-tab')].map(e => txt(e.innerText)))
  };
});

const SESS = JSON.parse(fs.readFileSync(OUT + '/_session.json', 'utf8'));
const login = async (p, base) => {
  await p.goto(base + '/login', { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(800);
  await p.evaluate(s => {
    sessionStorage.setItem('yj_access', s.access);
    sessionStorage.setItem('yj_user', s.user);
  }, SESS);
  await p.goto(base + '/hall', { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(2600);
};

(async () => {
  const b = await chromium.launch({ headless: true });
  const mk = async () => {
    const c = await b.newContext({ viewport: { width: 1512, height: 980 } });
    const p = await c.newPage();
    const errs = [];
    p.on('pageerror', e => errs.push('pageerror: ' + e.message.slice(0, 160)));
    p.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 160)); });
    p.on('response', r => { const u = r.url(); if (r.status() >= 400 && !/401|403/.test(String(r.status()))) errs.push(r.status() + ' ' + u.slice(-80)); });
    return { c, p, errs };
  };

  const A = await mk(); await login(A.p, BASE);
  const B = await mk(); await login(B.p, NEW);

  // 1) 菜单
  const menuA = (await snapshot(A.p)).menu;
  const menuB = (await snapshot(B.p)).menu;
  console.log('BASE MENU(' + menuA.length + '):', menuA.join(' | '));
  console.log('NEW  MENU(' + menuB.length + '):', menuB.join(' | '));
  console.log('DIFF 仅基线有:', menuA.filter(x => !menuB.includes(x)).join(',') || '(无)');
  console.log('DIFF 仅新有:', menuB.filter(x => !menuA.includes(x)).join(',') || '(无)');

  // 2) /grading 404
  await B.p.goto(NEW + '/grading', { waitUntil: 'load', timeout: 60000 });
  await B.p.waitForTimeout(2500);
  console.log('NEW /grading url =', B.p.url());
  const gtxt = (await B.p.locator('body').innerText()).replace(/\s+/g, ' ');
  console.log('NEW /grading 文案 =', gtxt.slice(gtxt.indexOf('阅卷') >= 0 ? 0 : 0, 260));
  console.log('NEW /grading 是否 404 =', /页面不存在|已被移除|404/.test(gtxt));
  await B.p.screenshot({ path: OUT + '/grading-404-new.png' });

  // 3) 管理员三页结构对比
  for (const r of ['publish', 'manage', 'audit']) {
    await A.p.goto(BASE + '/' + r, { waitUntil: 'load', timeout: 60000 }); await A.p.waitForTimeout(2600);
    await B.p.goto(NEW + '/' + r, { waitUntil: 'load', timeout: 60000 }); await B.p.waitForTimeout(2600);
    const a = await snapshot(A.p), n = await snapshot(B.p);
    const cmp = (k) => {
      const onlyA = a[k].filter(x => !n[k].includes(x));
      const onlyB = n[k].filter(x => !a[k].includes(x));
      console.log(`  [${r}/${k}] A=${a[k].length} B=${n[k].length} 仅A:${JSON.stringify(onlyA)} 仅B:${JSON.stringify(onlyB)}`);
    };
    console.log('== ' + r + ' ==');
    console.log('  A标题:' + JSON.stringify(a.h) + ' B标题:' + JSON.stringify(n.h));
    cmp('th'); cmp('btn'); cmp('chip'); cmp('label'); cmp('tabs');
  }

  // 4) 全页面渲染
  const pages = ['hall','wrong','admission','workbench','ai-bank','doclib','publish','manage','audit'];
  console.log('== NEW 逐页渲染 ==');
  for (const r of pages) {
    const before = B.errs.length;
    await B.p.goto(NEW + '/' + r, { waitUntil: 'load', timeout: 60000 });
    await B.p.waitForTimeout(2500);
    const t = (await B.p.locator('body').innerText()).replace(/\s+/g, ' ');
    const title = (await B.p.locator('.yj-page-title, h1').first().innerText().catch(() => '?')) || '?';
    console.log(`  /${r} 标题=${title.replace(/\s+/g,' ').slice(0,22)} bodyLen=${t.length} 新报错=${B.errs.length - before}`);
  }

  // 5) 截图
  await B.p.goto(NEW + '/hall', { waitUntil: 'load' }); await B.p.waitForTimeout(2200);
  await B.p.screenshot({ path: OUT + '/new-hall-menu.png', fullPage: true });
  await B.p.goto(NEW + '/publish', { waitUntil: 'load' }); await B.p.waitForTimeout(2400);
  await B.p.screenshot({ path: OUT + '/new-publish.png', fullPage: true });
  await A.p.goto(BASE + '/publish', { waitUntil: 'load' }); await A.p.waitForTimeout(2400);
  await A.p.screenshot({ path: OUT + '/base-publish.png', fullPage: true });

  console.log('== 报错汇总 ==');
  console.log('BASE errs(' + A.errs.length + '):', A.errs.slice(0, 4).join(' || ') || '(无)');
  console.log('NEW  errs(' + B.errs.length + '):', B.errs.slice(0, 6).join(' || ') || '(无)');
  await b.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });

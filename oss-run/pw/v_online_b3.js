/**
 * 三批移动端上线验收（只读，不产生任何写操作）
 * 目标：8.134.60.240 —— 确认新 dist 生效、各移动页可用、桌面端未被破坏。
 */
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = 'http://8.134.60.240';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/release-20261213-1633';
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
const errors = [];
const badAssets = [];

function ck(cond, name, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

async function login(ctx) {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
  p.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  p.on('response', (r) => {
    const u = r.url();
    if (r.status() >= 400 && /\/assets\//.test(u)) badAssets.push(r.status() + ' ' + u);
  });
  await p.goto(BASE + '/yj/login', { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(900);
  await p.locator('input').first().fill('admin');
  await p.locator('input[type=password]').fill('123456');
  await p.locator('button').filter({ hasText: '登' }).first().click();
  await p.waitForURL((u) => !/\/login/.test(u.toString()), { timeout: 60000 });
  await p.waitForTimeout(1800);
  return p;
}

async function go(p, route, wait = 2200) {
  await p.goto(BASE + '/yj/' + route, { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(wait);
}

async function shot(p, name) {
  await p.screenshot({ path: OUT + '/' + name + '.png', fullPage: false });
}

(async () => {
  const browser = await chromium.launch({ headless: true });

  /* ---------- 0. 版本与资源 ---------- */
  const probe = await browser.newPage();
  const resp = await probe.goto(BASE + '/yj/login', { waitUntil: 'load' });
  const html = await resp.text();
  ck(/index-BVt5f0es\.js/.test(html), '公网 index.html 已指向新包 index-BVt5f0es.js');
  ck(/index-2a53Mx-C\.css/.test(html), '公网 index.html 已指向新样式 index-2a53Mx-C.css');
  const r1 = await probe.goto(BASE + '/assets/index-BVt5f0es.js');
  ck(r1.status() === 200, '新 JS 可访问', r1.status());
  const r2 = await probe.goto(BASE + '/assets/index-BBFVmThR.js');
  ck(r2.status() === 200, '上一版 JS 仍保留（老页面缓存兼容）', r2.status());
  await probe.close();

  /* ---------- 1. 移动端 390 ---------- */
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true
  });
  const p = await login(mctx);

  await go(p, 'doclib');
  ck((await p.locator('.m-unsupported').count()) === 0, '文档库：不再走电脑端兜底');
  ck((await p.locator('.m-sc-title h2').innerText()).includes('文档库'), '文档库：标题正确');
  ck((await p.locator('.m-dl-tabs .m-chip').count()) >= 2, '文档库：两个页签');
  const dlCard = await p.locator('.m-ai-card, .m-dl-card').count();
  ck(dlCard > 0, '文档库：题目卡已渲染', 'count=' + dlCard);
  await shot(p, 'online-01-文档库');

  await go(p, 'workbench');
  ck((await p.locator('.m-unsupported').count()) === 0, '命题工作台：不再走电脑端兜底');
  ck((await p.locator('.m-wb-step').count()) === 3, '命题工作台：三步胶囊');
  ck((await p.locator('.m-wb-course').count()) > 0, '命题工作台：课程卡已渲染');
  await shot(p, 'online-02-命题工作台');

  await go(p, 'ai-bank');
  ck((await p.locator('.m-unsupported').count()) === 0, 'AI 题库：移动页生效');
  ck((await p.locator('.m-sc-stats .m-sc-stat').count()) >= 4, 'AI 题库：四格统计');
  await shot(p, 'online-03-AI题库');

  await go(p, 'publish');
  ck((await p.locator('.m-unsupported').count()) === 0, '考试发布：移动页生效');
  ck((await p.locator('.m-chips .m-chip').count()) >= 2, '考试发布：页签 chips');
  await shot(p, 'online-04-考试发布');

  await go(p, 'manage');
  ck((await p.locator('.m-unsupported').count()) === 0, '考试管理：移动页生效');
  ck((await p.locator('.m-mg-card').count()) > 0, '考试管理：考试卡已渲染');
  await shot(p, 'online-05-考试管理');

  await go(p, 'scores');
  ck((await p.locator('.m-unsupported').count()) === 0, '成绩中心：移动页生效');
  await shot(p, 'online-06-成绩中心');

  const tabs = await p.locator('.m-tabbar a, .m-tabs a, .m-tab').count();
  ck(tabs > 0, '底部导航存在', 'count=' + tabs);

  /* ---------- 2. 桌面端 1440 ---------- */
  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const d = await login(dctx);
  await go(d, 'doclib', 2600);
  ck((await d.locator('.m-unsupported').count()) === 0, '桌面 /doclib 正常');
  ck((await d.locator('.ant-tree').count()) > 0, '桌面 /doclib 仍是分类树');
  ck((await d.locator('.m-dl-tabs').count()) === 0, '桌面 /doclib 未渲染移动版');
  await shot(d, 'online-07-桌面文档库');

  await go(d, 'workbench', 2600);
  ck((await d.locator('.m-wb-step').count()) === 0, '桌面 /workbench 未渲染移动版');
  ck((await d.locator('.yj-steps').count()) > 0, '桌面 /workbench 仍是步骤条');
  await shot(d, 'online-08-桌面命题工作台');

  const menu = await d.locator('.yj-side a[href]').count();
  const labels = (await d.locator('.yj-side a[href]').allInnerTexts()).map((s) => s.trim());
  ck(menu >= 11, '桌面侧栏菜单项未减少', 'count=' + menu);
  ck(labels.includes('AI 命题工作台') && labels.includes('文档库') && labels.includes('考试发布'), '侧栏关键入口齐全', labels.join('/'));

  await browser.close();

  console.log('\n==== 结果 ====', 'PASS', pass, 'FAIL', fail);
  console.log('JS/资源错误:', errors.length, errors.slice(0, 6));
  console.log('资源 4xx/5xx:', badAssets.length, badAssets.slice(0, 6));
  process.exit(fail === 0 && errors.length === 0 && badAssets.length === 0 ? 0 : 1);
})();

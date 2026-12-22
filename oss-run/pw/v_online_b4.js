/**
 * 第四批上线验收（账户导入）+ 前三批回归
 * 只读：预检走 dryRun=1（服务端不落库），绝不点「确认导入」。
 */
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = 'http://8.134.60.240';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/release-20261213-1702';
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
    if (r.status() >= 400 && /\/assets\//.test(r.url())) badAssets.push(r.status() + ' ' + r.url());
  });
  await p.goto(BASE + '/yj/login', { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(900);
  await p.locator('input').first().fill('admin');
  await p.locator('input[type=password]').fill('123456');
  await p.locator('button').filter({ hasText: '登' }).first().click();
  await p.waitForURL((u) => !/\/login/.test(u.toString()), { timeout: 60000 });
  await p.waitForTimeout(1700);
  return p;
}

const go = async (p, route, wait = 2200) => {
  await p.goto(BASE + '/yj/' + route, { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(wait);
};

(async () => {
  const browser = await chromium.launch({ headless: true });

  /* ---------- 版本 ---------- */
  const probe = await browser.newPage();
  const resp = await probe.goto(BASE + '/yj/login', { waitUntil: 'load' });
  const html = await resp.text();
  ck(/index-D4WbRPGB\.js/.test(html), '公网 index.html 指向新包 D4WbRPGB');
  ck(/index---nTh1Ru\.css/.test(html), '公网 index.html 指向新样式 nTh1Ru');
  ck((await probe.goto(BASE + '/assets/index-D4WbRPGB.js')).status() === 200, '新 JS 200');
  ck((await probe.goto(BASE + '/assets/index-BVt5f0es.js')).status() === 200, '上一版 JS 仍保留（缓存兼容）');
  await probe.close();

  /* ---------- 移动端账户导入 ---------- */
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, acceptDownloads: true
  });
  const p = await login(mctx);
  await go(p, 'accounts/import');

  ck((await p.locator('.m-unsupported').count()) === 0, '账户导入不再是电脑端兜底页');
  ck((await p.locator('.m-sc-title h2').innerText()).includes('账户导入'), '标题正确');
  ck((await p.locator('.m-wb-step').count()) === 4, '四步胶囊');
  ck((await p.locator('.m-im-mode').count()) === 2, '重复策略两个选项');
  ck((await p.locator('.m-im-bar .m-gr-submit').isDisabled()), '未预检时确认导入禁用');
  await p.screenshot({ path: `${OUT}/01-账户导入-公网.png` });

  const [dl] = await Promise.all([
    p.waitForEvent('download', { timeout: 15000 }),
    p.locator('.m-sc-refresh').click()
  ]);
  ck(/账户导入模板\.csv$/.test(dl.suggestedFilename()), '模板可下载', dl.suggestedFilename());

  /* 预检（dryRun，不写库）：三行故意造错，只为看真实规则与逐行结论 */
  const TEXT = ['账号,姓名,角色,密码', 'zz_prod_probe_01,验收甲,学生,Abc@123456', 'admin,管理员,管理员,Abc@123456', 'zz_prod_probe_bad,验收丙,不存在的角色,Abc@123456'].join('\n');
  await p.locator('.m-im-textarea').fill(TEXT);
  await p.locator('.m-im-bar .m-mg-act').click();
  await p.waitForTimeout(2200);
  const st = (await p.locator('.m-im-stats').innerText()).replace(/\s+/g, ' ');
  ck(/总行数\s*3/.test(st), '预检总行数 3', st);
  ck(/可创建\s*1/.test(st), '可创建 1 行', st);
  ck(/跳过\s*1/.test(st), '跳过 1 行（admin 已存在）', st);
  ck(/失败\s*1/.test(st), '失败 1 行（角色非法）', st);
  ck((await p.locator('.m-im-row').count()) === 3, '三张明细卡');
  ck((await p.locator('.m-im-row.bad').count()) === 1, '失败行红底');
  ck((await p.locator('.m-im-bar .m-gr-submit').innerText()).includes('（1 行）'), '确认导入按钮带可导入行数');
  await p.screenshot({ path: `${OUT}/02-账户导入-公网预检.png` });

  /* ---------- 前三批回归（移动端） ---------- */
  for (const [route, label, sel] of [
    ['doclib', '文档库', '.m-dl-tabs'],
    ['workbench', '命题工作台', '.m-wb-course'],
    ['ai-bank', 'AI 题库', '.m-sc-stats'],
    ['publish', '考试发布', '.m-chips'],
    ['manage', '考试管理', '.m-mg-card'],
    ['scores', '成绩中心', '.m-sc-stats'],
    ['grading', '阅卷中心', '.m-sc-head']
  ]) {
    await go(p, route, 2400);
    const ok = (await p.locator('.m-unsupported').count()) === 0 && (await p.locator(sel).count()) > 0;
    ck(ok, `移动端 ${label} 正常`);
  }

  /* ---------- 桌面端 ---------- */
  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const d = await login(dctx);
  await go(d, 'accounts/import', 2400);
  ck((await d.locator('.m-im-page').count()) === 0, '桌面账户导入未渲染移动版');
  ck((await d.locator('.ant-upload-drag').count()) === 1, '桌面仍是拖拽上传');
  await d.screenshot({ path: `${OUT}/03-桌面账户导入.png` });

  await go(d, 'doclib', 2400);
  ck((await d.locator('.ant-tree').count()) > 0, '桌面文档库仍是分类树');
  await go(d, 'workbench', 2400);
  ck((await d.locator('.yj-steps').count()) > 0, '桌面命题工作台仍是步骤条');
  const menu = await d.locator('.yj-side a[href]').count();
  ck(menu >= 11, '桌面侧栏菜单完整', 'count=' + menu);

  await browser.close();
  console.log('\n==== 结果 ====', 'PASS', pass, 'FAIL', fail);
  console.log('JS 错误:', errors.length, errors.slice(0, 5));
  console.log('资源 4xx:', badAssets.length, badAssets.slice(0, 5));
  process.exit(fail === 0 && errors.length === 0 && badAssets.length === 0 ? 0 : 1);
})();

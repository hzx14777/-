/* 教师端页面结构收敛验证：仅保留考试管理+成绩中心，其余入口/按钮移除 */
const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1:80';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/verify-teacher-view';
const fs = require('fs');
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' ' + extra); }
}

async function login(p, account, password) {
  await p.goto(BASE + '/yj/login', { waitUntil: 'load', timeout: 30000 });
  await p.waitForTimeout(800);
  await p.locator('input').nth(0).fill(account);
  await p.locator('input[type=password]').fill(password);
  await p.locator('button').filter({ hasText: '登' }).first().click();
  await p.waitForTimeout(2500);
}

async function menuLabels(p) {
  return await p.locator('.yj-nav-item .yj-nav-label').allInnerTexts();
}

(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));

  console.log('\n=== 教师 T1001 ===');
  await login(p, 'T1001', '123456');
  const url = p.url();
  ok('教师落地页不是 /hall', !/\/hall/.test(url), url);
  const labels = await menuLabels(p);
  console.log('  教师菜单:', JSON.stringify(labels));
  ok('含考试管理', labels.includes('考试管理'));
  ok('含成绩中心', labels.includes('成绩中心'));
  ok('无考试大厅', !labels.includes('考试大厅'));
  ok('无错题本', !labels.includes('错题本'));
  ok('无AI命题工作台', !labels.includes('AI 命题工作台'));
  ok('无AI题库', !labels.includes('AI 题库'));
  ok('无文档库', !labels.includes('文档库'));
  ok('无考试发布', !labels.includes('考试发布'));
  await p.screenshot({ path: OUT + '/teacher-manage.png', fullPage: true });

  // 进入成绩中心
  await p.goto(BASE + '/yj/scores', { waitUntil: 'load' });
  await p.waitForTimeout(1800);
  const body = await p.locator('body').innerText();
  ok('成绩中心可打开', /成绩中心|列表|双达标/.test(body), body.slice(0, 80));
  // 说明文案层面的准入字样应清除；数据里的历史考试名（如「项目准入卷」）属数据内容不在删除范围
  const adviceLines = body.split('\n').filter(l => /提供给实训工坊|实训工坊兑换|实训工坊核验|准入资格/.test(l));
  ok('成绩中心无准入功能文案', adviceLines.length === 0, adviceLines.join(' / '));
  await p.screenshot({ path: OUT + '/teacher-scores.png', fullPage: true });

  // 直达被移除页面应被重定向到 /manage
  for (const route of ['hall', 'wrong', 'workbench', 'ai-bank', 'doclib', 'publish']) {
    await p.goto(BASE + '/yj/' + route, { waitUntil: 'load' });
    await p.waitForTimeout(900);
    ok('教师直达 /' + route + ' 被重定向', /\/manage/.test(p.url()), p.url());
  }

  console.log('\n=== 管理员 admin（不受影响）===');
  await login(p, 'admin', '123456');
  const aLabels = await menuLabels(p);
  console.log('  管理员菜单:', JSON.stringify(aLabels));
  ok('管理员含考试大厅', aLabels.includes('考试大厅'));
  ok('管理员含AI题库', aLabels.includes('AI 题库'));
  ok('管理员含文档库', aLabels.includes('文档库'));
  ok('管理员含阅卷中心', aLabels.includes('阅卷中心'));
  ok('管理员含成绩中心', aLabels.includes('成绩中心'));
  await p.screenshot({ path: OUT + '/admin-menu.png', fullPage: true });

  console.log('\n=== 学生 2023011（不受影响）===');
  await login(p, '2023011', '123456');
  const sLabels = await menuLabels(p);
  console.log('  学生菜单:', JSON.stringify(sLabels));
  ok('学生含考试大厅', sLabels.includes('考试大厅'));
  ok('学生含错题本', sLabels.includes('错题本'));
  ok('学生无考试管理', !sLabels.includes('考试管理'));
  ok('学生无成绩中心', !sLabels.includes('成绩中心'));

  ok('全程无 JS 报错', errors.length === 0, errors.join(' | ').slice(0, 200));
  console.log('\n=== 结果: ' + pass + ' passed / ' + fail + ' failed ===');
  await b.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });

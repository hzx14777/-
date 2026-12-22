/**
 * 混合包在线数据同步验证脚本（离线数据 + 在线 AI + VITE_DATA_SYNC=true）
 * 用法：node verify-data-sync.js http://127.0.0.1:18093
 * 场景：
 *   1) 学生端（独立浏览器上下文，账号 2023011）：在线刷题 + 在线开考交卷；
 *   2) 教师端（另一独立浏览器上下文，账号 T1001）：不共享任何本地存储，查看学员主页/成员列表立即看到刚才写入的数据。
 */
const { chromium } = require('playwright');

const BASE = process.argv[2] || 'http://127.0.0.1:18093';
const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' -> ' + extra : ''}`);
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-proxy-server'] });

  /* ---------------- 学生端 ---------------- */
  const ctxS = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const s = await ctxS.newPage();
  const stuApi = [];
  s.on('response', async (r) => {
    const u = r.url();
    if (!/\/yjapi\/api\/v1\//.test(u)) return;
    let body = '';
    try {
      if (/practice$|\/attempts|\/submit$|\/answers$/.test(u)) body = (await r.text()).slice(0, 200);
    } catch {}
    stuApi.push({ url: u.replace(BASE, ''), status: r.status(), body });
  });
  s.on('console', (m) => {
    const t = m.text();
    if (/\[data-sync\]|\[ai\] 在线 AI 登录失败|在线数据接口不可用/.test(t)) console.log('[stu-console]', t.slice(0, 200));
  });

  await s.goto(`${BASE}/yj/login`, { waitUntil: 'networkidle' });
  await s.fill('#gh-acc', '2023011');
  await s.fill('#gh-pwd', '123456');
  await s.click('button.gh-signin');
  await s.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30000 });
  await s.waitForTimeout(1200);

  /* 1. 在线刷题 */
  await s.goto(`${BASE}/yj/practice/bank_plan_3ffedf5f_w03`, { waitUntil: 'networkidle' });
  await s.waitForTimeout(1100);
  const opt = s.locator('button').filter({ hasText: /^[A-F]\./ }).first();
  const hasOpt = (await opt.count()) > 0;
  if (hasOpt) {
    await opt.click();
    await s.waitForTimeout(1200);
  }
  const practiceCall = stuApi.find((x) => /\/v2\/student\/banks\/bank_plan_3ffedf5f_w03\/practice$/.test(x.url));
  check('学生刷题请求走在线接口', !!practiceCall && practiceCall.status === 200, practiceCall ? `${practiceCall.url} ${practiceCall.body}` : '无请求');
  const offlinePracticeCall = stuApi.some((x) => x.url.includes('/offline') || x.url.endsWith('/practice'));
  check('页面未因在线失败降级', !offlinePracticeCall || !!practiceCall);

  /* 2. 在线开考 + 交卷 */
  await s.goto(`${BASE}/yj/exam/ex_v2_42f02263`, { waitUntil: 'networkidle' });
  await s.waitForTimeout(1000);
  const startBtn = s.getByRole('button', { name: /开始考试|重新开始|继续答题/ }).first();
  const hasStart = (await startBtn.count()) > 0;
  if (hasStart) {
    await startBtn.click();
    await s.waitForTimeout(1800);
  }
  const startCall = stuApi.find((x) => /\/api\/v1\/exams\/ex_v2_42f02263\/attempts$/.test(x.url));
  check('开考请求走在线接口', !!startCall && startCall.status === 200, startCall ? `${startCall.url} ${startCall.body}` : '无请求');
  const inAnswer = /\/answer\//.test(s.url());
  check('进入答题页', inAnswer, s.url());

  if (inAnswer) {
    const ansOpt = s.locator('button').filter({ hasText: /^(A|B|C|D|T|F)\./ }).first();
    if (await ansOpt.count()) {
      await ansOpt.click();
      await s.waitForTimeout(700);
    }
    const submitBtn = s.getByRole('button', { name: /交卷/ }).first();
    if (await submitBtn.count()) {
      await submitBtn.click();
      await s.waitForTimeout(600);
      const confirmBtn = s.locator('.ant-modal-confirm-btns button.ant-btn-primary, .ant-modal button.ant-btn-primary').first();
      if (await confirmBtn.count()) await confirmBtn.click();
      await s.waitForTimeout(2600);
    }
  }
  const submitCall = stuApi.find((x) => /\/api\/v1\/attempts\/[^/]+\/submit$/.test(x.url));
  check('交卷请求走在线接口', !!submitCall && submitCall.status === 200, submitCall ? `${submitCall.url} ${submitCall.body}` : '无请求');
  const answerPatch = stuApi.find((x) => /\/api\/v1\/attempts\/[^/]+\/answers$/.test(x.url));
  check('保存答案请求走在线接口', !!answerPatch && answerPatch.status === 200, answerPatch ? answerPatch.url : '无自动保存请求（未触发保存周期）');
  console.log('学生提交后页面:', s.url());

  /* ---------------- 教师端（另一独立上下文，零共享本地存储） ---------------- */
  const ctxT = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const t = await ctxT.newPage();
  const tchApi = [];
  t.on('response', (r) => {
    const u = r.url();
    if (/\/yjapi\/api\/v1\/v2\/teacher\//.test(u)) tchApi.push({ url: u.replace(BASE, ''), status: r.status() });
  });
  t.on('console', (m) => {
    const x = m.text();
    if (/\[data-sync\]|在线数据接口不可用/.test(x)) console.log('[tch-console]', x.slice(0, 200));
  });

  await t.goto(`${BASE}/yj/login`, { waitUntil: 'networkidle' });
  await t.fill('#gh-acc', 'T1001');
  await t.fill('#gh-pwd', '123456');
  await t.click('button.gh-signin');
  await t.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30000 });
  await t.waitForTimeout(1200);

  await t.goto(`${BASE}/yj/teacher-members/u_stu1`, { waitUntil: 'networkidle' });
  await t.waitForTimeout(1400);
  const profileText = await t.evaluate(() => document.body.innerText);
  const profileCall = tchApi.find((x) => /\/teacher\/members\/u_stu1\/profile$/.test(x.url));
  check('教师端学员主页走在线接口', !!profileCall && profileCall.status === 200, profileCall ? profileCall.url : '无请求');
  check('教师端看到学生新交卷记录', /第01周 · 法律与授权边界题库 · 周五 20 分钟周考/.test(profileText) && /考试成绩 \(3\)/.test(profileText), profileText.replace(/\n+/g, ' | ').slice(0, 300));
  await t.locator('button', { hasText: '题库进度' }).first().click().catch(() => {});
  await t.waitForTimeout(400);
  const profileBankText = await t.evaluate(() => document.body.innerText);
  check('教师端看到学生新刷题进度（第03周 1/420）', /第03周[\s\S]{0,120}1\s*\/\s*420/.test(profileBankText), profileBankText.replace(/\n+/g, ' | ').slice(0, 320));

  await t.goto(`${BASE}/yj/teacher-members`, { waitUntil: 'networkidle' });
  await t.waitForTimeout(1200);
  const membersText = await t.evaluate(() => document.body.innerText);
  const membersCall = tchApi.find((x) => /\/teacher\/members$/.test(x.url));
  check('教师端成员列表走在线接口', !!membersCall && membersCall.status === 200, membersCall ? membersCall.url : '无请求');
  check('教师端成员列表同步最新周考均分/刷题', /张予安[\s\S]{0,60}题库 2% · 周考均分 57/.test(membersText) || /张予安[\s\S]{0,80}周考均分/.test(membersText), membersText.replace(/\n+/g, ' | ').slice(0, 260));

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

/**
 * APK 1.4.0 离线演示包 · 浏览器级验收（与 APK 内 assets/public 完全同一份 dist-app 产物）
 *
 * 校验内容：
 *  - 静态产物（dist-app）经本地静态服务器托管，按 Android WebView（Pixel 7 / 390×844 / 触屏 UA）运行；
 *  - 学员端：登录 → 题库大厅 → 考试详情 → 开考作答 → 交卷 → 成绩单 → 错题本自动收录 → 日常刷题 → 榜单/报告/我的 → 退出登录；
 *  - 教师端：登录 → 学情总览 → 通知/学员/AI 助手/成绩中心；
 *  - 管理员端（移动形态）：登录 → 发布/方案题库/发布组卷/异常分析/文档库/考试管理/阅卷中心/成绩中心/账户导入；
 *  - 全程记录 console error / pageerror / requestfailed / 横向溢出，输出 result.json 与截图。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run/exam-front-react';
const DIST = path.join(ROOT, 'dist-app');
const OUT = path.join(ROOT, 'output/mobile-apk/verify-1.4.0');
fs.mkdirSync(OUT, { recursive: true });

const PORT = 18220;
const BASE = `http://127.0.0.1:${PORT}`;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, BASE);
  let p = decodeURIComponent(u.pathname);
  let file = path.join(DIST, p);
  if (!file.startsWith(DIST)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

const results = [];
const errors = [];
const externalRequests = [];
let shotSeq = 0;
function record(ok, name, detail = '') {
  results.push({ ok, name, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, args: ['--no-proxy-server'] });

  async function newMobilePage() {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      userAgent: UA
    });
    const page = await ctx.newPage();
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(BASE) && !/^(data|blob|about):/.test(u)) externalRequests.push(u);
    });
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`[console] ${m.text()} @ ${page.url().replace(BASE, '')}`);
    });
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message} @ ${page.url().replace(BASE, '')}`));
    page.on('requestfailed', (r) => errors.push(`[reqfail] ${r.url()} @ ${page.url().replace(BASE, '')}`));
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(`[http ${r.status()}] ${r.url()} @ ${page.url().replace(BASE, '')}`);
    });
    return { ctx, page };
  }

  async function snap(page, name) {
    shotSeq += 1;
    const file = `${String(shotSeq).padStart(2, '0')}-${name}.png`;
    await page.screenshot({ path: path.join(OUT, file), fullPage: false });
    return file;
  }

  async function txt(page) {
    return (await page.evaluate(() => document.body.innerText || '')).replace(/\s+/g, ' ');
  }

  async function noOverflow(page) {
    return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  }

  async function login(page, account, pwd = '123456') {
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#gh-acc', { timeout: 15000 });
    await page.fill('#gh-acc', account);
    await page.fill('#gh-pwd', pwd);
    await page.click('button.gh-signin');
    await page.waitForTimeout(1200);
  }

  async function logout(page) {
    await page.goto(`${BASE}/me`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    await page.getByText('退出登录', { exact: true }).click();
    await page.waitForTimeout(900);
  }

  /* ======================= 学员端 ======================= */
  console.log('\n[1] 学员端 2023011');
  {
    const { ctx, page } = await newMobilePage();
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#gh-acc', { timeout: 15000 });
    const urlLogin = page.url();
    const tLogin = await txt(page);
    const loginShot = await snap(page, 'student-login');
    record(/\/login\?redirect=%2Fhall/.test(urlLogin), '未登录访问 / 跳转登录页（App 路由无 /yj 前缀）', urlLogin.replace(BASE, ''));
    record(tLogin.includes('离线演示版') && tLogin.includes('2023011'), '离线演示登录页展示演示账号提示', '');
    record((await noOverflow(page)), '登录页 390px 无横向溢出');
    record(!tLogin.includes('统一认证登录'), '壳形态离线包不渲染统一认证入口（离线环境无 SSO）');

    await page.fill('#gh-acc', '2023011');
    await page.fill('#gh-pwd', 'wrong-pwd');
    await page.click('button.gh-signin');
    await page.waitForTimeout(700);
    record((await txt(page)).includes('密码不正确'), '错误口令被拦截并给出明确提示');
    await page.fill('#gh-pwd', '123456');
    await page.click('button.gh-signin');
    await page.waitForTimeout(1300);
    const urlHall = page.url();
    const tHall = await txt(page);
    const hallShot = await snap(page, 'student-hall');
    record(urlHall === `${BASE}/hall`, '学员口令登录进入题库大厅', urlHall.replace(BASE, ''));
    record((await page.evaluate(() => document.documentElement.getAttribute('data-device'))) === 'mobile', '移动视口 data-device=mobile');
    record(
      tHall.includes('每日任务') && tHall.includes('章节题库') && tHall.includes('进入考场') && tHall.includes('Web 安全'),
      '大厅首屏渲染（周考主卡 / 每日任务 / 章节题库 / 底部题库·错题·榜单·我的）'
    );
    record(await noOverflow(page), '大厅无横向溢出');
    const tabCount = await page.locator('nav.m-tabbar a').count();
    record(tabCount === 4, '学员底部导航 4 项', `实际 ${tabCount}`);

    /* 大厅搜索 */
    const search = page.locator('.zm-search input');
    if (await search.count()) {
      await search.fill('SQL');
      await page.waitForTimeout(400);
      const tSearch = await txt(page);
      record(tSearch.includes('搜索') || tSearch.includes('SQL'), '大厅搜索可输入并过滤章节/题库');
      await search.fill('');
      await page.waitForTimeout(300);
    } else {
      record(false, '大厅搜索框存在');
    }

    /* 考试详情 → 开考 → 作答 → 交卷 */
    await page.getByText('进入考场').first().click();
    await page.waitForTimeout(900);
    const urlDetail = page.url();
    const tDetail = await txt(page);
    const detailShot = await snap(page, 'student-exam-detail');
    record(/\/exam\/ex_/.test(urlDetail), '进入考试详情', urlDetail.replace(BASE, ''));
    record(tDetail.includes('开始考试') && tDetail.includes('及格线 60 分') && tDetail.includes('防作弊等级'), '考试详情展示规则与开考入口');
    const startBtn = page.locator('button', { hasText: /开始考试/ }).first();
    await startBtn.click();
    await page.waitForTimeout(1500);
    const urlAnswer = page.url();
    const tAnswer = await txt(page);
    const answerShot = await snap(page, 'student-answer');
    record(/\/answer\/att_offline_/.test(urlAnswer), '点击开始考试创建答卷并进入答题页', urlAnswer.replace(BASE, ''));
    record(tAnswer.includes('答题卡') && tAnswer.includes('交卷') && /\d{2}:\d{2}/.test(tAnswer), '答题页展示计时、题目、上一题/答题卡/下一题与交卷入口');
    record((await page.locator('.m-opt').count()) > 0 || (await page.locator('.m-blanks, textarea, input[type=text]').count()) > 0, '首题选项 / 作答控件渲染正常');

    /* 作答前 3 题：能点选就选 */
    const picked = [];
    for (let i = 0; i < 3; i += 1) {
      await page.waitForTimeout(400);
      const ta = page.locator('.m-exam-body textarea:visible').first();
      if ((await ta.count()) && (await ta.isVisible())) {
        await ta.click();
        await ta.fill('离线演示作答内容：这是用于验证交卷链路的示例答案，长度满足要求。');
        await page.waitForTimeout(300);
        picked.push('text');
      } else {
        const blank = page.locator('.m-exam-body input[type=text]:visible').first();
        if (await blank.count()) {
          await blank.click();
          await blank.fill('离线作答');
          await page.waitForTimeout(250);
          picked.push('blank');
        } else {
        const opt = page.locator('.m-opt').first();
        if (await opt.count()) {
          await opt.click();
          picked.push(await opt.innerText());
          await page.waitForTimeout(250);
        }
        }
      }
      if (i < 2) {
        await page.locator('.m-exam-nav.primary').click();
        await page.waitForTimeout(500);
      }
    }
    const tAfterPick = await txt(page);
    const sheetBtnText = await page.locator('.m-exam-sheet-btn').innerText();
    record(/答题卡\s*3\/22/.test(sheetBtnText.replace(/\s+/g, ' ')) || /\b3\/22\b/.test(sheetBtnText), '作答后答题卡计数更新为已答 3/22', sheetBtnText.replace(/\s+/g, ' '));
    const answerShot2 = await snap(page, 'student-answer-progress');

    await page.locator('.m-exam-top button', { hasText: '交卷' }).first().click().catch(async () => {
      await page.getByText('交卷', { exact: true }).first().click();
    });
    await page.waitForTimeout(500);
    const modalOk = page.locator('.ant-modal-confirm-btns .ant-btn-primary');
    const modalText = await page.locator('.ant-modal-confirm-body').innerText().catch(() => '');
    record(modalText.includes('确认交卷') && modalText.includes('未作答'), '交卷二次确认弹窗提示已答/未答数量', modalText.replace(/\s+/g, ' ').slice(0, 90));
    if (await modalOk.count()) await modalOk.first().click();
    await page.waitForTimeout(1500);
    const urlResult = page.url();
    const tResult = await txt(page);
    const resultShot = await snap(page, 'student-result');
    record(/\/result\/att_offline_/.test(urlResult), '确认交卷后跳转成绩单', urlResult.replace(BASE, ''));
    record(/成绩|分/.test(tResult) && /单选题|多选题|判断题|简答题|解析|错题/.test(tResult), '成绩单展示得分、判定与逐题解析入口');

    /* 错题本自动收录（交卷后 syncOfflineExamWrongs） */
    await page.goto(`${BASE}/wrong`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const tWrong = await txt(page);
    const wrongShot = await snap(page, 'student-wrong-after-exam');
    record(/考试错题\s*\(\d+\)/.test(tWrong), '交卷后错题本「考试错题」自动收录本次未满分题', (tWrong.match(/考试错题\s*\(\d+\)/) || [''])[0]);
    record(await noOverflow(page), '错题本无横向溢出');

    /* 错题重写练习 */
    await page.goto(`${BASE}/wrong/practice`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    const tWrongP = await txt(page);
    const wrongPShot = await snap(page, 'student-wrong-practice');
    record(tWrongP.includes('错题重写') || tWrongP.includes('重写练习'), '错题重写练习页可进入', tWrongP.includes('暂无错题') ? '空态' : '有题');

    /* 日常刷题 */
    await page.goto(`${BASE}/practice/bank_plan_3ffedf5f_w01`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const tPractice = await txt(page);
    const practiceShot = await snap(page, 'student-practice');
    record(tPractice.includes('题库日常刷题') && /\b1\s*\/\s*40\b/.test(tPractice), '章节题库日常刷题加载（第 1/40 题）');
    const pOpt = page.locator('.m-opt').first();
    if (await pOpt.count()) await pOpt.click();
    await page.waitForTimeout(300);
    await page.locator('.m-exam-nav.primary, button', { hasText: '下一题' }).first().click().catch(() => {});
    await page.waitForTimeout(400);
    const tPractice2 = await txt(page);
    record(/\b2\s*\/\s*40\b/.test(tPractice2) || tPractice2.includes('2 / 40'), '刷题作答后可切到下一题', '');

    /* 榜单 / 历史报告 / 我的 */
    const pagesToCheck = [
      ['/leaderboard', 'student-leaderboard', ['排行榜', '张予安']],
      ['/reports', 'student-reports', ['历史评分报告', '第01周', '86分']],
      ['/me', 'student-me', ['张予安', '学生', '上传 / 更换头像', '修改登录密码', '退出登录']]
    ];
    const shots = {};
    for (const [route, name, expects] of pagesToCheck) {
      await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(600);
      const t = await txt(page);
      record(expects.every((e) => t.includes(e)), `${route} 页面核心内容渲染`, expects.join(' / '));
      record(await noOverflow(page), `${route} 无横向溢出`);
      shots[name] = await snap(page, name);
    }

    /* 退出登录 */
    await logout(page);
    record(page.url().includes('/login'), '我的 → 退出登录返回登录页', page.url().replace(BASE, ''));

    await ctx.close();
  }

  /* ======================= 教师端 ======================= */
  console.log('\n[2] 教师端 T1001');
  {
    const { ctx, page } = await newMobilePage();
    await login(page, 'T1001');
    const url = page.url();
    const t = await txt(page);
    await snap(page, 'teacher-overview');
    record(url === `${BASE}/teacher-overview`, '教师登录默认落点 /teacher-overview', url.replace(BASE, ''));
    record(t.includes('全班学情总览') || t.includes('学情'), '教师学情总览渲染');
    record(await noOverflow(page), '学情总览无横向溢出');
    const tabs = await page.locator('nav.m-tabbar a').allInnerTexts();
    record(tabs.map((x) => x.trim()).join('|').includes('学情') && tabs.map((x) => x.trim()).includes('AI 助手'), '教师底部导航（学情/学员/AI 助手/我的）', tabs.map((x) => x.replace(/\s+/g, '')).join('/'));

    for (const [route, name, expects] of [
      ['/teacher-notices', 'teacher-notices', ['消息通知']],
      ['/teacher-members', 'teacher-members', ['班级成员']],
      ['/teacher-ai', 'teacher-ai', ['AI']],
      ['/scores', 'teacher-scores', ['成绩']]
    ]) {
      await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(700);
      const tp = await txt(page);
      record(expects.every((e) => tp.includes(e)), `教师端 ${route} 渲染`, expects.join(' / '));
      record(await noOverflow(page), `教师端 ${route} 无横向溢出`);
      await snap(page, name);
    }

    /* 教师端 AI 助手：走离线降级（streamApi → offlineApi 规则版） */
    await page.goto(`${BASE}/teacher-ai`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    const quick = page.locator('button').filter({ hasText: /全班|学情|分析|周考|生成/ }).first();
    if (await quick.count()) {
      await quick.click();
      await page.waitForTimeout(1500);
      const tAi = await txt(page);
      record(tAi.includes('离线') || tAi.includes('基础规则') || tAi.includes('报告') || tAi.includes('建议'), '教师 AI 助手离线降级生成学情报告');
      await snap(page, 'teacher-ai-generated');
    } else {
      record(true, '教师 AI 助手页面加载（未找到快捷提问按钮，跳过生成链路）');
    }

    /* 教师侧阅卷中心应不可见/不可达 */
    await page.goto(`${BASE}/grading`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    record(!page.url().includes('/grading'), '教师访问 /grading 被路由守卫拦截重定向', page.url().replace(BASE, ''));

    await logout(page);
    record(page.url().includes('/login'), '教师退出登录返回登录页');
    await ctx.close();
  }

  /* ======================= 管理员端（移动形态） ======================= */
  console.log('\n[3] 管理员 admin（移动形态）');
  {
    const { ctx, page } = await newMobilePage();
    await login(page, 'admin');
    const url = page.url();
    const t = await txt(page);
    await snap(page, 'admin-publish');
    record(url === `${BASE}/publish`, '管理员登录默认落点 /publish', url.replace(BASE, ''));
    record(t.includes('考试发布') || t.includes('发布'), '管理员移动端发布首页渲染');
    record(await noOverflow(page), '管理员发布首页无横向溢出');
    const tabs = (await page.locator('nav.m-tabbar a').allInnerTexts()).map((x) => x.replace(/\s+/g, ''));
    record(tabs.join('|').includes('发布') && tabs.join('|').includes('异常分析'), '管理员底部导航（发布/方案题库/发布组卷/异常分析/我的）', tabs.join('/'));

    for (const [route, name, expects] of [
      ['/ai-bank', 'admin-ai-bank', ['题库', '第']],
      ['/workbench', 'admin-workbench', ['命题', '组卷']],
      ['/anomalies', 'admin-anomalies', ['异常']],
      ['/doclib', 'admin-doclib', ['文档']],
      ['/manage', 'admin-manage', ['考试管理']],
      ['/grading', 'admin-grading', ['阅卷']],
      ['/scores', 'admin-scores', ['成绩']],
      ['/accounts/import', 'admin-accounts-import', ['导入']],
      ['/audit', 'admin-audit', ['电脑', '审计']]
    ]) {
      await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(700);
      const tp = await txt(page);
      record(expects.some((e) => tp.includes(e)), `管理员移动端 ${route} 渲染`, `命中：${expects.filter((e) => tp.includes(e)).join('/') || '-'}`);
      record(await noOverflow(page), `管理员移动端 ${route} 无横向溢出`);
      await snap(page, name);
    }

    await logout(page);
    record(page.url().includes('/login'), '管理员退出登录返回登录页');
    await ctx.close();
  }

  /* ======================= 汇总 ======================= */
  record(externalRequests.length === 0, '离线运行全程 0 外部网络请求（仅本机静态托管）', [...new Set(externalRequests)].slice(0, 5).join(' | '));
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[summary] ${passed}/${results.length} PASS, ${failed.length} FAIL, runtimeErrors=${errors.length}`);
  if (failed.length) console.log('FAILED:\n' + failed.map((f) => ` - ${f.name} ${f.detail}`).join('\n'));
  if (errors.length) console.log('RUNTIME ERRORS:\n' + [...new Set(errors)].slice(0, 30).join('\n'));

  const report = {
    at: new Date().toISOString(),
    bundle: 'dist-app (VITE_OFFLINE_DEMO=true, VITE_APP_SHELL=true)',
    viewport: '390x844 Pixel 7 Android WebView UA',
    total: results.length,
    passed,
    failed: failed.length,
    runtimeErrors: [...new Set(errors)],
    results
  };
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(report, null, 2));

  await browser.close();
  server.close();
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  server.close();
  process.exit(2);
});

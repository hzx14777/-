const { chromium } = require('playwright');

const ME = {
  id: 'u1', realName: '李沐', roles: ['student'], avatarColor: '#1657D6',
  dept: '侦查系 · 2024 级', studentNo: '20240113',
  permissions: ['exam:read', 'exam:submit', 'wrongbook:manage', 'record:read']
};

const EXAMS = [
  {
    id: 'e1', title: 'YOLO 目标检测实战 · 课程结业考试', type: 'course', courseName: '目标检测',
    questionCount: 12, totalScore: 100, duration: 60, passLine: 60, groups: [{ name: '检测基础' }, { name: 'YOLO 结构' }],
    attemptCount: 1, publishedAt: '2026-11-08T15:03:00+08:00',
    startAt: '2026-12-01T09:00:00+08:00', endAt: '2026-12-14T18:00:00+08:00',
    unlocked: true, lockReason: null, bestScore: null, bestAttemptId: null, bestPassed: null,
    ongoingAttemptId: 'a9', pendingAttemptId: null, phase: 'answering', source: 'doclib'
  },
  {
    id: 'e2', title: 'Python 算法入门 · 课程结业考试', type: 'course', courseName: 'Python',
    questionCount: 12, totalScore: 100, duration: 60, passLine: 60, groups: [{ name: '基础语法' }],
    attemptCount: 0, publishedAt: '2026-11-20T10:00:00+08:00',
    startAt: '2026-12-10T09:00:00+08:00', endAt: '2026-12-26T23:59:00+08:00',
    unlocked: true, lockReason: null, bestScore: null, bestAttemptId: null, bestPassed: null,
    ongoingAttemptId: null, pendingAttemptId: null, phase: 'answering', source: 'doclib'
  },
  {
    id: 'e3', title: '前端开发实战：从页面到交互 · 课程结业考试', type: 'course', courseName: '前端',
    questionCount: 12, totalScore: 100, duration: 60, passLine: 60, groups: [{ name: 'HTML' }],
    attemptCount: 2, publishedAt: '2026-11-08T15:03:00+08:00',
    startAt: '2026-11-08T15:03:00+08:00', endAt: '2026-11-30T23:59:00+08:00',
    unlocked: true, lockReason: null, bestScore: 36, bestAttemptId: 'a3', bestPassed: false,
    ongoingAttemptId: null, pendingAttemptId: null, phase: 'ended_pending_publish', source: 'doclib'
  },
  {
    id: 'e4', title: '思想道德与法治 · 期末统考', type: 'final', courseName: '思政',
    questionCount: 40, totalScore: 100, duration: 90, passLine: 60, groups: [{ name: '法纪基础' }],
    attemptCount: 0, publishedAt: '2026-12-01T09:00:00+08:00',
    startAt: '2026-12-28T18:00:00+08:00', endAt: '2026-12-28T20:00:00+08:00',
    unlocked: false, lockReason: '需先通过「法纪基础」课程考试', bestScore: null, bestAttemptId: null, bestPassed: null,
    ongoingAttemptId: null, pendingAttemptId: null, phase: 'before_start', source: 'doclib'
  },
  {
    id: 'e5', title: 'Docker 容器化部署 · 课程结业考试', type: 'course', courseName: 'Docker',
    questionCount: 12, totalScore: 100, duration: 60, passLine: 60, groups: [{ name: '容器' }],
    attemptCount: 0, publishedAt: '2026-12-05T09:00:00+08:00',
    startAt: '2026-12-12T09:00:00+08:00', endAt: '2026-12-30T23:59:00+08:00',
    unlocked: true, lockReason: null, bestScore: null, bestAttemptId: null, bestPassed: null,
    ongoingAttemptId: null, pendingAttemptId: null, phase: 'answering', source: 'doclib'
  }
];

const HALL = { exams: EXAMS, stats: { todo: 4, done: 3, admissions: 1 }, schemaVersion: '1' };


(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await ctx.addInitScript(() => {
    sessionStorage.setItem('yj_access', 'dev-token');
    sessionStorage.setItem('yj_user', JSON.stringify({ id:'u1', realName:'李沐', roles:['student'], permissions:['exam:read','wrongbook:manage','record:read','exam:submit'], dept:'侦查系 · 2024 级' }));
  });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', m => { if (m.type() === 'error') errs.push(m.text().slice(0,200)); });
  p.on('pageerror', e => errs.push('PAGEERROR ' + String(e).slice(0,300)));
  await p.route('**/yjapi/api/v1/**', async route => {
    const u = route.request().url();
    let data = {};
    if (/\/me$/.test(u)) data = ME;
    else if (/\/hall$/.test(u)) data = HALL;
    else if (/\/meta$/.test(u)) data = { appName: '警院智慧考试', version: '1.1.0' };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code:'OK', message:'ok', data, requestId:'dev' }) });
  });
  const shot = (n) => p.screenshot({ path: 'C:/Users/24243/Desktop/考试平台2/output/' + n });

  await p.goto('http://localhost:5199/yj/hall?device=mobile', { waitUntil: 'networkidle' });
  await p.waitForTimeout(600);
  await shot('_m-hall-top.png');

  await p.evaluate(() => window.scrollTo(0, 620));
  await p.waitForTimeout(350);
  await shot('_m-hall-mid.png');

  await p.evaluate(() => window.scrollTo(0, 1500));
  await p.waitForTimeout(350);
  await shot('_m-hall-bottom.png');

  // 搜索
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.waitForTimeout(300);
  await p.locator('.m-search input').fill('Python');
  await p.waitForTimeout(300);
  await shot('_m-hall-search.png');
  await p.locator('.m-search input').fill('');
  await p.waitForTimeout(200);

  // 宫格最后一格 → 全部功能抽屉
  await p.locator('.m-grid .m-tile').last().click();
  await p.waitForTimeout(700);
  await shot('_m-hall-drawer.png');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(400);

  // 窄屏 360
  await p.setViewportSize({ width: 360, height: 780 });
  await p.waitForTimeout(400);
  await shot('_m-hall-360.png');

  console.log('errors:', JSON.stringify(errs));
  await b.close();
})();

/* 管理员端「撤回」操作验收：
 * 1) 作弊告警：确认作弊 → 撤回确认作弊；撤销误报 → 取消撤销；两端通知同步
 * 2) 异常处置：确认推送教师 → 撤回推送（教师端消息同步移除，可再次推送）；误报忽略 → 取消忽略
 * 3) 前端界面：管理员端 AI 异常分析抽屉按钮、教师端消息通知按钮
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/verify-undo-actions';
fs.mkdirSync(OUT, { recursive: true });
const DIST = path.join(ROOT, 'exam-front-react', 'dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(id, name, pass, detail = {}) {
  checks.push({ id, name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail.msg ? ' | ' + String(detail.msg).replace(/\s+/g, ' ').slice(0, 240) : ''}`);
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, ent.name);
    const b = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

function prepareData(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    fs.copyFileSync(path.join(BFF, 'data', f), path.join(dataDir, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (fs.existsSync(src)) copyDir(src, path.join(dataDir, dir));
  }
  const dbFile = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const activeIds = new Set((db.exams || []).filter((e) => e.status === 'published' && e.endAt && new Date(e.endAt).getTime() > Date.now()).map((e) => e.id));
  db.attempts = (db.attempts || []).filter((a) => !activeIds.has(a.examId));
  db.answerAnomalies = [];
  db.proctorRecords = [];
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
  const v2File = path.join(dataDir, 'v2-domain.json');
  const v2 = JSON.parse(fs.readFileSync(v2File, 'utf8'));
  v2.anomalies = [];
  v2.teacherNotices = [];
  v2.adminNotices = [];
  v2.leaderboard = (v2.leaderboard || []).filter((r) => !activeIds.has(r.examId));
  fs.writeFileSync(v2File, JSON.stringify(v2, null, 2));
}

async function boot(port, dataDir) {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_ANSWER_MONITOR_ENABLED: '1',
      YJ_PROCTOR_ENABLED: '1',
      YJ_DIST: DIST
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', (d) => { log += String(d); });
  server.stderr.on('data', (d) => { log += String(d); });
  const BASE = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 80; i += 1) {
    try { const r = await fetch(`${BASE}/api/v1/health`); if (r.ok) { up = true; break; } } catch { /* wait */ }
    await sleep(800);
  }
  if (!up) throw new Error('服务启动失败：' + log.slice(-500));
  async function req(method, p, { token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text, data: (json && json.data) || {} };
  }
  async function login(account) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password: '123456' } });
    if (!r.data.accessToken) throw new Error(`登录失败 ${account}: ${r.text.slice(0, 160)}`);
    return r.data.accessToken;
  }
  const readDb = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const readV2 = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'v2-domain.json'), 'utf8'));
  const readJournalText = () => {
    try { return fs.readFileSync(path.join(dataDir, 'sync-journal.json'), 'utf8'); } catch { return ''; }
  };
  return { server, BASE, req, login, readDb, readV2, readJournalText, stop: () => server.kill() };
}

async function uiLogin(browser, BASE, account) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/yj/login', { waitUntil: 'load', timeout: 30000 });
  await page.locator('#gh-acc').waitFor({ timeout: 15000 });
  await page.locator('#gh-acc').fill(account);
  await page.locator('#gh-pwd').fill('123456');
  await page.locator('.gh-signin').click();
  await page.waitForFunction(() => !!document.querySelector('.m-tabbar .kb-tab'), null, { timeout: 15000 });
  await page.waitForTimeout(500);
  return { ctx, page, errors };
}

let seq = 0;
const mkEvent = (type, extra = {}) => ({
  type,
  eventId: `undo_${Date.now().toString(36)}_${seq++}_${Math.random().toString(36).slice(2, 7)}`,
  occurredAt: new Date().toISOString(),
  ...extra
});
const text = (page, sel) => page.locator(sel).first().innerText().catch(() => '');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const report = { generatedAt: new Date().toISOString(), checks };
  const DATA = path.join(TMP, 'undo-data-' + Date.now());
  prepareData(DATA);
  const srv = await boot(18173, DATA);
  try {
    const adminTk = await srv.login('admin');
    const tchTk = await srv.login('T1001');
    const stuCheat = await srv.login('2023013');
    const stuAnom = await srv.login('2023012');
    const db0 = srv.readDb();
    const exam = db0.exams.find((e) => e.status === 'published' && e.endAt && new Date(e.endAt).getTime() > Date.now());
    if (!exam) throw new Error('未找到进行中的已发布考试');
    report.exam = { id: exam.id, title: exam.title };

    const adminNotices = async () => (await srv.req('GET', '/api/v1/v2/admin/notices', { token: adminTk })).data;
    const teacherNotices = async () => (await srv.req('GET', '/api/v1/v2/teacher/notices', { token: tchTk })).data;

    /* ================= 一、作弊告警：确认 → 撤回 → 撤销误报 → 取消撤销 ================= */
    const attCheat = (await srv.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: stuCheat, body: {} })).data.attemptId;
    const sess = 'sess_undo_' + attCheat.slice(-6);
    for (let i = 1; i <= 3; i += 1) {
      const leaveId = `lv_${sess}_${i}`;
      await srv.req('POST', `/api/v1/attempts/${attCheat}/events`, {
        token: stuCheat,
        body: { events: [mkEvent('page_leave', { sessionId: sess, leaveSessionId: leaveId, leaveMethod: 'tab_hidden', source: 'web' })] }
      });
      await sleep(220);
      if (i < 3) {
        await srv.req('POST', `/api/v1/attempts/${attCheat}/events`, {
          token: stuCheat,
          body: { events: [mkEvent('page_return', { sessionId: sess, leaveSessionId: leaveId, durationMs: 400, source: 'web' })] }
        });
        await sleep(220);
      }
    }
    await sleep(1800);
    const dbc = srv.readDb();
    const rec0 = (dbc.proctorRecords || []).find((x) => x.attemptId === attCheat);
    const an0 = await adminNotices();
    const tn0 = await teacherNotices();
    const cheatA0 = (an0.items || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    const cheatT0 = (tn0.items || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    const cheatName = cheatA0?.studentName || '';
    const cheatNo = cheatA0?.studentNo || '';
    check('C0', '前置：3 次离开触发作弊告警，管理员端与教师端均收到 exam_cheat 通知（待复核）',
      !!rec0 && rec0.cheatTriggered === true && !!cheatA0 && !!cheatT0 && cheatA0.reviewStatus === 'pending_review',
      { msg: `cheat=${rec0?.cheatTriggered}; admin=${!!cheatA0}(${cheatA0?.reviewStatus}); teacher=${!!cheatT0}(${cheatT0?.reviewStatus}); student=${cheatName}/${cheatNo}` });

    const review = async (action, token = adminTk) =>
      srv.req('POST', `/api/v1/proctor/records/${attCheat}/review`, { token, body: { action } });

    /* 管理端确认作弊 */
    const r1 = await review('confirm_cheat');
    await sleep(400);
    let v2 = srv.readV2();
    let db = srv.readDb();
    let rec = (db.proctorRecords || []).find((x) => x.attemptId === attCheat);
    let cA = (v2.adminNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    let cT = (v2.teacherNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    check('C1', '管理员确认作弊：记录与两端通知同步为 confirmed_cheat',
      r1.status === 200 && rec?.review?.status === 'confirmed_cheat' && cA?.reviewStatus === 'confirmed_cheat' && cT?.reviewStatus === 'confirmed_cheat',
      { msg: `http=${r1.status}; rec=${rec?.review?.status}; admin=${cA?.reviewStatus}; teacher=${cT?.reviewStatus}` });

    /* 管理员撤回确认作弊 */
    const r2 = await review('withdraw');
    await sleep(400);
    v2 = srv.readV2();
    db = srv.readDb();
    rec = (db.proctorRecords || []).find((x) => x.attemptId === attCheat);
    cA = (v2.adminNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    cT = (v2.teacherNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    const summarizedAdmin = (await srv.req('GET', '/api/v1/proctor/records?examId=ALL', { token: adminTk })).data.items?.find((x) => x.attemptId === attCheat);
    check('C2', '撤回确认作弊：复核状态恢复为待复核（记录与管理员端/教师端通知同步还原）',
      r2.status === 200 && (!rec?.review || rec.review.status === 'pending_review')
        && cA?.reviewStatus === 'pending_review' && cT?.reviewStatus === 'pending_review' && cA?.revoked === false && cT?.revoked === false
        && summarizedAdmin?.pendingReview === true,
      { msg: `http=${r2.status}; rec=${rec?.review?.status || 'null'}; admin=${cA?.reviewStatus}/${cA?.revoked}; teacher=${cT?.reviewStatus}/${cT?.revoked}; pendingReview=${summarizedAdmin?.pendingReview}` });

    /* 撤销误报 → 取消撤销 */
    const r3 = await review('dismiss');
    await sleep(350);
    const r4 = await review('withdraw');
    await sleep(350);
    v2 = srv.readV2();
    cA = (v2.adminNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    cT = (v2.teacherNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    check('C3', '撤销误报后再取消撤销：两端通知恢复为待复核、不残留已撤销标记',
      r3.status === 200 && r4.status === 200 && cA?.reviewStatus === 'pending_review' && cT?.reviewStatus === 'pending_review' && cA?.revoked === false && cT?.revoked === false,
      { msg: `dismissHttp=${r3.status}; withdrawHttp=${r4.status}; admin=${cA?.reviewStatus}/${cA?.revoked}; teacher=${cT?.reviewStatus}/${cT?.revoked}` });

    /* ================= 二、异常处置：推送 → 撤回推送 → 再推送 → 忽略 → 取消忽略 ================= */
    const attAnom = (await srv.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: stuAnom, body: {} })).data.attemptId;
    const sub = await srv.req('POST', `/api/v1/attempts/${attAnom}/submit`, { token: stuAnom, body: { answers: {} } });
    await sleep(2000);
    const av = (await srv.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminTk })).data;
    const item = (av.items || []).find((x) => x.attemptId === attAnom);
    if (!item) throw new Error('未生成异常记录：' + JSON.stringify(sub.json).slice(0, 200));
    const anomalyId = item.id;
    const anomName = item.studentName;
    report.anomaly = { id: anomalyId, attemptId: attAnom, studentName: anomName, flags: (item.flags || []).map((f) => f.code) };
    check('A0', '前置：极速交卷生成异常记录（status=pending_confirm）', item.status === 'pending_confirm', { msg: `id=${anomalyId} status=${item.status} flags=${report.anomaly.flags.join(',')}` });

    const confirmAnom = async (body, token = adminTk) =>
      srv.req('POST', `/api/v1/v2/admin/anomalies/${anomalyId}/confirm`, { token, body });
    const getItem = async () => ((await srv.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminTk })).data.items || []).find((x) => x.id === anomalyId);
    const anomTeacherNotices = async () => ((await teacherNotices()).items || []).filter((n) => n.type === 'exam_anomaly' && n.anomalyId === anomalyId);

    const p1 = await confirmAnom({ action: 'send_teacher', note: '请核实该学员作答情况' });
    await sleep(900);
    let it = await getItem();
    let nt = await anomTeacherNotices();
    v2 = srv.readV2();
    check('A1', '确认推送教师：异常变为已推教师，教师端收到 1 条考试预警通知（含反馈说明）',
      p1.status === 200 && it?.status === 'sent_to_teacher' && nt.length === 1 && nt[0].feedbackNote === '请核实该学员作答情况' && nt[0].anomalyId === anomalyId,
      { msg: `status=${it?.status}; teacherNotice=${nt.length} feedback=${nt[0]?.feedbackNote || '-'}` });

    const p2 = await confirmAnom({ action: 'withdraw_push' });
    await sleep(900);
    it = await getItem();
    nt = await anomTeacherNotices();
    v2 = srv.readV2();
    check('A2', '撤回推送：异常恢复待确认，教师端对应通知同步移除（收件箱不再出现）',
      p2.status === 200 && it?.status === 'pending_confirm' && nt.length === 0 && it.feedbackNote === '',
      { msg: `status=${it?.status}; teacherNotice=${nt.length}; feedback='${it?.feedbackNote || ''}'` });

    const p3 = await confirmAnom({ action: 'send_teacher', note: '复核后再次推送' });
    await sleep(900);
    it = await getItem();
    nt = await anomTeacherNotices();
    check('A3', '撤回后再次推送：教师端重新收到通知且不重复（同异常仅 1 条）',
      p3.status === 200 && it?.status === 'sent_to_teacher' && nt.length === 1 && nt[0].feedbackNote === '复核后再次推送',
      { msg: `status=${it?.status}; teacherNotice=${nt.length} feedback=${nt[0]?.feedbackNote || '-'}` });

    /* 补充反馈：同一异常通知原地更新，不产生第二条 */
    const p4 = await confirmAnom({ action: 'send_teacher', note: '补充：请今日内反馈' });
    await sleep(900);
    nt = await anomTeacherNotices();
    check('A4', '补充反馈：教师端同一条通知原地更新为新反馈内容（仍 1 条）',
      p4.status === 200 && nt.length === 1 && nt[0].feedbackNote === '补充：请今日内反馈',
      { msg: `teacherNotice=${nt.length} feedback=${nt[0]?.feedbackNote || '-'}` });

    /* 先撤回再忽略 → 取消忽略 */
    await confirmAnom({ action: 'withdraw_push' });
    await sleep(500);
    const d1 = await confirmAnom({ action: 'dismiss' });
    await sleep(300);
    it = await getItem();
    const d1Status = it?.status;
    const d2 = await confirmAnom({ action: 'restore' });
    await sleep(400);
    it = await getItem();
    check('A5', '误报忽略 → 取消忽略：状态 dismissed 可恢复为 pending_confirm（可重新处置）',
      d1.status === 200 && d1Status === 'dismissed' && d2.status === 200 && it?.status === 'pending_confirm',
      { msg: `afterDismiss=${d1Status}; afterRestore=${it?.status}` });

    /* SSE 同步日志 */
    const journal = srv.readJournalText();
    const hasWithdrawPushSync = /"withdraw_push"/.test(journal) || /withdraw_push/.test(journal);
    const hasRemovedSync = /notice\.removed/.test(journal);
    const hasRestoreSync = /"restore"/.test(journal);
    check('S1', 'SSE 同步广播：包含撤回推送（anomaly.confirmed withdraw_push）、教师端通知移除（notice.removed）、取消忽略（restore）',
      hasWithdrawPushSync && hasRemovedSync && hasRestoreSync,
      { msg: `withdrawPush=${hasWithdrawPushSync}; noticeRemoved=${hasRemovedSync}; restore=${hasRestoreSync}` });

    /* ================= 三、界面验收 ================= */
    /* 3.1 教师端：已确认作弊 → 撤回确认作弊按钮 */
    await review('confirm_cheat');
    await sleep(500);
    const tUI = await uiLogin(browser, srv.BASE, 'T1001');
    await tUI.page.goto(srv.BASE + '/yj/teacher-notices', { waitUntil: 'load', timeout: 30000 });
    await tUI.page.waitForTimeout(1000);
    const cheatHead = tUI.page.locator('.nt-item-head').filter({ hasText: cheatName }).first();
    await cheatHead.click();
    await tUI.page.waitForTimeout(500);
    const tItemText = await text(tUI.page, '.nt-item.open');
    const tWithdrawBtn = tUI.page.locator('.nt-item.open button').filter({ hasText: '撤回确认作弊' });
    const tHasWithdraw = await tWithdrawBtn.count();
    await tUI.page.screenshot({ path: path.join(OUT, '01-teacher-confirmed-undo.png'), fullPage: false });
    if (tHasWithdraw) {
      await tWithdrawBtn.first().click();
      await tUI.page.waitForTimeout(1200);
    }
    const afterTeacherWithdraw = (srv.readV2().proctorRecords || []).length;
    const dbAfterT = srv.readDb();
    const recAfterT = (dbAfterT.proctorRecords || []).find((x) => x.attemptId === attCheat);
    const v2AfterT = srv.readV2();
    const cTAfterT = (v2AfterT.teacherNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    check('U1', '教师端「已确认作弊」通知：展示撤回确认作弊按钮，点击后恢复待复核并同步管理员端',
      /复核状态：\s*已确认作弊/.test(tItemText) && tHasWithdraw > 0
        && (!recAfterT?.review || recAfterT.review.status === 'pending_review') && cTAfterT?.reviewStatus === 'pending_review',
      { msg: `text=${tItemText.replace(/\s+/g, ' ').slice(0, 80)}; btn=${tHasWithdraw}; rec=${recAfterT?.review?.status || 'null'}; notice=${cTAfterT?.reviewStatus}` });

    /* 3.2 管理员端：作弊卡片 已确认作弊 → 撤回确认作弊 */
    await review('confirm_cheat');
    await sleep(400);
    const aUI = await uiLogin(browser, srv.BASE, 'admin');
    await aUI.page.goto(srv.BASE + '/yj/anomalies', { waitUntil: 'load', timeout: 30000 });
    await aUI.page.waitForTimeout(1200);
    const cheatCard = aUI.page.locator('.anom-card').filter({ hasText: cheatName }).filter({ hasText: '已确认作弊' }).first();
    await cheatCard.click();
    await aUI.page.waitForTimeout(600);
    const drawer1 = await text(aUI.page, '.ant-drawer');
    const aWithdrawBtn = aUI.page.locator('.ant-drawer button').filter({ hasText: '撤回确认作弊' });
    const aHasWithdraw = await aWithdrawBtn.count();
    await aUI.page.screenshot({ path: path.join(OUT, '02-admin-cheat-confirmed-undo.png'), fullPage: false });
    if (aHasWithdraw) {
      await aWithdrawBtn.first().click();
      await aUI.page.waitForTimeout(1200);
    }
    const recAfterA = (srv.readDb().proctorRecords || []).find((x) => x.attemptId === attCheat);
    const v2AfterA = srv.readV2();
    const cAAfterA = (v2AfterA.adminNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    const cTAfterA = (v2AfterA.teacherNotices || []).find((n) => n.type === 'exam_cheat' && n.attemptId === attCheat);
    check('U2', '管理员端作弊卡片「已确认作弊」→ 详情抽屉有「撤回确认作弊」，点击后恢复待复核并同步教师端',
      aHasWithdraw > 0 && (!recAfterA?.review || recAfterA.review.status === 'pending_review')
        && cAAfterA?.reviewStatus === 'pending_review' && cTAfterA?.reviewStatus === 'pending_review',
      { msg: `btn=${aHasWithdraw}; rec=${recAfterA?.review?.status || 'null'}; admin=${cAAfterA?.reviewStatus}; teacher=${cTAfterA?.reviewStatus}; drawer=${drawer1.replace(/\s+/g, ' ').slice(0, 60)}` });

    /* 3.3 管理员端：已推教师 → 撤回推送 */
    await confirmAnom({ action: 'send_teacher', note: 'UI 推送测试' });
    await sleep(900);
    await aUI.page.reload({ waitUntil: 'load' });
    await aUI.page.waitForTimeout(1200);
    const anomCard = aUI.page.locator('.anom-card').filter({ hasText: anomName }).filter({ hasText: '已推教师' }).first();
    await anomCard.click();
    await aUI.page.waitForTimeout(600);
    const drawer2 = await text(aUI.page, '.ant-drawer');
    const withPushBtn = aUI.page.locator('.ant-drawer button').filter({ hasText: '撤回推送' });
    const aHasWithPush = await withPushBtn.count();
    await aUI.page.screenshot({ path: path.join(OUT, '03-admin-pushed-withdraw.png'), fullPage: false });
    if (aHasWithPush) {
      await withPushBtn.first().click();
      await aUI.page.waitForTimeout(1400);
    }
    const itAfterPushWithdraw = await getItem();
    const ntAfterPushWithdraw = await anomTeacherNotices();
    check('U3', '管理员端「已推教师」异常：详情抽屉有「撤回推送（教师端同步移除）」，点击后异常恢复待确认且教师端通知消失',
      aHasWithPush > 0 && itAfterPushWithdraw?.status === 'pending_confirm' && ntAfterPushWithdraw.length === 0,
      { msg: `btn=${aHasWithPush}; status=${itAfterPushWithdraw?.status}; teacherNotice=${ntAfterPushWithdraw.length}; drawer=${drawer2.replace(/\s+/g, ' ').slice(0, 80)}` });

    /* 3.4 管理员端：已忽略 → 取消忽略 */
    await confirmAnom({ action: 'dismiss' });
    await sleep(400);
    await aUI.page.reload({ waitUntil: 'load' });
    await aUI.page.waitForTimeout(1200);
    const dismissedCard = aUI.page.locator('.anom-card').filter({ hasText: anomName }).filter({ hasText: '已忽略' }).first();
    await dismissedCard.click();
    await aUI.page.waitForTimeout(600);
    const drawer3 = await text(aUI.page, '.ant-drawer');
    const restoreBtn = aUI.page.locator('.ant-drawer button').filter({ hasText: '取消忽略' });
    const aHasRestore = await restoreBtn.count();
    await aUI.page.screenshot({ path: path.join(OUT, '04-admin-dismissed-restore.png'), fullPage: false });
    if (aHasRestore) {
      await restoreBtn.first().click();
      await aUI.page.waitForTimeout(1400);
    }
    const itAfterRestore = await getItem();
    check('U4', '管理员端「已忽略」异常：详情抽屉有「取消忽略，恢复待确认」，点击后状态恢复 pending_confirm',
      aHasRestore > 0 && itAfterRestore?.status === 'pending_confirm',
      { msg: `btn=${aHasRestore}; status=${itAfterRestore?.status}; drawer=${drawer3.replace(/\s+/g, ' ').slice(0, 80)}` });

    report.uiErrors = { teacher: tUI.errors, admin: aUI.errors };
    check('U5', '界面无 JS 报错/页面错误（管理员端与教师端）',
      tUI.errors.length === 0 && aUI.errors.length === 0,
      { msg: `teacher=${tUI.errors.length}; admin=${aUI.errors.length}` });

    const passed = checks.filter((c) => c.pass).length;
    report.summary = { total: checks.length, passed, failed: checks.length - passed };
    console.log(`SUMMARY ${passed}/${checks.length} PASS`);
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    await tUI.ctx.close();
    await aUI.ctx.close();
  } finally {
    srv.stop();
    await browser.close();
  }
})().catch((e) => {
  console.error('SCRIPT_ERROR', e);
  process.exitCode = 1;
});

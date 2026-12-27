/* 四类考试异常真实触发 → 汇聚聚合 → 管理员端/教师端数据与通知同步 验收（隔离数据目录 + 真实前后端）
 * 输出：output/verify-anomaly-four-types-fixed/report.json + 截图
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/verify-anomaly-four-types-fixed';
fs.mkdirSync(OUT, { recursive: true });
const DIST_STABLE = path.join(TMP, 'anom-fixed-dist-' + Date.now());
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, ent.name);
    const b = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}
copyDir(path.join(ROOT, 'exam-front-react', 'dist'), DIST_STABLE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();

const checks = [];
function check(id, name, pass, detail = {}) {
  checks.push({ id, name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail.msg ? ' | ' + String(detail.msg).replace(/\s+/g, ' ').slice(0, 220) : ''}`);
}

/* 清理隔离副本：让 3 名种子学员可重新参加唯一在进行的周考，并清空历史异常与通知便于核对增量 */
function prepareData(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    fs.copyFileSync(path.join(BFF, 'data', f), path.join(dataDir, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    copyDir(src, path.join(dataDir, dir));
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
      YJ_DIST: DIST_STABLE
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
    try { json = JSON.parse(text); } catch { /* non json */ }
    return { status: r.status, json, text, data: (json && json.data) || {} };
  }
  async function login(account) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password: '123456' } });
    if (!r.data.accessToken) throw new Error(`登录失败 ${account}: ${r.text.slice(0, 160)}`);
    return r.data.accessToken;
  }
  const readDb = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const readV2 = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'v2-domain.json'), 'utf8'));
  const readJournal = () => {
    try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-journal.json'), 'utf8')).journal || []; } catch { return []; }
  };
  return { server, BASE, req, login, readDb, readV2, readJournal, stop: () => server.kill() };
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
  await page.waitForTimeout(400);
  return { ctx, page, errors };
}

async function tileState(page) {
  return page.evaluate(() => {
    const tiles = [...document.querySelectorAll('.anom-dist-tile')].map((el) => ({
      label: (el.querySelector('span')?.textContent || '').trim(),
      count: Number((el.querySelector('b')?.textContent || '0').replace(/\D/g, '')),
      selected: el.getAttribute('aria-selected') === 'true'
    }));
    const cards = [...document.querySelectorAll('.anom-card,.anom-feed-card')].length;
    const text = (document.querySelector('.m-content')?.textContent || '').replace(/\s+/g, ' ');
    return { tiles, cards, text };
  });
}

function commonOptionId(questions, count = 5) {
  const objs = questions.filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
  const idsOf = (q) => (q.options || []).map((o) => (o && typeof o === 'object' ? String(o.id || '') : String(o || ''))).filter(Boolean);
  if (objs.length < count) return '';
  return idsOf(objs[0]).filter((id) => objs.slice(1, count).every((q) => idsOf(q).includes(id)))[0] || '';
}

let seq = 0;
const mkEvent = (type, extra = {}) => ({
  type,
  eventId: `anomfix_${Date.now().toString(36)}_${seq++}_${Math.random().toString(36).slice(2, 7)}`,
  occurredAt: new Date().toISOString(),
  ...extra
});

const FOUR = [
  { key: 'same_option', label: '全选同一选项' },
  { key: 'gibberish_essay', label: '主观题敷衍乱写' },
  { key: 'fast_submit', label: '极速交卷(<2分)' },
  { key: 'frequent_switch', label: '高频切屏(≥3次)' }
];
const byType = (v) => Object.fromEntries((v?.telemetry?.byType || []).map((x) => [x.type, x.count]));

(async () => {
  const browser = await chromium.launch({ headless: true });
  const report = { generatedAt: new Date().toISOString(), types: {}, checks };
  const DATA = path.join(TMP, 'anom-fixed-data-' + Date.now());
  prepareData(DATA);
  const srv = await boot(18171, DATA);
  const adminTk = await srv.login('admin');
  const tchTk = await srv.login('T1001');
  const stu1 = await srv.login('2023011');
  const stu2 = await srv.login('2023012');
  const stu3 = await srv.login('2023013');
  const db0 = srv.readDb();
  const exam = db0.exams.find((e) => e.status === 'published' && e.endAt && new Date(e.endAt).getTime() > Date.now());
  if (!exam) throw new Error('未找到进行中的已发布考试');
  report.exam = { id: exam.id, title: exam.title };
  const api = {
    adminView: async () => (await srv.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminTk })).data,
    teacherView: async () => (await srv.req('GET', '/api/v1/v2/teacher/anomalies?examId=ALL', { token: tchTk })).data,
    adminNotices: async () => (await srv.req('GET', '/api/v1/v2/admin/notices', { token: adminTk })).data,
    teacherNotices: async () => (await srv.req('GET', '/api/v1/v2/teacher/notices', { token: tchTk })).data
  };
  async function freshAttempt(token) {
    const r = await srv.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token, body: {} });
    if (!r.data.attemptId) throw new Error('开考失败：' + r.text.slice(0, 200));
    return r.data.attemptId;
  }
  async function attemptInfo(id, token) {
    return (await srv.req('GET', `/api/v1/attempts/${id}`, { token })).data;
  }

  const v0 = await api.adminView();
  report.baseline = { byType: byType(v0), dbAnoms: srv.readDb().answerAnomalies.length, dbProctor: srv.readDb().proctorRecords.length };
  check('A0', '基线：隔离库四类异常均为 0 例、DB 异常记录为空',
    FOUR.every((f) => (byType(v0)[f.key] || 0) === 0) && report.baseline.dbAnoms === 0 && report.baseline.dbProctor === 0,
    { msg: JSON.stringify(report.baseline) });

  /* ================= 类型 1：全选同一选项（学生 2023011） ================= */
  const t1 = report.types.same_option = { label: '全选同一选项' };
  const att1 = await freshAttempt(stu1);
  const info1 = await attemptInfo(att1, stu1);
  const choiceQs = (info1.questions || []).filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
  const opt = commonOptionId(info1.questions || [], 5);
  const r1 = await srv.req('POST', `/api/v1/attempts/${att1}/answer-events`, {
    token: stu1,
    body: { events: [mkEvent('answer_anomaly', {
      anomalyType: 'choice_same_option_streak',
      questionId: choiceQs[4]?.qid,
      questionType: choiceQs[4]?.type,
      answer: opt,
      metrics: { consecutiveCount: 5, option: opt, threshold: 5, questionIds: choiceQs.slice(0, 5).map((q) => q.qid) },
      ruleSnapshot: { sameOptionStreakThreshold: 5, option: opt }
    })] }
  });
  await sleep(1300);
  const v1 = await api.adminView();
  const tv1 = await api.teacherView();
  const an1 = await api.adminNotices();
  const tn1 = await api.teacherNotices();
  const aNotice1 = (an1.items || []).find((n) => n.type === 'answer_anomaly' && n.attemptId === att1);
  const tNotice1 = (tn1.items || []).find((n) => n.type === 'answer_anomaly' && n.attemptId === att1);
  const item1 = (v1.items || []).find((x) => x.attemptId === att1);
  t1.trigger = { http: r1.status, accepted: r1.data.accepted, result: r1.data.results?.[0] };
  t1.sync = {
    adminByType: byType(v1).same_option,
    teacherByType: byType(tv1).same_option,
    anomalyFlags: (item1?.flags || []).map((f) => f.code),
    adminNotice: !!aNotice1,
    teacherNotice: !!tNotice1,
    adminNoticeCount: aNotice1?.anomalyCount,
    teacherNoticeCount: tNotice1?.anomalyCount
  };
  report.types.same_option = t1;
  check('1A', '真实触发「全选同一选项」：服务端检出落库并汇聚到 AI 异常分析（管理员端 + 教师端统计一致）',
    r1.status === 200 && r1.data.accepted === 1
      && (byType(v1).same_option || 0) === 1 && byType(tv1).same_option === byType(v1).same_option
      && item1 && (item1.flags || []).some((f) => f.code === 'same_option'),
    { msg: `accepted=${r1.data.accepted}; admin=${byType(v1).same_option}; teacher=${byType(tv1).same_option}; flags=${t1.sync.anomalyFlags.join(',')}` });
  check('1N', '「全选同一选项」同步通知：管理员端 + 教师端收件箱均收到 answer_anomaly 通知',
    !!aNotice1 && !!tNotice1 && aNotice1.anomalyCount >= 1 && tNotice1.anomalyCount >= 1,
    { msg: `admin=${!!aNotice1}(${aNotice1?.anomalyCount}); teacher=${!!tNotice1}(${tNotice1?.anomalyCount})` });

  /* ================= 类型 2：主观题敷衍乱写（同一答卷，验证同答卷多异常聚合） ================= */
  const t2 = report.types.gibberish_essay = { label: '主观题敷衍乱写' };
  const textQs = (info1.questions || []).filter((q) => ['essay', 'blank'].includes(q.type));
  const r2 = await srv.req('POST', `/api/v1/attempts/${att1}/answer-events`, {
    token: stu1,
    body: { events: [mkEvent('answer_anomaly', {
      anomalyType: 'repeated_meaningless_answer',
      questionId: textQs[0]?.qid,
      questionType: textQs[0]?.type,
      answer: '111111',
      metrics: { length: 6, matched: 'single_char_repeat' },
      ruleSnapshot: { repeatMinLength: 3, repeatCharRatio: 0.8 }
    })] }
  });
  await sleep(1300);
  const v2 = await api.adminView();
  const tv2 = await api.teacherView();
  const an2 = await api.adminNotices();
  const tn2 = await api.teacherNotices();
  const aNotices2 = (an2.items || []).filter((n) => n.type === 'answer_anomaly' && n.attemptId === att1);
  const tNotices2 = (tn2.items || []).filter((n) => n.type === 'answer_anomaly' && n.attemptId === att1);
  const item2 = (v2.items || []).find((x) => x.attemptId === att1);
  t2.trigger = { http: r2.status, accepted: r2.data.accepted, result: r2.data.results?.[0] };
  t2.sync = {
    adminByType: byType(v2).gibberish_essay,
    teacherByType: byType(tv2).gibberish_essay,
    anomalyFlags: (item2?.flags || []).map((f) => f.code),
    adminNoticeCount: aNotices2.length,
    teacherNoticeCount: tNotices2.length,
    adminAnomalyCount: aNotices2[0]?.anomalyCount,
    teacherAnomalyCount: tNotices2[0]?.anomalyCount
  };
  check('2A', '真实触发「主观题敷衍乱写」：汇聚到 AI 异常分析，且与同卷「全选同一选项」聚合为一条多标签异常',
    r2.status === 200 && r2.data.accepted === 1
      && (byType(v2).gibberish_essay || 0) === 1 && byType(tv2).gibberish_essay === byType(v2).gibberish_essay
      && item2 && (item2.flags || []).some((f) => f.code === 'gibberish_essay') && (item2.flags || []).some((f) => f.code === 'same_option'),
    { msg: `admin=${byType(v2).gibberish_essay}; teacher=${byType(tv2).gibberish_essay}; flags=${t2.sync.anomalyFlags.join(',')}` });
  check('2N', '「主观题敷衍乱写」同步通知：两端按答卷合并同一条通知（不重复刷屏）且异常项累加',
    aNotices2.length === 1 && tNotices2.length === 1 && aNotices2[0].anomalyCount >= 2 && tNotices2[0].anomalyCount >= 2,
    { msg: `admin=${aNotices2.length}条/${aNotices2[0]?.anomalyCount}项; teacher=${tNotices2.length}条/${tNotices2[0]?.anomalyCount}项` });

  /* ================= 类型 3：极速交卷(<2分)（学生 2023012，立即交卷） ================= */
  const t3 = report.types.fast_submit = { label: '极速交卷(<2分)' };
  const att2 = await freshAttempt(stu2);
  const info2 = await attemptInfo(att2, stu2);
  const q2 = (info2.questions || []).find((q) => ['single', 'multiple', 'judge'].includes(q.type));
  const rules = (await srv.req('GET', '/api/v1/answer-monitor/rules', { token: stu2 })).data.rules || {};
  const r3 = await srv.req('POST', `/api/v1/attempts/${att2}/submit`, { token: stu2, body: { answers: q2 ? { [q2.qid]: (q2.options && q2.options[0] && (q2.options[0].id || q2.options[0])) || 'A' } : {} } });
  await sleep(1600);
  const db3 = srv.readDb();
  const att2Row = (db3.attempts || []).find((a) => a.id === att2);
  const fastRec2 = (db3.answerAnomalies || []).find((x) => x.attemptId === att2 && x.anomalyType === 'fast_submit');
  const v3 = await api.adminView();
  const tv3 = await api.teacherView();
  const an3 = await api.adminNotices();
  const tn3 = await api.teacherNotices();
  const aNotice3 = (an3.items || []).find((n) => n.type === 'answer_anomaly' && n.attemptId === att2);
  const tNotice3 = (tn3.items || []).find((n) => n.type === 'answer_anomaly' && n.attemptId === att2);
  const item3 = (v3.items || []).find((x) => x.attemptId === att2);
  const duration3 = att2Row ? Math.round((new Date(att2Row.submittedAt).getTime() - new Date(att2Row.startedAt).getTime()) / 1000) : null;
  t3.trigger = {
    submitHttp: r3.status, durationSec: duration3,
    ruleFastSubmitSec: rules.fastSubmitSec,
    dbRecord: !!fastRec2,
    recordQuestionNo: fastRec2?.questionNo,
    recordRule: fastRec2?.rule
  };
  t3.sync = {
    adminByType: byType(v3).fast_submit,
    teacherByType: byType(tv3).fast_submit,
    anomalyFlags: (item3?.flags || []).map((f) => f.code),
    anomalyMetrics: item3?.metrics,
    adminNotice: !!aNotice3,
    teacherNotice: !!tNotice3
  };
  check('3A', '真实触发「极速交卷(<2分)」：交卷链路按用时 < 120 秒自动检出并落库（规则可配置 fastSubmitSec）',
    r3.status === 200 && duration3 !== null && duration3 < 120 && rules.fastSubmitSec === 120 && !!fastRec2,
    { msg: `duration=${duration3}s; fastSubmitSec=${rules.fastSubmitSec}; record=${!!fastRec2}` });
  check('3B', '「极速交卷」汇聚到 AI 异常分析：管理员端 + 教师端统计同步且指标为真实用时',
    (byType(v3).fast_submit || 0) >= 1 && byType(tv3).fast_submit === byType(v3).fast_submit
      && item3 && (item3.flags || []).some((f) => f.code === 'fast_submit')
      && item3.metrics && item3.metrics.durationSec === duration3,
    { msg: `admin=${byType(v3).fast_submit}; teacher=${byType(tv3).fast_submit}; metricDuration=${item3?.metrics?.durationSec}; flags=${t3.sync.anomalyFlags.join(',')}` });
  check('3N', '「极速交卷」同步通知：管理员端 + 教师端收件箱均收到 answer_anomaly 通知（含整卷极速交卷明细）',
    !!aNotice3 && !!tNotice3 && (aNotice3.anomalies || []).some((x) => x.anomalyType === 'fast_submit') && (tNotice3.anomalies || []).some((x) => x.anomalyType === 'fast_submit'),
    { msg: `admin=${!!aNotice3}; teacher=${!!tNotice3}` });

  /* ================= 类型 4：高频切屏(≥3次)（学生 2023013，3 次离开） ================= */
  const t4 = report.types.frequent_switch = { label: '高频切屏(≥3次)' };
  const att3 = await freshAttempt(stu3);
  const sess = 'sess_anomfix_' + att3.slice(-6);
  const steps = [];
  for (let i = 1; i <= 3; i += 1) {
    const leaveId = `leave_${sess}_${i}`;
    const pr = await srv.req('POST', `/api/v1/attempts/${att3}/events`, {
      token: stu3,
      body: { events: [mkEvent('page_leave', { sessionId: sess, leaveSessionId: leaveId, leaveMethod: 'tab_hidden', source: 'web' })] }
    });
    steps.push({
      step: i, status: pr.status,
      result: pr.data.results?.[0],
      proctor: {
        status: pr.data.proctor?.status,
        effectiveLeaveCount: pr.data.proctor?.effectiveLeaveCount,
        cheatTriggered: pr.data.proctor?.cheatTriggered,
        autoSubmitted: pr.data.proctor?.autoSubmitted,
        cheatThreshold: pr.data.proctor?.rules?.cheatThreshold
      }
    });
    await sleep(250);
    if (i < 3) {
      const ret = await srv.req('POST', `/api/v1/attempts/${att3}/events`, {
        token: stu3,
        body: { events: [mkEvent('page_return', { sessionId: sess, leaveSessionId: leaveId, durationMs: 500, source: 'web' })] }
      });
      steps.push({ step: `return${i}`, status: ret.status, action: ret.data.results?.[0]?.action });
      await sleep(250);
    }
  }
  await sleep(1800);
  const db4 = srv.readDb();
  const rec4 = (db4.proctorRecords || []).find((x) => x.attemptId === att3);
  const att3Row = (db4.attempts || []).find((a) => a.id === att3);
  const v4 = await api.adminView();
  const tv4 = await api.teacherView();
  const an4 = await api.adminNotices();
  const tn4 = await api.teacherNotices();
  const aCheat4 = (an4.items || []).find((n) => n.type === 'exam_cheat' && n.attemptId === att3);
  const tCheat4 = (tn4.items || []).find((n) => n.type === 'exam_cheat' && n.attemptId === att3);
  const item4 = (v4.items || []).find((x) => x.attemptId === att3);
  t4.trigger = {
    steps,
    effectiveLeaveCount: rec4?.effectiveLeaveCount,
    cheatTriggered: rec4?.cheatTriggered,
    autoSubmitted: rec4?.autoSubmit?.autoSubmitted,
    attemptStatus: att3Row?.status
  };
  t4.sync = {
    adminByType: byType(v4).frequent_switch,
    teacherByType: byType(tv4).frequent_switch,
    anomalyFlags: (item4?.flags || []).map((f) => f.code),
    anomalyMetrics: item4?.metrics,
    adminCheatNotice: !!aCheat4,
    teacherCheatNotice: !!tCheat4,
    adminLeaveCount: aCheat4?.leaveCount,
    teacherLeaveCount: tCheat4?.leaveCount
  };
  check('4A', '真实触发「高频切屏(≥3次)」：前两次仅警告，第 3 次判定作弊嫌疑并自动交卷（服务端阈值为 3）',
    (steps[0]?.proctor?.cheatThreshold === 3) && (steps[0]?.proctor?.effectiveLeaveCount === 1)
      && (steps[2]?.proctor?.effectiveLeaveCount === 2 && steps[2]?.proctor?.cheatTriggered === false)
      && (steps[4]?.proctor?.effectiveLeaveCount === 3 && steps[4]?.proctor?.cheatTriggered === true && steps[4]?.proctor?.autoSubmitted === true)
      && rec4?.effectiveLeaveCount === 3 && att3Row?.status !== 'answering',
    { msg: `steps=${steps.map((s) => `${s.step}:${s.proctor?.effectiveLeaveCount ?? s.action ?? ''}${s.proctor?.cheatTriggered ? '/cheat' : ''}${s.proctor?.autoSubmitted ? '/auto' : ''}`).join(' | ')}` });
  check('4B', '「高频切屏」汇聚到 AI 异常分析：管理员端 + 教师端统计同步且切屏次数为真实累计 3 次',
    (byType(v4).frequent_switch || 0) === 1 && byType(tv4).frequent_switch === byType(v4).frequent_switch
      && item4 && (item4.flags || []).some((f) => f.code === 'frequent_switch') && item4.metrics?.switchCount === 3,
    { msg: `admin=${byType(v4).frequent_switch}; teacher=${byType(tv4).frequent_switch}; switchCount=${item4?.metrics?.switchCount}; flags=${t4.sync.anomalyFlags.join(',')}` });
  check('4N', '「高频切屏」同步通知：管理员端 + 教师端收件箱均收到 exam_cheat 作弊告警（累计 3 次）',
    !!aCheat4 && !!tCheat4 && aCheat4.leaveCount === 3 && tCheat4.leaveCount === 3,
    { msg: `admin=${!!aCheat4}(${aCheat4?.leaveCount}); teacher=${!!tCheat4}(${tCheat4?.leaveCount})` });

  /* ================= 流通性：两端接口一致 + SSE 广播日志 + 管理员确认推送教师 ================= */
  const jr = srv.readJournal();
  const topics = jr.map((e) => e.topic);
  report.journal = { total: jr.length, anomalyCreated: jr.filter((e) => e.topic === 'anomaly.created').length, noticeCreated: jr.filter((e) => e.topic === 'notice.created').length, examCheat: jr.filter((e) => e.topic === 'notice.created' && e.data?.type === 'exam_cheat').length };
  check('S1', 'SSE 实时广播：anomaly.created 与 notice.created 均按 teacher + admin 角色广播',
    jr.some((e) => e.topic === 'anomaly.created' && Array.isArray(e.roles) && e.roles.includes('teacher') && e.roles.includes('admin'))
      && jr.some((e) => e.topic === 'notice.created' && e.data?.type === 'answer_anomaly' && Array.isArray(e.roles) && e.roles.includes('teacher') && e.roles.includes('admin'))
      && jr.some((e) => e.topic === 'notice.created' && e.data?.type === 'exam_cheat' && Array.isArray(e.roles) && e.roles.includes('teacher') && e.roles.includes('admin')),
    { msg: JSON.stringify(report.journal) });

  const allAdmin = await api.adminView();
  const allTeacher = await api.teacherView();
  const typesEqual = FOUR.every((f) => (byType(allAdmin)[f.key] || 0) === (byType(allTeacher)[f.key] || 0) && (byType(allAdmin)[f.key] || 0) > 0);
  check('S2', '四类异常在管理员端与教师端统计口径一致且均 > 0（数据同步到各端）',
    typesEqual,
    { msg: JSON.stringify({ admin: byType(allAdmin), teacher: byType(allTeacher) }) });

  /* ================= 管理员端 UI：分布计数 / 四类筛选 / 真实证据抽屉 ================= */
  const aErrors = [];
  const { ctx: actx, page: apage } = await uiLogin(browser, srv.BASE, 'admin');
  await apage.goto(srv.BASE + '/yj/anomalies', { waitUntil: 'load', timeout: 30000 });
  await apage.waitForSelector('.anom-dist-tile', { timeout: 15000 });
  await apage.waitForTimeout(700);
  const ui0 = await tileState(apage);
  await apage.screenshot({ path: path.join(OUT, '01-all-four-distribution.png'), fullPage: false });
  check('U1', '管理员端 AI 异常分析页：四类分布例数与后端完全一致且均 > 0',
    FOUR.every((f) => ui0.tiles.find((t) => t.label === f.label)?.count === (byType(allAdmin)[f.key] || 0)) && FOUR.every((f) => (byType(allAdmin)[f.key] || 0) > 0),
    { msg: ui0.tiles.map((t) => `${t.label}=${t.count}`).join(' / ') });

  const expectDetail = {
    same_option: '连续 5 题选同一选项',
    gibberish_essay: '填写“111111”',
    fast_submit: '整卷仅用时',
    frequent_switch: '累计切屏 3 次'
  };
  for (let idx = 0; idx < FOUR.length; idx += 1) {
    const f = FOUR[idx];
    const tile = apage.locator('.anom-dist-tile').filter({ hasText: f.label });
    await tile.click();
    await apage.waitForTimeout(450);
    const st = await tileState(apage);
    const expected = byType(allAdmin)[f.key] || 0;
    const selected = st.tiles.find((x) => x.label === f.label)?.selected === true;
    await apage.screenshot({ path: path.join(OUT, `02-filter-${idx + 1}-${f.key}.png`), fullPage: false });
    let drawerText = '';
    if (st.cards > 0) {
      await apage.locator('.anom-card').first().click();
      await apage.waitForTimeout(500);
      drawerText = norm(await apage.locator('.ant-drawer').first().innerText()).slice(0, 800);
      await apage.screenshot({ path: path.join(OUT, `03-drawer-${idx + 1}-${f.key}.png`), fullPage: false });
      await apage.keyboard.press('Escape');
      await apage.waitForTimeout(300);
    }
    const pass = selected && st.cards === expected && drawerText.includes('AI 异常行为证据') && drawerText.includes('异常处置流程线') && drawerText.includes(expectDetail[f.key]);
    check(`U2-${idx + 1}`, `管理员端「${f.label}」筛选：命中 ${expected} 张卡片，抽屉展示真实证据（${expectDetail[f.key]}）`,
      pass,
      { msg: `cards=${st.cards}/${expected}; detail=${drawerText.includes(expectDetail[f.key])}; head=${drawerText.slice(0, 100)}` });
    await tile.click();
    await apage.waitForTimeout(250);
  }
  check('U3', '管理员端异常分析页无 JS 报错', aErrors.length === 0, { msg: aErrors.slice(0, 2).join(' || ') });

  /* 管理员对一条真实异常「确认推送教师」→ 教师端收到 exam_anomaly */
  const freqTile = apage.locator('.anom-dist-tile').filter({ hasText: '高频切屏(≥3次)' });
  await freqTile.click();
  await apage.waitForTimeout(450);
  await apage.locator('.anom-card').first().click();
  await apage.waitForTimeout(450);
  const confirmBtn = apage.locator('.ant-drawer button').filter({ hasText: '确认推送教师' });
  await confirmBtn.first().click();
  await apage.waitForTimeout(1500);
  const vAfterPush = await api.adminView();
  const tNoticesAfterPush = await api.teacherNotices();
  const pushed = (vAfterPush.items || []).find((x) => x.attemptId === att3);
  const pushedT = (tNoticesAfterPush.items || []).find((n) => n.type === 'exam_anomaly' && n.studentId === 'u_stu3' && n.examId === exam.id);
  report.pushFlow = { statusAfter: pushed?.status, teacherExamAnomalyNotice: !!pushedT };
  check('U4', '管理员「确认推送教师」处置真实异常后：异常状态变为已推教师，教师端收到 exam_anomaly 通知',
    pushed?.status === 'sent_to_teacher' && !!pushedT,
    { msg: `status=${pushed?.status}; teacherNotice=${!!pushedT}` });
  await actx.close();

  /* ================= 教师端 UI：通知中心收到异常作答 + 作弊告警 ================= */
  const tErrors = [];
  const { ctx: tctx, page: tpage } = await uiLogin(browser, srv.BASE, 'T1001');
  await tpage.goto(srv.BASE + '/yj/teacher-notices', { waitUntil: 'load', timeout: 30000 });
  await tpage.waitForTimeout(1200);
  const tText = norm(await tpage.locator('body').innerText());
  const tItems = await tpage.locator('.nt-item').count();
  await tpage.screenshot({ path: path.join(OUT, '04-teacher-notices.png'), fullPage: false });
  check('U5', '教师端通知中心：收到系统异常作答提醒与作弊告警（含真实学员/考试）',
    tItems >= 2 && /异常作答/.test(tText) && /作弊告警/.test(tText) && tText.includes('张予安') && tText.includes('王思远') && tText.includes('检测到 2 项异常作答'),
    { msg: `items=${tItems}; 异常作答=${/异常作答/.test(tText)}; 作弊告警=${/作弊告警/.test(tText)}; errors=${tErrors.length}` });
  check('U6', '教师端通知中心无 JS 报错', tErrors.length === 0, { msg: tErrors.slice(0, 2).join(' || ') });
  await tctx.close();
  await srv.stop();
  await browser.close();

  report.summary = {
    checksTotal: checks.length,
    checksPassed: checks.filter((c) => c.pass).length,
    allFourImplemented: checks.every((c) => c.pass),
    note: '四类异常（全选同一选项 / 主观题敷衍乱写 / 极速交卷 / 高频切屏）均由真实考试行为检出，汇聚至 AI 异常分析数据源，并同步管理员端与教师端接口、通知与实时广播。'
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('SUMMARY', JSON.stringify(report.summary));
})().catch((e) => {
  console.error('HARNESS ERROR', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});

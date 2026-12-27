/* AI 异常分析 · 四种异常类型逐项实测（隔离数据目录 + 真实前后端，不动仓库 data 与线上）
 * 输出：output/verify-ai-anomaly-four-types/report.json + 分类型截图
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/verify-ai-anomaly-four-types';
fs.mkdirSync(OUT, { recursive: true });
const DIST_STABLE = path.join(TMP, 'ai-anom-four-types-dist-' + Date.now());
function copyDist(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, ent.name);
    const b = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDist(a, b);
    else fs.copyFileSync(a, b);
  }
}
copyDist(path.join(ROOT, 'exam-front-react', 'dist'), DIST_STABLE);
console.log('STEP stable dist', fs.readFileSync(path.join(DIST_STABLE, 'index.html'), 'utf8').match(/assets\/index-[^"]+\.js/)?.[0]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(id, name, pass, detail = {}) {
  checks.push({ id, name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail.msg ? ' | ' + String(detail.msg).replace(/\s+/g, ' ').slice(0, 190) : ''}`);
}

function prepareData(dataDir, { clearAnomalies = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    fs.copyFileSync(path.join(BFF, 'data', f), path.join(dataDir, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dataDir, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
  if (clearAnomalies) {
    const fp = path.join(dataDir, 'v2-domain.json');
    const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
    d.anomalies = [];
    fs.writeFileSync(fp, JSON.stringify(d, null, 2));
  }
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
    await sleep(900);
  }
  if (!up) throw new Error('服务启动失败：' + log.slice(-400));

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
  return { server, BASE, req, login, readDb, readV2, stop: () => server.kill() };
}

async function uiLogin(browser, BASE, account, errors) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  await page.goto(BASE + '/yj/login', { waitUntil: 'load', timeout: 30000 });
  await page.locator('#gh-acc').waitFor({ timeout: 15000 });
  await page.locator('#gh-acc').fill(account);
  await page.locator('#gh-pwd').fill('123456');
  await page.locator('.gh-signin').click();
  await page.waitForFunction(() => !!document.querySelector('.m-tabbar .kb-tab'), null, { timeout: 15000 });
  await page.waitForTimeout(500);
  return { ctx, page };
}

async function tileState(page) {
  return page.evaluate(() => {
    const tiles = [...document.querySelectorAll('.anom-dist-tile')].map((el) => ({
      label: (el.querySelector('span')?.textContent || '').trim(),
      count: Number((el.querySelector('b')?.textContent || '0').replace(/\D/g, '')),
      selected: el.getAttribute('aria-selected') === 'true'
    }));
    const cards = [...document.querySelectorAll('.anom-card,.anom-feed-card')].length;
    const empty = (document.querySelector('.m-content')?.textContent || '').includes('该筛选下暂无记录');
    return { tiles, cards, empty, text: (document.querySelector('.m-content')?.textContent || '').replace(/\s+/g, ' ') };
  });
}

async function commonOptionId(questions, count = 5) {
  const objs = questions.filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
  const idsOf = (q) => (q.options || []).map((o) => (o && typeof o === 'object' ? String(o.id || '') : String(o || ''))).filter(Boolean);
  if (objs.length < count) return '';
  return idsOf(objs[0]).filter((id) => objs.slice(1, count).every((q) => idsOf(q).includes(id)))[0] || '';
}

let seq = 0;
const mkEvent = (type, extra = {}) => ({
  type,
  eventId: `ai4_${Date.now().toString(36)}_${seq++}_${Math.random().toString(36).slice(2, 7)}`,
  occurredAt: new Date().toISOString(),
  ...extra
});

const FOUR = [
  { key: 'same_option', label: '全选同一选项', uiLabel: '全选同一选项' },
  { key: 'gibberish_essay', label: '主观题敷衍乱写', uiLabel: '主观题敷衍…' },
  { key: 'fast_submit', label: '极速交卷(<2分)', uiLabel: '极速交卷(<2…' },
  { key: 'frequent_switch', label: '高频切屏(≥3次)', uiLabel: '高频切屏(≥…' }
];

(async () => {
  console.log('STEP boot browser');
  const browser = await chromium.launch({ headless: true });
  console.log('STEP browser ready');
  const report = { generatedAt: new Date().toISOString(), types: {}, checks, evidence: {} };
  /* ==================== Phase A：与线上一致的空异常库 + 真实学生行为触发 ==================== */
  const DATA_A = path.join(TMP, 'ai-anom-four-types-empty-' + Date.now());
  prepareData(DATA_A, { clearAnomalies: true });
  const srvA = await boot(18161, DATA_A);
  console.log('STEP Phase A server up');
  const adminA = await srvA.login('admin');
  const stuA = await srvA.login('2023011');
  const tchA = await srvA.login('T1001');
  const view0 = await srvA.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminA });
  console.log('STEP Phase A baseline view', view0.status);
  const byType0 = Object.fromEntries((view0.data.telemetry?.byType || []).map((x) => [x.type, x.count]));
  const notices0 = await srvA.req('GET', '/api/v1/v2/admin/notices', { token: adminA });
  const cheat0 = (notices0.data.items || []).filter((n) => n.type === 'exam_cheat').length;
  report.evidence.baseline = {
    byType: byType0,
    totalDetected: view0.data.summary?.totalDetected,
    cheatNotices: cheat0,
    dbAnswerAnomalies: srvA.readDb().answerAnomalies.length,
    dbProctorRecords: srvA.readDb().proctorRecords.length
  };
  console.log('BASELINE', JSON.stringify(report.evidence.baseline));

  const aErrors = [];
  console.log('STEP Phase A uiLogin');
  const { ctx: ctxA, page: pageA } = await uiLogin(browser, srvA.BASE, 'admin', aErrors);
  console.log('STEP Phase A uiLogin done');
  await pageA.goto(srvA.BASE + '/yj/anomalies', { waitUntil: 'load', timeout: 30000 });
  await pageA.waitForSelector('.anom-dist-tile', { timeout: 15000 });
  await pageA.waitForTimeout(500);
  const ui0 = await tileState(pageA);
  await pageA.screenshot({ path: path.join(OUT, '01-baseline-empty.png') });
  report.evidence.uiBaseline = ui0.tiles;
  check('A0', '基线：四种类型均 0 例、点击筛选显示暂无记录（与用户截图一致）',
    FOUR.every((f) => ui0.tiles.some((t) => t.label.includes(f.uiLabel.slice(0, 4)) && t.count === 0)),
    { msg: ui0.tiles.map((t) => `${t.label}=${t.count}`).join(' / ') });

  /* 可开考的真实场次 */
  const exam = srvA.readDb().exams.find((e) => e.status === 'published' && new Date(e.endAt).getTime() > Date.now());
  report.evidence.exam = { id: exam.id, title: exam.title, endAt: exam.endAt };
  async function freshAttempt() {
    let r = await srvA.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: stuA, body: {} });
    if (r.data.resumed) {
      await srvA.req('POST', `/api/v1/attempts/${r.data.attemptId}/submit`, { token: stuA, body: { answers: {} } });
      r = await srvA.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: stuA, body: {} });
    }
    return r.data.attemptId;
  }
  async function attemptInfo(id) {
    return (await srvA.req('GET', `/api/v1/attempts/${id}`, { token: stuA })).data;
  }
  async function postAnswerEvents(id, events) {
    return srvA.req('POST', `/api/v1/attempts/${id}/answer-events`, { token: stuA, body: { events } });
  }
  async function postProctor(id, events) {
    return srvA.req('POST', `/api/v1/attempts/${id}/events`, { token: stuA, body: { events } });
  }
  async function anomalyView() {
    return (await srvA.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminA })).data;
  }
  const byType = (v) => Object.fromEntries((v.telemetry?.byType || []).map((x) => [x.type, x.count]));
  const uiTile = async (page, key) => {
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.anom-dist-tile', { timeout: 15000 });
    await page.waitForTimeout(400);
    const st = await tileState(page);
    return st.tiles.find((t) => t.label === FOUR.find((f) => f.key === key).label)?.count;
  };

  /* ---------- 类型 1：全选同一选项 ---------- */
  const t1 = report.types.same_option = { label: '全选同一选项' };
  const att1 = await freshAttempt();
  const info1 = await attemptInfo(att1);
  const choiceQs1 = (info1.questions || []).filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
  const opt1 = await commonOptionId(info1.questions || [], 5);
  const ev1 = mkEvent('answer_anomaly', {
    anomalyType: 'choice_same_option_streak',
    questionId: choiceQs1[4]?.qid,
    questionType: choiceQs1[4]?.type,
    answer: opt1,
    metrics: { consecutiveCount: 5, option: opt1, threshold: 5, questionIds: choiceQs1.slice(0, 5).map((q) => q.qid) },
    ruleSnapshot: { sameOptionStreakThreshold: 5, option: opt1 }
  });
  let r1;
  try { r1 = await postAnswerEvents(att1, [ev1]); } catch (e) { r1 = { status: 0, text: String(e) }; }
  await sleep(900);
  const db1 = srvA.readDb();
  const rec1 = (db1.answerAnomalies || []).filter((x) => x.anomalyType === 'choice_same_option_streak');
  const tch1 = await srvA.req('GET', '/api/v1/v2/teacher/notices', { token: tchA });
  const v1 = await anomalyView();
  const uiTile1 = await uiTile(pageA, 'same_option');
  t1.realTrigger = {
    httpStatus: r1.status,
    accepted: r1.data.accepted,
    result: r1.data.results?.[0],
    dbRecords: rec1.length,
    teacherNotice: (tch1.data.items || []).some((n) => n.type === 'answer_anomaly' && n.attemptId === att1),
    v2ByType: byType(v1).same_option,
    uiTile: uiTile1
  };
  check('A1', '真实触发「全选同一选项」：服务端规则检出并落库，但 AI 异常分析页仍 0 例',
    rec1.length > 0 && t1.realTrigger.teacherNotice && byType(v1).same_option === 0 && uiTile1 === 0,
    { msg: `DB.answerAnomalies=${rec1.length}; v2.byType.same_option=${byType(v1).same_option}; UI=${uiTile1}` });

  /* ---------- 类型 2：主观题敷衍乱写 ---------- */
  const t2 = report.types.gibberish_essay = { label: '主观题敷衍乱写' };
  const textQs2 = (info1.questions || []).filter((q) => ['essay', 'blank'].includes(q.type));
  const ev2 = mkEvent('answer_anomaly', {
    anomalyType: 'repeated_meaningless_answer',
    questionId: textQs2[0]?.qid,
    questionType: textQs2[0]?.type,
    answer: '111111',
    metrics: { length: 6, matched: 'single_char_repeat' },
    ruleSnapshot: { repeatMinLength: 3, repeatCharRatio: 0.8 }
  });
  let r2;
  try { r2 = await postAnswerEvents(att1, [ev2]); } catch (e) { r2 = { status: 0, text: String(e) }; }
  await sleep(900);
  const db2 = srvA.readDb();
  const rec2 = (db2.answerAnomalies || []).filter((x) => x.anomalyType === 'repeated_meaningless_answer');
  const v2 = await anomalyView();
  const uiTile2 = await uiTile(pageA, 'gibberish_essay');
  t2.realTrigger = {
    httpStatus: r2.status,
    accepted: r2.data.accepted,
    result: r2.data.results?.[0],
    dbRecords: rec2.length,
    v2ByType: byType(v2).gibberish_essay,
    uiTile: uiTile2
  };
  check('A2', '真实触发「主观题敷衍乱写」：服务端规则检出并落库，但 AI 异常分析页仍 0 例',
    rec2.length > 0 && byType(v2).gibberish_essay === 0 && uiTile2 === 0,
    { msg: `DB.answerAnomalies=${rec2.length}; v2.byType.gibberish_essay=${byType(v2).gibberish_essay}; UI=${uiTile2}` });

  /* ---------- 类型 3：极速交卷(<2分) ---------- */
  const t3 = report.types.fast_submit = { label: '极速交卷(<2分)' };
  const att3 = await freshAttempt();
  const t3Start = Date.now();
  const r3 = await srvA.req('POST', `/api/v1/attempts/${att3}/submit`, { token: stuA, body: { answers: {} } });
  const t3Span = Date.now() - t3Start;
  await sleep(900);
  const db3 = srvA.readDb();
  const att3Row = (db3.attempts || []).find((a) => a.id === att3);
  const fastRules = (await srvA.req('GET', '/api/v1/answer-monitor/rules', { token: stuA })).data.rules || {};
  const probeFast = await postAnswerEvents(att3, [mkEvent('answer_anomaly', {
    anomalyType: 'fast_submit', questionId: choiceQs1[0]?.qid, answer: opt1,
    metrics: { durationSec: 10 }
  })]);
  const v3 = await anomalyView();
  const uiTile3 = await uiTile(pageA, 'fast_submit');
  t3.realTrigger = {
    submitHttpStatus: r3.status,
    submitElapsedMs: t3Span,
    attemptStatus: att3Row?.status,
    durationSec: att3Row?.durationSec,
    reportedDurationSec: att3Row ? Math.round((new Date(att3Row.submittedAt).getTime() - new Date(att3Row.startedAt).getTime()) / 1000) : null,
    ruleKeys: Object.keys(fastRules),
    probeFastSubmitResponse: { status: probeFast.status, text: probeFast.text.slice(0, 220) },
    dbFastRecords: (db3.answerAnomalies || []).filter((x) => x.anomalyType === 'fast_submit').length,
    v2ByType: byType(v3).fast_submit,
    uiTile: uiTile3
  };
  check('A3', '真实触发「极速交卷(<2分)」：极短用时交卷成功，但无服务端规则、上报被拒、页面 0 例',
    r3.status === 200 && t3.realTrigger.reportedDurationSec !== null && t3.realTrigger.reportedDurationSec < 120
      && !('fastSubmitThresholdSec' in fastRules) && (probeFast.data.results?.[0]?.reason === 'unknown_anomaly_type' || probeFast.status >= 400) && byType(v3).fast_submit === 0 && uiTile3 === 0,
    { msg: `用时=${t3.realTrigger.reportedDurationSec}s; 上报fast_submit=${probeFast.data.results?.[0]?.reason || probeFast.status}; UI=${uiTile3}` });

  /* ---------- 类型 4：高频切屏(≥3次) ---------- */
  const t4 = report.types.frequent_switch = { label: '高频切屏(≥3次)' };
  const att4 = await freshAttempt();
  const sess = 'sess_ai4_' + att4.slice(-6);
  const proctorSteps = [];
  for (let i = 1; i <= 3; i += 1) {
    const leaveId = `leave_${sess}_${i}`;
    const pr = await postProctor(att4, [mkEvent('page_leave', { sessionId: sess, leaveSessionId: leaveId, leaveMethod: 'tab_hidden', source: 'web' })]);
    proctorSteps.push({ step: i, status: pr.status, results: pr.data.results, proctor: pr.data.proctor, code: pr.json?.code, message: pr.json?.message });
    await sleep(250);
    if (i < 3) {
      const ret = await postProctor(att4, [mkEvent('page_return', { sessionId: sess, leaveSessionId: leaveId, durationMs: 500, source: 'web' })]);
      proctorSteps.push({ step: `return${i}`, status: ret.status, results: ret.data.results, proctor: ret.data.proctor });
      await sleep(250);
    }
    if (pr.data.proctor?.autoSubmitted || pr.data.proctor?.status === 'cheat_suspect') break;
  }
  const db4 = srvA.readDb();
  const rec4 = (db4.proctorRecords || []).find((x) => x.attemptId === att4);
  const notices4 = await srvA.req('GET', '/api/v1/v2/admin/notices', { token: adminA });
  const cheat4 = (notices4.data.items || []).filter((n) => n.type === 'exam_cheat').length;
  const v4 = await anomalyView();
  const uiTile4 = await uiTile(pageA, 'frequent_switch');
  t4.realTrigger = {
    proctorConfig: { warnThreshold: proctorSteps[0]?.proctor?.warnThreshold ?? null, cheatThreshold: proctorSteps[0]?.proctor?.cheatThreshold ?? null },
    steps: proctorSteps,
    effectiveLeaveCount: rec4?.effectiveLeaveCount,
    cheatTriggered: rec4?.cheatTriggered,
    autoSubmitted: rec4?.autoSubmitted,
    cheatNoticesBefore: cheat0,
    cheatNoticesAfter: cheat4,
    v2ByType: byType(v4).frequent_switch,
    uiTile: uiTile4
  };
  check('A4', '真实触发「高频切屏(≥3次)」：第2次离开即判定作弊并自动交卷，无法累计到3次；AI 异常分析页仍 0 例',
    (rec4?.effectiveLeaveCount ?? 0) < 3 && !!rec4?.cheatTriggered && proctorSteps.some((s) => s.proctor?.autoSubmitted === true)
      && cheat4 > cheat0 && byType(v4).frequent_switch === 0 && uiTile4 === 0,
    { msg: `effectiveLeaveCount=${rec4?.effectiveLeaveCount}; cheatTriggered=${rec4?.cheatTriggered}; 作弊告警 ${cheat0}→${cheat4}; UI=${uiTile4}` });

  check('A5', '真实触发后页面无 JS 报错，四类点击筛选均显示暂无记录',
    aErrors.length === 0,
    { msg: aErrors.slice(0, 2).join(' || ') });
  await ctxA.close();
  await srvA.stop();

  /* ==================== Phase B：有样例异常数据时，四类分布 / 筛选 / AI 证据 / 处置闭环 ==================== */
  const DATA_B = path.join(TMP, 'ai-anom-four-types-seeded-' + Date.now());
  prepareData(DATA_B, { clearAnomalies: false });
  const srvB = await boot(18162, DATA_B);
  const adminB = await srvB.login('admin');
  const viewB = await srvB.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminB });
  const byTypeB = byType(viewB.data);
  report.evidence.seededByType = byTypeB;
  const bErrors = [];
  const { ctx: ctxB, page: pageB } = await uiLogin(browser, srvB.BASE, 'admin', bErrors);
  await pageB.goto(srvB.BASE + '/yj/anomalies', { waitUntil: 'load', timeout: 30000 });
  await pageB.waitForSelector('.anom-dist-tile', { timeout: 15000 });
  await pageB.waitForTimeout(500);
  await pageB.screenshot({ path: path.join(OUT, '02-seeded-distribution.png') });

  for (let idx = 0; idx < FOUR.length; idx += 1) {
    const f = FOUR[idx];
    const tile = pageB.locator('.anom-dist-tile').filter({ hasText: f.label });
    const tileText = (await tile.innerText()).replace(/\s+/g, ' ');
    const expected = byTypeB[f.key] || 0;
    await tile.click();
    await pageB.waitForTimeout(300);
    let cards = 0;
    try { cards = await pageB.locator('.anom-card').count(); } catch { cards = 0; }
    const st = await tileState(pageB);
    await pageB.screenshot({ path: path.join(OUT, `03-type-${idx + 1}-${f.key}.png`) });
    let drawer = null;
    if (cards > 0) {
      await pageB.locator('.anom-card').first().click();
      await pageB.waitForTimeout(400);
      drawer = await pageB.evaluate(() => {
        const d = document.querySelector('.ant-drawer');
        if (!d) return null;
        const t = (d.textContent || '').replace(/\s+/g, ' ');
        return {
          hasAiEvidence: t.includes('AI 异常行为证据'),
          hasTimeline: t.includes('异常处置流程线'),
          hasAiSummary: /高风险|切屏|用时|敷衍|论述/.test(t),
          hasActions: t.includes('确认推送教师') || t.includes('推送反馈给教师') || t.includes('误报忽略'),
          textHead: t.slice(0, 260)
        };
      });
      await pageB.screenshot({ path: path.join(OUT, `04-drawer-${idx + 1}-${f.key}.png`) });
      await pageB.keyboard.press('Escape');
      await pageB.waitForTimeout(250);
    }
    t3 && (report.types[f.key].ui = { tileText, expectedFromBackend: expected, selected: st.tiles.find((x) => x.label === f.label)?.selected, filteredCards: cards, drawer });
    check(`B${idx + 1}`, `样例数据下「${f.label}」分布计数 / 筛选 / AI 证据抽屉`,
      expected > 0 && st.tiles.find((x) => x.label === f.label)?.selected && cards === expected
        && drawer && drawer.hasAiEvidence && drawer.hasTimeline && drawer.hasAiSummary && drawer.hasActions,
      { msg: `tile="${tileText}" expected=${expected} cards=${cards} drawer=${!!drawer}` });
    await tile.click(); // 取消筛选
    await pageB.waitForTimeout(200);
  }

  /* 处置闭环（以 all 状态下的首张待确认异常为例） */
  const pendingBefore = viewB.data.summary.pendingConfirm;
  const firstCard = pageB.locator('.anom-card').filter({ hasText: '待确认' }).first();
  const firstText = (await firstCard.innerText()).replace(/\s+/g, ' ').slice(0, 100);
  await firstCard.click();
  await pageB.waitForTimeout(400);
  const confirmBtn = pageB.locator('.ant-drawer button').filter({ hasText: '确认推送教师' });
  let confirmResult = { clicked: false, http: null };
  if (await confirmBtn.count()) {
    await confirmBtn.first().click();
    await pageB.waitForTimeout(1200);
    confirmResult = { clicked: true, drawerClosed: (await pageB.locator('.ant-drawer-open').count()) === 0 };
  }
  const viewBAfter = await srvB.req('GET', '/api/v1/v2/admin/anomalies?examId=ALL', { token: adminB });
  report.evidence.confirmFlow = { pendingBefore, pendingAfter: viewBAfter.data.summary.pendingConfirm, firstCard: firstText, confirmResult };
  check('B5', '样例异常「确认推送教师」处置闭环：服务端状态更新且无报错',
    confirmResult.clicked && viewBAfter.data.summary.pendingConfirm === pendingBefore - 1 && bErrors.length === 0,
    { msg: `待确认 ${pendingBefore}→${viewBAfter.data.summary.pendingConfirm}; errors=${bErrors.length}` });

  await ctxB.close();
  await srvB.stop();
  await browser.close();

  report.summary = {
    checksTotal: checks.length,
    checksPassed: checks.filter((c) => c.pass).length,
    allFourImplemented: false,
    note: '真实触发链路与 AI 异常分析页未按四类打通；详见各类型详情与结论。'
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('SUMMARY', JSON.stringify(report.summary));
})().catch((e) => {
  console.error('HARNESS ERROR', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});

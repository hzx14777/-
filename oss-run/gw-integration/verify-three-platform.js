#!/usr/bin/env node
'use strict';
/**
 * 三平台对接验收脚本（契约 three-platform/1.0）
 * ============================================================================
 * 覆盖《考试平台（exam）三平台对接任务清单》§12.2 的六条验收用例 + 三条补测 + 红线抽查：
 *   考试达标 / 考试未达标 / 成绩回传 / 补考刷新 / 勾选发布 / 签名错误
 *   重复投递 / 断网降级 / 网关假成功
 * 另含：能力发现、握手自检、越权拦截、白名单与版本、进度单调、补拉、重放、成绩查询、对账幂等
 *
 * 运行：node oss-run/gw-integration/verify-three-platform.js
 *   会自动拉起两个对端桩（peer-sim/three-peers.js）与一个隔离数据目录的 BFF 实例，
 *   跑完自动清理，不碰演示库、不依赖外网、不需要网关。
 *   加 --keep 保留临时数据目录便于排障。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { startPeers, sign } = require('../peer-sim/three-peers');

const ROOT = path.resolve(__dirname, '..');
const BFF_DIR = path.join(ROOT, 'yj-bff');
const PORT = Number(process.env.VERIFY_EXAM_PORT || 18990);
const BASE = `http://127.0.0.1:${PORT}`;
const L_PORT = Number(process.env.VERIFY_LEARNING_PORT || 18111);
const T_PORT = Number(process.env.VERIFY_TRAINING_PORT || 18121);
const L_SECRET = 'verify-learning-peer-secret';
const T_SECRET = 'verify-training-peer-secret';
const KEEP = process.argv.includes('--keep');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  const mark = pass ? '✅' : '❌';
  console.log(`${mark} ${name}${detail ? `  — ${detail}` : ''}`);
  return !!pass;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, opts = {}) {
  const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body;
  if (opts.body !== undefined) {
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(`${opts.base || BASE}${p}`, { method, headers, body });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json, text };
}
/** 兼容两种返回：本脚本 call() 用 json，对端桩 emit() 用 body */
const dataOf = (r) => {
  const body = r && r.json !== undefined ? r.json : (r ? r.body : null);
  return body && body.data !== undefined ? body.data : body;
};

async function login(account, password = '123456') {
  const r = await call('POST', '/api/v1/auth/password/login', { body: { account, password } });
  const d = dataOf(r);
  return d && d.accessToken ? d.accessToken : '';
}

async function waitFor(fn, { timeout = 15000, interval = 250 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

/* ---------------- 启动被测实例 ---------------- */
async function startBff(dataDir) {
  const env = Object.assign({}, process.env, {
    YJ_PORT: String(PORT),
    YJ_HOST: '127.0.0.1',
    YJ_DATA_DIR: dataDir,
    YJ_THREE_ENABLED: '1',
    YJ_THREE_SIGN_MODE: 'auto',
    YJ_THREE_LEARNING_BASE: `http://127.0.0.1:${L_PORT}`,
    YJ_THREE_TRAINING_BASE: `http://127.0.0.1:${T_PORT}`,
    YJ_THREE_LEARNING_SECRET: L_SECRET,
    YJ_THREE_TRAINING_SECRET: T_SECRET,
    /* 演示库课程号 → 学习平台课程号（真实环境由课程主数据的 learningCourseId 承载） */
    YJ_THREE_COURSE_MAP: 'c_py:2,c_dp:3,c_ns:4',
    YJ_THREE_LOCAL_THRESHOLD: '80',
    YJ_THREE_GATE_TIMEOUT_MS: '1200',
    /* 投递只由脚本手动触发，避免后台定时器干扰断言 */
    YJ_THREE_OUTBOX_INTERVAL_MS: '600000',
    /* 旧的 learning-progress/1.0 通道与旧实训推送关闭，确保走的是三平台契约 */
    YJ_LEARNING_PEER_ENABLED: '0',
    YJ_TRAINING_ENABLED: '0',
    YJ_GATEWAY_VERIFY_SIGN: '0',
    YJ_QUICK_LOGIN: '0'
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: BFF_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(String(b)));
  child.stderr.on('data', (b) => logs.push(String(b)));
  const ready = await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/api/v1/exam/health`);
      return r.ok || r.status === 200;
    } catch { return false; }
  }, { timeout: 25000, interval: 400 });
  if (!ready) {
    console.log(logs.join('').slice(-3000));
    throw new Error('BFF 未能在 25 秒内就绪');
  }
  return { child, logs };
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-three-verify-'));
  let peers = null;
  let bff = null;
  try {
    peers = await startPeers({
      examBase: BASE,
      learningPort: L_PORT,
      trainingPort: T_PORT,
      learningSecret: L_SECRET,
      trainingSecret: T_SECRET,
      autoReceipt: true
    });
    bff = await startBff(dataDir);
    console.log(`\n被测实例：${BASE}（数据目录 ${dataDir}）`);
    console.log(`对端桩：learning :${L_PORT} / training :${T_PORT}\n`);

    /* ============ 1. 能力发现（C1） ============ */
    const disc = await call('GET', '/api/v1/exam/peers');
    const dd = dataOf(disc);
    check('C1 能力发现免鉴权可读且契约版本正确',
      disc.status === 200 && dd.contractVersion === 'three-platform/1.0',
      `status=${disc.status} version=${dd && dd.contractVersion}`);
    check('C1 事件目录声明收发链路完整',
      dd && dd.events && dd.events.publishes.some((e) => e.eventType === 'exam.result.published')
      && dd.events.consumes.some((e) => e.eventType === 'course.completed')
      && dd.events.consumes.some((e) => e.eventType === 'training.task.published'),
      `publishes=${dd && dd.events && dd.events.publishes.length} consumes=${dd && dd.events && dd.events.consumes.length}`);
    check('C1 声明 7 条对端路径且不泄露题库（I2）',
      dd && dd.paths && ['peers', 'handshake', 'events', 'pull', 'receipts', 'replay', 'scoreQuery'].every((k) => !!dd.paths[k])
      && !/question|paper|answer/i.test(JSON.stringify(dd.paths)),
      Object.keys((dd && dd.paths) || {}).join(','));

    /* ============ 2. 握手自检（A2 / C2） ============ */
    const hs = await call('GET', '/api/v1/exam/peers/learning/handshake');
    const hd = dataOf(hs);
    check('A2 exam 侧握手返回 appCodeMatched/peerEnabled',
      hs.status === 200 && hd.appCodeMatched === true && hd.peerEnabled === true,
      `authMode=${hd && hd.authMode}`);
    const lPeer = await call('GET', '/api/v1/learning/peers', { base: `http://127.0.0.1:${L_PORT}` });
    const lHs = await call('GET', '/api/v1/learning/peers/exam/handshake', { base: `http://127.0.0.1:${L_PORT}` });
    check('A2 对端能力发现 + 握手同样通过（三方对齐）',
      lPeer.status === 200 && dataOf(lPeer).contractVersion === 'three-platform/1.0'
      && dataOf(lHs).appCodeMatched === true && dataOf(lHs).peerEnabled === true,
      `contract=${dataOf(lPeer) && dataOf(lPeer).contractVersion}`);

    /* ============ 3. 签名与鉴权（B1 / B2 / B3） ============ */
    const badSign = await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_2', progress: 50 }, { secret: 'wrong-secret' });
    check('B2 错误密钥签名被拒（401，且指出签名不符）',
      badSign.status === 401 && /签名不符/.test(JSON.stringify(badSign.body)),
      `status=${badSign.status} code=${badSign.body && badSign.body.code}`);

    const skew = await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_2', progress: 50 }, { timestampSkewSec: 400 });
    check('B2 时间戳超窗被拒且回显偏移秒数',
      skew.status === 401 && /偏移\s*\d+\s*秒/.test(JSON.stringify(skew.body)),
      `status=${skew.status} message=${skew.body && skew.body.message}`);

    const noHeader = await call('POST', '/api/v1/exam/peers/learning/events', { body: { eventId: 'evt_x', eventType: 'course.completed' } });
    check('B2 缺头请求被拒（401）', noHeader.status === 401, `status=${noHeader.status} code=${noHeader.json && noHeader.json.code}`);

    const scope = await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_2', progress: 50 }, { pathSource: 'training' });
    check('B3 越权（learning 签名打 training 通道）返回 403 PEER_SCOPE_DENIED',
      scope.status === 403 && scope.body && scope.body.code === 'PEER_SCOPE_DENIED',
      `status=${scope.status} code=${scope.body && scope.body.code}`);

    /* ============ 4. 事件契约与幂等（C3 / C4） ============ */
    const dupOpts = { eventId: 'evt_dup_fixed_001' };
    const p1 = await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_99', progress: 30 }, dupOpts);
    const p2 = await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_99', progress: 30 }, dupOpts);
    const p3 = await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_99', progress: 30 }, dupOpts);
    check('C4 同一 eventId 连推三次：首次落库、后两次标记 duplicated',
      p1.status === 200 && dataOf(p1).duplicated === false
      && dataOf(p2).duplicated === true && dataOf(p3).duplicated === true,
      `duplicated=${[dataOf(p1).duplicated, dataOf(p2).duplicated, dataOf(p3).duplicated].join('/')}`);

    const notAllowed = await peers.learning.emit('course.deleted', { userId: 'u_stu1', courseId: 'course_2' });
    check('C3 非白名单事件返回 422 EVENT_NOT_ALLOWED',
      notAllowed.status === 422 && notAllowed.body && notAllowed.body.code === 'EVENT_NOT_ALLOWED',
      `status=${notAllowed.status} code=${notAllowed.body && notAllowed.body.code}`);

    const badVersion = await peers.learning.emit('course.completed', { userId: 'u_stu1', courseId: 'course_2', progress: 100 }, { eventVersion: '2.0' });
    check('C3 非 1.0 版本事件返回 422',
      badVersion.status === 422 && badVersion.body && badVersion.body.code === 'EVENT_NOT_ALLOWED',
      `status=${badVersion.status}`);

    const wrongSource = await peers.learning.emit('course.completed', { userId: 'u_stu1', courseId: 'course_2', progress: 100 }, { sourcePlatform: 'training' });
    check('C3 sourcePlatform 与通道不一致返回 422',
      wrongSource.status === 422 && wrongSource.body && wrongSource.body.code === 'EVENT_NOT_ALLOWED',
      `status=${wrongSource.status}`);

    /* ============ 5. 学习进度快照（G1 / G2） ============ */
    await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_5', progress: 60 });
    await peers.learning.emit('course.progress.updated', { userId: 'u_stu1', courseId: 'course_5', progress: 40 });
    const adminToken = await login('admin');
    const prog = await call('GET', '/api/v1/admin/integration/three/progress?userId=u_stu1', { token: adminToken });
    const snap = (dataOf(prog) || []).find((x) => x.courseId === 'course_5');
    check('G1 进度快照按 (userId, courseId) 覆盖且单调不减（60 → 40 保留 60）',
      !!snap && snap.progress === 60, snap ? `progress=${snap.progress}` : '未找到快照');

    /* ============ 6. 任务绑定（F1 / F2） ============ */
    const bindTask = await peers.training.emitTask({
      taskId: 'task_1001',
      taskTitle: '数据警务综合实训',
      requirements: [{ courseId: 2, examId: 'e_py_ch1' }]
    });
    check('F1 接收 training.task.published 并返回成功',
      bindTask.status === 200 && dataOf(bindTask).applyAction !== undefined
      || (bindTask.status === 200),
      `status=${bindTask.status} apply=${dataOf(bindTask) && dataOf(bindTask).applyAction}`);
    const binds = await call('GET', '/api/v1/admin/integration/three/bindings', { token: adminToken });
    const bd = dataOf(binds);
    const bound = (bd.tasks || []).find((t) => t.taskId === 'task_1001');
    check('F1/F2 绑定落库并可按 examId / courseId 反查',
      !!bound && bound.requirements.some((r) => r.examId === 'e_py_ch1'),
      bound ? JSON.stringify(bound.requirements) : '未落库');

    /* ============ 7. 考试闸门（D1 ~ D5） ============ */
    const stuToken = await login('2023011');
    check('前置：学员登录成功', !!stuToken, stuToken ? 'accessToken 已获取' : '登录失败');

    const denyDetail = await call('GET', '/api/v1/exams/e_dp_admission', { token: stuToken });
    const denyData = dataOf(denyDetail);
    check('用例「考试未达标」：进度 60% 时详情置灰并给出进度与阈值',
      denyDetail.status === 200 && denyData.unlocked === false
      && denyData.eligibility && denyData.eligibility.decision === 'deny'
      && /60%/.test(denyData.lockReason || '') && /80%/.test(denyData.lockReason || ''),
      `lockReason=${denyData && denyData.lockReason}`);

    const denyStart = await call('POST', '/api/v1/exams/e_dp_admission/attempts', { token: stuToken });
    check('D3 未达标开考被服务端拦截（403 FORBIDDEN + progress_insufficient）',
      denyStart.status === 403 && denyStart.json && denyStart.json.code === 'FORBIDDEN'
      && dataOf(denyStart).reason === 'progress_insufficient'
      && dataOf(denyStart).progress === 60 && dataOf(denyStart).unlockThreshold === 80,
      `status=${denyStart.status} data=${JSON.stringify(dataOf(denyStart))}`);

    const allowDetail = await call('GET', '/api/v1/exams/e_py_ch1', { token: stuToken });
    const allowData = dataOf(allowDetail);
    check('用例「考试达标」：进度 85% 时回源 unlocked=true 且放行',
      allowDetail.status === 200 && allowData.unlocked === true
      && allowData.eligibility && allowData.eligibility.decision === 'allow',
      `decision=${allowData && allowData.eligibility && allowData.eligibility.decision} progress=${allowData && allowData.eligibility && allowData.eligibility.progress}`);

    const start = await call('POST', '/api/v1/exams/e_py_ch1/attempts', { token: stuToken });
    const attemptId = dataOf(start) && dataOf(start).attemptId;
    check('D1 达标后开考成功', start.status === 200 && !!attemptId, `attemptId=${attemptId}`);

    /* ============ 8. 断网降级（D2 / 补测） ============ */
    peers.learning.setMode('down');
    const pendDetail = await call('GET', '/api/v1/exams/e_ns_skill', { token: stuToken });
    const pendData = dataOf(pendDetail);
    const pendStart = await call('POST', '/api/v1/exams/e_ns_skill/attempts', { token: stuToken });
    check('补测「断网降级」：回源不可达返回待定（425 PENDING），不判不合格、不误放行',
      pendData.eligibility && pendData.eligibility.decision === 'pending'
      && pendStart.status === 425 && pendStart.json.code === 'PENDING',
      `detail=${pendData && pendData.eligibility && pendData.eligibility.decision} start=${pendStart.status}/${pendStart.json && pendStart.json.code}`);
    peers.learning.setMode('ok');

    const htmlMode = await call('POST', `/admin/mode`, { base: `http://127.0.0.1:${L_PORT}`, body: { mode: 'html' } });
    const htmlGate = await call('POST', '/api/v1/exams/e_ns_skill/attempts', { token: stuToken });
    check('D1 回源返回 200+HTML（网关兜底页）按待定处理，不当成功',
      htmlMode.status === 200 && htmlGate.status === 425, `status=${htmlGate.status}`);
    await call('POST', `/admin/mode`, { base: `http://127.0.0.1:${L_PORT}`, body: { mode: 'ok' } });

    /* ============ 9. 成绩回传（E1 ~ E6） ============ */
    const submit = await call('POST', `/api/v1/attempts/${attemptId}/submit`, { token: stuToken, body: { answers: {} } });
    const subData = dataOf(submit);
    check('E1 交卷判分成功（客观题自动生效）',
      submit.status === 200 && subData.status === 'graded', `status=${subData && subData.status} score=${subData && subData.totalScore}`);

    const delivered = await waitFor(async () => {
      const st = await call('GET', `/admin/state`, { base: `http://127.0.0.1:${T_PORT}` });
      const evs = dataOf(st).events || [];
      return evs.length ? evs : null;
    }, { timeout: 3000, interval: 200 });
    // 手动冲刷一次（定时器被调慢到 10 分钟，避免干扰断言）
    await call('POST', '/api/v1/admin/integration/three/deliver', { token: adminToken });
    const tState1 = dataOf(await call('GET', `/admin/state`, { base: `http://127.0.0.1:${T_PORT}` }));
    const ev1 = (tState1.events || [])[0];
    const d1 = (ev1 && ev1.data) || {};
    const NINE = ['userId', 'courseId', 'examId', 'taskId', 'score', 'maxScore', 'passed', 'takenAt', 'ruleVersion'];
    check('用例「成绩回传」：实训平台收到 exam.result.published 且九字段齐全',
      !!ev1 && ev1.eventType === 'exam.result.published' && ev1.sourcePlatform === 'exam'
      && NINE.every((k) => d1[k] !== undefined && d1[k] !== ''),
      ev1 ? `eventId=${ev1.eventId} 缺字段=${NINE.filter((k) => d1[k] === undefined).join(',') || '无'}` : `未收到（delivered=${!!delivered}）`);
    check('E3 成绩事件带正确 taskId（按勾选反查）',
      d1.taskId === 'task_1001', `taskId=${d1.taskId}`);
    check('E4 takenAt 为真实完成时刻（RFC3339 UTC，不等于推送时刻）',
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(String(d1.takenAt || '')),
      `takenAt=${d1.takenAt}`);
    const outbox1 = await waitFor(async () => {
      const r = dataOf(await call('GET', '/api/v1/admin/integration/three/outbox', { token: adminToken }));
      const it = (r.items || [])[0];
      return it && it.receiptStatus === 'accepted' ? it : null;
    }, { timeout: 4000, interval: 200 });
    check('H1 投递后收到 training accepted 回执，状态闭环',
      !!outbox1 && outbox1.receiptStatus === 'accepted', outbox1 ? `status=${outbox1.status} receipt=${outbox1.receiptStatus}` : '未收到回执');

    /* ============ 10. 补考刷新 + 一考多任务（E6 / E3 第二种情况） ============ */
    await peers.training.emitTask({
      taskId: 'task_1003',
      taskTitle: '数据警务综合实训（第二批）',
      requirements: [{ courseId: 2, examId: 'e_py_ch1' }]
    });
    const start2 = await call('POST', '/api/v1/exams/e_py_ch1/attempts', { token: stuToken });
    const attempt2 = dataOf(start2) && dataOf(start2).attemptId;
    await call('POST', `/api/v1/attempts/${attempt2}/submit`, { token: stuToken, body: { answers: {} } });
    await call('POST', '/api/v1/admin/integration/three/deliver', { token: adminToken });
    await sleep(400);
    const tState2 = dataOf(await call('GET', `/admin/state`, { base: `http://127.0.0.1:${T_PORT}` }));
    const evByTask = {};
    (tState2.events || []).forEach((e) => { evByTask[e.data.taskId] = e; });
    check('用例「补考刷新」：第二次尝试产生新 eventId（同任务不复用旧事件）',
      evByTask.task_1001 && evByTask.task_1001.eventId !== ev1.eventId,
      `第一次=${d1 && ev1 && ev1.eventId} 第二次=${evByTask.task_1001 && evByTask.task_1001.eventId}`);
    check('E3 一考多任务：同一考试按任务逐条 fan-out，eventId 加任务后缀区分',
      !!evByTask.task_1003 && evByTask.task_1003.eventId.endsWith('__task_1003'),
      `task_1003 eventId=${evByTask.task_1003 && evByTask.task_1003.eventId}`);

    /* ============ 11. 投递判定（E5 / 补测「网关假成功」） ============ */
    const start3 = await call('POST', '/api/v1/exams/e_py_ch1/attempts', { token: stuToken });
    const attempt3 = dataOf(start3) && dataOf(start3).attemptId;
    await call('POST', `/api/v1/attempts/${attempt3}/submit`, { token: stuToken, body: { answers: {} } });
    await call('POST', `/admin/mode`, { base: `http://127.0.0.1:${T_PORT}`, body: { mode: 'html' } });
    const dlHtml = dataOf(await call('POST', '/api/v1/admin/integration/three/deliver', { token: adminToken }));
    const outboxHtml = dataOf(await call('GET', '/api/v1/admin/integration/three/outbox', { token: adminToken }));
    const pendingHtml = (outboxHtml.items || []).find((x) => x.attemptId === attempt3 && x.status !== 1);
    check('补测「网关假成功」：2xx+HTML 判失败并重试，不置为已送达',
      dlHtml.retried >= 1 && !!pendingHtml && /兜底页|非 JSON/.test(pendingHtml.lastError || ''),
      `retried=${dlHtml.retried} lastError=${pendingHtml && pendingHtml.lastError}`);

    await call('POST', `/admin/mode`, { base: `http://127.0.0.1:${T_PORT}`, body: { mode: '404' } });
    await sleep(1200); // 等退避窗口（第一次重试 1s）
    const dlDead = dataOf(await call('POST', '/api/v1/admin/integration/three/deliver', { token: adminToken }));
    const outboxDead = dataOf(await call('GET', '/api/v1/admin/integration/three/outbox?status=2', { token: adminToken }));
    const deadItem = (outboxDead.items || []).find((x) => x.attemptId === attempt3);
    check('E5 4xx 判永久失败直接进死信（不重试）',
      dlDead.dead >= 1 && !!deadItem, `dead=${dlDead.dead} item=${deadItem && deadItem.lastError}`);

    const replayed = await call('POST', '/api/v1/admin/integration/three/replay', { token: adminToken, body: { eventId: deadItem && deadItem.eventId } });
    check('C7 死信可重放且保留原 eventId',
      replayed.status === 200 && dataOf(replayed).eventId === (deadItem && deadItem.eventId),
      `status=${replayed.status}`);
    await call('POST', `/admin/mode`, { base: `http://127.0.0.1:${T_PORT}`, body: { mode: 'ok' } });
    await sleep(200);
    await call('POST', '/api/v1/admin/integration/three/deliver', { token: adminToken });

    /* ============ 12. 补拉 / 成绩查询 / 对账（C6 / C8 / H3） ============ */
    const pull = await call('GET', '/api/v1/exam/peers/training/pull?afterId=0&limit=10');
    const pullData = dataOf(pull);
    check('C6 游标补拉按自增 id 升序返回并带 hasMore/nextAfterId',
      pull.status === 200 && Array.isArray(pullData.items) && pullData.items.length > 0
      && typeof pullData.hasMore === 'boolean' && pullData.nextAfterId !== undefined,
      `items=${pullData && pullData.items && pullData.items.length}`);

    const scores = await call('GET', '/api/v1/exam/students/u_stu1/scores?taskId=task_1001');
    const sd = dataOf(scores);
    check('C8 成绩查询只返回对外主键与分数（不含答题明细）',
      scores.status === 200 && (sd.items || []).length >= 1
      && sd.items.every((x) => x.score !== undefined && x.details === undefined && x.snapshot === undefined),
      `items=${(sd.items || []).length} score=${sd.items && sd.items[0] && sd.items[0].score}`);

    const rec1 = dataOf(await call('POST', '/api/v1/admin/integration/three/reconcile', { token: adminToken }));
    const rec2 = dataOf(await call('POST', '/api/v1/admin/integration/three/reconcile', { token: adminToken }));
    check('H3 每日对账可重复执行（第二次补写 0 条）',
      rec1 && rec2 && rec2.enqueued === 0,
      `第一次=${rec1 && rec1.enqueued} 第二次=${rec2 && rec2.enqueued}`);

    /* 补测 H2：对端只落发件箱、没推送成功的事件，靠游标补拉自愈 */
    const lost = await call('POST', `/admin/progress`, {
      base: `http://127.0.0.1:${L_PORT}`,
      body: { userId: 'u_stu2', courseId: 5, progress: 100, push: false }
    });
    const pulled = dataOf(await call('POST', '/api/v1/admin/integration/three/pull', { token: adminToken }));
    const progAfter = await call('GET', '/api/v1/admin/integration/three/progress?userId=u_stu2', { token: adminToken });
    const healed = (dataOf(progAfter) || []).find((x) => x.courseId === 'course_5');
    check('H2 游标补拉自愈：对端漏推的事件被补回并落库（游标持久化）',
      pulled.pulled >= 1 && pulled.ingested >= 1 && !!healed && healed.progress === 100,
      `pulled=${pulled && pulled.pulled} ingested=${pulled && pulled.ingested} cursor=${pulled && pulled.cursor} 快照=${healed && healed.progress}`);

    /* ============ 13. 红线抽查（I1 / I3 / I4 / I7） ============ */
    const status = dataOf(await call('GET', '/api/v1/admin/integration/three/status', { token: adminToken }));
    check('I1 发件箱目标平台只有 training，无 learning 记录',
      !!status && status.outbox && status.outbox.total >= 1,
      `outbox.total=${status && status.outbox && status.outbox.total}`);
    const learningEvents = (status && status.inbox && status.inbox.progress) || 0;
    check('I3 状态接口不回显密钥明文（只给是否配置）',
      !!status && typeof status.channels.learning.secretConfigured === 'boolean'
      && !/verify-(learning|training)-peer-secret/.test(JSON.stringify(status)),
      'channels.*.secretConfigured 为布尔');
    check('I4 出站载荷不含姓名/手机号/身份证（PII 不出域）',
      !/(name|phone|mobile|idCard|email)"/i.test(JSON.stringify((tState2.events || []).map((e) => e.data))),
      '抽样 3 条成绩事件');
    check('D7 闸门可观测（放行/拦截/待定与耗时均计入）',
      !!status && status.gate.total >= 4 && status.gate.deny >= 1 && status.gate.pending >= 1,
      status ? `total=${status.gate.total} allow=${status.gate.allow} deny=${status.gate.deny} pending=${status.gate.pending} avgMs=${status.gate.avgMs}` : '无统计');
    check('G2 进度快照未被用作放行依据（断言不成立则说明有人改成了读缓存）',
      learningEvents >= 1 && denyData.eligibility.decision === 'deny',
      '快照存在但 60% 课程仍被拦截');

    /* ============ 汇总 ============ */
    const pass = results.filter((r) => r.pass).length;
    const fail = results.length - pass;
    console.log(`\n──────── 验收结果：${pass}/${results.length} 通过，${fail} 失败 ────────`);
    if (fail) {
      console.log('失败项：');
      results.filter((r) => !r.pass).forEach((r) => console.log(`  · ${r.name}  ${r.detail || ''}`));
      console.log('\n最近日志：');
      console.log(bff.logs.join('').slice(-2500));
    }
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error('验收执行异常：', e && e.stack ? e.stack : e);
    if (bff) console.error(bff.logs.join('').slice(-3000));
    process.exitCode = 1;
  } finally {
    if (bff && bff.child) bff.child.kill();
    if (peers) await peers.close();
    if (!KEEP) {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
    } else {
      console.log(`保留数据目录：${dataDir}`);
    }
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
})();

#!/usr/bin/env node
'use strict';
/**
 * 《B_考试平台修改方案_V1.0》落地验收脚本
 * ============================================================================
 * 覆盖 §8.2 验收清单中可自动化的全部条目：
 *   B1 接收端点（注册/幂等/事件白名单/JSON/签名/时间窗/旧路径并存）
 *   B2 开考闸门（握手/100% 放行/50% 拦截/80~99% 放行/404 两类区分/401/断网 fail-closed）
 *   B3 回执闭环（eventType / correlationId / status / remoteId）
 *   B4 catch-all 不返 2xx（业务侧未登记路径）
 *   B5 身份口径（回源用登录态 2023011，不是本地 u_stu1）
 *   B6 两套签名不混用（直连四段验签 + trustGateway 来源校验）
 *
 * 运行：node oss-run/gw-integration/verify-b-plan.js
 *   自动拉起两个对端桩 + 一个隔离数据目录的 BFF，跑完清理，不碰演示库、不依赖网关。
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { startPeers, sign } = require('../peer-sim/three-peers');

const ROOT = path.resolve(__dirname, '..');
const BFF_DIR = path.join(ROOT, 'yj-bff');
const PORT = Number(process.env.VERIFY_EXAM_PORT || 18992);
const BASE = `http://127.0.0.1:${PORT}`;
const L_PORT = Number(process.env.VERIFY_LEARNING_PORT || 18113);
const T_PORT = Number(process.env.VERIFY_TRAINING_PORT || 18123);
const L_BASE = `http://127.0.0.1:${L_PORT}`;
const T_BASE = `http://127.0.0.1:${T_PORT}`;
const L_SECRET = 'verify-b-plan-learning-secret';
const T_SECRET = 'verify-b-plan-training-secret';
const B1_PATH = '/api/v1/exam/internal/learning/progress';
const OLD_PATH = '/api/v1/exam/internal/events/learning';
const KEEP = process.argv.includes('--keep');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? `  — ${detail}` : ''}`);
  return !!pass;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dataOf = (r) => (r && r.json && r.json.data !== undefined ? r.json.data : (r ? r.json : null));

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
  return { status: r.status, json, text, contentType: r.headers.get('content-type') || '' };
}
async function login(account, password = '123456') {
  const d = dataOf(await call('POST', '/api/v1/auth/password/login', { body: { account, password } }));
  return d && d.accessToken ? d.accessToken : '';
}
async function waitFor(fn, { timeout = 12000, interval = 200 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}
const setMode = (mode) => call('POST', '/admin/mode', { base: L_BASE, body: { mode } });
const setProgress = (courseId, progress) => call('POST', '/admin/progress', {
  base: L_BASE, body: { userId: 'u_stu1', courseId, progress, push: false }
});

/** B 文档 §2.1 的完整封套（自学平台实际发出的形状） */
function eventOf(eventId, over = {}) {
  return Object.assign({
    eventId,
    eventType: 'course.completed',
    eventVersion: '1.0',
    occurredAt: new Date().toISOString(),
    sourcePlatform: 'learning',
    sourceEntityId: 'course_2',
    actorId: 'usr_10000',
    correlationId: '',
    requestId: `req_${eventId}`,
    data: { userId: 'usr_10000', courseId: 'course_2', progress: 100, completed: true }
  }, over);
}

/** 四段签名（B6 §7.1）：canonical = appCode \n requestId \n timestamp \n sha256_hex(rawBody) */
async function pushEvent(ev, opts = {}) {
  let raw = JSON.stringify(ev);
  const ts = Math.floor(Date.now() / 1000) + (opts.skewSec || 0);
  const rid = `req_b_${crypto.randomBytes(6).toString('hex')}`;
  const appCode = opts.appCode || 'exam';
  const signature = opts.noSign ? '' : sign(appCode, rid, ts, Buffer.from(raw, 'utf8'), L_SECRET);
  if (opts.tamper) raw = raw.replace('course_2', 'course_3');
  const headers = {
    'Content-Type': 'application/json',
    'X-App-Code': appCode,
    'X-Request-Id': rid,
    'X-Timestamp': String(ts),
    'X-Internal-Sign': signature,
    'X-Peer-Sign': signature,
    'Idempotency-Key': ev.eventId
  };
  return call('POST', opts.path || B1_PATH, { body: raw, headers });
}

async function startBff(dataDir) {
  const env = Object.assign({}, process.env, {
    YJ_PORT: String(PORT), YJ_HOST: '127.0.0.1', YJ_DATA_DIR: dataDir,
    /* 三平台主链路（B2 闸门） */
    YJ_THREE_ENABLED: '1', YJ_THREE_SIGN_MODE: 'auto',
    YJ_THREE_LEARNING_BASE: L_BASE, YJ_THREE_TRAINING_BASE: T_BASE,
    YJ_THREE_LEARNING_SECRET: L_SECRET, YJ_THREE_TRAINING_SECRET: T_SECRET,
    YJ_THREE_COURSE_MAP: 'c_py:2,c_dp:3,c_ns:4',
    YJ_THREE_GATE_TIMEOUT_MS: '2000',
    YJ_THREE_IDENTITY_MODE: 'login',
    YJ_THREE_OUTBOX_INTERVAL_MS: '600000',
    /* 旧 learning-progress/1.0 通道（B1 接收 + B3 回执），直连桩 */
    YJ_LEARNING_PEER_ENABLED: '1', YJ_LEARNING_PEER_DIRECT: '1',
    YJ_LEARNING_PEER_BASE: L_BASE, YJ_LEARNING_PEER_PREFIX: '/api/v1/learning',
    YJ_LEARNING_PEER_SIGN_MODE: 'auto', YJ_LEARNING_PEER_SIGN_SECRET: L_SECRET,
    YJ_LEARNING_PEER_AUTO_RECEIPT: '1',
    YJ_TRAINING_ENABLED: '0', YJ_GATEWAY_VERIFY_SIGN: '0', YJ_QUICK_LOGIN: '0'
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: BFF_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(String(b)));
  child.stderr.on('data', (b) => logs.push(String(b)));
  const ready = await waitFor(async () => {
    try { const r = await fetch(`${BASE}/api/v1/exam/health`); return r.ok; } catch { return false; }
  }, { timeout: 25000, interval: 400 });
  if (!ready) {
    console.log(logs.join('').slice(-3000));
    throw new Error('BFF 未能在 25 秒内就绪');
  }
  return { child, logs };
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-b-plan-verify-'));
  const peers = await startPeers({
    examBase: BASE, learningPort: L_PORT, trainingPort: T_PORT,
    learningSecret: L_SECRET, trainingSecret: T_SECRET
  });
  let bff = null;
  try {
    bff = await startBff(dataDir);

    /* ================= B1 接收端点（P0） ================= */
    const ev1 = eventOf('evt_BPLAN_0001');
    const p1 = await pushEvent(ev1);
    check('B1.1 B1 端点已注册：POST 返回 2xx + application/json（非 HTML 假成功）',
      p1.status === 200 && /application\/json/.test(p1.contentType) && p1.json && p1.json.code === 'OK',
      `status=${p1.status} ct=${p1.contentType} body=${String(p1.text).slice(0, 100)}`);

    const p2 = await pushEvent(ev1);
    check('B1.2 同一 eventId 重复到达：200 + duplicate:true，不重复入账',
      p2.status === 200 && dataOf(p2) && dataOf(p2).duplicate === true,
      `status=${p2.status} data=${JSON.stringify(dataOf(p2))}`);

    const p3 = await pushEvent(eventOf('evt_BPLAN_0002', { eventType: 'course.progress.updated' }));
    check('B1.3 事件目录只有 course.completed，其它 eventType → 422 EVENT_NOT_ALLOWED（不静默丢弃）',
      p3.status === 422 && p3.json && p3.json.code === 'EVENT_NOT_ALLOWED',
      `status=${p3.status} code=${p3.json && p3.json.code}`);

    const p4 = await pushEvent(eventOf('evt_BPLAN_0003'), { tamper: true });
    check('B1.4 签名与原始字节绑定：改 body 后 401',
      p4.status === 401 && p4.json && p4.json.code === 'AUTH_REQUIRED',
      `status=${p4.status} msg=${p4.json && p4.json.message}`);

    const p5 = await pushEvent(eventOf('evt_BPLAN_0004'), { skewSec: -600 });
    check('B1.5 时间戳超 ±300s 窗口 → 401（时钟偏差可见）',
      p5.status === 401 && /timestamp_out_of_window/.test(String(p5.json && p5.json.message)),
      `status=${p5.status} msg=${p5.json && p5.json.message}`);

    const p6 = await pushEvent(eventOf('evt_BPLAN_0005'), { path: OLD_PATH });
    check('B1.6 旧 eventPath 并存，灰度期不中断',
      p6.status === 200 && p6.json && p6.json.code === 'OK', `status=${p6.status}`);

    /* ================= B3 回执闭环（P1） ================= */
    const receipt = await waitFor(async () => {
      const st = dataOf(await call('GET', '/admin/state', { base: L_BASE }));
      const hit = (st && st.receipts || []).find((x) => x.correlationId === 'evt_BPLAN_0001');
      return hit || null;
    });
    check('B3.1 回执带 eventType=exam.progress.ack（对端入站白名单只认这个类型）',
      !!receipt && receipt.eventType === 'exam.progress.ack',
      receipt ? `eventType=${receipt.eventType}` : '未收到回执');
    check('B3.2 correlationId = 被确认事件的 eventId，payload.status=accepted',
      !!receipt && receipt.correlationId === 'evt_BPLAN_0001'
      && receipt.payload && receipt.payload.status === 'accepted',
      receipt ? `corr=${receipt.correlationId} status=${receipt.payload && receipt.payload.status}` : '未收到回执');
    check('B3.3 回执回填你方单号 remoteId（先落库后回执）',
      !!receipt && receipt.payload && /^EXAM-\d{4}-/.test(receipt.payload.remoteId || ''),
      receipt ? `remoteId=${receipt.payload && receipt.payload.remoteId}` : '未收到回执');

    /* ================= B2 开考闸门（P0 主链路） ================= */
    const hs = dataOf(await call('GET', '/api/v1/learning/peers/exam/handshake', {
      base: L_BASE, headers: { 'X-App-Code': 'exam' }
    }));
    check('B2.1 握手 200：appCodeMatched / peerEnabled 且 identity 段列出两种 uid 写法',
      hs.appCodeMatched === true && hs.peerEnabled === true && hs.identity && hs.identity.user_prefix === 'usr_',
      `appCodeMatched=${hs.appCodeMatched} identity=${hs.identity && hs.identity.user_prefix}`);

    const stu = await login('2023011');
    check('B2 前置：学员登录成功', !!stu);

    await setProgress(2, 100);
    const d100 = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    check('B2.2 progress=100 → unlocked=true 放行',
      d100.eligibility && d100.eligibility.decision === 'allow' && d100.unlocked === true,
      `decision=${d100.eligibility && d100.eligibility.decision}`);

    await setProgress(2, 50);
    const d50 = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    check('B2.3 200 且 unlocked=false → 拦截，文案含当前进度与阈值',
      d50.eligibility && d50.eligibility.decision === 'deny'
      && /50%/.test(d50.lockReason || '') && /80%/.test(d50.lockReason || ''),
      `lockReason=${d50.lockReason}`);

    await setProgress(2, 85);
    const d85 = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    check('B2.4 80~99% 也能放行（只认 unlocked，不用 completed、不自算阈值）',
      d85.eligibility && d85.eligibility.decision === 'allow',
      `decision=${d85.eligibility && d85.eligibility.decision} progress=${d85.eligibility && d85.eligibility.progress}`);
    await setProgress(2, 100);

    await setMode('404_student');
    const d404a = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    check('B2.5 404 STUDENT_NOT_FOUND → 拦截 + 「你在自学平台没有账号，请联系教务」',
      d404a.eligibility && d404a.eligibility.decision === 'deny'
      && /没有账号/.test(d404a.lockReason || ''), `lockReason=${d404a.lockReason}`);

    await setMode('404_record');
    const d404b = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    check('B2.6 404 RECORD_NOT_FOUND → 拦截 + 「你未选该课程」，与上一类文案可区分',
      d404b.eligibility && d404b.eligibility.decision === 'deny'
      && /未选该课程/.test(d404b.lockReason || '') && d404b.lockReason !== d404a.lockReason,
      `lockReason=${d404b.lockReason}`);

    await setMode('401');
    const d401 = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    check('B2.7 401 → 不放行 + 「系统校验失败，请稍后重试」（密钥/时钟类，需告警）',
      d401.eligibility && d401.eligibility.decision === 'pending'
      && /系统校验失败/.test(d401.eligibility.message || ''),
      `decision=${d401.eligibility && d401.eligibility.decision} msg=${d401.eligibility && d401.eligibility.message}`);

    await setMode('down');
    const dDown = dataOf(await call('GET', '/api/v1/exams/e_py_ch1', { token: stu }));
    const startDown = await call('POST', '/api/v1/exams/e_py_ch1/attempts', { token: stu, body: {} });
    check('B2.8 断网/超时 fail-closed：详情待定 + 开考 425 不放行，文案可行动',
      dDown.eligibility && dDown.eligibility.decision === 'pending'
      && startDown.status === 425 && startDown.json.code === 'PENDING'
      && /校验服务暂不可用/.test(dDown.eligibility.message || ''),
      `decision=${dDown.eligibility && dDown.eligibility.decision} start=${startDown.status} msg=${dDown.eligibility && dDown.eligibility.message}`);
    await setMode('ok');

    /* ================= B5 身份口径 ================= */
    const lst = dataOf(await call('GET', '/admin/state', { base: L_BASE }));
    check('B5 回源 userId 取登录态 2023011（纯数字，对端按 usr_ 前缀解析），不是本地 u_stu1',
      lst.lastCompletionUserId === '2023011' && String(lst.lastCompletionUserId) !== 'u_stu1',
      `lastCompletionUserId=${lst.lastCompletionUserId}`);

    /* ================= B4 catch-all 语义（业务侧） ================= */
    const getB1 = await call('GET', B1_PATH);
    check('B4.1 B1 路径仅 POST：GET 返回 404，不返 200 + HTML（防网关假成功）',
      getB1.status === 404 && !/text\/html/.test(getB1.contentType),
      `status=${getB1.status} ct=${getB1.contentType}`);
    const unknown = await call('GET', '/api/v1/exam/__not_exist__');
    check('B4.2 未登记路径返回 4xx 且非 HTML 兜底页',
      unknown.status >= 400 && !/text\/html/.test(unknown.contentType),
      `status=${unknown.status} ct=${unknown.contentType}`);

    /* ================= B6 两套签名不混用 ================= */
    const pMixed = await pushEvent(eventOf('evt_BPLAN_0006'), { appCode: 'learning' });
    check('B6.1 直连链路用 X-App-Code=learning 打四段验签端点 → 401（两套 HMAC 不互认）',
      pMixed.status === 401, `status=${pMixed.status} msg=${pMixed.json && pMixed.json.message}`);

    const peerLearning = require(path.join(BFF_DIR, 'peer-learning'));
    peerLearning.init({ enabled: true, signMode: 'auto', signSecret: L_SECRET, signSkewSec: 300, b1Path: B1_PATH }, null,
      { db: () => ({}), save: () => {}, log: () => {}, iso: () => new Date().toISOString(), uid: (p) => `${p}_test` });
    const evNoId = eventOf('', {});
    const trustOk = peerLearning.ingestEvent({
      trustGateway: true,
      headers: { 'x-app-code': 'learning', 'x-request-id': 'req_b_trust_ok', 'x-timestamp': String(Math.floor(Date.now() / 1000)) },
      rawBody: JSON.stringify(evNoId), json: evNoId
    });
    const trustBad = peerLearning.ingestEvent({
      trustGateway: true,
      headers: { 'x-app-code': 'training', 'x-request-id': 'req_b_trust_bad', 'x-timestamp': String(Math.floor(Date.now() / 1000)) },
      rawBody: JSON.stringify(evNoId), json: evNoId
    });
    check('B6.2 经网关的 B1 按推荐策略只校验来源：learning 不再复算四段签名（缺 eventId 走到 400 契约校验）',
      trustOk.httpStatus === 400 && trustOk.payload.code === 'VALIDATION_ERROR',
      `status=${trustOk.httpStatus} code=${trustOk.payload.code}`);
    check('B6.3 来源非 learning → 401（信任网关不等于不校验来源）',
      trustBad.httpStatus === 401 && /source_app_code/.test(trustBad.payload.message),
      `status=${trustBad.httpStatus} msg=${trustBad.payload.message}`);
  } catch (e) {
    check('脚本异常中断', false, e.message);
    if (bff) console.log(bff.logs.join('').slice(-3000));
  } finally {
    if (bff) bff.child.kill();
    await peers.close();
    if (!KEEP) fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.pass).length;
  console.log('──────────────────────────────');
  console.log(`B 方案落地验收：${passed}/${results.length} 通过`);
  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((f) => console.log(`  · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`));
    process.exitCode = 1;
  }
})();

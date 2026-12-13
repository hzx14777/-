#!/usr/bin/env node
'use strict';
/**
 * 三平台（learning → exam → training）+ 统一网关 · 端到端验收
 * ============================================================================
 * 与 `yj-bff/scripts/verify-cross-platform.js` 的区别：
 *   · 那个脚本用进程内 Mock 对端，只验证考试平台的出/入站逻辑；
 *   · 本脚本启动四个真实进程（网关 / 自学平台 / 实训平台 / 考试平台），
 *     所有调用都走 HTTP，且服务态调用必须经网关（L2 + 七可信头 + 平台内部签名）。
 *
 * 覆盖：
 *   A 独立运行：四个进程各自健康，数据目录互不共享
 *   B 网关规则：未登记路由 / 缺签 / 错签 / 时间戳超窗 / nonce 重放 / 伪造头剥离 /
 *              直连拒绝 / 用户态令牌 / 限流 429 / 体积 413 / 错误体含 requestId
 *   C 联动：准入回源（达标/未达标）→ 完成事件投递 → 回执 → 事件幂等
 *          → 成绩推送 → 实训回执 → T-04 准入资格 → T-01 反向拉取 → 对账
 *   D 故障隔离：停掉实训平台，考试与自学链路仍可用
 *
 * 运行：
 *   node oss-run/scripts/verify-three-platform.js
 *   node oss-run/scripts/verify-three-platform.js --keep    # 保留数据目录与日志
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const gw = require(path.join(ROOT, 'yj-bff', 'gateway-adapter'));
const tokenLib = require(path.join(ROOT, 'gateway', 'token'));

const PORT = {
  gw: Number(process.env.V3_GW_PORT || 18088),
  exam: Number(process.env.V3_EXAM_PORT || 18080),
  learning: Number(process.env.V3_LEARNING_PORT || 18101),
  training: Number(process.env.V3_TRAINING_PORT || 18102)
};
const BASE = {
  gw: `http://127.0.0.1:${PORT.gw}`,
  exam: `http://127.0.0.1:${PORT.exam}`,
  learning: `http://127.0.0.1:${PORT.learning}`,
  training: `http://127.0.0.1:${PORT.training}`
};

const SECRET = {
  peer: 'peer-demo-secret',
  examInternal: 'dev-exam-internal-secret',
  learningInternal: 'dev-learning-internal-secret',
  trainingInternal: 'dev-training-internal-secret',
  examApp: 'dev-exam-app-secret',
  learningApp: 'dev-learning-app-secret',
  trainingApp: 'dev-training-app-secret',
  token: 'dev-gateway-token-secret'
};
const APP = { exam: 'jy-exam-svc', learning: 'jy-learning-svc', training: 'jy-training-svc' };

const results = [];
const ok = (name, detail = '') => results.push({ name, pass: true, detail });
const bad = (name, detail = '') => results.push({ name, pass: false, detail });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- HTTP ---------------- */
function request(urlStr, method = 'GET', { headers = {}, body, rawBody, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const data = rawBody !== undefined
      ? (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'))
      : (body === undefined || body === null ? null : Buffer.from(JSON.stringify(body), 'utf8'));
    const u = new URL(urlStr);
    const rq = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': data.length } : {}, headers),
      timeout
    }, (rs) => {
      let raw = '';
      rs.setEncoding('utf8');
      rs.on('data', (c) => { raw += c; });
      rs.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ status: rs.statusCode, json, raw, headers: rs.headers });
      });
    });
    rq.on('timeout', () => { rq.destroy(); resolve({ status: 0, json: null, raw: 'timeout' }); });
    rq.on('error', (e) => resolve({ status: 0, json: null, raw: e.message }));
    if (data) { try { rq.write(data); } catch { /* 413 提前响应时会写失败 */ } }
    rq.end();
  });
}

/* 与生产同源的 L2 签名（直接复用 gateway-adapter，避免验收脚本自造算法） */
function l2(method, pathname, { query = '', body, appKey, secret } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomUUID();
  const raw = body === undefined || body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
  const canonicalQuery = gw.buildCanonicalQuery(query);
  const stringToSign = gw.buildL2StringToSign({ appKey, timestamp, nonce, method, path: pathname, canonicalQuery, rawBody: raw });
  const signature = crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('hex');
  return {
    headers: { 'X-App-Key': appKey, 'X-Timestamp': timestamp, 'X-Nonce': nonce, 'X-Sign-Alg': 'HMAC-SHA256', 'X-Signature': signature },
    raw
  };
}

function callL2(urlStr, method, { appKey, secret, body, queryInUrl = true, headers = {} } = {}) {
  const u = new URL(urlStr);
  const query = queryInUrl ? u.search.replace(/^\?/, '') : '';
  const h = l2(method, u.pathname, { query, body, appKey, secret });
  return request(urlStr, method, {
    headers: Object.assign({}, h.headers, headers),
    rawBody: method === 'GET' ? undefined : h.raw
  });
}

async function poll(fn, { timeout = 12000, interval = 250, label = '' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch { /* retry */ }
    await sleep(interval);
  }
  if (label) console.log(`[poll timeout] ${label}`);
  return last;
}

/* ---------------- 进程管理 ---------------- */
function startProc(script, env, logFile) {
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [script], {
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', out, out]
  });
  child.__log = logFile;
  return child;
}

async function waitUp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await request(url, 'GET', { timeout: 1200 });
    if (r.status && r.status < 500) return true;
    await sleep(300);
  }
  return false;
}

function tail(file, n = 12) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-n).join(' | ');
  } catch { return '(无日志)'; }
}

/* ---------------- 主流程 ---------------- */
const procs = [];
let dataDir = '';
let adminToken = '';
const state = {};

async function main() {
  const keep = process.argv.includes('--keep');
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-three-'));
  const dirs = {
    exam: path.join(dataDir, 'exam'),
    learning: path.join(dataDir, 'learning'),
    training: path.join(dataDir, 'training')
  };
  Object.values(dirs).forEach((d) => fs.mkdirSync(d, { recursive: true }));

  const GW = path.join(ROOT, 'gateway', 'dev-gateway.js');
  const LEARNING = path.join(ROOT, 'peer-sim', 'learning-platform.js');
  const TRAINING = path.join(ROOT, 'peer-sim', 'training-platform.js');
  const EXAM = path.join(ROOT, 'yj-bff', 'server.js');

  try {
    /* ---- A. 启动四个独立进程 ---- */
    procs.push(startProc(GW, {
      GW_PORT: String(PORT.gw), GW_ENV: 'dev', GW_HOST: '127.0.0.1',
      GW_UPSTREAM_EXAM: BASE.exam, GW_UPSTREAM_LEARNING: BASE.learning, GW_UPSTREAM_TRAINING: BASE.training,
      GW_APP_SECRET_EXAM: SECRET.examApp, GW_APP_SECRET_LEARNING: SECRET.learningApp, GW_APP_SECRET_TRAINING: SECRET.trainingApp,
      GW_SIGN_SECRET_EXAM: SECRET.examInternal, GW_SIGN_SECRET_LEARNING: SECRET.learningInternal, GW_SIGN_SECRET_TRAINING: SECRET.trainingInternal,
      GW_TOKEN_SECRET: SECRET.token
    }, path.join(dataDir, 'gateway.log')));

    procs.push(startProc(LEARNING, {
      PORT: String(PORT.learning), PLATFORM: 'learning', DATA_DIR: dirs.learning,
      PEER_SECRET: SECRET.peer, PEER_APP_CODE: 'exam',
      GATEWAY_ENABLED: '1', GATEWAY_BASE: BASE.gw,
      GW_INTERNAL_SECRET: SECRET.learningInternal,
      GW_APP_KEY: APP.learning, GW_APP_SECRET: SECRET.learningApp
    }, path.join(dataDir, 'learning.log')));

    procs.push(startProc(TRAINING, {
      PORT: String(PORT.training), PLATFORM: 'training', DATA_DIR: dirs.training,
      PEER_SECRET: SECRET.peer,
      GATEWAY_ENABLED: '1', GATEWAY_BASE: BASE.gw,
      GW_INTERNAL_SECRET: SECRET.trainingInternal,
      GW_APP_KEY: APP.training, GW_APP_SECRET: SECRET.trainingApp
    }, path.join(dataDir, 'training.log')));

    procs.push(startProc(EXAM, {
      YJ_PORT: String(PORT.exam), YJ_HOST: '127.0.0.1', YJ_DATA_DIR: dirs.exam,
      YJ_SESSION_SECRET: 'verify-three-session', YJ_JIT_ENABLED: '0', YJ_GOOGLE_ENABLED: '0',
      YJ_GATEWAY_PUBLIC_BASE: BASE.gw,
      YJ_GATEWAY_VERIFY_SIGN: '1',
      YJ_GATEWAY_SIGN_SECRET: SECRET.examInternal,
      YJ_GATEWAY_APP_KEY: APP.exam,
      YJ_GATEWAY_APP_SECRET: SECRET.examApp,
      YJ_LEARNING_PEER_ENABLED: '1',
      YJ_LEARNING_PEER_MODE: 'enforce',
      YJ_LEARNING_PEER_SIGN_SECRET: SECRET.peer,
      YJ_LEARNING_PEER_AUTO_RECEIPT: '1',
      YJ_LEARNING_RECONCILE: '0',
      YJ_TRAINING_ENABLED: '1',
      YJ_TRAINING_USE_GATEWAY: '1',
      YJ_TRAINING_SIGN_SECRET: SECRET.peer,
      YJ_TRAINING_APP_KEY: APP.exam,
      YJ_TRAINING_APP_SECRET: SECRET.examApp,
      YJ_TRAINING_AUTO_PUSH: '1',
      YJ_TRAINING_RETRY_DELAYS: '800,1500',
      YJ_TRAINING_MAX_ATTEMPTS: '3',
      YJ_TRAINING_QUEUE_INTERVAL_MS: '600000'
    }, path.join(dataDir, 'exam.log')));

    const up = await Promise.all([
      waitUp(`${BASE.gw}/__gw/health`),
      waitUp(`${BASE.learning}/admin/state`),
      waitUp(`${BASE.training}/admin/state`),
      waitUp(`${BASE.exam}/api/v1/health`)
    ]);
    const names = ['网关', '自学平台', '实训平台', '考试平台'];
    up.forEach((u, i) => {
      if (u) ok(`${names[i]}独立启动`, `${BASE[['gw', 'learning', 'training', 'exam'][i]]}`);
      else bad(`${names[i]}独立启动`, tail(procs[i].__log));
    });
    if (!up.every(Boolean)) throw new Error('进程未全部就绪');

    /* 数据目录隔离 */
    const files = ['exam', 'learning', 'training'].map((k) => path.join(dirs[k], 'db.json'));
    const isolated = files.slice(0, 2).every((f) => fs.existsSync(f)) && fs.existsSync(files[2]);
    if (isolated) ok('三平台数据目录隔离', files.map((f) => path.basename(path.dirname(f))).join(' / '));
    else bad('三平台数据目录隔离', '存在未落盘的数据目录');

    /* ---- B. 网关规则 ---- */
    await gatewayChecks();

    /* ---- C. 联动 ---- */
    await linkageChecks();

    /* ---- D. 故障隔离 ---- */
    const training = procs[2];
    training.kill();
    await sleep(600);
    const examHealth = await request(`${BASE.exam}/api/v1/health`);
    const learnState = await request(`${BASE.learning}/admin/state`);
    if (examHealth.status === 200) ok('停实训平台后考试平台仍健康', `HTTP ${examHealth.status}`);
    else bad('停实训平台后考试平台仍健康', `HTTP ${examHealth.status}`);
    if (learnState.status === 200) ok('停实训平台后自学平台仍健康', `HTTP ${learnState.status}`);
    else bad('停实训平台后自学平台仍健康', `HTTP ${learnState.status}`);
  } catch (e) {
    bad('执行中断', e.message);
  } finally {
    procs.forEach((p) => { try { p.kill(); } catch { /* ignore */ } });
    await sleep(300);
    if (keep) console.log(`\n保留数据目录：${dataDir}`);
    else { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log('\n================ 三平台 + 网关验收结果 ================');
  results.forEach((r, i) => console.log(`${String(i + 1).padStart(2, '0')}. [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? `  —  ${r.detail}` : ''}`));
  console.log(`\n合计 ${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
}

/* ---------------- B. 网关规则 ---------------- */
async function gatewayChecks() {
  /* 1. 未登记路由 */
  const unknown = await request(`${BASE.gw}/api/v1/unknown/ping`);
  if (unknown.status === 403 && unknown.json && unknown.json.code === 40300) ok('未登记路由默认拒绝', '403 / 40300');
  else bad('未登记路由默认拒绝', `HTTP ${unknown.status} ${unknown.raw.slice(0, 120)}`);

  /* 2. 缺 L2 签名 */
  const noSign = await request(`${BASE.gw}/api/v1/exam/internal/exams/e_dp_admission/passed`);
  if (noSign.status === 401 && noSign.json && noSign.json.code === 40105) ok('服务态缺签名 → 401/40105', '未放行');
  else bad('服务态缺签名', `HTTP ${noSign.status} ${noSign.raw.slice(0, 120)}`);

  /* 3. 错误签名 */
  const badSign = await callL2(`${BASE.gw}/api/v1/exam/internal/exams/e_dp_admission/passed`, 'GET', { appKey: APP.exam, secret: 'wrong-secret' });
  if (badSign.status === 401 && badSign.json && badSign.json.code === 40105) ok('服务态错签 → 401/40105', '签名逐字节校验生效');
  else bad('服务态错签', `HTTP ${badSign.status} ${badSign.raw.slice(0, 120)}`);

  /* 4. 时间戳超窗 */
  const stale = l2('GET', '/api/v1/exam/internal/exams/e_dp_admission/passed', { appKey: APP.exam, secret: SECRET.examApp });
  stale.headers['X-Timestamp'] = String(Math.floor(Date.now() / 1000) - 3600);
  /* 重算签名：用过期时间戳签名，验证时间窗在验签之前生效 */
  const staleRaw = Buffer.alloc(0);
  const staleStr = gw.buildL2StringToSign({
    appKey: APP.exam, timestamp: stale.headers['X-Timestamp'], nonce: stale.headers['X-Nonce'],
    method: 'GET', path: '/api/v1/exam/internal/exams/e_dp_admission/passed', canonicalQuery: '', rawBody: staleRaw
  });
  stale.headers['X-Signature'] = crypto.createHmac('sha256', SECRET.examApp).update(staleStr).digest('hex');
  const staleResp = await request(`${BASE.gw}/api/v1/exam/internal/exams/e_dp_admission/passed`, 'GET', { headers: stale.headers });
  if (staleResp.status === 401 && staleResp.json && staleResp.json.code === 40106) ok('时间戳超 ±300s → 401/40106', '时间窗生效');
  else bad('时间戳超窗', `HTTP ${staleResp.status} ${staleResp.raw.slice(0, 120)}`);

  /* 5. nonce 重放：第一次 200，第二次 40107
     身份用实训平台：exam-internal 只授权 learning/training（最小权限），考试平台不调自己的内部接口 */
  const replay1 = l2('GET', '/api/v1/exam/internal/exams/e_dp_admission/passed', { appKey: APP.training, secret: SECRET.trainingApp });
  const first = await request(`${BASE.gw}/api/v1/exam/internal/exams/e_dp_admission/passed`, 'GET', { headers: replay1.headers });
  const second = await request(`${BASE.gw}/api/v1/exam/internal/exams/e_dp_admission/passed`, 'GET', { headers: replay1.headers });
  if (first.status === 200 && second.status === 401 && second.json && second.json.code === 40107) ok('nonce 重放 → 401/40107', '同一 nonce 第二次拒绝');
  else bad('nonce 重放', `first=${first.status} second=${second.status}`);

  /* 6. 伪造可信头被网关剥离后重新注入：带假 X-Internal-Sign / X-User-Id 仍应 200 */
  const forged = l2('GET', '/api/v1/exam/internal/exams/e_dp_admission/passed', { appKey: APP.training, secret: SECRET.trainingApp });
  forged.headers['X-User-Id'] = 'u_admin';
  forged.headers['X-User-Role'] = 'admin';
  forged.headers['X-Internal-Sign'] = 'deadbeef';
  const forgedResp = await request(`${BASE.gw}/api/v1/exam/internal/exams/e_dp_admission/passed`, 'GET', { headers: forged.headers });
  if (forgedResp.status === 200 && forgedResp.json && forgedResp.json.code === 'OK') {
    ok('伪造可信头被剥离并重新注入', `200 / items=${(forgedResp.json.data.items || []).length}`);
  } else bad('伪造可信头处理', `HTTP ${forgedResp.status} ${forgedResp.raw.slice(0, 160)}`);

  /* 7. 直连考试平台内部接口 → 严格模式拒绝 */
  const direct = await request(`${BASE.exam}/api/v1/exam/internal/exams/e_dp_admission/passed`);
  if (direct.status === 403) ok('绕过网关直连内部接口 → 403', direct.json ? direct.json.message : '');
  else bad('直连内部接口', `HTTP ${direct.status} ${direct.raw.slice(0, 160)}`);

  /* 8. 用户态缺令牌 */
  const noToken = await request(`${BASE.gw}/api/v1/exam/reports/export`);
  if (noToken.status === 401 && noToken.json && noToken.json.code === 40101) ok('用户态缺令牌 → 401/40101', 'L1 生效');
  else bad('用户态缺令牌', `HTTP ${noToken.status} ${noToken.raw.slice(0, 120)}`);

  /* 9. 用户态合法令牌（下游 404 也算通过：证明鉴权通过、路由可达） */
  state.token = tokenLib.mint({ uid: 'u_stu1', role: 'student', secret: SECRET.token });
  const withToken = await request(`${BASE.gw}/api/v1/exam/reports/export`, 'GET', { headers: { Authorization: `Bearer ${state.token}` } });
  if (withToken.status !== 401) ok('用户态合法令牌放行', `HTTP ${withToken.status}（非 401 即鉴权通过）`);
  else bad('用户态合法令牌', `HTTP ${withToken.status} ${withToken.raw.slice(0, 120)}`);

  /* 10. 限流：exam-reports 2/s + burst 2，连续 8 次必现 429 */
  let limited = null;
  for (let i = 0; i < 8; i += 1) {
    const r = await request(`${BASE.gw}/api/v1/exam/reports/export`, 'GET', { headers: { Authorization: `Bearer ${state.token}` } });
    if (r.status === 429) { limited = r; break; }
  }
  if (limited && limited.json && limited.json.code === 42901) ok('网关限流 → 429/42901', '按用户令牌桶生效');
  else bad('网关限流', limited ? `HTTP ${limited.status} ${limited.raw.slice(0, 120)}` : '8 次请求未触发 429');

  /* 11. 体积超限：learning-internal 限额 256KB */
  const big = Buffer.alloc(300 * 1024, 0x61);
  const bigResp = await request(`${BASE.gw}/api/v1/learning/internal/peers/exam/receipts`, 'POST', {
    headers: l2('POST', '/api/v1/learning/internal/peers/exam/receipts', { body: { x: 1 }, appKey: APP.exam, secret: SECRET.examApp }).headers,
    rawBody: big
  });
  if (bigResp.status === 413 && bigResp.json && bigResp.json.code === 41300) ok('请求体超限 → 413/41300', '300KB > 256KB');
  else bad('请求体超限', `HTTP ${bigResp.status} ${bigResp.raw.slice(0, 120)}`);

  /* 12. 网关错误体格式：数字码 + requestId，且字符串码不出现 */
  const errSample = noSign.json || {};
  if (typeof errSample.code === 'number' && typeof errSample.requestId === 'string' && errSample.requestId.startsWith('req_')) {
    ok('网关错误体格式统一', `code=${errSample.code} requestId=${errSample.requestId.slice(0, 14)}…`);
  } else bad('网关错误体格式', JSON.stringify(errSample).slice(0, 120));

  /* 13. 路由级授权：自学平台 AppKey 调实训成绩接收路由 → 403/40302 */
  const crossLearn = await callL2(`${BASE.gw}/api/v1/training/internal/exam/scores/push`, 'POST', {
    appKey: APP.learning, secret: SECRET.learningApp, body: { pushId: 'tp_x', scores: [] }
  });
  if (crossLearn.status === 403 && crossLearn.json && crossLearn.json.code === 40302) {
    ok('越权：learning 调 training 路由 → 403/40302', crossLearn.json.message);
  } else bad('越权拦截（learning→training）', `HTTP ${crossLearn.status} ${crossLearn.raw.slice(0, 140)}`);

  /* 14. 路由级授权：实训平台 AppKey 调自学对端通道 → 403/40302 */
  const crossTraining = await callL2(`${BASE.gw}/api/v1/learning/internal/peers/exam/handshake`, 'GET', {
    appKey: APP.training, secret: SECRET.trainingApp
  });
  if (crossTraining.status === 403 && crossTraining.json && crossTraining.json.code === 40302) {
    ok('越权：training 调 learning 路由 → 403/40302', crossTraining.json.message);
  } else bad('越权拦截（training→learning）', `HTTP ${crossTraining.status} ${crossTraining.raw.slice(0, 140)}`);

  /* 15. 授权内调用不被 403：考试 → training-internal（上游业务校验另算，非 403 即授权通过） */
  const insideScope = await callL2(`${BASE.gw}/api/v1/training/internal/exam/scores/push`, 'POST', {
    appKey: APP.exam, secret: SECRET.examApp, body: { pushId: 'tp_scope_probe', schemaVersion: '1.0', scores: [] }
  });
  if (insideScope.status !== 403 && !(insideScope.json && insideScope.json.code === 40302)) {
    ok('授权内调用放行（exam→training 路由）', `上游返回 HTTP ${insideScope.status}（非 403 即通过网关授权）`);
  } else bad('授权内调用被误拦', `HTTP ${insideScope.status} ${insideScope.raw.slice(0, 140)}`);
}

/* ---------------- C. 联动 ---------------- */
async function linkageChecks() {
  /* 1. 管理员登录（走平台本机入口，不占网关用户态配额） */
  const login = await request(`${BASE.exam}/api/v1/auth/password/login`, 'POST', { body: { account: 'admin', password: process.env.YJ_MOCK_PASSWORD || '123456' } });
  adminToken = (login.json && login.json.data && (login.json.data.token || login.json.data.accessToken)) || '';
  const auth = adminToken ? { Authorization: `Bearer ${adminToken}` } : {};
  if (adminToken) ok('管理员登录（联动用例入口）', 'token 已获取');
  else { bad('管理员登录', `HTTP ${login.status} ${login.raw.slice(0, 160)}`); return; }

  /* 2. I-02 握手：考试平台 → 网关 → 自学平台 */
  const hs = await request(`${BASE.exam}/api/v1/admin/integration/learning/handshake`, 'POST', { headers: auth, body: {} });
  if (hs.status === 200 && hs.json && hs.json.data && hs.json.data.data && hs.json.data.data.appCodeMatched) {
    ok('I-02 握手自检（经网关）', `auth.mode=${hs.json.data.data.auth.mode} threshold=${hs.json.data.data.threshold}`);
  } else bad('I-02 握手自检', `HTTP ${hs.status} ${hs.raw.slice(0, 160)}`);

  /* 3. I-03 达标：85% → unlocked=true */
  const ad1 = await request(`${BASE.exam}/api/v1/admin/integration/learning/admission`, 'POST', { headers: auth, body: { userId: 'u_stu1', courseId: 'course_2' } });
  if (ad1.status === 200 && ad1.json && ad1.json.data && ad1.json.data.unlocked === true && ad1.json.data.unlockThreshold === 80) {
    ok('I-03 准入回源达标', `progress=${ad1.json.data.progress}% unlocked=true`);
  } else bad('I-03 准入回源达标', `HTTP ${ad1.status} ${ad1.raw.slice(0, 200)}`);

  /* 4. I-03 未达标：60% → unlocked=false + reason */
  const ad2 = await request(`${BASE.exam}/api/v1/admin/integration/learning/admission`, 'POST', { headers: auth, body: { userId: 'u_stu1', courseId: 'course_3' } });
  if (ad2.status === 200 && ad2.json && ad2.json.data && ad2.json.data.unlocked === false && ad2.json.data.reason === 'progress_insufficient') {
    ok('I-03 准入回源未达标', `progress=${ad2.json.data.progress}% reason=${ad2.json.data.reason}`);
  } else bad('I-03 准入回源未达标', `HTTP ${ad2.status} ${ad2.raw.slice(0, 200)}`);

  /* 5. 学习完成 → 事件投递（自学平台发件箱 → 网关 → 考试平台） */
  const set100 = await request(`${BASE.learning}/admin/progress`, 'POST', { body: { userId: 'u_stu1', courseId: 'course_2', progress: 100 } });
  if (!(set100.status === 200 && set100.json.data.eventEmitted)) {
    bad('学习完成事件产生', `HTTP ${set100.status} ${set100.raw.slice(0, 160)}`);
  }
  const delivered = await poll(async () => {
    const s = await request(`${BASE.learning}/admin/state`);
    const e = ((s.json && s.json.data && s.json.data.events) || []).find((x) => x.status === 'delivered' && x.eventId);
    return e || null;
  }, { label: '等待事件投递' });
  if (delivered) {
    state.eventId = delivered.eventId;
    ok('course.completed 投递成功（经网关）', `eventId=${delivered.eventId.slice(0, 12)}…`);
  } else bad('course.completed 投递', '12s 内未见 delivered');

  /* 6. 考试平台已落库该事件 */
  if (state.eventId) {
    const ev = await poll(async () => {
      const r = await request(`${BASE.exam}/api/v1/admin/integration/learning/events?limit=50`, 'GET', { headers: auth });
      const items = (r.json && r.json.data && (r.json.data.items || r.json.data.list)) || [];
      return items.find((x) => x.eventId === state.eventId) || null;
    }, { label: '等待考试平台落库事件' });
    if (ev) ok('考试平台接收并投影事件', `status=${ev.status} projection=${ev.applyAction || '-'}`);
    else bad('考试平台接收事件', '未在事件列表中找到');
  }

  /* 7. I-06 回执闭环 */
  const rc = await poll(async () => {
    const s = await request(`${BASE.learning}/admin/state`);
    const r = ((s.json && s.json.data && s.json.data.receipts) || []).find((x) => x.eventId === state.eventId);
    return r || null;
  }, { label: '等待回执' });
  if (rc && rc.status === 'accepted') ok('I-06 回执闭环', `eventId=${rc.eventId.slice(0, 12)}… accepted`);
  else bad('I-06 回执闭环', '自学平台未收到 accepted 回执');

  /* 8. 事件幂等：重放同一 eventId，考试平台不产生第二条 */
  const before = await request(`${BASE.exam}/api/v1/admin/integration/learning/events?limit=200`, 'GET', { headers: auth });
  const beforeCount = ((before.json && before.json.data && (before.json.data.items || before.json.data.list)) || [])
    .filter((x) => x.eventId === state.eventId).length;
  if (state.eventId) {
    await request(`${BASE.exam}/api/v1/admin/integration/learning/replay`, 'POST', { headers: auth, body: { eventId: state.eventId, reason: 'verify-idempotency' } });
    await poll(async () => {
      const s = await request(`${BASE.learning}/admin/state`);
      const e = ((s.json && s.json.data && s.json.data.events) || []).find((x) => x.eventId === state.eventId);
      return e && e.status === 'delivered' ? e : null;
    });
    await sleep(400);
    const after = await request(`${BASE.exam}/api/v1/admin/integration/learning/events?limit=200`, 'GET', { headers: auth });
    const afterCount = ((after.json && after.json.data && (after.json.data.items || after.json.data.list)) || [])
      .filter((x) => x.eventId === state.eventId).length;
    if (beforeCount === 1 && afterCount === 1) ok('事件幂等（同 eventId 重放）', '仍为 1 条，未重复落库');
    else bad('事件幂等', `before=${beforeCount} after=${afterCount}`);
  } else bad('事件幂等', '无 eventId 可重放');

  /* 9. 成绩推送（考试平台 → 网关 → 实训平台） */
  const push = await request(`${BASE.exam}/api/v1/admin/integration/training/push`, 'POST', { headers: auth, body: { limit: 50 } });
  if (push.status === 200 && push.json && push.json.data && push.json.data.status === 'delivered') {
    state.pushId = push.json.data.pushId;
    ok('T-08 成绩推送投递（经网关）', `pushId=${state.pushId} ${push.json.data.scoreCount} 条`);
  } else bad('T-08 成绩推送', `HTTP ${push.status} ${push.raw.slice(0, 200)}`);

  /* 10. 实训侧收到并对端验签通过 */
  let tstate = null;
  if (state.pushId) {
    tstate = await poll(async () => {
      const r = await request(`${BASE.training}/admin/state`);
      const d = r.json && r.json.data;
      if (!d || !d.batches) return null;
      const b = d.batches.find((x) => x.pushId === state.pushId);
      return b ? d : null;
    }, { label: '等待实训平台接收' });
  }
  if (tstate) {
    const b = tstate.batches.find((x) => x.pushId === state.pushId);
    const okBatch = b && b.status === 'accepted' && b.scoreCount === b.acceptedCount;
    if (okBatch) ok('实训平台验签并接收批次', `${b.scoreCount} 条 accepted，签名失败 0`);
    else bad('实训平台接收批次', JSON.stringify(b).slice(0, 200));
    if (tstate.scores.length >= 8) ok('成绩单逐条落库', `scores=${tstate.scores.length}`);
    else bad('成绩单落库', `scores=${tstate.scores.length}`);
  } else bad('实训平台接收批次', '未在 12s 内收到推送');

  /* 11. T-06 回执闭环：考试平台流水 acknowledged + accepted */
  let ack = null;
  if (state.pushId) {
    ack = await poll(async () => {
      const r = await request(`${BASE.exam}/api/v1/admin/integration/training/push?limit=20`, 'GET', { headers: auth });
      const list = (r.json && r.json.data && (r.json.data.items || r.json.data.list)) || [];
      return list.find((x) => x.pushId === state.pushId && x.receiptStatus === 'accepted') || null;
    }, { label: '等待实训回执' });
  }
  if (ack) ok('T-06 实训回执闭环', `status=${ack.status} receipt=${ack.receiptStatus}`);
  else bad('T-06 回执闭环', '考试平台流水未变为 accepted');

  /* 12. pushId 幂等重推 */
  if (state.pushId) {
    const before = await request(`${BASE.training}/admin/state`);
    const beforeCount = before.json.data.scores.length;
    const again = await request(`${BASE.exam}/api/v1/admin/integration/training/push`, 'POST', { headers: auth, body: { pushId: state.pushId, limit: 50 } });
    await sleep(500);
    const after = await request(`${BASE.training}/admin/state`);
    const batch = after.json.data.batches.find((x) => x.pushId === state.pushId);
    if (again.status === 200 && after.json.data.scores.length === beforeCount && batch && batch.attempts >= 2) {
      ok('pushId 幂等重推', `attempts=${batch.attempts}，成绩条数不变（${after.json.data.scores.length}）`);
    } else bad('pushId 幂等重推', `HTTP ${again.status} scores ${beforeCount}→${after.json.data.scores.length}`);
  }

  /* 13. T-04 联动：实训立项 → 向考试平台申领准入资格（Idempotency-Key） */
  const grant = await request(`${BASE.training}/admin/grant-admission`, 'POST', {
    body: { userId: 'u_stu1', examId: 'e_dp_admission', courseId: 'course_2', attemptId: 'att_seed_03', totalScore: 88, level: 'excellent' }
  });
  if (grant.status === 200 && grant.json && grant.json.data && ['granted', 'exists'].includes(grant.json.data.status)) {
    ok('T-04 准入资格申领（实训 → 考试）', `status=${grant.json.data.status} admission=${(grant.json.data.admissionId || '').slice(0, 12) || '-'}`);
  } else bad('T-04 准入资格申领', `HTTP ${grant.status} ${grant.raw.slice(0, 200)}`);

  /* 14. 考试平台侧可见该资格（经网关查询，训练平台身份） */
  const adq = await callL2(`${BASE.gw}/api/v1/integration/training/admissions?userId=u_stu1`, 'GET', { appKey: APP.training, secret: SECRET.trainingApp });
  const admitted = adq.status === 200 && adq.json && adq.json.data && (adq.json.data.items || []).some((x) => x.status === 'active' || x.grantSource === 'workshop');
  if (admitted) ok('准入资格在考试平台可查', `items=${adq.json.data.items.length} active=${adq.json.data.activeCount}`);
  else bad('准入资格查询', `HTTP ${adq.status} ${adq.raw.slice(0, 200)}`);

  /* 15. T-01 反向拉取成绩单（实训 → 网关 → 考试） */
  const pull = await request(`${BASE.training}/admin/pull`, 'POST', { body: { userId: 'u_stu1' } });
  if (pull.status === 200 && pull.json && pull.json.data && pull.json.data.total >= 1) {
    ok('T-01 反向拉取成绩单（经网关）', `total=${pull.json.data.total} 本页 ${pull.json.data.items} 条`);
  } else bad('T-01 反向拉取', `HTTP ${pull.status} ${pull.raw.slice(0, 200)}`);

  /* 16. 推送对账：已生效成绩是否都进了批次 */
  const rec = await request(`${BASE.exam}/api/v1/admin/integration/training/reconcile`, 'POST', { headers: auth, body: {} });
  if (rec.status === 200 && rec.json && rec.json.data && rec.json.data.missingCount === 0 && rec.json.data.consistent === true) {
    ok('成绩推送对账一致', `已生效 ${rec.json.data.gradedCount} / 已入队 ${rec.json.data.pushedCount} / 缺失 0`);
  } else bad('成绩推送对账', `HTTP ${rec.status} ${rec.raw.slice(0, 200)}`);
}

main();

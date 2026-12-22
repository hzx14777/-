#!/usr/bin/env node
/**
 * 自学平台 → 考试平台 → 实训平台 端到端验收脚本
 *
 * 依据：《考试平台与自学平台对接技术文档》I-01~I-08、《考试平台与实训平台对接技术文档》T-01~T-08
 *
 * 做法：
 *   1) 起两个 Mock 对端：自学平台(18081)、实训平台(18082)，双方都按文档要求验签；
 *   2) 起一个隔离数据目录的 BFF 实例（18080），指向两个 Mock；
 *   3) 按验收用例逐条打真实 HTTP，最后汇总 PASS/FAIL 并以退出码反映结果。
 *
 * 运行（Windows / Git Bash 均可）：
 *   node scripts/verify-cross-platform.js            # 全量
 *   node scripts/verify-cross-platform.js --keep     # 保留临时数据目录，便于看落库结果
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT_BFF = Number(process.env.VERIFY_PORT_BFF || 18080);
const PORT_LEARNING = Number(process.env.VERIFY_PORT_LEARNING || 18081);
const PORT_TRAINING = Number(process.env.VERIFY_PORT_TRAINING || 18082);
const PEER_SECRET = 'peer-demo-secret';
const TRAINING_SECRET = 'training-demo-secret';
/* 服务态入站的直连联调凭证（未经网关时用平台密钥放行，见 gatewayAuth）
   安全加固后 BFF 不再内置默认平台密钥：联调脚本显式注入本进程随机/约定值，并在 startBff 中透传。 */
const PLATFORM_KEY = process.env.YJ_PLATFORM_KEY || 'verify-cross-platform-platform-key';
const ADMIN = { account: 'admin', password: process.env.YJ_MOCK_PASSWORD || '123456' };

const results = [];
const ok = (name, detail = '') => results.push({ name, pass: true, detail });
const bad = (name, detail = '') => results.push({ name, pass: false, detail });

/* ---------------- 通用 HTTP ---------------- */
function request(port, method, pathname, { headers = {}, body, timeout = 5000 } = {}) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const rq = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': data.length } : {}, headers),
      timeout
    }, (rs) => {
      let raw = '';
      rs.setEncoding('utf8');
      rs.on('data', (c) => { raw += c; });
      rs.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ status: rs.statusCode, json, raw });
      });
    });
    rq.on('timeout', () => { rq.destroy(); resolve({ status: 0, json: null, raw: 'timeout' }); });
    rq.on('error', (e) => resolve({ status: 0, json: null, raw: e.message }));
    if (data) rq.write(data);
    rq.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');

/* 对端层四行签名（与 peer-learning.js 同算法，独立实现以便交叉验证） */
function peerSign(secret, appCode, requestId, ts, rawBody) {
  const canonical = [appCode, requestId, ts, sha256(Buffer.from(rawBody || '', 'utf8'))].join('\n');
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}
/* 实训出站五要素签名（与 training.signOutbound 同算法） */
function trainingSign(secret, method, pathname, requestId, ts, rawBody) {
  const canonical = [String(method).toUpperCase(), pathname, requestId, ts, sha256(Buffer.from(rawBody || '', 'utf8'))].join('\n');
  return 'hmac-sha256 ' + crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

/* =====================================================================
 * 一、Mock 自学平台（/api/v1/learning/internal/peers/...）
 * ===================================================================== */
const learningState = {
  progress: { u_stu1: { course_2: 85, course_3: 60 }, u_stu2: { course_2: 100 } },
  receipts: [],
  signFailures: 0,
  calls: []
};

function learningMock() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      learningState.calls.push(`${req.method} ${p}`);

      /* 免鉴权端点 I-01 / I-02 */
      if (p === '/api/v1/learning/internal/peers' && req.method === 'GET') {
        return send(200, {
          code: 'OK', message: 'success',
          data: {
            appCode: 'exam', eventTypes: ['course.completed'],
            peers: [{ code: 'exam', enabled: true, push_path: '/api/v1/exam/internal/events/learning' }],
            signScheme: { algorithm: 'HMAC-SHA256', header: 'X-Peer-Sign', canonical: 'appCode\\nrequestId\\ntimestamp\\nsha256(rawBody)' }
          }
        });
      }
      if (p === '/api/v1/learning/internal/peers/exam/handshake' && req.method === 'GET') {
        return send(200, { code: 'OK', data: { appCodeMatched: true, peerEnabled: true, auth: { mode: 'auto', secretRef: 'YJ_LEARNING_PEER_SIGN_SECRET' } } });
      }

      /* 其余端点强制验签：故意错签必须被识别，才能证明出站签名链路是真的 */
      const given = String(req.headers['x-peer-sign'] || req.headers['x-internal-sign'] || '');
      const expect = peerSign(PEER_SECRET, 'exam', String(req.headers['x-request-id'] || ''), String(req.headers['x-timestamp'] || ''), raw);
      if (!given || given !== expect) {
        learningState.signFailures += 1;
        return send(401, { code: 'AUTH_REQUIRED', message: '对端签名校验失败（mock）' });
      }

      if (p === '/api/v1/learning/internal/peers/exam/receipts' && req.method === 'POST') {
        let b = {};
        try { b = JSON.parse(raw || '{}'); } catch { b = {}; }
        learningState.receipts.push(b);
        return send(200, { code: 'OK', data: { eventId: b.eventId, status: 'recorded' } });
      }
      if (p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/pull$/) && req.method === 'GET') {
        return send(200, { code: 'OK', data: { items: [], hasMore: false, nextAfterId: Number(url.searchParams.get('afterId') || 0), nextCursor: null } });
      }
      if (p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/replay$/) && req.method === 'POST') {
        return send(200, { code: 'OK', data: { replayed: 0 } });
      }
      if (p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/events\//) && req.method === 'GET') {
        return send(200, { code: 'OK', data: { eventId: decodeURIComponent(p.split('/').pop()), status: 'delivered' } });
      }
      const m = p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/students\/([\w-]+)\/completion\/([0-9]+)$/);
      if (m && req.method === 'GET') {
        const userId = m[1];
        const courseKey = `course_${m[2]}`;
        const row = (learningState.progress[userId] || {})[courseKey];
        if (row === undefined) return send(404, { code: 'NOT_FOUND', message: '课程不存在或无学习记录' });
        const threshold = 80;
        const unlocked = row >= threshold && row <= 100;
        return send(200, {
          code: 'OK', message: 'success',
          data: {
            userId, courseId: courseKey, completed: row >= 100, unlocked,
            unlockThreshold: threshold, progress: row,
            completedChapters: Math.round(row / 20), totalChapters: 5,
            completedAt: row >= 100 ? '2026-11-06T08:00:00Z' : null,
            recordId: 'rec_mock', ruleVersion: 'v1',
            reason: unlocked ? '' : 'progress_insufficient'
          }
        });
      }
      const p2 = p.match(/^\/api\/v1\/learning\/internal\/peers\/exam\/students\/([\w-]+)\/progress$/);
      if (p2 && req.method === 'GET') {
        return send(200, { code: 'OK', data: { userId: p2[1], courses: learningState.progress[p2[1]] || {} } });
      }
      return send(404, { code: 'NOT_FOUND', message: `mock 未实现：${req.method} ${p}` });
    });
  });
  return new Promise((resolve) => server.listen(PORT_LEARNING, '127.0.0.1', () => resolve(server)));
}

/* =====================================================================
 * 二、Mock 实训平台（接收成绩推送 T-08，按 pushId 幂等，回执 T-06）
 * ===================================================================== */
const trainingState = { batches: new Map(), signFailures: 0, badEnvelope: [], received: 0 };

function trainingMock() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method !== 'POST') return send(404, { code: 'NOT_FOUND', message: 'mock 只接受 POST' });

      const sign = String(req.headers['x-internal-sign'] || '');
      const expect = trainingSign(TRAINING_SECRET, 'POST', url.pathname, String(req.headers['x-request-id'] || ''), String(req.headers['x-timestamp'] || ''), raw);
      if (sign !== expect) {
        trainingState.signFailures += 1;
        return send(401, { code: 'AUTH_REQUIRED', message: '出站签名校验失败（mock）' });
      }

      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch { b = {}; }
      if (b.dataType !== 'exam.scores' || !b.pushId || !Array.isArray(b.scores)) {
        trainingState.badEnvelope.push({ dataType: b.dataType, pushId: b.pushId, count: Array.isArray(b.scores) ? b.scores.length : -1 });
        return send(422, { code: 'EVENT_NOT_ALLOWED', message: 'dataType 或报文结构不符合 exam.scores/1.0' });
      }
      trainingState.received += 1;
      const prev = trainingState.batches.get(b.pushId);
      trainingState.batches.set(b.pushId, {
        pushId: b.pushId, schemaVersion: b.schemaVersion, count: b.count,
        scoreIds: b.scores.map((x) => x.scoreId), attempts: (prev ? prev.attempts : 0) + 1, at: new Date().toISOString()
      });
      /* 异步回执 accepted（模拟实训平台落库后回执），失败不影响本次响应 */
      setTimeout(() => {
        request(PORT_BFF, 'POST', '/api/v1/integration/training/receipts', {
          headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop', 'X-Auth-Mode': 'service' },
          body: {
            pushId: b.pushId, status: 'accepted', scoreCount: b.count, acceptedCount: b.count,
            operatorId: 'ws_mock', receivedAt: new Date().toISOString()
          }
        }).catch(() => {});
      }, 120);
      return send(200, { code: 'OK', message: 'accepted', data: { pushId: b.pushId, accepted: b.count } });
    });
  });
  return new Promise((resolve) => server.listen(PORT_TRAINING, '127.0.0.1', () => resolve(server)));
}

/* =====================================================================
 * 三、起 BFF（隔离数据目录）
 * ===================================================================== */
function startBff(dataDir, logFile) {
  const env = Object.assign({}, process.env, {
    YJ_PORT: String(PORT_BFF),
    YJ_HOST: '127.0.0.1',
    YJ_DATA_DIR: dataDir,
    YJ_SESSION_SECRET: 'verify-cross-platform-session',
    YJ_PLATFORM_KEY: PLATFORM_KEY,
    YJ_JIT_ENABLED: '0',
    YJ_GOOGLE_ENABLED: '0',
    /* 自学平台对端通道：直连 Mock（不经网关），强制验签 */
    YJ_LEARNING_PEER_ENABLED: '1',
    YJ_LEARNING_PEER_MODE: 'enforce',
    YJ_LEARNING_PEER_DIRECT: '1',
    YJ_LEARNING_PEER_BASE: `http://127.0.0.1:${PORT_LEARNING}`,
    YJ_LEARNING_PEER_SIGN_SECRET: PEER_SECRET,
    YJ_LEARNING_PEER_AUTO_RECEIPT: '1',
    YJ_LEARNING_RECONCILE: '0',
    /* 实训平台：自动推送 + 短退避，便于验证重试 */
    YJ_TRAINING_ENABLED: '1',
    YJ_TRAINING_BASE_URL: `http://127.0.0.1:${PORT_TRAINING}`,
    YJ_TRAINING_SIGN_SECRET: TRAINING_SECRET,
    YJ_TRAINING_AUTO_PUSH: '1',
    YJ_TRAINING_RETRY_DELAYS: '800,1500',
    YJ_TRAINING_MAX_ATTEMPTS: '3',
    YJ_TRAINING_QUEUE_INTERVAL_MS: '600000'
  });
  const out = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', out, out] });
  return child;
}

async function waitBff(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await request(PORT_BFF, 'GET', '/api/v1/health', { timeout: 1000 });
    if (r.status === 200) return true;
    await sleep(300);
  }
  return false;
}

/* =====================================================================
 * 四、验收用例
 * ===================================================================== */
async function main() {
  const keep = process.argv.includes('--keep');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-verify-'));
  const logFile = path.join(dataDir, 'bff.log');
  const servers = [];
  let bff = null;

  /* 单元级：不依赖进程，先跑（失败也继续，便于一次看到全部结论） */
  unitChecks();

  try {
    servers.push(await learningMock());
    servers.push(await trainingMock());
    bff = startBff(dataDir, logFile);
    if (!await waitBff()) {
      bad('BFF 启动', `未在超时内就绪，日志：${readTail(logFile)}`);
      throw new Error('bff not ready');
    }
    ok('BFF 启动', `http://127.0.0.1:${PORT_BFF}，数据目录 ${dataDir}`);

    await integrationChecks();
  } catch (e) {
    if (!results.some((r) => !r.pass)) bad('执行中断', e.message);
  } finally {
    if (bff) bff.kill();
    servers.forEach((s) => s.close());
    await sleep(200);
    if (!keep) { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    else console.log(`\n保留数据目录：${dataDir}`);
  }

  /* 汇总 */
  const passed = results.filter((r) => r.pass).length;
  console.log('\n================ 验收结果 ================');
  results.forEach((r, i) => {
    console.log(`${String(i + 1).padStart(2, '0')}. [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? `  —  ${r.detail}` : ''}`);
  });
  console.log(`\n合计 ${passed}/${results.length} 通过`);
  console.log(`Mock 侧签名失败计数：learning=${learningState.signFailures} training=${trainingState.signFailures}`);
  process.exit(passed === results.length ? 0 : 1);
}

function readTail(file, n = 20) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    return lines.slice(-n).join(' | ');
  } catch { return '(无日志)'; }
}

/* ---------------- 单元级断言 ---------------- */
function unitChecks() {
  const peer = require('../peer-learning');
  const training = require('../training');

  /* 1. 四行签名向量自洽（同输入必同签名，且大小写为小写十六进制） */
  const s1 = peer.peerSign({ appCode: 'exam', requestId: 'req_abc', timestamp: '1762406400', rawBody: Buffer.from('{"a":1}'), secret: 'k' });
  const s2 = peer.peerSign({ appCode: 'exam', requestId: 'req_abc', timestamp: '1762406400', rawBody: Buffer.from('{"a":1}'), secret: 'k' });
  const s3 = peer.peerSign({ appCode: 'exam', requestId: 'req_abc', timestamp: '1762406400', rawBody: Buffer.from('{"a": 1}'), secret: 'k' });
  if (s1.signature === s2.signature && s1.signature !== s3.signature && /^[0-9a-f]{64}$/.test(s1.signature)) {
    ok('对端层签名：同字节同签名、改空格即变、小写 hex', s1.signature.slice(0, 12) + '…');
  } else bad('对端层签名', '签名未随原始字节变化或格式非小写 hex');

  /* 2. GET 空 body 的哈希必须是空串 SHA256（文档 §6.3） */
  const empty = sha256(Buffer.alloc(0));
  if (empty.startsWith('e3b0c442')) ok('空 body 哈希取值', 'e3b0c442…（标准空串摘要）');
  else bad('空 body 哈希取值', empty);

  /* 3. courseId 归一：course_2 → 2，纯数字原样，非法返回空串 */
  const c1 = peer.courseIdForPath('course_2');
  const c2 = peer.courseIdForPath('2');
  const c3 = peer.courseIdForPath('course_x');
  if (c1 === '2' && c2 === '2' && c3 === '') ok('courseId 进路径归一为纯数字', 'course_2→2，非法→空');
  else bad('courseId 归一', `得到 ${c1}/${c2}/${c3 || '(空)'}`);

  /* 4. 事件节流：进度回退丢弃、相邻不足 5 点合并、完成事实去重 */
  const fakeDb = { prerequisites: [], learningEvents: [] };
  peer.init({ signSecret: '' }, async () => ({ status: 0 }), { db: () => fakeDb, save: () => {}, audit: () => {}, iso: () => '2026-11-06T00:00:00+08:00', uid: (p) => `${p}_1` });
  const base = { eventId: 'evt_1', eventType: 'course.completed', occurredAt: '2026-11-06T00:00:00Z', sourcePlatform: 'learning', data: { userId: 'u1', courseId: 'course_2', progress: 90, completed: false, ruleVersion: 'v1' } };
  const a1 = peer.applyCourseCompleted(base);
  const a2 = peer.applyCourseCompleted(Object.assign({}, base, { eventId: 'evt_2', data: Object.assign({}, base.data, { progress: 85 }) }));
  const a3 = peer.applyCourseCompleted(Object.assign({}, base, { eventId: 'evt_3', data: Object.assign({}, base.data, { progress: 92 }) }));
  const a4 = peer.applyCourseCompleted(Object.assign({}, base, { eventId: 'evt_4', data: Object.assign({}, base.data, { progress: 100, completed: true }) }));
  if (a1.action === 'created' && a2.action === 'dropped_regression' && a3.action === 'merged_close_progress' && a4.action === 'updated') {
    ok('事件节流：单调不减 / 5 点合并 / 完成更新', `${a1.action} → ${a2.action} → ${a3.action} → ${a4.action}`);
  } else bad('事件节流', `${a1.action}/${a2.action}/${a3.action}/${a4.action}`);

  /* 5. 成绩单幂等键：scoreId 由 attemptId 稳定派生 */
  const sid1 = training.scoreIdOf('att_10231');
  const sid2 = training.scoreIdOf('att_10231');
  if (sid1 === sid2 && sid1 === 'sc_att_10231') ok('成绩单主键稳定派生', sid1);
  else bad('成绩单主键', sid1);

  /* 6. 推送报文：dataType/schemaVersion/count 与 scores 一致，且不复用事件封套 */
  const db = { exams: [{ id: 'exam_03', title: '结业综合考试', type: 'final', courseId: 'course_2' }], papers: [{ id: 'p1', totalScore: 100, passRate: 0.7 }], users: [{ id: 'stu_1001', name: '张三', studentNo: '2026010101' }], courses: [{ id: 'course_2', name: '警务信息化基础' }], admissions: [] };
  const att = { id: 'att_10231', examId: 'exam_03', paperId: 'p1', userId: 'stu_1001', status: 'graded', totalScore: 86.5, objectiveScore: 60, essayScore: 26.5, totalPassed: true, dualPass: true, level: 'excellent', submittedAt: '2026-11-05T14:30:00+08:00', gradedAt: '2026-11-05T15:00:00+08:00', updatedAt: '2026-11-05T15:00:00+08:00' };
  const rec = training.buildScoreRecord(db, att);
  const payload = training.buildPushPayload([rec], { pushId: 'tp_fixed' });
  const noEnvelope = payload.body.eventId === undefined && payload.body.eventType === undefined;
  if (payload.body.dataType === 'exam.scores' && payload.body.schemaVersion === '1.0' && payload.body.count === 1 && payload.body.scores.length === 1 && noEnvelope) {
    ok('成绩推送报文结构（dataType + pushId，刻意不用事件封套）', `pushId=${payload.pushId} count=${payload.body.count}`);
  } else bad('成绩推送报文结构', JSON.stringify(payload.body).slice(0, 160));

  /* 7. 成绩单不含题干/答案/解析（红线：不出题库） */
  const leak = ['answer', 'analysis', 'stem', 'options', 'snapshot'].filter((k) => Object.prototype.hasOwnProperty.call(rec, k));
  if (!leak.length) ok('成绩单不泄漏题库字段', '无 answer/analysis/stem/options/snapshot');
  else bad('成绩单泄漏题库字段', leak.join(','));
}

/* ---------------- 集成级断言 ---------------- */
async function integrationChecks() {
  const eventPath = '/api/v1/exam/internal/events/learning';
  const mkEvent = (eventId, progress = 100, extra = {}) => Object.assign({
    eventId, eventType: 'course.completed', eventVersion: 'v1',
    occurredAt: '2026-11-06T08:00:00Z', sourcePlatform: 'learning',
    sourceEntityId: 'course_2', actorId: 'usr_10000', correlationId: `flow_${eventId}`, requestId: 'req_integration',
    data: {
      userId: 'u_stu1', courseId: 'course_2', courseTitle: '警务信息化基础',
      progress, completed: progress >= 100, completedChapters: 5, totalChapters: 5,
      durationSec: 7200, completedAt: progress >= 100 ? '2026-11-06T08:00:00Z' : null, ruleVersion: 'v1'
    }
  }, extra);

  const postEvent = (body, { sign = true, secret = PEER_SECRET } = {}) => {
    const raw = JSON.stringify(body);
    const rid = 'req_' + crypto.randomBytes(4).toString('hex');
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = { 'X-App-Code': 'exam', 'X-Request-Id': rid, 'X-Timestamp': ts };
    if (sign) headers['X-Peer-Sign'] = peerSign(secret, 'exam', rid, ts, raw);
    return request(PORT_BFF, 'POST', eventPath, { headers, body: raw });
  };

  /* 1. 合法签名事件接收 */
  const evId = 'evt_' + crypto.randomBytes(6).toString('hex').toUpperCase();
  const r1 = await postEvent(mkEvent(evId));
  if (r1.status === 200 && r1.json && r1.json.code === 'OK' && r1.json.data.status === 'accepted') {
    ok('I-05 接收 course.completed 事件', `200 / ${r1.json.data.status} / 投影 ${r1.json.data.projection}`);
  } else bad('I-05 接收 course.completed 事件', `HTTP ${r1.status} ${r1.raw.slice(0, 160)}`);

  /* 2. 同一 eventId 重复推送 → duplicate，不产生第二条记录 */
  const r2 = await postEvent(mkEvent(evId));
  if (r2.status === 200 && r2.json && r2.json.data && r2.json.data.duplicate === true) {
    ok('I-05 幂等去重（同 eventId 重推）', 'duplicate=true');
  } else bad('I-05 幂等去重', `HTTP ${r2.status} ${r2.raw.slice(0, 160)}`);

  /* 3. 错签 → 401 */
  const r3 = await postEvent(mkEvent('evt_' + crypto.randomBytes(4).toString('hex')), { secret: 'wrong-secret' });
  if (r3.status === 401 && r3.json && r3.json.code === 'AUTH_REQUIRED') ok('I-05 错签拒绝', `401 ${r3.json.message}`);
  else bad('I-05 错签拒绝', `HTTP ${r3.status} ${r3.raw.slice(0, 160)}`);

  /* 4. 缺 eventId → 400 */
  const r4 = await postEvent({ eventType: 'course.completed', data: { userId: 'u1', courseId: 'course_2' } });
  if (r4.status === 400) ok('I-05 缺 eventId → 400', r4.json && r4.json.message);
  else bad('I-05 缺 eventId', `HTTP ${r4.status}`);

  /* 5. 非白名单事件 → 422 */
  const r5 = await postEvent(mkEvent('evt_' + crypto.randomBytes(4).toString('hex'), 50, { eventType: 'progress.updated' }));
  if (r5.status === 422 && r5.json && r5.json.code === 'EVENT_NOT_ALLOWED') ok('I-05 非白名单事件 → 422', r5.json.message);
  else bad('I-05 非白名单事件', `HTTP ${r5.status} ${r5.raw.slice(0, 120)}`);

  /* 6. 回执异步闭环（I-06）：Mock 自学平台应收到 accepted 回执 */
  let receipt = null;
  for (let i = 0; i < 20 && !receipt; i += 1) {
    receipt = learningState.receipts.find((x) => x.eventId === evId) || null;
    if (!receipt) await sleep(150);
  }
  if (receipt && receipt.status === 'accepted') ok('I-06 回执闭环', `eventId=${receipt.eventId} status=${receipt.status}`);
  else bad('I-06 回执闭环', 'Mock 未收到 accepted 回执');

  /* 7. 管理端登录（后续用例需要会话） */
  const login = await request(PORT_BFF, 'POST', '/api/v1/auth/password/login', { body: ADMIN });
  const token = login.json && login.json.data && (login.json.data.token || login.json.data.accessToken);
  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  if (token) ok('管理员登录', `role=${(login.json.data.user && login.json.data.user.role) || 'admin'}`);
  else bad('管理员登录', `HTTP ${login.status} ${login.raw.slice(0, 160)}`);

  /* 8. 对端通道状态（I-01~I-08 配置自检） */
  const st = await request(PORT_BFF, 'GET', '/api/v1/admin/integration/learning/peer', { headers: auth });
  if (st.status === 200 && st.json && st.json.data && st.json.data.enabled && st.json.data.signConfigured) {
    ok('对端通道状态自检', `mode=${st.json.data.mode} 事件 ${st.json.data.eventCount} 条 待回执 ${st.json.data.pendingReceipts}`);
  } else bad('对端通道状态自检', `HTTP ${st.status} ${st.raw.slice(0, 160)}`);

  /* 9. 握手自检（I-02） */
  const hs = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/learning/handshake', { headers: auth, body: {} });
  if (hs.status === 200 && hs.json && hs.json.data && hs.json.data.data && hs.json.data.data.appCodeMatched) {
    ok('I-02 握手自检', `appCodeMatched=true auth.mode=${hs.json.data.data.auth.mode}`);
  } else bad('I-02 握手自检', `HTTP ${hs.status} ${hs.raw.slice(0, 160)}`);

  /* 10. 准入回源达标（I-03，进度 85%） */
  const ad1 = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/learning/admission', { headers: auth, body: { userId: 'u_stu1', courseId: 'course_2' } });
  if (ad1.status === 200 && ad1.json && ad1.json.data && ad1.json.data.unlocked === true && ad1.json.data.unlockThreshold === 80) {
    ok('I-03 准入回源达标', `unlocked=true progress=${ad1.json.data.progress} threshold=${ad1.json.data.unlockThreshold}`);
  } else bad('I-03 准入回源达标', `HTTP ${ad1.status} ${ad1.raw.slice(0, 200)}`);

  /* 11. 准入回源未达标（进度 60%）→ unlocked=false + reason */
  const ad2 = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/learning/admission', { headers: auth, body: { userId: 'u_stu1', courseId: 'course_3' } });
  if (ad2.status === 200 && ad2.json && ad2.json.data && ad2.json.data.unlocked === false && ad2.json.data.reason === 'progress_insufficient') {
    ok('I-03 准入回源未达标', `unlocked=false reason=${ad2.json.data.reason} progress=${ad2.json.data.progress}`);
  } else bad('I-03 准入回源未达标', `HTTP ${ad2.status} ${ad2.raw.slice(0, 200)}`);

  /* 12. courseId 非法（无数字）→ 400，绝不拼进路径 */
  const ad3 = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/learning/admission', { headers: auth, body: { userId: 'u_stu1', courseId: 'course_x' } });
  if (ad3.status === 400) ok('I-03 courseId 非法拦截', ad3.json && ad3.json.message);
  else bad('I-03 courseId 非法拦截', `HTTP ${ad3.status}`);

  /* 13. 成绩推送 T-08：管理员触发，Mock 实训平台验签通过并回执 */
  const push = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/training/push', { headers: auth, body: { limit: 5 } });
  if (push.status === 200 && push.json && push.json.data && push.json.data.status === 'delivered') {
    ok('T-08 成绩推送投递', `pushId=${push.json.data.pushId} ${push.json.data.scoreCount} 条 status=delivered`);
  } else bad('T-08 成绩推送投递', `HTTP ${push.status} ${push.raw.slice(0, 200)}`);

  /* 14. Mock 侧收到的报文结构（dataType / schemaVersion / count / scoreId 集合） */
  const batches = [...trainingState.batches.values()];
  const lastBatch = batches[batches.length - 1];
  if (lastBatch && lastBatch.schemaVersion === '1.0' && lastBatch.count === lastBatch.scoreIds.length && trainingState.badEnvelope.length === 0) {
    ok('T-08 报文结构对端可解析', `pushId=${lastBatch.pushId} count=${lastBatch.count} scoreIds=${lastBatch.scoreIds.slice(0, 2).join(',')}`);
  } else bad('T-08 报文结构', JSON.stringify(trainingState.badEnvelope[0] || lastBatch || {}).slice(0, 160));

  /* 15. 回执闭环：流水状态流转为 acknowledged，receiptStatus=accepted */
  let logs = null;
  for (let i = 0; i < 20; i += 1) {
    const r = await request(PORT_BFF, 'GET', '/api/v1/admin/integration/training/push?limit=5', { headers: auth });
    const list = (r.json && r.json.data && (r.json.data.items || r.json.data.list)) || null;
    if (list && list.some((x) => x.status === 'acknowledged' && x.receiptStatus === 'accepted')) { logs = list; break; }
    await sleep(200);
  }
  if (logs) ok('T-06 回执闭环（已推送 → 已确认）', `流水 ${logs[0].pushId} → ${logs[0].status}/${logs[0].receiptStatus}`);
  else bad('T-06 回执闭环', '流水未出现 acknowledged + accepted');

  /* 16. 幂等重推：同一 pushId 再推一次，Mock 侧批次数不增加（按 pushId 覆盖） */
  const pushAgain = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/training/push', { headers: auth, body: { pushId: lastBatch && lastBatch.pushId, limit: 5 } });
  const sameBatch = [...trainingState.batches.values()].filter((x) => x.pushId === (lastBatch && lastBatch.pushId));
  if (pushAgain.status === 200 && sameBatch.length === 1 && sameBatch[0].attempts >= 2) {
    ok('T-08 同 pushId 重推幂等', `批次 attempts=${sameBatch[0].attempts}，对端未新增批次`);
  } else bad('T-08 同 pushId 重推幂等', `HTTP ${pushAgain.status} batches=${sameBatch.length}`);

  /* 17. 成绩单游标查询 T-01：与推送同 schema */
  const q = await request(PORT_BFF, 'GET', '/api/v1/integration/training/scores?userId=u_stu1&limit=5', { headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop' } });
  if (q.status === 200 && q.json && q.json.data && q.json.data.dataType === 'exam.scores' && Array.isArray(q.json.data.items)) {
    ok('T-01 成绩单游标查询', `total=${q.json.data.total} hasMore=${q.json.data.hasMore}`);
  } else bad('T-01 成绩单游标查询', `HTTP ${q.status} ${q.raw.slice(0, 160)}`);

  /* 18. 分页上限校验：limit=500 > MAX_PAGE(200) → 400 */
  const q2 = await request(PORT_BFF, 'GET', '/api/v1/integration/training/scores?userId=u_stu1&limit=500', { headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop' } });
  if (q2.status === 400) ok('T-01 分页上限校验', q2.json && q2.json.message);
  else bad('T-01 分页上限校验', `HTTP ${q2.status}`);

  /* 19. 通过名单 T-05（服务态，直连宽松模式） */
  const passed = await request(PORT_BFF, 'GET', '/api/v1/exam/internal/exams/e_dp_admission/passed', { headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop' } });
  if (passed.status === 200 && passed.json && passed.json.code === 'OK') ok('T-05 考试通过名单', `items=${(passed.json.data && (passed.json.data.items || [])).length}`);
  else bad('T-05 考试通过名单', `HTTP ${passed.status} ${passed.raw.slice(0, 160)}`);

  /* 20. 准入资格发放 T-04：缺 Idempotency-Key → 400；带键 → 成功且重放返回同一资格 */
  const noKey = await request(PORT_BFF, 'POST', '/api/v1/exam/internal/admissions', { headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop' }, body: { userId: 'u_stu1', courseId: 'course_2' } });
  const idemKey = 'adm_verify_' + Date.now();
  const grant1 = await request(PORT_BFF, 'POST', '/api/v1/exam/internal/admissions', {
    headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop', 'X-Auth-Mode': 'service', 'Idempotency-Key': idemKey },
    body: { userId: 'u_stu1', courseId: 'course_2', validDays: 30, grantReason: 'verify' }
  });
  const grant2 = await request(PORT_BFF, 'POST', '/api/v1/exam/internal/admissions', {
    headers: { 'X-Platform-Key': PLATFORM_KEY, 'X-Client-Id': 'workshop', 'X-Auth-Mode': 'service', 'Idempotency-Key': idemKey },
    body: { userId: 'u_stu1', courseId: 'course_2', validDays: 30, grantReason: 'verify' }
  });
  const g1 = grant1.json && grant1.json.data;
  const g2 = grant2.json && grant2.json.data;
  if (noKey.status === 400 && grant1.status === 200 && g1 && g1.admissionId && g2 && g2.admissionId === g1.admissionId && g2.idempotentReplay) {
    ok('T-04 准入资格发放 + Idempotency-Key 幂等', `${g1.admissionId} 重放命中`);
  } else bad('T-04 准入资格发放幂等', `noKey=${noKey.status} first=${grant1.status} second=${grant2.status} replay=${g2 && g2.idempotentReplay}`);

  /* 21. 对账：已生效成绩与推送流水一致性 */
  const rec = await request(PORT_BFF, 'POST', '/api/v1/admin/integration/training/reconcile', { headers: auth, body: {} });
  if (rec.status === 200 && rec.json && rec.json.data && typeof rec.json.data.missingCount === 'number') {
    ok('成绩推送对账', `已生效 ${rec.json.data.gradedCount} / 已入队 ${rec.json.data.pushedCount} / 缺失 ${rec.json.data.missingCount}`);
  } else bad('成绩推送对账', `HTTP ${rec.status} ${rec.raw.slice(0, 160)}`);
}

main();

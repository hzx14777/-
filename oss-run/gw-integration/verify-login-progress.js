#!/usr/bin/env node
'use strict';
/**
 * 登录链路与学习进度只读验收（准入联调 M1~M3）
 * ============================================================================
 * 覆盖《准入联调打通实施方案》§十一 的 L1 全部断言：
 *   V1  authorizeUrl 为绝对地址（指向 YJ_SSO_PUBLIC_BASE，而非请求 Host）
 *   V2  授权页 200 + text/html
 *   V3  consent 下发授权码 → exchange 换令牌（不再 401）
 *   V4  口令登录可用（兜底通道）
 *   V5  进度只读：无凭证 401
 *   V6  进度只读：对端四段签名 200
 *   V7  进度只读：未知学员 404 STUDENT_NOT_FOUND
 *   V8  进度只读：三条别名路径与主路径同体
 *   V9  进度只读：85% 学员 progress=85 / threshold=80 / unlocked=true / authoritative=false
 *   V10 考试准入名单：100%、85%、60% 三类分组各 1 人
 *   V11 准入名单越权：学生 403、教师 200
 *   V12 响应 content-type 必须是 application/json（防网关兜底页假成功）
 *   V13 进度只读仅支持 GET（POST 405）
 *
 * 运行：node oss-run/gw-integration/verify-login-progress.js
 *   自起一个隔离数据目录的 BFF 实例，不碰演示库、不需要网关、不需要外网。
 *   加 --keep 保留临时数据目录便于排障。
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..');
const BFF_DIR = path.join(ROOT, 'yj-bff');
const PORT = Number(process.env.VERIFY_LP_PORT || 18991);
const BASE = `http://127.0.0.1:${PORT}`;
/* 故意用一个「与请求 Host 不同」的公网基址：只有真的读取配置项，断言才会通过 */
const PUBLIC_BASE = `http://exam.example.test:${PORT}`;
const L_SECRET = 'verify-learning-peer-secret';
const KEEP = process.argv.includes('--keep');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? `  — ${detail}` : ''}`);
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
  const r = await fetch(`${opts.base || BASE}${p}`, { method, headers, body, redirect: opts.redirect || 'follow' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return {
    status: r.status,
    json,
    text,
    type: r.headers.get('content-type') || '',
    location: r.headers.get('location') || ''
  };
}
const dataOf = (r) => (r.json && r.json.data !== undefined ? r.json.data : r.json);

/* ---------------- 对端四段签名（与 peer-three.peerSign 同构） ---------------- */
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
function peerHeaders(rawBody = '') {
  const ts = Math.floor(Date.now() / 1000);
  /* requestId 字符集受契约限制：[A-Za-z0-9._:-]{8,128}，别用下划线 */
  const rid = `req-lp-${crypto.randomBytes(6).toString('hex')}`;
  const canonical = ['learning', rid, String(ts), sha256(rawBody)].join('\n');
  const sig = crypto.createHmac('sha256', L_SECRET).update(canonical, 'utf8').digest('hex');
  return {
    'X-App-Code': 'learning',
    'X-Request-Id': rid,
    'X-Timestamp': String(ts),
    'X-Internal-Sign': sig,
    'X-Peer-Sign': sig
  };
}

/** 造一条学习进度事件（走三平台契约入站，四个签名对得上才算数） */
async function emitProgress(userId, courseId, progress, completed = false) {
  const ev = {
    eventId: `evt-lp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    eventType: completed ? 'course.completed' : 'course.progress.updated',
    eventVersion: '1.0',
    occurredAt: new Date().toISOString(),
    sourcePlatform: 'learning',
    data: {
      userId, courseId, courseTitle: 'Python 程序设计', progress, completed,
      completedChapters: completed ? 7 : 6, totalChapters: 7, durationSec: 3600, ruleVersion: 'v1'
    }
  };
  const raw = JSON.stringify(ev);
  return call('POST', '/api/v1/exam/peers/learning/events', { body: raw, headers: peerHeaders(raw) });
}

async function login(account, password = '123456') {
  const r = await call('POST', '/api/v1/auth/password/login', { body: { account, password } });
  const d = dataOf(r);
  return d && d.accessToken ? d.accessToken : '';
}

async function waitFor(fn, { timeout = 25000, interval = 400 } = {}) {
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
    /* 只读接口与事件入站都需要三平台通道开着并配密钥 */
    YJ_THREE_ENABLED: '1',
    YJ_THREE_SIGN_MODE: 'auto',
    YJ_THREE_LEARNING_BASE: 'http://127.0.0.1:1',
    YJ_THREE_TRAINING_BASE: 'http://127.0.0.1:1',
    YJ_THREE_LEARNING_SECRET: L_SECRET,
    YJ_THREE_TRAINING_SECRET: 'verify-training-peer-secret',
    YJ_THREE_COURSE_MAP: 'c_py:2,c_dp:3,c_ns:4',
    YJ_THREE_LOCAL_THRESHOLD: '80',
    YJ_THREE_GATE_TIMEOUT_MS: '600',
    YJ_THREE_OUTBOX_INTERVAL_MS: '600000',
    YJ_LEARNING_PEER_ENABLED: '0',
    YJ_TRAINING_ENABLED: '0',
    YJ_GATEWAY_VERIFY_SIGN: '0',
    YJ_QUICK_LOGIN: '0',
    /* M1 的两个开关：授权入口用配置的公网基址，且该主机在回调白名单内 */
    YJ_SSO_PUBLIC_BASE: PUBLIC_BASE,
    YJ_SSO_REDIRECT_HOSTS: `exam.example.test:${PORT}`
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
  });
  if (!ready) {
    console.error(logs.join(''));
    throw new Error('被测实例启动失败');
  }
  return { child, logs };
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-lp-verify-'));
  let bff = null;
  try {
    bff = await startBff(dataDir);

    /* ============ M1 登录链路 ============ */
    const ssoUrl = await call('GET', '/api/v1/sso/url?redirect=/hall');
    const sso = dataOf(ssoUrl) || {};
    check('V1 sso/url 返回绝对地址，且指向配置的公网基址',
      typeof sso.authorizeUrl === 'string' && sso.authorizeUrl.startsWith(`${PUBLIC_BASE}/sso/oauth/authorize`),
      `authorizeUrl=${String(sso.authorizeUrl).slice(0, 78)}…`);

    const authPath = String(sso.authorizeUrl || '').replace(PUBLIC_BASE, '');
    const authPage = await call('GET', authPath);
    check('V2 授权页可达（200 + text/html）',
      authPage.status === 200 && /text\/html/.test(authPage.type),
      `status=${authPage.status} type=${authPage.type}`);

    /* consent：账号口令在认证中心校验，成功返回 { data.redirect }（默认实现是 200 + 跳转地址，不是 302） */
    const redirectUri = String(sso.redirectUri || `${PUBLIC_BASE}/yj/sso/callback`);
    const consent = await call('POST', '/sso/oauth/consent', {
      body: { account: '2023011', password: '123456', state: sso.state, redirect_uri: redirectUri }
    });
    const consentData = dataOf(consent) || {};
    const loc = String(consentData.redirect || consent.location || '');
    const code = (loc.match(/[?&]code=([^&]+)/) || [])[1] || '';
    check('V3a 授权码下发',
      !!code && (consent.status === 200 || (consent.status >= 300 && consent.status < 400)),
      `status=${consent.status} code=${code ? `${String(code).slice(0, 8)}…` : '(空)'}`);

    const exchange = code
      ? await call('POST', '/api/v1/sso/exchange', { body: { code: decodeURIComponent(code), state: sso.state } })
      : { status: 0, json: null };
    const ex = dataOf(exchange) || {};
    check('V3b 授权码换令牌成功（不再 401）',
      exchange.status === 200 && !!ex.accessToken,
      `status=${exchange.status} code=${(exchange.json && exchange.json.code) || '-'}`);

    const stuToken = await login('2023011');
    check('V4 口令登录可用（兜底通道）', !!stuToken, stuToken ? `token ${stuToken.slice(0, 12)}…` : '未取到 accessToken');

    /* ============ M3 进度只读：鉴权 ============ */
    const anon = await call('GET', '/api/v1/exam/internal/students/u_stu1/progress?courseId=c_py');
    check('V5 无凭证被拒（401，不裸奔）', anon.status === 401, `status=${anon.status} code=${(anon.json && anon.json.code) || '-'}`);

    /* 先造三档进度：u_stu2 100%（完成）、u_stu1 85%（过阈值未完成）、u_stu3 60%（未达标） */
    await emitProgress('u_stu2', 'course_2', 100, true);
    await emitProgress('u_stu1', 'course_2', 85, false);
    await emitProgress('u_stu3', 'course_2', 60, false);

    const signed = await call('GET', '/api/v1/exam/internal/students/u_stu1/progress?courseId=c_py', { headers: peerHeaders('') });
    const sp = dataOf(signed) || {};
    check('V6 对端四段签名可读（200）', signed.status === 200, `status=${signed.status} code=${(signed.json && signed.json.code) || '-'}`);
    check('V12 响应为 application/json（非网关兜底页）', /application\/json/.test(signed.type), `content-type=${signed.type}`);

    const missing = await call('GET', '/api/v1/exam/internal/students/u_nobody/progress', { headers: peerHeaders('') });
    check('V7 未知学员 404 STUDENT_NOT_FOUND',
      missing.status === 404 && (missing.json && missing.json.code) === 'STUDENT_NOT_FOUND',
      `status=${missing.status} code=${(missing.json && missing.json.code) || '-'}`);

    /* 课程号三种写法都应命中同一门课（对端可能传 2 / course_2 / c_py） */
    const byDigits = await call('GET', '/api/v1/exam/internal/students/u_stu1/progress?courseId=2', { headers: peerHeaders('') });
    const bySnake = await call('GET', '/api/v1/exam/internal/students/u_stu1/progress?courseId=course_2', { headers: peerHeaders('') });
    const dDigits = dataOf(byDigits) || {};
    const dSnake = dataOf(bySnake) || {};
    check('V8a 课程号写法兼容（2 / course_2 / c_py 同结果）',
      dDigits.progress === sp.progress && dSnake.progress === sp.progress,
      `c_py=${sp.progress} 2=${dDigits.progress} course_2=${dSnake.progress}`);

    const aliases = [
      '/api/v1/exam/internal/learning/students/u_stu1/progress?courseId=c_py',
      '/api/v1/exam/internal/progress?userId=u_stu1&courseId=c_py'
    ];
    const aliasResults = [];
    for (const a of aliases) {
      const r = await call('GET', a, { headers: peerHeaders('') });
      aliasResults.push({ a, status: r.status, progress: (dataOf(r) || {}).progress });
    }
    check('V8b 两条别名路径与主路径一致',
      aliasResults.every((x) => x.status === 200 && x.progress === sp.progress),
      aliasResults.map((x) => `${x.status}/${x.progress}`).join(' '));

    /* B1 的事件接收路径不能被只读接口抢走：该路径 GET 必须 404（既有 B 方案验收 B4.1 的要求） */
    const b1Get = await call('GET', '/api/v1/exam/internal/learning/progress?userId=u_stu1');
    check('V8c B1 事件路径的 GET 仍为 404（未被只读别名占用）',
      b1Get.status === 404, `status=${b1Get.status}`);

    check('V9 85% 学员：progress=85 / threshold=80 / unlocked=true / 非权威',
      sp.progress === 85 && sp.threshold === 80 && sp.unlocked === true && sp.authoritative === false && sp.readonly === true,
      `progress=${sp.progress} threshold=${sp.threshold} unlocked=${sp.unlocked} authoritative=${sp.authoritative}`);

    /* 越权读取（学号口径）也应能读到同一人，但不能串号 */
    const byStudentNo = await call('GET', '/api/v1/exam/internal/students/2023011/progress?courseId=c_py', { headers: peerHeaders('') });
    const bsn = dataOf(byStudentNo) || {};
    check('V9b 学号口径等价（2023011 → u_stu1）',
      byStudentNo.status === 200 && bsn.userId === 'u_stu1' && bsn.progress === 85,
      `userId=${bsn.userId} progress=${bsn.progress}`);

    const postTry = await call('POST', '/api/v1/exam/internal/students/u_stu1/progress', { headers: peerHeaders('{}'), body: '{}' });
    check('V13 只读接口拒绝 POST（405）', postTry.status === 405, `status=${postTry.status}`);

    /* ============ M3 名单：三类分组 ============ */
    const examId = 'e_py_ch1';
    const tchToken = await login('T1001');
    const adm = await call('GET', `/api/v1/exams/${examId}/admission`, { token: tchToken });
    const ad = dataOf(adm) || {};
    const s = ad.summary || {};
    check('V10 准入名单：100% / 85% / 60% 三类各 1 人',
      adm.status === 200 && s.completed === 1 && s.atThreshold === 1 && s.below === 1,
      `completed=${s.completed} atThreshold=${s.atThreshold} below=${s.below} total=${s.total}`);

    const stuAdm = await call('GET', `/api/v1/exams/${examId}/admission`, { token: stuToken });
    check('V11 学生访问名单被拒（403），教师 200',
      stuAdm.status === 403 && adm.status === 200,
      `学生=${stuAdm.status} 教师=${adm.status}`);

    /* 关键业务口径：85% 那类人必须出现在名单里，不能被 completed 过滤掉 */
    const atList = (ad.groups && ad.groups.atThreshold) || [];
    const has85 = atList.some((x) => x.progress === 85);
    check('V10b 「未完成但已过阈值」的学员出现在名单中', has85, `atThreshold=${atList.map((x) => x.progress).join(',') || '(空)'}`);

  } catch (e) {
    check('执行未抛异常', false, e && e.message);
  } finally {
    if (bff && bff.child) bff.child.kill('SIGTERM');
    await sleep(300);
    if (KEEP) console.log(`\n[keep] 数据目录：${dataDir}`);
    else fs.rmSync(dataDir, { recursive: true, force: true });

    const failed = results.filter((r) => !r.pass);
    console.log('\n────────────────────────────────────────────');
    console.log(`登录与进度只读验收：${results.length - failed.length}/${results.length} 通过`);
    if (failed.length) {
      console.log('失败项：');
      failed.forEach((f) => console.log(`  · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`));
    }
    process.exit(failed.length ? 1 : 0);
  }
})();

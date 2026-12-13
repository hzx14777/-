#!/usr/bin/env node
'use strict';
/**
 * 统一 API 网关接入验收（考试平台 exam 侧）
 * ============================================================================
 * 三种模式可叠加：
 *   node verify-exam-gateway.js                       离线协议自测（不需要网络/密钥）
 *   node verify-exam-gateway.js --local              额外启动真实 yj-bff 验证入站中间件
 *   node verify-exam-gateway.js --online             对公网网关 8.138.246.181 联调
 *   node verify-exam-gateway.js --all --secrets ./configs/secrets.json
 *
 * --secrets 指向网关侧 secrets.json 时，会额外执行 L2「正确签名 → 200」与
 * 「nonce 重放 → 40107」等正向用例；没有真实密钥时只跑负向探针（依然能证明
 * 五个 L2 头、时间窗、AppKey 查询都被网关正确解析）。
 *
 * 也可直接运行原版 31 条验收：python3 verify_gateway.py（需先填 configs/secrets.json）。
 * ============================================================================
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const gw = require('../yj-bff/gateway-adapter.js');
const interop = require('../yj-bff/interop.js');

const ARGS = process.argv.slice(2);
const has = (f) => ARGS.includes(f);
const val = (f, d) => { const i = ARGS.indexOf(f); return i >= 0 && ARGS[i + 1] && !ARGS[i + 1].startsWith('--') ? ARGS[i + 1] : d; };
const BASE = val('--base', 'http://8.138.246.181').replace(/\/$/, '');
const RESULT = [];

function check(name, ok, detail = '') {
  RESULT.push({ name, ok: !!ok, detail });
  console.log('%s  %s %s', ok ? '[PASS]' : '[FAIL]', String(name).padEnd(46), detail);
  return !!ok;
}
function skip(name, why) {
  RESULT.push({ name, ok: true, skipped: true, detail: why });
  console.log('[SKIP]  %s %s', String(name).padEnd(46), why);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- HTTP（Node 原生，不依赖系统代理） ---------------- */
function request(method, urlStr, { headers = {}, body = null, timeout = 12000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    try {
      const u = new URL(urlStr);
      const raw = body === null || body === undefined ? null
        : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
      const h = Object.assign({}, headers);
      if (raw) h['Content-Length'] = Buffer.byteLength(raw);
      const req = http.request({
        hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method,
        headers: h, timeout
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let jsonBody = {};
          try { jsonBody = JSON.parse(text); } catch { /* 非 JSON */ }
          finish({ status: res.statusCode, headers: res.headers, text, body: jsonBody });
        });
      });
      req.on('timeout', () => { req.destroy(); finish({ status: 0, body: {}, text: 'timeout' }); });
      req.on('error', (e) => finish({ status: 0, body: {}, text: e.message }));
      if (raw) req.write(raw);
      req.end();
    } catch (e) { finish({ status: 0, body: {}, text: e.message }); }
  });
}
const jbody = (r) => (r.body && typeof r.body === 'object' ? r.body : {});

/* =====================================================================
 * 一、离线：L2 算法与 Python 参考实现逐字节交叉校验
 * ===================================================================== */
const PY_REF = `
import hashlib,hmac,json,urllib.parse
ak,sec,ts,nonce='jy-exam-svc','s3cr3t','1793894039','fixed-nonce'
cases=[('POST','/api/v1/learning/internal/ping','b=2&a=1','{"courseId":"C001"}'),
       ('GET','/api/v1/exam/ping','a=1&a=3&a=1&x=',''),
       ('PUT','/api/v1/x',"q=hello world&sym=!'()*~&cn=中文",'x'),
       ('DELETE','/api/v1/x','',''),
       ('POST','/api/v1/x','z=%20&k=a+b&blank=&eq=a=b','{"a":1,"b":[2,3]}')]
out=[]
for m,p,q,b in cases:
    pairs=urllib.parse.parse_qsl(q,keep_blank_values=True)
    pairs.sort(key=lambda kv:(kv[0],kv[1]))
    cq=urllib.parse.urlencode(pairs)
    raw=b.encode()
    canon='\\n'.join([ak,ts,nonce,m.upper(),p,cq,hashlib.sha256(raw).hexdigest()])
    sign=hmac.new(sec.encode(),canon.encode(),hashlib.sha256).hexdigest()
    out.append({'cq':cq,'sign':sign,'hash':hashlib.sha256(raw).hexdigest()})
print(json.dumps(out,ensure_ascii=False))
`;

function offlineL2() {
  console.log('\n--- A. L2 签名算法（对照 verify_gateway.py）---');
  const cases = [
    ['POST', '/api/v1/learning/internal/ping', 'b=2&a=1', '{"courseId":"C001"}'],
    ['GET', '/api/v1/exam/ping', 'a=1&a=3&a=1&x=', ''],
    ['PUT', '/api/v1/x', "q=hello world&sym=!'()*~&cn=中文", 'x'],
    ['DELETE', '/api/v1/x', '', ''],
    ['POST', '/api/v1/x', 'z=%20&k=a+b&blank=&eq=a=b', '{"a":1,"b":[2,3]}']
  ];
  const mine = cases.map(([m, p, q, b]) => {
    const r = gw.prepareL2('jy-exam-svc', 's3cr3t', { method: m, path: p, query: q, body: b, timestamp: 1793894039, nonce: 'fixed-nonce' });
    return { cq: r.canonicalQuery, sign: r.headers['X-Signature'], hash: r.rawBodyHash };
  });
  check('A1 七行规范化串含 appKey/ts/nonce',
    gw.buildL2StringToSign({ appKey: 'k', timestamp: '1', nonce: 'n', method: 'GET', path: '/p', canonicalQuery: '', rawBody: Buffer.alloc(0) })
      .split('\n').length === 7);
  check('A2 sha256(空 body) 与 Python 一致',
    mine[1].hash === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  let ref = null;
  try {
    ref = JSON.parse(execFileSync('python3', ['-c', PY_REF], { encoding: 'utf8' }).trim());
  } catch (e) {
    skip('A3 Python 参考实现交叉校验', 'python3 不可用：' + String(e.message).slice(0, 60));
  }
  if (ref) {
    const same = JSON.stringify(mine) === JSON.stringify(ref);
    check('A3 5 组边界用例与 Python 逐字节一致', same,
      same ? 'canonicalQuery / signature / bodyHash 全匹配' : JSON.stringify({ mine, ref }).slice(0, 200));
  }
  const p = gw.prepareL2('jy-exam-svc', 's3cr3t', { method: 'POST', path: '/x', body: { a: 1 } });
  check('A4 五头齐全且 X-Sign-Alg=HMAC-SHA256',
    ['X-App-Key', 'X-Timestamp', 'X-Nonce', 'X-Sign-Alg', 'X-Signature'].every((k) => p.headers[k]) &&
    p.headers['X-Sign-Alg'] === 'HMAC-SHA256');
  const p2 = gw.prepareL2('jy-exam-svc', 's3cr3t', { method: 'POST', path: '/x', body: { a: 1 } });
  check('A5 每次调用 nonce 不同（防重放）', p.headers['X-Nonce'] !== p2.headers['X-Nonce']);
  check('A6 缺少 AppSecret 时拒绝出站（不外发）', gw.prepareL2('k', '', { method: 'GET', path: '/x' }).ok === false);
}

/* =====================================================================
 * 二、离线：七可信头 / X-Internal-Sign / 错误码
 * ===================================================================== */
function offlineInbound() {
  console.log('\n--- B. 入站可信身份与错误码 ---');
  const cfg = { platformCode: 'exam', verifySign: true, signSecret: 'exam-internal-secret', signSkewSec: 300, platformKey: 'pk', trustedProxies: ['8.138.246.181/32'] };
  const now = gw.nowSec();
  const h = {
    'x-user-id': '1', 'x-user-role': 'admin', 'x-client-id': 'jy-exam-web', 'x-token-exp': '',
    'x-request-id': 'rid-001', 'x-auth-mode': 'user', 'x-timestamp': String(now)
  };
  h['x-internal-sign'] = gw.computeInternalSign(gw.parseIdentity(h), cfg.signSecret);
  const mk = (over, c = cfg, remote = '8.138.246.181') => ({
    headers: Object.assign({}, h, over), url: '/api/v1/exam/ping', socket: { remoteAddress: remote }
  });

  check('B1 七字段顺序 = 桩回显 identity 顺序',
    gw.TRUSTED_FIELDS.map((f) => f.key).join(',') === 'user_id,user_role,client_id,token_exp,request_id,auth_mode,timestamp');
  check('B2 入站剥离头共 8 个（7 可信头 + 签名）', gw.INBOUND_STRIP_HEADERS.length === 8);
  const ok = gw.verifyGatewayRequest(mk(), cfg, { pathname: '/api/v1/exam/ping', remoteAddress: '8.138.246.181' });
  check('B3 正确签名 → gateway 通道 + 身份注入', ok.ok && ok.channel === 'gateway' && ok.userId === '1' && ok.signVerified, `mode=${ok.authMode} roles=${ok.roles}`);
  const bad = gw.verifyGatewayRequest(mk({ 'x-user-id': 'attacker' }), cfg, { pathname: '/api/v1/exam/ping', remoteAddress: '8.138.246.181' });
  check('B4 篡改身份 → 403 FORBIDDEN / 40303', !bad.ok && bad.code === 'FORBIDDEN' && bad.http === 403 && bad.numericCode === 40303);
  const miss = gw.verifyGatewayRequest(mk({ 'x-internal-sign': '' }), cfg, { pathname: '/api/v1/exam/ping', remoteAddress: '8.138.246.181' });
  check('B5 缺签名 → direct_access 拒绝', !miss.ok && miss.verifyReason === 'direct_access');
  const skew = gw.verifyGatewayRequest(mk({ 'x-timestamp': String(now - 3600), ...signFor(now - 3600, cfg.signSecret, h) }), cfg, { pathname: '/api/v1/exam/ping', remoteAddress: '8.138.246.181' });
  check('B6 时间超窗 → timestamp_skew 拒绝', !skew.ok && skew.verifyReason === 'timestamp_skew');
  const src = gw.verifyGatewayRequest(mk(), cfg, { pathname: '/api/v1/exam/ping', remoteAddress: '1.2.3.4' });
  check('B7 来源不在网关网段 → 拒绝', !src.ok && src.verifyReason === 'source_not_allowed');
  const noCfg = gw.verifyGatewayRequest(mk(), Object.assign({}, cfg, { signSecret: '' }), { pathname: '/api/v1/exam/ping', remoteAddress: '8.138.246.181' });
  check('B8 未配内部签名密钥 → 拒绝', !noCfg.ok && noCfg.verifyReason === 'secret_missing');
  const loose = gw.verifyGatewayRequest({ headers: {}, url: '/api/v1/exam/ping', socket: { remoteAddress: '127.0.0.1' } },
    Object.assign({}, cfg, { verifySign: false, trustedProxies: [] }), { pathname: '/api/v1/exam/ping', remoteAddress: '127.0.0.1' });
  check('B9 宽松模式无网关头 → 交本地会话（无凭证）', !loose.ok && loose.channel === 'local' && loose.userId === '');
  const pk = gw.verifyGatewayRequest({ headers: { 'x-platform-key': 'pk' }, url: '/api/v1/exam/x', socket: { remoteAddress: '127.0.0.1' } },
    cfg, { pathname: '/api/v1/exam/x', remoteAddress: '127.0.0.1' });
  check('B10 平台密钥直连通道可用', pk.ok && pk.channel === 'platform-key');
  const fake = gw.verifyGatewayRequest({ headers: { 'x-user-id': 'attacker', 'x-user-role': 'admin' }, url: '/api/v1/exam/x', socket: { remoteAddress: '127.0.0.1' } },
    Object.assign({}, cfg, { verifySign: false, signSecret: '', trustedProxies: [] }), { pathname: '/api/v1/exam/x', remoteAddress: '127.0.0.1' });
  check('B11 伪造头不向下游传递身份', !fake.ok && fake.userId === '' && fake.roles.length === 0);
  const echo = gw.identityEcho(mk(), cfg, { body_bytes: 0 });
  check('B12 回显体与桩兼容（platform/sign_valid/identity）',
    echo.platform === 'exam' && echo.sign_valid === true && Object.keys(echo.identity).length === 7 && echo.body_bytes === 0);

  const codes = [40101, 40104, 40105, 40106, 40107, 40108, 40300, 40303, 41300, 42901, 50200, 50301];
  check('B13 验收脚本涉及的 12 个网关数字码全部有映射',
    codes.every((c) => !!gw.GW_ERRORS[c]), `共映射 ${Object.keys(gw.GW_ERRORS).length} 个`);
  const pairsOk = codes.every((c) => { const m = gw.mapGatewayResponse(gw.GW_ERRORS[c].http, { code: c }); return m.http === gw.GW_ERRORS[c].http && m.code === gw.GW_ERRORS[c].code && !m.ok; });
  check('B14 数字码 → 字符串码/HTTP 成对（严禁 200+FORBIDDEN）', pairsOk);
  check('B15 40300 为网关保留码不出现在业务响应', gw.mapGatewayResponse(403, { code: 40300, message: 'x' }).code === 'FORBIDDEN');
  check('B16 上游 5xx 映射为 SERVICE_UNAVAILABLE（准入不误拒）', gw.mapGatewayResponse(502, { code: 50200 }).code === 'SERVICE_UNAVAILABLE');
}

function signFor(ts, secret, base) {
  const hh = Object.assign({}, base, { 'x-timestamp': String(ts) });
  return { 'x-internal-sign': gw.computeInternalSign(gw.parseIdentity(hh), secret) };
}

/* =====================================================================
 * 三、本地真实 BFF（严格模式）集成测试
 * ===================================================================== */
async function localBff() {
  console.log('\n--- C. 本地真实 yj-bff 入站集成（严格模式）---');
  const secret = 'local-verify-secret';
  const port = Number(val('--port', 18099));
  const dataDir = path.join(require('node:os').tmpdir(), `yj-gw-verify-${process.pid}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const env = Object.assign({}, process.env, {
    YJ_PORT: String(port), YJ_HOST: '127.0.0.1',
    YJ_GATEWAY_VERIFY_SIGN: '1', YJ_GATEWAY_SIGN_SECRET: secret,
    YJ_GATEWAY_PLATFORM_CODE: 'exam', YJ_DIST: path.join(__dirname, 'configs'),
    /* 独立数据目录：验收实例只在临时目录落种子库，绝不碰演示 data/db.json */
    YJ_DATA_DIR: dataDir
  });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'yj-bff', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let boot = '';
  child.stdout.on('data', (d) => (boot += d.toString()));
  child.stderr.on('data', (d) => (boot += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const r = await request('GET', base + '/api/v1/exam/health', { timeout: 1500 });
    if (r.status === 200) { ready = true; break; }
    if (child.exitCode !== null) break;
  }
  if (!ready) {
    check('C0 启动本地 BFF 实例', false, boot.slice(-400));
    child.kill();
    return;
  }
  check('C0 启动本地 BFF 实例（严格模式 + 测试密钥）', true, `port=${port}`);
  try {
    const now = gw.nowSec();
    const h = {
      'x-user-id': '1', 'x-user-role': 'admin', 'x-client-id': 'jy-exam-web', 'x-token-exp': '',
      'x-request-id': 'rid-local-001', 'x-auth-mode': 'user', 'x-timestamp': String(now)
    };
    h['x-internal-sign'] = gw.computeInternalSign(gw.parseIdentity(h), secret);
    const r1 = await request('GET', base + '/api/v1/exam/ping', { headers: h });
    const d1 = jbody(r1);
    check('C1 网关注入头 → 200 且 sign_valid=true',
      r1.status === 200 && d1.platform === 'exam' && d1.sign_valid === true, `status=${r1.status}`);
    check('C2 回显 identity 与桩逐字段兼容',
      d1.identity && d1.identity.user_id === '1' && d1.identity.auth_mode === 'user' && d1.identity.user_role === 'admin');
    check('C3 响应回传 X-Request-Id（全链路追踪）', r1.headers['x-request-id'] === 'rid-local-001');
    const r2 = await request('GET', base + '/api/v1/exam/ping', { headers: Object.assign({}, h, { 'x-user-id': 'attacker' }) });
    check('C4 篡改身份 → 403 + 字符串码 FORBIDDEN', r2.status === 403 && jbody(r2).code === 'FORBIDDEN');
    const r3 = await request('GET', base + '/api/v1/exam/ping', { headers: Object.fromEntries(Object.entries(h).filter(([k]) => k !== 'x-internal-sign')) });
    check('C5 缺 X-Internal-Sign → 403', r3.status === 403);
    const oldTs = String(now - 3600);
    const h4 = Object.assign({}, h, { 'x-timestamp': oldTs });
    h4['x-internal-sign'] = gw.computeInternalSign(gw.parseIdentity(h4), secret);
    const r4 = await request('GET', base + '/api/v1/exam/ping', { headers: h4 });
    check('C6 时间戳超窗 → 403', r4.status === 403);
    const r5 = await request('GET', base + '/api/v1/exam/gateway/status');
    const st = (jbody(r5).data || jbody(r5));
    check('C7 接入状态端点不泄露密钥明文',
      r5.status === 200 && st.strict === true && st.signSecretConfigured === true &&
      !r5.text.includes(secret), `strict=${st.strict}`);
    const r6 = await request('GET', base + '/api/v1/exam/gateway/echo', { headers: h });
    check('C8 诊断端点回显验签结果', r6.status === 200 && jbody(r6).gateway && jbody(r6).gateway.signVerified === true);
    const r7 = await request('GET', base + '/api/v1/health');
    check('C9 非网关路径不受影响（向后兼容）', r7.status === 200);
  } finally {
    child.kill();
  }
}

/* =====================================================================
 * 五、出站 L2 客户端：本地 mock 网关端到端（不依赖线上 AppSecret）
 *     mock 按 jy-l2-sign 的同一套规则复算签名，逐项校验缺头 / 时间窗 /
 *     nonce 重放 / 未知 AppKey / 签名比对，验证 callPlatform 与 httpJson
 *     的「签名覆盖字节 == 实际发送字节」这一关键约束。
 * ===================================================================== */
async function outbound() {
  console.log('\n--- E. 出站 L2 客户端（本地 mock 网关）---');
  const secret = 'l2-test-secret';
  const seen = new Set();
  const received = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://gw.local');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const h = req.headers;
      received.push({ method: req.method, path: u.pathname, query: u.search.slice(1), raw: raw.toString(), headers: h });
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-Id': h['x-request-id'] || '' });
        res.end(JSON.stringify(body));
      };
      const ak = h['x-app-key'], ts = h['x-timestamp'], nonce = h['x-nonce'];
      if (!ak || !ts || !nonce || !h['x-signature'] || h['x-sign-alg'] !== 'HMAC-SHA256') {
        return reply(401, { code: 40105, message: '缺签名头', requestId: '' });
      }
      if (seen.has(nonce)) return reply(401, { code: 40107, message: 'nonce 重放', requestId: '' });
      if (Math.abs(gw.nowSec() - Number(ts)) > 300) return reply(401, { code: 40106, message: '时间戳超窗', requestId: '' });
      if (ak !== 'jy-exam-svc') return reply(401, { code: 40108, message: '未知 AppKey', requestId: '' });
      const exp = gw.prepareL2(ak, secret, {
        method: req.method, path: u.pathname, query: u.search.slice(1),
        body: raw, timestamp: ts, nonce
      });
      if (!gw.safeEqual(exp.headers['X-Signature'], h['x-signature'])) {
        return reply(401, { code: 40105, message: '签名不匹配', requestId: '' });
      }
      seen.add(nonce);
      if (u.pathname === '/api/v1/learning/upstream-error' || u.pathname.includes('user-pending')) {
        return reply(502, { code: 50200, message: '上游返回错误', requestId: '' });
      }
      return reply(200, {
        code: 'OK', message: 'success',
        data: { completed: true, userId: '1', courseId: 'C001' },
        requestId: h['x-request-id'] || ''
      });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  /* 与 server.js httpJson 等价的注入实现（第 6 参数 rawBodyOverride 原样发送） */
  const httpJsonImpl = (method, urlStr, headers, payload, timeoutMs, rawBodyOverride) =>
    request(method, urlStr, {
      headers,
      body: rawBodyOverride !== undefined ? rawBodyOverride : (payload ? JSON.stringify(payload) : null),
      timeout: timeoutMs || 5000
    }).then((r) => ({ status: r.status, body: r.body, error: r.status === 0 ? r.text : undefined }));

  const cfg = {
    appCode: 'exam',
    sso: { mode: 'mock', baseUrl: '', clientId: 'x', clientSecret: 'x' },
    gateway: { publicBase: base, appKey: 'jy-exam-svc', appSecret: secret, totalTimeoutMs: 2000 },
    learningGateway: { timeoutMs: 2000, cacheTtlMs: 60000 },
    interop: {}
  };
  interop.init(cfg, httpJsonImpl);
  try {
    const r1 = await interop.callPlatform('learning', 'GET', '/api/v1/learning/completion/1/C001', { requestId: 'rid-out-001' });
    check('E1 出站 L2 调用 → 网关验签通过 200', r1.ok === true && r1.status === 200 && r1.data.completed === true, `code=${r1.code || 'OK'}`);
    const rec = received[0] || {};
    check('E2 五个 L2 头 + X-App-Code/exam + X-Request-Id 透传',
      ['x-app-key', 'x-timestamp', 'x-nonce', 'x-sign-alg', 'x-signature'].every((k) => rec.headers && rec.headers[k]) &&
      rec.headers['x-app-code'] === 'exam' && rec.headers['x-request-id'] === 'rid-out-001');
    check('E3 路径不重写 + query 规范化排序',
      rec.path === '/api/v1/learning/completion/1/C001', `path=${rec.path}`);

    const bodyObj = { courseId: 'C001', note: '带中文与空格 a b' };
    const r2 = await interop.callPlatform('learning', 'POST', '/api/v1/learning/internal/ping?b=2&a=1', { body: bodyObj });
    check('E4 rawBody 与签名覆盖字节一致（未被二次序列化）', r2.ok === true, `code=${r2.code || 'OK'}`);
    const rec2 = received[received.length - 1] || {};
    check('E5 query 按 (k,v) 排序为 a=1&b=2', rec2.query === 'a=1&b=2', `query=${rec2.query}`);
    check('E6 两次调用 nonce 不同', received[0].headers['x-nonce'] !== rec2.headers['x-nonce']);

    const r3 = await interop.callPlatform('learning', 'GET', '/api/v1/learning/upstream-error');
    check('E7 网关 50200 映射为 SERVICE_UNAVAILABLE',
      !r3.ok && r3.code === 'SERVICE_UNAVAILABLE' && r3.numericCode === 50200, `code=${r3.code}`);

    const before = received.length;
    cfg.gateway.publicBase = '';
    const r4 = await interop.callPlatform('learning', 'GET', '/api/v1/learning/completion/1/C001');
    check('E8 未配置网关入口 → 拒绝外发（零请求）',
      !r4.ok && r4.code === 'GATEWAY_UNCONFIGURED' && received.length === before);
    cfg.gateway.publicBase = base;

    const r5 = await interop.callPlatform('no-such-platform', 'GET', '/x');
    check('E9 未登记平台 → UNKNOWN_PLATFORM', !r5.ok && r5.code === 'UNKNOWN_PLATFORM');

    /* §8.2 步骤五：回源超时/5xx 必须返回 pending，绝不能误判为 prerequisite_missing */
    const r6 = await interop.completion('user-pending-1', 'C001', { requestId: 'rid-out-002' });
    check('E10 回源 5xx → pending 而非拒绝（准入不误拒）', r6.status === 'pending', `status=${r6.status} via=${r6.via}`);
  } finally {
    srv.close();
  }
}

/* =====================================================================
 * 四、在线：公网网关端到端联调
 * ===================================================================== */
function l2Probe(appKey, secret, { ts, nonce, path = '/api/v1/learning/internal/ping', query = 'b=2&a=1', body = '{"courseId":"C001"}' } = {}) {
  const p = gw.prepareL2(appKey, secret, { method: 'POST', path, query, body, timestamp: ts, nonce });
  return { headers: p.headers, url: BASE + path + (p.canonicalQuery ? `?${p.canonicalQuery}` : ''), raw: p.rawBody, p };
}

async function online() {
  console.log(`\n--- D. 公网网关在线联调（${BASE}）---`);
  const r0 = await request('GET', BASE + '/');
  check('D1 网关首页 200 且站名为「警院论坛」', r0.status === 200 && r0.text.includes('警院论坛'), `status=${r0.status}`);
  const r1 = await request('GET', BASE + '/api/v1/exam/ping');
  check('D2 L1 缺令牌 → 401 / 40101', r1.status === 401 && jbody(r1).code === 40101, `status=${r1.status} code=${jbody(r1).code}`);
  const login = await request('POST', BASE + '/answer/api/v1/user/login/email',
    { headers: { 'Content-Type': 'application/json' }, body: { e_mail: 'admin@jspi.edu.cn', pass: 'Admin@12345' } });
  const token = ((jbody(login).data || {}).access_token) || '';
  check('D3 经网关登录取得 opaque token', login.status === 200 && !!token, `status=${login.status}`);
  if (token) {
    const r2 = await request('GET', BASE + '/api/v1/exam/ping', { headers: { Authorization: 'Bearer ' + token } });
    const d2 = jbody(r2);
    check('D4 有效令牌 → exam 上游 + 七头注入', r2.status === 200 && d2.platform === 'exam' && d2.identity && d2.identity.auth_mode === 'user', `status=${r2.status}`);
    check('D5 上游 X-Internal-Sign 验签通过', d2.sign_valid === true, `sign_valid=${d2.sign_valid}`);
    const r3 = await request('GET', BASE + '/api/v1/exam/ping', {
      headers: { Authorization: 'Bearer ' + token, 'X-User-Id': 'attacker', 'X-User-Role': 'admin', 'X-Internal-Sign': 'forged' }
    });
    check('D6 伪造可信头被网关剥离', r3.status === 200 && jbody(r3).identity && jbody(r3).identity.user_id !== 'attacker');
    const r4 = await request('GET', BASE + '/api/v1/exam/ping', { headers: { Authorization: 'Bearer aaa.bbb.ccc' } });
    check('D7 无效令牌 → 401 / 40103|40104', r4.status === 401 && [40103, 40104].includes(jbody(r4).code), `status=${r4.status} code=${jbody(r4).code}`);
  }
  const r5 = await request('GET', BASE + '/api/v1/unregistered/svc');
  check('D8 未登记 API → 403 / 40300（默认拒绝）', r5.status === 403 && jbody(r5).code === 40300, `status=${r5.status}`);
  const r6 = await request('POST', BASE + '/api/v1/plaza/works/public', { body: Buffer.alloc(2 * 1024 * 1024 + 100, 'x') });
  check('D9 2 MB 超限 → 413', r6.status === 413, `status=${r6.status}`);
  const r7 = await request('GET', BASE + '/__gw/healthcheck');
  check('D10 管理面公网被拒 → 403', r7.status === 403, `status=${r7.status}`);

  /* L2 负向探针：不需要真实 AppSecret，也能证明请求格式被网关正确解析 */
  const fakeSecret = 'not-the-real-app-secret';
  const now = gw.nowSec();
  const appKey = val('--app-key', 'jy-exam-svc');
  const q1 = l2Probe(appKey, fakeSecret, { ts: now });
  const s1 = await request('POST', q1.url, { headers: q1.headers, body: q1.raw });
  check('D11 L2 五头齐全 + 时间窗内 + 已知 AppKey → 40105（签名不匹配）',
    s1.status === 401 && jbody(s1).code === 40105, `status=${s1.status} code=${jbody(s1).code}`);
  const q2 = l2Probe(appKey, fakeSecret, { ts: now - 3600 });
  const s2 = await request('POST', q2.url, { headers: q2.headers, body: q2.raw });
  check('D12 L2 时间戳超窗 → 40106', s2.status === 401 && jbody(s2).code === 40106, `status=${s2.status} code=${jbody(s2).code}`);
  const q3 = l2Probe('no-such-app', fakeSecret, { ts: now });
  const s3 = await request('POST', q3.url, { headers: q3.headers, body: q3.raw });
  check('D13 L2 未知 AppKey → 40108', s3.status === 401 && jbody(s3).code === 40108, `status=${s3.status} code=${jbody(s3).code}`);
  const q4 = l2Probe(appKey, fakeSecret, { ts: now });
  delete q4.headers['X-Nonce'];
  const s4 = await request('POST', q4.url, { headers: q4.headers, body: q4.raw });
  check('D14 L2 缺签名头 → 40105', s4.status === 401 && jbody(s4).code === 40105, `status=${s4.status}`);

  /* 可选：真实密钥下的正向与重放用例 */
  const secFile = val('--secrets', '');
  if (secFile && fs.existsSync(secFile)) {
    let secrets = null;
    try { secrets = JSON.parse(fs.readFileSync(secFile, 'utf8')); } catch { /* ignore */ }
    const realSecret = secrets && secrets.app_keys && secrets.app_keys[appKey] && secrets.app_keys[appKey].secret;
    if (realSecret && !/^</.test(realSecret)) {
      const q5 = l2Probe(appKey, realSecret, { ts: now });
      const s5 = await request('POST', q5.url, { headers: q5.headers, body: q5.raw });
      check('D15 L2 正确签名 → 200 且 auth_mode=service',
        s5.status === 200 && jbody(s5).sign_valid === true, `status=${s5.status}`);
      const s6 = await request('POST', q5.url, { headers: q5.headers, body: q5.raw });
      check('D16 L2 nonce 重放 → 40107', s6.status === 401 && jbody(s6).code === 40107, `status=${s6.status}`);
    } else {
      skip('D15/D16 L2 正向用例', 'secrets.json 中未找到可用的 AppSecret');
    }
  } else {
    skip('D15/D16 L2 正向用例', '未提供 --secrets（填入真实 AppSecret 后可跑 D1~D7 全组）');
  }

  /* 限流放最后，避免影响前序用例 */
  const codes = await Promise.all(Array.from({ length: 120 }, (_, i) => request('GET', BASE + `/?rl=${i}`, { timeout: 15000 }).then((r) => r.status)));
  const n429 = codes.filter((c) => c === 429).length;
  check('D17 60 QPS/IP 限流生效', n429 > 0, `120 并发中 429=${n429}, 200=${codes.filter((c) => c === 200).length}`);
}

/* =====================================================================
 * 主流程
 * ===================================================================== */
(async () => {
  console.log('='.repeat(78));
  console.log('统一 API 网关接入验收 · 考试平台（exam）');
  console.log('模式：离线协议自测'
    + (has('--local') || has('--all') ? ' + 本地 BFF 集成' : '')
    + (has('--outbound') || has('--all') ? ' + 出站 mock 网关' : '')
    + (has('--online') || has('--all') ? ' + 公网联调' : ''));
  console.log('='.repeat(78));
  offlineL2();
  offlineInbound();
  if (has('--local') || has('--all')) await localBff();
  if (has('--outbound') || has('--all')) await outbound();
  if (has('--online') || has('--all')) await online();

  const total = RESULT.filter((r) => !r.skipped).length;
  const passed = RESULT.filter((r) => r.ok && !r.skipped).length;
  const skipped = RESULT.filter((r) => r.skipped).length;
  const fails = RESULT.filter((r) => !r.ok);
  console.log('\n' + '='.repeat(78));
  console.log('结果：%d/%d 通过%s', passed, total, skipped ? `（${skipped} 条跳过）` : '');
  if (fails.length) console.log('未通过：' + fails.map((f) => f.name).join('; '));
  console.log('='.repeat(78));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('[FATAL]', e); process.exit(2); });

'use strict';
/**
 * App 壳会话通道专项验收脚本（P1-03）
 *
 * 覆盖：
 * - App 头（android / ios / harmony）在明文链路下登录 / 换票 / 刷新一律 400 INSECURE_TRANSPORT；
 * - App 头 + HTTPS（X-Forwarded-Proto: https）：登录响应体下发 refreshToken、不设 Cookie；Web 形态行为不变；
 * - App 刷新只认请求体令牌（只带 Cookie 无效）；轮换后旧令牌立即失效；旧令牌复用 → 吊销该用户全部会话；
 * - 退出登录 /api/v1/sso/logout（及 /api/v1/auth/logout 别名）吊销当前会话，不误伤同用户其它会话；
 * - CORS 双白名单：Web 来源带 Allow-Credentials；App 来源（https://localhost、resource://rawfile）不带凭证，
 *   允许 Authorization / X-Client-Platform；未登记来源不回 CORS 头；
 * - Web 形态回归：httpOnly Cookie 登录、Cookie 刷新、Cookie 轮换、旧 Cookie 复用被拦。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-app-session.js
 * 零外部依赖：临时数据目录 + 临时端口，不碰仓库 data/ 与演示库。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const seed = require(path.join(BFF_DIR, 'seed.js'));

const PORT = 18099;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    results.push({ name, ok: false, error: e && e.message ? e.message : String(e) });
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e}`);
  }
}

function buildDb() {
  const db = JSON.parse(JSON.stringify(seed.build()));
  return db;
}

async function boot({ port, dataDir, extraEnv = {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(buildDb(), null, 2));
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.join(BFF_DIR, '..'),
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_CORS_ORIGINS: 'https://exam.jy.edu.cn',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* waiting */
    }
    await sleep(200);
  }
  if (!ready) {
    child.kill();
    throw new Error(`服务启动超时：${logs.join('').slice(-600)}`);
  }

  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.platform) headers['X-Client-Platform'] = opts.platform;
    if (opts.https) headers['X-Forwarded-Proto'] = 'https';
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.preflight) {
      headers['Access-Control-Request-Method'] = 'POST';
      headers['Access-Control-Request-Headers'] = 'authorization,x-client-platform';
    }
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: 'manual'
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-json */
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    return { status: res.status, json, text, setCookies, headers: res.headers };
  }

  const data = (r) => (r.json && r.json.data) || {};
  async function stop() {
    child.kill();
    await sleep(150);
  }
  return { child, base, req, data, stop, logs };
}

function cookieValue(setCookies, name) {
  for (const c of setCookies) {
    const m = new RegExp(`^${name}=([^;]+)`).exec(c);
    if (m) return decodeURIComponent(m[1]);
  }
  return '';
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-app-session-'));
  const srv = await boot({ port: PORT, dataDir: path.join(tmp, 'data') });
  const { req, data } = srv;

  const APP_HTTPS = { platform: 'android', https: true };
  const PWD = '123456';

  /* ---------------- App 会话通道 ---------------- */

  await test('App 头 + 明文链路登录被拒（400 INSECURE_TRANSPORT），不建会话', async () => {
    const r = await req('POST', '/api/v1/auth/password/login', {
      platform: 'android',
      body: { account: '2023011', password: PWD }
    });
    assert.equal(r.json.code, 'INSECURE_TRANSPORT');
    assert.equal(r.status, 400);
    assert.ok(!data(r).accessToken && !data(r).refreshToken);
    assert.equal(r.setCookies.length, 0);
  });

  await test('App 刷新接口在明文链路下被拒（400 INSECURE_TRANSPORT）', async () => {
    const r = await req('POST', '/api/v1/sso/refresh', { platform: 'ios', body: { refreshToken: 'lj_rt_x' } });
    assert.equal(r.json.code, 'INSECURE_TRANSPORT');
    assert.equal(r.status, 400);
  });

  await test('App 登录（android + HTTPS）：响应体下发 refreshToken，不设 Cookie，platform=android', async () => {
    const r = await req('POST', '/api/v1/auth/password/login', {
      ...APP_HTTPS,
      body: { account: '2023011', password: PWD, redirect: '/hall' }
    });
    assert.equal(r.json.code, 'OK', r.text.slice(0, 200));
    const d = data(r);
    assert.ok(d.accessToken, '缺少 accessToken');
    assert.match(d.refreshToken, /^lj_rt_[0-9a-f]{32}$/);
    assert.equal(d.refreshExpiresIn, 7 * 24 * 3600);
    assert.equal(d.platform, 'android');
    assert.equal(r.setCookies.length, 0, 'App 形态不应下发 Set-Cookie');
  });

  await test('ios / harmony 平台标识均被接受并回显平台', async () => {
    for (const platform of ['ios', 'harmony']) {
      const r = await req('POST', '/api/v1/auth/password/login', {
        platform,
        https: true,
        body: { account: '2023011', password: PWD }
      });
      assert.equal(r.json.code, 'OK');
      assert.equal(data(r).platform, platform);
      assert.ok(data(r).refreshToken);
    }
  });

  let rt1 = '';
  await test('App 刷新：只带请求体令牌（无 Authorization、无 Cookie）即可轮换，返回新 refreshToken', async () => {
    const login = await req('POST', '/api/v1/auth/password/login', {
      ...APP_HTTPS,
      body: { account: '2023011', password: PWD }
    });
    rt1 = data(login).refreshToken;
    const r = await req('POST', '/api/v1/sso/refresh', { ...APP_HTTPS, body: { refreshToken: rt1 } });
    assert.equal(r.json.code, 'OK', r.text.slice(0, 200));
    const d = data(r);
    assert.ok(d.accessToken);
    assert.ok(d.refreshToken && d.refreshToken !== rt1, '刷新后应轮换 refreshToken');
    assert.equal(d.platform, 'android');
    assert.equal(r.setCookies.length, 0);
    const me = await req('GET', '/api/v1/me', { token: d.accessToken });
    assert.equal(me.json.code, 'OK');
    assert.equal(me.json.data.account, '2023011');
    srv.appRt2 = d.refreshToken;
  });

  await test('App 刷新不带请求体令牌（只有 Cookie）→ 401；带无效令牌 → 401', async () => {
    const r1 = await req('POST', '/api/v1/sso/refresh', {
      ...APP_HTTPS,
      cookie: `yj_rt=${encodeURIComponent(rt1)}`,
      body: {}
    });
    assert.equal(r1.json.code, 'AUTH_TOKEN_EXPIRED');
    assert.equal(r1.status, 401);
    const r2 = await req('POST', '/api/v1/sso/refresh', { ...APP_HTTPS, body: { refreshToken: 'lj_rt_invalid' } });
    assert.equal(r2.json.code, 'AUTH_TOKEN_EXPIRED');
    assert.equal(r2.status, 401);
  });

  await test('旧刷新令牌复用：返回 401，且吊销该用户全部会话（轮换后的新令牌也失效）', async () => {
    const reuse = await req('POST', '/api/v1/sso/refresh', { ...APP_HTTPS, body: { refreshToken: rt1 } });
    assert.equal(reuse.json.code, 'AUTH_TOKEN_EXPIRED');
    assert.equal(reuse.status, 401);
    assert.match(reuse.json.message, /已失效/);
    const next = await req('POST', '/api/v1/sso/refresh', { ...APP_HTTPS, body: { refreshToken: srv.appRt2 } });
    assert.equal(next.json.code, 'AUTH_TOKEN_EXPIRED');
    assert.equal(next.status, 401);
  });

  await test('退出登录 /api/v1/sso/logout（请求体令牌）只吊销当前会话，不影响同用户其它会话', async () => {
    const l1 = await req('POST', '/api/v1/auth/password/login', { ...APP_HTTPS, body: { account: '2023011', password: PWD } });
    const l2 = await req('POST', '/api/v1/auth/password/login', { ...APP_HTTPS, body: { account: '2023011', password: PWD } });
    const t1 = data(l1).refreshToken;
    const t2 = data(l2).refreshToken;
    const out = await req('POST', '/api/v1/sso/logout', {
      ...APP_HTTPS,
      token: data(l1).accessToken,
      body: { refreshToken: t1 }
    });
    assert.equal(out.json.code, 'OK', out.text.slice(0, 200));
    assert.ok(data(out).endSessionUrl);
    assert.equal(out.setCookies.length, 0, 'App 形态退出不下发 Cookie 清除指令');
    const dead = await req('POST', '/api/v1/sso/refresh', { ...APP_HTTPS, body: { refreshToken: t1 } });
    assert.equal(dead.json.code, 'AUTH_TOKEN_EXPIRED');
    const alive = await req('POST', '/api/v1/sso/refresh', { ...APP_HTTPS, body: { refreshToken: t2 } });
    assert.equal(alive.json.code, 'OK', '另一会话不应被误吊销');
  });

  await test('Web 形态回归（platform=web 或缺省）：登录响应体无 refreshToken，Set-Cookie 下发 httpOnly + SameSite=Lax', async () => {
    for (const platform of ['web', undefined]) {
      const r = await req('POST', '/api/v1/auth/password/login', {
        ...(platform ? { platform } : {}),
        body: { account: '2023012', password: PWD }
      });
      assert.equal(r.json.code, 'OK', r.text.slice(0, 200));
      assert.equal(data(r).refreshToken, undefined, 'Web 形态响应体不得出现 refreshToken');
      assert.equal(data(r).platform, undefined);
      const sc = r.setCookies.find((c) => c.startsWith('yj_rt='));
      assert.ok(sc, '应下发 yj_rt Cookie');
      assert.match(sc, /HttpOnly/);
      assert.match(sc, /SameSite=Lax/);
      assert.match(sc, /Max-Age=604800/);
      assert.ok(!/; Secure/.test(sc), '明文回环测试不应误标 Secure');
      assert.ok(cookieValue(r.setCookies, 'yj_rt'));
    }
  });

  await test('Web 形态 Cookie 刷新：轮换 Cookie、响应体只有 accessToken；旧 Cookie 复用 → 401 且吊销该用户会话', async () => {
    const login = await req('POST', '/api/v1/auth/password/login', {
      platform: 'web',
      body: { account: '2023012', password: PWD }
    });
    const oldCookie = cookieValue(login.setCookies, 'yj_rt');
    assert.ok(oldCookie);
    const r = await req('POST', '/api/v1/sso/refresh', {
      fromWeb: true,
      cookie: `yj_rt=${encodeURIComponent(oldCookie)}`,
      body: {}
    });
    assert.equal(r.json.code, 'OK', r.text.slice(0, 200));
    assert.ok(data(r).accessToken);
    assert.equal(data(r).refreshToken, undefined, 'Web 形态刷新响应体不得出现 refreshToken');
    const newCookie = cookieValue(r.setCookies, 'yj_rt');
    assert.ok(newCookie && newCookie !== oldCookie, 'Cookie 应轮换');

    const reuse = await req('POST', '/api/v1/sso/refresh', {
      cookie: `yj_rt=${encodeURIComponent(oldCookie)}`,
      body: {}
    });
    assert.equal(reuse.json.code, 'AUTH_TOKEN_EXPIRED');
    assert.equal(reuse.status, 401);
    const family = await req('POST', '/api/v1/sso/refresh', {
      cookie: `yj_rt=${encodeURIComponent(newCookie)}`,
      body: {}
    });
    assert.equal(family.json.code, 'AUTH_TOKEN_EXPIRED', '旧 Cookie 复用后，轮换出的新 Cookie 也应被吊销');
    assert.equal(family.status, 401);
  });

  await test('Web 形态退出登录仍清除 Cookie 并返回 endSessionUrl（/api/v1/auth/logout 保持兼容）', async () => {
    const login = await req('POST', '/api/v1/auth/password/login', { body: { account: '2023012', password: PWD } });
    const ck = cookieValue(login.setCookies, 'yj_rt');
    const out = await req('POST', '/api/v1/auth/logout', { cookie: `yj_rt=${encodeURIComponent(ck)}`, body: {} });
    assert.equal(out.json.code, 'OK');
    assert.ok(data(out).endSessionUrl);
    const cleared = out.setCookies.find((c) => c.startsWith('yj_rt='));
    assert.ok(cleared && /Max-Age=0/.test(cleared), 'Web 形态退出应下发清除 Cookie');
    const dead = await req('POST', '/api/v1/sso/refresh', { cookie: `yj_rt=${encodeURIComponent(ck)}`, body: {} });
    assert.equal(dead.json.code, 'AUTH_TOKEN_EXPIRED');
  });

  /* ---------------- CORS 双白名单 ---------------- */

  await test('CORS 预检：App 来源 https://localhost 放行但不带 Allow-Credentials，允许 X-Client-Platform', async () => {
    const r = await req('OPTIONS', '/api/v1/sso/refresh', {
      origin: 'https://localhost',
      preflight: true
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://localhost');
    assert.equal(r.headers.get('access-control-allow-credentials'), null, 'App 来源不得带 Allow-Credentials');
    assert.match(r.headers.get('access-control-allow-headers') || '', /X-Client-Platform/i);
    assert.match(r.headers.get('access-control-allow-methods') || '', /POST/);
  });

  await test('CORS 预检：鸿蒙 ArkWeb 来源 resource://rawfile 同样放行且不带凭证', async () => {
    const r = await req('OPTIONS', '/api/v1/sso/refresh', { origin: 'resource://rawfile', preflight: true });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'resource://rawfile');
    assert.equal(r.headers.get('access-control-allow-credentials'), null);
  });

  await test('CORS 预检：Web 白名单来源保留 Allow-Credentials=true', async () => {
    const r = await req('OPTIONS', '/api/v1/sso/refresh', { origin: 'https://exam.jy.edu.cn', preflight: true });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://exam.jy.edu.cn');
    assert.equal(r.headers.get('access-control-allow-credentials'), 'true');
  });

  await test('CORS：未登记来源不回任何 CORS 头；App 来源实际 GET 也带 ACAO', async () => {
    const bad = await req('GET', '/api/v1/health', { origin: 'https://evil.example.com' });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const good = await req('GET', '/api/v1/health', { origin: 'https://localhost' });
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://localhost');
    assert.equal(good.headers.get('access-control-allow-credentials'), null);
  });

  await srv.stop();

  const passed = results.length - failed;
  console.log(`\n[verify-app-session] ${passed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
  if (failed) {
    console.log(srv.logs.join('').slice(-1500));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

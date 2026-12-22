'use strict';
/**
 * SSO App 回跳协议专项验收脚本（P1-10）
 *
 * 覆盖：
 * - /api/v1/sso/url?platform=app：redirect_uri 取 YJ_SSO_APP_REDIRECTS 白名单（默认 cn.edu.jy.exam://sso/callback），
 *   返回 platform=app；未登记的自定义 scheme 被拒（400 VALIDATION_ERROR）；
 * - 完整回跳链路（mock 认证中心）：取授权地址 → 认证通过拿到 cn.edu.jy.exam://sso/callback?code&state →
 *   App 形态 exchange → 响应体下发 refreshToken / platform / redirect，不设 Cookie，accessToken 可访问 /me；
 * - state 校验：不匹配 / 过期一律 401；state 记录 App 来源时即使漏带 X-Client-Platform 也按 App 通道签发；
 * - App 来源 exchange 在明文链路被拒（400 INSECURE_TRANSPORT）；
 * - Web 形态零回归：platform 缺省/显式为 web 时 redirect_uri 仍为 ${base}/yj/sso/callback，Cookie 换票。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-app-sso.js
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

const PORT = 18100;
const APP_REDIRECT = 'cn.edu.jy.exam://sso/callback';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e}`);
  }
}

async function boot({ port, dataDir, extraEnv = {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(JSON.parse(JSON.stringify(seed.build())), null, 2));
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.join(BFF_DIR, '..'),
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  let ready = false;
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
    await sleep(150);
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
    return { status: res.status, json, text, setCookies };
  }

  async function stop() {
    child.kill();
    await sleep(150);
  }
  return { base, req, stop };
}

const dataOf = (r) => (r.json && r.json.data) || {};

/** 取 App 授权地址 → 表单方式通过 mock 认证中心 → 返回回跳 URL 上的 code / state */
async function obtainCode(req, { platform, https, redirect, redirectUri } = {}) {
  const q = `/api/v1/sso/url?platform=app&redirect=${encodeURIComponent(redirect || '/hall')}` +
    (redirectUri ? `&redirect_uri=${encodeURIComponent(redirectUri)}` : '');
  const urlResp = await req('GET', q, { platform: platform || 'android', https: https !== false });
  assert.equal(urlResp.json.code, 'OK', urlResp.text.slice(0, 200));
  const d = dataOf(urlResp);
  const consent = await req('POST', '/sso/oauth/consent', {
    body: { account: '2023011', password: '123456', redirect_uri: d.redirectUri, state: d.state }
  });
  assert.equal(consent.json.code, 'OK', consent.text.slice(0, 200));
  const back = new URL(dataOf(consent).redirect);
  return {
    url: urlResp,
    redirectUri: d.redirectUri,
    state: d.state,
    code: back.searchParams.get('code'),
    backUrl: dataOf(consent).redirect
  };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-app-sso-'));
  const srv = await boot({ port: PORT, dataDir: path.join(tmp, 'data'), extraEnv: { YJ_CORS_ORIGINS: 'https://exam.jy.edu.cn' } });
  const { req, base } = srv;

  /* ---------------- /api/v1/sso/url：App 回跳白名单 ---------------- */

  await test('App 取授权地址：redirect_uri 取白名单自定义 scheme，返回 platform=app', async () => {
    const r = await req('GET', '/api/v1/sso/url?platform=app&redirect=%2Fhall', { platform: 'android', https: true });
    assert.equal(r.json.code, 'OK', r.text.slice(0, 200));
    const d = dataOf(r);
    assert.equal(d.platform, 'app');
    assert.equal(d.redirectUri, APP_REDIRECT);
    assert.match(d.state, /^[0-9a-f]{16}$/);
    assert.ok(d.authorizeUrl.includes(encodeURIComponent(APP_REDIRECT)), 'authorizeUrl 未携带自定义 scheme redirect_uri');
    assert.ok(d.authorizeUrl.includes(`state=${d.state}`));
  });

  await test('App 取授权地址：显式 redirect_uri 在白名单内被采用', async () => {
    const r = await req('GET', `/api/v1/sso/url?platform=app&redirect_uri=${encodeURIComponent(APP_REDIRECT)}`, {
      platform: 'ios',
      https: true
    });
    assert.equal(r.json.code, 'OK');
    assert.equal(dataOf(r).redirectUri, APP_REDIRECT);
  });

  await test('App 取授权地址：未登记的 redirect_uri 被拒（400 VALIDATION_ERROR）', async () => {
    for (const bad of ['https://evil.example/cb', 'cn.edu.jy.exam://other/callback', 'cn.edu.jy.exam://sso/evil']) {
      const r = await req('GET', `/api/v1/sso/url?platform=app&redirect_uri=${encodeURIComponent(bad)}`, {
        platform: 'android',
        https: true
      });
      assert.equal(r.status, 400, `${bad} 未被拒: ${r.text.slice(0, 160)}`);
      assert.equal(r.json.code, 'VALIDATION_ERROR');
    }
  });

  await test('Web 缺省 / 显式 platform=web：redirect_uri 仍为站内回调，platform=web', async () => {
    const r1 = await req('GET', '/api/v1/sso/url?redirect=%2Fyj%2Fhall');
    assert.equal(r1.json.code, 'OK');
    assert.equal(dataOf(r1).platform, 'web');
    assert.equal(dataOf(r1).redirectUri, `${base}/yj/sso/callback`);
    /* 壳内若显式声明 web（如 Web 回归用例），不被请求头 X-Client-Platform 误判为 App */
    const r2 = await req('GET', '/api/v1/sso/url?platform=web&redirect=%2Fyj%2Fhall', { platform: 'android' });
    assert.equal(dataOf(r2).platform, 'web');
    assert.equal(dataOf(r2).redirectUri, `${base}/yj/sso/callback`);
  });

  await test('mock 认证中心拒绝未登记自定义 scheme 回调（consent 400）', async () => {
    const r = await req('POST', '/sso/oauth/consent', {
      body: { account: '2023011', password: '123456', redirect_uri: 'cn.edu.jy.exam://other/callback', state: 'x' }
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'VALIDATION_ERROR');
  });

  /* ---------------- 完整回跳链路 ---------------- */

  await test('完整回跳：授权 → cn.edu.jy.exam://sso/callback?code&state → App exchange 下发 refreshToken', async () => {
    const f = await obtainCode(req, { platform: 'android', https: true, redirect: '/hall' });
    assert.ok(f.backUrl.startsWith(`${APP_REDIRECT}?code=`), `回跳地址不符：${f.backUrl}`);
    assert.equal(new URL(f.backUrl).searchParams.get('state'), f.state);

    const ex = await req('POST', '/api/v1/sso/exchange', {
      platform: 'android',
      https: true,
      body: { code: f.code, state: f.state }
    });
    assert.equal(ex.json.code, 'OK', ex.text.slice(0, 200));
    const d = dataOf(ex);
    assert.ok(d.accessToken, '缺少 accessToken');
    assert.match(d.refreshToken, /^lj_rt_[0-9a-f]{32}$/);
    assert.equal(d.refreshExpiresIn, 7 * 24 * 3600);
    assert.equal(d.platform, 'android');
    assert.equal(d.redirect, '/hall');
    assert.ok(d.user && d.user.userId, '缺少 user');
    assert.equal(ex.setCookies.length, 0, 'App 回跳 exchange 不应下发 Set-Cookie');

    /* 新会话立即可用：accessToken 访问 /me；refreshToken 走 App 刷新通道可续期 */
    const me = await req('GET', '/api/v1/me', { token: d.accessToken, platform: 'android', https: true });
    assert.equal(me.json.code, 'OK');
    const rf = await req('POST', '/api/v1/sso/refresh', { platform: 'android', https: true, body: { refreshToken: d.refreshToken } });
    assert.equal(rf.json.code, 'OK', rf.text.slice(0, 200));
    assert.ok(dataOf(rf).refreshToken && dataOf(rf).refreshToken !== d.refreshToken);
  });

  await test('state 不匹配 / 已销毁：exchange 被拒（401 AUTH_REQUIRED）', async () => {
    const f = await obtainCode(req, { platform: 'ios', https: true });
    const bad = await req('POST', '/api/v1/sso/exchange', {
      platform: 'ios',
      https: true,
      body: { code: f.code, state: `${f.state}00` }
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.code, 'AUTH_REQUIRED');
    /* 原 state 仍在，但授权码已被 mock 换票？未换过：用正确 state 仍可换（证明错误 state 未消耗 state） */
    const good = await req('POST', '/api/v1/sso/exchange', { platform: 'ios', https: true, body: { code: f.code, state: f.state } });
    assert.equal(good.json.code, 'OK', good.text.slice(0, 200));
    assert.equal(dataOf(good).platform, 'ios');
    /* 同一 state 再次使用：已销毁 → 401 */
    const replay = await req('POST', '/api/v1/sso/exchange', { platform: 'ios', https: true, body: { code: f.code, state: f.state } });
    assert.equal(replay.status, 401);
  });

  await test('state=app 且漏带 X-Client-Platform：仍按 App 通道签发（响应体 refreshToken、通用 platform=app）', async () => {
    const f = await obtainCode(req, { platform: 'harmony', https: true });
    const ex = await req('POST', '/api/v1/sso/exchange', { https: true, body: { code: f.code, state: f.state } });
    assert.equal(ex.json.code, 'OK', ex.text.slice(0, 200));
    const d = dataOf(ex);
    assert.ok(d.refreshToken, '漏带头时仍应下发 refreshToken');
    assert.equal(d.platform, 'app');
    assert.equal(ex.setCookies.length, 0);
  });

  await test('state=app 但明文链路：exchange 被拒（400 INSECURE_TRANSPORT），不签发令牌', async () => {
    /* sso/url 与 consent 不要求 HTTPS（不签发会话），只在 exchange 提交凭据/令牌时强制 */
    const f = await obtainCode(req, { platform: 'android', https: false });
    const ex = await req('POST', '/api/v1/sso/exchange', { platform: 'android', body: { code: f.code, state: f.state } });
    assert.equal(ex.status, 400);
    assert.equal(ex.json.code, 'INSECURE_TRANSPORT');
    assert.ok(!dataOf(ex).accessToken && !dataOf(ex).refreshToken);
    assert.equal(ex.setCookies.length, 0);
  });

  /* ---------------- Web 形态回归 ---------------- */

  await test('Web 形态回归：站内回调 + Cookie 换票，响应体无 refreshToken', async () => {
    const u = await req('GET', '/api/v1/sso/url?redirect=%2Fyj%2Fhall');
    assert.equal(u.json.code, 'OK');
    const d = dataOf(u);
    assert.equal(d.redirectUri, `${base}/yj/sso/callback`);
    const consent = await req('POST', '/sso/oauth/consent', {
      body: { account: '2023011', password: '123456', redirect_uri: d.redirectUri, state: d.state }
    });
    assert.equal(consent.json.code, 'OK', consent.text.slice(0, 200));
    const back = new URL(dataOf(consent).redirect);
    const ex = await req('POST', '/api/v1/sso/exchange', {
      body: { code: back.searchParams.get('code'), state: back.searchParams.get('state') }
    });
    assert.equal(ex.json.code, 'OK', ex.text.slice(0, 200));
    const exData = dataOf(ex);
    assert.ok(exData.accessToken);
    assert.equal(exData.refreshToken, undefined, 'Web 形态 refreshToken 不得出现在响应体');
    assert.equal(exData.redirect, '/yj/hall');
    const rt = ex.setCookies.find((c) => c.startsWith('yj_rt='));
    assert.ok(rt, 'Web 形态应下发 yj_rt Cookie');
    assert.match(rt, /HttpOnly/);
    assert.match(rt, /SameSite=Lax/);
  });

  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\nApp 回跳协议验收：${failed} 项失败` : '\nApp 回跳协议验收：全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

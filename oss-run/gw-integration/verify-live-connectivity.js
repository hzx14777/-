#!/usr/bin/env node
'use strict';
/**
 * 自学平台 ↔ 考试平台 线上连通性验收（只读，不写任何数据）
 * ============================================================================
 * 对照《平台对接方案调研》里列的三个断点，逐条给结论：
 *
 *   断点 1（谁都登不进去）
 *     A1 /api/v1/meta 可达且为 JSON
 *     A2 meta.login.usable=true 且至少有一种登录方式（password 恒可用）
 *     A3 /api/v1/sso/url 的 authorizeUrl 是绝对地址（不再返回相对路径）
 *     A4 授权页直接打开 200 text/html（旧版 404 即此项失败）
 *     A5 授权页内容确实是认证中心（不是 SPA 兜底页 / 网关错误页）
 *
 *   断点 2（准入页没有学习进度展示位）
 *     C1 /yj/login 返回前端页面
 *     C2 前端 bundle 内含「学习进度」「自学平台」字样（旧包 learning 出现 0 次）
 *     C3 meta.integration.learning.peer 存在（新版本才下发对端清单）
 *
 *   断点 3（新契约路径未部署）
 *     B1 POST /api/v1/exam/internal/learning/progress 不是 404（空体应回 VALIDATION_ERROR）
 *     B2 POST 旧路径 /api/v1/exam/internal/events/learning 同样不是 404
 *     B3 GET /api/v1/exam/internal/students/{userId}/progress 无凭证 401/403
 *     B4 以上响应 content-type 必须是 JSON（防网关兜底页假成功）
 *     B5 B1 路径只收 POST：GET 必须 404/405
 *
 * 说明：生产若开启网关严格验签（YJ_GATEWAY_VERIFY_SIGN=1），直连请求会先被网关中间件
 * 以 403 FORBIDDEN 挡下，B1~B3 无法从外部判定，脚本会标「跳过」并给出服务器本机自测命令。
 * 这类情况下以 C3（meta 下发的 peer 清单）作为「新版本已部署」的判据。
 *
 * 用法:
 *   node oss-run/gw-integration/verify-live-connectivity.js
 *   node oss-run/gw-integration/verify-live-connectivity.js --base http://8.134.60.240
 *   node oss-run/gw-integration/verify-live-connectivity.js --base http://8.134.60.240 --user 2023011
 *
 * 退出码：0 全通过（跳过不计失败）｜1 有失败项
 */
const BASE_ARG = (() => {
  const i = process.argv.indexOf('--base');
  return i > -1 ? process.argv[i + 1] : process.env.YJ_BASE || 'http://127.0.0.1';
})();
const BASE = String(BASE_ARG).replace(/\/+$/, '');
const USER_ID = (() => {
  const i = process.argv.indexOf('--user');
  return i > -1 ? String(process.argv[i + 1]) : 'u_stu1';
})();
const TIMEOUT = Number(process.env.YJ_VERIFY_TIMEOUT_MS || 8000);

const results = [];
function check(id, name, state, detail) {
  /* state: pass | fail | skip，也接受布尔（true→pass / false→fail） */
  const s = state === true ? 'pass' : state === false ? 'fail' : state;
  results.push({ id, name, state: s, detail });
  const mark = s === 'pass' ? '✅' : s === 'fail' ? '❌' : '⏭️';
  console.log(`${mark} [${id}] ${name}${detail ? `  — ${detail}` : ''}`);
  return s === 'pass';
}

async function req(method, path, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const r = await fetch(`${opts.base || BASE}${path}`, {
      method,
      redirect: opts.redirect || 'manual',
      headers: Object.assign({ Accept: 'application/json' }, opts.headers || {}),
      body: opts.body,
      signal: ctrl.signal
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 非 JSON 保留原文 */ }
    return { status: r.status, headers: r.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

const isJson = (r) => String(r.headers.get('content-type') || '').includes('application/json');
const dataOf = (r) => (r.json && r.json.data) || {};

/** 网关严格验签会把直连请求挡在业务路由之前，这种 403 不能用来判断路由是否存在 */
function gatewayBlocked(r) {
  return r.status === 403 && /网关可信身份|X-Internal-Sign|直连调用/.test(r.text || '');
}

(async () => {
  console.log(`被测实例：${BASE}\n`);

  /* ---------- 前缀自适配：/api/v1 或 /yjapi/api/v1 ---------- */
  let PREFIX = '';
  for (const pre of ['/api/v1', '/yjapi/api/v1']) {
    try {
      const r = await req('GET', `${pre}/health`);
      if (r.status === 200 && isJson(r)) { PREFIX = pre; break; }
    } catch (e) { /* 继续试下一个 */ }
  }
  if (!PREFIX) {
    check('A0', '服务可达（/health 200 JSON）', 'fail', `${BASE} 无响应或前缀不匹配`);
    return finish();
  }
  check('A0', '服务可达（/health 200 JSON）', 'pass', `前缀 ${PREFIX}`);
  const api = (p) => `${PREFIX}${p}`;

  /* ================= 断点 1：登录 ================= */
  const meta = await req('GET', api('/meta'));
  check('A1', '/api/v1/meta 返回 JSON', meta.status === 200 && isJson(meta), `HTTP ${meta.status}`);
  const m = dataOf(meta) || {};
  const login = m.login || {};
  const methods = Array.isArray(login.methods) ? login.methods : [];
  check(
    'A2',
    '至少一种登录方式可用（login.usable）',
    login.usable === true && (methods.includes('password') || methods.length > 0),
    `ssoMode=${m.ssoMode || '?'} methods=${methods.join(',') || '(无)'}`
  );

  const su = await req('GET', api('/sso/url'));
  const suData = dataOf(su) || {};
  const abs = /^https?:\/\//i.test(String(suData.authorizeUrl || ''));
  check('A3', 'authorizeUrl 为绝对地址', abs, String(suData.authorizeUrl || '(空)').slice(0, 120));

  if (abs) {
    /* 授权页可能在别的域名（真实认证中心），按绝对地址直取；失败按「不可达」记录 */
    const authUrl = String(suData.authorizeUrl);
    const auth = await req('GET', '', { base: authUrl, headers: { Accept: 'text/html' } })
      .catch((e) => ({ status: 0, text: String(e.message), headers: new Map() }));
    const html = /text\/html/i.test(String(auth.headers.get ? auth.headers.get('content-type') : ''));
    check('A4', '授权页直接打开 200 text/html', auth.status === 200 && html, `HTTP ${auth.status} ct=${auth.headers.get ? auth.headers.get('content-type') : '?'}`);
    check(
      'A5',
      '授权页确为认证中心（非 SPA/网关兜底页）',
      /统一认证|统一身份|authorize|登录/.test(String(auth.text || '').slice(0, 4000)),
      `HTML ${String(auth.text || '').length} 字节`
    );
  } else {
    check('A4', '授权页直接打开 200 text/html', 'fail', 'authorizeUrl 不是绝对地址，无法独立验证');
    check('A5', '授权页确为认证中心（非 SPA/网关兜底页）', 'skip', '同上');
  }

  /* ================= 断点 2：前端展示位 ================= */
  const loginPage = await req('GET', '/yj/login', { headers: { Accept: 'text/html' } });
  const pageHtml = loginPage.text || '';
  check('C1', '前端登录页可打开', loginPage.status === 200 && /<script|<div id="root"/i.test(pageHtml), `HTTP ${loginPage.status}`);

  const scripts = [...pageHtml.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((x) => x[1]);
  let bundleHit = { course: 0, learning: 0, bytes: 0, ok: false, note: '' };
  for (const src of scripts.slice(0, 4)) {
    const url = /^https?:\/\//.test(src) ? src : `${BASE}${src.startsWith('/') ? '' : '/'}${src}`;
    try {
      const r = await req('GET', '', { base: url, headers: { Accept: 'application/javascript' } });
      const js = r.text || '';
      bundleHit.bytes += js.length;
      bundleHit.course += (js.match(/学习进度/g) || []).length;
      bundleHit.learning += (js.match(/自学平台/g) || []).length;
    } catch (e) { /* 单个 chunk 失败不影响结论 */ }
  }
  bundleHit.ok = bundleHit.course > 0 && bundleHit.learning > 0;
  check(
    'C2',
    '前端 bundle 含「学习进度 / 自学平台」',
    bundleHit.ok,
    `${(bundleHit.bytes / 1024 / 1024).toFixed(2)} MB，命中 学习进度×${bundleHit.course} 自学平台×${bundleHit.learning}`
  );

  const peerMeta = (m.integration && m.integration.peer) || null;
  check(
    'C3',
    'meta 下发对端通道清单（新版本判据）',
    !!peerMeta && Array.isArray(peerMeta.eventPush) && peerMeta.eventPush.some((x) => String(x).includes('/internal/learning/progress')),
    peerMeta ? `契约 ${peerMeta.contract}｜闸门 ${peerMeta.enabled ? '开' : '关'}` : '旧版本未下发'
  );

  /* ================= 断点 3：入站契约路径 ================= */
  const b1 = await req('POST', api('/exam/internal/learning/progress'), {
    headers: { 'Content-Type': 'application/json' }, body: '{}'
  });
  const b1Code = (b1.json && b1.json.code) || '';
  if (gatewayBlocked(b1)) {
    check('B1', 'POST /internal/learning/progress 已挂载', 'skip', `网关前置拦截 403（${b1Code}），改用 C3 判定；服务器本机可用 curl 127.0.0.1 复测`);
  } else {
    check(
      'B1',
      'POST /internal/learning/progress 已挂载',
      b1.status !== 404 && ['VALIDATION_ERROR', 'UNAUTHORIZED', 'AUTH_REQUIRED', 'PEER_NOT_OPEN'].includes(b1Code),
      `HTTP ${b1.status} code=${b1Code || '(无)'}`
    );
  }
  check('B4', '入站响应为 JSON（非网关兜底页）', isJson(b1), String(b1.headers.get('content-type') || '(空)'));

  const b2 = await req('POST', api('/exam/internal/events/learning'), {
    headers: { 'Content-Type': 'application/json' }, body: '{}'
  });
  check(
    'B2',
    '旧路径 /internal/events/learning 仍可用（灰度共存）',
    gatewayBlocked(b2) ? 'skip' : b2.status !== 404 && ['VALIDATION_ERROR', 'UNAUTHORIZED', 'AUTH_REQUIRED', 'PEER_NOT_OPEN'].includes((b2.json && b2.json.code) || ''),
    `HTTP ${b2.status} code=${(b2.json && b2.json.code) || '(无)'}`
  );

  const ro = await req('GET', api(`/exam/internal/students/${encodeURIComponent(USER_ID)}/progress`));
  check(
    'B3',
    '进度只读端点存在且要求鉴权',
    gatewayBlocked(ro) ? 'skip' : [401, 403].includes(ro.status) && isJson(ro),
    `HTTP ${ro.status} code=${(ro.json && ro.json.code) || '(无)'}`
  );

  const getB1 = await req('GET', api('/exam/internal/learning/progress'));
  check(
    'B5',
    'B1 路径只收 POST（GET 404/405）',
    gatewayBlocked(getB1) ? 'skip' : [404, 405].includes(getB1.status),
    `HTTP ${getB1.status}`
  );

  finish();

  function finish() {
    const pass = results.filter((r) => r.state === 'pass').length;
    const fail = results.filter((r) => r.state === 'fail');
    const skip = results.filter((r) => r.state === 'skip').length;
    console.log(`\n结果：${pass}/${results.length} 通过${skip ? `，${skip} 项跳过` : ''}${fail.length ? `，${fail.length} 项失败` : ''}`);
    if (fail.length) {
      console.log('失败项：');
      fail.forEach((f) => console.log(`  · [${f.id}] ${f.name}  — ${f.detail || ''}`));
    }
    process.exitCode = fail.length ? 1 : 0;
  }
})().catch((e) => {
  console.error(`执行异常：${e.message}`);
  process.exitCode = 1;
});

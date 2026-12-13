#!/usr/bin/env node
'use strict';
/**
 * 三平台网关接入自检（配置依赖 + 连通性）
 * ============================================================================
 * 解决什么问题：接入失败绝大多数不是代码 bug，而是
 *   · 网关的 GW_APP_SECRET_X 与平台的 AppSecret 不一致 → 401/40105
 *   · 网关的 GW_SIGN_SECRET_X 与平台的内部密钥不一致 → 平台侧 403 直连判定
 *   · 平台开了 GATEWAY_ENABLED 却没配 AppKey/AppSecret → 出站 GATEWAY_UNCONFIGURED
 *   · 忘了开严格验签 / 对端模式 → 功能"能跑"但没真正接入
 *   · routes.json 改了却没重新生成 APISIX 配置 → 上线少路由
 * 本工具在启动前把这些逐条比出来，输出 PASS / WARN / FAIL 与修复建议。
 *
 * 用法：
 *   node gateway/check-access.js                       # 自动探测本地 env 文件；无文件则只做结构检查
 *   node gateway/check-access.js --prod \
 *        --gw-env /etc/jingyuan-gateway/gw.env \
 *        --exam-env /opt/yj-exam/yj.env \
 *        --learn-env /etc/jingyuan-learning/learning.env \
 *        --train-env /etc/jingyuan-training/training.env
 *   node gateway/check-access.js --probe               # 追加连通性探测（网关健康、平台自检、直连拒绝）
 *   node gateway/check-access.js --json                # 机器可读输出（CI 用）
 *
 * 退出码：0 全部 PASS/WARN；1 存在 FAIL。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const ARGV = process.argv.slice(2);
const flag = (name) => ARGV.includes(name);
const opt = (name, def = '') => {
  const i = ARGV.indexOf(name);
  return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : def;
};

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'routes.json'), 'utf8'));
const IS_PROD = flag('--prod') || String(process.env.GW_ENV || '').toLowerCase() === 'prod';
const JSON_OUT = flag('--json');
const PROBE = flag('--probe');

const results = [];
const pass = (group, name, detail = '', fix = '') => results.push({ group, name, level: 'PASS', detail, fix });
const warn = (group, name, detail = '', fix = '') => results.push({ group, name, level: 'WARN', detail, fix });
const fail = (group, name, detail = '', fix = '') => results.push({ group, name, level: 'FAIL', detail, fix });

/* ---------------- env 文件解析 ---------------- */
function parseEnvFile(file) {
  const out = {};
  if (!file || !fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function pickEnv(fileOpt, defaults) {
  const explicit = opt(fileOpt, '');
  if (explicit) return { file: explicit, values: parseEnvFile(explicit), explicit: true };
  for (const d of defaults) {
    const p = path.isAbsolute(d) ? d : path.join(ROOT, d);
    if (fs.existsSync(p)) return { file: p, values: parseEnvFile(p), explicit: false };
  }
  return { file: '', values: {}, explicit: false };
}

const GW = pickEnv('--gw-env', ['gateway/gw.env', '/etc/jingyuan-gateway/gw.env']);
const EXAM = pickEnv('--exam-env', ['yj-bff/yj.env', 'gw-integration/yj.env', '/opt/yj-exam/yj.env']);
const LEARN = pickEnv('--learn-env', ['peer-sim/learning.env']);
const TRAIN = pickEnv('--train-env', ['peer-sim/training.env']);

const envOf = (src) => Object.assign({}, src.values, process.env);
const isPlaceholder = (v) => !v || /^(dev-|change|placeholder|xxx|your-|<)/i.test(String(v)) || String(v).length < 12;

/* ---------------- 1. 路由与结构 ---------------- */
function checkRoutes() {
  const G = '路由与结构';
  const routes = CONFIG.routes || [];
  if (!routes.length) return fail(G, 'routes.json 可解析', '未定义任何路由');

  const ids = new Set();
  let dup = '';
  let badMatch = '';
  let badAuth = '';
  let badUpstream = '';
  for (const r of routes) {
    if (ids.has(r.id)) dup = r.id;
    ids.add(r.id);
    const m = r.match || {};
    if (!(m.exact || []).length && !(m.prefix || []).length) badMatch = badMatch || r.id;
    if (!['none', 'l1', 'l2'].includes(r.auth)) badAuth = badAuth || r.id;
    if (r.upstream && !(CONFIG.platforms || {})[r.upstream]) badUpstream = badUpstream || `${r.id}→${r.upstream}`;
  }
  if (dup) fail(G, '路由 ID 唯一', `重复：${dup}`, '修正 routes.json 中重复的 id');
  else pass(G, '路由 ID 唯一', `${routes.length} 条（含健康检查与默认拒绝）`);

  if (badMatch) fail(G, '路由匹配规则完整', `${badMatch} 缺少 exact/prefix`);
  else pass(G, '路由匹配规则完整', '每条路由都有 exact 或 prefix');

  if (badAuth) fail(G, '鉴权档位合法', `${badAuth} 的 auth 不在 none/l1/l2 内`);
  else pass(G, '鉴权档位合法', 'none / l1 / l2 三档');

  if (badUpstream) fail(G, '上游已登记', `路由引用了未定义平台：${badUpstream}`);
  else pass(G, '上游已登记', `平台：${Object.keys(CONFIG.platforms || {}).join(', ')}`);

  /* 默认拒绝：保证未登记前缀不会落到任何上游 */
  const deny = routes.find((r) => r.builtin === 'deny');
  if (deny) pass(G, '默认拒绝路由存在', `${deny.id}（priority ${deny.priority}）`);
  else fail(G, '默认拒绝路由存在', '缺少 builtin=deny 的兜底路由', '补一条 prefix=/api、builtin=deny 的路由');

  /* L2 路由必须声明调用方白名单 */
  const l2 = routes.filter((r) => r.auth === 'l2' && r.upstream);
  const missing = l2.filter((r) => !Array.isArray(r.allowConsumers) || !r.allowConsumers.length);
  if (missing.length) {
    warn(G, 'L2 路由声明 allowConsumers', `未声明：${missing.map((r) => r.id).join(', ')}`,
      '未声明 = 任意合法 AppKey 均可调用，建议按业务链路收紧');
  } else {
    pass(G, 'L2 路由声明 allowConsumers', `${l2.length} 条 L2 路由均已限定调用方`);
  }

  /* 白名单里的 AppKey 必须真实存在 */
  const known = new Set((CONFIG.consumers || []).map((c) => c.appKey));
  const unknown = [];
  for (const r of l2) for (const a of r.allowConsumers || []) if (!known.has(a)) unknown.push(`${r.id}:${a}`);
  if (unknown.length) fail(G, '白名单 AppKey 已登记', `未知 AppKey：${unknown.join(', ')}`, '在 consumers 中登记或修正拼写');
  else pass(G, '白名单 AppKey 已登记', [...known].join(', '));

  /* 生成产物是否落后于 routes.json */
  const outFile = path.join(__dirname, 'out', 'apisix.routes.json');
  if (fs.existsSync(outFile)) {
    const srcM = fs.statSync(path.join(__dirname, 'routes.json')).mtimeMs;
    const outM = fs.statSync(outFile).mtimeMs;
    if (outM + 1000 < srcM) {
      warn(G, 'APISIX 配置为最新生成', 'out/apisix.routes.json 早于 routes.json',
        '执行 node gateway/gen-apisix.js 重新生成后再下发');
    } else {
      pass(G, 'APISIX 配置为最新生成', '生成时间不早于 routes.json');
    }
  } else {
    warn(G, 'APISIX 配置已生成', '缺少 out/apisix.routes.json', '执行 node gateway/gen-apisix.js');
  }
}

/* ---------------- 2. 密钥一致性 ---------------- */
function checkSecrets() {
  const G = '密钥一致性';
  const gwEnv = envOf(GW);
  const examEnv = envOf(EXAM);
  const learnEnv = envOf(LEARN);
  const trainEnv = envOf(TRAIN);

  const hasGwFile = !!GW.file;
  const gwApp = {};
  const gwInternal = {};
  for (const c of CONFIG.consumers || []) {
    gwApp[c.platform] = gwEnv[c.secretEnv] || (IS_PROD ? '' : c.devSecret) || '';
  }
  for (const [code, p] of Object.entries(CONFIG.platforms || {})) {
    gwInternal[code] = gwEnv[p.internalSecretEnv] || (IS_PROD ? '' : p.devInternalSecret) || '';
  }

  if (!hasGwFile && !PROBE) {
    warn(G, '读取网关环境变量', '未找到网关 env 文件，按 dev 占位值继续',
      '生产执行时用 --gw-env 指向 600 权限的密钥文件');
  }

  /* 2.1 网关侧自身完整性 */
  const missingApp = Object.entries(gwApp).filter(([, v]) => !v).map(([k]) => k);
  if (missingApp.length) fail(G, '网关 AppSecret 齐备', `缺少：${missingApp.join(', ')}`, '补齐 GW_APP_SECRET_*');
  else pass(G, '网关 AppSecret 齐备', Object.keys(gwApp).join(', '));

  /* 2.2 三种密钥不得复用（同一串用两处 = 泄露面翻倍） */
  const all = [
    ...Object.entries(gwApp).map(([k, v]) => [`AppSecret(${k})`, v]),
    ...Object.entries(gwInternal).map(([k, v]) => [`内部签名(${k})`, v])
  ].filter(([, v]) => v);
  const seen = new Map();
  const reused = [];
  for (const [name, v] of all) {
    if (seen.has(v)) reused.push(`${seen.get(v)} = ${name}`);
    else seen.set(v, name);
  }
  if (reused.length) fail(G, '网关密钥互不复用', reused.join('；'), '每个平台、每种用途各一把独立密钥');
  else pass(G, '网关密钥互不复用', `${all.length} 把密钥两两不同`);

  /* 2.3 网关 ↔ 平台 逐对比较
   * 只有在网关侧配置真实存在（env 文件或进程环境）时才比对：
   * 否则拿 dev 占位值去比生产平台的密钥，会产出假 FAIL，反而误导。 */
  const gwConfigured = !!GW.file || !!gwEnv.GW_APP_SECRET_EXAM || !!gwEnv.GW_SIGN_SECRET_EXAM;
  if (!gwConfigured) {
    warn(G, '网关 ↔ 平台密钥比对', '未提供网关环境（文件或环境变量），跳过比对',
      '用 --gw-env 指向网关实际生效的 env 文件；或在网关进程环境中执行本工具');
    return checkPeerPairs();
  }

  const pair = (label, aName, aVal, bName, bVal, fixHint) => {
    const aSet = !!aVal;
    const bSet = !!bVal;
    if (!aSet || !bSet) {
      const detail = `${aName}=${aSet ? '已配' : '未配'} / ${bName}=${bSet ? '已配' : '未配'}`;
      if (IS_PROD) fail(G, label, detail, fixHint);
      else warn(G, label, detail, fixHint);
      return;
    }
    if (aVal === bVal) pass(G, label, `${aName} 与 ${bName} 一致`);
    else fail(G, label, `${aName} ≠ ${bName}（长度 ${aVal.length}/${bVal.length}）`, fixHint);
  };

  pair('exam：网关注入密钥 ↔ 平台验签密钥',
    'GW_SIGN_SECRET_EXAM', gwInternal.exam,
    'YJ_GATEWAY_SIGN_SECRET', examEnv.YJ_GATEWAY_SIGN_SECRET,
    '两边改成同一把；改完重启网关与考试平台');

  pair('exam：网关校验 AppSecret ↔ 平台出站 AppSecret',
    'GW_APP_SECRET_EXAM', gwApp.exam,
    'YJ_GATEWAY_APP_SECRET', examEnv.YJ_GATEWAY_APP_SECRET,
    '两边改成同一把，否则 L2 出站 401/40105');

  pair('exam：实训推送 AppSecret 与网关一致',
    'GW_APP_SECRET_EXAM', gwApp.exam,
    'YJ_TRAINING_APP_SECRET（留空则沿用网关 AppSecret）', examEnv.YJ_TRAINING_APP_SECRET || examEnv.YJ_GATEWAY_APP_SECRET,
    '要么留空继承，要么显式配置成同一把');

  pair('learning：网关注入密钥 ↔ 平台验签密钥',
    'GW_SIGN_SECRET_LEARNING', gwInternal.learning,
    'GW_INTERNAL_SECRET', learnEnv.GW_INTERNAL_SECRET,
    '两边改成同一把，否则平台判定为绕过网关直连');

  pair('learning：网关校验 AppSecret ↔ 平台出站 AppSecret',
    'GW_APP_SECRET_LEARNING', gwApp.learning,
    'GW_APP_SECRET', learnEnv.GW_APP_SECRET,
    '两边改成同一把');

  pair('training：网关注入密钥 ↔ 平台验签密钥',
    'GW_SIGN_SECRET_TRAINING', gwInternal.training,
    'GW_INTERNAL_SECRET', trainEnv.GW_INTERNAL_SECRET,
    '两边改成同一把');

  pair('training：网关校验 AppSecret ↔ 平台出站 AppSecret',
    'GW_APP_SECRET_TRAINING', gwApp.training,
    'GW_APP_SECRET', trainEnv.GW_APP_SECRET,
    '两边改成同一把');

  checkPeerPairs();

  /* 2.5 占位值告警（生产出现 dev- 前缀说明密钥没换） */
  if (IS_PROD) {
    const weak = [
      ['GW_APP_SECRET_EXAM', gwApp.exam], ['GW_SIGN_SECRET_EXAM', gwInternal.exam],
      ['GW_APP_SECRET_LEARNING', gwApp.learning], ['GW_SIGN_SECRET_LEARNING', gwInternal.learning],
      ['GW_APP_SECRET_TRAINING', gwApp.training], ['GW_SIGN_SECRET_TRAINING', gwInternal.training]
    ].filter(([, v]) => isPlaceholder(v)).map(([k]) => k);
    if (weak.length) fail(G, '生产密钥非占位值', `疑似占位或过短：${weak.join(', ')}`, '用 openssl rand -hex 32 生成');
    else pass(G, '生产密钥非占位值', '6 把密钥均为高熵值');
  }
}

/* 对端层四行密钥与平台编码：与网关无关，单独比对 */
function checkPeerPairs() {
  const G = '密钥一致性';
  const examEnv = envOf(EXAM);
  const learnEnv = envOf(LEARN);
  const trainEnv = envOf(TRAIN);
  const pair = (label, aName, aVal, bName, bVal, fixHint) => {
    const aSet = !!aVal;
    const bSet = !!bVal;
    if (!aSet || !bSet) {
      const detail = `${aName}=${aSet ? '已配' : '未配'} / ${bName}=${bSet ? '已配' : '未配'}`;
      if (IS_PROD) fail(G, label, detail, fixHint);
      else warn(G, label, detail, fixHint);
      return;
    }
    if (aVal === bVal) pass(G, label, `${aName} 与 ${bName} 一致`);
    else fail(G, label, `${aName} ≠ ${bName}（长度 ${aVal.length}/${bVal.length}）`, fixHint);
  };

  pair('对端四行密钥：考试 ↔ 自学',
    'YJ_LEARNING_PEER_SIGN_SECRET', examEnv.YJ_LEARNING_PEER_SIGN_SECRET,
    'PEER_SECRET', learnEnv.PEER_SECRET,
    '线下交换同一把；轮换期用 previous 双密钥重叠');

  pair('对端四行密钥：考试 ↔ 实训',
    'YJ_TRAINING_SIGN_SECRET', examEnv.YJ_TRAINING_SIGN_SECRET,
    'PEER_SECRET', trainEnv.PEER_SECRET,
    '线下交换同一把');

  /* 对端平台编码必须一致（自学侧按此计算签名） */
  const examAppCode = examEnv.YJ_LEARNING_PEER_APP_CODE || 'exam';
  const learnAppCode = learnEnv.PEER_APP_CODE || 'exam';
  if (examAppCode === learnAppCode) pass(G, '对端平台编码一致', `exam / learning 均为 ${examAppCode}`);
  else fail(G, '对端平台编码一致', `${examAppCode} ≠ ${learnAppCode}`, 'YJ_LEARNING_PEER_APP_CODE = PEER_APP_CODE');
}

/* ---------------- 3. 模式与开关 ---------------- */
function checkModes() {
  const G = '模式与开关';
  const examEnv = envOf(EXAM);
  const learnEnv = envOf(LEARN);
  const trainEnv = envOf(TRAIN);

  const requireOn = (label, value, expect, fix) => {
    const actual = String(value === undefined ? '' : value);
    if (actual === expect) pass(G, label, `${expect}`);
    else if (IS_PROD) fail(G, label, `当前「${actual || '未设置'}」，应为 ${expect}`, fix);
    else warn(G, label, `当前「${actual || '未设置'}」，生产应为 ${expect}`, fix);
  };

  requireOn('考试平台入站严格验签', examEnv.YJ_GATEWAY_VERIFY_SIGN, '1', 'YJ_GATEWAY_VERIFY_SIGN=1');
  requireOn('考试平台对端回源强制模式', examEnv.YJ_LEARNING_PEER_MODE, 'enforce', 'YJ_LEARNING_PEER_MODE=enforce');
  requireOn('考试平台启用自学对端通道', examEnv.YJ_LEARNING_PEER_ENABLED, '1', 'YJ_LEARNING_PEER_ENABLED=1');
  requireOn('考试平台实训推送经网关', examEnv.YJ_TRAINING_USE_GATEWAY, '1', 'YJ_TRAINING_USE_GATEWAY=1');
  requireOn('考试平台成绩生效自动入队', examEnv.YJ_TRAINING_AUTO_PUSH, '1', 'YJ_TRAINING_AUTO_PUSH=1');
  requireOn('自学平台出站经网关', learnEnv.GATEWAY_ENABLED, '1', 'GATEWAY_ENABLED=1');
  requireOn('实训平台出站经网关', trainEnv.GATEWAY_ENABLED, '1', 'GATEWAY_ENABLED=1');

  const base = String(examEnv.YJ_GATEWAY_PUBLIC_BASE || '').trim();
  if (base) pass(G, '考试平台网关入口已配置', base);
  else if (IS_PROD) fail(G, '考试平台网关入口已配置', 'YJ_GATEWAY_PUBLIC_BASE 为空，所有出站调用会被拒绝', '填网关公网地址');
  else warn(G, '考试平台网关入口已配置', '未配置（本机联调可由启动脚本注入）');

  /* 应用层二次白名单：网关已按 allowConsumers 授权，平台侧再收一道 */
  const clients = String(examEnv.YJ_INTERNAL_ALLOWED_CLIENTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!clients.length) {
    warn(G, '考试平台服务间调用白名单', '未配置，任意合法 AppKey 均可调内部接口',
      'YJ_INTERNAL_ALLOWED_CLIENTS=jy-learning-svc,jy-training-svc');
  } else {
    const need = ['jy-learning-svc', 'jy-training-svc'].filter((x) => !clients.includes(x));
    if (need.length) fail(G, '考试平台服务间调用白名单', `缺少：${need.join(', ')}`, '补全白名单');
    else pass(G, '考试平台服务间调用白名单', clients.join(', '));
  }

  /* 时间同步：签名窗口 ±300s，偏移超窗会随机 401 */
  pass(G, '签名时间窗', `${CONFIG.gateway.signSkewSec || 300}s`,
    '部署前确认两端 NTP 已同步（timedatectl / chronyc tracking）');
}

/* ---------------- 4. 连通性探测 ---------------- */
function request(urlStr, method = 'GET', timeout = 2500) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const rq = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, timeout }, (rs) => {
        let raw = '';
        rs.setEncoding('utf8');
        rs.on('data', (c) => { raw += c; });
        rs.on('end', () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch { /* 非 JSON */ }
          resolve({ status: rs.statusCode, json, raw });
        });
      });
      rq.on('timeout', () => { rq.destroy(); resolve({ status: 0, json: null, raw: 'timeout' }); });
      rq.on('error', (e) => resolve({ status: 0, json: null, raw: e.message }));
      rq.end();
    } catch (e) { resolve({ status: 0, json: null, raw: e.message }); }
  });
}

async function probe() {
  const G = '连通性';
  const gwBase = (opt('--gw-base', '') || envOf(EXAM).YJ_GATEWAY_PUBLIC_BASE || CONFIG.gateway.publicBase || '').replace(/\/$/, '');
  const examBase = opt('--exam-base', 'http://127.0.0.1:18080').replace(/\/$/, '');
  const learnBase = opt('--learning-base', 'http://127.0.0.1:18101').replace(/\/$/, '');
  const trainBase = opt('--training-base', 'http://127.0.0.1:18102').replace(/\/$/, '');

  const h = await request(`${gwBase}/__gw/health`);
  if (h.status === 200 && h.json && h.json.data) pass(G, '网关健康', `${h.json.data.name} env=${h.json.data.env} routes=${h.json.data.routes}`);
  else fail(G, '网关健康', `${gwBase}/__gw/health → HTTP ${h.status}`, '确认网关进程与端口、安全组');

  const unknown = await request(`${gwBase}/api/v1/not-registered/probe`);
  if (unknown.status === 403 && unknown.json && unknown.json.code === 40300) pass(G, '未登记路由默认拒绝', '403 / 40300');
  else fail(G, '未登记路由默认拒绝', `HTTP ${unknown.status} ${String(unknown.raw).slice(0, 120)}`, '检查 deny-unregistered 路由');

  const direct = await request(`${examBase}/api/v1/exam/internal/exams/probe/passed`);
  if (direct.status === 403) pass(G, '考试平台拒绝跳过网关的直连', '403');
  else fail(G, '考试平台拒绝直连', `HTTP ${direct.status}`, '生产必须 YJ_GATEWAY_VERIFY_SIGN=1，且安全组只放行网关');

  for (const [label, base] of [['自学平台', learnBase], ['实训平台', trainBase]]) {
    const a = await request(`${base}/admin/access`);
    if (a.status === 200 && a.json && a.json.data) {
      const d = a.json.data;
      const okL2 = d.outbound && d.outbound.l2Ready;
      const okIn = d.inbound && d.inbound.gatewayVerify && d.inbound.internalSecretSet;
      if (okL2 && okIn) pass(G, `${label}接入自检`, `appKey=${d.outbound.appKey} 网关可达=${d.gateway && d.gateway.reachable}`);
      else fail(G, `${label}接入自检`, `l2Ready=${okL2} gatewayVerify=${d.inbound && d.inbound.gatewayVerify}`, '检查 GATEWAY_ENABLED / AppKey / AppSecret / 内部密钥');
    } else {
      warn(G, `${label}接入自检`, `${base}/admin/access → HTTP ${a.status}`, '该端点仅联调实体提供；真实平台按同等项自检');
    }
  }
}

/* ---------------- 输出 ---------------- */
async function main() {
  checkRoutes();
  checkSecrets();
  checkModes();
  if (PROBE) await probe();

  const counts = { PASS: 0, WARN: 0, FAIL: 0 };
  results.forEach((r) => { counts[r.level] += 1; });

  if (JSON_OUT) {
    console.log(JSON.stringify({
      mode: IS_PROD ? 'prod' : 'dev',
      envFiles: { gateway: GW.file, exam: EXAM.file, learning: LEARN.file, training: TRAIN.file },
      counts, results
    }, null, 2));
  } else {
    const icon = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL' };
    console.log('三平台网关接入自检');
    console.log(`模式：${IS_PROD ? 'prod' : 'dev'}    环境文件：`);
    console.log(`  网关    ${GW.file || '(未提供，使用 dev 占位值)'}`);
    console.log(`  考试    ${EXAM.file || '(未提供)'}`);
    console.log(`  自学    ${LEARN.file || '(未提供)'}`);
    console.log(`  实训    ${TRAIN.file || '(未提供)'}`);
    console.log('');
    let group = '';
    for (const r of results) {
      if (r.group !== group) { group = r.group; console.log(`── ${group} ──`); }
      console.log(`[${icon[r.level]}] ${r.name}${r.detail ? `：${r.detail}` : ''}`);
      if (r.level !== 'PASS' && r.fix) console.log(`       修复：${r.fix}`);
    }
    console.log('');
    console.log(`结果：PASS ${counts.PASS} / WARN ${counts.WARN} / FAIL ${counts.FAIL}`);
    if (counts.FAIL) console.log('接入未就绪：先修 FAIL 项，再启动平台。');
    else if (counts.WARN) console.log('基本就绪：WARN 项在生产必须清零或书面确认。');
    else console.log('接入就绪：配置与依赖全部对齐。');
  }

  process.exit(counts.FAIL ? 1 : 0);
}

main().catch((e) => {
  console.error(`[check-access] 自检异常：${e.message}`);
  process.exit(1);
});

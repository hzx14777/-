#!/usr/bin/env node
'use strict';
/**
 * 从网关侧 secrets.json 导入考试平台所需的密钥，生成 yj.env / config.json。
 *
 * 背景：部署报告 §6 遗留 #9 —— Admin Key、5 个内部签名密钥、4 个 AppSecret 都在
 * 网关服务器 /etc/jingyuan-gateway/secrets.json（600）。考试平台作为上游要校验
 * X-Internal-Sign，必须拿到「exam 平台独立」的那把内部签名密钥；作为调用方要拿
 * jy-exam-svc 的 AppSecret。两把密钥不同，严禁复用。
 *
 * 用法：
 *   node import-gateway-secrets.js --file /etc/jingyuan-gateway/secrets.json \
 *        --env-out /opt/yj-exam/yj.env --public-base http://8.138.246.181 --write
 *   node import-gateway-secrets.js --file ./configs/secrets.json --dry-run
 *   node import-gateway-secrets.js --file ... --sign-path internal_sign_secrets.exam --write
 *
 * 默认 dry-run：只打印将要写入的键与密钥摘要，绝不输出密钥明文。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function argv() {
  const o = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (!k.startsWith('--')) continue;
    const key = k.slice(2);
    const next = a[i + 1];
    if (next === undefined || next.startsWith('--')) o[key] = true;
    else { o[key] = next; i++; }
  }
  return o;
}
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);

/** 递归收集所有字符串叶子的点分路径 */
function leaves(obj, prefix = '', out = []) {
  if (obj === null || obj === undefined) return out;
  if (typeof obj === 'string') { out.push({ path: prefix, value: obj }); return out; }
  if (typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

function getByPath(obj, dotted) {
  return dotted.split('.').reduce((cur, k) => (cur && typeof cur === 'object' ? cur[k] : undefined), obj);
}

function findSecret(root, { appKey, signPath, appSecretPath }) {
  const all = leaves(root);
  const placeholder = (v) => !v || /^[<（(]/.test(v) || /替换|placeholder|示例|example/i.test(v);

  let appSecret = appSecretPath ? getByPath(root, appSecretPath) : getByPath(root, `app_keys.${appKey}.secret`);
  if (!appSecret) {
    const hit = all.find((x) => /app_keys/.test(x.path) && /exam/.test(x.path) && /secret/i.test(x.path));
    appSecret = hit && hit.value;
  }

  let signSecret = signPath ? getByPath(root, signPath) : null;
  let signSource = signPath || '';
  if (!signSecret) {
    /* 内部签名密钥：路径含 exam 且含 internal/sign（排除 app_keys / admin_key） */
    const candidates = all.filter((x) =>
      /exam/i.test(x.path) && /internal|sign/i.test(x.path) &&
      !/app_keys|app_secret|admin/i.test(x.path) && !placeholder(x.value));
    const preferred = candidates.find((x) => /internal/i.test(x.path)) || candidates[0];
    if (preferred) { signSecret = preferred.value; signSource = preferred.path; }
  }
  return {
    appSecret: placeholder(appSecret) ? '' : String(appSecret || ''),
    signSecret: placeholder(signSecret) ? '' : String(signSecret || ''),
    signSource,
    appKey,
    leafCount: all.length
  };
}

function upsertEnv(existing, kv) {
  const lines = existing ? existing.split(/\r?\n/) : [];
  const keys = Object.keys(kv);
  const seen = new Set();
  const out = lines.map((line) => {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/);
    if (m && keys.includes(m[1])) { seen.add(m[1]); return `${m[1]}=${kv[m[1]]}`; }
    return line;
  });
  for (const k of keys) if (!seen.has(k)) out.push(`${k}=${kv[k]}`);
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return out.join('\n') + '\n';
}

function main() {
  const o = argv();
  const file = o.file || path.join(__dirname, 'configs', 'secrets.json');
  if (!fs.existsSync(file)) {
    console.error(`[ERROR] 找不到密钥文件：${file}\n` +
      `请从网关服务器复制 /etc/jingyuan-gateway/secrets.json，或先用 --file 指定路径。`);
    process.exit(2);
  }
  let root;
  try { root = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { console.error(`[ERROR] 密钥文件不是合法 JSON：${e.message}`); process.exit(2); }

  const appKey = o['app-key'] || 'jy-exam-svc';
  const publicBase = o['public-base'] || 'http://8.138.246.181';
  const found = findSecret(root, { appKey, signPath: o['sign-path'], appSecretPath: o['app-secret-path'] });

  console.log('='.repeat(70));
  console.log('统一 API 网关密钥导入 · 考试平台（exam）');
  console.log('='.repeat(70));
  console.log(`密钥文件        : ${file}（${found.leafCount} 个字符串字段）`);
  console.log(`L2 AppKey       : ${found.appKey}`);
  console.log(`L2 AppSecret    : ${found.appSecret ? `已找到 sha256:${digest(found.appSecret)}` : '未找到（需 --app-secret-path 指定）'}`);
  console.log(`内部签名密钥    : ${found.signSecret ? `已找到 sha256:${digest(found.signSecret)} 来源=${found.signSource || '命令行指定'}` : '未找到（需 --sign-path 指定）'}`);
  console.log(`网关入口        : ${publicBase}`);

  if (!found.appSecret || !found.signSecret) {
    console.error('\n[ERROR] 密钥不完整，未写入任何文件。候选字段路径（值为摘要，不含明文）：');
    for (const x of leaves(root)) console.error(`  ${x.path} = sha256:${digest(x.value)}`);
    console.error('可用 --sign-path / --app-secret-path 显式指定点分路径后重试。');
    process.exit(3);
  }
  if (found.appSecret === found.signSecret) {
    console.error('\n[ERROR] 内部签名密钥与 L2 AppSecret 相同，违反部署报告 §2.2「按平台独立、不复用」，拒绝导入。');
    process.exit(3);
  }
  if (o['list-paths']) {
    console.log('\n候选字段路径（值为摘要，不含明文）：');
    for (const x of leaves(root)) console.log(`  ${x.path} = sha256:${digest(x.value)}`);
  }

  const kv = {
    YJ_GATEWAY_PUBLIC_BASE: publicBase,
    YJ_GATEWAY_VERIFY_SIGN: '1',
    YJ_GATEWAY_SIGN_SECRET: found.signSecret,
    YJ_GATEWAY_SIGN_SKEW_SEC: '300',
    YJ_GATEWAY_APP_KEY: found.appKey,
    YJ_GATEWAY_APP_SECRET: found.appSecret,
    YJ_GATEWAY_CONNECT_TIMEOUT_MS: '1000',
    YJ_GATEWAY_TOTAL_TIMEOUT_MS: '2000'
  };

  const envOut = o['env-out'] || path.join(__dirname, 'yj.env.generated');
  const configOut = o['config-out'] || '';
  if (!o.write) {
    console.log('\n[dry-run] 未写文件。确认无误后加 --write 生成：');
    console.log(`  ${envOut}`);
    if (configOut) console.log(`  ${configOut}`);
    console.log('  将写入的键：' + Object.keys(kv).join(', '));
    return;
  }

  const before = fs.existsSync(envOut) ? fs.readFileSync(envOut, 'utf8') : '';
  fs.writeFileSync(envOut, upsertEnv(before, kv), { mode: 0o600 });
  try { fs.chmodSync(envOut, 0o600); } catch { /* Windows 无 chmod 语义 */ }
  console.log(`\n[OK] 已写入 ${envOut}（权限 600，保留原有非网关配置）`);

  if (configOut) {
    const cfg = { gateway: {
      platformCode: 'exam', publicBase, verifySign: true,
      signSecret: found.signSecret, signSkewSec: 300,
      appKey: found.appKey, appSecret: found.appSecret,
      connectTimeoutMs: 1000, totalTimeoutMs: 2000
    } };
    fs.writeFileSync(configOut, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(configOut, 0o600); } catch { /* Windows */ }
    console.log(`[OK] 已写入 ${configOut}（权限 600）`);
  }
  console.log('\n下一步：重启 yj-exam 服务，再执行 verify-exam-gateway.js --online 验证。');
}

main();

#!/usr/bin/env node
'use strict';
/**
 * 内部密钥轮换工具（密钥管理方案 §5 · 2026-11-06）
 *
 * 管理 exam BFF 密钥文件（YJ_SECRETS_FILE 指向的 JSON）：
 *   --init   从 --sign / --app-key / --app-secret 初始化密钥文件（或不带参数时自动从
 *            configs/secrets.json 的管理员下发数据生成）
 *   --rotate 轮换网关签名密钥：current → previous（记 retiredAt），生成 256-bit 新 current
 *   --status 查看当前指纹（不回显明文）
 *
 * 轮换 SOP（零中断）：
 *   1. 本机执行 rotate：node rotate-key.js --file <BFF密钥文件> --rotate --yes
 *   2. 通知网关管理员把 /etc/jingyuan-gateway/secrets.json 的 internal.exam.secret
 *      更新为新密钥并重载网关（gw-ops.sh reload）
 *   3. 确认网关已切换后，在考试平台侧重启 BFF（systemctl restart yj-exam）——
 *      重启前旧密钥仍在 previous 中，网关侧无论新旧签名都能通过
 *   4. 观察无 40303 告警后（建议 ≥24h），管理员清空 previous（rotate-key.js --clear-previous --yes）
 *
 * 注意：密钥文件权限必须 600（POSIX 强校验）；严禁把密钥文件提交代码库或经聊天工具流转。
 */
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_FILE = path.join(__dirname, 'configs', 'bff-secrets.json');
const ADMIN_DUMP = path.join(__dirname, 'configs', 'secrets.json');

function val(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
function has(name) { return process.argv.includes(`--${name}`); }
function die(msg) { console.error(`[ERR] ${msg}`); process.exit(2); }
function digest(v) { return require('node:crypto').createHash('sha256').update(String(v)).digest('hex').slice(0, 12); }

function loadFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeSecrets(file, doc) {
  const json = JSON.stringify(doc, null, 2) + '\n';
  const opts = process.platform === 'win32' ? {} : { mode: 0o600 };
  fs.writeFileSync(file, json, opts);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}

function assertHex(s, label) {
  if (!/^[0-9a-f]{64}$/.test(String(s || ''))) die(`${label} 必须是 64 位小写十六进制`);
}

const file = val('file', DEFAULT_FILE);
fs.mkdirSync(path.dirname(file), { recursive: true });

/* ---------------- --init ---------------- */
if (has('init')) {
  if (loadFile(file) && !has('yes')) die(`${file} 已存在；确认覆盖请加 --yes`);
  let sign = val('sign', '');
  let appKey = val('app-key', '');
  let appSecret = val('app-secret', '');
  if (!sign || !appSecret) {
    const dump = loadFile(ADMIN_DUMP);
    if (!dump) die(`未提供 --sign/--app-secret，且管理员数据 ${ADMIN_DUMP} 不可读`);
    sign = sign || (dump.internal_sign_secrets && dump.internal_sign_secrets.exam);
    appSecret = appSecret || (dump.app_keys && dump.app_keys['jy-exam-svc'] && dump.app_keys['jy-exam-svc'].secret);
    appKey = appKey || 'jy-exam-svc';
    console.log('[init] 已从管理员下发数据自动取值');
  }
  assertHex(sign, 'sign'); assertHex(appSecret, 'app-secret');
  const doc = {
    gateway_sign: { current: { secret: sign, since: new Date().toISOString() }, previous: null },
    l2_app: { key: appKey || 'jy-exam-svc', secret: appSecret },
    session: require('node:crypto').randomBytes(32).toString('hex'),
    meta: { created: new Date().toISOString(), note: '由 rotate-key.js --init 生成' }
  };
  writeSecrets(file, doc);
  console.log(`[init] 已写入 ${file}`);
  console.log(`[init] sign 指纹=${digest(sign)}  l2 指纹=${digest(appSecret)}（明文已落盘，注意权限）`);
}

/* ---------------- --rotate ---------------- */
else if (has('rotate')) {
  if (!has('yes')) die('轮换会生成新密钥并使旧密钥进入重叠期；确认执行请加 --yes');
  const doc = loadFile(file) || die(`密钥文件 ${file} 不存在或非法，先执行 --init`);
  const cur = doc.gateway_sign && doc.gateway_sign.current;
  assertHex(cur && cur.secret, 'current.secret');
  const newSecret = require('node:crypto').randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  doc.gateway_sign.previous = {
    secret: cur.secret, since: cur.since || '', retiredAt: now,
    note: `轮换于 ${now}，重叠期内仍可验签；确认网关侧已切换并稳定后执行 --clear-previous`
  };
  doc.gateway_sign.current = { secret: newSecret, since: now };
  doc.meta = Object.assign({}, doc.meta, { lastRotation: now });
  writeSecrets(file, doc);
  console.log(`[rotate] 新 current 指纹=${digest(newSecret)}  since=${now}`);
  console.log(`[rotate] 旧密钥指纹=${digest(cur.secret)} 已进入 previous（重叠期仍可验签）`);
  console.log('[rotate] 待办：① 网关管理员更新 /etc/jingyuan-gateway/secrets.json 的 internal.exam.secret 并 reload；');
  console.log('[rotate]       ② 重启考试平台 BFF 加载新 current；③ 稳定 ≥24h 后 --clear-previous');
}

/* ---------------- --clear-previous ---------------- */
else if (has('clear-previous')) {
  if (!has('yes')) die('清除 previous 将终止旧密钥重叠期；确认执行请加 --yes');
  const doc = loadFile(file) || die(`密钥文件 ${file} 不存在或非法`);
  if (!doc.gateway_sign || !doc.gateway_sign.previous) die('previous 为空，无需清除');
  console.log(`[clear-previous] 移除旧密钥 指纹=${digest(doc.gateway_sign.previous.secret)} retiredAt=${doc.gateway_sign.previous.retiredAt}`);
  doc.gateway_sign.previous = null;
  writeSecrets(file, doc);
  console.log(`[clear-previous] 已写回 ${file}`);
}

/* ---------------- --status ---------------- */
else {
  const doc = loadFile(file);
  if (!doc) { console.log(`（${file} 不存在或非法）`); process.exit(1); }
  const g = doc.gateway_sign || {};
  console.log(`文件：${file}`);
  console.log(`  current  指纹=${digest(g.current && g.current.secret)}  since=${(g.current && g.current.since) || '?'}`);
  if (g.previous) {
    console.log(`  previous 指纹=${digest(g.previous.secret)}  since=${g.previous.since || '?'}  retiredAt=${g.previous.retiredAt || '?'}`);
  } else console.log('  previous （无，未处于轮换期）');
  console.log(`  l2       key=${(doc.l2_app && doc.l2_app.key) || '?'}  指纹=${digest(doc.l2_app && doc.l2_app.secret)}`);
  console.log(`  session  ${doc.session ? '已配置' : '未配置'}`);
  if (doc.meta) console.log(`  meta     created=${doc.meta.created} lastRotation=${doc.meta.lastRotation || '-'}`);
}

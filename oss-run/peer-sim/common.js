'use strict';
/**
 * 平台联调替身（peer-sim）公共底座
 * ============================================================================
 * 用途：真实自学平台 / 实训平台不在本仓库，但三平台联动必须可运行、可验收。
 * 本底座提供两个替身共用、且与生产约束一致的能力：
 *   · 落盘存储（JSON，进程重启恢复）
 *   · 对端层四行签名（appCode\nrequestId\ntimestamp\nsha256(rawBody)）
 *   · 网关注入验签（七可信头 + X-Internal-Sign）—— 证明请求确实经过网关
 *   · L2 出站签名（与 yj-bff/gateway-adapter.js 同源，不复制算法）
 *   · HTTP 服务骨架（rawBody 保留原始字节，签名对字节负责）
 *
 * 环境变量（两个平台各一份，互不共享）：
 *   PORT / PLATFORM / DATA_DIR / PEER_SECRET
 *   GATEWAY_ENABLED=1 GATEWAY_BASE=http://127.0.0.1:18088
 *   GW_INTERNAL_SECRET        # 网关注入 X-Internal-Sign 用的本平台密钥
 *   GW_APP_KEY / GW_APP_SECRET # 出站经网关的 L2 身份
 *   PEER_APP_CODE=exam        # 对端（考试平台）平台编码
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const gw = require('../yj-bff/gateway-adapter');

const cfg = {
  port: Number(process.env.PORT || 0),
  platform: process.env.PLATFORM || 'peer',
  dataDir: process.env.DATA_DIR || path.join(__dirname, 'data', process.env.PLATFORM || 'peer'),
  peerSecret: process.env.PEER_SECRET || '',
  peerAppCode: process.env.PEER_APP_CODE || 'exam',
  gatewayEnabled: process.env.GATEWAY_ENABLED === '1',
  gatewayBase: String(process.env.GATEWAY_BASE || '').replace(/\/$/, ''),
  internalSecret: process.env.GW_INTERNAL_SECRET || '',
  appKey: process.env.GW_APP_KEY || '',
  appSecret: process.env.GW_APP_SECRET || ''
};

/* ---------------- 存储 ---------------- */
fs.mkdirSync(cfg.dataDir, { recursive: true });
const DB_FILE = path.join(cfg.dataDir, 'db.json');

function loadDb(seed) {
  try {
    if (fs.existsSync(DB_FILE)) return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    console.error(`[${cfg.platform}][WARN] 数据文件损坏，改用种子数据：${e.message}`);
  }
  const db = typeof seed === 'function' ? seed() : (seed || {});
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  return db;
}

let saveTimer = null;
function saveDb(db) {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8'); }
    catch (e) { console.error(`[${cfg.platform}][ERROR] 落盘失败 ${e.message}`); }
  }, 30);
  saveTimer.unref?.();
}

/* ---------------- 工具 ---------------- */
const nowIso = () => new Date().toISOString();
const nowSec = () => Math.floor(Date.now() / 1000);
const randomId = (p) => `${p}_${crypto.randomBytes(8).toString('hex')}`;
const sha256 = (buf) => crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');
const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

/* 对端层四行签名（与 peer-learning.js / 对接文档 §6.2 同一算法） */
function peerSign({ appCode, requestId, timestamp, rawBody, secret }) {
  const canonical = [String(appCode), String(requestId), String(timestamp), sha256(rawBody)].join('\n');
  return crypto.createHmac('sha256', String(secret || '')).update(canonical, 'utf8').digest('hex');
}

/** 入站：优先 X-Peer-Sign（正式头名），兼容 X-Internal-Sign（直连/旧实现） */
function verifyPeer(headers, rawBody) {
  const given = String(headers['x-peer-sign'] || headers['x-internal-sign'] || '').toLowerCase();
  if (!cfg.peerSecret) return { ok: true, skipped: true };
  if (!given) return { ok: false, reason: 'missing_signature' };
  const ts = String(headers['x-timestamp'] || '');
  if (!ts || Math.abs(nowSec() - num(ts, 0)) > 300) return { ok: false, reason: 'timestamp_out_of_window' };
  const expect = peerSign({
    appCode: String(headers['x-app-code'] || cfg.peerAppCode),
    requestId: String(headers['x-request-id'] || ''),
    timestamp: ts,
    rawBody,
    secret: cfg.peerSecret
  });
  if (!gw.safeEqual(given, expect)) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true, skipped: false };
}

/** 入站：网关注入的七可信头 + X-Internal-Sign（证明不是绕过网关直连） */
function verifyGateway(headers) {
  if (!cfg.gatewayEnabled) return { ok: true, skipped: true };
  const identity = gw.parseIdentity(headers);
  const given = String(headers['x-internal-sign'] || '');
  if (!given) return { ok: false, reason: 'direct_access' };
  const ts = num(identity.timestamp, 0);
  if (!ts || Math.abs(nowSec() - ts) > 300) return { ok: false, reason: 'timestamp_out_of_window' };
  if (!cfg.internalSecret) return { ok: false, reason: 'secret_missing' };
  const expect = gw.computeInternalSign(identity, cfg.internalSecret);
  if (!gw.safeEqual(given, expect)) return { ok: false, reason: 'sign_mismatch' };
  return { ok: true, skipped: false, identity };
}

/** 出站：经网关时叠 L2 五头，并返回必须原样发送的字节 */
function signOutbound({ method, pathname, query = '', body, requestId, timestamp }) {
  const ts = String(timestamp || nowSec());
  if (!cfg.gatewayEnabled) return { headers: {}, rawBody: gw.serializeBody(body), timestamp: ts };
  const l2 = gw.prepareL2(cfg.appKey, cfg.appSecret, { method, path: pathname, query, body, timestamp: ts });
  if (!l2.ok) throw new Error('L2 未配置');
  return { headers: l2.headers, rawBody: l2.rawBody, timestamp: ts };
}

function httpJson(method, urlStr, headers, body, timeoutMs = 5000, rawBodyOverride) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    try {
      const u = new URL(urlStr);
      const data = rawBodyOverride !== undefined
        ? (Buffer.isBuffer(rawBodyOverride) ? rawBodyOverride : Buffer.from(String(rawBodyOverride), 'utf8'))
        : (body === undefined || body === null ? null : Buffer.from(JSON.stringify(body), 'utf8'));
      const rq = http.request({
        hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': data.length } : {}, headers || {}),
        timeout: timeoutMs
      }, (rs) => {
        let raw = '';
        rs.setEncoding('utf8');
        rs.on('data', (c) => { raw += c; });
        rs.on('end', () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
          done({ status: rs.statusCode, json, raw });
        });
      });
      rq.on('timeout', () => { rq.destroy(); done({ status: 0, json: null, raw: 'timeout' }); });
      rq.on('error', (e) => done({ status: 0, json: null, raw: e.message }));
      if (data) rq.write(data);
      rq.end();
    } catch (e) { done({ status: 0, json: null, raw: e.message }); }
  });
}

/* ---------------- HTTP 服务骨架 ---------------- */
function readBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { tooLarge = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = raw ? JSON.parse(raw) : {}; } catch { json = null; }
      resolve({ tooLarge, raw, json });
    });
  });
}

function send(res, status, obj, headers) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length }, headers || {}));
  res.end(body);
}

const okBody = (data, message = 'success') => ({ code: 'OK', message, data });
const errBody = (code, message, extra) => Object.assign({ code, message }, extra || {});
const log = (m) => process.stdout.write(`[${cfg.platform}] ${nowIso()} ${m}\n`);

function createServer(handler) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname.replace(/\/$/, '') || '/';
    const started = Date.now();
    res.on('finish', () => log(`${req.method} ${p} ${res.statusCode} ${Date.now() - started}ms`));
    try {
      await handler(req, res, url, p);
    } catch (e) {
      log(`ERROR ${req.method} ${p} ${e.stack || e.message}`);
      send(res, 500, errBody('INTERNAL_ERROR', '平台内部错误'));
    }
  });
}

module.exports = {
  cfg, loadDb, saveDb, DB_FILE,
  nowIso, nowSec, randomId, sha256, str, num,
  peerSign, verifyPeer, verifyGateway, signOutbound, httpJson,
  readBody, send, okBody, errBody, log, createServer
};

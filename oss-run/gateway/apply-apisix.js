#!/usr/bin/env node
'use strict';
/**
 * 把 routes.json 幂等下发到 APISIX Admin API（生产网关接入步骤）
 * ============================================================================
 * 安全约束：
 *   · Admin API 默认只监听 127.0.0.1:9180，必须在网关机上执行（或经 SSH 隧道）；
 *   · GW_ADMIN_KEY 只从环境变量读取，禁止写进命令历史/仓库；
 *   · 默认 dry-run，只有显式 --apply 才发写请求；--delete 需要 --yes 二次确认。
 *
 * 用法：
 *   GW_ADMIN_KEY=xxx node apply-apisix.js --check          # 对比线上路由与本地定义
 *   GW_ADMIN_KEY=xxx node apply-apisix.js --apply          # 幂等下发（PUT，不删除其它路由）
 *   GW_ADMIN_KEY=xxx node apply-apisix.js --delete --yes    # 只删除本 profile 内的路由
 *   node apply-apisix.js --dry-run                         # 不需要 Admin Key，打印将下发的报文
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'routes.json'), 'utf8'));
const ADMIN_BASE = String(process.env.GW_ADMIN_BASE || CONFIG.gateway.adminBase || 'http://127.0.0.1:9180').replace(/\/$/, '');
const ADMIN_KEY = process.env.GW_ADMIN_KEY || '';
const ROUTES_FILE = path.join(__dirname, 'out', 'apisix.routes.json');

const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const CHECK = args.has('--check');
const DELETE = args.has('--delete');
const DRY = args.has('--dry-run') || (!APPLY && !CHECK && !DELETE);

function adminRequest(method, pathname, body) {
  return new Promise((resolve) => {
    const u = new URL(ADMIN_BASE);
    const mod = u.protocol === 'https:' ? https : http;
    const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const rq = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: pathname, method,
      headers: Object.assign({ 'X-API-KEY': ADMIN_KEY }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
      timeout: 8000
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

function loadRoutes() {
  if (!fs.existsSync(ROUTES_FILE)) {
    console.error(`[apply] 缺少 ${ROUTES_FILE}，先执行 node gen-apisix.js`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(ROUTES_FILE, 'utf8')).routes;
}

async function main() {
  const routes = loadRoutes();
  console.log(`[apply] profile=${CONFIG.profile} 路由 ${routes.length} 条，Admin=${ADMIN_BASE}`);

  if (DRY) {
    routes.forEach((r) => {
      console.log(`  - ${r.id.padEnd(26)} ${(r.uri || (r.uris || []).join(',')).padEnd(38)} plugins=${Object.keys(r.plugins).join('+')} upstream=${Object.keys(r.upstream.nodes)[0]}`);
    });
    console.log('[apply] dry-run：未发送任何写请求。加 --apply 执行。');
    return;
  }

  if (!ADMIN_KEY) {
    console.error('[apply] 缺少 GW_ADMIN_KEY（APISIX Admin Key），拒绝执行');
    process.exit(1);
  }

  if (CHECK) {
    const r = await adminRequest('GET', '/apisix/admin/routes');
    if (!r.status || r.status >= 300) {
      console.error(`[apply] 读取线上路由失败：HTTP ${r.status} ${r.raw.slice(0, 200)}`);
      process.exit(1);
    }
    const online = new Set(((r.json && r.json.list) || []).map((x) => (x.value && x.value.id) || (x.value && x.value.name)).filter(Boolean));
    const local = routes.map((x) => x.id);
    const missing = local.filter((id) => !online.has(id));
    const extra = [...online].filter((id) => !local.includes(id));
    console.log(`[apply] 线上 ${online.size} 条 / 本地 ${local.length} 条`);
    console.log(`[apply] 缺失：${missing.length ? missing.join(', ') : '无'}`);
    console.log(`[apply] 线上额外（不属于本清单，不会自动删除）：${extra.length ? extra.slice(0, 10).join(', ') : '无'}`);
    process.exit(missing.length ? 2 : 0);
  }

  if (DELETE) {
    if (!args.has('--yes')) {
      console.error('[apply] --delete 需要同时加 --yes 确认，已中止');
      process.exit(1);
    }
    for (const r of routes) {
      const resp = await adminRequest('DELETE', `/apisix/admin/routes/${encodeURIComponent(r.id)}`);
      console.log(`[apply] DELETE ${r.id} → ${resp.status}`);
    }
    return;
  }

  let failed = 0;
  for (const r of routes) {
    /* PUT 幂等：同 id 覆盖，不触碰其它路由 */
    const resp = await adminRequest('PUT', `/apisix/admin/routes/${encodeURIComponent(r.id)}`, r);
    const okStatus = resp.status === 200 || resp.status === 201;
    console.log(`[apply] PUT ${r.id} → ${resp.status}${okStatus ? '' : ` ${resp.raw.slice(0, 160)}`}`);
    if (!okStatus) failed += 1;
  }
  console.log(`[apply] 完成：成功 ${routes.length - failed}，失败 ${failed}`);
  if (!failed) {
    console.log('[apply] 后续检查：');
    console.log('  1) 网关侧 /etc/jingyuan-gateway/secrets.json 是否含三个 AppKey 的 AppSecret 与三个平台的内部签名密钥；');
    console.log('  2) 用 dev 网关同一套签名算法跑 scripts/verify-three-platform.js（GW_UPSTREAM_* 指向线上）验证路由；');
    console.log('  3) nginx/安全组只放行 80/443，Admin 9180 不得暴露公网。');
  }
  process.exit(failed ? 1 : 0);
}

main();

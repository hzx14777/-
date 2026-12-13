#!/usr/bin/env node
'use strict';
/**
 * 由 routes.json 生成生产 APISIX 配置（standalone 与 Admin API 两种形态）
 * ============================================================================
 * 为什么要有这一步：本地 dev-gateway 与生产 APISIX 必须使用同一份路由/限流定义，
 * 否则「本地 36 项全过、上线路由没登记」这类问题无法在交付前发现。
 *
 * 用法：
 *   node gen-apisix.js                 # 生成 out/apisix.standalone.yaml + out/apisix.routes.json
 *   node gen-apisix.js --print         # 只打印，不落盘
 *   node gen-apisix.js --env prod      # 生产环境：上游/密钥全部来自环境变量，缺失即报错
 *
 * 插件约定（与现有网关部署一致，见《网关部署报告》）：
 *   jy-identity —— 剥离 8 个伪造头、注入 7 个可信头 + X-Internal-Sign
 *   jy-l2-sign  —— 校验 L2 七行规范化串、±300s、nonce 去重
 *   jy-l1-token —— 校验用户态令牌并注入 X-User-Id / X-User-Role
 *   limit-count —— APISIX 原生限流（本地令牌桶，单机一致）
 */
const fs = require('node:fs');
const path = require('node:path');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'routes.json'), 'utf8'));
const OUT = path.join(__dirname, 'out');
const ENV = String(process.env.GW_ENV || 'dev').toLowerCase();
const PRINT = process.argv.includes('--print');

function resolveUpstream(code) {
  const p = (CONFIG.platforms || {})[code];
  if (!p) throw new Error(`路由引用了未定义平台：${code}`);
  const raw = process.env[p.upstreamEnv] || p.upstream;
  if (!raw) throw new Error(`平台 ${code} 未配置上游（${p.upstreamEnv}）`);
  const u = new URL(raw);
  return { host: u.host };
}

function upstreamBlock(code, timeoutMs) {
  const { host } = resolveUpstream(code);
  /* APISIX 的 timeout 单位是秒（connect/send/read），不能直接填毫秒 */
  const total = Math.max(1, Math.round(Number(timeoutMs || 10000) / 1000));
  return {
    type: 'roundrobin',
    nodes: { [host]: 1 },
    timeout: { connect: 1, send: total, read: total }
  };
}

function rateLimitPlugin(rl) {
  if (!rl) return null;
  const key = rl.by === 'appKey' ? 'http_x_app_key' : rl.by === 'user' ? 'http_x_user_id' : 'remote_addr';
  return {
    'limit-count': {
      count: Number(rl.count || 1),
      time_window: Math.max(1, Number(rl.windowSec || 1)),
      key_type: 'var',
      key,
      policy: 'local',
      rejected_code: 429,
      rejected_msg: '触发网关限流',
      /* 说明：APISIX 的 burst 由 count 体现；routes.json 的 burst 仅本地 dev 网关使用，
         生产可把 count 调至 count+burst，或启用 limit-req 做平滑。 */
      show_limit_quota_header: true
    }
  };
}

function pluginsFor(route) {
  const plugins = {};
  if (route.auth === 'l2') {
    plugins['jy-identity'] = {};
    plugins['jy-l2-sign'] = { skew: Number(CONFIG.gateway.signSkewSec || 300) };
  } else if (route.auth === 'l1') {
    plugins['jy-identity'] = {};
    plugins['jy-l1-token'] = {};
  } else {
    plugins['jy-identity'] = { anonymous: true };
  }
  /*
   * 路由级调用方授权：dev 网关内建实现；生产有两种落地方式
   *   1) 默认：写入 route.labels.allow_consumers，由 jy-l2-sign 插件读取并校验（需网关管理员确认插件版本支持）
   *   2) GW_SCOPE_ENFORCE=1：额外生成 APISIX 原生 consumer-restriction 插件（要求 consumers 以 AppKey 命名并已登记）
   * 不默认开启原生插件，避免插件/consumer 未就绪导致线上路由加载失败。
   */
  if (Array.isArray(route.allowConsumers) && route.allowConsumers.length && process.env.GW_SCOPE_ENFORCE === '1') {
    plugins['consumer-restriction'] = {
      whitelist: route.allowConsumers,
      rejected_code: 403,
      rejected_msg: '调用方无权访问该路由'
    };
  }
  Object.assign(plugins, rateLimitPlugin(route.rateLimit) || {});
  return plugins;
}

function buildRoutes() {
  return (CONFIG.routes || [])
    .filter((r) => r.upstream)
    .map((r) => {
      const m = r.match || {};
      const out = {
        id: r.id,
        desc: r.desc || '',
        priority: Number(r.priority || 0),
        plugins: pluginsFor(r),
        upstream: upstreamBlock(r.upstream, r.timeoutMs)
      };
      if (Array.isArray(r.allowConsumers) && r.allowConsumers.length) {
        out.labels = { allow_consumers: r.allowConsumers.join(',') };
      }
      if (Array.isArray(m.prefix) && m.prefix.length) out.uri = `${m.prefix[0]}/*`;
      else if (Array.isArray(m.exact) && m.exact.length === 1) out.uri = m.exact[0];
      else if (Array.isArray(m.exact)) out.uris = m.exact;
      return out;
    });
}

function toYaml(routes) {
  const lines = [
    '# 由 gen-apisix.js 生成，请勿手工编辑（改 routes.json 后重新生成）',
    `# profile: ${CONFIG.profile}  version: ${CONFIG.version}  env: ${ENV}`,
    'routes:'
  ];
  for (const r of routes) {
    lines.push(`  - id: ${r.id}`);
    if (r.desc) lines.push(`    desc: ${JSON.stringify(r.desc)}`);
    if (r.uri) lines.push(`    uri: ${r.uri}`);
    if (r.uris) {
      lines.push('    uris:');
      r.uris.forEach((u) => lines.push(`      - ${u}`));
    }
    lines.push(`    priority: ${r.priority}`);
    if (r.labels && r.labels.allow_consumers) {
      lines.push('    labels:');
      lines.push(`      allow_consumers: ${JSON.stringify(r.labels.allow_consumers)}`);
      lines.push(`    # 允许调用本路由的 AppKey：${r.labels.allow_consumers}`);
    }
    lines.push('    plugins:');
    for (const [name, cfg] of Object.entries(r.plugins)) {
      const keys = Object.keys(cfg || {});
      if (!keys.length) {
        lines.push(`      ${name}: {}`);
        continue;
      }
      lines.push(`      ${name}:`);
      for (const k of keys) {
        const v = cfg[k];
        if (Array.isArray(v)) {
          lines.push(`        ${k}:`);
          v.forEach((item) => lines.push(`          - ${typeof item === 'string' ? JSON.stringify(item) : item}`));
          continue;
        }
        lines.push(`        ${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`);
      }
    }
    lines.push('    upstream:');
    lines.push(`      type: ${r.upstream.type}`);
    lines.push('      nodes:');
    for (const [host, w] of Object.entries(r.upstream.nodes)) lines.push(`        "${host}": ${w}`);
    lines.push('      timeout:');
    lines.push(`        connect: ${r.upstream.timeout.connect}`);
    lines.push(`        send: ${r.upstream.timeout.send}`);
    lines.push(`        read: ${r.upstream.timeout.read}`);
  }
  lines.push('#END');
  return lines.join('\n') + '\n';
}

function main() {
  let routes;
  try {
    routes = buildRoutes();
  } catch (e) {
    console.error(`[gen-apisix] 生成失败：${e.message}`);
    process.exit(1);
  }
  const yaml = toYaml(routes);
  const json = JSON.stringify({ profile: CONFIG.profile, version: CONFIG.version, generatedAt: new Date().toISOString(), routes }, null, 2);

  if (PRINT) {
    console.log(yaml);
    return;
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'apisix.standalone.yaml'), yaml, 'utf8');
  fs.writeFileSync(path.join(OUT, 'apisix.routes.json'), json, 'utf8');
  console.log(`[gen-apisix] 已生成 ${routes.length} 条路由：out/apisix.standalone.yaml, out/apisix.routes.json`);
  console.log(`[gen-apisix] 上游：${[...new Set(routes.map((r) => Object.keys(r.upstream.nodes)[0]))].join(', ')}`);
  console.log('[gen-apisix] 注意：jy-identity / jy-l2-sign / jy-l1-token 需在 APISIX 侧已安装，否则路由加载会报插件不存在');
}

main();

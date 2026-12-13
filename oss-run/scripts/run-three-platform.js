#!/usr/bin/env node
'use strict';
/**
 * 本地一键起「三平台 + 网关」联调栈
 * ============================================================================
 * 启动顺序：网关 → 自学平台 → 实训平台 → 考试平台（严格网关模式）
 * 数据目录：oss-run/runtime-three/{gateway,learning,training,exam}
 *          删除该目录即恢复到种子数据（考试平台重新 seed）。
 *
 * 用法：
 *   node oss-run/scripts/run-three-platform.js
 *   V3_EXAM_PORT=8080 node oss-run/scripts/run-three-platform.js
 *
 * 起来之后：
 *   考试平台   http://127.0.0.1:18080/yj/login      （admin / 123456）
 *   网关       http://127.0.0.1:18088/__gw/health
 *   自学平台   http://127.0.0.1:18101/admin/state
 *   实训平台   http://127.0.0.1:18102/admin/state
 * 演示联动：
 *   1) curl -X POST 127.0.0.1:18101/admin/progress -d '{"userId":"u_stu1","courseId":"course_2","progress":100}'
 *      → 自学平台产生 course.completed，经网关投递到考试平台，回执自动回传
 *   2) 登录考试平台管理端 → 集成管理 → 推送成绩，或在管理端调用
 *      POST /api/v1/admin/integration/training/push {"limit":50}
 *      → 成绩经网关推送到实训平台，实训平台回执并自动申领准入资格
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.V3_DATA_DIR || path.join(ROOT, 'runtime-three');
const PORT = {
  gw: Number(process.env.V3_GW_PORT || 18088),
  exam: Number(process.env.V3_EXAM_PORT || 18080),
  learning: Number(process.env.V3_LEARNING_PORT || 18101),
  training: Number(process.env.V3_TRAINING_PORT || 18102)
};
const BASE = {
  gw: `http://127.0.0.1:${PORT.gw}`,
  exam: `http://127.0.0.1:${PORT.exam}`,
  learning: `http://127.0.0.1:${PORT.learning}`,
  training: `http://127.0.0.1:${PORT.training}`
};
const SECRET = {
  peer: process.env.V3_PEER_SECRET || 'peer-demo-secret',
  examInternal: process.env.GW_SIGN_SECRET_EXAM || 'dev-exam-internal-secret',
  learningInternal: process.env.GW_SIGN_SECRET_LEARNING || 'dev-learning-internal-secret',
  trainingInternal: process.env.GW_SIGN_SECRET_TRAINING || 'dev-training-internal-secret',
  examApp: process.env.GW_APP_SECRET_EXAM || 'dev-exam-app-secret',
  learningApp: process.env.GW_APP_SECRET_LEARNING || 'dev-learning-app-secret',
  trainingApp: process.env.GW_APP_SECRET_TRAINING || 'dev-training-app-secret',
  token: process.env.GW_TOKEN_SECRET || 'dev-gateway-token-secret'
};

for (const k of ['gateway', 'learning', 'training', 'exam']) fs.mkdirSync(path.join(DATA, k), { recursive: true });

const procs = [];
function start(name, script, env) {
  const log = path.join(DATA, `${name}.log`);
  const out = fs.openSync(log, 'a');
  const child = spawn(process.execPath, [script], { env: Object.assign({}, process.env, env), stdio: ['ignore', out, out] });
  child.__name = name;
  child.__log = log;
  procs.push(child);
  console.log(`[start] ${name.padEnd(9)} pid=${child.pid} log=${path.relative(ROOT, log)}`);
  return child;
}

start('gateway', path.join(ROOT, 'gateway', 'dev-gateway.js'), {
  GW_PORT: String(PORT.gw), GW_HOST: '127.0.0.1', GW_ENV: process.env.GW_ENV || 'dev',
  GW_UPSTREAM_EXAM: BASE.exam, GW_UPSTREAM_LEARNING: BASE.learning, GW_UPSTREAM_TRAINING: BASE.training,
  GW_APP_SECRET_EXAM: SECRET.examApp, GW_APP_SECRET_LEARNING: SECRET.learningApp, GW_APP_SECRET_TRAINING: SECRET.trainingApp,
  GW_SIGN_SECRET_EXAM: SECRET.examInternal, GW_SIGN_SECRET_LEARNING: SECRET.learningInternal, GW_SIGN_SECRET_TRAINING: SECRET.trainingInternal,
  GW_TOKEN_SECRET: SECRET.token
});

start('learning', path.join(ROOT, 'peer-sim', 'learning-platform.js'), {
  PORT: String(PORT.learning), PLATFORM: 'learning', DATA_DIR: path.join(DATA, 'learning'),
  PEER_SECRET: SECRET.peer, PEER_APP_CODE: 'exam',
  GATEWAY_ENABLED: '1', GATEWAY_BASE: BASE.gw,
  GW_INTERNAL_SECRET: SECRET.learningInternal,
  GW_APP_KEY: 'jy-learning-svc', GW_APP_SECRET: SECRET.learningApp
});

start('training', path.join(ROOT, 'peer-sim', 'training-platform.js'), {
  PORT: String(PORT.training), PLATFORM: 'training', DATA_DIR: path.join(DATA, 'training'),
  PEER_SECRET: SECRET.peer,
  GATEWAY_ENABLED: '1', GATEWAY_BASE: BASE.gw,
  GW_INTERNAL_SECRET: SECRET.trainingInternal,
  GW_APP_KEY: 'jy-training-svc', GW_APP_SECRET: SECRET.trainingApp
});

start('exam', path.join(ROOT, 'yj-bff', 'server.js'), {
  YJ_PORT: String(PORT.exam), YJ_HOST: '0.0.0.0', YJ_DATA_DIR: path.join(DATA, 'exam'),
  YJ_SESSION_SECRET: process.env.YJ_SESSION_SECRET || 'local-three-platform-session',
  YJ_JIT_ENABLED: '0', YJ_GOOGLE_ENABLED: '0',
  YJ_GATEWAY_PUBLIC_BASE: BASE.gw,
  YJ_GATEWAY_VERIFY_SIGN: '1',
  YJ_GATEWAY_SIGN_SECRET: SECRET.examInternal,
  YJ_GATEWAY_APP_KEY: 'jy-exam-svc',
  YJ_GATEWAY_APP_SECRET: SECRET.examApp,
  YJ_LEARNING_PEER_ENABLED: '1',
  YJ_LEARNING_PEER_MODE: 'enforce',
  YJ_LEARNING_PEER_SIGN_SECRET: SECRET.peer,
  YJ_LEARNING_PEER_AUTO_RECEIPT: '1',
  YJ_LEARNING_RECONCILE: '0',
  YJ_TRAINING_ENABLED: '1',
  YJ_TRAINING_USE_GATEWAY: '1',
  YJ_TRAINING_SIGN_SECRET: SECRET.peer,
  YJ_TRAINING_APP_KEY: 'jy-exam-svc',
  YJ_TRAINING_APP_SECRET: SECRET.examApp,
  YJ_TRAINING_AUTO_PUSH: '1',
  YJ_TRAINING_RETRY_DELAYS: '800,1500',
  YJ_TRAINING_MAX_ATTEMPTS: '3',
  YJ_TRAINING_QUEUE_INTERVAL_MS: '600000'
});

console.log(`
三平台联调栈已启动（严格网关模式）
  网关      ${BASE.gw}/__gw/health
  考试平台  ${BASE.exam}/yj/login        管理员 admin / 123456
  自学平台  ${BASE.learning}/admin/state
  实训平台  ${BASE.training}/admin/state
数据目录 ${DATA}
Ctrl+C 停止全部进程
`);

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  console.log('\n[stop] 正在停止...');
  procs.forEach((p) => { try { p.kill(); } catch { /* ignore */ } });
  setTimeout(() => process.exit(0), 400);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
procs.forEach((p) => p.on('exit', (code) => {
  if (!stopping && code) console.log(`[exit] ${p.__name} 退出 code=${code}，日志：${p.__log}`);
}));

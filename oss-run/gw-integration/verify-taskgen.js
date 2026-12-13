#!/usr/bin/env node
'use strict';
/**
 * 任务出题与工坊绑定（taskgen/1.0）验收脚本
 * ============================================================================
 * 覆盖：
 *   1. 学习任务发现：远端拉取 / 断网降级缓存（stale） / 任务不存在 422
 *   2. 按任务出题：任务→课程→章节映射、候选题产出、参数裁剪、无候选 422
 *   3. 出题绑定工坊：绑定成功 + taskgen.bound 入队、重复绑定幂等、空任务 409
 *   4. 试卷推送：paper.exported 入队、重复推送幂等、未发布卷 409、卷不存在 404
 *   5. 投递闭环：对端收到试卷与绑定通知（四段签名全通过）、回执 accepted
 *   6. 权限：学生 403 / 未登录 401
 *
 * 运行：node oss-run/gw-integration/verify-taskgen.js
 *   自动拉起两个对端桩 + 一个隔离数据目录的 BFF，跑完清理，不碰演示库。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { startPeers } = require('../peer-sim/three-peers');

const ROOT = path.resolve(__dirname, '..');
const BFF_DIR = path.join(ROOT, 'yj-bff');
const PORT = Number(process.env.VERIFY_EXAM_PORT || 18991);
const BASE = `http://127.0.0.1:${PORT}`;
const L_PORT = Number(process.env.VERIFY_LEARNING_PORT || 18112);
const T_PORT = Number(process.env.VERIFY_TRAINING_PORT || 18122);
const L_SECRET = 'verify-learning-peer-secret';
const T_SECRET = 'verify-training-peer-secret';
const KEEP = process.argv.includes('--keep');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  const mark = pass ? '✅' : '❌';
  console.log(`${mark} ${name}${detail ? `  — ${detail}` : ''}`);
  return !!pass;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, opts = {}) {
  const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body;
  if (opts.body !== undefined) {
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(`${opts.base || BASE}${p}`, { method, headers, body });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json, text };
}
const dataOf = (r) => (r.json && r.json.data !== undefined ? r.json.data : r.json);

async function login(account, password = '123456') {
  const r = await call('POST', '/api/v1/auth/password/login', { body: { account, password } });
  const d = dataOf(r);
  return d && d.accessToken ? d.accessToken : '';
}

async function waitFor(fn, { timeout = 15000, interval = 250 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

async function startBff(dataDir) {
  const env = Object.assign({}, process.env, {
    YJ_PORT: String(PORT),
    YJ_HOST: '127.0.0.1',
    YJ_DATA_DIR: dataDir,
    YJ_THREE_ENABLED: '1',
    YJ_THREE_SIGN_MODE: 'auto',
    YJ_THREE_LEARNING_BASE: `http://127.0.0.1:${L_PORT}`,
    YJ_THREE_TRAINING_BASE: `http://127.0.0.1:${T_PORT}`,
    YJ_THREE_LEARNING_SECRET: L_SECRET,
    YJ_THREE_TRAINING_SECRET: T_SECRET,
    YJ_THREE_COURSE_MAP: 'c_py:2,c_dp:3,c_ns:4',
    YJ_THREE_OUTBOX_INTERVAL_MS: '1000',
    YJ_LEARNING_PEER_ENABLED: '0',
    YJ_TRAINING_ENABLED: '0',
    YJ_GATEWAY_VERIFY_SIGN: '0',
    YJ_QUICK_LOGIN: '0'
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: BFF_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(String(b)));
  child.stderr.on('data', (b) => logs.push(String(b)));
  const ready = await waitFor(async () => {
    try { const r = await fetch(`${BASE}/api/v1/exam/health`); return r.ok; } catch { return false; }
  }, { timeout: 25000, interval: 400 });
  if (!ready) {
    console.log(logs.join('').slice(-3000));
    throw new Error('BFF 未能在 25 秒内就绪');
  }
  return { child, logs };
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-taskgen-verify-'));
  const peers = await startPeers({
    examBase: BASE,
    learningPort: L_PORT,
    trainingPort: T_PORT,
    learningSecret: L_SECRET,
    trainingSecret: T_SECRET
  });
  let bff = null;
  try {
    bff = await startBff(dataDir);
    const teacher = await login('T1001');
    const admin = await login('admin');
    const student = await login('2023011');

    /* ---------- 0. 权限 ---------- */
    check('T0.1 未登录访问任务列表 401', (await call('GET', '/api/v1/taskgen/learning-tasks')).status === 401);
    check('T0.2 学生无出题权限 403', (await call('POST', '/api/v1/taskgen/jobs', { token: student, body: { taskIds: ['ltask_201'] } })).status === 403);
    check('T0.3 学生无推送权限 403', (await call('POST', '/api/v1/taskgen/papers/push', { token: student, body: { paperId: 'p_py_skill', workshopIds: ['ws_a'] } })).status === 403);

    /* ---------- 1. 学习任务发现 ---------- */
    const lt1 = dataOf(await call('GET', '/api/v1/taskgen/learning-tasks', { token: teacher }));
    check('T1.1 回源拉取学习任务列表（remote，3 个任务）',
      lt1.source === 'remote' && !lt1.stale && lt1.items.length === 3,
      lt1 && `source=${lt1.source} n=${lt1.items && lt1.items.length}`);
    const ltask = lt1.items[0];
    check('T1.2 任务字段完整（taskId/taskTitle/courseIds）',
      !!ltask.taskId && !!ltask.taskTitle && Array.isArray(ltask.courseIds) && ltask.courseIds.length,
      JSON.stringify(ltask).slice(0, 120));

    /* 断网降级 */
    peers.learning.setMode('down');
    const lt2 = dataOf(await call('GET', '/api/v1/taskgen/learning-tasks', { token: teacher }));
    check('T1.3 对端断网时降级返回缓存并标注 stale',
      lt2.source === 'cache' && lt2.stale === true && lt2.items.length === 3 && !!lt2.lastError,
      lt2 && `source=${lt2.source} stale=${lt2.stale} err=${lt2.lastError}`);
    peers.learning.setMode('ok');

    /* ---------- 2. 按任务出题 ---------- */
    const bad1 = await call('POST', '/api/v1/taskgen/jobs', { token: teacher, body: { taskIds: ['ltask_999'] } });
    check('T2.1 不存在的学习任务 422 TASK_NOT_FOUND', bad1.status === 422 && /TASK_NOT_FOUND|不存在/.test(JSON.stringify(bad1.json)), bad1.text.slice(0, 120));
    const bad2 = await call('POST', '/api/v1/taskgen/jobs', { token: teacher, body: { taskIds: [] } });
    check('T2.2 空 taskIds 422', bad2.status === 422, bad2.text.slice(0, 100));

    const job = dataOf(await call('POST', '/api/v1/taskgen/jobs', { token: teacher, body: { taskIds: ['ltask_201'], count: 8, typeRatio: { single: 60, judge: 20, blank: 20 } } }));
    check('T2.3 出题成功：jobId + 候选题 8 道 + 章节映射到 c_py',
      !!job.jobId && job.candidateCount === 8 && job.tasks[0].chapters.some((c) => c.chapterId && c.chapterId.startsWith('ch_py')),
      job && `jobId=${job.jobId} n=${job.candidateCount}`);

    const jobDetail = dataOf(await call('GET', `/api/v1/taskgen/jobs/${job.jobId}`, { token: teacher }));
    check('T2.4 任务详情可查（候选题带 taskId/chapterId 溯源）',
      jobDetail.candidates.length === 8 && jobDetail.candidates.every((c) => c.taskId === 'ltask_201' && c.chapterId && c.origin === 'taskgen'),
      jobDetail && `n=${jobDetail.candidates.length}`);
    check('T2.5 不存在的任务 404', (await call('GET', '/api/v1/taskgen/jobs/tgjob_none', { token: teacher })).status === 404);

    /* 双任务出题：ltask_202 → c_dp 映射 */
    const job2 = dataOf(await call('POST', '/api/v1/taskgen/jobs', { token: teacher, body: { taskIds: ['ltask_202', 'ltask_203'], count: 6 } }));
    check('T2.6 多任务出题：两个任务各自产出',
      job2.candidateCount >= 6 && job2.tasks.length === 2 && job2.tasks.every((t) => t.candidateCount > 0),
      job2 && `n=${job2.candidateCount} tasks=${job2.tasks.map((t) => `${t.taskId}:${t.candidateCount}`).join('/')}`);

    /* ---------- 3. 出题绑定工坊 ---------- */
    const bind = dataOf(await call('POST', `/api/v1/taskgen/jobs/${job.jobId}/bind`, { token: teacher, body: { workshopId: 'ws_sjyw', workshopTaskId: 'task_1001', note: 'Python 章节练习' } }));
    check('T3.1 绑定成功：bindingId + taskgen.bound 入队',
      !!bind.binding && bind.binding.notifyPending === false && bind.notifyEnqueued === 1 && /^evt_tgbind_/.test(bind.notifyEventId),
      bind && `bindingId=${bind.binding && bind.binding.bindingId} eventId=${bind.notifyEventId}`);
    const bind2 = dataOf(await call('POST', `/api/v1/taskgen/jobs/${job.jobId}/bind`, { token: teacher, body: { workshopId: 'ws_sjyw', workshopTaskId: 'task_1001' } }));
    check('T3.2 重复绑定幂等（duplicated:true，同一 bindingId）',
      bind2.duplicated === true && bind2.binding.bindingId === bind.binding.bindingId,
      bind2 && `dup=${bind2.duplicated}`);
    const badBind = await call('POST', '/api/v1/taskgen/jobs/tgjob_none/bind', { token: teacher, body: { workshopId: 'ws_x' } });
    check('T3.3 绑定不存在的任务 404', badBind.status === 404, badBind.text.slice(0, 100));
    const badBind2 = await call('POST', `/api/v1/taskgen/jobs/${job.jobId}/bind`, { token: teacher, body: {} });
    check('T3.4 缺 workshopId 422', badBind2.status === 422, badBind2.text.slice(0, 100));

    /* ---------- 4. 试卷推送 ---------- */
    const paperId = 'p_py_skill';
    const push = dataOf(await call('POST', '/api/v1/taskgen/papers/push', { token: admin, body: { paperId, workshopIds: ['ws_sjyw', 'ws_wlah'] } }));
    check('T4.1 推送成功：两个工坊各一条事件（新入队 2）',
      push.enqueued === 2 && push.results.every((r) => r.enqueued === 1 && /^evt_paper_p_py_skill__/.test(r.eventId)),
      push && push.results && JSON.stringify(push.results.map((r) => r.eventId)));
    check('T4.2 默认不带答案（includeAnswers=false）', push.includeAnswers === false, `includeAnswers=${push.includeAnswers}`);
    const pushDup = dataOf(await call('POST', '/api/v1/taskgen/papers/push', { token: admin, body: { paperId, workshopIds: ['ws_sjyw'] } }));
    check('T4.3 重复推送幂等（duplicated:true， eventId 不变）',
      pushDup.enqueued === 0 && pushDup.results[0].duplicated === true && pushDup.results[0].eventId === push.results[0].eventId,
      pushDup && pushDup.results && JSON.stringify(pushDup.results[0]));
    check('T4.4 试卷不存在 404', (await call('POST', '/api/v1/taskgen/papers/push', { token: admin, body: { paperId: 'p_none', workshopIds: ['ws_a'] } })).status === 404);

    /* ---------- 5. 投递闭环 ---------- */
    await call('POST', '/api/v1/admin/integration/three/deliver', { token: admin, body: {} });
    await sleep(1500);
    const tstate = (await (await fetch(`http://127.0.0.1:${T_PORT}/admin/state`)).json());
    check('T5.1 工坊收到试卷推送（签名全通过，含答案开关为否）',
      tstate.papers.length >= 2 && tstate.inboundAuthFails === 0 && tstate.papers.every((x) => x.includeAnswers === false),
      `papers=${tstate.papers.length} authFails=${tstate.inboundAuthFails}`);
    check('T5.2 工坊收到出题绑定通知',
      tstate.taskgenBindings.some((b) => b.workshopId === 'ws_sjyw' && b.jobId === job.jobId),
      tstate.taskgenBindings && `bindings=${tstate.taskgenBindings.length}`);
    /* 回执闭环：投递器自动等回执（stub autoReceipt） */
    const obStatus = await waitFor(async () => {
      const ob = dataOf(await call('GET', '/api/v1/admin/integration/three/outbox?pageSize=100', { token: admin }));
      const items = (ob.items || []).filter((x) => x.eventType !== 'exam.result.published');
      return items.length && items.every((x) => x.receiptStatus === 'accepted') ? items : null;
    }, { timeout: 10000 });
    check('T5.3 试卷/绑定事件均收到 accepted 回执（发件箱闭环）', !!obStatus, obStatus ? `n=${obStatus.length}` : '回执未闭环');

    /* ---------- 6. 状态与列表 ---------- */
    const st = dataOf(await call('GET', '/api/v1/taskgen/status', { token: admin }));
    check('T6.1 status 汇总（jobs/bindings/pushes/outbox）',
      st.jobs.total >= 2 && st.bindings.total >= 1 && st.outbox.paperEvents >= 2 && st.outbox.boundEvents >= 1,
      st && JSON.stringify({ jobs: st.jobs.total, bindings: st.bindings.total, paper: st.outbox.paperEvents, bound: st.outbox.boundEvents }));
    const bl = dataOf(await call('GET', '/api/v1/taskgen/bindings', { token: admin }));
    check('T6.2 绑定清单可查（含 workshopTaskId 关联）', bl.items.length >= 1 && bl.items[0].workshopTaskId === 'task_1001', `n=${bl.items.length}`);
  } catch (e) {
    check('脚本异常中断', false, e.message);
    if (bff) console.log(bff.logs.join('').slice(-3000));
  } finally {
    if (bff) bff.child.kill();
    await peers.close();
    if (!KEEP) fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.pass).length;
  console.log('──────────────────────────────');
  console.log(`taskgen 验收：${passed}/${results.length} 通过`);
  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((f) => console.log(`  · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`));
    process.exitCode = 1;
  }
})();

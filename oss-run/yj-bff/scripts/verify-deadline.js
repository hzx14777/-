'use strict';
/**
 * 考试截止时间强制生效 专项验收脚本（P0-1 / F-04）
 *
 * 覆盖：
 * 1) 到达/超过截止时间后 PATCH /attempts/:id/answers 一律拒绝（409 DEADLINE_EXCEEDED），不写入迟到答案；
 * 2) 超过截止时间后 POST /attempts/:id/submit 仍可完成交卷，但忽略随交卷提交的迟到答案，只按截止前已保存答案判分；
 * 3) 随事件上报（POST /attempts/:id/events）携带的迟到答案同样不写入；
 * 4) 有效截止时间 = min(答卷 deadlineAt, 场次 exam.endAt)，开考返回的 deadlineAt 不得晚于场次截止；
 * 5) 后台巡检自动交卷：超时未主动请求的答卷由服务端自动提交并锁定（submitCause=deadline_auto）；
 * 6) 截止前正常保存/交卷不受影响。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-deadline.js
 * 零外部依赖：临时数据目录 + 临时端口，不碰仓库 data/ 与演示库。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const TEST_PASS = 'Qz7#Lk2@Vp9!Rw4$';
const ADMIN_PASS = 'Hm4$Tb8!Nc3@Yx6%';
process.env.YJ_TEST_PASSWORD = TEST_PASS;
process.env.YJ_ADMIN_PASSWORD = ADMIN_PASS;
const seed = require(path.join(BFF_DIR, 'seed.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n        ') : e}`);
  }
}

function iso8(v) {
  const dt = new Date(new Date(v).getTime() + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}T${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}+08:00`;
}

function buildDb() {
  const db = JSON.parse(JSON.stringify(seed.build()));
  const now = Date.now();
  db.exams.forEach((e) => {
    if (e.status === 'published') {
      e.startAt = iso8(now - 3600 * 1000);
      e.endAt = iso8(now + 4 * 3600 * 1000);
    }
    if (!e.publishPolicy) e.publishPolicy = 'at_end';
    if (!e.scorePublishStatus) e.scorePublishStatus = 'published';
    if (!e.scoresPublishedAt) e.scoresPublishedAt = new Date(now - 1000).toISOString();
    delete e.learningPolicy;
  });
  const byId = Object.fromEntries(db.exams.map((e) => [e.id, e]));
  /* 场次截止提前到来：考试时长 60 分钟，但场次 6 秒后截止（验证 min(deadlineAt, endAt)） */
  byId.e_dp_admission.duration = 60;
  byId.e_dp_admission.endAt = iso8(now + 6000);
  /* 短时长考试：0.08 分钟 = 4.8 秒，用于验证截止后拒写、迟到答案忽略、截止前答案保留 */
  byId.e_py_skill.duration = 0.08;
  byId.e_py_skill.endAt = iso8(now + 4 * 3600 * 1000);
  /* 巡检自动交卷：0.05 分钟 = 3 秒 */
  byId.e_ns_skill.duration = 0.05;
  byId.e_ns_skill.endAt = iso8(now + 4 * 3600 * 1000);
  return db;
}

async function boot({ port, dataDir, extraEnv = {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(buildDb(), null, 2));
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.join(BFF_DIR, '..'),
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_AI_GRADING_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '1',
      YJ_DEADLINE_SWEEP_MS: '300',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* waiting */ }
    await sleep(200);
  }
  if (!ready) { child.kill(); throw new Error(`服务启动超时：${logs.join('').slice(-500)}`); }
  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text };
  }
  async function login(account) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password: TEST_PASS } });
    const token = r.json && r.json.data && r.json.data.accessToken;
    assert.ok(token, `登录失败 ${account}: ${r.text.slice(0, 160)}`);
    return token;
  }
  return { child, req, login, dataDir, logs, stop: async () => { child.kill(); await sleep(150); } };
}

async function startAttempt(req, token, examId) {
  const r = await req('POST', `/api/v1/exams/${examId}/attempts`, { token, body: {} });
  assert.equal(r.json && r.json.code, 'OK', `开考失败：${r.text.slice(0, 200)}`);
  return r.json.data;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-deadline-verify-'));
  const srv = await boot({ port: 18101, dataDir: path.join(tmp, 'data') });
  const { req } = srv;
  try {
    const S1 = await srv.login('2023011');
    const S2 = await srv.login('2023012');
    const S3 = await srv.login('2023013');

    await test('场次截止先到：开考 deadlineAt 取 min(时长截止, exam.endAt)，超时后保存答案被拒绝并自动交卷', async () => {
      const before = Date.now();
      const st = await startAttempt(req, S1, 'e_dp_admission');
      assert.equal(st.resumed, false);
      const dl = new Date(st.deadlineAt).getTime();
      assert.ok(dl <= before + 9000, `deadlineAt 应被场次截止截断（而不是 60 分钟后），实际 ${st.deadlineAt}`);
      const att0 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S1 })).json.data;
      const qid = att0.questions[0].qid;
      /* 截止前保存成功 */
      const p1 = await req('PATCH', `/api/v1/attempts/${st.attemptId}/answers`, { token: S1, body: { answers: { [qid]: 'A' } } });
      assert.equal(p1.json.code, 'OK', `截止前保存应成功：${p1.text.slice(0, 160)}`);
      await sleep(Math.max(0, dl - Date.now()) + 250);
      /* 超时后保存被拒绝，且带迟到答案也不写入 */
      const p2 = await req('PATCH', `/api/v1/attempts/${st.attemptId}/answers`, { token: S1, body: { answers: { [qid]: 'B' } } });
      assert.equal(p2.status, 409, `超时保存应返回 409：${p2.text.slice(0, 200)}`);
      assert.equal(p2.json.code, 'DEADLINE_EXCEEDED');
      const att1 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S1 })).json.data;
      assert.notEqual(att1.status, 'answering', '超时后答卷应已自动交卷锁定');
      assert.equal(att1.submitCause, 'deadline_auto');
      assert.equal(att1.autoSubmitted, true);
      assert.equal(att1.answers[qid], 'A', '迟到答案 B 不得写入');
      assert.equal(att1.remainSeconds, 0);
    });

    await test('截止前答案保留：超时后事件/交卷携带的迟到答案均被忽略，只按已保存答案判分', async () => {
      const st = await startAttempt(req, S2, 'e_py_skill');
      const att0 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S2 })).json.data;
      const q = att0.questions.find((x) => x.type === 'essay') || att0.questions[0];
      const qid = q.qid;
      const savedValue = q.type === 'essay' ? '截止前已保存的作答' : 'A';
      const p1 = await req('PATCH', `/api/v1/attempts/${st.attemptId}/answers`, { token: S2, body: { answers: { [qid]: savedValue } } });
      assert.equal(p1.json.code, 'OK', '截止前保存应成功');
      const dl = new Date(att0.deadlineAt).getTime();
      await sleep(Math.max(0, dl - Date.now()) + 300);
      /* 1) 事件携带迟到答案：不写入 */
      const ev = await req('POST', `/api/v1/attempts/${st.attemptId}/events`, {
        token: S2,
        body: { events: [{ type: 'heartbeat' }], answers: { [qid]: '事件里的迟到答案' } }
      });
      assert.equal(ev.json && ev.json.code, 'OK', `事件上报应正常处理：${ev.text.slice(0, 200)}`);
      /* 2) 交卷时携带迟到答案：交卷成功但答案被忽略 */
      const sub = await req('POST', `/api/v1/attempts/${st.attemptId}/submit`, { token: S2, body: { answers: { [qid]: '交卷里的迟到答案' } } });
      assert.equal(sub.json && sub.json.code, 'OK', `超时交卷应允许完成：${sub.text.slice(0, 200)}`);
      assert.equal(sub.json.data.deadlineExpired, true);
      assert.equal(sub.json.data.autoSubmitted, true);
      const att1 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S2 })).json.data;
      assert.equal(att1.answers[qid], savedValue, '截止前保存的答案必须保留，迟到答案不得覆盖');
      /* 3) 交卷后再保存：拒绝 */
      const p2 = await req('PATCH', `/api/v1/attempts/${st.attemptId}/answers`, { token: S2, body: { answers: { [qid]: '交卷后再改' } } });
      assert.equal(p2.status, 409);
      assert.equal(p2.json.code, 'DEADLINE_EXCEEDED');
    });

    await test('后台巡检自动交卷：超时未发请求的答卷由服务端自动提交并锁定', async () => {
      const st = await startAttempt(req, S3, 'e_ns_skill');
      const att0 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S3 })).json.data;
      const qid = att0.questions[0].qid;
      await req('PATCH', `/api/v1/attempts/${st.attemptId}/answers`, { token: S3, body: { answers: { [qid]: 'A' } } });
      const dl = new Date(att0.deadlineAt).getTime();
      await sleep(Math.max(0, dl - Date.now()) + 1000);
      /* 直接读落盘文件验证（不经过 GET 触发懒交卷），巡检间隔 300ms + save 防抖 300ms */
      await sleep(500);
      const disk = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'db.json'), 'utf8'));
      const att = disk.attempts.find((x) => x.id === st.attemptId);
      assert.ok(att, '答卷应已落盘');
      assert.notEqual(att.status, 'answering', '巡检后状态不应仍为 answering');
      assert.equal(att.submitCause, 'deadline_auto');
      assert.equal(att.autoSubmitted, true);
      assert.ok(att.submittedAt, '应有提交时间');
      assert.equal(att.answers[qid], 'A', '应按截止前保存答案交卷');
    });

    await test('截止前正常保存与交卷不受影响', async () => {
      const r = await req('POST', '/api/v1/exams/e_py_skill/attempts', { token: S2, body: {} });
      const st = r.json.data;
      const att0 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S2 })).json.data;
      const qid = att0.questions[0].qid;
      const p = await req('PATCH', `/api/v1/attempts/${st.attemptId}/answers`, { token: S2, body: { answers: { [qid]: 'A' } } });
      assert.equal(p.json.code, 'OK');
      const sub = await req('POST', `/api/v1/attempts/${st.attemptId}/submit`, { token: S2, body: { answers: { [qid]: 'A' } } });
      assert.equal(sub.json && sub.json.code, 'OK', `正常交卷应成功：${sub.text.slice(0, 200)}`);
      assert.equal(!!sub.json.data.deadlineExpired, false, '未超时交卷不应标记 deadlineExpired');
      const att1 = (await req('GET', `/api/v1/attempts/${st.attemptId}`, { token: S2 })).json.data;
      assert.equal(att1.submitCause, 'manual');
      assert.notEqual(att1.status, 'answering');
    });
  } finally {
    await srv.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  if (failed > 0) {
    console.error(`\n共 ${failed} 项失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

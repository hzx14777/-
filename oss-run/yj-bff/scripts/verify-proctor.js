'use strict';
/**
 * 防作弊 · 页面切换检测专项验收脚本（方案 A）
 *
 * 覆盖《防作弊页面切换检测方案》第十章功能验收 F-01 ~ F-10 与非功能要点：
 * - 首次离开警告（无通知）；第二次判定作弊嫌疑并立即自动提交当前试卷（只执行一次）、锁定作答并通知两端；
 * - 自动交卷保留已答内容（含随事件上报的最新答案），重复触发/重放/重复提交/交卷后再离开均不重复提交、不重复计次；
 * - 正常手动交卷（含仅首次警告后手动交卷）不受影响；关闭自动交卷开关时保持"仅告警不交卷"兼容行为；
 * - 离开阈值 0 秒：首次离开立即警告、返回后再次离开（0 秒间隔）立即计第 2 次并自动交卷，不设时间窗/失焦延迟；
 * - 同一离开会话（同 leaveSessionId）重复信号归并只计 1 次；离线两次离开恢复后直接判作弊、eventId 幂等重放 10 次不重复计；
 * - 交卷后离开不计次；多标签接管旧会话不计次；
 * - 刷新后状态保留、未确认警告重弹（warningAckRequired）；心跳超时兜底记疑似离开且补报不重复计；
 * - 权限：学生不可查/改他人记录、学生不可复核、教师/管理员可查可复核；非法事件与刷量限频拦截；
 * - 旧客户端 blur 仅留痕不误计；审计日志记录；服务重启后计数、通知与复核状态不丢失。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-proctor.js
 * 零外部依赖：临时数据目录 + 临时端口，不碰仓库 data/ 与演示库。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const seed = require(path.join(BFF_DIR, 'seed.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    results.push({ name, ok: false, error: e && e.message ? e.message : String(e) });
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e}`);
  }
}

function iso8(v) {
  const dt = new Date(new Date(v).getTime() + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}T${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}+08:00`;
}

function buildDb() {
  const db = JSON.parse(JSON.stringify(seed.build()));
  /* 让所有已发布考试时间窗落在当前可作答区间，避免固定日期导致脚本过期（统一 +08:00 格式，服务端按字符串比较） */
  const now = Date.now();
  db.exams.forEach((e, i) => {
    if (e.status === 'published') {
      e.startAt = iso8(now - 3600 * 1000);
      e.endAt = iso8(now + 4 * 3600 * 1000);
    }
    if (!e.publishPolicy) e.publishPolicy = 'at_end';
    if (!e.scorePublishStatus) e.scorePublishStatus = 'published';
    if (!e.scoresPublishedAt) e.scoresPublishedAt = new Date(now - i * 1000).toISOString();
  });
  /* 关闭外部学习进度准入，聚焦防作弊链路 */
  db.exams.forEach((e) => { delete e.learningPolicy; });
  return db;
}

async function boot({ port, dataDir, extraEnv = {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(path.join(dataDir, 'db.json'))) {
    fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(buildDb(), null, 2));
  }
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.join(BFF_DIR, '..'),
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_PROCTOR_ENABLED: '1',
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
  if (!ready) {
    child.kill();
    throw new Error(`服务启动超时：${logs.join('').slice(-500)}`);
  }
  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const url = p.startsWith('http') ? p : base + p;
    const res = await fetch(url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: 'manual'
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  const data = (r) => (r.json && r.json.data) || {};
  async function login(account) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password: '123456' } });
    const token = data(r).accessToken;
    assert.ok(token, `登录失败 ${account}: ${r.text.slice(0, 160)}`);
    return token;
  }
  async function stop() {
    child.kill();
    await sleep(150);
  }
  return { child, base, req, data, login, stop, logs };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-proctor-verify-'));
  const dataDir = path.join(tmp, 'data');
  let srv = await boot({ port: 18098, dataDir });
  const { req, data } = srv;
  const S = await srv.login('2023011');
  const S2 = await srv.login('2023012');
  const T = await srv.login('T1001');
  const A = await srv.login('admin');

  const db0 = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const exam = db0.exams.find((e) => e.status === 'published' && e.type !== 'chapter_quiz') || db0.exams[0];

  let seq = 0;
  const mkEvent = (type, extra = {}) => ({
    type,
    eventId: `evt_verify_${Date.now().toString(36)}_${seq++}_${Math.random().toString(36).slice(2, 7)}`,
    clientSeq: seq,
    occurredAt: new Date().toISOString(),
    source: 'pc_web',
    ...extra
  });

  async function freshAttempt(token = S) {
    /* 若存在作答中答卷先交卷，确保每次拿到全新状态 */
    let r = await req('POST', `/api/v1/exams/${exam.id}/attempts`, { token, body: {} });
    if (data(r).resumed) {
      const oldId = data(r).attemptId;
      await req('POST', `/api/v1/attempts/${oldId}/submit`, { token, body: { answers: {} } });
      r = await req('POST', `/api/v1/exams/${exam.id}/attempts`, { token, body: {} });
    }
    assert.equal(data(r).resumed, false, `开考应返回新答卷：${r.text.slice(0, 160)}`);
    return data(r).attemptId;
  }

  async function send(attemptId, events, token = S, extraBody = {}) {
    const list = Array.isArray(events) ? events : [events];
    const r = await req('POST', `/api/v1/attempts/${attemptId}/events`, { token, body: { events: list, ...extraBody } });
    assert.equal(r.status, 200, `事件上报失败 HTTP ${r.status} ${r.text.slice(0, 180)}`);
    assert.equal(r.json.code, 'OK', `事件上报业务码 ${r.json.code} ${r.text.slice(0, 180)}`);
    return data(r);
  }

  /** 直接读取临时数据目录落盘结果：用于核对「提交只执行一次」的审计条数与快照答案 */
  const readDb = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const readAttemptRaw = (attemptId) => readDb().attempts.find((x) => x.id === attemptId);
  const auditsOf = (attemptId, action) => readDb().audits.filter((x) => x.target === attemptId && (!action || x.action === action));
  const sampleValue = (q) => {
    if (q.type === 'multiple') return ['A', 'B'];
    if (q.type === 'blank') return ['第一空', '第二空'];
    if (q.type === 'essay') return '测试作答内容';
    return 'B';
  };

  async function notices(attemptId) {
    const t = data(await req('GET', '/api/v1/v2/teacher/notices', { token: T }));
    const a = data(await req('GET', '/api/v1/v2/admin/notices', { token: A }));
    return {
      teacher: (t.items || []).filter((n) => n.type === 'exam_cheat' && n.attemptId === attemptId),
      admin: (a.items || []).filter((n) => n.type === 'exam_cheat' && n.attemptId === attemptId)
    };
  }

  await test('F-01 全程不离开：计数 0，无警告无通知', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    const r0 = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.equal(r0.proctor.status, 'normal');
    assert.equal(r0.proctor.effectiveLeaveCount, 0);
    await send(id, mkEvent('session_start', { sessionId: sess }));
    await send(id, mkEvent('heartbeat', { sessionId: sess, focused: true }));
    await send(id, mkEvent('heartbeat', { sessionId: sess, focused: true }));
    const res = await send(id, mkEvent('page_return', { sessionId: sess, durationMs: 1000 }));
    assert.equal(res.proctor.effectiveLeaveCount, 0);
    const n = await notices(id);
    assert.equal(n.teacher.length, 0);
    assert.equal(n.admin.length, 0);
  });

  let warnedAttempt = '';
  await test('F-02 首次离开：计数 1、已警告、需确认；两端无通知', async () => {
    const id = await freshAttempt();
    warnedAttempt = id;
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const res = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden' }));
    const d = res.results[0];
    assert.equal(d.action, 'warned');
    assert.equal(d.counted, true);
    assert.equal(res.proctor.status, 'warned');
    assert.equal(res.proctor.effectiveLeaveCount, 1);
    assert.equal(res.proctor.warningAckRequired, true);
    assert.equal(res.proctor.autoSubmitted, false, '首次警告不得自动交卷');
    assert.equal(res.proctor.attemptStatus, 'answering');
    assert.ok(res.proctor.warnedAt, '应记录警告下发时间');
    const n = await notices(id);
    assert.equal(n.teacher.length, 0, '首次警告不应通知教师端');
    assert.equal(n.admin.length, 0, '首次警告不应通知管理员端');
  });

  await test('F-05 刷新页面：服务端计数保留；未确认警告重弹，确认后不再弹', async () => {
    const sess = `sess_${warnedAttempt}`;
    const got = data(await req('GET', `/api/v1/attempts/${warnedAttempt}`, { token: S }));
    assert.equal(got.proctor.effectiveLeaveCount, 1);
    assert.equal(got.proctor.status, 'warned');
    assert.equal(got.proctor.warningAckRequired, true, '未确认的警告刷新后应重弹');
    const ack = await send(warnedAttempt, mkEvent('warning_ack', { sessionId: sess }));
    assert.equal(ack.proctor.warningAckRequired, false);
    assert.ok(ack.proctor.warningAckAt, '应记录警告确认时间');
    const got2 = data(await req('GET', `/api/v1/attempts/${warnedAttempt}`, { token: S }));
    assert.equal(got2.proctor.warningAckRequired, false, '已确认的警告刷新后不再弹');
  });

  await test('F-04 离开阈值 0 秒：同一离开会话重复信号只计 1 次；返回后再次离开（0 秒间隔）立即计 2 次并自动交卷', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const leave1 = `lv_${id}_1`;
    const first = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden', leaveSessionId: leave1 }));
    assert.equal(first.proctor.effectiveLeaveCount, 1);
    assert.equal(first.proctor.warningAckRequired, true, '首次离开应立即下发警告');
    assert.equal(first.results[0].action, 'warned');
    assert.equal(first.proctor.rules.mergeWindowMs, 0, '默认不做时间窗归并');
    assert.equal(first.proctor.rules.blurConfirmMs, 0, '默认失焦立即计入（0 秒阈值）');
    /* 同一次离开的重复信号（如 blur + visibilitychange、离线重试换了 eventId）：同 leaveSessionId 归并，不重复计次/告警 */
    const dup = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'window_blur', leaveSessionId: leave1 }));
    assert.equal(dup.results[0].action, 'merged');
    assert.equal(dup.results[0].counted, false);
    assert.equal(dup.proctor.effectiveLeaveCount, 1, '同一离开会话重复信号只计 1 次');
    assert.equal(dup.proctor.autoSubmitted, false, '重复信号不得误触发第二次离开');
    /* 返回后立即再次离开（不等待任何缓冲时间，间隔 0 秒）→ 新 leaveSessionId 立即计第 2 次 */
    const ret = await send(id, mkEvent('page_return', { sessionId: sess, durationMs: 0, leaveSessionId: leave1 }));
    assert.equal(ret.proctor.effectiveLeaveCount, 1);
    const leave2 = `lv_${id}_2`;
    const second = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'window_blur', leaveSessionId: leave2 }));
    assert.equal(second.results[0].action, 'cheat_suspect');
    assert.equal(second.results[0].counted, true);
    assert.equal(second.results[0].cheatNewlyTriggered, true);
    assert.equal(second.proctor.effectiveLeaveCount, 2, '返回后 0 秒再次离开应立即计第 2 次');
    assert.equal(second.proctor.autoSubmitted, true, '第 2 次离开应立即自动交卷');
  });

  await test('F-06 离线两次离开：恢复后计数 2 且只发 1 条通知；同一事件重放 10 次不重复计', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const nowMs = Date.now();
    const offlineEvents = [
      mkEvent('page_leave', {
        sessionId: sess, leaveMethod: 'tab_hidden', offline: true, offlineDelayMs: 20000,
        occurredAt: new Date(nowMs - 40000).toISOString()
      }),
      mkEvent('page_leave', {
        sessionId: sess, leaveMethod: 'tab_hidden', offline: true, offlineDelayMs: 5000,
        occurredAt: new Date(nowMs - 25000).toISOString()
      })
    ];
    const res = await send(id, offlineEvents);
    assert.equal(res.proctor.status, 'cheat_suspect');
    assert.equal(res.proctor.effectiveLeaveCount, 2, '离线两次离开应分别计次');
    assert.equal(res.proctor.autoSubmitted, true, '离线补报的第 2 次离开同样立即自动交卷');
    assert.equal(res.results[0].action, 'warned');
    assert.equal(res.results[1].action, 'cheat_suspect');
    assert.equal(res.results[1].cheatNewlyTriggered, true);
    await sleep(350);
    let n = await notices(id);
    assert.equal(n.teacher.length, 1, '教师端应 1 条作弊告警');
    assert.equal(n.admin.length, 1, '管理员端应 1 条作弊告警');
    assert.match(n.teacher[0].title, /第 2 次离开考试页面/);
    assert.equal(n.teacher[0].studentName, '张予安');
    assert.equal(n.admin[0].sourceLabel, '系统自动检测（页面切换）');

    /* 同一事件重放 10 次（含重复 page_leave 与 offline 标记） */
    for (let i = 0; i < 10; i += 1) {
      const again = await send(id, offlineEvents);
      assert.equal(again.proctor.effectiveLeaveCount, 2, `第 ${i + 1} 次重放不应增加计数`);
      assert.equal(again.results[0].duplicate, true);
    }
    await sleep(250);
    n = await notices(id);
    assert.equal(n.teacher.length, 1, '重放后教师端通知仍为 1 条');
    assert.equal(n.admin.length, 1, '重放后管理员端通知仍为 1 条');

    /* 交卷后查看成绩单接口：状态仍为待复核 */
    const sub = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers: {} } });
    assert.equal(sub.json.code, 'OK');
    const result = data(await req('GET', `/api/v1/attempts/${id}/result`, { token: S }));
    assert.ok(result.proctor, '成绩单应带防作弊状态');
    assert.equal(result.proctor.pendingReview, true, '作弊嫌疑答卷应显示待复核');
  });

  let cheatAttempt = '';
  await test('F-07 自动交卷后再次离开：不计次、通知不增加、作答状态保持锁定', async () => {
    const id = await freshAttempt();
    cheatAttempt = id;
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const nowMs = Date.now();
    const res2 = await send(id, [
      mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden', offline: true, occurredAt: new Date(nowMs - 30000).toISOString() }),
      mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden', offline: true, occurredAt: new Date(nowMs - 15000).toISOString() })
    ]);
    assert.equal(res2.proctor.effectiveLeaveCount, 2);
    assert.equal(res2.proctor.autoSubmitted, true, '第 2 次离开应立即自动交卷');
    assert.ok(['submitted', 'graded'].includes(res2.proctor.attemptStatus), '自动交卷后应锁定为已提交状态');
    await sleep(3200);
    const res3 = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden' }));
    assert.equal(res3.results[0].action, 'ignored');
    assert.equal(res3.results[0].reason, 'not_answering');
    assert.equal(res3.proctor.effectiveLeaveCount, 2, '已交卷后离开不再计次');
    await sleep(300);
    const n = await notices(id);
    assert.equal(n.teacher.length, 1, '教师端通知不增加');
    assert.equal(n.admin.length, 1, '管理员端通知不增加');
    assert.equal(n.teacher[0].leaveCount, 2, '教师端详情累计次数保持 2');
    assert.equal(n.admin[0].leaveCount, 2, '管理员端详情累计次数保持 2');
  });

  await test('F-08 交卷后离开不计次；同账号多标签接管旧会话不计次', async () => {
    const id = await freshAttempt();
    const sessA = `sessA_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sessA }));
    const before = await send(id, mkEvent('page_leave', { sessionId: sessA, leaveMethod: 'tab_hidden' }));
    assert.equal(before.proctor.effectiveLeaveCount, 1);
    /* 新标签接管 */
    const sessB = `sessB_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sessB }));
    await sleep(3200);
    const oldTab = await send(id, mkEvent('page_leave', { sessionId: sessA, leaveMethod: 'tab_hidden' }));
    assert.equal(oldTab.results[0].action, 'ignored');
    assert.equal(oldTab.results[0].reason, 'session_superseded');
    assert.equal(oldTab.proctor.effectiveLeaveCount, 1, '被接管旧会话的后台隐藏不计次');
    const newTab = await send(id, mkEvent('page_leave', { sessionId: sessB, leaveMethod: 'tab_hidden' }));
    assert.equal(newTab.proctor.effectiveLeaveCount, 2, '新会话离开正常计次');
    assert.equal(newTab.proctor.autoSubmitted, true, '新会话第 2 次离开同样触发自动交卷');
    /* 交卷后离开只留痕不计次 */
    const sub = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers: {} } });
    assert.equal(sub.json.code, 'OK');
    assert.equal(data(sub).alreadySubmitted, true, '自动交卷后手动交卷应返回已提交');
    await sleep(3200);
    const after = await send(id, mkEvent('page_leave', { sessionId: sessB, leaveMethod: 'tab_hidden' }));
    assert.equal(after.proctor.effectiveLeaveCount, 2, '已交卷答卷离开不计次');
    assert.equal(after.results[0].action, 'ignored');
    assert.equal(after.results[0].reason, 'not_answering');
  });

  await test('F-09 移动端 Web 切后台计次并记录来源与方式', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess, source: 'mobile_web', focused: true }));
    await send(id, mkEvent('heartbeat', { sessionId: sess, source: 'mobile_web', focused: true }));
    const res = await send(id, mkEvent('page_leave', { sessionId: sess, source: 'mobile_web', leaveMethod: 'mobile_background' }));
    assert.equal(res.proctor.effectiveLeaveCount, 1);
    assert.equal(res.proctor.timeline[0].source, 'mobile_web');
    assert.equal(res.proctor.timeline[0].method, 'mobile_background');
    assert.equal(res.proctor.status, 'warned');
    /* 返回事件只补全时长，不计次 */
    await sleep(100);
    const ret = await send(id, mkEvent('page_return', { sessionId: sess, source: 'mobile_web', durationMs: 500 }));
    assert.equal(ret.proctor.effectiveLeaveCount, 1);
    assert.ok(ret.proctor.timeline[0].returnedAt, '返回事件应补全返回时间');
  });

  await test('F-10 教师已读跟进、管理员撤销误报：状态联动、幂等、成绩单待复核解除', async () => {
    assert.ok(cheatAttempt, '前置作弊嫌疑答卷应存在');
    const n0 = await notices(cheatAttempt);
    assert.equal(n0.teacher.length, 1);
    const teacherNoticeId = n0.teacher[0].id;
    const adminNoticeId = n0.admin[0].id;
    /* 教师已读跟进 */
    const read = await req('POST', `/api/v1/v2/teacher/notices/${teacherNoticeId}/read`, { token: T, body: {} });
    assert.equal(read.json.code, 'OK');
    assert.equal(data(read).read, true);
    assert.ok(data(read).readAt);
    /* 管理员标记已读 */
    const ar = await req('POST', `/api/v1/v2/admin/notices/${adminNoticeId}/read`, { token: A, body: {} });
    assert.equal(data(ar).read, true);
    /* 管理员撤销误报 */
    const dismiss = await req('POST', `/api/v1/proctor/records/${cheatAttempt}/review`, {
      token: A,
      body: { action: 'dismiss', note: '核实为网络切换误报' }
    });
    assert.equal(dismiss.json.code, 'OK');
    assert.equal(data(dismiss).review.status, 'dismissed_false_positive');
    assert.equal(data(dismiss).pendingReview, false);
    const n1 = await notices(cheatAttempt);
    assert.equal(n1.teacher[0].revoked, true, '教师端通知同步已撤销');
    assert.equal(n1.teacher[0].reviewStatus, 'dismissed_false_positive');
    const result = data(await req('GET', `/api/v1/attempts/${cheatAttempt}/result`, { token: S }));
    assert.equal(result.proctor.pendingReview, false, '撤销误报后成绩单不再待复核');
    /* 幂等：重复撤销不报错、状态不变 */
    const again = await req('POST', `/api/v1/proctor/records/${cheatAttempt}/review`, {
      token: A,
      body: { action: 'dismiss', note: '重复点击' }
    });
    assert.equal(again.json.code, 'OK');
    assert.equal(data(again).unchanged, true);
  });

  /* ---------- 自动交卷：第二次离开立即提交当前试卷并锁定作答 ---------- */
  await test('A-01 首次切换页面：仅警告，不自动交卷、不通知两端，可继续作答', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const res = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden' }));
    assert.equal(res.results[0].action, 'warned');
    assert.equal(res.proctor.effectiveLeaveCount, 1);
    assert.equal(res.proctor.status, 'warned');
    assert.equal(res.proctor.autoSubmitted, false, '首次离开不得自动交卷');
    assert.equal(res.proctor.attemptStatus, 'answering');
    assert.equal(res.proctor.answersLocked, false);
    const got = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.equal(got.status, 'answering', '首次离开后仍处于作答中');
    assert.equal(got.proctor.warningAckRequired, true);
    const p = await req('PATCH', `/api/v1/attempts/${id}/answers`, { token: S, body: { answers: {} } });
    assert.equal(p.json.code, 'OK', '首次警告后仍可正常保存答案');
    await sleep(300);
    const n = await notices(id);
    assert.equal(n.teacher.length + n.admin.length, 0, '首次警告不应通知两端');
  });

  await test('A-02 第二次切换页面：立即自动交卷、保留已答内容、锁定作答且仅通知一次', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    await sleep(450); /* 服务端 save() 为 300ms 防抖落盘，读盘核对前稍作等待 */
    const raw = readAttemptRaw(id);
    const target = raw.snapshot.find((q) => (q.type === 'single' || q.type === 'judge') && typeof q.answer === 'string');
    assert.ok(target, '试卷应包含可自动判分的客观题');
    const answers = { [target.qid]: target.answer };
    const patch = await req('PATCH', `/api/v1/attempts/${id}/answers`, { token: S, body: { answers } });
    assert.equal(patch.json.code, 'OK');

    const r1 = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden' }));
    assert.equal(r1.proctor.effectiveLeaveCount, 1);
    assert.equal(r1.proctor.autoSubmitted, false);
    await sleep(3200);
    const r2 = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden' }));
    assert.equal(r2.results[0].action, 'cheat_suspect');
    assert.equal(r2.results[0].cheatNewlyTriggered, true);
    assert.equal(r2.proctor.effectiveLeaveCount, 2);
    assert.equal(r2.proctor.status, 'cheat_suspect');
    assert.equal(r2.proctor.autoSubmitted, true, '第二次离开应立即自动交卷');
    assert.equal(r2.proctor.autoSubmitDone, true);
    assert.equal(r2.proctor.answersLocked, true);
    assert.ok(['submitted', 'graded'].includes(r2.proctor.attemptStatus), `自动交卷后应锁定，实际 ${r2.proctor.attemptStatus}`);
    assert.ok(r2.proctor.submission && r2.proctor.submission.submittedAt, '应记录自动交卷提交时间');

    const got = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.notEqual(got.status, 'answering', '提交后锁定作答状态');
    assert.equal(got.submitCause, 'proctor_cheat_auto');
    assert.equal(got.autoSubmitted, true);
    assert.ok(got.autoSubmittedAt);
    assert.deepEqual(got.answers[target.qid], target.answer, '已答内容应保留');
    assert.equal(got.proctor.pendingReview, true, '作弊嫌疑答卷成绩待复核');

    /* 锁定：保存答案 409；重复提交只返回已提交，且不得改写已锁定内容 */
    const p2 = await req('PATCH', `/api/v1/attempts/${id}/answers`, { token: S, body: { answers: { [target.qid]: 'X' } } });
    assert.equal(p2.json.code, 'CONFLICT', '交卷后保存答案应被拒绝（业务码 CONFLICT）');
    const sub = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers: { [target.qid]: 'X' } } });
    assert.equal(sub.json.code, 'OK');
    assert.equal(data(sub).alreadySubmitted, true);
    assert.equal(data(sub).submitCause, 'proctor_cheat_auto');

    /* 已答内容保留并参与判分：成绩与成绩单详情一致 */
    const result = data(await req('GET', `/api/v1/attempts/${id}/result`, { token: S }));
    assert.equal(result.proctor.autoSubmitted, true);
    assert.ok(result.objectiveScore >= target.score, `已答客观题应计分（实际 ${result.objectiveScore}，题目 ${target.score}）`);
    const det = (result.details || []).find((d) => d.qid === target.qid);
    assert.ok(det, '成绩单应包含已答题详情');
    assert.deepEqual(det.myAnswer, target.answer);

    await sleep(350);
    const n = await notices(id);
    assert.equal(n.teacher.length, 1, '教师端应收到 1 条作弊告警');
    assert.equal(n.admin.length, 1, '管理员端应收到 1 条作弊告警');
    assert.equal(n.teacher[0].autoSubmitted, true);
    assert.equal(n.teacher[0].answersLocked, true);
    assert.match(n.teacher[0].title, /已自动交卷/);
    assert.match(n.teacher[0].title, /第 2 次离开考试页面/);
    assert.equal(n.admin[0].autoSubmitted, true);
    assert.equal(n.admin[0].attemptStatus, got.status);
    assert.equal(auditsOf(id, '自动交卷').length, 1, '审计应记录且只记录 1 次自动交卷');
  });

  await test('A-03 重复触发与重放：自动交卷只执行一次、计数不重复、通知不增加', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const nowMs = Date.now();
    const batch = [
      mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden', offline: true, occurredAt: new Date(nowMs - 30000).toISOString() }),
      mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden', offline: true, occurredAt: new Date(nowMs - 12000).toISOString() })
    ];
    const first = await send(id, batch);
    assert.equal(first.proctor.effectiveLeaveCount, 2);
    assert.equal(first.proctor.autoSubmitted, true);
    await sleep(450);
    const snap1 = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.equal(auditsOf(id, '自动交卷').length, 1);

    /* 同一批事件重放 10 次（eventId 幂等）：计数与提交时间都不变 */
    for (let i = 0; i < 10; i += 1) {
      const again = await send(id, batch);
      assert.equal(again.results[0].duplicate, true);
      assert.equal(again.proctor.effectiveLeaveCount, 2, `第 ${i + 1} 次重放不应增加计数`);
      assert.equal(again.proctor.submission.submittedAt, first.proctor.submission.submittedAt, '重放不得重新交卷');
    }
    /* 交卷后新的离开事件（新 eventId）不再计次、不再触发提交 */
    await sleep(3200);
    for (let i = 0; i < 3; i += 1) {
      const late = await send(id, mkEvent('page_leave', { sessionId: sess, leaveMethod: 'tab_hidden' }));
      assert.equal(late.results[0].action, 'ignored');
      assert.equal(late.results[0].reason, 'not_answering');
      assert.equal(late.proctor.effectiveLeaveCount, 2, '提交后离开不计次');
      assert.equal(late.proctor.answersLocked, true);
    }
    /* 重复交卷 3 次：均返回已提交，不改写提交时间与成绩 */
    for (let i = 0; i < 3; i += 1) {
      const sub = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers: {} } });
      assert.equal(sub.json.code, 'OK');
      assert.equal(data(sub).alreadySubmitted, true);
      assert.equal(data(sub).submittedAt, snap1.submittedAt);
    }
    const snap2 = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.equal(snap2.submittedAt, snap1.submittedAt, '重复触发不得产生第二次提交');
    assert.equal(snap2.totalScore, snap1.totalScore);
    assert.equal(auditsOf(id, '自动交卷').length, 1, '自动交卷审计只应出现一次');
    assert.equal(auditsOf(id, '提交答卷').length, 0, '已自动交卷后重复提交不应产生新的提交判分记录');
    await sleep(300);
    const n = await notices(id);
    assert.equal(n.teacher.length, 1);
    assert.equal(n.admin.length, 1);
    assert.equal(n.teacher[0].leaveCount, 2);
  });

  await test('A-04 随事件上报的最新答案：自动交卷时合并保留，非法题号忽略，锁定后不再合并', async () => {
    const id = await freshAttempt();
    await sleep(450);
    const sess = `sess_${id}`;
    const raw = readAttemptRaw(id);
    const q1 = raw.snapshot[0];
    const q2 = raw.snapshot.find((q) => q.qid !== q1.qid);
    const v1 = sampleValue(q1);
    const v2 = sampleValue(q2);
    const latest = { [q1.qid]: v1, [q2.qid]: v2, bogus_qid: 'X' };
    const nowMs = Date.now();
    const res = await send(id, [
      mkEvent('session_start', { sessionId: sess, source: 'mobile_web' }),
      mkEvent('page_leave', { sessionId: sess, source: 'mobile_web', leaveMethod: 'mobile_background', offline: true, occurredAt: new Date(nowMs - 28000).toISOString() }),
      mkEvent('page_leave', { sessionId: sess, source: 'mobile_web', leaveMethod: 'mobile_background', offline: true, occurredAt: new Date(nowMs - 10000).toISOString() })
    ], S, { answers: latest });
    assert.equal(res.proctor.autoSubmitted, true);
    const got = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.deepEqual(got.answers[q1.qid], v1, '随事件上报的最新答案应保留');
    assert.deepEqual(got.answers[q2.qid], v2);
    assert.equal(got.answers.bogus_qid, undefined, '非试卷题号应被忽略');
    const result = data(await req('GET', `/api/v1/attempts/${id}/result`, { token: S }));
    assert.deepEqual((result.details || []).find((d) => d.qid === q1.qid).myAnswer, v1);
    assert.deepEqual((result.details || []).find((d) => d.qid === q2.qid).myAnswer, v2);
    /* 锁定后再带答案上报事件：不得改写已提交答卷 */
    const after = await send(id, mkEvent('page_leave', { sessionId: sess, source: 'mobile_web', leaveMethod: 'mobile_background' }), S, { answers: { [q1.qid]: 'Z' } });
    assert.equal(after.results[0].action, 'ignored');
    const got2 = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.deepEqual(got2.answers[q1.qid], v1, '交卷后上报的答案不得生效');
  });

  await test('A-05 正常提交：无切屏手动交卷只交一次；仅警告后手动交卷不触发作弊/自动交卷', async () => {
    /* 1) 全程不离开 → 手动交卷 */
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    await sleep(450);
    const raw = readAttemptRaw(id);
    const target = raw.snapshot.find((q) => (q.type === 'single' || q.type === 'judge') && typeof q.answer === 'string');
    const sub = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers: { [target.qid]: target.answer } } });
    assert.equal(sub.json.code, 'OK');
    assert.equal(data(sub).alreadySubmitted, undefined, '首次手动交卷不应标记已提交');
    assert.ok(['submitted', 'graded'].includes(data(sub).status));
    const got = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.equal(got.submitCause, 'manual');
    assert.equal(got.autoSubmitted, false, '正常交卷不应标记自动交卷');
    assert.equal(got.proctor.autoSubmitted, false);
    assert.equal(got.proctor.status, 'normal');
    assert.equal(got.proctor.effectiveLeaveCount, 0);
    assert.deepEqual(got.answers[target.qid], target.answer);
    const p = await req('PATCH', `/api/v1/attempts/${id}/answers`, { token: S, body: { answers: { [target.qid]: 'Z' } } });
    assert.equal(p.json.code, 'CONFLICT', '正常交卷后同样锁定作答');
    const again = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers: {} } });
    assert.equal(data(again).alreadySubmitted, true);
    assert.equal(data(again).submittedAt, got.submittedAt);
    await sleep(300);
    const n = await notices(id);
    assert.equal(n.teacher.length + n.admin.length, 0, '正常交卷不产生作弊告警');

    /* 2) 仅首次警告后手动交卷：仍按手动交卷处理 */
    const id2 = await freshAttempt();
    const sess2 = `sess_${id2}`;
    await send(id2, mkEvent('session_start', { sessionId: sess2 }));
    const w = await send(id2, mkEvent('page_leave', { sessionId: sess2, leaveMethod: 'tab_hidden' }));
    assert.equal(w.proctor.status, 'warned');
    assert.equal(w.proctor.attemptStatus, 'answering');
    const sub2 = await req('POST', `/api/v1/attempts/${id2}/submit`, { token: S, body: { answers: {} } });
    assert.equal(sub2.json.code, 'OK');
    const got2 = data(await req('GET', `/api/v1/attempts/${id2}`, { token: S }));
    assert.equal(got2.submitCause, 'manual');
    assert.equal(got2.autoSubmitted, false);
    assert.notEqual(got2.status, 'answering');
    assert.equal(got2.proctor.pendingReview, false, '仅警告后手动交卷不应标记作弊嫌疑');
    const after = await send(id2, mkEvent('page_leave', { sessionId: sess2, leaveMethod: 'tab_hidden' }));
    assert.equal(after.results[0].action, 'ignored');
    assert.equal(after.results[0].reason, 'not_answering');
    assert.equal(after.proctor.effectiveLeaveCount, 1, '交卷后离开不计次');
    await sleep(300);
    const n2 = await notices(id2);
    assert.equal(n2.teacher.length + n2.admin.length, 0);
  });

  await test('教师确认作弊：复核状态成立并同步两端通知', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const nowMs = Date.now();
    await send(id, [
      mkEvent('page_leave', { sessionId: sess, offline: true, occurredAt: new Date(nowMs - 20000).toISOString() }),
      mkEvent('page_leave', { sessionId: sess, offline: true, occurredAt: new Date(nowMs - 8000).toISOString() })
    ]);
    await sleep(300);
    const conf = await req('POST', `/api/v1/proctor/records/${id}/review`, {
      token: T,
      body: { action: 'confirm_cheat', note: '证据充分' }
    });
    assert.equal(conf.json.code, 'OK');
    assert.equal(data(conf).review.status, 'confirmed_cheat');
    assert.equal(data(conf).pendingReview, false);
    const n = await notices(id);
    assert.equal(n.teacher[0].reviewStatus, 'confirmed_cheat');
    assert.equal(n.admin[0].reviewStatus, 'confirmed_cheat');
  });

  await test('权限与身份校验：未登录 401；学生不可查他人/不可复核；教师可查列表', async () => {
    const id = await freshAttempt();
    const other = data(await req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: S2, body: {} })).attemptId;
    assert.ok(other);
    let r = await req('GET', `/api/v1/proctor/attempts/${id}`);
    assert.equal(r.status, 401);
    r = await req('GET', `/api/v1/proctor/attempts/${other}`, { token: S });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN');
    r = await req('POST', `/api/v1/proctor/records/${id}/review`, { token: S, body: { action: 'dismiss' } });
    assert.equal(r.status, 403);
    r = await req('GET', '/api/v1/proctor/records', { token: S });
    assert.equal(r.status, 403);
    r = await req('GET', '/api/v1/proctor/records', { token: T });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(data(r).items));
    /* 学生不能写他人答卷事件 */
    r = await req('POST', `/api/v1/attempts/${other}/events`, { token: S, body: { events: [mkEvent('page_leave')] } });
    assert.equal(r.status, 403);
  });

  await test('参数校验与刷量防护：非法事件 400、超量 400、限频 429', async () => {
    const id = await freshAttempt();
    let r = await req('POST', `/api/v1/attempts/${id}/events`, { token: S, body: { events: [] } });
    assert.equal(r.status, 400);
    r = await req('POST', `/api/v1/attempts/${id}/events`, { token: S, body: { events: [{ detail: 'no type' }] } });
    assert.equal(r.status, 400);
    const many = Array.from({ length: 201 }, () => mkEvent('heartbeat'));
    r = await req('POST', `/api/v1/attempts/${id}/events`, { token: S, body: { events: many } });
    assert.equal(r.status, 400);
    /* 限频：同答卷 1 分钟内最多 120 次请求（前两个非法请求不计入；逐次单发触发 429） */
    let got429 = false;
    for (let i = 0; i < 125; i += 1) {
      const rr = await req('POST', `/api/v1/attempts/${id}/events`, {
        token: S,
        body: { events: [mkEvent('heartbeat')] }
      });
      if (rr.status === 429) {
        assert.equal(rr.json.code, 'RATE_LIMITED');
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, '超过每分钟限频应返回 429');
  });

  await test('兼容与审计：旧客户端 blur 不误计；操作记录写入审计日志', async () => {
    const id = await freshAttempt();
    const res = await send(id, { type: 'blur', detail: '切出页面' });
    assert.equal(res.proctor.effectiveLeaveCount, 0, '旧 blur 仅留痕不计次');
    assert.equal(res.results[0].action, 'recorded');
    const ev = data(await req('GET', `/api/v1/attempts/${id}`, { token: S }));
    assert.ok(ev.events.some((e) => e.type === 'blur'), '旧 blur 仍应留痕');
    /* 审计条数较多，分页收集最近 500 条动作 */
    const actions = [];
    for (let pg = 1; pg <= 5; pg += 1) {
      const items = data(await req('GET', `/api/v1/audit?page=${pg}&pageSize=100`, { token: A })).items || [];
      items.forEach((x) => actions.push(x.action));
      if (items.length < 100) break;
    }
    ['切屏警告', '判定作弊嫌疑', '自动交卷', '确认作弊', '撤销误报', '异常请求拦截'].forEach((act) => {
      assert.ok(actions.includes(act), `审计应包含「${act}」`);
    });
  });

  await test('持久化：服务重启后计数、通知与复核状态不丢失', async () => {
    const id = await freshAttempt();
    const sess = `sess_${id}`;
    await send(id, mkEvent('session_start', { sessionId: sess }));
    const nowMs = Date.now();
    await send(id, [
      mkEvent('page_leave', { sessionId: sess, offline: true, occurredAt: new Date(nowMs - 30000).toISOString() }),
      mkEvent('page_leave', { sessionId: sess, offline: true, occurredAt: new Date(nowMs - 10000).toISOString() })
    ]);
    await sleep(800);
    const before = data(await req('GET', `/api/v1/proctor/attempts/${id}`, { token: T }));
    assert.equal(before.effectiveLeaveCount, 2);
    const beforeNotices = await notices(id);
    assert.equal(beforeNotices.teacher.length, 1);
    await srv.stop();
    srv = await boot({ port: 18098, dataDir });
    /* 重启后令牌签名密钥沿用 data/.session-secret，继续用旧 token 或重新登录均可 */
    const S3 = await srv.login('2023011');
    const T3 = await srv.login('T1001');
    const A3 = await srv.login('admin');
    const after = srv.data(await srv.req('GET', `/api/v1/proctor/attempts/${id}`, { token: T3 }));
    assert.equal(after.effectiveLeaveCount, 2);
    assert.equal(after.status, 'cheat_suspect');
    assert.equal(after.notification.status, 'published');
    assert.equal(after.autoSubmitted, true, '重启后自动交卷状态不丢失');
    assert.equal(after.answersLocked, true);
    const attAfter = srv.data(await srv.req('GET', `/api/v1/attempts/${id}`, { token: S3 }));
    assert.notEqual(attAfter.status, 'answering', '重启后答卷仍处于已提交锁定状态');
    assert.equal(attAfter.submitCause, 'proctor_cheat_auto');
    const tn = srv.data(await srv.req('GET', '/api/v1/v2/teacher/notices', { token: T3 })).items || [];
    const an = srv.data(await srv.req('GET', '/api/v1/v2/admin/notices', { token: A3 })).items || [];
    assert.equal(tn.filter((n) => n.type === 'exam_cheat' && n.attemptId === id).length, 1);
    assert.equal(an.filter((n) => n.type === 'exam_cheat' && n.attemptId === id).length, 1);
    assert.ok(S3);
  });

  /* ---------- 心跳兜底：独立实例（短超时）验证失联记疑似离开，补报不重复计 ---------- */
  const hbDir = path.join(tmp, 'hb-data');
  const hbSrv = await boot({
    port: 18099,
    dataDir: hbDir,
    extraEnv: {
      YJ_PROCTOR_HEARTBEAT_TIMEOUT_MS: '1200',
      YJ_PROCTOR_HEARTBEAT_SWEEP_MS: '400'
    }
  });
  const HS = await hbSrv.login('2023011');
  const HT = await hbSrv.login('T1001');
  const HA = await hbSrv.login('admin');

  await test('心跳兜底：失联超阈值记一次疑似离开并标注来源；离线补报合并回该条不重复计', async () => {
    const reqHb = hbSrv.req;
    const dataHb = hbSrv.data;
    const ex = JSON.parse(fs.readFileSync(path.join(hbDir, 'db.json'), 'utf8')).exams.find((e) => e.status === 'published');
    let r = await reqHb('POST', `/api/v1/exams/${ex.id}/attempts`, { token: HS, body: {} });
    if (dataHb(r).resumed) {
      await reqHb('POST', `/api/v1/attempts/${dataHb(r).attemptId}/submit`, { token: HS, body: { answers: {} } });
      r = await reqHb('POST', `/api/v1/exams/${ex.id}/attempts`, { token: HS, body: {} });
    }
    const id = dataHb(r).attemptId;
    const sess = `sess_${id}`;
    const ev = (type, extra = {}) => ({
      type,
      eventId: `evt_hb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      clientSeq: 1,
      occurredAt: new Date().toISOString(),
      source: 'pc_web',
      sessionId: sess,
      ...extra
    });
    await reqHb('POST', `/api/v1/attempts/${id}/events`, { token: HS, body: { events: [ev('session_start'), ev('heartbeat', { focused: true })] } });
    /* 等待超过 1.2s 阈值 + 一次巡检周期 */
    await sleep(2300);
    let sum = dataHb(await reqHb('GET', `/api/v1/proctor/attempts/${id}`, { token: HT }));
    assert.equal(sum.effectiveLeaveCount, 1, '心跳失联应记 1 次疑似离开');
    assert.equal(sum.timeline[0].method, 'heartbeat_timeout');
    assert.equal(sum.status, 'warned');
    /* 恢复后补报离线离开事件（发生时间落在超时窗口内）→ 合并回该条，不重复计次、不触发作弊 */
    const nowMs = Date.now();
    const res = await reqHb('POST', `/api/v1/attempts/${id}/events`, {
      token: HS,
      body: {
        events: [ev('page_leave', { leaveMethod: 'tab_hidden', offline: true, offlineDelayMs: 1800, occurredAt: new Date(nowMs - 1500).toISOString() })]
      }
    });
    assert.equal(dataHb(res).proctor.effectiveLeaveCount, 1, '补报应合并回心跳超时记录');
    assert.equal(dataHb(res).results[0].reconciled, true);
    assert.equal(dataHb(res).proctor.timeline[0].method, 'tab_hidden', '以补报的真实方式为准');
    assert.equal(dataHb(res).proctor.status, 'warned');
    /* 心跳恢复不再重复记疑似离开 */
    await reqHb('POST', `/api/v1/attempts/${id}/events`, { token: HS, body: { events: [ev('heartbeat', { focused: true })] } });
    await sleep(1800);
    sum = dataHb(await reqHb('GET', `/api/v1/proctor/attempts/${id}`, { token: HT }));
    assert.equal(sum.effectiveLeaveCount, 1, '心跳恢复后不应重复计次');
    const tn = dataHb(await reqHb('GET', '/api/v1/v2/teacher/notices', { token: HT })).items || [];
    const an = dataHb(await reqHb('GET', '/api/v1/v2/admin/notices', { token: HA })).items || [];
    assert.equal(tn.filter((n) => n.type === 'exam_cheat').length, 0);
    assert.equal(an.filter((n) => n.type === 'exam_cheat').length, 0);
  });

  await test('心跳兜底：第二次心跳超时达到阈值，同样立即自动交卷并通知两端', async () => {
    const reqHb = hbSrv.req;
    const dataHb = hbSrv.data;
    const ex = JSON.parse(fs.readFileSync(path.join(hbDir, 'db.json'), 'utf8')).exams.find((e) => e.status === 'published');
    let r = await reqHb('POST', `/api/v1/exams/${ex.id}/attempts`, { token: HS, body: {} });
    if (dataHb(r).resumed) {
      await reqHb('POST', `/api/v1/attempts/${dataHb(r).attemptId}/submit`, { token: HS, body: { answers: {} } });
      r = await reqHb('POST', `/api/v1/exams/${ex.id}/attempts`, { token: HS, body: {} });
    }
    const id = dataHb(r).attemptId;
    const sess = `sess_${id}`;
    const ev = (type, extra = {}) => ({
      type,
      eventId: `evt_hb2_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      clientSeq: 1,
      occurredAt: new Date().toISOString(),
      source: 'pc_web',
      sessionId: sess,
      ...extra
    });
    await reqHb('POST', `/api/v1/attempts/${id}/events`, { token: HS, body: { events: [ev('session_start'), ev('heartbeat', { focused: true })] } });
    await sleep(2300);
    let sum = dataHb(await reqHb('GET', `/api/v1/proctor/attempts/${id}`, { token: HT }));
    assert.equal(sum.effectiveLeaveCount, 1, '首次失联应记 1 次疑似离开');
    assert.equal(sum.status, 'warned');
    assert.equal(sum.autoSubmitted, false);
    /* 恢复心跳并关闭首次离开，再次失联触发第 2 次（达到作弊阈值） */
    await reqHb('POST', `/api/v1/attempts/${id}/events`, { token: HS, body: { events: [ev('page_return', { durationMs: 1000 }), ev('heartbeat', { focused: true })] } });
    await sleep(2400);
    sum = dataHb(await reqHb('GET', `/api/v1/proctor/attempts/${id}`, { token: HT }));
    assert.equal(sum.effectiveLeaveCount, 2, '第二次心跳超时应计第 2 次疑似离开');
    assert.equal(sum.status, 'cheat_suspect');
    assert.equal(sum.autoSubmitted, true, '第二次心跳超时应立即自动交卷');
    assert.equal(sum.answersLocked, true);
    assert.ok(['submitted', 'graded'].includes(sum.attemptStatus));
    const att = dataHb(await reqHb('GET', `/api/v1/attempts/${id}`, { token: HS }));
    assert.notEqual(att.status, 'answering');
    assert.equal(att.submitCause, 'proctor_cheat_auto');
    await sleep(300);
    const tn = (dataHb(await reqHb('GET', '/api/v1/v2/teacher/notices', { token: HT })).items || []).filter((n) => n.type === 'exam_cheat' && n.attemptId === id);
    const an = (dataHb(await reqHb('GET', '/api/v1/v2/admin/notices', { token: HA })).items || []).filter((n) => n.type === 'exam_cheat' && n.attemptId === id);
    assert.equal(tn.length, 1);
    assert.equal(an.length, 1);
    assert.equal(tn[0].autoSubmitted, true);
  });

  await hbSrv.stop();

  /* ---------- 可配置：关闭自动交卷开关时保持"作弊嫌疑但不交卷"（向后兼容） ---------- */
  const offDir = path.join(tmp, 'off-data');
  const offSrv = await boot({
    port: 18100,
    dataDir: offDir,
    extraEnv: { YJ_PROCTOR_AUTO_SUBMIT_ON_CHEAT: '0' }
  });
  await test('配置关闭自动交卷：第二次离开仍判作弊并通知，但保持作答中', async () => {
    const SO = await offSrv.login('2023011');
    const ex = JSON.parse(fs.readFileSync(path.join(offDir, 'db.json'), 'utf8')).exams.find((e) => e.status === 'published');
    const r0 = await offSrv.req('POST', `/api/v1/exams/${ex.id}/attempts`, { token: SO, body: {} });
    const id = offSrv.data(r0).attemptId;
    const sess = `sess_${id}`;
    const ev = (type, extra = {}) => ({
      type,
      eventId: `evt_off_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      clientSeq: 1,
      occurredAt: new Date().toISOString(),
      source: 'pc_web',
      sessionId: sess,
      ...extra
    });
    await offSrv.req('POST', `/api/v1/attempts/${id}/events`, { token: SO, body: { events: [ev('session_start')] } });
    const nowMs = Date.now();
    const res = await offSrv.req('POST', `/api/v1/attempts/${id}/events`, {
      token: SO,
      body: {
        events: [
          ev('page_leave', { leaveMethod: 'tab_hidden', offline: true, occurredAt: new Date(nowMs - 30000).toISOString() }),
          ev('page_leave', { leaveMethod: 'tab_hidden', offline: true, occurredAt: new Date(nowMs - 12000).toISOString() })
        ]
      }
    });
    const dj = offSrv.data(res);
    assert.equal(dj.proctor.status, 'cheat_suspect');
    assert.equal(dj.proctor.effectiveLeaveCount, 2);
    assert.equal(dj.proctor.autoSubmitOnCheat, false);
    assert.equal(dj.proctor.autoSubmitted, false);
    assert.equal(dj.proctor.attemptStatus, 'answering', '关闭开关后不应自动交卷');
    const att = offSrv.data(await offSrv.req('GET', `/api/v1/attempts/${id}`, { token: SO }));
    assert.equal(att.status, 'answering');
  });
  await offSrv.stop();
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`\n防作弊页面切换检测验收：${results.length - failed}/${results.length} 项通过`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

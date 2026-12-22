'use strict';
/**
 * 异常作答监测专项验收脚本（数据埋点 + 服务端校验 + 教师端通知）
 *
 * 覆盖：
 * - 规则与配置下发：GET /attempts/:id 返回 answerMonitor.rules，阈值来自 YJ_ANSWER_* 可配置项；
 * - 四类异常：选择题连续同选、选择题长时间保持同一选项、简答题无意义重复（“111”）、答案与题目明显不符；
 * - 单条/批量上报、服务端按自身规则重新校验、非法事件与阈值不足拒绝、限频/批量上限；
 * - 记录字段完整：学生、考试、题目、作答时间、答案内容、异常类型、触发规则与指标；
 * - 幂等：重复 eventId 不重复记录；同答卷+题目+类型+规则去重只累加次数并更新答案；
 * - 转发教师端：teacherNotices 出现 type=answer_anomaly，同一答卷合并通知、明细完整、已读后新异常重新置未读；
 * - 权限：学生只能上报/查看自己的答卷，学生不可查列表，教师/管理员可查明细；
 * - 交卷兜底扫描：客户端未上报时，交卷后服务端扫描最终答案补充记录并通知教师；
 * - 可配置：阈值覆盖生效、关闭通知开关生效、停留规则设 0 关闭。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-answer-monitor.js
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
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n        ') : e}`);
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
  db.exams.forEach((e, i) => {
    if (e.status === 'published') {
      e.startAt = iso8(now - 3600 * 1000);
      e.endAt = iso8(now + 4 * 3600 * 1000);
    }
    if (!e.publishPolicy) e.publishPolicy = 'at_end';
    if (!e.scorePublishStatus) e.scorePublishStatus = 'published';
    if (!e.scoresPublishedAt) e.scoresPublishedAt = new Date(now - i * 1000).toISOString();
  });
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
      YJ_ANSWER_MONITOR_ENABLED: '1',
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
  return { child, base, req, data, login, stop, logs, dataDir };
}

/** 每份考试取 5 道客观题共同的选项 id（单选/判断/多选通用选项 id 通常为 A/B/C/D） */
function commonOptionId(questions, count = 5) {
  const objs = questions.filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
  if (objs.length < count) return '';
  const idsOf = (q) => (q.options || []).map((o) => (o && typeof o === 'object' ? String(o.id || '') : String(o || ''))).filter(Boolean);
  const common = idsOf(objs[0]).filter((id) => objs.slice(1, count).every((q) => idsOf(q).includes(id)));
  return common[0] || '';
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-answer-monitor-verify-'));
  const dataDir = path.join(tmp, 'data');
  const mainEnv = {
    YJ_ANSWER_SAME_OPTION_STREAK: '5',
    YJ_ANSWER_SAME_OPTION_DWELL_MS: '2500',
    YJ_ANSWER_MISMATCH_MIN_LENGTH: '8'
  };
  const srv = await boot({ port: 18111, dataDir, extraEnv: mainEnv });
  const { req, data } = srv;
  const S = await srv.login('2023011');
  const S2 = await srv.login('2023012');
  const T = await srv.login('T1001');
  const A = await srv.login('admin');

  const db0 = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const exam = db0.exams.find((e) => e.status === 'published' && e.type !== 'chapter_quiz') || db0.exams[0];

  let seq = 0;
  const mkAnomaly = (anomalyType, extra = {}) => ({
    type: 'answer_anomaly',
    eventId: `aae_verify_${Date.now().toString(36)}_${seq++}_${Math.random().toString(36).slice(2, 8)}`,
    anomalyType,
    ruleId: anomalyType,
    occurredAt: new Date().toISOString(),
    clientSeq: seq,
    source: 'pc_web',
    sessionId: 'sess_verify',
    ...extra
  });

  async function freshAttempt(token = S) {
    let r = await req('POST', `/api/v1/exams/${exam.id}/attempts`, { token, body: {} });
    if (data(r).resumed) {
      const oldId = data(r).attemptId;
      await req('POST', `/api/v1/attempts/${oldId}/submit`, { token, body: { answers: {} } });
      r = await req('POST', `/api/v1/exams/${exam.id}/attempts`, { token, body: {} });
    }
    assert.equal(data(r).resumed, false, `开考应返回新答卷：${r.text.slice(0, 160)}`);
    return data(r).attemptId;
  }

  async function attemptInfo(id, token = S) {
    const r = await req('GET', `/api/v1/attempts/${id}`, { token });
    assert.equal(r.status, 200, `取答卷失败 ${r.status} ${r.text.slice(0, 160)}`);
    return data(r);
  }

  async function postAnswerEvents(id, events, token = S, extra = {}) {
    const body = Array.isArray(events) ? { events, ...extra } : { ...events, ...extra };
    return req('POST', `/api/v1/attempts/${id}/answer-events`, { token, body });
  }

  async function teacherNoticeOf(attemptId) {
    const r = await req('GET', '/api/v1/v2/teacher/notices', { token: T });
    return (data(r).items || []).find((n) => n.type === 'answer_anomaly' && n.attemptId === attemptId) || null;
  }

  async function recordsOfAttempt(attemptId, token = T) {
    const r = await req('GET', `/api/v1/answer-monitor/attempts/${attemptId}`, { token });
    assert.equal(r.status, 200, `取异常汇总失败 ${r.status} ${r.text.slice(0, 160)}`);
    return data(r);
  }

  const readDb = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));

  /* ---------- 1. 规则下发与配置 ---------- */
  let attemptId = '';
  let questions = [];
  let choiceQs = [];
  let textQs = [];
  let optId = '';
  let teacherNoticeId = '';

  await test('配置下发：答卷接口与规则接口返回可配置规则，默认值/环境变量覆盖生效', async () => {
    attemptId = await freshAttempt();
    const att = await attemptInfo(attemptId);
    questions = att.questions || [];
    choiceQs = questions.filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
    textQs = questions.filter((q) => ['essay', 'blank'].includes(q.type));
    assert.ok(choiceQs.length >= 5, '测试试卷应至少有 5 道客观题');
    assert.ok(textQs.length >= 3, '测试试卷应至少有 3 道主观题');
    assert.ok(att.answerMonitor && att.answerMonitor.enabled === true, '答卷接口应下发 answerMonitor');
    assert.equal(att.answerMonitor.rules.sameOptionStreakThreshold, 5, '连续同选阈值应取 YJ_ANSWER_SAME_OPTION_STREAK');
    assert.equal(att.answerMonitor.rules.sameOptionDwellMs, 2500, '停留阈值应取 YJ_ANSWER_SAME_OPTION_DWELL_MS');
    assert.equal(att.answerMonitor.rules.mismatchMinLength, 8, '不符阈值应取 YJ_ANSWER_MISMATCH_MIN_LENGTH');
    assert.ok(Array.isArray(att.answerMonitor.rules.gibberishKeywords) && att.answerMonitor.rules.gibberishKeywords.includes('111'));
    const rr = await req('GET', '/api/v1/answer-monitor/rules', { token: S });
    assert.equal(rr.status, 200);
    assert.equal(data(rr).rules.sameOptionStreakThreshold, 5);
  });

  await test('选择题连续同选：单条上报被服务端校验接受并落库、转发教师端通知', async () => {
    optId = commonOptionId(questions, 5);
    assert.ok(optId, '测试试卷前 5 道客观题应存在公共选项 id');
    const q5 = choiceQs[4];
    const ev = mkAnomaly('choice_same_option_streak', {
      questionId: q5.qid,
      questionType: q5.type,
      answer: optId,
      metrics: { consecutiveCount: 5, option: optId, threshold: 5, questionIds: choiceQs.slice(0, 5).map((q) => q.qid) },
      ruleSnapshot: { sameOptionStreakThreshold: 5, option: optId }
    });
    /* 单条上报：请求体直接是事件对象（兼容按事件上报） */
    const r = await postAnswerEvents(attemptId, ev);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.equal(r.json.code, 'OK');
    const d = data(r);
    assert.equal(d.accepted, 1);
    assert.equal(d.results[0].accepted, true);
    assert.equal(d.results[0].action, 'recorded');
    assert.equal(d.summary.total, 1);
    assert.equal(d.summary.anomalies[0].anomalyType, 'choice_same_option_streak');
    assert.equal(d.summary.anomalies[0].questionId, q5.qid);
    assert.equal(d.summary.anomalies[0].ruleId, 'choice_same_option_streak');
    assert.equal(d.summary.anomalies[0].rule.threshold, 5);
    assert.equal(d.summary.anomalies[0].metrics.consecutiveCount, 5);
    assert.equal(d.summary.anomalies[0].answer, optId);
    await sleep(180);
    const notice = await teacherNoticeOf(attemptId);
    assert.ok(notice, '教师端应收到 answer_anomaly 通知');
    teacherNoticeId = notice.id;
    assert.equal(notice.studentName, '张予安');
    assert.equal(notice.studentNo, '2023011');
    assert.equal(notice.examTitle, exam.title);
    assert.equal(notice.source, 'system_answer_monitor');
    assert.equal(notice.read, false);
    assert.equal(notice.anomalyCount, 1);
    assert.equal(notice.anomalies.length, 1);
    assert.equal(notice.anomalies[0].anomalyType, 'choice_same_option_streak');
    assert.ok(notice.title.includes('异常作答提醒'));
    assert.ok(notice.content.includes('连续同选') || notice.content.includes('选择题'));
  });

  await test('批量上报：无意义重复“111”、答案与题目不符、长时间同一选项同一批次被接受并合并到同一教师通知', async () => {
    const q1 = textQs[0];
    const q2 = textQs[1];
    const q3 = choiceQs[0];
    const events = [
      mkAnomaly('repeated_meaningless_answer', {
        questionId: q1.qid,
        questionType: q1.type,
        answer: '111',
        metrics: { length: 3, matched: 'single_char_repeat' },
        ruleSnapshot: { repeatMinLength: 3, repeatCharRatio: 0.8 }
      }),
      mkAnomaly('answer_question_mismatch', {
        questionId: q2.qid,
        questionType: q2.type,
        answer: '苹果香蕉牛奶面包蛋糕',
        metrics: { matched: 'no_topic_overlap' }
      }),
      mkAnomaly('choice_same_option_dwell', {
        questionId: q3.qid,
        questionType: q3.type,
        answer: optId || (q3.options?.[0]?.id || 'A'),
        metrics: { dwellMs: 3000, option: optId, thresholdMs: 2500 }
      })
    ];
    const r = await postAnswerEvents(attemptId, events, S, { batchId: 'batch_verify_1' });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const d = data(r);
    assert.equal(d.batchId, 'batch_verify_1');
    assert.equal(d.accepted, 3, `批量事件应全部接受：${JSON.stringify(d.results)}`);
    assert.equal(d.created, 3);
    assert.equal(d.results.every((x) => x.accepted), true);
    const summary = d.summary;
    assert.equal(summary.total, 4);
    assert.ok(summary.byType.repeated_meaningless_answer >= 1);
    assert.ok(summary.byType.answer_question_mismatch >= 1);
    assert.ok(summary.byType.choice_same_option_dwell >= 1);
    const rep = summary.anomalies.find((x) => x.anomalyType === 'repeated_meaningless_answer');
    assert.equal(rep.answer, '111');
    assert.equal(rep.metrics.matched, 'single_char_repeat');
    assert.equal(rep.anomalyLabel, '简答题无意义重复作答');
    const mis = summary.anomalies.find((x) => x.anomalyType === 'answer_question_mismatch');
    assert.equal(mis.metrics.matched, 'no_topic_overlap');
    assert.ok(mis.answer.includes('苹果'));
    await sleep(180);
    const notice = await teacherNoticeOf(attemptId);
    assert.equal(notice.id, teacherNoticeId, '同一答卷应合并到同一条教师通知');
    assert.equal(notice.anomalyCount, 4);
    assert.equal(notice.anomalies.length, 4);
    assert.equal(notice.read, false);
    assert.ok(notice.anomalyTypes.some((t) => t.includes('无意义重复')));
    assert.ok(notice.anomalyTypes.some((t) => t.includes('明显不符')));
    await sleep(300);
    const db = readDb();
    assert.ok((db.answerMonitorBatches || []).some((b) => b.id === 'batch_verify_1' && b.accepted === 3), '批次流水应落库');
    assert.ok((db.audits || []).some((x) => x.action === '记录异常作答' && x.target === attemptId), '应写入审计');
  });

  await test('幂等与去重：重复 eventId 不重复记录；同题同类型再次触发仅累加次数并更新答案', async () => {
    const before = await recordsOfAttempt(attemptId);
    const q5 = choiceQs[4];
    const oldRecord = before.anomalies.find((x) => x.questionId === q5.qid && x.anomalyType === 'choice_same_option_streak');
    const replay = mkAnomaly('choice_same_option_streak', {
      eventId: oldRecord.eventId || undefined,
      questionId: q5.qid,
      questionType: q5.type,
      answer: optId,
      metrics: { consecutiveCount: 5, option: optId, questionIds: choiceQs.slice(0, 5).map((q) => q.qid) }
    });
    /* 用已落库的 eventId 重放（从 db 取真实 eventId） */
    const raw = readDb().answerAnomalies.find((x) => x.id === oldRecord.id);
    replay.eventId = raw.eventId;
    const r1 = await postAnswerEvents(attemptId, [replay]);
    assert.equal(r1.status, 200);
    const d1 = data(r1);
    assert.equal(d1.results[0].duplicate, true, '重复 eventId 应标记 duplicate');
    assert.equal(d1.summary.total, before.total, '重放不应新增记录');

    const again = mkAnomaly('choice_same_option_streak', {
      questionId: q5.qid,
      questionType: q5.type,
      answer: optId,
      metrics: { consecutiveCount: 5, option: optId, questionIds: choiceQs.slice(0, 5).map((q) => q.qid) }
    });
    const r2 = await postAnswerEvents(attemptId, [again]);
    assert.equal(r2.status, 200);
    const d2 = data(r2);
    assert.equal(d2.results[0].accepted, true);
    assert.equal(d2.results[0].action, 'updated', '同题同类型应更新原记录');
    assert.equal(d2.summary.total, before.total, '去重后记录总数不变');
    const rec = d2.summary.anomalies.find((x) => x.id === oldRecord.id);
    assert.equal(rec.occurrences, 2);
    await sleep(120);
    const notice = await teacherNoticeOf(attemptId);
    assert.equal(notice.anomalies.length, before.total, '明细数量不变');
    assert.equal(notice.anomalyCount, before.total);
  });

  await test('服务端规则复核：阈值不足/内容正常/问题不存在/题型不符/超过批量上限均被拒绝', async () => {
    const q5 = choiceQs[4];
    const q1 = textQs[0];
    const events = [
      mkAnomaly('choice_same_option_streak', { questionId: q5.qid, questionType: q5.type, answer: optId, metrics: { consecutiveCount: 4, option: optId } }),
      mkAnomaly('repeated_meaningless_answer', { questionId: q1.qid, questionType: q1.type, answer: '这是一个完整正常的回答内容' }),
      mkAnomaly('repeated_meaningless_answer', { questionId: 'not_exist_qid', questionType: 'essay', answer: '111' }),
      mkAnomaly('repeated_meaningless_answer', { questionId: q5.qid, questionType: q5.type, answer: optId }),
      mkAnomaly('choice_same_option_dwell', { questionId: q5.qid, questionType: q5.type, answer: optId, metrics: { dwellMs: 1000 } }),
      mkAnomaly('answer_question_mismatch', {
        questionId: q1.qid,
        questionType: q1.type,
        answer: `${String(q1.stem || '').slice(0, 4)}这是正常作答的完整内容`
      })
    ];
    const r = await postAnswerEvents(attemptId, events, S, { batchId: 'batch_verify_invalid' });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const d = data(r);
    assert.equal(d.accepted, 0, `非法/未达阈值事件不应被接受：${JSON.stringify(d.results)}`);
    const reasons = d.results.map((x) => x.reason);
    assert.ok(reasons.includes('below_threshold'), `应含 below_threshold：${reasons}`);
    assert.ok(reasons.includes('rule_not_matched'), `应含 rule_not_matched：${reasons}`);
    assert.ok(reasons.includes('unknown_question'), `应含 unknown_question：${reasons}`);
    assert.ok(reasons.includes('question_type_mismatch'), `应含 question_type_mismatch：${reasons}`);
    assert.ok(reasons.includes('below_threshold'));
    assert.equal(d.rejected, events.length);

    const tooMany = Array.from({ length: 51 }, () => mkAnomaly('repeated_meaningless_answer', { questionId: q1.qid, questionType: q1.type, answer: '111' }));
    const rx = await postAnswerEvents(attemptId, tooMany);
    assert.equal(rx.status, 400, '超过单次最大事件数应返回 400');
    assert.equal(rx.json.code, 'VALIDATION_ERROR');

    const bad = await postAnswerEvents(attemptId, [null]);
    assert.equal(bad.status, 400);
  });

  await test('权限与查询：学生不可越权上报/查看他人；教师/管理员可查明细列表与单卷汇总', async () => {
    const q1 = textQs[0];
    const ev = mkAnomaly('repeated_meaningless_answer', { questionId: q1.qid, questionType: q1.type, answer: '111' });
    const rOther = await postAnswerEvents(attemptId, [ev], S2);
    assert.equal(rOther.status, 403, '其他学生不可写他人答卷异常事件');

    const rListForbidden = await req('GET', `/api/v1/answer-monitor/records?examId=${exam.id}`, { token: S });
    assert.equal(rListForbidden.status, 403, '学生不可查异常作答明细列表');
    const rAttemptForbidden = await req('GET', `/api/v1/answer-monitor/attempts/${attemptId}`, { token: S2 });
    assert.equal(rAttemptForbidden.status, 403, '学生不可查看他人答卷异常汇总');

    const own = await req('GET', `/api/v1/answer-monitor/attempts/${attemptId}`, { token: S });
    assert.equal(own.status, 200);

    const tList = await req('GET', `/api/v1/answer-monitor/records?examId=${exam.id}&attemptId=${attemptId}`, { token: T });
    assert.equal(tList.status, 200);
    const td = data(tList);
    assert.ok(td.total >= 4);
    assert.equal(td.summary.affectedAttempts, 1);
    assert.ok(td.summary.byType.choice_same_option_streak >= 1);
    const aList = await req('GET', `/api/v1/answer-monitor/records?examId=${exam.id}`, { token: A });
    assert.equal(aList.status, 200);
    const aRec = data(aList).items.find((x) => x.attemptId === attemptId);
    assert.ok(aRec, '管理员可查异常作答记录');
    assert.ok(aRec.studentName && aRec.examTitle && aRec.questionId && aRec.answerAt && aRec.rule && aRec.rule.id);
  });

  await test('教师端通知插件：已读后新异常合并到同一通知并重新置为未读，明细可展示题目/答案/规则', async () => {
    const q4 = textQs[3] || textQs[2];
    const ack = await req('POST', `/api/v1/v2/teacher/notices/${teacherNoticeId}/read`, { token: T, body: {} });
    assert.equal(ack.status, 200);
    let notice = await teacherNoticeOf(attemptId);
    assert.equal(notice.read, true);

    const ev = mkAnomaly('repeated_meaningless_answer', {
      questionId: q4.qid,
      questionType: q4.type,
      answer: 'aaaaaa',
      metrics: { length: 6, matched: 'single_char_repeat' }
    });
    const r = await postAnswerEvents(attemptId, [ev]);
    assert.equal(r.status, 200);
    await sleep(180);
    notice = await teacherNoticeOf(attemptId);
    assert.equal(notice.id, teacherNoticeId, '应合并到同一条通知');
    assert.equal(notice.read, false, '新异常到达后通知重新置为未读');
    assert.ok(notice.anomalies.length >= 5);
    const last = notice.anomalies.find((x) => x.questionId === q4.qid && x.answer === 'aaaaaa');
    assert.ok(last, '明细应包含新异常');
    assert.ok(last.questionStem !== undefined);
    assert.ok(last.rule && last.rule.id === 'repeated_meaningless_answer');
    assert.ok(last.answerAt && last.questionNo >= 1);
    assert.ok(notice.content.includes('累计'));
    const auditRows = readDb().audits.filter((x) => x.action === '记录异常作答' && x.target === attemptId);
    assert.ok(auditRows.length >= 5);
  });

  await test('交卷兜底扫描：客户端未上报时，提交后服务端扫描整卷答案发现连续同选/111/答非所问并通知教师', async () => {
    const id = await freshAttempt();
    const att = await attemptInfo(id);
    const qs = att.questions || [];
    const cqs = qs.filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
    const tqs = qs.filter((q) => ['essay', 'blank'].includes(q.type));
    const common = commonOptionId(qs, 5);
    assert.ok(common && tqs.length >= 2);
    const answers = {};
    cqs.slice(0, 5).forEach((q) => { answers[q.qid] = common; });
    answers[tqs[0].qid] = '111';
    answers[tqs[1].qid] = '苹果香蕉牛奶面包蛋糕';
    const r = await req('POST', `/api/v1/attempts/${id}/submit`, { token: S, body: { answers } });
    assert.equal(r.status, 200, `交卷失败 ${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.code, 'OK');
    await sleep(220);
    const summary = await recordsOfAttempt(id, T);
    assert.ok(summary.total >= 3, `交卷兜底扫描应生成至少 3 条异常，实际 ${summary.total}`);
    const types = summary.anomalies.map((x) => x.anomalyType);
    assert.ok(types.includes('choice_same_option_streak'));
    assert.ok(types.includes('repeated_meaningless_answer'));
    assert.ok(types.includes('answer_question_mismatch'));
    assert.ok(summary.anomalies.every((x) => x.channel === 'server_scan'));
    const notice = await teacherNoticeOf(id);
    assert.ok(notice, '交卷兜底扫描后教师端应收到异常作答提醒');
    assert.ok(notice.anomalyCount >= 3);
    assert.ok(notice.anomalies.some((x) => x.answer === '111'));
    assert.ok(notice.anomalies.some((x) => x.anomalyType === 'answer_question_mismatch'));
  });

  await srv.stop();

  /* ---------- 可配置：阈值覆盖、关闭通知、停留规则设 0 关闭 ---------- */
  const cfgDir = path.join(tmp, 'cfg-data');
  const cfgSrv = await boot({
    port: 18112,
    dataDir: cfgDir,
    extraEnv: {
      YJ_ANSWER_SAME_OPTION_STREAK: '3',
      YJ_ANSWER_SAME_OPTION_DWELL_MS: '0',
      YJ_ANSWER_MISMATCH_MIN_LENGTH: '4',
      YJ_ANSWER_NOTIFY_TEACHER: '0'
    }
  });
  await test('可配置阈值与开关：3 题同选即命中、停留规则设 0 关闭、关闭通知后不写教师端', async () => {
    const CS = await cfgSrv.login('2023011');
    const CT = await cfgSrv.login('T1001');
    let r = await cfgSrv.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: CS, body: {} });
    if (cfgSrv.data(r).resumed) {
      const oldId = cfgSrv.data(r).attemptId;
      await cfgSrv.req('POST', `/api/v1/attempts/${oldId}/submit`, { token: CS, body: { answers: {} } });
      r = await cfgSrv.req('POST', `/api/v1/exams/${exam.id}/attempts`, { token: CS, body: {} });
    }
    const id = cfgSrv.data(r).attemptId;
    const att = cfgSrv.data(await cfgSrv.req('GET', `/api/v1/attempts/${id}`, { token: CS }));
    assert.equal(att.answerMonitor.rules.sameOptionStreakThreshold, 3);
    assert.equal(att.answerMonitor.rules.sameOptionDwellMs, 0);
    assert.equal(att.answerMonitor.rules.mismatchMinLength, 4);
    const cqs = att.questions.filter((q) => ['single', 'multiple', 'judge'].includes(q.type));
    const tqs = att.questions.filter((q) => ['essay', 'blank'].includes(q.type));
    const common = commonOptionId(att.questions, 3);
    const q3 = cqs[2];
    const evStreak = mkAnomaly('choice_same_option_streak', {
      questionId: q3.qid,
      questionType: q3.type,
      answer: common,
      metrics: { consecutiveCount: 3, option: common }
    });
    const evDwell = mkAnomaly('choice_same_option_dwell', {
      questionId: q3.qid,
      questionType: q3.type,
      answer: common,
      metrics: { dwellMs: 999999 }
    });
    const evMis = mkAnomaly('answer_question_mismatch', {
      questionId: tqs[0].qid,
      questionType: tqs[0].type,
      answer: '苹果香蕉牛奶面包'
    });
    const res = await cfgSrv.req('POST', `/api/v1/attempts/${id}/answer-events`, {
      token: CS,
      body: { events: [evStreak, evDwell, evMis], batchId: 'batch_cfg' }
    });
    assert.equal(res.status, 200, res.text.slice(0, 200));
    const d = cfgSrv.data(res);
    const byType = {};
    d.results.forEach((x, i) => { byType[[evStreak, evDwell, evMis][i].anomalyType] = x; });
    assert.equal(byType.choice_same_option_streak.accepted, true, '阈值 3 时应接受 3 连选');
    assert.equal(byType.choice_same_option_dwell.accepted, false);
    assert.equal(byType.choice_same_option_dwell.reason, 'rule_disabled');
    assert.equal(byType.answer_question_mismatch.accepted, true, 'mismatchMinLength=4 时应接受');
    await sleep(150);
    const tn = cfgSrv.data(await cfgSrv.req('GET', '/api/v1/v2/teacher/notices', { token: CT })).items || [];
    assert.equal(tn.filter((n) => n.type === 'answer_anomaly' && n.attemptId === id).length, 0, '关闭通知开关后不应写教师端');
  });
  await cfgSrv.stop();

  await srv.stop().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`\n异常作答监测验收：${results.length - failed}/${results.length} 项通过`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

'use strict';
/**
 * 发布试卷设置考试时间（开始 / 截止）并同步学生端 专项验收脚本
 *
 * 覆盖：
 * 1) 发布试卷时校验开始/截止时间：格式错误、截止不晚于开始一律 400，且不改变试卷状态；
 * 2) 发布成功后考试时间写入试卷库、关联考试、学生大厅（/api/v1/hall）、考试详情（/api/v1/exams/:id）、
 *    学生题库周考（/api/v1/v2/student/banks），未到开始时学生端显示未开始且禁止开考；
 * 3) 已发布试卷调整考试时间（PATCH .../library/:id/schedule）：学生端各入口同步更新，开始后可正常开考；
 * 4) 缩短截止时间：进行中答卷 deadlineAt 重算为 min(开考 + 时长, 新截止)，新开考答卷同样按新截止截断；
 * 5) 截止时间调到过去：考试阶段变为已结束，学生端锁定、未开考学生被拒绝、进行中答卷自动截止；
 * 6) 延长截止时间不会突破考试时长上限（答卷截止仍为 min(开考 + 时长, 截止)）；
 * 7) 调整接口参数校验（未发布、缺字段、格式错误、截止不晚于开始、不存在）；
 * 8) 旧数据兼容：试卷库条目缺少时间时，从关联考试回填。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-exam-schedule.js
 * 零外部依赖：临时数据目录（复制 data/）+ 临时端口，不碰仓库 data/。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SRC_DATA = path.join(BFF_DIR, 'data');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const BANK_ID = 'bank_plan_3ffedf5f_w01';
const PORT = 18131;
const PASSWORD = '123456';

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

/** 以 +08:00 时区偏移输出 ISO 8601 字符串（模拟管理员端本地时间提交口径） */
function iso8(ms) {
  const dt = new Date(ms + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}T${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}.${String(dt.getUTCMilliseconds()).padStart(3, '0')}+08:00`;
}

function pickQuestionIds() {
  const qs = JSON.parse(fs.readFileSync(path.join(SRC_DATA, 'v2-banks', `${BANK_ID}.json`), 'utf8'));
  const byType = (t, n) => qs.filter((q) => q.type === t).slice(0, n).map((q) => q.id);
  return [...byType('single', 4), ...byType('multiple', 3), ...byType('judge', 3)];
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function boot(dataDir) {
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  copyTree(SRC_DATA, dataDir);
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.dirname(BFF_DIR),
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: PASSWORD,
      YJ_AI_GRADING_ENABLED: '0',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${PORT}`;
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 25000) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* waiting */ }
    await sleep(200);
  }
  if (!ready) {
    child.kill();
    throw new Error(`服务启动超时：${logs.join('').slice(-600)}`);
  }
  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text };
  }
  async function login(account) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password: PASSWORD } });
    const token = r.json && r.json.data && r.json.data.accessToken;
    assert.ok(token, `登录失败 ${account}: ${r.text.slice(0, 200)}`);
    return token;
  }
  return {
    child,
    req,
    login,
    dataDir,
    logs,
    stop: async () => { child.kill(); await sleep(300); }
  };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-schedule-verify-'));
  let srv = await boot(path.join(tmp, 'data'));
  const { req } = srv;
  try {
    const admin = await srv.login('admin');
    const s1 = await srv.login('2023011');
    const s2 = await srv.login('2023012');
    const s3 = await srv.login('2023013');
    const qids = pickQuestionIds();

    async function createLibrary(title) {
      const r = await req('POST', '/api/v1/v2/admin/exams/library', {
        token: admin,
        body: { bankId: BANK_ID, title, questionIds: qids, totalScore: 60 }
      });
      assert.equal(r.json && r.json.code, 'OK', `移交试卷库失败：${r.text.slice(0, 200)}`);
      assert.equal(r.json.data.item.status, 'draft');
      return r.json.data.item;
    }
    async function getLibrary(id) {
      const r = await req('GET', '/api/v1/v2/admin/exams/library?status=all', { token: admin });
      assert.equal(r.json && r.json.code, 'OK');
      return (r.json.data.items || []).find((x) => x.id === id);
    }
    async function hallExam(token, examId) {
      const r = await req('GET', '/api/v1/hall', { token });
      assert.equal(r.json && r.json.code, 'OK', `大厅读取失败：${r.text.slice(0, 160)}`);
      return { hall: r.json.data, exam: (r.json.data.exams || []).find((e) => e.id === examId) };
    }
    async function examDetail(token, examId) {
      const r = await req('GET', `/api/v1/exams/${examId}`, { token });
      assert.equal(r.json && r.json.code, 'OK', `详情读取失败：${r.text.slice(0, 160)}`);
      return r.json.data;
    }
    async function bankChapter(token) {
      const r = await req('GET', '/api/v1/v2/student/banks', { token });
      assert.equal(r.json && r.json.code, 'OK', `学生题库读取失败：${r.text.slice(0, 160)}`);
      for (const c of r.json.data.courses || []) {
        for (const ch of c.chapters || []) if (ch.bankId === BANK_ID) return ch;
      }
      return null;
    }
    async function patchSchedule(id, body) {
      return req('PATCH', `/api/v1/v2/admin/exams/library/${id}/schedule`, { token: admin, body });
    }

    const now0 = Date.now();
    const L1 = await createLibrary(`时间同步验收卷·${now0.toString().slice(-6)}`);
    let examId1 = '';
    let attId1 = '';

    await test('发布校验：起始/截止格式错误、截止不晚于开始均拒绝且不改变试卷状态', async () => {
      const a = await req('POST', `/api/v1/v2/admin/exams/library/${L1.id}/publish`, {
        token: admin,
        body: { startAt: 'not-a-date', endAt: iso8(now0 + 3 * 3600e3) }
      });
      assert.equal(a.status, 400, `起始格式错误应 400：${a.text.slice(0, 200)}`);
      assert.equal(a.json.code, 'VALIDATION_ERROR');
      assert.match(a.json.message, /起始时间格式不正确/);

      const b = await req('POST', `/api/v1/v2/admin/exams/library/${L1.id}/publish`, {
        token: admin,
        body: { startAt: iso8(now0 + 2 * 3600e3), endAt: '2026-13-45' }
      });
      assert.equal(b.status, 400, `截止格式错误应 400：${b.text.slice(0, 200)}`);
      assert.equal(b.json.code, 'VALIDATION_ERROR');
      assert.match(b.json.message, /截止时间格式不正确/);

      const c = await req('POST', `/api/v1/v2/admin/exams/library/${L1.id}/publish`, {
        token: admin,
        body: { startAt: iso8(now0 + 2 * 3600e3), endAt: iso8(now0 + 1 * 3600e3) }
      });
      assert.equal(c.status, 400, `截止早于开始应 400：${c.text.slice(0, 200)}`);
      assert.equal(c.json.code, 'VALIDATION_ERROR');
      assert.match(c.json.message, /截止时间必须晚于起始时间/);

      const d = await req('POST', `/api/v1/v2/admin/exams/library/${L1.id}/publish`, {
        token: admin,
        body: { startAt: iso8(now0 + 2 * 3600e3), endAt: iso8(now0 + 2 * 3600e3) }
      });
      assert.equal(d.status, 400, `截止等于开始应 400：${d.text.slice(0, 200)}`);
      assert.match(d.json.message, /截止时间必须晚于起始时间/);

      const item = await getLibrary(L1.id);
      assert.equal(item.status, 'draft', '校验失败后试卷应保持待发布');
      assert.equal(item.publishedExamId || '', '');
      assert.equal(item.startAt || '', '');
      assert.equal(item.endAt || '', '');
    });

    await test('发布带时间：试卷库、学生大厅/详情/题库周考同步显示考试开始与截止时间（未开始）', async () => {
      const startMs = now0 + 2 * 3600e3;
      const endMs = now0 + 3 * 3600e3;
      const r = await req('POST', `/api/v1/v2/admin/exams/library/${L1.id}/publish`, {
        token: admin,
        body: { startAt: iso8(startMs), endAt: iso8(endMs) }
      });
      assert.equal(r.json && r.json.code, 'OK', `发布失败：${r.text.slice(0, 300)}`);
      const item = r.json.data.item;
      const exam = r.json.data.exam;
      examId1 = exam.id;
      const wantStart = new Date(startMs).toISOString();
      const wantEnd = new Date(endMs).toISOString();
      assert.equal(item.status, 'published');
      assert.equal(new Date(item.startAt).getTime(), startMs, '试卷库条目开始时间应与设置一致');
      assert.equal(new Date(item.endAt).getTime(), endMs, '试卷库条目截止时间应与设置一致');
      assert.equal(new Date(exam.startAt).getTime(), startMs, '考试开始时间应与设置一致');
      assert.equal(new Date(exam.endAt).getTime(), endMs, '考试截止时间应与设置一致');
      assert.equal(new Date(item.startAt).toISOString(), wantStart);
      assert.equal(new Date(item.endAt).toISOString(), wantEnd);

      const lib = await getLibrary(L1.id);
      assert.equal(new Date(lib.startAt).getTime(), startMs);
      assert.equal(new Date(lib.endAt).getTime(), endMs);
      assert.equal(lib.publishedExamId, examId1);

      const { hall, exam: card } = await hallExam(s1, examId1);
      assert.ok(card, '学生大厅应出现新发布的考试');
      assert.ok(hall.serverNow, '大厅应下发 serverNow 供客户端校准时间');
      assert.ok(Number.isFinite(new Date(hall.serverNow).getTime()));
      assert.equal(new Date(card.startAt).getTime(), startMs);
      assert.equal(new Date(card.endAt).getTime(), endMs);
      assert.equal(card.phase, 'upcoming', '未到开始时间阶段应为 upcoming');
      assert.equal(card.unlocked, false, '未开始应锁定');
      assert.equal(card.lockReason, '尚未到考试开始时间');

      const detail = await examDetail(s1, examId1);
      assert.equal(new Date(detail.startAt).getTime(), startMs);
      assert.equal(new Date(detail.endAt).getTime(), endMs);
      assert.equal(detail.phase, 'upcoming');
      assert.equal(detail.unlocked, false);
      assert.equal(detail.lockReason, '尚未到考试开始时间');

      const ch = await bankChapter(s1);
      assert.ok(ch, '学生题库应包含该章节');
      assert.equal(ch.weeklyExamId, examId1);
      assert.equal(new Date(ch.examStartAt).getTime(), startMs, '学生题库章节应同步 examStartAt');
      assert.equal(new Date(ch.examEndAt).getTime(), endMs, '学生题库章节应同步 examEndAt');

      const att = await req('POST', `/api/v1/exams/${examId1}/attempts`, { token: s1, body: {} });
      assert.notEqual(att.json && att.json.code, 'OK', '未到开始时间不应允许开考');
      assert.equal(att.json.message, '尚未到考试开始时间');
    });

    await test('调整考试时间至开放中：学生大厅/详情/题库立即同步，学生可正常开考', async () => {
      const t = Date.now();
      const startMs = t - 5 * 60e3;
      const endMs = t + 2 * 3600e3;
      const r = await patchSchedule(L1.id, { startAt: iso8(startMs), endAt: iso8(endMs) });
      assert.equal(r.json && r.json.code, 'OK', `调整时间失败：${r.text.slice(0, 300)}`);
      assert.equal(new Date(r.json.data.item.startAt).getTime(), startMs);
      assert.equal(new Date(r.json.data.item.endAt).getTime(), endMs);
      assert.equal(r.json.data.exam.id, examId1);
      assert.equal(new Date(r.json.data.exam.startAt).getTime(), startMs);
      assert.equal(new Date(r.json.data.exam.endAt).getTime(), endMs);

      const lib = await getLibrary(L1.id);
      assert.equal(new Date(lib.startAt).getTime(), startMs, '试卷库列表应显示新开始时间');
      assert.equal(new Date(lib.endAt).getTime(), endMs, '试卷库列表应显示新截止时间');

      const { exam: card } = await hallExam(s1, examId1);
      assert.equal(new Date(card.startAt).getTime(), startMs, '学生大厅应同步新开始时间');
      assert.equal(new Date(card.endAt).getTime(), endMs, '学生大厅应同步新截止时间');
      assert.equal(card.phase, 'ongoing', '开放窗口内阶段应为 ongoing');
      assert.equal(card.unlocked, true);
      assert.equal(card.lockReason, '');

      const detail = await examDetail(s1, examId1);
      assert.equal(new Date(detail.startAt).getTime(), startMs);
      assert.equal(new Date(detail.endAt).getTime(), endMs);
      assert.equal(detail.phase, 'ongoing');
      assert.equal(detail.unlocked, true);
      assert.equal(detail.lockReason, '');

      const ch = await bankChapter(s1);
      assert.equal(new Date(ch.examStartAt).getTime(), startMs);
      assert.equal(new Date(ch.examEndAt).getTime(), endMs);

      const st = await req('POST', `/api/v1/exams/${examId1}/attempts`, { token: s1, body: {} });
      assert.equal(st.json && st.json.code, 'OK', `开放后应可开考：${st.text.slice(0, 200)}`);
      assert.equal(st.json.data.resumed, false);
      /* 答卷截止 = min(开考 + 20 分钟, 截止)：此时距场次截止还有 2 小时，应按考试时长（开考后约 20 分钟）截止 */
      const dl = new Date(st.json.data.deadlineAt).getTime();
      assert.ok(dl > t + 19 * 60e3 && dl < t + 21 * 60e3, `答卷截止应为开考+20分钟（约 20 分钟后），实际 ${st.json.data.deadlineAt}`);
      assert.ok(dl < endMs, '答卷截止不得晚于场次截止');
      attId1 = st.json.data.attemptId;
    });

    await test('缩短截止时间：进行中答卷与新开考答卷的截止时间均同步到新截止（且不晚于开考+时长）', async () => {
      const t = Date.now();
      const startMs = t - 5 * 60e3;
      const endMs = t + 5 * 60e3;
      const r = await patchSchedule(L1.id, { startAt: iso8(startMs), endAt: iso8(endMs) });
      assert.equal(r.json && r.json.code, 'OK', `缩短截止失败：${r.text.slice(0, 300)}`);
      assert.ok(r.json.data.exam.adjustedAttempts >= 1, '应同步调整进行中的答卷');
      assert.equal(new Date(r.json.data.exam.endAt).getTime(), endMs);

      const { exam: card } = await hallExam(s1, examId1);
      assert.equal(new Date(card.endAt).getTime(), endMs, '学生大厅截止时间应同步为更早的新截止');
      assert.equal(card.phase, 'ongoing');

      const attId = attId1;
      assert.ok(attId, '第一位学生应有进行中的答卷');
      const att = await req('GET', `/api/v1/attempts/${attId}`, { token: s1 });
      assert.equal(att.json && att.json.code, 'OK', `读取答卷失败：${att.text.slice(0, 160)}`);
      assert.equal(att.json.data.status, 'answering');
      const attDl = new Date(att.json.data.deadlineAt).getTime();
      assert.ok(Math.abs(attDl - endMs) <= 1500, `进行中答卷截止应重算为新截止（${new Date(endMs).toISOString()}），实际 ${att.json.data.deadlineAt}`);
      assert.ok(att.json.data.remainSeconds <= Math.ceil((endMs - t) / 1000) + 1, '剩余时间应按新截止收敛');

      /* 截止前保存仍可成功 */
      const qid = att.json.data.questions && att.json.data.questions[0] && att.json.data.questions[0].qid;
      if (qid) {
        const p = await req('PATCH', `/api/v1/attempts/${attId}/answers`, { token: s1, body: { answers: { [qid]: 'A' } } });
        assert.equal(p.json && p.json.code, 'OK', `截止前保存应成功：${p.text.slice(0, 160)}`);
      }

      /* 第二位学生此时开考：同样按新截止截断（约 5 分钟后，而不是 20 分钟后） */
      const st2 = await req('POST', `/api/v1/exams/${examId1}/attempts`, { token: s2, body: {} });
      assert.equal(st2.json && st2.json.code, 'OK', `第二位学生应可开考：${st2.text.slice(0, 200)}`);
      const dl2 = new Date(st2.json.data.deadlineAt).getTime();
      assert.ok(Math.abs(dl2 - endMs) <= 1500, `新开考答卷截止应为场次截止，实际 ${st2.json.data.deadlineAt}`);
    });

    await test('截止时间调到过去：考试结束，学生端锁定/禁考，进行中答卷自动截止', async () => {
      const t = Date.now();
      const startMs = t - 2 * 3600e3;
      const endMs = t - 60e3;
      const r = await patchSchedule(L1.id, { startAt: iso8(startMs), endAt: iso8(endMs) });
      assert.equal(r.json && r.json.code, 'OK', `调整到过去失败：${r.text.slice(0, 300)}`);
      assert.ok(r.json.data.exam.adjustedAttempts >= 1, '进行中答卷应被同步重算');

      const { exam: card } = await hallExam(s1, examId1);
      assert.equal(new Date(card.startAt).getTime(), startMs);
      assert.equal(new Date(card.endAt).getTime(), endMs);
      assert.equal(card.phase, 'ended', '超过截止后阶段应为 ended');
      assert.equal(card.unlocked, false);
      assert.equal(card.lockReason, '考试已结束');

      const detail = await examDetail(s1, examId1);
      assert.equal(detail.phase, 'ended');
      assert.equal(detail.unlocked, false);
      assert.equal(detail.lockReason, '考试已结束');

      /* 进行中答卷：读取即按超时自动交卷，保存答案被拒绝 */
      const attId = attId1;
      assert.ok(attId, '应能查到第一位学生的答卷');
      const att = await req('GET', `/api/v1/attempts/${attId}`, { token: s1 });
      assert.equal(att.json && att.json.code, 'OK', `答卷读取失败：${att.text.slice(0, 160)}`);
      assert.notEqual(att.json.data.status, 'answering', '截止后答卷不应仍处于作答中');
      assert.equal(att.json.data.submitCause, 'deadline_auto', '超过截止应由服务端按超时自动交卷');
      assert.equal(att.json.data.remainSeconds, 0);
      const qid = att.json.data.questions && att.json.data.questions[0] && att.json.data.questions[0].qid;
      if (qid) {
        const p = await req('PATCH', `/api/v1/attempts/${attId}/answers`, { token: s1, body: { answers: { [qid]: 'B' } } });
        assert.equal(p.status, 409, `截止后保存应 409：${p.text.slice(0, 160)}`);
        assert.equal(p.json.code, 'DEADLINE_EXCEEDED');
      }

      /* 未开考学生：直接拒绝开考 */
      const st3 = await req('POST', `/api/v1/exams/${examId1}/attempts`, { token: s3, body: {} });
      assert.notEqual(st3.json && st3.json.code, 'OK', '已结束的考试不应允许新开考');
      assert.equal(st3.json.message, '考试已结束');

      /* 已提交的答卷再次开考同样被拒 */
      const st1again = await req('POST', `/api/v1/exams/${examId1}/attempts`, { token: s1, body: {} });
      assert.notEqual(st1again.json && st1again.json.code, 'OK');
      assert.equal(st1again.json.message, '考试已结束');
    });

    let L2 = null;
    let examId2 = '';
    let endMs2 = 0;
    await test('延长截止时间不会突破考试时长上限：答卷截止始终为 min(开考 + 时长, 截止)', async () => {
      const now = Date.now();
      L2 = await createLibrary(`时长上限验收卷·${now.toString().slice(-6)}`);
      const pub = await req('POST', `/api/v1/v2/admin/exams/library/${L2.id}/publish`, {
        token: admin,
        body: { startAt: iso8(now - 2 * 60e3), endAt: iso8(now + 1 * 3600e3) }
      });
      assert.equal(pub.json && pub.json.code, 'OK', `发布 L2 失败：${pub.text.slice(0, 200)}`);
      examId2 = pub.json.data.exam.id;
      const st = await req('POST', `/api/v1/exams/${examId2}/attempts`, { token: s2, body: {} });
      assert.equal(st.json && st.json.code, 'OK', `S2 开考 L2 失败：${st.text.slice(0, 200)}`);
      const attId = st.json.data.attemptId;
      const dl0 = new Date(st.json.data.deadlineAt).getTime();
      const started0 = Date.now();

      const newEnd = now + 3 * 24 * 3600e3;
      endMs2 = newEnd;
      const r = await patchSchedule(L2.id, { startAt: iso8(now - 2 * 60e3), endAt: iso8(newEnd) });
      assert.equal(r.json && r.json.code, 'OK', `延长截止失败：${r.text.slice(0, 200)}`);
      assert.ok(r.json.data.exam.adjustedAttempts >= 1);

      const att = await req('GET', `/api/v1/attempts/${attId}`, { token: s2 });
      assert.equal(att.json.data.status, 'answering');
      const dl1 = new Date(att.json.data.deadlineAt).getTime();
      /* 开考后 20 分钟截止，未被延长到场次截止（3 天后） */
      assert.ok(dl1 < newEnd - 3600e3, `答卷截止不应被延长到场次截止，实际 ${att.json.data.deadlineAt}`);
      assert.ok(Math.abs(dl1 - dl0) <= 1500 || Math.abs(dl1 - (started0 + 20 * 60e3)) <= 3000, '答卷截止应保持开考 + 时长');

      const { exam: card } = await hallExam(s2, examId2);
      assert.equal(new Date(card.endAt).getTime(), newEnd, '学生大厅应展示延长后的场次截止');
      assert.equal(card.phase, 'ongoing');
      /* 尝试保存仍成功（未超时） */
      const attDetail = att.json.data;
      const qid = attDetail.questions && attDetail.questions[0] && attDetail.questions[0].qid;
      if (qid) {
        const p = await req('PATCH', `/api/v1/attempts/${attId}/answers`, { token: s2, body: { answers: { [qid]: 'A' } } });
        assert.equal(p.json && p.json.code, 'OK', `延长截止后保存应成功：${p.text.slice(0, 160)}`);
      }
    });

    await test('调整接口参数校验：未发布/不存在/缺字段/格式错误/截止不晚于开始', async () => {
      const now = Date.now();
      const L3 = await createLibrary(`校验验收卷·${now.toString().slice(-6)}`);
      const draft = await patchSchedule(L3.id, { startAt: iso8(now + 3600e3), endAt: iso8(now + 7200e3) });
      assert.equal(draft.json && draft.json.code, 'BUSINESS_ERROR', `未发布试卷不应允许调整时间：${draft.text.slice(0, 200)}`);
      assert.match(draft.json.message, /仅已发布的试卷/);

      const missing = await patchSchedule(L2.id, { startAt: iso8(now + 3600e3) });
      assert.equal(missing.status, 400, `缺少截止时间应 400：${missing.text.slice(0, 200)}`);
      assert.equal(missing.json.code, 'VALIDATION_ERROR');
      assert.match(missing.json.message, /请设置考试开始时间和截止时间/);

      const missingStart = await patchSchedule(L2.id, { startAt: '', endAt: iso8(now + 7200e3) });
      assert.equal(missingStart.status, 400);
      assert.match(missingStart.json.message, /请设置考试开始时间和截止时间/);

      const badStart = await patchSchedule(L2.id, { startAt: 'bad', endAt: iso8(now + 7200e3) });
      assert.equal(badStart.status, 400);
      assert.match(badStart.json.message, /起始时间格式不正确/);

      const badEnd = await patchSchedule(L2.id, { startAt: iso8(now + 3600e3), endAt: 'bad' });
      assert.equal(badEnd.status, 400);
      assert.match(badEnd.json.message, /截止时间格式不正确/);

      const reversed = await patchSchedule(L2.id, { startAt: iso8(now + 7200e3), endAt: iso8(now + 3600e3) });
      assert.equal(reversed.status, 400);
      assert.match(reversed.json.message, /截止时间必须晚于起始时间/);

      const same = await patchSchedule(L2.id, { startAt: iso8(now + 3600e3), endAt: iso8(now + 3600e3) });
      assert.equal(same.status, 400);
      assert.match(same.json.message, /截止时间必须晚于起始时间/);

      const notFound = await patchSchedule('pl_not_exist_xxx', { startAt: iso8(now + 3600e3), endAt: iso8(now + 7200e3) });
      assert.equal(notFound.status, 404, `不存在应 404：${notFound.text.slice(0, 200)}`);
      assert.equal(notFound.json.code, 'NOT_FOUND');

      /* 校验失败后原时间保持不变 */
      const lib2 = await getLibrary(L2.id);
      assert.equal(new Date(lib2.endAt).getTime(), endMs2, '校验失败不应改动已保存的截止时间');
      const { exam: card } = await hallExam(s2, examId2);
      assert.equal(card.phase, 'ongoing', '校验失败不应影响已生效的考试时间');
    });

    await test('旧数据兼容：已发布试卷库条目缺少时间时，列表从关联考试回填开始/截止时间', async () => {
      await srv.stop();
      const domainFile = path.join(srv.dataDir, 'v2-domain.json');
      const domain = JSON.parse(fs.readFileSync(domainFile, 'utf8'));
      const hit = (domain.paperLibrary || []).find((x) => x.id === L2.id);
      assert.ok(hit, '落盘数据应包含已发布试卷');
      delete hit.startAt;
      delete hit.endAt;
      fs.writeFileSync(domainFile, JSON.stringify(domain, null, 2));
      srv = await boot2Existing(srv.dataDir);
      const admin2 = await srv.login('admin');
      const r = await srv.req('GET', '/api/v1/v2/admin/exams/library?status=all', { token: admin2 });
      assert.equal(r.json && r.json.code, 'OK', `重启后读取试卷库失败：${r.text.slice(0, 200)}`);
      const item = (r.json.data.items || []).find((x) => x.id === L2.id);
      assert.ok(item, '应能查到已发布试卷');
      assert.ok(item.startAt && item.endAt, '缺少时间的旧条目应从关联考试回填时间');
      const bound = (domain.boundExams || []).find((e) => e.id === item.publishedExamId);
      assert.ok(bound, '关联考试应存在');
      assert.equal(new Date(item.startAt).getTime(), new Date(bound.startAt).getTime());
      assert.equal(new Date(item.endAt).getTime(), new Date(bound.endAt).getTime());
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

/** 用已有数据目录重启服务（不覆盖数据） */
async function boot2Existing(dataDir) {
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.dirname(BFF_DIR),
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: PASSWORD,
      YJ_AI_GRADING_ENABLED: '0',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${PORT}`;
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 25000) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* waiting */ }
    await sleep(200);
  }
  if (!ready) {
    child.kill();
    throw new Error(`服务重启超时：${logs.join('').slice(-600)}`);
  }
  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text };
  }
  async function login(account) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password: PASSWORD } });
    const token = r.json && r.json.data && r.json.data.accessToken;
    assert.ok(token, `重启后登录失败 ${account}: ${r.text.slice(0, 200)}`);
    return token;
  }
  return { child, req, login, dataDir, logs, stop: async () => { child.kill(); await sleep(300); } };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

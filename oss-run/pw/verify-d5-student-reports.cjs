/* 专项验证（API 级）：D-5 v2 学员报告列表 / 详情去掉演示兜底值（不再为未参考考试编造 84 分等）
 * 隔离数据副本 + 独立端口 18173；不改动线上与主数据。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const STAMP = Date.now().toString(36).slice(-5);
const DATA = path.join(TMP, `verify-d5-${STAMP}`);
const PORT = 18173;
const API_BASE = `http://127.0.0.1:${PORT}`;
const OUT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-account-exam-sync';

const results = [];
const facts = {};
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra: String(extra || '') });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + String(extra).slice(0, 240) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const copyTree = (src, dst) => {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
};
const readV2 = () => {
  const j = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
  return j.s || j;
};
async function api(method, p, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(API_BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json, code: json && json.code, data: json && json.data };
}
async function login(account, password) {
  const r = await api('POST', '/api/v1/auth/password/login', '', { account, password });
  return (r.data && r.data.accessToken) || '';
}

(async () => {
  copyTree(path.join(BFF, 'data'), DATA);
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_AI_GRADING_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', (d) => { log += String(d); });
  server.stderr.on('data', (d) => { log += String(d); });
  try {
    let up = false;
    for (let i = 0; i < 100; i += 1) {
      try { const r = await fetch(`${API_BASE}/api/v1/health`); if (r.ok) { up = true; break; } } catch { /* wait */ }
      await sleep(250);
    }
    check('S0 隔离服务启动', up, up ? '' : log.slice(-200));
    if (!up) return;

    const stuToken = await login('2023011', '123456');
    const stu2Token = await login('2023012', '123456');
    check('S1 学员 2023011 / 2023012 API 登录', !!stuToken && !!stu2Token);

    const v2 = readV2();
    const lbMine = (v2.leaderboard || []).filter((r) => r.userId === 'u_stu1');
    facts.leaderboardMine = lbMine.map((r) => ({ examId: r.examId, attemptId: r.attemptId, score: r.score }));

    /* 列表 */
    const list = await api('GET', '/api/v1/v2/student/reports', stuToken);
    const items = (list.data || {}).items || [];
    facts.listStatus = list.status;
    facts.listItems = items.map((x) => ({ attemptId: x.attemptId, examId: x.examId, score: x.score, rank: x.rank, totalParticipants: x.totalParticipants, wrongCount: x.wrongCount }));
    check('D5-1 报告列表仅包含当前学员真实参加过的考试（条数 = 榜单中本人记录涉及场次）',
      list.status === 200 && items.length === new Set(lbMine.map((r) => r.examId)).size,
      `items=${items.length} expected=${new Set(lbMine.map((r) => r.examId)).size}`);
    check('D5-2 报告列表每条 attemptId 均来自真实榜单记录（无 att_{examId}_{userId} 合成兜底）',
      items.length > 0 && items.every((x) => lbMine.some((r) => r.attemptId === x.attemptId && r.examId === x.examId)),
      items.map((x) => x.attemptId).join(','));
    check('D5-3 报告列表分数均与榜单一致（无 84 分兜底）',
      items.length > 0 && items.every((x) => Number(x.score) === Number((lbMine.find((r) => r.attemptId === x.attemptId) || {}).score)),
      items.map((x) => `${x.score}`).join(','));
    const unattempted = (v2.boundExams || []).filter((e) => !lbMine.some((r) => r.examId === e.id)).map((e) => e.id);
    check('D5-4 未参考的绑定考试不出现在报告列表中', unattempted.every((id) => !items.some((x) => x.examId === id)),
      `unattempted=${unattempted.join(',')}`);

    /* 详情：真实有答卷记录的场次（score=0 的真实 attempt） */
    const realRow = lbMine.find((r) => r.attemptId === 'att_mxr3990771dd') || lbMine[0];
    const det = await api('GET', `/api/v1/v2/student/reports/${realRow.attemptId}`, stuToken);
    const dd = det.data || {};
    facts.detail = {
      status: det.status,
      totalScore: dd.totalScore,
      fullScore: dd.fullScore,
      rank: dd.rank,
      totalParticipants: dd.totalParticipants,
      detailsLen: (dd.details || []).length,
      awardedSum: (dd.details || []).reduce((s, d) => s + Number(d.awarded || 0), 0),
      answerNonNull: (dd.details || []).filter((d) => d.answer !== null && d.answer !== undefined && d.answer !== '').length,
      analysisNonNull: (dd.details || []).filter((d) => !!d.analysis).length,
      answerReleased: dd.answerReleased,
      answersLocked: dd.answersLocked
    };
    check('D5-5 报告详情分数 = 真实榜单分数（不再兜底 86 分）', det.status === 200 && Number(dd.totalScore) === Number(realRow.score),
      `totalScore=${dd.totalScore} lb=${realRow.score}`);
    check('D5-6 报告详情逐题得分合计 = 总分（数据自洽）',
      (dd.details || []).length > 0 && Math.abs((dd.details || []).reduce((s, d) => s + Number(d.awarded || 0), 0) - Number(dd.totalScore)) < 0.05,
      `sum=${facts.detail.awardedSum} total=${dd.totalScore}`);
    const rowCount = (v2.leaderboard || []).filter((r) => r.examId === realRow.examId).length;
    check('D5-7 报告详情参考人数 = 该场真实榜单人数（不再兜底 5 人）', Number(dd.totalParticipants) === rowCount,
      `totalParticipants=${dd.totalParticipants} lbRows=${rowCount}`);
    check('D5-8 报告详情（D-1 口径）交卷后答案与解析可见', dd.answerReleased === true && dd.answersLocked === false
      && facts.detail.answerNonNull === facts.detail.detailsLen && facts.detail.analysisNonNull === facts.detail.detailsLen,
      JSON.stringify({ released: dd.answerReleased, locked: dd.answersLocked, answers: facts.detail.answerNonNull, total: facts.detail.detailsLen }));

    /* 详情：不存在的合成 attemptId（含本人 userId）→ 404，不再编造报告 */
    const fake = await api('GET', `/api/v1/v2/student/reports/att_${unattempted[0] || 'ex_fake'}_u_stu1`, stuToken);
    facts.fakeDetail = { status: fake.status, code: fake.code, message: fake.json && fake.json.message };
    check('D5-9 未参考场次的报告详情返回 404（不再编造 86 分报告）', fake.status === 404 && fake.code === 'NOT_FOUND',
      JSON.stringify(facts.fakeDetail));

    /* 越权：查看他人真实报告记录仍 403 */
    const other = (v2.leaderboard || []).find((r) => r.userId === 'u_stu2');
    const forbidden = await api('GET', `/api/v1/v2/student/reports/${other.attemptId}`, stuToken);
    facts.forbidden = { status: forbidden.status, code: forbidden.code };
    check('D5-10 学员查看他人报告仍被 403 拒绝（越权保护保留）', forbidden.status === 403 && forbidden.code === 'FORBIDDEN',
      JSON.stringify(facts.forbidden));

    /* 另一学员列表不串数据 */
    const list2 = await api('GET', '/api/v1/v2/student/reports', stu2Token);
    const items2 = (list2.data || {}).items || [];
    const lb2 = (v2.leaderboard || []).filter((r) => r.userId === 'u_stu2');
    check('D5-11 另一学员的报告列表只含其本人记录', list2.status === 200 && items2.length === new Set(lb2.map((r) => r.examId)).size
      && items2.every((x) => lb2.some((r) => r.attemptId === x.attemptId)),
      `items=${items2.length} expected=${new Set(lb2.map((r) => r.examId)).size}`);
  } catch (e) {
    check('脚本执行未抛异常', false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e));
  } finally {
    server.kill();
    await sleep(300);
    const passed = results.filter((r) => r.pass).length;
    const report = { at: new Date().toISOString(), passed, total: results.length, facts, results };
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'd5-student-reports-report.json'), JSON.stringify(report, null, 2), 'utf8');
    console.log(`\nRESULT ${passed}/${results.length} PASS`);
  }
})();

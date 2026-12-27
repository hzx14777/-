/* 补充验证（API 级）：管理员端「批量导入」生成的学员账号 → 能否参加已发布考试 / 答题与刷题是否同步到教师端
 * 背景：单条创建会写 v2-domain.json 的 studentsMeta；批量导入只写 DB.users。
 * 本脚本核对：导入账号登录、可见考试、开考交卷、落库、教师端成员列表/个人主页是否可见。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const STAMP = Date.now().toString(36).slice(-5);
const DATA = path.join(TMP, `import-account-sync-${STAMP}`);
const PORT = 18172;
const API_BASE = `http://127.0.0.1:${PORT}`;
const OUT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-account-exam-sync';
const ACC = `imp${STAMP}01`;
const NAME = `导入验收学员${STAMP}`;
const PWD = 'Abc@12345678';
const BANK = 'bank_plan_3ffedf5f_w01';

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
const readDb = () => JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8'));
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
    check('S0 隔离服务启动（导入账号补充验证）', up, up ? '' : log.slice(-200));
    if (!up) return;

    const adminToken = await login('admin', '123456');
    const teacherToken = await login('T1001', '123456');
    check('S1 管理员 / 教师 API 登录', !!adminToken && !!teacherToken);

    /* 1) 管理员端批量导入 1 个学员（CSV 文本） */
    const csv = `账号,姓名,角色,密码,班级\r\n${ACC},${NAME},学生,${PWD},cls_2026_wa2`;
    const imp = await api('POST', '/api/v1/accounts/import', adminToken, { csv });
    const impSum = ((imp.data || {}).summary) || {};
    facts.importSummary = impSum;
    check('IMP1 管理员端批量导入 1 个学员账号成功', imp.status === 200 && impSum.created === 1,
      JSON.stringify(impSum));
    await sleep(900);

    /* 2) 导入账号登录 + 数据落点 */
    const stuToken = await login(ACC, PWD);
    const db1 = readDb();
    const v2a = readV2();
    const user = (db1.users || []).find((u) => u.account === ACC);
    facts.importedUser = user ? { id: user.id, account: user.account, role: user.role, classId: user.classId } : null;
    const meta = (v2a.studentsMeta || []).find((x) => x.studentNo === ACC || (user && x.userId === user.id));
    facts.inStudentsMeta = !!meta;
    check('IMP2 导入账号可用行内口令登录；账号落在 DB.users（student/cls_2026_wa2）', !!stuToken && !!user && user.role === 'student' && user.classId === 'cls_2026_wa2',
      `login=${!!stuToken} user=${!!user}`);
    check('IMP3 导入账号写入 studentsMeta（D-4 修复后应写入真实学员元数据）', !!meta && meta.classId === 'cls_2026_wa2' && !!meta.realName,
      `inStudentsMeta=${!!meta} classId=${meta && meta.classId} realName=${meta && meta.realName}`);

    /* 3) 导入账号是否能看到 / 参加已发布考试（选一场当前开放中的已发布考试） */
    const dbNow = readDb();
    const hall = await api('GET', '/api/v1/hall', stuToken);
    const hallExams = (hall.data && (hall.data.exams || hall.data.items)) || [];
    facts.hallExamsCount = hallExams.length;
    check('IMP4 导入账号可读取学生端考试大厅（/api/v1/hall 200）', hall.status === 200 && Array.isArray(hallExams), `exams=${hallExams.length}`);
    const now = Date.now();
    const openExam = (dbNow.exams || []).find((e) => e.status === 'published' && e.startAt && e.endAt
      && new Date(e.startAt).getTime() <= now && new Date(e.endAt).getTime() > now + 10 * 60000 && e.paperId);
    facts.openExam = openExam ? { id: openExam.id, title: openExam.title, endAt: openExam.endAt } : null;
    if (!openExam) {
      check('IMP5 存在当前可开考的已发布考试', false, '隔离数据中未找到 startAt<=now<endAt 的已发布考试');
      return;
    }
    const inHall = hallExams.some((e) => e.id === openExam.id);
    check('IMP5 导入账号在考试大厅能看到当前开放的已发布考试', inHall, openExam.title);
    const start = await api('POST', `/api/v1/exams/${openExam.id}/attempts`, stuToken, {});
    const attemptId = start.data && start.data.attemptId;
    facts.startAttempt = { status: start.status, code: start.code, attemptId: attemptId || '', message: (start.json && start.json.message) || '' };
    check('IMP6 导入账号可开始考试（POST /exams/:id/attempts 返回 attemptId）', start.status === 200 && !!attemptId, JSON.stringify(facts.startAttempt));
    if (!attemptId) return;

    /* 4) 交卷（空卷，仅验证链路）→ 落库 → 教师端是否可见 */
    const submit = await api('POST', `/api/v1/attempts/${attemptId}/submit`, stuToken, { answers: {} });
    check('IMP7 导入账号可交卷（POST /attempts/:id/submit 200）', submit.status === 200 && !!(submit.data && (submit.data.attemptId || submit.data.status)),
      JSON.stringify({ status: submit.status, code: submit.code, attemptStatus: submit.data && submit.data.status }));
    await sleep(1100);
    const db2 = readDb();
    const v2b = readV2();
    const att = (db2.attempts || []).find((a) => a.id === attemptId);
    const lb = (v2b.leaderboard || []).find((r) => r.attemptId === attemptId);
    facts.attempt = att ? { status: att.status, totalScore: att.totalScore, userId: att.userId } : null;
    facts.leaderboard = lb ? { score: lb.score, userId: lb.userId, realName: lb.realName } : null;
    check('IMP8 导入账号答卷落库 db.attempts 且成绩同步进 leaderboard', !!att && !!lb && lb.userId === (user && user.id),
      JSON.stringify({ att: facts.attempt, lb: facts.leaderboard }));

    const members = await api('GET', '/api/v1/v2/teacher/members', teacherToken);
    const inMembers = ((members.data && members.data.items) || []).some((x) => x.userId === (user && user.id) || x.studentNo === ACC);
    facts.teacherMembersContainsImported = inMembers;
    check('IMP9 教师端成员列表 /teacher/members 出现该导入学员（成绩/刷题可同步展示的前提）', inMembers,
      `contains=${inMembers}；false 说明成绩已入 leaderboard 但班级成员/学情不展示（导入不写 studentsMeta 的后果）`);
    const profile = await api('GET', `/api/v1/v2/teacher/members/${user.id}/profile`, teacherToken);
    facts.teacherProfileStatus = profile.status;
    check('IMP10 教师端学员个人主页 /teacher/members/:id/profile 可打开', profile.status === 200 && !!(profile.data && profile.data.student),
      `status=${profile.status} code=${profile.code || ''}`);
    const ov = await api('GET', '/api/v1/v2/teacher/overview', teacherToken);
    const stuOv = ((ov.data && ov.data.students) || []).find((x) => x.userId === (user && user.id));
    check('IMP11 教师端学情 /teacher/overview 的学员明细包含该导入学员', !!stuOv, stuOv ? 'yes' : 'no（学情人数与参考统计里缺该学员）');

    /* 5) 导入账号刷题 → 进度落库 → 教师端是否可见 */
    const qs = JSON.parse(fs.readFileSync(path.join(BFF, 'data', 'v2-banks', `${BANK}.json`), 'utf8'));
    const q1 = (Array.isArray(qs) ? qs : qs.questions || []).find((q) => q.type === 'judge');
    const praw = await api('POST', `/api/v1/v2/student/banks/${BANK}/practice`, stuToken, { questionId: q1.id, answer: q1.answer });
    await sleep(1000);
    const v2c = readV2();
    const prog = (((v2c.practiceProgress || {})[user.id] || {})[BANK] || {});
    facts.practiceProgress = { practiced: (prog.practicedIds || []).length, correct: (prog.correctIds || []).length, qid: q1.id };
    check('IMP12 导入账号刷题成功且进度落库 practiceProgress', praw.status === 200 && (praw.data || {}).correct === true && (prog.practicedIds || []).length === 1,
      JSON.stringify(facts.practiceProgress));
    const members2 = await api('GET', '/api/v1/v2/teacher/members', teacherToken);
    const inMembers2 = ((members2.data && members2.data.items) || []).some((x) => x.userId === user.id);
    check('IMP13 导入账号的刷题进度同步到教师端成员/学情列表', inMembers2,
      inMembers2 ? 'yes' : 'no（进度已落库、SSE 也广播了，但教师端成员/学情列表按 studentsMeta 取人，看不到该学员）');
  } catch (e) {
    check('补充脚本执行未抛异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    server.kill();
    await sleep(300);
  }
  const failed = results.filter((r) => !r.pass);
  const out = { at: new Date().toISOString(), dataDir: DATA, facts, summary: { total: results.length, passed: results.length - failed.length, failed: failed.length }, results };
  fs.writeFileSync(path.join(OUT_DIR, 'import-account-report.json'), JSON.stringify(out, null, 2), 'utf8');
  console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
  process.exit(0);
})();

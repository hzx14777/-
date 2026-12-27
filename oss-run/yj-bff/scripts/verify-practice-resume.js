'use strict';
/**
 * 学员端「继续刷题」保留进度与做题痕迹 后端验收脚本
 *
 * 覆盖：
 * 1) 历史进度（只有 practicedIds / correctIds）无 session 时，按错题本 myLastAnswer 回填做题痕迹，
 *    续刷位置定位到第一道未练题；
 * 2) 首次作答写入本轮痕迹并保留历史痕迹；重选（checkOnly）只更新最新选择与最新判定，
 *    不改写首次判定、不重复记练习次数 / 错题次数；
 * 3) PUT /session 保存退出前所在题目与草稿答案，GET 接口原样恢复（含未提交的多选草稿）；
 * 4) clientAt 防乱序：较早动作时刻的请求不覆盖较新的位置与答案；
 * 5) DELETE /session（再刷一轮）清空本轮痕迹且不回填历史进度，累计练习进度保留；
 * 6) 客户端评分字段被拒绝；非学员角色被拒绝。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-practice-resume.js
 * 零外部依赖：临时数据目录 + 临时端口，不碰仓库 data/ 与演示库。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const ROOT = path.resolve(BFF_DIR, '..');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const PORT = 18131;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(ROOT, '..', '.workbuddy', 'tmp', `practice-resume-${Date.now()}`);
const BANK_W02 = 'bank_plan_3ffedf5f_w02';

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

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    fs.copyFileSync(path.join(BFF_DIR, 'data', f), path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF_DIR, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
  const domainFile = path.join(DATA, 'v2-domain.json');
  const d = JSON.parse(fs.readFileSync(domainFile, 'utf8'));
  d.practiceProgress = d.practiceProgress || {};
  /* 还原截图现场：u_stu1 第02周已练 3 题（J001/J002 答错、J003 答对），退出后没有任何会话痕迹 */
  d.practiceProgress.u_stu1 = d.practiceProgress.u_stu1 || {};
  d.practiceProgress.u_stu1[BANK_W02] = {
    practicedIds: ['W02-J001', 'W02-J002', 'W02-J003'],
    correctIds: ['W02-J003'],
    practicedToday: 3
  };
  d.wrongRewrites = (d.wrongRewrites || []).filter(
    (w) =>
      !(
        w.userId === 'u_stu1' &&
        (w.sourceType || 'bank') === 'bank' &&
        ['W02-J001', 'W02-J002', 'W02-J003', 'W02-J004'].includes(w.qid)
      )
  );
  const mkWrong = (qid) => ({
    id: `wr_test_${qid}`,
    userId: 'u_stu1',
    qid,
    bankId: BANK_W02,
    sourceType: 'bank',
    sourceTitle: '第02周 · 网络通信基础题库',
    type: 'judge',
    myLastAnswer: 'T',
    answer: 'F',
    analysis: '',
    wrongCount: 1,
    rewriteStatus: 'pending',
    rewriteDeadline: new Date(Date.now() + 3 * 86400000).toISOString()
  });
  d.wrongRewrites.unshift(mkWrong('W02-J001'), mkWrong('W02-J002'));
  fs.writeFileSync(domainFile, JSON.stringify(d, null, 2), 'utf8');
}

async function login(account) {
  const res = await fetch(`${BASE}/api/v1/auth/password/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password: '123456' })
  });
  const j = await res.json().catch(() => null);
  return { token: j?.data?.accessToken || '', user: j?.data?.user || null };
}

async function api(method, p, token, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const j = await res.json().catch(() => null);
  return { status: res.status, code: j?.code, data: j?.data, message: j?.message };
}

async function boot() {
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: ROOT,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (d) => (log += String(d)));
  child.stderr.on('data', (d) => (log += String(d)));
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/v1/health`);
      if (r.ok) return child;
    } catch {
      /* 等待启动 */
    }
    await sleep(250);
  }
  child.kill();
  throw new Error(`服务启动超时:\n${log.slice(-800)}`);
}

(async () => {
  prepareData();
  const server = await boot();
  try {
    const stu = await login('2023011');
    assert.ok(stu.token, '学生登录失败');
    const token = stu.token;
    const qUrl = `/api/v1/v2/student/banks/${BANK_W02}/questions?limit=50`;
    const sUrl = `/api/v1/v2/student/banks/${BANK_W02}/session`;
    const pUrl = `/api/v1/v2/student/banks/${BANK_W02}/practice`;

    console.log('\n[1] 历史进度回填 + 续刷位置');
    let g = await api('GET', qUrl, token);
    assert.equal(g.code, 'OK');
    let pg = g.data.progress;
    await test('退出前的进度已恢复：定位到第 4 题（第一道未练题）', () => {
      assert.equal(pg.lastIndex, 3);
      assert.equal(pg.lastQuestionId, 'W02-J004');
      assert.equal(pg.resumed, true);
    });
    await test('已练 3 题均带做题痕迹：答错带我的选择 T，答对带正确选项 T 与参考答案/解析', () => {
      assert.deepEqual(Object.keys(pg.results).sort(), ['W02-J001', 'W02-J002', 'W02-J003']);
      assert.equal(pg.results['W02-J001'].correct, false);
      assert.equal(pg.results['W02-J001'].latestCorrect, false);
      assert.equal(pg.results['W02-J001'].answer, 'F');
      assert.ok(pg.results['W02-J001'].analysis);
      assert.equal(pg.answers['W02-J001'], 'T');
      assert.equal(pg.answers['W02-J002'], 'T');
      assert.equal(pg.results['W02-J003'].correct, true);
      assert.equal(pg.answers['W02-J003'], 'T');
    });
    await test('未作答题目不泄露答案/判定', () => {
      assert.equal(pg.results['W02-J004'], undefined);
      assert.equal(pg.answers['W02-J004'], undefined);
      assert.equal(g.data.questions[3].answer, undefined);
    });

    console.log('\n[2] 作答写入会话并保留历史痕迹');
    const t0 = Date.now();
    let r = await api('POST', pUrl, token, { questionId: 'W02-J004', answer: 'F', index: 3, clientAt: t0 });
    assert.equal(r.code, 'OK');
    assert.equal(r.data.correct, false);
    g = await api('GET', qUrl, token);
    pg = g.data.progress;
    await test('新作答的题目带痕迹，且升级前已练 3 题痕迹未丢失', () => {
      assert.equal(pg.lastQuestionId, 'W02-J004');
      assert.equal(pg.lastIndex, 3);
      assert.deepEqual(Object.keys(pg.results).sort(), ['W02-J001', 'W02-J002', 'W02-J003', 'W02-J004']);
      assert.equal(pg.results['W02-J004'].correct, false);
      assert.equal(pg.answers['W02-J004'], 'F');
    });
    await test('首次作答正常计入错题本（wrongCount=1）', async () => {
      const dom = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
      const w = dom.wrongRewrites.find((x) => x.userId === 'u_stu1' && x.qid === 'W02-J004');
      assert.ok(w);
      assert.equal(w.wrongCount, 1);
    });

    console.log('\n[3] 重选（checkOnly）只更新最新选择，不改首次成绩与错题计数');
    r = await api('POST', pUrl, token, { questionId: 'W02-J004', answer: 'T', checkOnly: true, index: 3, clientAt: t0 + 10 });
    assert.equal(r.code, 'OK');
    assert.equal(r.data.correct, true);
    g = await api('GET', qUrl, token);
    pg = g.data.progress;
    await test('重选正确后：首次判定仍为错，最新判定为对，选中项更新为 T', () => {
      assert.equal(pg.results['W02-J004'].correct, false);
      assert.equal(pg.results['W02-J004'].latestCorrect, true);
      assert.equal(pg.answers['W02-J004'], 'T');
      assert.equal(pg.results['W02-J004'].answer, 'T');
    });
    await test('重选不重复累计练习数 / 错题次数', async () => {
      const dom = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
      const prog = dom.practiceProgress.u_stu1[BANK_W02];
      assert.equal(prog.practicedIds.length, 4);
      assert.equal(prog.practicedToday, 4);
      const w = dom.wrongRewrites.find((x) => x.userId === 'u_stu1' && x.qid === 'W02-J004');
      assert.equal(w.wrongCount, 1);
      assert.equal(prog.session.results['W02-J004'].firstCorrect, false);
      assert.equal(prog.session.results['W02-J004'].latestCorrect, true);
    });
    r = await api('POST', pUrl, token, { questionId: 'W02-J004', answer: 'F', checkOnly: true, index: 3, clientAt: t0 + 20 });
    g = await api('GET', qUrl, token);
    await test('再次重选错误：最新判定回到错，选中项回到 F', () => {
      const x = g.data.progress;
      assert.equal(x.results['W02-J004'].latestCorrect, false);
      assert.equal(x.answers['W02-J004'], 'F');
      assert.equal(x.results['W02-J004'].correct, false);
    });

    console.log('\n[4] 会话保存与乱序防护');
    const t1 = Date.now() + 30;
    r = await api('PUT', sUrl, token, {
      lastIndex: 5,
      lastQuestionId: 'W02-J006',
      answers: { 'W02-J005': ['A', 'B'] },
      clientAt: t1
    });
    assert.equal(r.code, 'OK');
    assert.equal(r.data.saved, true);
    g = await api('GET', qUrl, token);
    pg = g.data.progress;
    await test('保存退出位置与未提交草稿后，读取接口原样恢复', () => {
      assert.equal(pg.lastIndex, 5);
      assert.equal(pg.lastQuestionId, 'W02-J006');
      assert.deepEqual(pg.answers['W02-J005'], ['A', 'B']);
      assert.equal(pg.results['W02-J005'], undefined);
      assert.equal(Object.keys(pg.answers).length, 5);
    });
    r = await api('PUT', sUrl, token, { lastIndex: 1, lastQuestionId: 'W02-J002', answers: { 'W02-J005': ['Z'] }, clientAt: t1 - 5000 });
    assert.equal(r.code, 'OK');
    assert.equal(r.data.saved, false);
    assert.equal(r.data.stale, true);
    g = await api('GET', qUrl, token);
    await test('较早时刻的补发请求不覆盖较新的位置与答案', () => {
      assert.equal(g.data.progress.lastIndex, 5);
      assert.equal(g.data.progress.lastQuestionId, 'W02-J006');
      assert.deepEqual(g.data.progress.answers['W02-J005'], ['A', 'B']);
    });
    r = await api('POST', pUrl, token, { questionId: 'W02-J005', answer: 'F', index: 4, clientAt: t1 - 10000 });
    assert.equal(r.code, 'OK');
    const staleDom = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
    const staleSess = staleDom.practiceProgress.u_stu1[BANK_W02].session;
    await test('较早时刻的作答上报不改写较新的题目位置', () => {
      assert.equal(staleSess.lastQuestionId, 'W02-J006');
      assert.equal(staleSess.lastIndex, 5);
    });

    console.log('\n[5] 再刷一轮：清空本轮痕迹、不回填历史、累计进度保留');
    r = await api('DELETE', sUrl, token);
    assert.equal(r.code, 'OK');
    assert.equal(r.data.reset, true);
    g = await api('GET', qUrl, token);
    pg = g.data.progress;
    await test('重置后回到第 1 题且无做题痕迹', () => {
      assert.equal(pg.lastIndex, 0);
      assert.equal(pg.lastQuestionId, 'W02-J001');
      assert.deepEqual(pg.results, {});
      assert.deepEqual(pg.answers, {});
      assert.equal(pg.resumed, false);
    });
    r = await api('POST', pUrl, token, { questionId: 'W02-J001', answer: 'F', index: 0, clientAt: Date.now() + 100 });
    assert.equal(r.code, 'OK');
    g = await api('GET', qUrl, token);
    pg = g.data.progress;
    await test('新一轮作答只记录本轮题目，不把历史进度当成本轮痕迹回填', () => {
      assert.deepEqual(Object.keys(pg.results), ['W02-J001']);
      assert.equal(pg.answers['W02-J001'], 'F');
      assert.equal(pg.answers['W02-J002'], undefined);
      assert.equal(pg.lastIndex, 0);
    });
    await test('累计练习进度（practicedIds / correctIds）不受重置影响', () => {
      const dom = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-domain.json'), 'utf8'));
      const prog = dom.practiceProgress.u_stu1[BANK_W02];
      assert.equal(prog.practicedIds.length, 5);
      assert.ok(prog.practicedIds.includes('W02-J004'));
      assert.ok(prog.correctIds.includes('W02-J003'));
      assert.ok(prog.correctIds.includes('W02-J001'));
    });

    console.log('\n[6] 安全校验');
    r = await api('PUT', sUrl, token, { lastIndex: 0, correct: true });
    await test('会话保存拒绝客户端评分字段（correct）', () => {
      assert.equal(r.code, 'VALIDATION_ERROR');
      assert.equal(r.status, 400);
    });
    r = await api('PUT', sUrl, token, { lastIndex: 0, results: { 'W02-J001': { correct: true } } });
    await test('会话保存拒绝客户端评分字段（results）', () => {
      assert.equal(r.code, 'VALIDATION_ERROR');
      assert.equal(r.status, 400);
    });
    const tch = await login('T1001');
    if (tch.token) {
      r = await api('PUT', sUrl, tch.token, { lastIndex: 0 });
      await test('教师角色无权保存学员刷题会话', () => {
        assert.equal(r.code, 'FORBIDDEN');
        assert.equal(r.status, 403);
      });
    }
    r = await api('PUT', '/api/v1/v2/student/banks/not-exist-bank/session', token, { lastIndex: 0 });
    await test('不存在的题库返回 404', () => {
      assert.equal(r.code, 'NOT_FOUND');
      assert.equal(r.status, 404);
    });
  } finally {
    server.kill();
    await sleep(300);
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响结果 */
    }
  }
  console.log(failed ? `\n共 ${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

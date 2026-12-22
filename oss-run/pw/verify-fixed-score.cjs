/* 后端接口实测：按题型固定分值组卷 → 发布 → 预览；难度配比/AI 评分/客户端总分参数一律忽略 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/fixed-score-test';
const DATA = path.join(TMP, 'data');
const PORT = 18100;
const BASE = `http://127.0.0.1:${PORT}`;
const WEIGHTS = { single: 4, multiple: 6, judge: 2, blank: 5, essay: 15 };
const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json', 'ai-difficulty-cache.json']) {
    const src = path.join(BFF, 'data', f);
    if (fs.existsSync(src) && !fs.existsSync(path.join(DATA, f))) fs.copyFileSync(src, path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) {
      if (!fs.existsSync(path.join(dst, f))) fs.copyFileSync(path.join(src, f), path.join(dst, f));
    }
  }
}

let token = '';
async function api(p, body, method) {
  const res = await fetch(BASE + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      token ? { Authorization: `Bearer ${token}` } : {}
    ),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

(async () => {
  prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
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
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });
  try {
    let up = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        const r = await fetch(BASE + '/yj/login');
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, serverLog.slice(-300));
    if (!up) return;

    const login = await api('/api/v1/auth/password/login', { account: 'admin', password: '123456' });
    check('管理员登录成功', login.data?.code === 'OK', JSON.stringify(login.data).slice(0, 160));
    token = login.data?.data?.accessToken || '';

    const hub = await api('/api/v1/v2/admin/publish-hub?typeCounts=1');
    const banks = hub.data?.data?.banks || [];
    const bank = banks.find((b) => (b.typeCounts?.blank || 0) >= 2 && (b.typeCounts?.essay || 0) >= 2) ||
      banks.find((b) => (b.typeCounts?.single || 0) >= 5 && (b.typeCounts?.judge || 0) >= 10 && (b.typeCounts?.essay || 0) >= 2);
    check('获取可用于固定分值组卷的题库', !!bank, bank ? `${bank.id} ${JSON.stringify(bank.typeCounts)}` : JSON.stringify(hub.data).slice(0, 400));
    if (!bank) return;

    const blankCount = Math.min(2, Number(bank.typeCounts?.blank) || 0);
    const counts = { single: 5, multiple: 5, judge: 10, blank: blankCount, essay: 2 };
    const expectedTotal = Object.entries(counts).reduce((sum, [t, n]) => sum + n * WEIGHTS[t], 0);
    const expectedQuestions = Object.values(counts).reduce((a, b) => a + b, 0);
    /* 故意传入非法难度配比、AI 评分与错误总分，验证这些参数已完全不参与计分 */
    const legacyParams = {
      difficultyRatios: { single: { easy: 200, medium: -50, hard: -50 } },
      aiScores: { legacy_question: 999 },
      totalScore: 999
    };
    const draft = await api('/api/v1/v2/admin/exams/draft', {
      bankId: bank.id,
      title: '固定分值接口验收卷',
      counts,
      ...legacyParams
    });
    const d = draft.data?.data;
    check('组卷草稿成功（旧难度参数被忽略）', draft.data?.code === 'OK' && !!d, JSON.stringify(draft.data).slice(0, 180));
    if (!d) return;
    check(`草稿总分按题型固定累计为 ${expectedTotal}`, d.totalScore === expectedTotal, String(d.totalScore));
    check(`草稿题量为 ${expectedQuestions}`, (d.items || []).length === expectedQuestions, String((d.items || []).length));
    const scoreMismatch = (d.items || []).filter((q) => Number(q.score) !== WEIGHTS[q.type]);
    check('同题型每题分值完全一致', scoreMismatch.length === 0, JSON.stringify(scoreMismatch.slice(0, 3)));
    check('草稿题目不再返回难度标签', (d.items || []).every((q) => !('difficulty' in q)), '');
    const comp = d.composition || {};
    check('草稿 composition 不再返回难度配比/来源/桶统计', !('difficultyRatios' in comp) && !('difficultySource' in comp) && !('difficultyCounts' in comp) && !('aiScored' in comp), JSON.stringify(Object.keys(comp)));
    check('unitScores 为各题型固定数字', Object.entries(WEIGHTS).every(([t, v]) => Number(comp.unitScores?.[t]) === v), JSON.stringify(comp.unitScores));

    const published = await api('/api/v1/v2/admin/exams/publish', {
      bankId: bank.id,
      title: '固定分值接口验收卷',
      questionIds: (d.items || []).map((q) => q.id),
      ...legacyParams
    });
    const ex = published.data?.data?.exam;
    check('发布试卷成功（旧难度参数被忽略）', published.data?.code === 'OK' && !!ex, JSON.stringify(published.data).slice(0, 180));
    check('发布后总分与固定分值一致', ex?.totalScore === expectedTotal, String(ex?.totalScore));
    check('发布后试卷不再保存难度配比与难度映射', !('difficultyRatios' in (ex || {})) && !('questionDifficulty' in (ex || {})), JSON.stringify(Object.keys(ex || {}).filter((k) => /difficulty/i.test(k))));
    check('发布 composition 不再返回难度配比', !('difficultyRatios' in (published.data?.data?.composition || {})), '');

    const preview = await api(`/api/v1/v2/admin/exams/${ex.id}/preview`);
    const pvItems = preview.data?.data?.items || [];
    check('预览题目分值合计等于试卷总分', pvItems.reduce((s, q) => s + (Number(q.score) || 0), 0) === expectedTotal, String(pvItems.length));
    check('预览同题型分值仍与题型固定分值一致', pvItems.every((q) => Number(q.score) === WEIGHTS[q.type]), '');

    const changedCounts = { ...counts, single: counts.single + 1 };
    const changedExpected = Object.entries(changedCounts).reduce((sum, [t, n]) => sum + n * WEIGHTS[t], 0);
    const changed = await api('/api/v1/v2/admin/exams/draft', {
      bankId: bank.id,
      title: '固定分值调整题量验收卷',
      counts: changedCounts,
      totalScore: 1
    });
    check('题量变化后总分按固定分值累加（忽略客户端总分）', changed.data?.code === 'OK' && changed.data?.data?.totalScore === changedExpected, JSON.stringify({ code: changed.data?.code, total: changed.data?.data?.totalScore, expected: changedExpected }));
  } catch (e) {
    check('接口测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    server.kill('SIGTERM');
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

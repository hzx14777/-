/* 后端接口实测：难度配比组卷 → 难度赋分 → 发布 → 预览；同时校验非法配比与 AI 评估接口恢复 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/ratio-test';
const DATA = path.join(TMP, 'data');
const PORT = 18099;
const BASE = `http://127.0.0.1:${PORT}`;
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
  const banksSrc = path.join(BFF, 'data', 'v2-banks');
  const banksDst = path.join(DATA, 'v2-banks');
  fs.mkdirSync(banksDst, { recursive: true });
  for (const f of fs.readdirSync(banksSrc)) {
    if (!fs.existsSync(path.join(banksDst, f))) fs.copyFileSync(path.join(banksSrc, f), path.join(banksDst, f));
  }
  const poolsSrc = path.join(BFF, 'data', 'v2-plan-pools');
  if (fs.existsSync(poolsSrc)) {
    const poolsDst = path.join(DATA, 'v2-plan-pools');
    fs.mkdirSync(poolsDst, { recursive: true });
    for (const f of fs.readdirSync(poolsSrc)) {
      if (!fs.existsSync(path.join(poolsDst, f))) fs.copyFileSync(path.join(poolsSrc, f), path.join(poolsDst, f));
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
    const bank = (hub.data?.data?.banks || []).find((b) => (b.typeCounts?.single || 0) >= 5 && (b.typeCounts?.judge || 0) >= 10);
    check('获取含题型容量的题库', !!bank, bank ? `${bank.id} ${JSON.stringify(bank.typeCounts)}` : JSON.stringify(hub.data).slice(0, 400));
    if (!bank) return;

    const ratios = {
      single: { easy: 60, medium: 20, hard: 20 },
      multiple: { easy: 20, medium: 50, hard: 30 },
      judge: { easy: 30, medium: 40, hard: 30 }
    };
    const draftBody = {
      bankId: bank.id,
      title: '难度配比接口验收卷',
      totalScore: 100,
      counts: { single: 5, multiple: 5, judge: 10, essay: 2 },
      difficultyRatios: ratios
    };
    const draft = await api('/api/v1/v2/admin/exams/draft', draftBody);
    const d = draft.data?.data;
    check('按难度配比生成草稿成功', draft.data?.code === 'OK' && !!d, JSON.stringify(draft.data).slice(0, 160));
    if (!d) return;
    check('草稿总分精确 100', d.totalScore === 100, String(d.totalScore));
    check('草稿回传难度配比', JSON.stringify(d.composition?.difficultyRatios) === JSON.stringify(ratios), JSON.stringify(d.composition?.difficultyRatios));
    const counts = d.composition?.difficultyCounts || {};
    check(
      '题量按配比分层（单选3/1/1 多选1/3/1 判断3/4/3）',
      counts['single.easy'] === 3 && counts['single.medium'] === 1 && counts['single.hard'] === 1 &&
      counts['multiple.easy'] === 1 && counts['multiple.medium'] === 3 && counts['multiple.hard'] === 1 &&
      counts['judge.easy'] === 3 && counts['judge.medium'] === 4 && counts['judge.hard'] === 3,
      JSON.stringify(counts)
    );
    const items = d.items || [];
    const scoreSum = items.reduce((s, q) => s + (Number(q.score) || 0), 0);
    check('草稿题目分项合计 100', scoreSum === 100, String(scoreSum));
    const withDifficulty = items.filter((q) => ['easy', 'medium', 'hard'].includes(q.difficulty));
    check('草稿每题带难度标签（客观题 20 道）', withDifficulty.length === 20, String(withDifficulty.length));
    const scoresBy = (type, level) => items.find((q) => q.type === type && q.difficulty === level)?.score || 0;
    check('同题型困难题分值高于简单题', scoresBy('single', 'hard') > scoresBy('single', 'easy') && scoresBy('multiple', 'hard') > scoresBy('multiple', 'easy'), `单选 ${scoresBy('single','easy')}/${scoresBy('single','hard')} 多选 ${scoresBy('multiple','easy')}/${scoresBy('multiple','hard')}`);
    check('论述题不参与难度分层', items.filter((q) => q.type === 'essay').every((q) => !q.difficulty), '');

    const bad = await api('/api/v1/v2/admin/exams/draft', {
      ...draftBody,
      difficultyRatios: { ...ratios, single: { easy: 50, medium: 30, hard: 10 } }
    });
    check('配比合计不为 100 被拒绝', bad.data?.code !== 'OK' && /合计需为 100/.test(bad.data?.message || ''), JSON.stringify(bad.data).slice(0, 160));
    const badRange = await api('/api/v1/v2/admin/exams/draft', {
      ...draftBody,
      difficultyRatios: { ...ratios, single: { easy: 130, medium: -20, hard: -10 } }
    });
    check('占比越界被拒绝', badRange.data?.code !== 'OK', JSON.stringify(badRange.data).slice(0, 160));

    const published = await api('/api/v1/v2/admin/exams/publish', {
      bankId: bank.id,
      title: draftBody.title,
      totalScore: 100,
      difficultyRatios: ratios,
      questionIds: items.map((q) => q.id)
    });
    const ex = published.data?.data?.exam;
    check('按难度配比发布试卷成功', published.data?.code === 'OK' && !!ex, JSON.stringify(published.data).slice(0, 160));
    check('发布后试卷总分 100 且保存配比与难度映射', ex?.totalScore === 100 && !!ex?.difficultyRatios && Object.keys(ex?.questionDifficulty || {}).length === 20, JSON.stringify({ total: ex?.totalScore, ratios: !!ex?.difficultyRatios, diff: Object.keys(ex?.questionDifficulty || {}).length }));
    check('发布结果单题分值合计 100', (published.data?.data?.composition?.totalScore || 0) === 100, String(published.data?.data?.composition?.totalScore));

    const preview = await api(`/api/v1/v2/admin/exams/${ex.id}/preview`);
    const pvItems = preview.data?.data?.items || [];
    check('考卷预览分值合计 100', pvItems.reduce((s, q) => s + (Number(q.score) || 0), 0) === 100, String(pvItems.length));

    const changed = await api('/api/v1/v2/admin/exams/draft', {
      ...draftBody,
      totalScore: 120,
      difficultyRatios: { single: { easy: 20, medium: 40, hard: 40 }, multiple: ratios.multiple, judge: ratios.judge }
    });
    check('总分 120 + 新配比仍能精确分配', changed.data?.code === 'OK' && changed.data?.data?.totalScore === 120, JSON.stringify({ code: changed.data?.code, total: changed.data?.data?.totalScore }));
    check('120 分草稿分项合计 120', (changed.data?.data?.items || []).reduce((s, q) => s + (Number(q.score) || 0), 0) === 120, '');

    const ai = await api('/api/v1/v2/admin/ai/difficulty', { bankId: bank.id });
    check('AI 难度评估接口已恢复（禁用 Key 时走回退）', ai.data?.code === 'OK' && (ai.data?.data?.aiAvailable === false || ai.data?.data?.scores), JSON.stringify(ai.data).slice(0, 160));
  } catch (e) {
    check('接口测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    server.kill('SIGTERM');
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

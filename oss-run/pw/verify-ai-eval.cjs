/* 后端实测：选中题库自动评估 → 服务端 Key 调 DeepSeek → 缓存 → AI 分决定分档 → 重复请求缓存命中 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/ai-eval-test';
const DATA = path.join(TMP, 'data');
const PORT = 18101;
const BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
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
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${BASE}/yj/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('服务启动', up, serverLog.slice(-160));

    const login = await api('/api/v1/auth/password/login', { account: 'admin', password: '123456' });
    check('管理员登录', login.data?.code === 'OK', JSON.stringify(login.data).slice(0, 120));
    token = login.data?.data?.accessToken || '';

    const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK}.json`), 'utf8'));
    const chosen = bankQs.filter((q) => q.type === 'single').slice(0, 8).map((q) => q.id);
    check('取 8 道单选题用于评估', chosen.length === 8, String(chosen.length));

    /* 1. 首次评估：服务端用 Key 调 DeepSeek */
    const t0 = Date.now();
    const r1 = await api('/api/v1/v2/admin/ai/difficulty', { bankId: BANK, types: ['single'], scope: 'selected', questionIds: chosen });
    const cost = Date.now() - t0;
    const d1 = r1.data?.data || r1.data;
    check('评估接口返回 OK', r1.data?.code === 'OK' || d1?.items, JSON.stringify(r1.data).slice(0, 160));
    check('服务端 AI 可用（有 Key）', d1?.aiAvailable === true, `aiAvailable=${d1?.aiAvailable} fallback=${d1?.fallbackReason}`);
    const items = Array.isArray(d1?.items) ? d1.items : [];
    check('8 题都有难度分', items.length === 8 && items.every((it) => it.difficulty >= 1 && it.difficulty <= 5), `items=${items.length} scores=${items.map((x) => x.difficulty).join(',')}`);
    check('评分来源为 ai（非 fallback）', items.some((it) => it.source === 'ai'), items.map((x) => x.source).join(','));
    check('响应含 scores 映射', d1?.scores && Object.keys(d1.scores).length === 8, `scores=${Object.keys(d1?.scores || {}).length}`);
    check('缓存统计含 AI 评分', Number(d1?.cache?.aiScored) >= 1, JSON.stringify(d1?.cache));
    check('评估耗时合理（<90s）', cost < 90000, `${cost}ms`);

    /* 2. 缓存文件已写入 */
    const cachePath = path.join(DATA, 'ai-difficulty-cache.json');
    check('缓存文件已落盘', fs.existsSync(cachePath), cachePath);
    if (fs.existsSync(cachePath)) {
      const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      check('缓存含所测题目', chosen.every((id) => cache.items[id] && Number.isFinite(Number(cache.items[id].score))), `cached=${Object.keys(cache.items).length}`);
    }

    /* 3. 重复请求：缓存命中，不再调 AI */
    const r2 = await api('/api/v1/v2/admin/ai/difficulty', { bankId: BANK, types: ['single'], scope: 'selected', questionIds: chosen });
    const d2 = r2.data?.data || r2.data;
    check('重复请求缓存命中', Number(d2?.cache?.hit) === 8, `hit=${d2?.cache?.hit} miss=${d2?.cache?.miss}`);
    check('重复请求来源为 cache', (d2?.items || []).every((it) => it.source === 'cache'), (d2?.items || []).map((x) => x.source).join(','));

    /* 4. 组卷草稿使用 AI 分档：difficultySource=ai，且草稿题目带难度标签 */
    const ratio = { single: { easy: 50, medium: 30, hard: 20 }, multiple: { easy: 50, medium: 30, hard: 20 }, judge: { easy: 50, medium: 30, hard: 20 } };
    const draft = await api('/api/v1/v2/admin/exams/draft', {
      bankId: BANK, totalScore: 100, difficultyRatios: ratio,
      counts: { single: 5, multiple: 5, judge: 10, essay: 2 },
      aiScores: d1.scores
    });
    const dd = draft.data?.data || draft.data;
    check('组卷草稿成功', draft.data?.code === 'OK' && Array.isArray(dd?.items), JSON.stringify(draft.data).slice(0, 140));
    check('分档来源标记为 ai', dd?.composition?.difficultySource === 'ai', `source=${dd?.composition?.difficultySource} aiScored=${dd?.composition?.aiScored}`);
    const withDiff = (dd?.items || []).filter((it) => it.difficulty === 'easy' || it.difficulty === 'medium' || it.difficulty === 'hard');
    check('草稿题目带难度档标签', withDiff.length >= 15, `tagged=${withDiff.length}`);
  } catch (e) {
    check('执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    server.kill('SIGTERM');
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

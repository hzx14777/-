/* 纠正验收：保留总分输入 + AI 难度评估，仅移除难度配比与按难度计分；同题型统一单题分值 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp/ratio-removed-test';
const DATA = path.join(TMP, 'data');
const PORT = 18106;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const API_BASE = `http://127.0.0.1:${PORT}`;
const BANK = 'bank_plan_3ffedf5f_w01';
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-ratio-removed';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass, extra });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function prepareData() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const f of ['v2-domain.json', 'db.json']) {
    const src = path.join(BFF, 'data', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(DATA, f));
  }
  for (const dir of ['v2-banks', 'v2-plan-pools']) {
    const src = path.join(BFF, 'data', dir);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(DATA, dir);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
  /* 预置 AI 评分缓存：1..5 均匀覆盖，UI 自动评估走缓存快路径 */
  const bankQs = JSON.parse(fs.readFileSync(path.join(DATA, 'v2-banks', `${BANK}.json`), 'utf8'));
  const items = {};
  bankQs.forEach((q, i) => {
    items[String(q.id)] = {
      inputHash: 'test',
      score: 1 + (i % 5),
      model: 'deepseek-chat',
      at: new Date().toISOString()
    };
  });
  fs.writeFileSync(path.join(DATA, 'ai-difficulty-cache.json'), JSON.stringify({ version: 1, items }), 'utf8');
}

let token = '';
async function api(p, body, method) {
  const res = await fetch(API_BASE + p, {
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
  fs.rmSync(DATA, { recursive: true, force: true });
  prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_AI_DIFFICULTY_ENABLED: '1',
      YJ_DIST: path.join(ROOT, 'exam-front-react', 'dist')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += String(d); });
  server.stderr.on('data', (d) => { serverLog += String(d); });

  const browser = await chromium.launch({ headless: true });
  try {
    let up = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${BASE}/login`);
        if (r.status < 500) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('测试服务启动', up, serverLog.slice(-300));
    if (!up) return;

    /* ---------- API 层校验 ---------- */
    const login = await api('/api/v1/auth/password/login', { account: 'admin', password: '123456' });
    token = login.data?.data?.accessToken || '';
    check('管理员登录成功', login.data?.code === 'OK' && !!token, JSON.stringify(login.data).slice(0, 120));
    const hub = await api('/api/v1/v2/admin/publish-hub?typeCounts=1');
    const bank = (hub.data?.data?.banks || []).find((b) => b.id === BANK);
    check('题库可用', !!bank, bank ? JSON.stringify(bank.typeCounts) : 'missing');
    if (!bank) return;

    const baseCounts = { single: 5, multiple: 5, judge: 10, essay: 2 };
    const draft = await api('/api/v1/v2/admin/exams/draft', {
      bankId: BANK,
      title: '纠正验收卷',
      counts: baseCounts,
      totalScore: 100,
      /* 旧客户端可能仍带未知/非法配比，必须被忽略且不影响计分 */
      difficultyRatios: { single: { easy: 999, medium: -10, hard: -20 } },
      aiScores: {}
    });
    const d = draft.data?.data;
    check('草稿生成成功（非法难度配比被忽略）', draft.data?.code === 'OK' && !!d, JSON.stringify(draft.data).slice(0, 180));
    if (!d) return;
    check('草稿总分 100', d.totalScore === 100, String(d.totalScore));
    const byType = {};
    (d.items || []).forEach((q) => { (byType[q.type] = byType[q.type] || []).push(Number(q.score)); });
    check('同题型每题分值完全一致', Object.values(byType).every((arr) => arr.length > 0 && new Set(arr).size === 1), JSON.stringify(byType));
    check('各题型分值合计等于 100', (d.items || []).reduce((s, q) => s + Number(q.score), 0) === 100, '');
    check('不再回传 difficultyRatios / difficultyCounts', d.composition && !('difficultyRatios' in d.composition) && !('difficultyCounts' in d.composition), JSON.stringify(d.composition).slice(0, 160));
    const diffCount = (d.items || []).filter((q) => q.difficulty === 'easy' || q.difficulty === 'medium' || q.difficulty === 'hard').length;
    check('AI 评分仍生成题目难度标签（仅展示）', diffCount === (d.items || []).length, `tagged=${diffCount}/${(d.items || []).length}`);
    const source = d.composition?.difficultySource;
    check('难度标签来源标记为 ai', source === 'ai', String(source));

    /* 目标总分变化 → 同题型仍统一且合计精确 */
    const draft120 = await api('/api/v1/v2/admin/exams/draft', { bankId: BANK, title: '纠正验收 120', counts: baseCounts, totalScore: 120 });
    const d120 = draft120.data?.data;
    const units120 = d120?.composition?.unitScores || {};
    check('120 分规划：单选/多选/判断/论述 统一为 5/7/2/20', units120.single === 5 && units120.multiple === 7 && units120.judge === 2 && units120.essay === 20, JSON.stringify(units120));
    check('120 分草稿合计 120', d120?.totalScore === 120 && (d120.items || []).every((q) => Number(q.score) === Number(units120[q.type])), String(d120?.totalScore));

    /* 发布 → 预览一致性 */
    const pub = await api('/api/v1/v2/admin/exams/publish', {
      bankId: BANK,
      title: '纠正验收发布卷',
      totalScore: 120,
      questionIds: (d120?.items || []).map((q) => q.id)
    });
    const exam = pub.data?.data?.exam;
    check('发布成功且总分 120', pub.data?.code === 'OK' && exam?.totalScore === 120, JSON.stringify(pub.data).slice(0, 160));
    check('发布试卷不再存难度配比', !!exam && !('difficultyRatios' in exam), Object.keys(exam || {}).join(','));
    const preview = await api(`/api/v1/v2/admin/exams/${exam?.id}/preview`);
    const pvUnits = exam?.unitScores || {};
    check('预览每题分值与题型统一分值一致', (preview.data?.data?.items || []).every((q) => Number(q.score) === Number(pvUnits[q.type])), JSON.stringify(pvUnits));
    check('预览分值合计 120', (preview.data?.data?.items || []).reduce((s, q) => s + Number(q.score), 0) === 120, '');

    /* ---------- 页面层校验 ---------- */
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    const draftBodies = [];
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
    page.on('request', (r) => {
      if (/\/admin\/exams\/(draft|publish)/.test(r.url())) {
        try { draftBodies.push({ url: r.url(), body: JSON.parse(r.postData() || '{}') }); } catch { /* ignore */ }
      }
    });
    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(900);
    await page.locator('input').nth(0).fill('admin');
    await page.locator('input[type=password]').fill('123456');
    await page.locator('button').filter({ hasText: /登\s*录/ }).first().click();
    await page.waitForTimeout(1800);
    await page.evaluate(() => {
      try {
        localStorage.removeItem('yj_workbench_paper_counts_v1');
        localStorage.removeItem('yj_workbench_paper_total_v1');
        localStorage.removeItem('yj_workbench_ai_difficulty_v1');
      } catch { /* ignore */ }
    });
    await page.goto(`${BASE}/workbench?mode=compose&bankId=${BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);

    const totalInput = page.locator('.paper-total-input');
    check('总分输入框已恢复', (await totalInput.count()) === 1 && (await totalInput.inputValue()) === '100', await totalInput.inputValue());
    check('难度配比区域已彻底移除', (await page.locator('.paper-difficulty-box').count()) === 0 && !(await page.getByText('难度配比', { exact: false }).count()), '');
    check('页面无百分比输入框', (await page.locator('input[aria-label*="占比"]').count()) === 0, '');
    const status = page.locator('.paper-ai-status');
    check('AI 难度评估状态条已恢复', (await status.count()) === 1, '');
    await page.waitForFunction(() => {
      const el = document.querySelector('.paper-ai-status');
      return el && el.className.indexOf('done') >= 0;
    }, { timeout: 30000 }).catch(() => {});
    check('AI 自动评估完成并显示状态', (await status.getAttribute('class')).includes('done'), norm(await status.innerText()));

    const tiles = page.locator('.paper-type-tile');
    check('展示四个题型题量卡', (await tiles.count()) === 4, String(await tiles.count()));
    const tileTexts = (await tiles.allInnerTexts()).map(norm);
    check('默认分值：4/6/2/15', /每题 4 分/.test(tileTexts[0]) && /每题 6 分/.test(tileTexts[1]) && /每题 2 分/.test(tileTexts[2]) && /每题 15 分/.test(tileTexts[3]), tileTexts.join(' | '));
    check('题型卡不再按难度拆分分值', !/简单|中档|困难/.test(tileTexts.join(' ')), '');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-restored-total-ai.png'), fullPage: false });

    const setTotal = async (v) => {
      await totalInput.click();
      await totalInput.fill(String(v));
      await totalInput.press('Enter');
      await page.waitForTimeout(600);
    };
    await setTotal(120);
    const tile120 = (await tiles.allInnerTexts()).map(norm);
    check('120 分：题卡显示每题 5/7/2/20 分', /每题 5 分/.test(tile120[0]) && /每题 7 分/.test(tile120[1]) && /每题 2 分/.test(tile120[2]) && /每题 20 分/.test(tile120[3]), tile120.join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '02-total-120.png'), fullPage: false });

    /* 加 1 道单选：6/5/10/2 总分 120 → 4/8/2/18 */
    await tiles.nth(0).locator('.paper-type-step').nth(1).click();
    await page.waitForTimeout(600);
    const tile6 = (await tiles.allInnerTexts()).map(norm);
    check('加题后总分保持 120 且题卡显示每题 4/8/2/18 分', (await totalInput.inputValue()) === '120' && /每题 4 分/.test(tile6[0]) && /每题 8 分/.test(tile6[1]) && /每题 2 分/.test(tile6[2]) && /每题 18 分/.test(tile6[3]), tile6.join(' | '));

    /* 生成草稿 */
    const cardButtons = page.locator('.m-card button');
    await cardButtons.filter({ hasText: /发布试卷|重新生成试卷/ }).last().click();
    await page.locator('.ant-drawer-content').waitFor({ timeout: 10000 });
    await page.waitForTimeout(800);
    const reqDraft = [...draftBodies].reverse().find((x) => /\/exams\/draft$/.test(x.url));
    check('组卷请求带总分与 AI 评分、不带难度配比', !!reqDraft && reqDraft.body.totalScore === 120 && !('difficultyRatios' in reqDraft.body) && !!reqDraft.body.aiScores, reqDraft ? Object.keys(reqDraft.body).join(',') : 'none');

    const drawerTitle = norm(await page.locator('.paper-drawer-title').innerText());
    check('草稿标题 23 题 / 120 分', /共 23 题 · 120 分 · 20 分钟/.test(drawerTitle), drawerTitle);
    const hds = (await page.locator('.paper-q-group-hd').allInnerTexts()).map(norm);
    check('草稿分组头每题分值 4/8/2/18 且无难度区间', hds.length === 4 && /每题 4 分/.test(hds[0]) && /每题 8 分/.test(hds[1]) && /每题 2 分/.test(hds[2]) && /每题 18 分/.test(hds[3]) && !hds.some((h) => /按难度|–/.test(h)), hds.join(' || '));
    const tags = (await page.locator('.paper-q-meta .kb-tag').allInnerTexts()).map(norm);
    check('草稿题目保留 AI 难度标签（简单/中档/困难）', tags.some((t) => t === '简单' || t === '中档' || t === '困难') && tags.filter((t) => t === '简单' || t === '中档' || t === '困难').length >= 10, `tags=${tags.slice(0, 12).join(',')}`);
    check('同题型分值标签统一（单选 4 分×6、论述 18 分×2）', tags.filter((t) => t === '4 分').length === 6 && tags.filter((t) => t === '18 分').length === 2, `4分×${tags.filter((t) => t === '4 分').length} 18分×${tags.filter((t) => t === '18 分').length}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-draft-uniform.png'), fullPage: false });

    await page.getByRole('button', { name: /确认发布试卷/ }).click();
    await page.waitForTimeout(1600);
    const tip = norm(await page.locator('.paper-published-tip').innerText());
    check('发布成功提示 23 题 / 120 分', /共 23 题 \/ 120 分/.test(tip), tip);
    const reqPub = [...draftBodies].reverse().find((x) => /\/exams\/publish$/.test(x.url));
    check('发布请求不带难度配比', !!reqPub && !('difficultyRatios' in reqPub.body) && reqPub.body.totalScore === 120, reqPub ? Object.keys(reqPub.body).join(',') : 'none');
    await page.screenshot({ path: path.join(SHOT_DIR, '04-published.png'), fullPage: false });

    /* 刷新后保持总分与 AI 缓存加载 */
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.getByText('标准周考', { exact: false }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(700);
    const tileAfter = (await tiles.allInnerTexts()).map(norm);
    check('刷新后保持 120 分与 4/8/2/18 分', (await totalInput.inputValue()) === '120' && /每题 4 分/.test(tileAfter[0]) && /每题 18 分/.test(tileAfter[3]), tileAfter.join(' | '));

    const realErrors = errors.filter((e) => !/Failed to load resource.*(401|404)/i.test(e));
    check('全程无控制台错误', realErrors.length === 0, realErrors.slice(0, 3).join(' || '));
  } catch (e) {
    check('测试执行异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
  const fail = results.filter((r) => !r.pass).length;
  console.log(`\nRESULT pass=${results.length - fail} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();

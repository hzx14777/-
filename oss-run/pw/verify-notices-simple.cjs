/* 验收：教师端消息通知 UI 简化 + 重复消息合并（错题逾期等） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = 'C:/Users/24243/Desktop/考试项目/oss-run';
const BFF = path.join(ROOT, 'yj-bff');
const DIST = path.join(ROOT, 'exam-front-react', 'dist');
const TMP = 'C:/Users/24243/Desktop/考试项目/.workbuddy/tmp';
const DATA = path.join(TMP, `notices-simple-${Date.now()}`);
const PORT = 18152;
const BASE = `http://127.0.0.1:${PORT}/yj`;
const SHOT_DIR = 'C:/Users/24243/Desktop/考试项目/output/verify-notices-simple';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, pass, extra = '') {
  results.push({ name, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + String(extra).replace(/\s+/g, ' ').slice(0, 180) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  /* 模拟线上历史重复数据：把错题逾期提醒复制成 20 条 + 作弊告警复制 3 条 */
  const domPath = path.join(DATA, 'v2-domain.json');
  const dom = JSON.parse(fs.readFileSync(domPath, 'utf8'));
  const overdue = (dom.teacherNotices || []).find((n) => n.type === 'wrong_overdue');
  const cheat = (dom.teacherNotices || []).find((n) => n.type === 'exam_cheat');
  if (overdue) {
    for (let i = 0; i < 19; i += 1) {
      dom.teacherNotices.unshift({
        ...overdue,
        id: `${overdue.id}_dup_${i}`,
        createdAt: new Date(Date.parse(overdue.createdAt) - i * 1000).toISOString()
      });
    }
  }
  if (cheat) {
    for (let i = 0; i < 2; i += 1) {
      dom.teacherNotices.unshift({ ...cheat, id: `${cheat.id}_dup_${i}` });
    }
  }
  fs.writeFileSync(domPath, JSON.stringify(dom, null, 2));
  return { rawCount: dom.teacherNotices.length, overdueTitle: overdue && overdue.title };
}

(async () => {
  const { rawCount, overdueTitle } = prepareData();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BFF,
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_DATA_DIR: DATA,
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: '123456',
      YJ_DIST: DIST
    },
    stdio: 'ignore'
  });
  const browser = await chromium.launch({ headless: true });
  try {
    for (let i = 0; i < 80; i += 1) {
      try {
        if ((await fetch(BASE + '/login')).status < 500) break;
      } catch {}
      await sleep(250);
    }
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => {
      if (m.type() === 'error' && !/favicon|net::ERR_|Failed to load resource/i.test(m.text())) errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await page.goto(BASE + '/login', { waitUntil: 'load', timeout: 30000 });
    await page.locator('#gh-acc').fill('T1001');
    await page.locator('#gh-pwd').fill('123456');
    await page.locator('.gh-signin').click();
    await page.waitForSelector('.m-tabbar .kb-tab', { timeout: 15000 });
    await page.waitForTimeout(500);

    /* 服务端启动时已把历史重复通知收敛；用独立会话取原始接口结果作对照 */
    const API_BASE = `http://127.0.0.1:${PORT}`;
    const loginRes = await fetch(API_BASE + '/api/v1/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'T1001', password: '123456' })
    });
    const loginJson = await loginRes.json();
    const token = loginJson?.data?.accessToken || loginJson?.accessToken || '';
    const apiRes = await fetch(API_BASE + '/api/v1/v2/teacher/notices', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const api = (await apiRes.json())?.data || {};
    const mergedOverdue = ((api.items || []).find((n) => n.type === 'wrong_overdue') || {});
    check(`服务端历史重复合并：${rawCount} 条原始 → ${(api.items || []).length} 条`, (api.items || []).length < rawCount, `unreadCount=${api.unreadCount}`);
    check('错题逾期合并计数正确', Number(mergedOverdue.mergedCount) >= 21, `mergedCount=${mergedOverdue.mergedCount}`);

    await page.goto(BASE + '/teacher-notices', { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('.nt-item', { timeout: 15000 });
    await page.waitForTimeout(400);

    const st = await page.evaluate(() => ({
      cards: document.querySelectorAll('.nt-item').length,
      mergeBadges: [...document.querySelectorAll('.nt-merge')].map((x) => x.textContent.trim()),
      headCount: String((((document.querySelector('.nt-head-title') || {}).textContent) || '').match(/(\d+)\s*条未读/)?.[1] || ''),
      navBadge: (document.querySelector('.m-tabbar .kb-tab .kb-badge, .m-tabbar .kb-tab .ant-badge-count') || {}).textContent || '',
      headText: (document.querySelector('.nt-head') || {}).textContent || '',
      filters: [...document.querySelectorAll('.nt-filters > button')].map((b) => b.textContent.trim()),
      titles: [...document.querySelectorAll('.nt-title')].map((x) => x.textContent.trim())
    }));
    check('页面卡片数与服务端合并后条数一致', st.cards === (api.items || []).length, `cards=${st.cards} / api=${(api.items || []).length}`);
    check('错题逾期重复卡片只显示一条并带合并徽标', st.titles.filter((t) => t === overdueTitle).length === 1 && st.mergeBadges.includes('×21'), `badges=${st.mergeBadges.join(',')}`);
    check('精简头部无冗余说明文案', st.headText.includes('4 条未读') && !st.headText.includes('一键将全部未读'), st.headText.trim());
    check('未读计数与服务端一致（不再显示 26 条重复未读）', Number(st.headCount) === api.unreadCount && st.headCount !== '26', `head=${st.headCount} / api=${api.unreadCount}`);
    check('筛选标签精简为 5 个', st.filters.length === 5, st.filters.join(' | '));
    await page.screenshot({ path: path.join(SHOT_DIR, '01-collapsed.png') });

    /* 展开合并的错题逾期卡片 */
    await page.locator('.nt-item-head', { hasText: overdueTitle }).first().click();
    await page.waitForTimeout(250);
    const expanded = await page.evaluate(() => {
      const item = [...document.querySelectorAll('.nt-item')].find((x) => x.textContent.includes('同类提醒已合并'));
      return item ? { text: item.textContent, hasBtn: !!item.querySelector('.kb-pill-btn') } : null;
    });
    check('展开后显示合并条数与提醒内容', !!expanded && expanded.text.includes('同类提醒已合并 21 条') && expanded.hasBtn, expanded ? expanded.text.slice(0, 120) : 'none');
    await page.screenshot({ path: path.join(SHOT_DIR, '02-expanded.png') });

    /* 筛选切换 + 左右滑切换筛选标签 */
    await page.locator('.nt-filters > button', { hasText: '错题逾期' }).click();
    await page.waitForTimeout(200);
    check('按「错题逾期」筛选后仅剩 1 条', await page.locator('.nt-item').count() === 1);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 330, y: 165 }] });
    for (let i = 1; i <= 10; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 330 - 24 * i, y: 165 }] });
      await sleep(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(260);
    const activeFilter = await page.evaluate(() => (document.querySelector('.nt-filters > button.on') || {}).textContent || '');
    check('筛选标签支持左右滑切换', activeFilter.includes('作弊告警'), `active=${activeFilter}`);

    /* 标记已跟进：合并消息一次处理，未读数下降 */
    await page.locator('.nt-filters > button', { hasText: '全部' }).click();
    await page.waitForTimeout(200);
    const headUnread = () => page.locator('.nt-head-title').textContent().then((t) => Number((t.match(/(\d+)\s*条未读/) || [])[1] || 0));
    const beforeRead = await headUnread();
    await page.locator('.nt-item.unread .nt-item-head').first().click();
    await page.waitForTimeout(200);
    await page.locator('.nt-item.open .nt-ops .kb-pill-btn.pri').first().click();
    await page.waitForTimeout(450);
    const afterRead = await headUnread();
    check('标记已跟进后未读数下降', afterRead < beforeRead, `${beforeRead} → ${afterRead}`);

    /* 全部已读 */
    await page.locator('.notice-read-all').click();
    await page.waitForTimeout(450);
    const allRead = await page.evaluate(() => (document.querySelector('.nt-head-title') || {}).textContent?.includes('全部已跟进') && document.querySelectorAll('.nt-item.unread').length === 0);
    check('全部已读后无未读徽标与未读卡片', allRead);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-all-read.png') });

    check('无控制台报错', errors.length === 0, errors.join(' | '));
    console.log(`\n总计：${results.filter((r) => r.pass).length}/${results.length} 通过`);
    if (results.some((r) => !r.pass)) process.exitCode = 1;
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
})();

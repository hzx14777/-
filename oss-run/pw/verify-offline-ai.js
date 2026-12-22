/**
 * 教师端 AI 助手 · 离线数据 + 在线 AI（混合）浏览器级验收
 * 用法：node verify-offline-ai.js [base=http://127.0.0.1:18090]
 * 前置：离线构建产物已由 BFF 托管（VITE_OFFLINE_DEMO=true、VITE_AI_ONLINE=true、同源 /yjapi），
 *       且服务端 yj-bff/config/deepseek.json 已配置可用 Key。
 */
const { chromium } = require('playwright');

const BASE = process.argv[2] || 'http://127.0.0.1:18090';
const out = [];
function check(ok, name, detail = '') {
  out.push({ ok, name, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function loginTeacher(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto(`${BASE}/yj/login`, { waitUntil: 'networkidle' });
  await page.fill('#gh-acc', 'T1001');
  await page.fill('#gh-pwd', '123456');
  await page.click('button.gh-signin');
  await page.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30000 });
  return { ctx, page, logs };
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-proxy-server'] });

  /* ===== 场景一：在线 AI 通道可用 → 教师端 AI 助手调用 DeepSeek 成功 ===== */
  {
    const { ctx, page, logs } = await loginTeacher(browser);
    const streamBodies = [];
    page.on('response', async (r) => {
      if (r.url().includes('/v2/teacher/ai-agent/stream')) {
        try {
          streamBodies.push({ status: r.status(), ct: r.headers()['content-type'] || '', text: await r.text() });
        } catch {}
      }
    });
    await page.goto(`${BASE}/yj/teacher-ai`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1800);
    let body = await page.evaluate(() => document.body.innerText);
    check(/在线 AI（DeepSeek）/.test(body), 'AI 页面状态为在线（DeepSeek）', body.slice(0, 80).replace(/\s+/g, ' '));

    await page.getByRole('button', { name: '本次周考成绩概况' }).click();
    await page.waitForFunction(
      () => {
        const t = document.body.innerText || '';
        return t.includes('AI 教学助手') && (t.includes('建议跟进') || t.includes('本周') || t.includes('成绩')) && !t.includes('思考中');
      },
      { timeout: 60000 }
    ).catch(() => {});
    await page.waitForTimeout(1200);
    body = await page.evaluate(() => document.body.innerText);
    check(streamBodies.length > 0, '发起 /ai-agent/stream 请求', streamBodies.map((s) => s.status).join(','));
    const sse = streamBodies.map((s) => s.text).join('\n');
    check(sse.includes('event: meta') && sse.includes('"fallback":false'), 'SSE meta 为真实模型（fallback=false）');
    check(sse.includes('"model":"deepseek-chat"'), '服务端返回 deepseek-chat 模型');
    check(/event: step_start/.test(sse), 'SSE 含智能体工具调用步骤');
    check(!body.includes('基础模式'), '页面未降级为基础模式');
    check(body.includes('AI 教学助手') && /建议跟进|建议/.test(body), '页面展示 AI 诊断报告与建议');
    const warns = logs.filter((l) => l.includes('[ai-channel]') || l.includes('在线 AI 调用失败'));
    console.log('  console 日志：', logs.filter((l) => /ai-channel|teacher-ai|\[ai\]/.test(l)).slice(0, 6).join(' | ') || '(无降级日志，正常)');
    await ctx.close();
  }

  /* ===== 场景二：在线 AI 网络失败 → 明确提示原因并降级本地规则，流程不中断 ===== */
  {
    const { ctx, page, logs } = await loginTeacher(browser);
    await page.route('**/v2/teacher/ai-agent/stream', (route) => route.abort('failed'));
    await page.goto(`${BASE}/yj/teacher-ai`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.getByRole('button', { name: '本次周考成绩概况' }).click();
    await page.waitForFunction(() => /基础模式/.test(document.body.innerText || ''), { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(800);
    const body = await page.evaluate(() => document.body.innerText);
    check(/在线 AI 暂不可用/.test(body), '失败时页面提示「在线 AI 暂不可用」');
    check(/已切换基础模式/.test(body), '失败时提示已切换基础模式');
    check(/基础模式（本地规则）/.test(body), '报告卡片标记为基础模式（本地规则）');
    check(/全班学情分析/.test(body), '降级后仍返回本地规则报告（流程不中断）');
    const warnHit = logs.some((l) => l.includes('[ai] 在线 AI 调用失败'));
    check(warnHit, '控制台记录降级日志 [ai] 在线 AI 调用失败');
    await ctx.close();
  }

  await browser.close();
  const fail = out.filter((x) => !x.ok);
  console.log(`\n结果：${out.length - fail.length}/${out.length} PASS`);
  process.exit(fail.length ? 1 : 0);
})().catch((e) => {
  console.error('验收脚本异常：', e);
  process.exit(2);
});

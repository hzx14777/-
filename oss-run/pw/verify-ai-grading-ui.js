'use strict';
/**
 * 主观题 AI 评分 · 浏览器 UI 验收（Playwright）
 *
 * 使用与后端验收相同的隔离数据/端口 + mock DeepSeek：
 * - 学生端成绩单显示「AI 评分中」，轮询后自动出现逐题 AI 得分、扣分原因、评语、改进建议；
 * - AI 失败时显示失败状态提示；
 * - 截图存 output/ai-grading-verify/。
 *
 * 运行：node oss-run/pw/verify-ai-grading-ui.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const {
  startMockDeepSeek,
  bootServer,
  buildDb,
  startAndSubmit,
  freePort,
  ESSAY_ANSWERS
} = require('../yj-bff/scripts/verify-ai-grading.js');

(async () => {
  const outDir = path.resolve(__dirname, '..', '..', 'output', 'ai-grading-verify');
  fs.mkdirSync(outDir, { recursive: true });
  const mock = await startMockDeepSeek({ delayMs: 10000 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-ai-grading-ui-'));
  const port = await freePort();
  const sess = await bootServer({
    port,
    dataDir: tmpDir,
    extraEnv: {
      YJ_DEEPSEEK_API_KEY: 'test-key',
      YJ_DEEPSEEK_BASE_URL: mock.baseUrl,
      YJ_DEEPSEEK_MODEL: 'deepseek-chat',
      YJ_AI_GRADING_TIMEOUT_MS: '60000'
    }
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const db = buildDb();
    const context = await browser.newContext({
      viewport: { width: 430, height: 932 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true
    });
    await context.addInitScript(() => {
      try {
        localStorage.setItem('yj_pwa_install_dismissed_at', String(Date.now()));
      } catch {
        /* ignore */
      }
    });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

    /* UI 登录学生账号 */
    await page.goto(`${sess.base}/yj/login`, { waitUntil: 'domcontentloaded' });
    await page.locator('input[name="account"]').fill('2023011');
    await page.locator('input[type="password"]').fill('123456');
    await page.getByRole('button', { name: /登\s*录/ }).click();
    await page.waitForTimeout(1500);
    console.log('after login url:', page.url());
    assert.ok(!page.url().includes('/login'), '学生 UI 登录后仍停留在登录页');

    /* API 提交一份带主观题的答卷（AI 延迟 10s x 2 题） */
    const studentToken = await sess.login('2023011');
    const delayed = `MOCK_AI_DELAY ${ESSAY_ANSWERS.q_007}`;
    const { attemptId } = await startAndSubmit(sess, studentToken, db, 'e_dp_admission', {
      overrideEssay: { q_007: delayed, q_014: `MOCK_AI_DELAY ${ESSAY_ANSWERS.q_014}` }
    });
    await page.goto(`${sess.base}/yj/result/${attemptId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => /AI 正在批改主观题|主观题 AI 正在评分|AI 评分中/.test(document.body.innerText),
      null,
      { timeout: 20000 }
    );
    const pendingText = await page.locator('body').innerText();
    console.log('pending state: PASS (AI 评分中)');
    await page.screenshot({ path: path.join(outDir, '01-ai-grading-pending.png'), fullPage: true });

    await page.waitForFunction(
      () =>
        document.body.innerText.includes('主观题 AI 评分已完成') &&
        document.body.innerText.includes('扣分原因') &&
        document.body.innerText.includes('改进建议') &&
        document.body.innerText.includes('测试评语'),
      null,
      { timeout: 90000 }
    );
    await page.waitForTimeout(400);
    const doneText = await page.locator('body').innerText();
    assert.ok(!doneText.includes('评分要点对照'), '学生成绩单不应展示评分要点对照');
    assert.ok(!doneText.includes('权重'), '学生成绩单不应暴露评分权重');
    assert.ok(!doneText.includes('AI 评分置信度'), '学生成绩单不应展示内部置信度');
    assert.ok(doneText.includes('AI 评分参考总分'), '完成态应显示 AI 评分参考总分');
    assert.ok(doneText.includes('AI 评语'), '完成态应显示 AI 评语');
    assert.ok(doneText.includes('改进建议'), '完成态应显示改进建议');
    assert.ok(/AI 评分\s+[\d.]+\s*\/\s*\d+/.test(doneText), '应显示逐题 AI 得分');
    assert.ok(doneText.includes('待教师确认'), '成绩应仍待教师确认');
    assert.ok(pendingText.includes('AI'), '评分中应有 AI 状态提示');
    console.log('done state: PASS (逐题得分 / 扣分原因 / 评语 / 改进建议)');
    await page.screenshot({ path: path.join(outDir, '02-ai-grading-done.png'), fullPage: true });

    /* 学员端「历史评分报告」：应展示真实答卷与服务器报告，而不是旧的演示性 V2 报告 */
    const resultResp = await sess.req('GET', `/api/v1/attempts/${attemptId}/result`, { token: studentToken });
    const examTitle = sess.data(resultResp).examTitle;
    await page.goto(`${sess.base}/yj/reports`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      (title) => document.body.innerText.includes(title) && document.body.innerText.includes('查看评分报告'),
      examTitle,
      { timeout: 20000 }
    );
    const reportsText = await page.locator('body').innerText();
    assert.ok(reportsText.includes('待教师确认'), '报告列表应显示待教师确认状态');
    assert.ok(reportsText.includes('AI参考') || reportsText.includes('待确认'), '报告列表应展示服务器报告汇总');
    assert.ok(reportsText.includes('查看评分报告'), '报告列表应提供查看评分报告入口');
    console.log('reports list: PASS (真实答卷列表 / 待教师确认 / 查看评分报告)');
    await page.screenshot({ path: path.join(outDir, '04-ai-grading-reports.png'), fullPage: true });

    /* 再提交一份 AI 失败的答卷，验证失败状态提示 */
    const { attemptId: failId } = await startAndSubmit(sess, studentToken, db, 'e_dp_admission', {
      overrideEssay: {
        q_007: `MOCK_AI_FAIL ${ESSAY_ANSWERS.q_007}`,
        q_014: `MOCK_AI_FAIL ${ESSAY_ANSWERS.q_014}`
      }
    });
    await page.goto(`${sess.base}/yj/result/${failId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => /评分失败|AI 评分服务异常|主观题 AI 评分暂不可用|待教师人工评分/.test(document.body.innerText),
      null,
      { timeout: 40000 }
    );
    await page.waitForTimeout(400);
    const failText = await page.locator('body').innerText();
    assert.ok(/评分失败|AI 评分服务异常|主观题 AI 评分暂不可用/.test(failText), '失败态应有明确提示');
    console.log('failed state: PASS (AI 评分失败提示)');
    await page.screenshot({ path: path.join(outDir, '03-ai-grading-failed.png'), fullPage: true });

    console.log('console errors:', consoleErrors.length);
    assert.equal(consoleErrors.length, 0, `浏览器控制台存在错误：${consoleErrors.slice(0, 3).join(' | ')}`);
    console.log('UI 验收全部通过');
  } finally {
    await browser.close();
    await sess.stop();
    await new Promise((resolve) => mock.server.close(resolve));
  }
})().catch((e) => {
  console.error('UI 验收失败：', e && e.stack ? e.stack : e);
  process.exit(1);
});

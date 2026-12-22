#!/usr/bin/env node
/**
 * P1-11 三端系统浏览器回归 + 截图基线
 *
 * 覆盖矩阵：3 档视口（390 / 768 / 1280）× 3 个浏览器画像（Android Chrome / iOS Safari / 鸿蒙浏览器）
 * 每个组合使用隔离的临时库（seed.build()）与独立 BFF 进程，执行同一条学员主链路：
 *   登录(账号口令) → 大厅 → 考试详情 → 作答（练习）→ 交卷 → 成绩单 → 错题本
 * 断言：
 *   - 每个关键页无横向滚动（documentElement.scrollWidth <= innerWidth）
 *   - 全流程无 console error / pageerror / requestfailed
 *   - Web 形态 meta `yj-config` = shell=false；manifest 可达；Service Worker 注册成功
 *   - 页面按设备能力进入预期布局（≤820 宽为 mobile，1280 为 desktop）
 * 产出：
 *   output/platform-compat/baseline/<engine>-<width>/01~07-*.png
 *   output/platform-compat/baseline/report.json
 *
 * 运行：node oss-run/pw/p1-11-browser-baseline.js
 * 依赖：oss-run/pw 下的 playwright（chromium + webkit 内核已安装）
 *
 * 说明：鸿蒙浏览器在 PC 端用 Chromium + OpenHarmony/ArkWeb UA 近似（ArkWeb 同为 Chromium 内核），
 * 真机 ArkWeb 行为由 H-07 真机矩阵覆盖；iOS Safari 使用 WebKit 内核，非真机 Safari 外壳差异（地址栏、PWA 安装）由 P3-08 覆盖。
 */
'use strict';

const { chromium, webkit } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..'); // oss-run
const BFF_DIR = path.join(ROOT, 'yj-bff');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const DIST = path.join(ROOT, 'exam-front-react', 'dist');
const seed = require(path.join(BFF_DIR, 'seed.js'));
const OUT_ROOT = path.resolve(ROOT, '..', 'output', 'platform-compat', 'baseline');

const PORT = Number(process.env.P1_11_PORT || 18111);
const BASE = `http://127.0.0.1:${PORT}`;
const SOURCE_DATA = path.join(BFF_DIR, 'data');
/* 演示库（含章节题库 / 错题 / 可开考考试）优先；不存在时退回 seed.build() */
const EXAM_ID = process.env.P1_11_EXAM || 'ex_v2_42f02263';
const PRACTICE_BANK = process.env.P1_11_BANK || 'bank_plan_3ffedf5f_w01';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 递归复制目录（Windows 下 fs.cpSync 在部分环境会异常退出，统一用逐文件复制） */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

const VIEWPORTS = [
  { key: '390', width: 390, height: 844, dpr: 2 },
  { key: '768', width: 768, height: 1024, dpr: 2 },
  { key: '1280', width: 1280, height: 800, dpr: 1 }
];

const UAS = {
  'android-chrome': {
    phone:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    tablet:
      'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  },
  'ios-safari': {
    phone:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    tablet:
      'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  },
  'harmony-browser': {
    phone:
      'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile HuaweiBrowser/5.0.4.300',
    tablet:
      'Mozilla/5.0 (Tablet; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 HuaweiBrowser/5.0.4.300'
  }
};

const ENGINES = [
  { key: 'android-chrome', launcher: chromium },
  { key: 'ios-safari', launcher: webkit },
  { key: 'harmony-browser', launcher: chromium }
];

function uaFor(engineKey, width) {
  return width <= 480 ? UAS[engineKey].phone : UAS[engineKey].tablet;
}

/* ============================ 临时服务 ============================ */
async function bootServer(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(path.join(SOURCE_DATA, 'db.json'))) {
    copyDir(SOURCE_DATA, dataDir);
  } else {
    fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(seed.build(), null, 2));
  }
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.join(BFF_DIR, '..'),
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_DIST: DIST,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_SERVICE_BUS_ENABLED: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));

  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`${BASE}/api/v1/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* waiting */
    }
    await sleep(150);
  }
  if (!ready) {
    child.kill();
    throw new Error(`BFF 启动超时，日志：${logs.join('').slice(-500)}`);
  }
  return {
    child,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((res) => child.once('exit', res));
      child.kill();
      await Promise.race([exited, sleep(1500)]);
    }
  };
}

/* ============================ 单场景回归 ============================ */
async function runScenario(spec, browserLauncher) {
  const dirName = `${spec.engine}-${spec.width}`;
  const shotDir = path.join(OUT_ROOT, dirName);
  fs.mkdirSync(shotDir, { recursive: true });
  for (const f of fs.readdirSync(shotDir)) {
    if (/^\d\d-.*\.png$/.test(f)) fs.unlinkSync(path.join(shotDir, f));
  }

  const dataDir = path.join(os.tmpdir(), `yj-p111-${spec.engine}-${spec.width}-${process.pid}`);
  const result = {
    scenario: dirName,
    engine: spec.engine,
    width: spec.width,
    height: spec.height,
    ua: uaFor(spec.engine, spec.width),
    browserVersion: '',
    expectedDevice: spec.width <= 820 ? 'mobile' : 'desktop',
    steps: [],
    consoleErrors: [],
    requestFailures: [],
    httpErrors: [],
    screenshots: [],
    pass: true
  };

  const server = await bootServer(dataDir);
  let browser = null;
  try {
    browser = await browserLauncher.launch({ headless: true });
    result.browserVersion = browser.version();
    const context = await browser.newContext({
      viewport: { width: spec.width, height: spec.height },
      deviceScaleFactor: spec.dpr,
      hasTouch: true,
      isMobile: spec.width <= 820,
      userAgent: result.ua,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai'
    });
    /* 主链路回归屏蔽 PWA 安装引导（固定浮层会遮挡底部导航，干扰页面基线）；引导本身在 ios-safari-390 单独验证 */
    await context.addInitScript(() => {
      try {
        localStorage.setItem('yj_pwa_install_dismissed_at', String(Date.now()));
      } catch {
        /* ignore */
      }
    });
    const page = await context.newPage();

    page.on('console', (m) => {
      if (m.type() === 'error') result.consoleErrors.push(m.text().slice(0, 300));
    });
    page.on('pageerror', (e) => result.consoleErrors.push(`PAGEERROR ${e.message.slice(0, 300)}`));
    page.on('requestfailed', (r) => {
      const f = r.failure();
      if (f && /ERR_ABORTED/.test(f.errorText || '')) return; // 路由切换取消的在途请求
      result.requestFailures.push(`${r.method()} ${r.url().slice(0, 200)} ${f ? f.errorText : ''}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400) result.httpErrors.push(`${r.status()} ${r.url().slice(0, 200)}`);
    });

    const record = async (name, ok, detail) => {
      result.steps.push({ name, ok: !!ok, detail: detail || '' });
      if (!ok) result.pass = false;
      console.log(`    ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
    };

    const shot = async (file) => {
      const p = path.join(shotDir, file);
      await page.screenshot({ path: p, fullPage: false, animations: 'disabled' });
      result.screenshots.push(`${dirName}/${file}`);
    };

    const checkOverflow = async (label) => {
      const m = await page.evaluate(() => {
        const de = document.documentElement;
        const b = document.body;
        const sw = Math.max(de.scrollWidth, b ? b.scrollWidth : 0);
        return { sw, iw: window.innerWidth, bw: b ? b.scrollWidth : 0 };
      });
      const ok = m.sw <= m.iw + 1;
      await record(`${label} 无横向滚动`, ok, `scrollWidth=${m.sw} innerWidth=${m.iw}`);
    };

    /* ---------- 1. 登录页（同时校验 Web 形态基线：meta / manifest / SW） ---------- */
    await page.goto(`${BASE}/yj/login`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('#gh-acc', { timeout: 15000 });
    await page.waitForTimeout(700);

    const meta = (await page.locator('meta[name="yj-config"]').getAttribute('content')) || '';
    const metaOk = /(^|;)\s*shell=false(;|$)/.test(meta) && /(^|;)\s*api=\/yjapi(;|$)/.test(meta);
    await record('Web 形态 meta 配置', metaOk, meta.slice(0, 140));
    result.meta = meta;

    const manifestCheck = await page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      if (!link) return { ok: false, why: 'missing link[rel=manifest]', href: '' };
      const href = link.getAttribute('href') || '';
      try {
        const r = await fetch(href, { cache: 'no-store' });
        const j = await r.json();
        return { ok: r.status === 200 && !!j.name && !!j.icons && j.icons.length >= 3, why: `${r.status} ${j.name || ''} icons=${j.icons ? j.icons.length : 0}`, href };
      } catch (e) {
        return { ok: false, why: String(e && e.message), href };
      }
    });
    await record('PWA manifest 可达', manifestCheck.ok, manifestCheck.why);

    const swCheck = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { ok: false, why: 'no serviceWorker API' };
      try {
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, rej) => setTimeout(() => rej(new Error('ready timeout 6s')), 6000))
        ]);
        return { ok: !!reg && !!reg.active, why: `${reg && reg.scope} ${reg && reg.active ? reg.active.state : 'none'}` };
      } catch (e) {
        return { ok: false, why: String(e && e.message) };
      }
    });
    await record('Service Worker 注册（Web）', swCheck.ok, swCheck.why);

    await shot('01-login.png');
    await checkOverflow('登录页');

    await page.fill('#gh-acc', '2023011');
    await page.fill('#gh-pwd', '123456');
    await page.click('button.gh-signin');
    await page.waitForURL(/\/yj\/hall(\?|$)/, { timeout: 20000 });
    await page.waitForTimeout(1300);
    const dev = await page.evaluate(() => document.documentElement.getAttribute('data-device'));
    const hallText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await record(
      '登录 → 大厅',
      hallText.length > 80 && /题库|每日任务/.test(hallText),
      `布局=${dev} 文本=${hallText.length}字`
    );
    await record('设备布局判定', dev === result.expectedDevice, `期望 ${result.expectedDevice} 实得 ${dev}`);
    await shot('02-hall.png');
    await checkOverflow('大厅');

    /* ---------- 2. 考试详情 ---------- */
    await page.goto(`${BASE}/yj/exam/${EXAM_ID}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('button:has-text("开始考试"), button:has-text("继续答题")', { timeout: 15000 });
    await page.waitForTimeout(900);
    const detailText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await record('考试详情', /题量|题\b/.test(detailText) && detailText.length > 80, `${detailText.slice(0, 40)}…`);
    await shot('03-exam-detail.png');
    await checkOverflow('考试详情');

    /* ---------- 3. 章节题库练习 ---------- */
    await page.goto(`${BASE}/yj/practice/${PRACTICE_BANK}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('.kb-flash-card', { timeout: 15000 });
    await page.waitForTimeout(700);
    const practiceText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await record('练习页（章节题库）', practiceText.length > 60, `文本=${practiceText.length}字`);
    await shot('04-practice.png');
    await checkOverflow('练习页');

    /* ---------- 4. 开始考试 → 作答 ---------- */
    await page.goto(`${BASE}/yj/exam/${EXAM_ID}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('button:has-text("开始考试"), button:has-text("继续答题")', { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.locator('button:has-text("开始考试"), button:has-text("继续答题")').first().click();
    await page.waitForURL(/\/yj\/answer\//, { timeout: 20000 });
    await page.waitForTimeout(1200);

    const opt = page.locator('.m-opt, .yj-option').first();
    if ((await opt.count()) > 0) {
      await opt.click();
      await page.waitForTimeout(300);
    }
    await shot('05-answer.png');
    const answerText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await record('作答页', /交卷/.test(answerText), `已答选项=${(await opt.count()) > 0} 文本=${answerText.length}字`);
    await checkOverflow('作答页');

    /* ---------- 5. 交卷 → 成绩单 ---------- */
    const submitBtn = page.locator('.m-exam-submit, .yj-exam-bar button:has-text("交卷")').first();
    await submitBtn.click();
    const confirmBtn = page.locator('button:has-text("确认交卷")').first();
    await confirmBtn.waitFor({ timeout: 8000 });
    await confirmBtn.click();
    await page.waitForURL(/\/yj\/result\//, { timeout: 25000 });
    await page.waitForTimeout(1600);
    const resultText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await record('交卷 → 成绩单', /得分|分/.test(resultText) && resultText.length > 60, `${resultText.slice(0, 50)}…`);
    await shot('06-result.png');
    await checkOverflow('成绩单');

    /* ---------- 6. 错题本 ---------- */
    await page.goto(`${BASE}/yj/wrong`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1300);
    const wrongText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await record('错题本', wrongText.includes('错题') && wrongText.length > 50, `文本=${wrongText.length}字`);
    await shot('07-wrong.png');
    await checkOverflow('错题本');

    /* ---------- 控制台 / 网络错误 ---------- */
    await record('无 console error', result.consoleErrors.length === 0, result.consoleErrors.slice(0, 2).join(' | '));
    await record('无失败请求', result.requestFailures.length === 0, result.requestFailures.slice(0, 2).join(' | '));
    await record('无 4xx/5xx 响应', result.httpErrors.length === 0, result.httpErrors.slice(0, 2).join(' | '));

    /* ---------- 7. iOS Safari PWA 安装引导（P1-08）：单独上下文，不屏蔽提示 ---------- */
    if (spec.engine === 'ios-safari' && spec.width === 390) {
      const tipCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        hasTouch: true,
        isMobile: true,
        userAgent: uaFor(spec.engine, spec.width),
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai'
      });
      const tipPage = await tipCtx.newPage();
      await tipPage.goto(`${BASE}/yj/login`, { waitUntil: 'load', timeout: 30000 });
      await tipPage.waitForSelector('#gh-acc', { timeout: 15000 });
      await tipPage.waitForTimeout(3600);
      const tipInfo = await tipPage.evaluate(() => ({
        secure: window.isSecureContext,
        standalone: navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches,
        ua: navigator.userAgent.slice(0, 80),
        ls: (() => { try { return localStorage.getItem('yj_pwa_install_dismissed_at'); } catch { return 'ERR'; } })(),
        tip: !!document.querySelector('.yj-pwa-tip'),
        tipText: document.querySelector('.yj-pwa-tip') ? document.querySelector('.yj-pwa-tip').innerText.replace(/\s+/g, ' ').slice(0, 60) : ''
      }));
      const tipOk = !!tipInfo.tip;
      if (tipOk) {
        await tipPage.screenshot({ path: path.join(shotDir, '08-pwa-install-tip.png'), fullPage: false, animations: 'disabled' });
        result.screenshots.push(`${dirName}/08-pwa-install-tip.png`);
      }
      await record('iOS PWA 安装引导出现', tipOk, JSON.stringify(tipInfo));
      await tipCtx.close();
    }

    await context.close();
  } catch (e) {
    result.pass = false;
    result.steps.push({ name: '场景异常', ok: false, detail: e && e.message ? e.message.slice(0, 300) : String(e) });
    console.log(`    FAIL  场景异常 · ${e && e.message ? e.message.slice(0, 200) : e}`);
    try {
      const pages = browser && browser.contexts()[0] ? browser.contexts()[0].pages() : [];
      if (pages[0]) {
        await pages[0].screenshot({ path: path.join(shotDir, '99-failure.png'), fullPage: true, animations: 'disabled' }).catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    await server.stop();
    await sleep(250);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
  return result;
}

/* ============================ 入口 ============================ */
(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    console.error(`未找到 Web 产物：${DIST}/index.html，请先执行 npm run build`);
    process.exit(2);
  }
  fs.mkdirSync(OUT_ROOT, { recursive: true });

  const only = process.env.P1_11_ONLY ? process.env.P1_11_ONLY.split(',') : null;
  const specs = [];
  for (const engine of ENGINES) {
    for (const vp of VIEWPORTS) {
      const spec = { engine: engine.key, ...vp, launcher: engine.launcher };
      if (only && !only.includes(`${spec.engine}-${spec.width}`)) continue;
      specs.push(spec);
    }
  }

  console.log(`P1-11 三端浏览器回归：${specs.length} 个场景，产物 ${DIST}`);
  const results = [];
  for (const spec of specs) {
    console.log(`\n[${spec.engine} @ ${spec.width}x${spec.height}]`);
    const r = await runScenario(spec, spec.launcher);
    results.push(r);
    console.log(`  => ${r.pass ? 'PASS' : 'FAIL'}（${r.steps.filter((s) => s.ok).length}/${r.steps.length} 步）`);
  }

  const report = {
    task: 'P1-11 三端系统浏览器回归与截图基线',
    generatedAt: new Date().toISOString(),
    base: BASE,
    dist: DIST,
    examId: EXAM_ID,
    matrix: { viewports: VIEWPORTS.map((v) => v.key), engines: ENGINES.map((e) => e.key) },
    totals: {
      scenarios: results.length,
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length
    },
    results
  };
  fs.writeFileSync(path.join(OUT_ROOT, 'report.json'), JSON.stringify(report, null, 2));

  console.log('\n================ 汇总 ================');
  for (const r of results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.scenario.padEnd(24)} ${r.steps.filter((s) => s.ok).length}/${r.steps.length}  ${r.consoleErrors.length ? `consoleErr=${r.consoleErrors.length}` : ''}`);
    for (const s of r.steps.filter((x) => !x.ok)) console.log(`      ! ${s.name} · ${s.detail}`);
  }
  console.log(`\n截图：${OUT_ROOT}\\<engine>-<width>\\01~07-*.png`);
  console.log(`报告：${path.join(OUT_ROOT, 'report.json')}`);
  process.exit(report.totals.failed ? 1 : 0);
})().catch((e) => {
  console.error('FAILED:', e && e.stack ? e.stack : e);
  process.exit(2);
});

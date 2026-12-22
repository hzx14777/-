/**
 * 第四批移动端验收：账户导入（390 宽）
 *
 * 只做可回滚 / 不写库的动作：
 *   - 预检走真实接口（dryRun=1，服务端不落库）
 *   - 正式导入用 route 拦截返回合成结果，校验请求体（csv / mode / allowWeakPassword / defaultPassword），
 *     不向本地账号库写入任何账号
 */
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1';
const OUT = 'C:/Users/24243/Desktop/考试项目/output/mobile-batch4';
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
const errors = [];
const badAssets = [];
let lastBody = null;

function ck(cond, name, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

async function login(ctx) {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
  p.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  p.on('response', (r) => {
    if (r.status() >= 400 && /\/assets\//.test(r.url())) badAssets.push(r.status() + ' ' + r.url());
  });
  await p.goto(BASE + '/yj/login', { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(800);
  await p.locator('input').first().fill('admin');
  await p.locator('input[type=password]').fill('123456');
  await p.locator('button').filter({ hasText: '登' }).first().click();
  await p.waitForURL((u) => !/\/login/.test(u.toString()), { timeout: 60000 });
  await p.waitForTimeout(1500);
  return p;
}

const go = async (p, route, wait = 1800) => {
  await p.goto(BASE + '/yj/' + route, { waitUntil: 'load', timeout: 60000 });
  await p.waitForTimeout(wait);
};

const statsText = async (p) => (await p.locator('.m-im-stats').innerText()).replace(/\s+/g, ' ');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, acceptDownloads: true
  });
  const p = await login(ctx);
  await go(p, 'accounts/import');

  /* ---------- 基本结构 ---------- */
  ck((await p.locator('.m-unsupported').count()) === 0, '账户导入不再是电脑端兜底页');
  ck((await p.locator('.m-sc-title h2').innerText()).includes('账户导入'), '标题为「账户导入」');
  ck((await p.locator('.m-wb-step').count()) === 4, '四步胶囊：选数据/选项/预检/导入');
  ck((await p.locator('.m-im-file').count()) === 1, '有「选择文件」入口（原生 file picker）');
  ck((await p.locator('input[type=file]').count()) === 1, '存在隐藏 file input');
  ck((await p.locator('.m-im-mode').count()) === 2, '重复策略两个选项');
  ck((await p.locator('.m-im-mode.on').innerText()).includes('跳过'), '默认策略为「跳过」（与 PC 一致）');
  ck((await p.locator('.m-im-pwd input').getAttribute('type')) === 'password', '默认口令默认隐藏');
  await p.locator('.m-im-pwd button').click();
  ck((await p.locator('.m-im-pwd input').getAttribute('type')) === 'text', '口令可切换明文');
  await p.locator('.m-im-pwd button').click();
  ck((await p.locator('.m-im-sw').getAttribute('class')).indexOf('on') < 0, '弱口令默认关闭');
  await p.screenshot({ path: `${OUT}/01-账户导入-初始.png` });

  /* ---------- 下载模板 ---------- */
  const [dl] = await Promise.all([
    p.waitForEvent('download', { timeout: 15000 }),
    p.locator('.m-sc-refresh').click()
  ]);
  ck(/账户导入模板\.csv$/.test(dl.suggestedFilename()), '下载模板文件名正确', dl.suggestedFilename());
  await p.screenshot({ path: `${OUT}/02-账户导入-已下载模板.png` });

  /* ---------- 真实预检：混合行（空文本时按钮应为禁用） ---------- */
  ck(await p.locator('.m-im-bar .m-mg-act').isDisabled(), '未填数据时「预检」禁用');
  ck(await p.locator('.m-im-bar .m-gr-submit').isDisabled(), '未预检时「确认导入」禁用');

  const TEXT = ['账号,姓名,角色,密码', 'zz_m4_001,测试甲,学生,Abc@123456', 'admin,管理员,管理员,Abc@123456', 'zz_m4_bad,测试丙,不存在的角色,Abc@123456'].join('\n');
  await p.locator('.m-im-textarea').fill(TEXT);
  await p.waitForTimeout(300);
  ck((await p.locator('.m-im-meta span').innerText()).includes('3 行'), '行数估算为 3（不含表头）', await p.locator('.m-im-meta span').innerText());

  await p.locator('.m-im-bar .m-mg-act').click();
  await p.waitForTimeout(1800);
  const st = await statsText(p);
  ck(/总行数\s*3/.test(st), '预检：总行数 3', st);
  ck(/可创建\s*1/.test(st), '预检：可创建 1 行（新账号）', st);
  ck(/跳过\s*1/.test(st), '预检：跳过 1 行（admin 已存在）', st);
  ck(/失败\s*1/.test(st), '预检：失败 1 行（角色非法）', st);
  ck((await p.locator('.m-im-reasons .m-badge').count()) > 0, '预检：原因分布 chips');
  ck((await p.locator('.m-im-row').count()) === 3, '预检：3 张明细卡');
  ck((await p.locator('.m-im-row.bad').count()) === 1, '预检：失败行有红底样式');
  await p.screenshot({ path: `${OUT}/03-账户导入-预检结果.png` });

  /* 筛选 */
  await p.locator('.m-im-filters .m-chip').filter({ hasText: '失败' }).click();
  await p.waitForTimeout(300);
  ck((await p.locator('.m-im-row').count()) === 1, '筛选「失败」只剩 1 行');
  await p.locator('.m-im-filters .m-chip').filter({ hasText: '全部' }).click();
  await p.waitForTimeout(300);
  ck((await p.locator('.m-im-row').count()) === 3, '筛选「全部」恢复 3 行');

  /* 导出报告（预检态） */
  const [rep] = await Promise.all([
    p.waitForEvent('download', { timeout: 15000 }),
    p.locator('.m-mg-acts .m-mg-act').filter({ hasText: '导出报告' }).click()
  ]);
  ck(/账户导入报告-\d{4}-\d{2}-\d{2}\.csv$/.test(rep.suggestedFilename()), '预检态可导出报告', rep.suggestedFilename());

  /* ---------- 弱口令专属提示 ---------- */
  const WEAK = ['账号,姓名,角色,密码', 'zz_m4_w1,弱口令甲,学生,123456', 'zz_m4_w2,弱口令乙,学生,abc'].join('\n');
  await p.locator('.m-im-textarea').fill(WEAK);
  await p.waitForTimeout(300);
  ck((await p.locator('.m-im-row').count()) === 0, '改数据后旧结果清空');
  await p.locator('.m-im-bar .m-mg-act').click();
  await p.waitForTimeout(1800);
  ck((await p.locator('.m-im-warn').count()) === 1, '全部失败且原因仅弱口令时出现提示卡');
  await p.screenshot({ path: `${OUT}/04-账户导入-弱口令提示.png` });
  await p.locator('.m-im-warn .m-gr-submit').click();
  await p.waitForTimeout(1800);
  ck((await p.locator('.m-im-warn').count()) === 0, '放开弱口令后提示消失');
  const st2 = await statsText(p);
  ck(/可创建\s*2/.test(st2), '放开弱口令后 2 行可创建', st2);
  ck((await p.locator('.m-im-sw').getAttribute('class')).indexOf('on') >= 0, '弱口令开关已打开');
  await p.screenshot({ path: `${OUT}/05-账户导入-放开弱口令.png` });

  /* ---------- 正式导入（拦截，不写库） ---------- */
  await ctx.route('**/api/v1/accounts/import', async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = JSON.parse(req.postData() || '{}');
    lastBody = body;
    if (body.dryRun) return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requestId: 'mock',
        code: 'OK',
        message: 'success',
        data: {
          dryRun: false,
          mode: body.mode,
          summary: {
            total: 2, created: 1, updated: 0, skipped: 0, failed: 1, ok: 1,
            reasons: [{ code: 'ACCOUNT_EXISTS_OR_BAD', label: '账号被占用', count: 1, action: 'failed' }]
          },
          items: [
            { line: 2, account: 'zz_m4_w1', name: '弱口令甲', role: 'student', action: 'created', code: 'OK', reason: '已创建', detail: '', userId: 'u_mock1' },
            { line: 3, account: 'zz_m4_w2', name: '弱口令乙', role: 'student', action: 'failed', code: 'ACCOUNT_EXISTS', reason: '账号已存在（并发写入）', detail: '', userId: '' }
          ]
        }
      })
    });
  });

  await p.locator('.m-im-bar .m-gr-submit').click();
  await p.waitForTimeout(600);
  ck((await p.locator('.ant-modal-confirm').count()) >= 1, '确认导入前弹确认框');
  ck((await p.locator('.ant-modal-confirm').innerText()).includes('确认导入 2 个账号'), '确认框写明将写入 2 个账号');
  await p.screenshot({ path: `${OUT}/06-账户导入-确认弹窗.png` });

  await p.locator('.ant-modal-confirm .ant-btn-primary').click();
  await p.waitForTimeout(1600);

  ck(!!lastBody, '正式导入已发出请求');
  ck(lastBody && lastBody.dryRun === false, '请求体 dryRun=false');
  ck(lastBody && lastBody.mode === 'skip', '请求体 mode=skip（默认策略）');
  ck(lastBody && lastBody.allowWeakPassword === true, '请求体带 allowWeakPassword=true');
  ck(lastBody && lastBody.defaultPassword === '', '默认口令留空');
  ck(lastBody && lastBody.csv === WEAK, '请求体 csv 与输入完全一致');

  const st3 = await statsText(p);
  ck(/成功\s*1/.test(st3), '结果：成功 1 行', st3);
  ck(/失败\s*1/.test(st3), '结果：失败 1 行', st3);
  ck((await p.locator('#m-im-result .m-card-title').first().innerText()).includes('导入结果'), '出现「4. 导入结果」块');
  ck((await p.locator('.m-im-row .m-badge').filter({ hasText: '已创建' }).count()) === 1, '明细卡显示「已创建」');
  ck((await p.locator('.m-im-tip').count()) === 1, '失败行给出原样重投说明');
  const retry = p.locator('.m-im-bar .m-gr-submit');
  ck((await retry.innerText()).includes('重试失败行（1）'), '吸底条变为「重试失败行（1）」', await retry.innerText());
  await p.screenshot({ path: `${OUT}/07-账户导入-导入结果.png` });

  /* 重试失败行 */
  lastBody = null;
  await retry.click();
  await p.waitForTimeout(1200);
  ck(lastBody && lastBody.dryRun === false, '重试仍走正式导入（不预检）');
  ck(lastBody && lastBody.mode === 'skip', '重试沿用 skip 策略（幂等跳过已成功行）');

  /* ---------- 真实选文件（原生 file picker 的读取路径） ---------- */
  await go(p, 'accounts/import', 1600);
  const csv = Buffer.from(['账号,姓名,角色,密码', 'zz_file_01,文件甲,学生,Abc@123456', 'zz_file_02,文件乙,教师,Abc@123456'].join('\n'), 'utf8');
  await p.locator('input[type=file]').setInputFiles({ name: 'acc-mobile.csv', mimeType: 'text/csv', buffer: csv });
  await p.waitForTimeout(500);
  ck((await p.locator('.m-im-picked > span:not(.anticon)').innerText()).includes('acc-mobile.csv'), '选文件后显示文件名');
  ck((await p.locator('.m-im-textarea').inputValue()).includes('zz_file_01'), '文件内容已读入输入框');
  ck((await p.locator('.m-im-meta span').innerText()).includes('2 行'), '选文件后行数识别为 2', await p.locator('.m-im-meta span').innerText());
  await p.screenshot({ path: `${OUT}/09-账户导入-选文件.png` });
  await p.locator('.m-im-picked button').click();
  await p.waitForTimeout(300);
  ck((await p.locator('.m-im-picked').count()) === 0 && (await p.locator('.m-im-textarea').inputValue()) === '', '可移除已选文件并清空');

  /* ---------- 明细分批渲染（60 行 → 先 50 行 + 加载更多） ---------- */
  await ctx.unroute('**/api/v1/accounts/import');
  await ctx.route('**/api/v1/accounts/import', async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = JSON.parse(req.postData() || '{}');
    if (!body.dryRun) return route.continue();
    const items = Array.from({ length: 60 }, (_, i) => ({
      line: i + 2,
      account: `zz_bulk_${String(i + 1).padStart(3, '0')}`,
      name: `批量${i + 1}`,
      role: 'student',
      action: i % 10 === 0 ? 'fail' : i % 5 === 0 ? 'skip' : 'create',
      code: i % 10 === 0 ? 'ROLE_INVALID' : i % 5 === 0 ? 'ACCOUNT_EXISTS' : 'OK',
      reason: i % 10 === 0 ? '角色不存在' : i % 5 === 0 ? '账号已存在，将跳过' : '可创建',
      detail: ''
    }));
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requestId: 'mock-bulk', code: 'OK', message: 'success',
        data: {
          dryRun: true, mode: body.mode,
          summary: {
            total: 60, created: 0, updated: 0, skipped: 12, failed: 6,
            ok: 42,
            reasons: [
              { code: 'ROLE_INVALID', label: '角色不存在', count: 6, action: 'fail' },
              { code: 'ACCOUNT_EXISTS', label: '账号已存在', count: 12, action: 'skip' }
            ]
          },
          items
        }
      })
    });
  });
  await p.locator('.m-im-textarea').fill('账号,姓名,角色,密码\nbatch,批量,学生,Abc@123456');
  await p.waitForTimeout(200);
  await p.locator('.m-im-bar .m-mg-act').click();
  await p.waitForTimeout(1200);
  ck((await p.locator('.m-im-row').count()) === 50, '60 行明细先渲染 50 张卡');
  ck((await p.locator('.m-wb-more').innerText()).includes('还剩 10 行'), '显示「加载更多（还剩 10 行）」');
  await p.screenshot({ path: `${OUT}/10-账户导入-分批明细.png` });
  await p.locator('.m-wb-more').click();
  await p.waitForTimeout(500);
  ck((await p.locator('.m-im-row').count()) === 60, '加载更多后渲染 60 张卡');
  ck((await p.locator('.m-wb-more').count()) === 0, '没有更多时按钮消失');
  ck((await p.locator('.m-im-row.bad').count()) === 6, '失败行高亮 6 张');
  await ctx.unroute('**/api/v1/accounts/import');

  /* 桌面端未受影响 ---------- */
  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const d = await login(dctx);
  await go(d, 'accounts/import', 2200);
  ck((await d.locator('.m-im-page').count()) === 0, '桌面 /accounts/import 未渲染移动版');
  ck((await d.locator('.ant-upload-drag').count()) === 1, '桌面仍是 Upload.Dragger');
  ck((await d.locator('.ant-table').count()) === 0, '桌面未预检时不渲染表格');
  await d.screenshot({ path: `${OUT}/08-桌面账户导入.png` });

  await browser.close();

  console.log('\n==== 结果 ====', 'PASS', pass, 'FAIL', fail);
  console.log('JS 错误:', errors.length, errors.slice(0, 5));
  console.log('资源 4xx:', badAssets.length, badAssets.slice(0, 5));
  process.exit(fail === 0 && errors.length === 0 && badAssets.length === 0 ? 0 : 1);
})();

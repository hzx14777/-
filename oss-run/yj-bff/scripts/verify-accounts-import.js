'use strict';
/**
 * 管理员端「账号批量导入」专项验收脚本（接口级）
 *
 * 对应测试方案：《管理员端账号生成与业务流转测试方案》模块一 IMP-01 ~ IMP-12。
 * 结构分两块：
 *   A. 回归断言（PASS/FAIL，失败计入退出码）：模板、dryRun 不落库、正常导入、幂等重投、update 覆盖、
 *      文件内重复、行级错误矩阵、文件级异常、2000/2001 行边界、JSON/rows/text 输入形态、权限 403/401、
 *      并发导入、注入字段原样存储、导入后账号可登录且角色/权限正确、审计留痕。
 *   B. 缺陷探针（OPEN/FIXED，不计入退出码；设 STRICT_PROBES=1 后才计入）：
 *      F-01 模板/导入允许 admin 角色；F-02 不写 studentsMeta / 不校验 classId / 无同步事件；
 *      F-03 查重大小写敏感；F-04 allowWeakPassword 绕过且无首登改密；超长姓名未限制；
 *      dryRun 响应回显明文口令。修复后探针会打印 FIXED，届时可把探针改写成回归断言。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-accounts-import.js
 *      STRICT_PROBES=1 node oss-run/yj-bff/scripts/verify-accounts-import.js
 * 说明：脚本在系统临时目录复制一份 data/ 启隔离实例（端口 18135），不读写项目 data/，不触碰线上。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SRC_DATA = path.join(BFF_DIR, 'data');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const PORT = 18135;
const PASSWORD = '123456';
const STRONG = 'Abc@123456';
const STRONG2 = 'NewPwd@2026';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
let probeOpen = 0;
const S = Date.now().toString(36).slice(-5);
const ACC = {
  a: `i${S}a01`,
  b: `i${S}b02`,
  c: `i${S}c03`,
  d: `i${S}d04`,
  e: `i${S}e05`,
  f: `i${S}f06`,
  json: `i${S}j01`,
  arr: `i${S}r01`,
  dup: `i${S}dup`,
  mix: `i${S}mix`,
  admin: `i${S}adm`,
  caseLo: `i${S}case`,
  caseHi: `i${S}CASE`,
  weak: `i${S}weak`,
  meta: `i${S}meta`,
  sse: `i${S}sse`,
  permS: `i${S}ps`,
  permT: `i${S}pt`,
  badCls: `i${S}badcls`
};

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n        ') : e}`);
  }
}

/** 缺陷探针：fn 返回 { open: true(缺陷仍在) | false(已修复), detail }；异常按 OPEN 计 */
async function probe(id, name, fn) {
  try {
    const r = await fn();
    if (r.open) probeOpen += 1;
    console.log(`  ${r.open ? 'OPEN ' : 'FIXED'} [${id}] ${name}${r.detail ? ` :: ${r.detail}` : ''}`);
  } catch (e) {
    probeOpen += 1;
    console.log(`  OPEN  [${id}] ${name} :: 探测异常 ${e && e.message ? e.message : e}`);
  }
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

const csvCell = (v) => {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** 把二维数组拼成 CSV；可选 BOM 与 CRLF */
function toCsv(rows, { bom = false, crlf = false } = {}) {
  const nl = crlf ? '\r\n' : '\n';
  const text = rows.map((r) => r.map(csvCell).join(',')).join(nl);
  return (bom ? '\uFEFF' : '') + text;
}
/** 按行号（CSV 含表头，首行数据 line=2）找 item */
function itemOf(plan, line) {
  const it = (plan.items || []).find((x) => x.line === line);
  assert.ok(it, `未找到行号 ${line} 的结论：${JSON.stringify((plan.items || []).map((x) => [x.line, x.account, x.action, x.code]))}`);
  return it;
}

/* ---------------- 隔离实例 ---------------- */
function openSse(base, token) {
  const ac = new AbortController();
  const events = [];
  fetch(`${base}/api/v1/v2/sync/stream`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    signal: ac.signal
  }).then(async (res) => {
    if (!res.ok || !res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          let data = '';
          chunk.split('\n').forEach((line) => {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          });
          if (!data) continue;
          try { events.push({ event: ev, data: JSON.parse(data), at: Date.now() }); } catch { /* 忽略坏帧 */ }
        }
      }
    } catch { /* aborted */ }
  }).catch(() => { /* aborted */ });
  return {
    events,
    async waitFor(pred, timeoutMs = 2000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (events.some(pred)) return true;
        await sleep(50);
      }
      return false;
    },
    close: () => ac.abort()
  };
}

async function boot(dataDir) {
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  copyTree(SRC_DATA, dataDir);
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.dirname(BFF_DIR),
    env: {
      ...process.env,
      YJ_PORT: String(PORT),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_ALLOW_LEGACY_DEMO_LOGIN: '1',
      YJ_MOCK_PASSWORD: PASSWORD,
      YJ_AI_GRADING_ENABLED: '0',
      YJ_AI_DIFFICULTY_ENABLED: '0',
      YJ_PROCTOR_ENABLED: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${PORT}`;
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 25000) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* waiting */ }
    await sleep(200);
  }
  if (!ready) {
    child.kill();
    throw new Error(`服务启动超时：${logs.join('').slice(-600)}`);
  }
  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.rawBody !== undefined) {
      headers['Content-Type'] = opts.contentType || 'application/json';
      const res = await fetch(base + p, { method, headers, body: opts.rawBody });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      return { status: res.status, json, text, headers: res.headers };
    }
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  async function login(account, password = PASSWORD) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password } });
    const token = r.json && r.json.data && r.json.data.accessToken;
    assert.ok(token, `登录失败 ${account}: status=${r.status} ${r.text.slice(0, 200)}`);
    return token;
  }
  return {
    child,
    base,
    req,
    login,
    readDb: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8')),
    readDomain: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'v2-domain.json'), 'utf8')),
    dbFile: path.join(dataDir, 'db.json'),
    stop: async () => { child.kill(); await sleep(300); }
  };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-accounts-import-'));
  const dataDir = path.join(tmp, 'data');
  const srv = await boot(dataDir);
  const { req } = srv;
  try {
    const admin = await srv.login('admin');
    const baseUsers = srv.readDb().users.length;

    /* ==================== A. 回归断言 ==================== */

    await test('IMP-01 模板：表头齐全 / maxRows=2000 / 模板可被 dryRun 解析', async () => {
      const r = await req('GET', '/api/v1/accounts/import', { token: admin });
      assert.equal(r.status, 200);
      assert.equal(r.json && r.json.code, 'OK', r.text.slice(0, 200));
      const d = r.json.data;
      assert.equal(d.maxRows, 2000, 'maxRows 应为 2000');
      assert.equal(String(d.template).split('\n')[0], '账号,姓名,角色,密码,部门,邮箱,学号', '模板表头不符');
      const p = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: d.template, dryRun: true } });
      assert.equal(p.status, 200, p.text.slice(0, 200));
      assert.equal(p.json.data.dryRun, true);
      assert.equal(p.json.data.summary.total, 3, '模板含 3 行示例');
      assert.equal(p.json.data.summary.created, 3, '模板示例行应全部判为可创建');
    });

    /* ---- 正常 CSV：BOM + CRLF + 中英文表头 + 引号/逗号字段 + 教师/学员 + 班级列 ---- */
    const header = ['账号', '姓名', '角色', '密码', '部门', '邮箱', '学号', '班级'];
    const normalRows = [
      [ACC.a, '导入甲', '学生', STRONG, '26网安二区', `${ACC.a}@jy.edu.cn`, '2026801', 'cls_2026_wa2'],
      [ACC.b, '导入乙', '学生', STRONG, '26网安二区', `${ACC.b}@jy.edu.cn`, '', 'cls_2026_wa2'],
      [ACC.c, '导入,丙"引号"', '学员', STRONG, '26网安二区', '', '', 'cls_2026_wa2'],
      [ACC.d, '导入丁', 'student', STRONG, '26网安二区', '', '', 'cls_2026_wa2'],
      [ACC.e, '导入教师戊', '教师', 'Teach@123456', '26网安二区', '', '', 'cls_2026_wa2'],
      [ACC.f, '导入己', '学生', STRONG, '', '', '', '']
    ];
    const normalCsv = toCsv([header, ...normalRows], { bom: true, crlf: true });

    await test('IMP-02/03 正常 CSV dryRun：逐行结论正确且不修改账号库', async () => {
      await sleep(700); /* 等登录等写盘防抖落完 */
      const before = fs.readFileSync(srv.dbFile);
      const beforeUsers = JSON.parse(before.toString('utf8')).users;
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: normalCsv, dryRun: true } });
      assert.equal(r.status, 200, r.text.slice(0, 240));
      const d = r.json.data;
      assert.equal(d.dryRun, true);
      assert.equal(d.mode, 'skip');
      assert.deepEqual(
        { total: d.summary.total, created: d.summary.created, updated: d.summary.updated, skipped: d.summary.skipped, failed: d.summary.failed, ok: d.summary.ok },
        { total: 6, created: 6, updated: 0, skipped: 0, failed: 0, ok: 6 },
        JSON.stringify(d.summary)
      );
      /* 行号从 2 开始（首行是表头），顺序与文件一致 */
      assert.deepEqual(d.items.map((x) => x.line), [2, 3, 4, 5, 6, 7]);
      assert.ok(d.items.every((x) => x.action === 'create' && x.code === ''));
      assert.equal(d.items[0].name, '导入甲');
      assert.equal(itemOf(d, 4).name, '导入,丙"引号"', '带逗号/引号的字段应被正确还原');
      assert.equal(itemOf(d, 6).role, 'teacher', '角色「教师」应归一为 teacher');
      assert.equal(itemOf(d, 7).role, 'student', '角色「student」应为 student');
      await sleep(600);
      const after = fs.readFileSync(srv.dbFile);
      assert.ok(before.equals(after), 'dryRun 不得写入 db.json');
      assert.deepEqual(JSON.parse(after.toString('utf8')).users, beforeUsers, 'dryRun 不得改动 users');
      assert.equal(srv.readDb().users.length, baseUsers, 'dryRun 后用户数不变');
    });

    await test('IMP-04 正式导入：6 行全部落库（scrypt 哈希、无明文），逐行返回 userId', async () => {
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: normalCsv } });
      assert.equal(r.status, 200, r.text.slice(0, 240));
      const d = r.json.data;
      assert.equal(d.dryRun, false);
      assert.equal(d.summary.created, 6, JSON.stringify(d.summary));
      assert.equal(d.summary.failed, 0);
      assert.ok(d.items.every((x) => x.action === 'created' && /^u_/.test(x.userId || '')), 'created 行应带 userId');
      await sleep(650);
      const db = srv.readDb();
      assert.equal(db.users.length, baseUsers + 6, '账号库应新增 6 个账号');
      for (const [acc, name, role] of [[ACC.a, '导入甲', 'student'], [ACC.c, '导入,丙"引号"', 'student'], [ACC.e, '导入教师戊', 'teacher']]) {
        const u = db.users.find((x) => x.account === acc);
        assert.ok(u, `${acc} 应已落库`);
        assert.equal(u.name, name);
        assert.equal(u.role, role);
        assert.deepEqual(u.roles, [role]);
        assert.ok(String(u.passwordHash || '').startsWith('scrypt$16384$8$1$'), '口令应为 scrypt 哈希');
        assert.equal(u.password, undefined, '库内不得存明文口令');
        assert.equal(u.plainPassword, undefined);
        assert.equal(u.createdBy, 'user:admin', '应记录创建人');
        assert.equal(u.status, 'active');
      }
      const ua = db.users.find((x) => x.account === ACC.a);
      assert.equal(ua.studentNo, '2026801', '学号列应写入');
      assert.equal(ua.email, `${ACC.a}@jy.edu.cn`);
      assert.equal(ua.classId, 'cls_2026_wa2', '班级列应写入 classId');
      assert.equal(ua.organizationId, 'org_jw', '未传组织时默认 org_jw');
      const ub = db.users.find((x) => x.account === ACC.b);
      assert.equal(ub.studentNo, ACC.b, '学员未填学号时默认取账号');
      const ue = db.users.find((x) => x.account === ACC.e);
      assert.equal(ue.studentNo, null, '教师不应被写入学号');
      /* 行内口令可直接登录（含教师账号），并带出正确角色 */
      for (const [acc, pwd, role] of [[ACC.a, STRONG, 'student'], [ACC.b, STRONG, 'student'], [ACC.e, 'Teach@123456', 'teacher']]) {
        const tk = await srv.login(acc, pwd);
        const me = await req('GET', '/api/v1/me', { token: tk });
        assert.equal(me.status, 200);
        assert.ok((me.json.data.roles || []).includes(role), `${acc} 角色应为 ${role}`);
      }
      /* 审计：一条「账户批量导入」，明细含新增计数 */
      const au = await req('GET', '/api/v1/audit?page=1&pageSize=20', { token: admin });
      const items = (au.json && au.json.data && au.json.data.items) || [];
      const hit = items.find((x) => x.action === '账户批量导入' && /新增 6 /.test(x.detail || ''));
      assert.ok(hit, `审计应记录「账户批量导入 · 新增 6」，实际首条：${JSON.stringify((items[0] || {}).detail)}`);
    });

    await test('IMP-04 幂等重投（skip）：全部跳过、账号与口令不被改动', async () => {
      await sleep(650);
      const before = srv.readDb().users;
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: normalCsv } });
      assert.equal(r.status, 200, r.text.slice(0, 200));
      const d = r.json.data;
      assert.deepEqual(
        { created: d.summary.created, skipped: d.summary.skipped, failed: d.summary.failed, ok: d.summary.ok },
        { created: 0, skipped: 6, failed: 0, ok: 0 }
      );
      assert.ok(d.items.every((x) => x.action === 'skipped' && x.code === 'DUPLICATE_EXISTING' && x.reason === '账号已存在'));
      await sleep(600);
      const after = srv.readDb().users;
      assert.deepEqual(after, before, 'skip 模式不得改动任何既有账号（含密码哈希/角色/姓名）');
      await srv.login(ACC.a, STRONG); /* 原口令仍有效 */
    });

    await test('IMP-05 update 覆盖：改姓名/口令/邮箱生效，旧口令失效', async () => {
      const csv = toCsv([
        header,
        [ACC.a, '导入甲改', '学生', STRONG2, '更新部门', `new-${ACC.a}@jy.edu.cn`, '2026801', 'cls_2026_wa2']
      ]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv, mode: 'update' } });
      assert.equal(r.status, 200, r.text.slice(0, 240));
      const d = r.json.data;
      assert.deepEqual({ created: d.summary.created, updated: d.summary.updated, skipped: d.summary.skipped, failed: d.summary.failed }, { created: 0, updated: 1, skipped: 0, failed: 0 }, JSON.stringify(d.summary));
      assert.equal(itemOf(d, 2).action, 'updated');
      await sleep(650);
      const u = srv.readDb().users.find((x) => x.account === ACC.a);
      assert.equal(u.name, '导入甲改');
      assert.equal(u.dept, '更新部门');
      assert.equal(u.email, `new-${ACC.a}@jy.edu.cn`);
      assert.ok(String(u.passwordHash).startsWith('scrypt$'), '口令仍为 scrypt 哈希');
      const old = await req('POST', '/api/v1/auth/password/login', { body: { account: ACC.a, password: STRONG } });
      assert.equal(old.status, 401, '旧口令应失效');
      await srv.login(ACC.a, STRONG2);
    });

    await test('IMP-05 覆盖更新不得抢占他人邮箱/学号（EMAIL_TAKEN / STUDENT_NO_TAKEN）', async () => {
      /* 分两次请求：同一账号两行会被「文件内重复」先拦住，拿不到抢占结论 */
      const up = (name, email, studentNo) => toCsv([
        header,
        [ACC.a, name, '学生', STRONG2, '', email, studentNo, 'cls_2026_wa2']
      ]);
      const rEmail = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: up('抢邮箱', `${ACC.b}@jy.edu.cn`, ''), mode: 'update' } });
      assert.equal(rEmail.status, 200, rEmail.text.slice(0, 240));
      assert.equal(rEmail.json.data.summary.updated, 0, JSON.stringify(rEmail.json.data.summary));
      assert.equal(itemOf(rEmail.json.data, 2).code, 'EMAIL_TAKEN');
      assert.equal(itemOf(rEmail.json.data, 2).reason, '邮箱已被其他账号占用');
      const rNo = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: up('抢学号', '', '2023011'), mode: 'update' } });
      assert.equal(rNo.status, 200, rNo.text.slice(0, 240));
      assert.equal(rNo.json.data.summary.updated, 0, JSON.stringify(rNo.json.data.summary));
      assert.equal(itemOf(rNo.json.data, 2).code, 'STUDENT_NO_TAKEN');
      assert.equal(itemOf(rNo.json.data, 2).reason, '学号已被其他账号占用');
      await sleep(600);
      const u = srv.readDb().users.find((x) => x.account === ACC.a);
      assert.equal(u.name, '导入甲改', '失败行不得改动原账号');
      assert.equal(u.email, `new-${ACC.a}@jy.edu.cn`);
      assert.equal(u.studentNo, '2026801');
      await srv.login(ACC.a, STRONG2);
    });

    await test('IMP-06 文件内重复（同账号两行）：第二行 DUPLICATE_IN_FILE，不影响合法行', async () => {
      const csv = toCsv([
        ['账号', '姓名', '角色', '密码'],
        [ACC.dup, '重复甲', '学生', STRONG],
        [ACC.dup, '重复乙', '学生', STRONG],
        [ACC.mix, '独立丙', '学生', STRONG]
      ]);
      const dr = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv, dryRun: true } });
      const pd = dr.json.data;
      assert.deepEqual({ total: pd.summary.total, created: pd.summary.created, failed: pd.summary.failed }, { total: 3, created: 2, failed: 1 });
      assert.equal(itemOf(pd, 2).action, 'create');
      assert.equal(itemOf(pd, 3).action, 'fail');
      assert.equal(itemOf(pd, 3).code, 'DUPLICATE_IN_FILE');
      assert.equal(itemOf(pd, 3).reason, '文件内账号重复');
      assert.equal(itemOf(pd, 4).action, 'create');
      /* 正式导入：坏行不阻断合法行 */
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
      const d = r.json.data;
      assert.deepEqual({ created: d.summary.created, failed: d.summary.failed }, { created: 2, failed: 1 }, JSON.stringify(d.summary));
      await sleep(650);
      const db = srv.readDb();
      assert.ok(db.users.find((x) => x.account === ACC.dup && x.name === '重复甲'), '文件内首个出现的行生效');
      assert.ok(db.users.find((x) => x.account === ACC.mix), '合法行应落库');
      assert.ok(!db.users.find((x) => x.account === ACC.dup && x.name === '重复乙'));
    });

    await test('IMP-07 行级错误矩阵：12 行逐行给出 code/reason 与原因分布', async () => {
      const rows = [
        ['账号', '姓名', '角色', '密码', '部门', '邮箱', '学号'],
        ['', '缺账号', '学生', STRONG, '', '', ''],                          // L2 ACCOUNT_REQUIRED
        ['a', '账号太短', '学生', STRONG, '', '', ''],                        // L3 ACCOUNT_INVALID
        ['bad acc', '含空格', '学生', STRONG, '', '', ''],                    // L4 ACCOUNT_INVALID
        [`${ACC.json}n`, '', '学生', STRONG, '', '', ''],                     // L5 NAME_REQUIRED
        [`${ACC.json}r`, '坏角色', '校长', STRONG, '', '', ''],               // L6 ROLE_INVALID
        [`${ACC.json}o`, '无角色', '', STRONG, '', '', ''],                   // L7 ROLE_REQUIRED
        [`${ACC.json}w`, '弱口令', '学生', '123456', '', '', ''],             // L8 PASSWORD_WEAK
        [`${ACC.json}p`, '无口令', '学生', '', '', '', ''],                   // L9 PASSWORD_REQUIRED
        [`${ACC.json}e`, '坏邮箱', '学生', STRONG, '', 'not-an-email', ''],   // L10 EMAIL_INVALID
        [`${ACC.json}s`, '重复学号', '学生', STRONG, '', '', '2023011'],      // L11 STUDENT_NO_TAKEN
        ['2023011', '已存在账号', '学生', STRONG, '', '', ''],                // L12 skip DUPLICATE_EXISTING
        [`${ACC.json}ok`, '合法学员', '学员', STRONG, '26网安二区', '', ''] // L13 create
      ];
      const csv = toCsv(rows);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv, dryRun: true } });
      assert.equal(r.status, 200, r.text.slice(0, 240));
      const d = r.json.data;
      assert.deepEqual(
        { total: d.summary.total, created: d.summary.created, skipped: d.summary.skipped, failed: d.summary.failed, ok: d.summary.ok },
        { total: 12, created: 1, skipped: 1, failed: 10, ok: 1 },
        JSON.stringify(d.summary)
      );
      const expect = {
        2: ['fail', 'ACCOUNT_REQUIRED', '缺少账号'],
        3: ['fail', 'ACCOUNT_INVALID', null],
        4: ['fail', 'ACCOUNT_INVALID', null],
        5: ['fail', 'NAME_REQUIRED', '缺少姓名'],
        6: ['fail', 'ROLE_INVALID', null],
        7: ['fail', 'ROLE_REQUIRED', '缺少角色'],
        8: ['fail', 'PASSWORD_WEAK', null],
        9: ['fail', 'PASSWORD_REQUIRED', '缺少口令'],
        10: ['fail', 'EMAIL_INVALID', '邮箱格式不正确'],
        11: ['fail', 'STUDENT_NO_TAKEN', '学号已被其他账号占用'],
        12: ['skip', 'DUPLICATE_EXISTING', '账号已存在'],
        13: ['create', '', '']
      };
      Object.entries(expect).forEach(([line, [action, code, reason]]) => {
        const it = itemOf(d, Number(line));
        assert.equal(it.action, action, `L${line} action`);
        assert.equal(it.code, code, `L${line} code`);
        if (reason !== null) assert.equal(it.reason, reason, `L${line} reason`);
        assert.ok(it.account !== undefined);
      });
      assert.ok(/口令不满足策略/.test(itemOf(d, 8).reason), `L8 reason 应说明口令策略：${itemOf(d, 8).reason}`);
      assert.ok(itemOf(d, 3).reason && itemOf(d, 3).reason.length > 4, 'L3 应有可读原因');
      assert.ok(itemOf(d, 6).reason && /角色/.test(itemOf(d, 6).reason), 'L6 原因应提及角色');
      /* 原因分布聚合与降序 */
      const byCode = Object.fromEntries(d.summary.reasons.map((x) => [x.code, x.count]));
      assert.equal(byCode.ACCOUNT_INVALID, 2);
      assert.equal(byCode.ACCOUNT_REQUIRED, 1);
      assert.equal(byCode.DUPLICATE_IN_FILE || 0, 0);
      assert.equal(d.summary.reasons.reduce((n, x) => n + x.count, 0), 11, '原因分布计数之和=跳过+失败');
      for (let i = 1; i < d.summary.reasons.length; i += 1) {
        assert.ok(d.summary.reasons[i - 1].count >= d.summary.reasons[i].count, '原因分布应按数量降序');
      }
    });

    await test('IMP-07 正式导入：坏行/跳过行不影响合法行落库，审计含新增/跳过/失败计数', async () => {
      const csv = toCsv([
        ['账号', '姓名', '角色', '密码'],
        [`${ACC.json}wk`, '弱口令', '学生', '123456'],
        [ACC.mix, '已存在再提', '学生', STRONG],
        [`${ACC.json}new`, '混合合法行', '学生', STRONG]
      ]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
      assert.equal(r.status, 200, r.text.slice(0, 240));
      const d = r.json.data;
      assert.deepEqual({ created: d.summary.created, skipped: d.summary.skipped, failed: d.summary.failed }, { created: 1, skipped: 1, failed: 1 }, JSON.stringify(d.summary));
      assert.equal(itemOf(d, 2).code, 'PASSWORD_WEAK');
      assert.equal(itemOf(d, 3).action, 'skipped');
      assert.equal(itemOf(d, 4).action, 'created');
      await sleep(650);
      const db = srv.readDb();
      assert.ok(db.users.find((x) => x.account === `${ACC.json}new`), '混合批中的合法行应落库');
      assert.ok(!db.users.find((x) => x.account === `${ACC.json}wk`), '弱口令行不应落库');
      assert.equal(db.users.find((x) => x.account === ACC.mix).name, '独立丙', 'skip 行不得改写既有账号');
      const au = await req('GET', '/api/v1/audit?page=1&pageSize=10', { token: admin });
      const hit = ((au.json.data && au.json.data.items) || []).find((x) => x.action === '账户批量导入' && /新增 1 · 更新 0 · 跳过 1 · 失败 1/.test(x.detail || ''));
      assert.ok(hit, `审计明细应含 新增1/跳过1/失败1，实际：${JSON.stringify(((au.json.data && au.json.data.items) || [])[0])}`);
      assert.match(hit.target || '', /批次 3 行/);
    });

    await test('IMP-08 文件级异常：空文件/仅表头/无账号列/坏 JSON/二进制/超 2000 行 → 400 且不落库', async () => {
      const before = srv.readDb().users.length;
      const cases = [
        ['空文本', { csv: '   \n  ' }, ['文件为空']],
        ['仅表头', { csv: '账号,姓名,角色,密码\n' }, ['文件为空']],
        ['无账号列', { csv: '姓名,密码\n张三,Abc@123456' }, ['未识别到表头']],
        ['坏 JSON', { csv: '[{"account":' }, ['JSON 格式不正确']],
        ['JSON 非数组', { csv: '{"foo":1}' }, ['JSON 格式不正确']],
        ['二进制当文本', { csv: 'PK\u0003\u0004\u0014\u0000\u0006\u0000binarydata' }, ['未识别到表头', '文件为空', 'JSON']],
        ['rows 为空数组', { rows: [] }, ['文件为空']],
        ['csv 非字符串对象（被 String() 成 [object Object] 按 JSON 解析失败）', { csv: { a: 1 } }, ['JSON 格式不正确', '文件为空']]
      ];
      for (const [label, body, hints] of cases) {
        const r = await req('POST', '/api/v1/accounts/import', { token: admin, body });
        assert.equal(r.status, 400, `${label} 应 400，实际 ${r.status}: ${r.text.slice(0, 160)}`);
        assert.equal(r.json && r.json.code, 'VALIDATION_ERROR', `${label} code`);
        assert.ok(hints.some((h) => String(r.json.message || '').includes(h)), `${label} 提示应含 ${hints.join('/')}，实际：${r.json && r.json.message}`);
      }
      /* 超 2000 行：JSON 数组形态直接拒绝（不进入哈希，毫秒级返回） */
      const big = Array.from({ length: 2001 }, (_, i) => ({ account: `big${S}${i}`, name: 'n', role: 'student', password: STRONG }));
      const over = await req('POST', '/api/v1/accounts/import', { token: admin, body: { rows: big, dryRun: true } });
      assert.equal(over.status, 400, `2001 行应 400：${over.status}`);
      assert.ok(/单次最多导入 2000 行/.test(over.json && over.json.message || ''), over.text.slice(0, 160));
      /* 边界 2000 行：dryRun 通过（防抖：避免实测哈希 2000 次拖慢脚本） */
      const edge = await req('POST', '/api/v1/accounts/import', { token: admin, body: { rows: big.slice(0, 2000), dryRun: true } });
      assert.equal(edge.status, 200, `2000 行应 200：${edge.status} ${edge.text.slice(0, 160)}`);
      assert.deepEqual(
        { total: edge.json.data.summary.total, created: edge.json.data.summary.created, failed: edge.json.data.summary.failed },
        { total: 2000, created: 2000, failed: 0 }
      );
      /* 异常请求未产生任何账号，也未产生导入审计 */
      assert.equal(srv.readDb().users.length, before, '异常请求不得落库');
      const au = await req('GET', '/api/v1/audit?page=1&pageSize=50', { token: admin });
      const imports = ((au.json.data && au.json.data.items) || []).filter((x) => x.action === '账户批量导入');
      assert.ok(imports.every((x) => !/失败 2000|批次 2001/.test(`${x.target} ${x.detail}`)), '被拒绝的请求不应记导入审计');
    });

    await test('IMP-08 输入形态：JSON 数组 / {rows} / {text} / {content} / 中文键 rows 均可解析（dryRun）', async () => {
      const one = (acc, name) => ({ account: acc, name, role: 'student', password: STRONG });
      const forms = [
        ['rows 中文键', { rows: [{ 账号: `${ACC.json}r1`, 姓名: '中文键', 角色: '学生', 密码: STRONG }] }],
        ['csv 内 JSON 文本', { csv: JSON.stringify([one(`${ACC.json}r2`, 'JSON 文本')]) }],
        ['顶层数组', [one(`${ACC.json}r3`, '顶层数组')]],
        ['text 字段', { text: JSON.stringify({ accounts: [one(`${ACC.json}r4`, 'JSON 对象')] }) }],
        ['content 字段', { content: toCsv([['账号', '姓名', '角色', '密码'], [`${ACC.json}r5`, 'content 字段', '学生', STRONG]]) }],
        ['rows 英文键', { rows: [one(`${ACC.json}r6`, '英文键')] }]
      ];
      for (const [label, body] of forms) {
        const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { ...(Array.isArray(body) ? { rows: body } : body), dryRun: true } });
        assert.equal(r.status, 200, `${label} 应 200：${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(r.json.data.summary.created, 1, `${label} 应识别 1 行可创建：${JSON.stringify(r.json.data.summary)}`);
      }
      /* 顶层 JSON 数组可直接作为请求体（parseInput 支持 Array） */
      const rawArr = await req('POST', '/api/v1/accounts/import', { token: admin, rawBody: JSON.stringify([{ ...one(`${ACC.json}r8`, '裸数组'), __dry: 1 }]) });
      /* 顶层数组未带 dryRun：会真实创建；这里断言 200 且可解析（账号仅存在于隔离库） */
      assert.equal(rawArr.status, 200, `顶层数组应可解析：${rawArr.status} ${rawArr.text.slice(0, 160)}`);
      assert.equal(rawArr.json.data.summary.created, 1, JSON.stringify(rawArr.json.data.summary));
    });

    await test('IMP-09 注入字段：脚本/公式/超长姓名原样存储为文本，响应保持 JSON，不污染 JSON 结构', async () => {
      const longName = '长'.repeat(300);
      const csv = toCsv([
        ['账号', '姓名', '角色', '密码', '部门'],
        [`${ACC.json}x1`, '<script>alert(1)</script>', '学生', STRONG, '=HYPERLINK("http://evil","x")'],
        [`${ACC.json}x2`, '=1+1', '学生', STRONG, ''],
        [`${ACC.json}x3`, '+SUM(1,1)', '学生', STRONG, ''],
        [`${ACC.json}x4`, longName, '学生', STRONG, '']
      ]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
      assert.equal(r.status, 200, r.text.slice(0, 240));
      assert.ok(/application\/json/.test(r.headers.get('content-type') || ''), '响应必须为 JSON');
      await sleep(650);
      const db = srv.readDb();
      const u1 = db.users.find((x) => x.account === `${ACC.json}x1`);
      assert.ok(u1 && u1.name === '<script>alert(1)</script>', 'HTML 原文存储（由前端渲染转义）');
      assert.equal(u1.dept, '=HYPERLINK("http://evil","x")', '公式文本原样存储');
      const u2 = db.users.find((x) => x.account === `${ACC.json}x2`);
      assert.equal(u2.name, '=1+1');
      const u4 = db.users.find((x) => x.account === `${ACC.json}x4`);
      assert.equal(u4.name.length, 300, '超长姓名被原样接收（另见探针 P-08）');
      assert.equal(r.json.data.summary.failed, 0);
      /* 服务仍健康 */
      const h = await req('GET', '/api/v1/health');
      assert.equal(h.status, 200);
    });

    await test('IMP-11/权限：未登录 401；学员/教师 403（GET 与 POST 均拒绝且不落库）', async () => {
      const ps = await req('POST', '/api/v1/v2/admin/accounts', { token: admin, body: { name: '权限学员', account: ACC.permS, role: 'student' } });
      assert.equal(ps.status, 200, ps.text.slice(0, 200));
      const pt = await req('POST', '/api/v1/v2/admin/accounts', { token: admin, body: { name: '权限教师', account: ACC.permT, role: 'teacher', classIds: ['cls_2026_wa2'] } });
      assert.equal(pt.status, 200, pt.text.slice(0, 200));
      const stuTk = await srv.login(ACC.permS, ps.json.data.initialPassword);
      const tchTk = await srv.login(ACC.permT, pt.json.data.initialPassword);
      const csv = toCsv([['账号', '姓名', '角色', '密码'], [`${ACC.permS}x`, '越权导入', '学生', STRONG]]);

      const noAuthGet = await req('GET', '/api/v1/accounts/import');
      assert.equal(noAuthGet.status, 401);
      const noAuthPost = await req('POST', '/api/v1/accounts/import', { body: { csv } });
      assert.equal(noAuthPost.status, 401);
      for (const [who, tk] of [['学员', stuTk], ['教师', tchTk]]) {
        const g = await req('GET', '/api/v1/accounts/import', { token: tk });
        assert.equal(g.status, 403, `${who} GET 应 403，实际 ${g.status}`);
        const p = await req('POST', '/api/v1/accounts/import', { token: tk, body: { csv } });
        assert.equal(p.status, 403, `${who} POST 应 403，实际 ${p.status}`);
        assert.equal(p.json && p.json.code, 'FORBIDDEN');
      }
      await sleep(500);
      assert.ok(!srv.readDb().users.find((x) => x.account === `${ACC.permS}x`), '越权请求不得落库');
    });

    await test('IMP-12 并发导入同一文件（15 行 × 2 个管理员）：恰好创建一次、二批全跳过、无 500', async () => {
      await sleep(650);
      const before = srv.readDb().users.length;
      const rows = [['账号', '姓名', '角色', '密码']];
      for (let i = 1; i <= 15; i += 1) rows.push([`${ACC.json}c${i}`, `并发${i}`, '学生', STRONG]);
      const csv = toCsv(rows);
      const [r1, r2] = await Promise.all([
        req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } }),
        req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } })
      ]);
      assert.equal(r1.status, 200, r1.text.slice(0, 200));
      assert.equal(r2.status, 200, r2.text.slice(0, 200));
      const sums = [r1.json.data.summary, r2.json.data.summary].map((s) => ({ created: s.created, skipped: s.skipped, failed: s.failed }));
      const createdTotal = sums.reduce((n, s) => n + s.created, 0);
      const skippedTotal = sums.reduce((n, s) => n + s.skipped, 0);
      assert.equal(createdTotal, 15, `两批合计应只创建 15 个：${JSON.stringify(sums)}`);
      assert.equal(skippedTotal, 15, `另一批应全部跳过：${JSON.stringify(sums)}`);
      assert.ok(sums.every((s) => s.failed === 0));
      await sleep(650);
      const db = srv.readDb();
      assert.equal(db.users.length, before + 15, '账号库应只新增 15 个');
      const hit = db.users.filter((x) => String(x.account).startsWith(`${ACC.json}c`));
      assert.equal(hit.length, 15, '不得出现重复账号条目');
      assert.equal(new Set(hit.map((x) => x.account)).size, 15);
    });

    /* ==================== B. 缺陷探针（现状记录） ==================== */
    console.log('\n  --- 缺陷探针（OPEN=缺陷仍在 / FIXED=已修复） ---');

    await probe('P-01', 'F-01 模板含「管理员」示例行且预检判为可创建', async () => {
      const t = await req('GET', '/api/v1/accounts/import', { token: admin });
      const p = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv: t.json.data.template, dryRun: true } });
      const adminItem = (p.json.data.items || []).find((x) => x.role === 'admin');
      const open = !!adminItem && adminItem.action === 'create';
      return { open, detail: adminItem ? `模板第 ${adminItem.line} 行 role=admin action=${adminItem.action}` : '模板已不含 admin 示例行' };
    });

    await probe('P-02', 'F-01 可批量导入 role=admin 并登录访问管理员接口', async () => {
      const csv = toCsv([['账号', '姓名', '角色', '密码'], [ACC.admin, '导入管理员', '管理员', 'Adm@12345678']]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
      if (r.status !== 200 || !/账户批量导入|OK/.test(String(r.json && r.json.code))) {
        return { open: false, detail: `导入被拒：${r.status} ${String(r.json && r.json.message).slice(0, 60)}` };
      }
      const it = itemOf(r.json.data, 2);
      if (it.action !== 'created') return { open: false, detail: `行被拒绝：${it.code} ${it.reason}` };
      await sleep(650);
      const tk = await srv.login(ACC.admin, 'Adm@12345678');
      const au = await req('GET', '/api/v1/audit?page=1&pageSize=5', { token: tk });
      const canAdmin = au.status === 200;
      return { open: canAdmin, detail: `admin 账号已落库并可登录，访问 /api/v1/audit → ${au.status}` };
    });

    await probe('P-03', 'F-02 导入学员不写 studentsMeta、不出现在班级成员/教师概览', async () => {
      const csv = toCsv([['账号', '姓名', '角色', '密码', '班级'], [ACC.meta, '元数据学员', '学生', STRONG, 'cls_2026_wa2']]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
      assert.equal(r.json.data.summary.created, 1, r.text.slice(0, 200));
      const userId = itemOf(r.json.data, 2).userId;
      await sleep(650);
      const dom = srv.readDomain();
      const inMeta = (dom.studentsMeta || []).some((x) => x.userId === userId || x.studentNo === ACC.meta);
      /* 任取一个可登录教师（种子教师 T1001，或缺失时用管理员新建的权限教师——口令未知，故仅用种子账号） */
      const seedTk = await srv.login('T1001').catch(() => null);
      let inMembers = null;
      if (seedTk) {
        const m = await req('GET', '/api/v1/v2/teacher/members', { token: seedTk });
        inMembers = ((m.json.data && m.json.data.items) || []).some((x) => x.userId === userId);
      }
      const open = !inMeta && inMembers !== true;
      return { open, detail: `DB.users 已含该学员；studentsMeta 命中=${inMeta}；教师成员列表命中=${inMembers}` };
    });

    await probe('P-04', 'F-02 导入行传入不存在的 classId 仍判为可创建', async () => {
      const csv = toCsv([['账号', '姓名', '角色', '密码', '班级'], [ACC.badCls, '坏班级学员', '学生', STRONG, 'cls_not_exist']]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv, dryRun: true } });
      const it = itemOf(r.json.data, 2);
      return { open: it.action === 'create', detail: `classId=cls_not_exist → action=${it.action} code=${it.code || '-'}` };
    });

    await probe('P-05', 'F-03 导入查重大小写敏感：大小写变体可并存两个账号', async () => {
      const csv = toCsv([['账号', '姓名', '角色', '密码'], [ACC.caseLo, '小写账号', '学生', STRONG], [ACC.caseHi, '大写账号', '学生', STRONG]]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
      const d = r.json.data;
      const both = d.summary.created === 2;
      return { open: both, detail: `created=${d.summary.created} failed=${d.summary.failed}${both ? `（${ACC.caseLo} 与 ${ACC.caseHi} 并存）` : ''}` };
    });

    await probe('P-06', 'F-04 allowWeakPassword=true 可导入弱口令且无首次登录强制改密标记', async () => {
      const csv = toCsv([['账号', '姓名', '角色', '密码'], [ACC.weak, '弱口令学员', '学生', '123456']]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv, allowWeakPassword: true } });
      const it = itemOf(r.json.data, 2);
      if (it.action !== 'created') return { open: false, detail: `已拒绝弱口令：${it.code} ${it.reason}` };
      await sleep(650);
      const u = srv.readDb().users.find((x) => x.account === ACC.weak);
      const tk = await srv.login(ACC.weak, '123456').catch(() => null);
      const noForce = u && u.mustChangePassword !== true;
      return { open: !!tk && noForce, detail: `已创建且弱口令可登录=${!!tk}，mustChangePassword=${u && u.mustChangePassword}` };
    });

    await probe('P-07', 'F-02 导入不广播 admin.account 同步事件', async () => {
      const sse = openSse(srv.base, admin);
      try {
        const hello = await sse.waitFor((e) => e.event === 'hello', 3000);
        assert.ok(hello, 'SSE 未收到 hello');
        const csv = toCsv([['账号', '姓名', '角色', '密码'], [ACC.sse, '同步探针学员', '学生', STRONG]]);
        const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv } });
        assert.equal(r.json.data.summary.created, 1, r.text.slice(0, 200));
        const got = await sse.waitFor((e) => e.event === 'sync' && e.data && e.data.topic === 'admin.account', 1500);
        return { open: !got, detail: got ? '收到 admin.account 事件' : '1.5s 内未收到 admin.account（对比：单条创建会广播）' };
      } finally {
        sse.close();
      }
    });

    await probe('P-08', '超长姓名（>20 字符）经导入未被拦截（单条创建限制 20 字符）', async () => {
      await sleep(650);
      const u = srv.readDb().users.find((x) => x.account === `${ACC.json}x4`);
      const open = !!u && u.name.length > 20;
      return { open, detail: open ? `已落库姓名长度=${u.name.length}` : '未落库或已限制' };
    });

    await probe('P-09', 'dryRun 响应在 items[].data 中回显明文口令', async () => {
      const csv = toCsv([['账号', '姓名', '角色', '密码'], [`${ACC.json}echo`, '回显探针', '学生', STRONG]]);
      const r = await req('POST', '/api/v1/accounts/import', { token: admin, body: { csv, dryRun: true } });
      const it = itemOf(r.json.data, 2);
      const echoed = !!(it && it.data && it.data.password === STRONG);
      return { open: echoed, detail: echoed ? '预检响应 items[0].data.password 为明文' : '未回显明文' };
    });
  } finally {
    await srv.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const strict = process.env.STRICT_PROBES === '1';
  console.log(`\nSUMMARY 回归断言失败=${failed} · 缺陷探针 OPEN=${probeOpen}${strict ? '（STRICT_PROBES 计入退出码）' : '（未计入退出码）'}`);
  process.exit(failed || (strict && probeOpen) ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

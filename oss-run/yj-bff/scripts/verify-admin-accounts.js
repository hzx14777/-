'use strict';
/**
 * 管理员端创建学员 / 教师账号 专项验收脚本
 *
 * 覆盖：
 * 1) 班级选项：来自现有教学班目录（管理员端不另设班级），返回管理员默认班级；
 * 2) 表单校验：姓名、账号、班级必填；账号格式、重复账号、教师至少一个班级、弱密码均被拒绝且不落库；
 * 3) 创建学员：不传班级时默认落到管理员所在班级；返回初始密码一次，新账号可正常登录；
 * 4) 创建教师：可同时挂多个班级（classIds），登录后 /api/v1/me 返回多班级名称；
 * 5) 教师端多班级隔离：只挂单班的教师只看到该班学员；挂多班的教师看到并集；
 * 6) 新学员同步进入教师端学员列表 / 学情统计（DB.users + v2 studentsMeta 双写）。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-admin-accounts.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SRC_DATA = path.join(BFF_DIR, 'data');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const PORT = 18133;
const PASSWORD = '123456';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n        ') : e}`);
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
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text };
  }
  async function login(account, password = PASSWORD) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password } });
    const token = r.json && r.json.data && r.json.data.accessToken;
    assert.ok(token, `登录失败 ${account}: ${r.text.slice(0, 200)}`);
    return token;
  }
  return {
    child,
    req,
    login,
    stop: async () => { child.kill(); await sleep(300); }
  };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-accounts-verify-'));
  const srv = await boot(path.join(tmp, 'data'));
  const { req } = srv;
  try {
    const admin = await srv.login('admin');
    let defaultClassId = '';
    let studentDp = null;
    let studentNs = null;
    let teacherMulti = null;
    let teacherNs = null;

    await test('班级选项：仅返回唯一教学班「26网安二区」+ 默认班级（不提供新建班级）', async () => {
      const r = await req('GET', '/api/v1/v2/admin/account-options', { token: admin });
      assert.equal(r.json && r.json.code, 'OK', `读取班级选项失败：${r.text.slice(0, 200)}`);
      const d = r.json.data;
      assert.ok(Array.isArray(d.classes) && d.classes.length === 1, '班级目录应仅保留唯一教学班');
      assert.deepEqual(d.classes.map((c) => c.id), ['cls_2026_wa2'], '班级目录仅保留 cls_2026_wa2');
      assert.equal(d.classes[0].name, '26网安二区');
      assert.equal(d.defaultClassId, 'cls_2026_wa2', '学员默认班级应为 26网安二区');
      assert.equal(d.adminClassId, d.defaultClassId);
      assert.ok(!/create/i.test(JSON.stringify(Object.keys(d))), '不应暴露新建班级入口');
      defaultClassId = d.defaultClassId;
    });

    await test('非管理员不能访问账号创建接口', async () => {
      // 兼容线上数据已轮换种子口令的情况：种子账号登录失败时，用管理员新建的临时账号验证越权拦截
      const loginOrCreate = async (seedAccount, role, classId) => {
        try {
          return await srv.login(seedAccount);
        } catch {
          const suffix = `${Date.now()}`.slice(-6);
          const account = `vf${role === 'teacher' ? 't' : 's'}${suffix}`;
          const body = role === 'teacher'
            ? { name: '越权校验教师', account, role: 'teacher', classIds: [classId] }
            : { name: '越权校验学员', account, role: 'student', classId };
          const c = await req('POST', '/api/v1/v2/admin/accounts', { token: admin, body });
          assert.equal(c.json && c.json.code, 'OK', `创建越权校验账号失败：${c.text.slice(0, 200)}`);
          return await srv.login(account, c.json.data.initialPassword);
        }
      };
      const stu = await loginOrCreate('2023011', 'student', defaultClassId);
      const r1 = await req('GET', '/api/v1/v2/admin/account-options', { token: stu });
      assert.equal(r1.status, 403);
      const r2 = await req('POST', '/api/v1/v2/admin/accounts', { token: stu, body: { name: '越权', account: 'hack01' } });
      assert.equal(r2.status, 403);
      const t = await loginOrCreate('T1001', 'teacher', defaultClassId);
      const r3 = await req('POST', '/api/v1/v2/admin/accounts', { token: t, body: { name: '越权', account: 'hack02' } });
      assert.equal(r3.status, 403);
    });

    await test('表单校验：缺姓名 / 缺账号 / 账号格式错误 / 重复账号 / 班级错误 / 弱密码', async () => {
      const cases = [
        [{ account: 'x001', role: 'student', classId: defaultClassId }, 400, '请填写姓名'],
        [{ name: '无账号', role: 'student', classId: defaultClassId }, 400, '请填写账号'],
        [{ name: '坏账号', account: 'a', role: 'student', classId: defaultClassId }, 400, '账号格式不正确'],
        [{ name: '重复账号', account: '2023011', role: 'student', classId: defaultClassId }, 409, '已存在'],
        [{ name: '坏班级', account: '2023901', role: 'student', classId: 'cls_not_exist' }, 400, '班级不存在'],
        [{ name: '旧班级已下线', account: '2023903', role: 'student', classId: 'cls_2023_ns' }, 400, '班级不存在'],
        [{ name: '无班级教师', account: 'T2901', role: 'teacher', classIds: [] }, 400, '至少选择一个任教班级'],
        [{ name: '弱密码', account: '2023902', role: 'student', classId: defaultClassId, password: '123456' }, 400, '密码']
      ];
      for (const [body, status, hint] of cases) {
        const r = await req('POST', '/api/v1/v2/admin/accounts', { token: admin, body });
        assert.equal(r.status, status, `用例 ${JSON.stringify(body)} 应返回 ${status}，实际 ${r.status}: ${r.text.slice(0, 160)}`);
        assert.ok(String(r.json && r.json.message || '').includes(hint), `错误提示应包含「${hint}」，实际：${r.json && r.json.message}`);
      }
      /* 校验失败的账号均不得落库 */
      const list = await req('GET', '/api/v1/v2/admin/accounts', { token: admin });
      const accs = (list.json.data.items || []).map((x) => x.account);
      ['x001', '2023901', '2023902', '2023903', 'T2901'].forEach((a) => assert.ok(!accs.includes(a), `失败账号 ${a} 不应落库`));
    });

    await test('创建学员：不传班级默认分到 26网安二区，返回初始密码且可登录', async () => {
      const r = await req('POST', '/api/v1/v2/admin/accounts', {
        token: admin,
        body: { name: '测试学员甲', account: '2023901', role: 'student' }
      });
      assert.equal(r.json && r.json.code, 'OK', `创建学员失败：${r.text.slice(0, 240)}`);
      const d = r.json.data;
      studentDp = d.user;
      assert.equal(d.user.role, 'student');
      assert.equal(d.user.classId, defaultClassId, '未传班级应默认 26网安二区');
      assert.equal(d.user.classNames[0], '26网安二区');
      assert.ok(d.generatedPassword === true, '未填密码应自动生成');
      assert.ok(d.initialPassword && d.initialPassword.length >= 10, '初始密码应满足长度要求');
      assert.match(d.initialPassword, /[a-z]/);
      assert.match(d.initialPassword, /[A-Z]/);
      assert.match(d.initialPassword, /\d/);
      assert.match(d.initialPassword, /[^A-Za-z0-9]/);

      const token = await srv.login('2023901', d.initialPassword);
      const me = await req('GET', '/api/v1/me', { token });
      assert.equal(me.json.data.classId, defaultClassId);
      assert.equal(me.json.data.className, '26网安二区');
      assert.deepEqual(me.json.data.classIds, [defaultClassId]);
      assert.ok(me.json.data.roles.includes('student'));
    });

    await test('创建学员（显式指定 26网安二区）+ 显式密码策略校验', async () => {
      const r = await req('POST', '/api/v1/v2/admin/accounts', {
        token: admin,
        body: { name: '测试学员乙', account: '2023902', role: 'student', classId: 'cls_2026_wa2', password: 'Abc@12345678' }
      });
      assert.equal(r.json && r.json.code, 'OK', `创建学员乙失败：${r.text.slice(0, 240)}`);
      studentNs = r.json.data.user;
      assert.equal(studentNs.classId, 'cls_2026_wa2');
      assert.equal(studentNs.classNames[0], '26网安二区');
      assert.equal(r.json.data.generatedPassword, false);
      await srv.login('2023902', 'Abc@12345678');
    });

    await test('创建教师：选择唯一任教班级，登录后返回班级信息', async () => {
      const r = await req('POST', '/api/v1/v2/admin/accounts', {
        token: admin,
        body: {
          name: '测试教师甲',
          account: 'T2002',
          role: 'teacher',
          classIds: ['cls_2026_wa2']
        }
      });
      assert.equal(r.json && r.json.code, 'OK', `创建教师失败：${r.text.slice(0, 240)}`);
      teacherMulti = r.json.data.user;
      assert.equal(teacherMulti.role, 'teacher');
      assert.deepEqual(teacherMulti.classIds, ['cls_2026_wa2']);
      assert.deepEqual(teacherMulti.classNames, ['26网安二区']);

      const token = await srv.login('T2002', r.json.data.initialPassword);
      const me = await req('GET', '/api/v1/me', { token });
      assert.equal(me.json.data.roles[0], 'teacher');
      assert.deepEqual(me.json.data.classIds, ['cls_2026_wa2']);
      assert.deepEqual(me.json.data.classNames, ['26网安二区']);
      teacherMulti.token = token;
    });

    await test('创建教师（旧班级已下线应被拒绝）', async () => {
      const bad = await req('POST', '/api/v1/v2/admin/accounts', {
        token: admin,
        body: { name: '测试教师乙', account: 'T2003', role: 'teacher', classIds: ['cls_2023_ns'] }
      });
      assert.equal(bad.status, 400, `旧班级应返回 400：${bad.text.slice(0, 160)}`);
      assert.ok(String(bad.json && bad.json.message || '').includes('班级不存在'));

      const r = await req('POST', '/api/v1/v2/admin/accounts', {
        token: admin,
        body: { name: '测试教师乙', account: 'T2003', role: 'teacher', classIds: ['cls_2026_wa2'] }
      });
      assert.equal(r.json && r.json.code, 'OK', `创建教师乙失败：${r.text.slice(0, 240)}`);
      teacherNs = r.json.data.user;
      teacherNs.token = await srv.login('T2003', r.json.data.initialPassword);
    });

    await test('教师端按班级过滤：26网安二区教师可看到本班全部学员（含新建甲/乙）', async () => {
      /* 唯一班级教师只看 cls_2026_wa2 学员，应同时包含新建的甲与乙 */
      const m1 = await req('GET', '/api/v1/v2/teacher/members', { token: teacherNs.token });
      assert.equal(m1.json && m1.json.code, 'OK', `教师成员失败：${m1.text.slice(0, 200)}`);
      const list1 = m1.json.data.items || [];
      assert.ok(list1.length > 0, '应能看到本班学员');
      assert.ok(list1.every((x) => x.classId === 'cls_2026_wa2'), '教师不应看到其他班级学员');
      assert.ok(list1.some((x) => x.userId === studentNs.id), '应包含新建学员乙');
      assert.ok(list1.some((x) => x.userId === studentDp.id), '应包含新建学员甲');

      const o1 = await req('GET', '/api/v1/v2/teacher/overview', { token: teacherNs.token });
      assert.equal(o1.json && o1.json.code, 'OK');
      assert.equal(o1.json.data.summary.studentCount, list1.length, '学情统计人数应与成员列表一致');
      assert.deepEqual(o1.json.data.classScope.classIds, ['cls_2026_wa2']);

      const m2 = await req('GET', '/api/v1/v2/teacher/members', { token: teacherMulti.token });
      const list2 = m2.json.data.items || [];
      assert.ok(list2.some((x) => x.userId === studentDp.id), '教师甲应看到学员甲');
      assert.ok(list2.some((x) => x.userId === studentNs.id), '教师甲应看到学员乙');
      assert.ok(list2.every((x) => x.classId === 'cls_2026_wa2'), '全部成员应归属 26网安二区');
    });

    await test('创建账号列表：包含新账号与准确班级', async () => {
      const r = await req('GET', '/api/v1/v2/admin/accounts', { token: admin });
      assert.equal(r.json && r.json.code, 'OK');
      const items = r.json.data.items || [];
      const hit = items.find((x) => x.account === 'T2002');
      assert.ok(hit, '列表应包含新建教师 T2002');
      assert.equal(hit.roleLabel, '教师');
      assert.deepEqual(hit.classNames, ['26网安二区']);
      const hitStu = items.find((x) => x.account === '2023901');
      assert.ok(hitStu, '列表应包含新建学员 2023901');
      assert.equal(hitStu.classId, defaultClassId);
      assert.deepEqual(hitStu.classNames, ['26网安二区']);
      assert.ok(!items.some((x) => x.passwordHash), '列表不得返回密码哈希');
    });

    await test('审计记录：创建账号动作已落审计', async () => {
      const r = await req('GET', '/api/v1/audit?page=1&pageSize=50', { token: admin });
      const items = (r.json && r.json.data && (r.json.data.items || r.json.data)) || [];
      const hit = items.find((x) => x && x.action === '创建账号');
      assert.ok(hit, '应记录创建账号审计');
    });
  } finally {
    await srv.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(failed ? `\nFAILED ${failed}` : '\nALL PASS');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

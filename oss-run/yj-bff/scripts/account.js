#!/usr/bin/env node
/**
 * 账号运维脚本：创建管理员/教师/学生账号、重置口令、启停账号、查看账号清单
 *
 * 用法（在 oss-run/yj-bff 目录下执行）：
 *   node scripts/account.js create --account auditor --name 项目核查管理员 --dept 信息化建设办公室 --role admin
 *   node scripts/account.js create --account auditor --name 某某 --role admin --password '自定义口令'
 *   node scripts/account.js reset-password --account auditor
 *   node scripts/account.js reset-password --account admin --password 123456 --allow-weak
 *   node scripts/account.js list [--role admin]
 *   node scripts/account.js disable --account auditor   / enable
 *
 * 说明：
 * - 口令只以 scrypt 加盐哈希写入 data/db.json，脚本不保存明文；未指定 --password 时随机生成并只打印一次。
 * - 口令策略（checkPassword）默认强制；仅演示/验收需要弱口令时，用 --allow-weak 显式跳过，
 *   跳过只在本次命令生效且会打印告警，哈希算法与存储格式不变（仍是 scrypt 加盐）。
 * - 服务运行期间数据常驻内存，直接改文件会被下次保存覆盖，因此默认要求先停止服务（--force 可跳过，自担风险）。
 * - 每次写入前自动备份 db.json。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { ROLE_PERMISSIONS, ROLES, ROLE_LABEL } = require('../roles');
const { checkPassword, hashPassword, randomPassword, HASH_INFO } = require('../auth');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DEFAULT_ORG = 'org_jw';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else out[key] = true;
    } else out._.push(a);
  }
  return out;
}

function isServerUp(port = 80) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/v1/health', timeout: 800 }, (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function assertStopped(args) {
  if (args.force) return;
  const ports = [80, 8090];
  for (const p of ports) {
    if (await isServerUp(p)) {
      console.error(`\n[拒绝写入] 检测到平台服务正在 ${p} 端口运行。`);
      console.error('服务运行时数据常驻内存，直接改文件会在下次保存时被覆盖。');
      console.error('请先停止服务（oss-run\\stop-platform.bat），执行本脚本后再启动；如确需强写，加 --force。\n');
      process.exit(2);
    }
  }
}

function loadDb() {
  if (!fs.existsSync(DB_FILE)) throw new Error(`找不到数据文件：${DB_FILE}`);
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function saveDb(db) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = path.join(DATA_DIR, `db.json.bak-${stamp}`);
  fs.copyFileSync(DB_FILE, bak);
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
  return bak;
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function nowIso() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

function resolvePassword(args) {
  let pwd = typeof args.password === 'string' ? args.password : '';
  let generated = false;
  if (args['allow-weak']) {
    /* 显式跳过口令策略：只用于演示/验收账号，必须自带 --password，避免「随机弱口令」这种更糟的组合 */
    if (!pwd) {
      console.error('[参数错误] --allow-weak 必须同时用 --password 指定口令');
      process.exit(3);
    }
    console.warn('[口令策略已跳过] --allow-weak：本次写入的口令不满足「≥10 位 + 大小写 + 数字 + 符号」要求。');
    console.warn('                 仅限演示/验收环境使用；生产账号请去掉该参数重新设置。');
    return { pwd, generated, weak: true };
  }
  if (!pwd) {
    pwd = randomPassword(14);
    generated = true;
  }
  const v = checkPassword(pwd);
  if (!v.ok) {
    console.error(`[口令不合规] ${v.message}`);
    console.error('要求：≥10 位，且同时包含大写字母、小写字母、数字、符号（如 Yj@Audit2026）。');
    console.error('演示/验收确需弱口令时：加 --allow-weak 显式跳过（会打印告警）。');
    process.exit(3);
  }
  return { pwd, generated, weak: false };
}

function fmtTime(v) {
  return v ? String(v).replace('T', ' ').slice(0, 19) : '-';
}

function printAccount(u) {
  const perms = u.permissions || [];
  console.log('  账号      :', u.account);
  console.log('  登录邮箱  :', u.email || '（未设置，服务启动时按默认域补齐）');
  console.log('  姓名      :', u.name);
  console.log('  角色      :', `${u.role}（${ROLE_LABEL[u.role] || u.role}）`);
  console.log('  部门      :', u.dept || '-');
  console.log('  状态      :', u.status || 'active');
  console.log('  权限点    :', `${perms.length} 项 → ${perms.join(', ')}`);
  console.log('  口令方式  :', u.passwordHash ? '独立口令（scrypt 加盐哈希）' : '联调演示统一口令');
  console.log('  口令更新  :', fmtTime(u.passwordUpdatedAt));
  console.log('  最近登录  :', fmtTime(u.lastLoginAt));
}

function cmdCreate(args) {
  const account = String(args.account || '').trim();
  const name = String(args.name || '').trim();
  const role = String(args.role || 'admin').trim();
  /* 账号名：字母或汉字开头，2-32 位；允许汉字是为了「学员/教师/管理员」这类演示账号好记。
     登录侧 findUserByLoginId 按字符串精确匹配，不依赖 ASCII。 */
  if (!/^[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9._-]{1,31}$/.test(account)) {
    console.error('账号需以字母或汉字开头，2-32 位，仅含字母、汉字、数字、点、下划线、短横线');
    process.exit(3);
  }
  if (!name) {
    console.error('缺少 --name（账号姓名/显示名）');
    process.exit(3);
  }
  if (!ROLES.includes(role)) {
    console.error(`--role 仅支持：${ROLES.join(' / ')}`);
    process.exit(3);
  }

  const email = String(args.email || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error('登录邮箱格式不正确，请检查 --email 参数');
    process.exit(3);
  }
  const db = loadDb();
  db.users = db.users || [];
  if (email && db.users.some((u) => String(u.email || '').trim().toLowerCase() === email.toLowerCase())) {
    console.error(`登录邮箱 ${email} 已被其它账号占用，请勿重复绑定`);
    process.exit(4);
  }
  if (db.users.some((u) => u.account === account)) {
    console.error(`账号 ${account} 已存在；重置口令请用 reset-password，或换一个账号名。`);
    process.exit(4);
  }
  const { pwd, generated } = resolvePassword(args);
  const ts = nowIso();
  const user = {
    id: newId('u'),
    account,
    email,
    name,
    role,
    roles: [role],
    dept: String(args.dept || (role === 'admin' ? '教务处' : '')),
    avatarColor: '#1e5eff',
    completed: [],
    points: 0,
    studentNo: args['student-no'] ? String(args['student-no']) : null,
    organizationId: String(args.org || DEFAULT_ORG),
    classId: null,
    permissions: ROLE_PERMISSIONS[role].slice(),
    status: 'active',
    passwordHash: hashPassword(pwd),
    passwordAlgo: 'scrypt',
    passwordUpdatedAt: ts,
    mustChangePassword: false,
    lastLoginAt: null,
    lastLoginIp: null,
    createdAt: ts,
    updatedAt: ts,
    createdBy: 'cli:account.js',
    updatedBy: 'cli:account.js'
  };
  db.users.push(user);
  const bak = saveDb(db);

  console.log('\n账号创建成功');
  printAccount(user);
  console.log('  哈希算法  :', HASH_INFO);
  if (generated) {
    console.log(`\n  初始口令  : ${pwd}`);
    console.log('  （随机生成，仅本次显示一次，请立即妥善保存；如有泄露用 reset-password 更换）');
  } else {
    console.log('\n  口令      : 使用你通过 --password 指定的口令（脚本未回显、未落盘）');
  }
  console.log(`\n  数据备份  : ${bak}`);
  console.log('  下一步    : 启动服务 → http://127.0.0.1/yj/login → 统一认证中心登录');
}

function cmdReset(args) {
  const account = String(args.account || '').trim();
  const db = loadDb();
  const u = (db.users || []).find((x) => x.account === account);
  if (!u) {
    console.error(`未找到账号 ${account}`);
    process.exit(4);
  }
  const { pwd, generated } = resolvePassword(args);
  u.passwordHash = hashPassword(pwd);
  u.passwordAlgo = 'scrypt';
  u.passwordUpdatedAt = nowIso();
  u.updatedAt = nowIso();
  u.updatedBy = 'cli:account.js';
  const bak = saveDb(db);
  console.log(`\n口令已重置：${u.account}（${u.name}）`);
  printAccount(u);
  if (generated) console.log(`\n  新口令    : ${pwd}\n  （仅本次显示，请立即保存）`);
  console.log(`  数据备份  : ${bak}`);
}

function cmdToggle(args, enable) {
  const account = String(args.account || '').trim();
  const db = loadDb();
  const u = (db.users || []).find((x) => x.account === account);
  if (!u) {
    console.error(`未找到账号 ${account}`);
    process.exit(4);
  }
  u.status = enable ? 'active' : 'disabled';
  u.updatedAt = nowIso();
  u.updatedBy = 'cli:account.js';
  const bak = saveDb(db);
  console.log(`账号 ${u.account} 已${enable ? '启用' : '停用'}；备份：${bak}`);
}

function cmdList(args) {
  const db = loadDb();
  const list = (db.users || []).filter((u) => !args.role || u.role === args.role);
  console.log(`共 ${list.length} 个账号${args.role ? `（角色 ${args.role}）` : ''}\n`);
  list.forEach((u) => {
    console.log(
      [
        u.account.padEnd(14),
        String(ROLE_LABEL[u.role] || u.role).padEnd(4),
        (u.status || 'active').padEnd(9),
        (u.passwordHash ? '独立口令' : '演示口令').padEnd(6),
        (u.name || '').padEnd(10),
        (u.email || '-').padEnd(24),
        `最近登录 ${fmtTime(u.lastLoginAt)}`
      ].join(' ')
    );
  });
}

function printUsage() {
  console.log(`账号运维脚本

  node scripts/account.js create --account <账号> --name <姓名> [--role admin|teacher|student]
                                [--dept <部门>] [--password <口令>] [--org <组织ID>] [--student-no <学号>]
                                [--email <登录邮箱>] [--allow-weak]
  node scripts/account.js reset-password --account <账号> [--password <口令>] [--allow-weak]
  node scripts/account.js list [--role <角色>]
  node scripts/account.js disable --account <账号>
  node scripts/account.js enable  --account <账号>

注意：默认要求先停止平台服务（改的是 data/db.json）；--force 可强制跳过检查。
口令策略：≥10 位，含大写、小写、数字、符号；不指定 --password 时自动生成并只显示一次。
--allow-weak：显式跳过口令策略（演示/验收专用，必须同时给 --password，会打印告警）。`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  if (cmd === 'help' || cmd === '--help' || args.help) return printUsage();
  if (cmd === 'list') return cmdList(args);
  await assertStopped(args);
  if (cmd === 'create') return cmdCreate(args);
  if (cmd === 'reset-password') return cmdReset(args);
  if (cmd === 'disable') return cmdToggle(args, false);
  if (cmd === 'enable') return cmdToggle(args, true);
  printUsage();
}

main().catch((e) => {
  console.error('[执行失败]', e && e.message ? e.message : e);
  process.exit(1);
});

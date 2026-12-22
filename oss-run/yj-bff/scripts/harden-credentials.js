#!/usr/bin/env node
/**
 * 账号口令加固脚本（安全加固 2026-12-19 / F-01）
 *
 * 用途：为仍在使用「无 passwordHash + 演示口令回退」的历史账号写入独立 scrypt 口令哈希，
 *      消除默认/共用弱口令（如 admin / 123456）；也可用 --all 全量轮换已有哈希账号的口令。
 *
 * 用法（通常在 oss-run/yj-bff 目录下执行）：
 *   node scripts/harden-credentials.js                # 仅为缺失/无效 passwordHash 的账号生成并写入独立强口令
 *   node scripts/harden-credentials.js --all          # 为全部账号重新生成并写入独立强口令（全量轮换）
 *   node scripts/harden-credentials.js --dry-run      # 只预览将处理哪些账号，不写入
 *   node scripts/harden-credentials.js --data-dir <dir>  # 指定数据目录（默认 data/，也可用 YJ_DATA_DIR）
 *   node scripts/harden-credentials.js --force        # 跳过「服务运行中」检查（自担被内存数据覆盖风险）
 *
 * 说明：
 * - 每个账号生成独立的 16 位随机强口令（大小写 + 数字 + 符号，满足 auth.checkPassword），只保存 scrypt 盐哈希；
 * - 生成的口令仅在本次命令输出中显示一次，不写入数据库、不落盘；请立即抄录并通过安全渠道分发；
 * - 写入前自动备份 db.json，再以「临时文件 + rename」原子替换；默认要求先停止服务，避免运行中的服务回写覆盖。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { checkPassword, hashPassword, isHashed, randomPassword, HASH_INFO } = require('../auth');
const { ROLE_LABEL } = require('../roles');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i += 1; } else out[key] = true;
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
  const ports = new Set([80, 8090]);
  if (process.env.YJ_PORT) ports.add(Number(process.env.YJ_PORT));
  for (const p of ports) {
    if (!Number.isFinite(p) || p <= 0) continue;
    if (await isServerUp(p)) {
      console.error(`\n[拒绝写入] 检测到平台服务正在 ${p} 端口运行。`);
      console.error('服务运行时数据常驻内存，直接改文件会在下次保存时被覆盖。');
      console.error('请先停止服务（oss-run\\stop-platform.bat），执行本脚本后再启动；如确需强写，加 --force。\n');
      process.exit(2);
    }
  }
}

function nowIso() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

function saveDb(db, dbFile) {
  const dataDir = path.dirname(dbFile);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = path.join(dataDir, `db.json.bak-${stamp}`);
  fs.copyFileSync(dbFile, bak);
  const tmp = `${dbFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, dbFile);
  return bak;
}

function randomStrongPassword() {
  for (let i = 0; i < 20; i += 1) {
    const pwd = randomPassword(16);
    if (checkPassword(pwd).ok) return pwd;
  }
  throw new Error('无法生成符合策略的随机口令');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDirOpt = typeof args['data-dir'] === 'string' ? args['data-dir'] : process.env.YJ_DATA_DIR;
  const dataDir = dataDirOpt ? path.resolve(String(dataDirOpt)) : path.join(__dirname, '..', 'data');
  const defaultDir = path.resolve(path.join(__dirname, '..', 'data'));
  const dbFile = path.join(dataDir, 'db.json');

  if (dataDir === defaultDir) await assertStopped(args);
  if (!fs.existsSync(dbFile)) {
    console.error(`找不到数据文件：${dbFile}`);
    process.exit(4);
  }
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  if (!db || !Array.isArray(db.users)) {
    console.error('数据文件结构异常：缺少 users 数组');
    process.exit(4);
  }

  const rotateAll = args.all === true;
  const dryRun = args['dry-run'] === true;
  const targets = db.users.filter((u) => rotateAll || !isHashed(u.passwordHash));
  if (!targets.length) {
    console.log('\n所有账号均已配置有效 scrypt 口令哈希，无需加固（如需轮换已有口令可加 --all）。');
    return;
  }

  const results = [];
  const ts = nowIso();
  for (const u of targets) {
    const pwd = randomStrongPassword();
    results.push({
      account: u.account,
      name: u.name || '',
      role: u.role || '',
      status: u.status || 'active',
      hadHash: isHashed(u.passwordHash),
      password: pwd
    });
    if (!dryRun) {
      u.passwordHash = hashPassword(pwd);
      u.passwordAlgo = 'scrypt';
      u.passwordUpdatedAt = ts;
      u.updatedAt = ts;
      u.updatedBy = 'cli:harden-credentials.js';
      /* 历史锁定字段清理，避免老数据残留影响登录 */
      u.failedAttempts = 0;
      u.lockedUntil = null;
    }
  }

  console.log(`\n待处理账号：${targets.length} 个${rotateAll ? '（--all 全量轮换）' : '（仅缺失/无效哈希）'}${dryRun ? ' · 预览模式（未写入）' : ''}`);
  console.log('  ' + ['账号', '角色', '姓名', '状态', '原口令方式'].join(' | '));
  for (const r of results) {
    console.log('  ' + [
      r.account,
      `${r.role}（${ROLE_LABEL[r.role] || r.role}）`,
      r.name || '-',
      r.status,
      r.hadHash ? '已有 scrypt 哈希' : '无哈希（原演示口令回退）'
    ].join(' | '));
  }

  if (dryRun) {
    console.log('\n预览结束：未修改数据文件。去掉 --dry-run 后执行将生成随机强口令并写入。\n');
    return;
  }

  const bak = saveDb(db, dbFile);
  console.log(`\n已写入 scrypt 口令哈希（${HASH_INFO}）`);
  console.log(`数据备份：${bak}`);
  console.log('\n以下为本次生成的初始口令（仅显示一次，请立即抄录并妥善保存；丢失只能用 account.js reset-password 重置）：');
  for (const r of results) {
    console.log(`  ${r.account} (${r.name || '-'}, ${r.role}) : ${r.password}`);
  }
  console.log('\n下一步：重启服务，使用上述独立口令登录；如仍为内置 mock 认证中心，生产环境请切换 YJ_SSO_MODE=real。\n');
}

main().catch((e) => {
  console.error(`[harden-credentials] 执行失败：${e && e.message ? e.message : e}`);
  process.exit(1);
});

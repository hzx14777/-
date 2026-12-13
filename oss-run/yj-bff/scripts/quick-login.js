#!/usr/bin/env node
/**
 * 预置凭据（免输入登录）运维脚本
 *
 * 用法（在 oss-run/yj-bff 目录下执行）：
 *   node scripts/quick-login.js bind --account auditor      绑定该账号当前口令（只复制哈希，不接触明文）
 *   node scripts/quick-login.js show                        查看当前状态
 *   node scripts/quick-login.js disable                     关闭预置凭据（认证中心回到手工口令）
 *   node scripts/quick-login.js enable                      重新启用已绑定的预置凭据
 *   node scripts/quick-login.js unbind                      清除绑定
 *
 * 设计说明：
 * - 配置文件 config/quick-login.json 只保存账号与口令哈希的**同一份 scrypt 摘要**，
 *   不含明文、不含可逆密文；服务端用定长比较确认「预置凭据 = 该账号当前口令」。
 * - 账号口令一旦通过 account.js reset-password 更换，两边摘要不再相等，自动登录立即失效，
 *   需要重新执行 bind —— 这是有意的失效保险，避免运维重置口令后旧钩子仍然能进。
 * - 本脚本只读 data/db.json，不需要停服；写配置文件后需重启服务才生效。
 */
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_DIR = path.join(__dirname, '..', 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'quick-login.json');
const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');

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

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* Windows 上权限位无效，忽略 */ }
}

function mask(hash) {
  const s = String(hash || '');
  if (s.length < 24) return '(空)';
  return `${s.slice(0, 18)}…${s.slice(-8)}（长度 ${s.length}）`;
}

function show(cfg) {
  console.log('\n预置凭据状态');
  console.log('  配置文件  :', CONFIG_FILE, fs.existsSync(CONFIG_FILE) ? '' : '（不存在）');
  console.log('  启用      :', cfg.enabled ? '是' : '否');
  console.log('  绑定账号  :', cfg.account || '-');
  console.log('  哈希摘要  :', cfg.passwordHash ? mask(cfg.passwordHash) : '-');
  console.log('  自动登录  :', cfg.autoLogin || 'quick', '（quick=仅一键入口自动提交 / always=认证中心页也自动提交 / off=只预填）');
  console.log('  IP 白名单 :', (cfg.ipAllowlist && cfg.ipAllowlist.length) ? cfg.ipAllowlist.join(', ') : '不限');
  console.log('  绑定时间  :', cfg.boundAt || '-');
  console.log('  页面提示  :', cfg.note || '-');
  console.log('');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'show';
  const cfg = Object.assign(
    { enabled: false, account: '', passwordHash: '', autoLogin: 'quick', ipAllowlist: [], note: '', boundAt: '' },
    readJson(CONFIG_FILE, {})
  );

  if (cmd === 'show') return show(cfg);

  if (cmd === 'bind') {
    const account = String(args.account || '').trim();
    if (!account) {
      console.error('缺少 --account，例如：node scripts/quick-login.js bind --account auditor');
      process.exit(3);
    }
    const db = readJson(DB_FILE, null);
    if (!db) {
      console.error(`找不到或无法解析数据文件：${DB_FILE}`);
      process.exit(4);
    }
    const u = (db.users || []).find((x) => x.account === account);
    if (!u) {
      console.error(`未找到账号 ${account}`);
      process.exit(4);
    }
    if (!u.passwordHash) {
      console.error(`账号 ${account} 仍在使用联调演示统一口令，未设置独立口令，无法绑定预置凭据。`);
      console.error(`请先执行：node scripts/account.js reset-password --account ${account} --password '<口令>'`);
      process.exit(5);
    }
    if ((u.status || 'active') !== 'active') {
      console.error(`账号 ${account} 当前为停用状态，绑定后也不会生效（服务端会拒绝）。`);
    }
    const next = Object.assign(cfg, {
      enabled: true,
      account,
      passwordHash: u.passwordHash,
      boundAt: new Date().toISOString(),
      note: cfg.note || '演示环境：凭据由服务端托管，口令不下发浏览器'
    });
    writeConfig(next);
    console.log(`\n已绑定预置凭据 → ${account}（${u.name}）`);
    show(next);
    console.log('  生效方式  : 重启服务（oss-run\\stop-platform.bat → start-platform.bat），或 systemctl restart yj-exam');
    console.log('  回滚方式  : node scripts/quick-login.js disable\n');
    return;
  }

  if (cmd === 'disable' || cmd === 'enable') {
    cfg.enabled = cmd === 'enable';
    writeConfig(cfg);
    console.log(`预置凭据已${cfg.enabled ? '启用' : '关闭'}${cfg.account ? `（账号 ${cfg.account}）` : ''}；重启服务后生效。`);
    return;
  }

  if (cmd === 'unbind') {
    const next = Object.assign(cfg, { enabled: false, account: '', passwordHash: '', boundAt: '' });
    writeConfig(next);
    console.log('已清除预置凭据绑定；重启服务后生效。');
    return;
  }

  console.log(`未知命令：${cmd}

  node scripts/quick-login.js bind --account <账号>
  node scripts/quick-login.js show
  node scripts/quick-login.js enable | disable | unbind`);
  process.exit(3);
}

main();

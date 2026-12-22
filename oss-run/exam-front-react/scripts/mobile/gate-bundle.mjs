#!/usr/bin/env node
/**
 * 包门禁 G1（P1-09）
 *
 * 用法（在 exam-front-react 目录下）：
 *   node scripts/mobile/gate-bundle.mjs [distDir=dist-app] [--baseline <web-fingerprint.json>] [--no-write]
 *
 * 检查项：
 *   1) distDir 存在且含 index.html；
 *   2) 不含 *.map（防源码泄漏）；
 *   3) index.html 内含 <meta name="yj-config">（由 vite.config.ts 注入）且取值合规：
 *        - offline 必须为 false
 *        - shell=true ：env ∈ {production, staging}；base=/；api / sso 为 https 绝对地址；
 *                       不得使用占位域名（example.*）或本机 / 旧 IP 地址
 *        - shell=false：env ∈ {production, staging}；api 不得是 http:// 或本机 / 旧 IP
 *   4) 文本产物（js/css/html/json/webmanifest/svg/txt）不得出现：
 *        - 旧生产 IP 8.134.60.240、http://localhost、http://127.0.0.1
 *        - 白名单之外的 http://（白名单：W3C 命名空间、classnames 源码中的文档链接）
 *   5) 体积预算：dist 总量 ≤ 3.5 MB；JS gzip ≤ 700 KB；CSS gzip ≤ 40 KB；
 *      提供 --baseline 时 JS gzip 不得比基线增长超过 10%
 *
 * 通过后写出 output/mobile-release/<version>/web-fingerprint.json（三端一致性校验 G5 的基准，--no-write 可跳过）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const LIMITS = {
  totalBytes: 3.5 * 1024 * 1024,
  jsGzipBytes: 700 * 1024,
  cssGzipBytes: 40 * 1024,
  baselineGrowth: 0.1
};

/* 允许出现在产物里的 http:// 前缀（第三方库里的命名空间 / 文档链接，逐条有据可查） */
const ALLOWED_HTTP_PREFIXES = ['http://www.w3.org/', 'http://jedwatson.github.io/classnames'];

const TEXT_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.xml']);
const FORBIDDEN_HOSTS = ['8.134.60.240', 'localhost', '127.0.0.1'];

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));
const optValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

const distArg = positional.find((a) => a !== optValue('--baseline')) || 'dist-app';
const distDir = path.resolve(ROOT, distArg);
const baselinePath = optValue('--baseline') ? path.resolve(process.cwd(), optValue('--baseline')) : '';
const noWrite = flags.has('--no-write');

const results = [];
const add = (ok, name, detail = '') => {
  results.push({ ok, name, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walk(dir, base = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name === '.DS_Store') continue;
    const rel = base ? `${base}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(abs, rel));
    else if (ent.isFile()) out.push({ rel, abs });
  }
  return out;
}

function parseMeta(html) {
  const m = /<meta\s+name=["']yj-config["']\s+content=["']([^"']*)["']/i.exec(html);
  if (!m) return null;
  const meta = {};
  for (const part of m[1].split(';')) {
    const i = part.indexOf('=');
    if (i > 0) meta[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return meta;
}

function hostOf(u) {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isPlaceholderHost(host) {
  return !host || /(^|\.)example\.(com|org|net|edu\.cn)$/.test(host) || host.includes('your-domain');
}

function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function main() {
  console.log(`[gate] dist=${path.relative(ROOT, distDir) || '.'}`);
  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    add(false, '产物目录存在', `${path.relative(ROOT, distDir)} 不存在，请先执行 npm run build:app`);
    finish();
    return;
  }
  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    add(false, 'index.html 存在');
    finish();
    return;
  }
  add(true, '产物目录存在');

  const files = walk(distDir).map((f) => {
    const buf = fs.readFileSync(f.abs);
    const ext = path.extname(f.rel).toLowerCase();
    return { ...f, ext, bytes: buf.length, sha256: sha256(buf), buf };
  });

  /* 1) sourcemap */
  const maps = files.filter((f) => f.ext === '.map');
  add(maps.length === 0, '无 sourcemap', maps.length ? `发现 ${maps.slice(0, 5).map((f) => f.rel).join(', ')}` : '');

  /* 2) 壳配置 meta */
  const html = fs.readFileSync(indexPath, 'utf8');
  const meta = parseMeta(html);
  add(!!meta, 'index.html 含 yj-config meta', meta ? '' : '缺少 <meta name="yj-config">，vite.config.ts 未生效？');
  const shell = meta ? meta.shell === 'true' : false;
  const versionInfo = readVersionInfo();

  if (meta) {
    console.log(`[gate] meta: env=${meta.env} shell=${meta.shell} offline=${meta.offline} base=${meta.base} api=${meta.api}`);
    add(meta.offline === 'false', 'offline=false（非离线演示包）', meta.offline === 'true' ? '离线演示包不得出包' : '');
    add(['production', 'staging'].includes(meta.env), 'env ∈ {production, staging}', `当前 ${meta.env || '-'}`);
    add(versionInfo.version !== '' && versionInfo.code > 0, '版本信息可读', `${versionInfo.version} (${versionInfo.code})`);

    if (shell) {
      add(meta.base === '/', 'shell 形态 base=/', `当前 ${meta.base || '-'}`);
      for (const key of ['api', 'sso']) {
        const val = meta[key] || '';
        const host = hostOf(val);
        let ok = false;
        let reason = '';
        if (!/^https:\/\//i.test(val)) {
          reason = '必须是 https:// 绝对地址';
        } else if (isPlaceholderHost(host)) {
          reason = `占位域名 ${host}：请在 .env.app-prod / .env.app-staging 填入备案域名（P0-01）`;
        } else if (FORBIDDEN_HOSTS.some((h) => host === h || val.includes(h))) {
          reason = '不得指向本机或旧生产 IP';
        } else {
          ok = true;
        }
        add(ok, `shell 形态 ${key} 为 https 备案地址`, ok ? host : `${val || '(空)'}：${reason}`);
      }
      for (const key of ['file', 'event']) {
        const val = meta[key] || '';
        if (val) add(/^https:\/\//i.test(val) && !isPlaceholderHost(hostOf(val)), `shell 形态 ${key} 为 https 地址`, val);
      }
    } else {
      const badApi = /^http:\/\//i.test(meta.api || '') || FORBIDDEN_HOSTS.some((h) => (meta.api || '').includes(h));
      add(!badApi, 'Web 形态 api 非明文 / 非本机', meta.api || '(空)');
    }
  }

  /* 3) 文本产物扫描 */
  const hits = { ip: [], localhost: [], http: [] };
  for (const f of files) {
    if (!TEXT_EXT.has(f.ext)) continue;
    const text = f.buf.toString('utf8');
    if (text.includes('8.134.60.240')) hits.ip.push(f.rel);
    if (text.includes('http://localhost') || text.includes('http://127.0.0.1')) hits.localhost.push(f.rel);
    let idx = 0;
    let n = 0;
    while ((idx = text.indexOf('http://', idx)) >= 0) {
      const seg = text.slice(idx, idx + 120);
      if (!ALLOWED_HTTP_PREFIXES.some((p) => seg.startsWith(p)) && n < 3) {
        hits.http.push(`${f.rel}: ${seg.slice(0, 60)}`);
        n += 1;
      }
      idx += 7;
    }
  }
  add(hits.ip.length === 0, '不含旧生产 IP（8.134.60.240）', hits.ip.slice(0, 3).join(', '));
  add(hits.localhost.length === 0, '不含 http://localhost / http://127.0.0.1', hits.localhost.slice(0, 3).join(', '));
  add(hits.http.length === 0, '不含白名单之外的 http://', hits.http.slice(0, 3).join(' | '));

  /* 4) 体积预算 */
  const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
  const jsFiles = files.filter((f) => f.ext === '.js' || f.ext === '.mjs');
  const cssFiles = files.filter((f) => f.ext === '.css');
  const jsGzipBytes = jsFiles.reduce((s, f) => s + zlib.gzipSync(f.buf).length, 0);
  const cssGzipBytes = cssFiles.reduce((s, f) => s + zlib.gzipSync(f.buf).length, 0);
  add(totalBytes <= LIMITS.totalBytes, 'dist 总量 ≤ 3.5 MB', `${formatBytes(totalBytes)}（${files.length} 个文件）`);
  add(jsGzipBytes <= LIMITS.jsGzipBytes, 'JS gzip ≤ 700 KB', formatBytes(jsGzipBytes));
  add(cssGzipBytes <= LIMITS.cssGzipBytes, 'CSS gzip ≤ 40 KB', formatBytes(cssGzipBytes));

  if (baselinePath) {
    try {
      const base = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      const prev = Number(base?.budget?.jsGzipBytes) || 0;
      if (prev > 0) {
        const growth = (jsGzipBytes - prev) / prev;
        add(
          growth <= LIMITS.baselineGrowth,
          'JS gzip 较基线增幅 ≤ 10%',
          `${formatBytes(prev)} → ${formatBytes(jsGzipBytes)}（${(growth * 100).toFixed(1)}%）`
        );
      } else {
        console.log('  --   基线文件未记录 budget.jsGzipBytes，跳过增幅对比');
      }
    } catch (e) {
      add(false, '读取基线指纹', e.message);
    }
  }

  /* 5) 产出指纹 */
  if (results.every((r) => r.ok)) {
    const entries = files
      .map((f) => ({ path: f.rel, bytes: f.bytes, sha256: f.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const rootHash = sha256(entries.map((e) => `${e.path}:${e.sha256}`).join('\n'));
    const git = gitInfo();
    const fingerprint = {
      product: 'yj-exam',
      version: versionInfo.version,
      buildCode: versionInfo.code,
      env: meta ? meta.env : '',
      shell,
      base: meta ? meta.base : '',
      api: meta ? meta.api : '',
      generatedAt: new Date().toISOString(),
      gitSha: git.sha,
      gitDirty: git.dirty,
      budget: { totalBytes, jsGzipBytes, cssGzipBytes },
      files: entries,
      rootSha256: rootHash
    };
    const outFile = path.join(ROOT, 'output', 'mobile-release', versionInfo.version, 'web-fingerprint.json');
    if (!noWrite) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, `${JSON.stringify(fingerprint, null, 2)}\n`);
      console.log(`[gate] 指纹已写入 ${path.relative(ROOT, outFile)}`);
    }
    console.log(`[gate] index.html sha256 = ${entries.find((e) => e.path === 'index.html')?.sha256 || '-'}`);
    console.log(`[gate] rootSha256        = ${rootHash}`);
  }
  finish();
}

function readVersionInfo() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const build = JSON.parse(fs.readFileSync(path.join(ROOT, 'mobile-build.json'), 'utf8'));
    return { version: String(pkg.version || ''), code: Number(build.code || 0) };
  } catch {
    return { version: '', code: 0 };
  }
}

function gitInfo() {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return { sha, dirty: status.length > 0 };
  } catch {
    return { sha: '', dirty: false };
  }
}

function finish() {
  const failed = results.filter((r) => !r.ok).length;
  if (failed > 0) {
    console.error(`[gate] FAIL 共 ${failed} 项未通过，不得出包`);
    process.exit(1);
  }
  console.log('[gate] PASS 包门禁 G1 通过');
  process.exit(0);
}

main();

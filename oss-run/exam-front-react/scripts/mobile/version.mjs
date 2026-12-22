#!/usr/bin/env node
/**
 * 版本号单一来源（P1-09）
 *
 *   versionName = package.json#version（semver X.Y.Z）
 *   buildCode   = major * 10000 + minor * 100 + patch   （1.2.0 → 10200；1.2.10 → 10210）
 *   mobile-build.json 保存 code 与发布说明；本脚本把它写进三端工程并做一致性校验。
 *
 * 用法（在 exam-front-react 目录下）：
 *   node scripts/mobile/version.mjs            写入 / 同步三端版本字段
 *   node scripts/mobile/version.mjs --check    只校验，不一致退出 1（门禁 G0 调用）
 *   node scripts/mobile/version.mjs --show     打印当前版本表
 *   node scripts/mobile/version.mjs --set 1.2.1 [--notes "说明"]
 *                                              更新 package.json 版本 + mobile-build.json code，并同步三端
 *
 * 写入目标（存在才写；iOS / 鸿蒙工程在 P3 / P4 生成后自动纳入）：
 *   android/version.properties
 *   ios/App/App/Info.plist                    （CFBundleShortVersionString / CFBundleVersion）
 *   harmony/AppScope/app.json5                （versionName / versionCode）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PKG = path.join(ROOT, 'package.json');
const BUILD = path.join(ROOT, 'mobile-build.json');

function fail(msg) {
  console.error(`[version] FAIL ${msg}`);
  process.exit(1);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`读取 ${path.relative(ROOT, file)} 失败：${e.message}`);
  }
  return null;
}

/** 解析 semver（只支持 X.Y.Z，minor / patch 上限 99：与 buildCode 公式匹配） */
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  if (!m) fail(`版本号 "${v}" 不是 X.Y.Z 形式`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (minor > 99 || patch > 99) fail(`版本号 "${v}" 的次版本 / 修订号超过 99，buildCode 公式会冲突`);
  return { major, minor, patch, code: major * 10000 + minor * 100 + patch };
}

function loadState() {
  const pkg = readJson(PKG);
  const build = readJson(BUILD);
  const v = parseVersion(pkg.version);
  const code = Number(build.code);
  return { version: pkg.version, formulaCode: v.code, code, notes: build.notes || '' };
}

/* ---------------- 各端读写 ---------------- */

const targets = [
  {
    key: 'android',
    file: path.join(ROOT, 'android', 'version.properties'),
    required: true,
    read() {
      if (!fs.existsSync(this.file)) return null;
      const txt = fs.readFileSync(this.file, 'utf8');
      const name = /^VERSION_NAME=(.*)$/m.exec(txt);
      const code = /^VERSION_CODE=(.*)$/m.exec(txt);
      return { versionName: name ? name[1].trim() : '', code: code ? Number(code[1].trim()) : NaN };
    },
    write(version, code) {
      const txt = [
        '# 版本号单一来源的生成物：由 scripts/mobile/version.mjs 写入，禁止手改',
        '# versionName 来自 package.json#version；versionCode = major*10000 + minor*100 + patch',
        `VERSION_NAME=${version}`,
        `VERSION_CODE=${code}`,
        ''
      ].join('\n');
      fs.writeFileSync(this.file, txt);
    }
  },
  {
    key: 'ios',
    file: path.join(ROOT, 'ios', 'App', 'App', 'Info.plist'),
    required: false,
    read() {
      if (!fs.existsSync(this.file)) return null;
      const txt = fs.readFileSync(this.file, 'utf8');
      const name = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(txt);
      const code = /<key>CFBundleVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(txt);
      return { versionName: name ? name[1].trim() : '', code: code ? Number(code[1].trim()) : NaN };
    },
    write(version, code) {
      let txt = fs.readFileSync(this.file, 'utf8');
      txt = txt.replace(
        /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/,
        `$1${version}$2`
      );
      txt = txt.replace(/(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${code}$2`);
      fs.writeFileSync(this.file, txt);
    }
  },
  {
    key: 'harmony',
    file: path.join(ROOT, 'harmony', 'AppScope', 'app.json5'),
    required: false,
    read() {
      if (!fs.existsSync(this.file)) return null;
      const txt = fs.readFileSync(this.file, 'utf8');
      const name = /"versionName"\s*:\s*"([^"]*)"/.exec(txt);
      const code = /"versionCode"\s*:\s*(\d+)/.exec(txt);
      return { versionName: name ? name[1] : '', code: code ? Number(code[1]) : NaN };
    },
    write(version, code) {
      let txt = fs.readFileSync(this.file, 'utf8');
      txt = txt.replace(/("versionName"\s*:\s*")[^"]*(")/, `$1${version}$2`);
      txt = txt.replace(/("versionCode"\s*:\s*)\d+/, `$1${code}`);
      fs.writeFileSync(this.file, txt);
    }
  }
];

/* ---------------- 命令 ---------------- */

function cmdSet(version, notes) {
  const v = parseVersion(version);
  const pkg = readJson(PKG);
  pkg.version = version;
  fs.writeFileSync(PKG, `${JSON.stringify(pkg, null, 2)}\n`);
  const build = readJson(BUILD);
  build.code = v.code;
  if (notes) build.notes = notes;
  fs.writeFileSync(BUILD, `${JSON.stringify(build, null, 2)}\n`);
  console.log(`[version] 已设置 package.json#version=${version}，mobile-build.json#code=${v.code}`);
  cmdWrite();
}

function cmdWrite() {
  const st = loadState();
  if (st.formulaCode !== st.code) {
    fail(
      `mobile-build.json#code=${st.code} 与 package.json#version=${st.version} 推算的 ${st.formulaCode} 不一致；` +
        `请用 --set <version> 同步，不要手改 code`
    );
  }
  for (const t of targets) {
    if (!fs.existsSync(t.file)) {
      if (t.required) fail(`缺少 ${path.relative(ROOT, t.file)}，无法写入 Android 版本`);
      console.log(`[version] SKIP ${t.key}（工程尚未生成：${path.relative(ROOT, t.file)}）`);
      continue;
    }
    t.write(st.version, st.code);
    console.log(`[version] 写入 ${path.relative(ROOT, t.file)} → ${st.version} (${st.code})`);
  }
}

function cmdCheck() {
  const st = loadState();
  let bad = 0;
  console.log(`[version] package.json#version=${st.version}  mobile-build.json#code=${st.code}（公式 ${st.formulaCode}）`);
  if (st.formulaCode !== st.code) {
    console.log(`[version] FAIL mobile-build.json#code 与公式不一致（期望 ${st.formulaCode}）`);
    bad += 1;
  }
  for (const t of targets) {
    if (!fs.existsSync(t.file)) {
      if (t.required) {
        console.log(`[version] FAIL ${t.key} 缺少 ${path.relative(ROOT, t.file)}`);
        bad += 1;
      } else {
        console.log(`[version] --   ${t.key} 工程未生成（跳过）`);
      }
      continue;
    }
    const cur = t.read();
    const ok = cur && cur.versionName === st.version && cur.code === st.code;
    console.log(
      `[version] ${ok ? 'OK  ' : 'FAIL'} ${t.key.padEnd(7)} name=${cur ? cur.versionName : '-'} code=${cur ? cur.code : '-'}`
    );
    if (!ok) bad += 1;
  }
  if (bad > 0) {
    console.error(`[version] FAIL 共 ${bad} 项不一致；执行 node scripts/mobile/version.mjs 同步（改版本请用 --set）`);
    process.exit(1);
  }
  console.log('[version] PASS 三端版本一致');
}

function cmdShow() {
  const st = loadState();
  console.log(`version=${st.version}  code=${st.code}  notes=${st.notes || '-'}`);
  for (const t of targets) {
    const cur = fs.existsSync(t.file) ? t.read() : null;
    console.log(`  ${t.key.padEnd(7)} ${cur ? `${cur.versionName} / ${cur.code}` : '（未生成）'}`);
  }
}

/* ---------------- 入口 ---------------- */
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (has('--help') || has('-h')) {
  console.log('用法：node scripts/mobile/version.mjs [--check] [--show] [--set X.Y.Z] [--notes 文本]');
  process.exit(0);
}
if (has('--set')) {
  const v = opt('--set');
  if (!v) fail('--set 需要版本号，例如 --set 1.2.1');
  cmdSet(v, opt('--notes'));
} else if (has('--check')) {
  cmdCheck();
} else if (has('--show')) {
  cmdShow();
} else {
  cmdWrite();
}

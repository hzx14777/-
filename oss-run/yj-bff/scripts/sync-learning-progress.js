#!/usr/bin/env node
/**
 * 学习进度快照同步（演示 / 对账用）
 *
 * 定位：本脚本只写「自学平台推过来的进度快照」这一张投影表（threeProgress），
 * 字段形状与 peer-three.applyProgress 完全一致，等价于对端 event=course.progress.updated
 * 落库后的结果。它不写题库、不写考试、不改任何判定逻辑。
 *
 * 为什么需要：线上三平台通道未启用（无对端签名密钥），拿不到自学平台实时推送；
 * 结业卷的解锁判定依赖进度快照，因此用本脚本按对端事件形状写入演示数据。
 * 真实接入后，对端推送会覆盖同一 (userId, courseId) 行（进度单调不减）。
 *
 * 用法（须先停止服务；脚本会改 db.json）：
 *   node scripts/sync-learning-progress.js <progress.json> [--dry-run]
 *
 * progress.json 示例：
 *   [
 *     { "user": "2023011", "courseId": "lc2", "progress": 86, "completedChapters": 1, "durationSec": 4200 },
 *     { "user": "2023011", "courseId": "lc4", "progress": 40 }
 *   ]
 * courseId 支持 lc2 / 2 / course_2 三种写法；user 支持账号 / 学号 / 平台 uid。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const nowIso = () => new Date().toISOString();

function isServerUp() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: process.env.YJ_PORT || 80, path: '/api/v1/health', timeout: 800 }, (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
const loadDb = () => JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
function saveDb(db) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = path.join(DATA_DIR, `db.json.bak-${stamp}`);
  fs.copyFileSync(DB_FILE, bak);
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
  return bak;
}

function resolveUser(db, key) {
  const k = String(key || '').trim();
  if (!k) return null;
  return db.users.find((u) => u.id === k || u.account === k || u.studentNo === k) || null;
}

function resolveCourse(db, raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const byId = db.courses.find((c) => c.id === s);
  if (byId) return byId;
  const digits = (s.match(/(\d+)$/) || [])[1];
  if (!digits) return null;
  return db.courses.find((c) => String(c.learningCourseId || '') === digits) || null;
}

/** 对端事件里的课程号口径：course_<学习平台课程号> */
function externalCourseId(course) {
  const lid = String(course.learningCourseId || (String(course.id).match(/(\d+)$/) || [])[1] || '');
  return lid ? `course_${lid}` : course.id;
}

async function main() {
  const [jsonPath, ...rest] = process.argv.slice(2);
  const dryRun = rest.includes('--dry-run');
  if (!jsonPath || !fs.existsSync(jsonPath)) {
    console.error('用法: node scripts/sync-learning-progress.js <progress.json> [--dry-run]');
    process.exit(2);
  }
  const rows = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  if (!Array.isArray(rows) || !rows.length) {
    console.error('输入为空：需要一个数组');
    process.exit(2);
  }

  const db = loadDb();
  db.threeProgress = db.threeProgress || [];
  const plans = [];
  for (const r of rows) {
    const user = resolveUser(db, r.user || r.userId || r.account);
    if (!user) { console.error(`✗ 学员不存在：${r.user || r.userId || r.account}`); continue; }
    const course = resolveCourse(db, r.courseId);
    if (!course) { console.error(`✗ 课程不存在：${r.courseId}`); continue; }
    const raw = Number(r.progress);
    const progress = Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : 0));
    const completed = r.completed === true || progress >= 100;
    const extId = externalCourseId(course);
    const chaptersTotal = db.chapters.filter((x) => x.courseId === course.id).length;
    plans.push({ user, course, extId, progress, completed, chaptersTotal, raw: r });
  }
  if (!plans.length) { console.error('没有可写入的记录'); process.exit(1); }

  plans.forEach((p) => {
    const prev = db.threeProgress.find((x) => x.userId === p.user.id && x.courseId === p.extId);
    console.log(`${p.user.account} ${p.user.name} | ${p.course.name}（${p.extId}）：${prev ? prev.progress + '% → ' : ''}${p.progress}%${p.completed ? '（已完成）' : ''}${p.chaptersTotal ? ` · ${p.chaptersTotal} 章` : ''}`);
  });
  if (dryRun) return;

  if (await isServerUp()) {
    console.error('[ERR] 服务正在运行：内存态会覆盖文件写入。请先停止服务再执行。');
    process.exit(1);
  }

  const stamp = nowIso();
  let created = 0, updated = 0;
  for (const p of plans) {
    const prev = db.threeProgress.find((x) => x.userId === p.user.id && x.courseId === p.extId);
    const data = {
      courseTitle: p.course.name,
      progress: p.completed ? Math.max(p.progress, 100) : p.progress,
      completed: p.completed,
      completedAt: p.completed ? (p.raw.completedAt || stamp) : null,
      completedChapters: Number.isFinite(Number(p.raw.completedChapters))
        ? Number(p.raw.completedChapters)
        : (p.completed ? p.chaptersTotal : Math.floor((p.progress / 100) * p.chaptersTotal)),
      totalChapters: Number(p.raw.totalChapters) || p.chaptersTotal,
      durationSec: Number(p.raw.durationSec) || 0,
      ruleVersion: 'v1',
      sourcePlatform: 'learning',
      sourceEventId: `seed_${p.user.id}_${p.extId}`,
      updatedAt: stamp
    };
    if (prev) {
      /* 单调不减：只增不减，避免演示数据把真实进度往回压 */
      prev.progress = Math.max(Number(prev.progress) || 0, data.progress);
      prev.completed = !!prev.completed || data.completed;
      prev.completedAt = prev.completedAt || data.completedAt;
      prev.courseTitle = prev.courseTitle || data.courseTitle;
      prev.completedChapters = Math.max(Number(prev.completedChapters) || 0, data.completedChapters);
      prev.totalChapters = data.totalChapters || prev.totalChapters;
      prev.durationSec = Math.max(Number(prev.durationSec) || 0, data.durationSec);
      prev.updatedAt = stamp;
      updated += 1;
    } else {
      db.threeProgress.push(Object.assign({ userId: p.user.id, courseId: p.extId, receivedAt: stamp }, data));
      created += 1;
    }
  }
  const bak = saveDb(db);
  console.log(`已写入：新建 ${created} 条，更新 ${updated} 条；备份 ${path.basename(bak)}`);
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

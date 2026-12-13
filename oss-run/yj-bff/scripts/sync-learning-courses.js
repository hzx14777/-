#!/usr/bin/env node
/**
 * 自学平台课程目录同步脚本（只读引用写入）
 *
 * 背景：课程/章节/知识点按规范由自学平台维护，考试平台只读引用（server.js 已下线写接口）。
 *       本脚本作为运维通道，把自学平台（8.138.34.151）抓取的课程目录快照写入本地 DB，
 *       供 AI 命题工作台选课与章节命题使用。数据来源：work/learn/learning-courses.json。
 *
 * 用法（在 oss-run/yj-bff 目录下执行，须先停止服务）：
 *   node scripts/sync-learning-courses.js <learning-courses.json> [--dry-run]
 *
 * 行为约定：
 * - 幂等：按 id（lc<学习平台课程号> / lc<c>ch<序>）upsert，重复执行不产生重复数据。
 * - 不删任何既有课程/章节/题目；不触碰本地原有课程（c_py/c_dp/c_ns 及其题目）。
 * - 每门课同时写 learningCatalog（课时明细），字段形状与 learning.js ingestContents 一致。
 * - 写入前自动备份 db.json。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const CONTENT_TYPES = new Set(['video', 'audio', 'document', 'slide', 'article', 'exercise', 'live', 'other']);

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

function iso() { return new Date().toISOString(); }

async function main() {
  const [jsonPath, ...rest] = process.argv.slice(2);
  const dryRun = rest.includes('--dry-run');
  if (!jsonPath || !fs.existsSync(jsonPath)) {
    console.error('用法: node scripts/sync-learning-courses.js <learning-courses.json> [--dry-run]');
    process.exit(2);
  }
  if (!dryRun && (await isServerUp())) {
    console.error('[ERR] 服务正在运行：内存态会覆盖文件写入。请先停止服务（或到服务器上 stop yj-exam）再执行。');
    process.exit(1);
  }

  const catalog = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  if (!Array.isArray(catalog) || !catalog.length) throw new Error('课程快照为空');

  const db = loadDb();
  db.courses = db.courses || [];
  db.chapters = db.chapters || [];
  db.learningCatalog = db.learningCatalog || [];

  const now = iso();
  const stats = { coursesAdded: 0, coursesUpdated: 0, chaptersAdded: 0, chaptersUpdated: 0, kpsAdded: 0, kpsUpdated: 0, contentsSynced: 0 };

  for (const c of catalog) {
    const courseId = `lc${c.learningCourseId}`;
    let course = db.courses.find((x) => x.id === courseId);
    if (!course) {
      course = {
        id: courseId,
        name: c.name,
        code: `LC${String(c.learningCourseId).padStart(2, '0')}`,
        teacher: '自学平台',
        term: '',
        catalog: '自学平台引用',
        source: 'learning_platform',
        learningCourseId: c.learningCourseId,
        description: c.description || ''
      };
      db.courses.push(course);
      stats.coursesAdded += 1;
    } else {
      course.name = c.name;
      course.learningCourseId = c.learningCourseId;
      course.description = c.description || course.description || '';
      stats.coursesUpdated += 1;
    }

    // 章节 + 课时（每课时一个知识点，供 AI 命题按知识点出题）
    c.chapters.forEach((ch, ci) => {
      const chapterId = `lc${c.learningCourseId}ch${ci + 1}`;
      let chapter = db.chapters.find((x) => x.id === chapterId);
      /* brief 是命题引擎的“正确表述”，必须逐课时唯一可核验：
         只用“视频课时 · 时长 N 分钟”会让同章所有知识点要点完全一致，
         干扰项被去重后无可用项，选项会变成空值或全等。这里带上课时名与所属课程章节。 */
      const kps = ch.lessons.map((l, li) => {
        const min = l.durationSec ? Math.max(1, Math.round(l.durationSec / 60)) : 0;
        const kind = l.type === 'video' ? '视频' : '图文';
        return {
          id: `kp_${chapterId}_${li + 1}`,
          name: l.title,
          brief: `${l.title}是《${c.name}》「${ch.title}」中的${kind}课时${min ? `（建议学习 ${min} 分钟）` : ''}`
        };
      });
      if (!chapter) {
        chapter = { id: chapterId, courseId, order: ci + 1, name: ch.title, kps, source: 'learning_platform' };
        db.chapters.push(chapter);
        stats.chaptersAdded += 1;
        stats.kpsAdded += kps.length;
      } else {
        chapter.name = ch.title;
        const known = new Set((chapter.kps || []).map((k) => k.id));
        const merged = (chapter.kps || []).slice();
        kps.forEach((k) => {
          if (!known.has(k.id)) {
            merged.push(k);
            stats.kpsAdded += 1;
            return;
          }
          // 已存在：刷新名称与要点（源站课时改名或修正时长时保持一致）
          const cur = merged.find((x) => x.id === k.id);
          if (cur && (cur.name !== k.name || cur.brief !== k.brief)) {
            cur.name = k.name;
            cur.brief = k.brief;
            stats.kpsUpdated += 1;
          }
        });
        chapter.kps = merged;
        stats.chaptersUpdated += 1;
      }

      // learningCatalog 课时明细（形状对齐 learning.js ingestContents）
      let rec = db.learningCatalog.find((x) => x.courseId === courseId);
      if (!rec) {
        rec = { id: `lc_cat_${c.learningCourseId}`, courseId, sourcePlatform: 'learning', title: c.name, contents: [], createdAt: now, updatedAt: now, createdBy: 'system', updatedBy: 'system' };
        db.learningCatalog.push(rec);
      }
      rec.title = c.name;
      ch.lessons.forEach((l, li) => {
        const item = {
          contentId: l.contentId.replace(/\//g, '_'),
          title: l.title,
          type: CONTENT_TYPES.has(l.type) ? l.type : 'other',
          chapterId,
          chapterName: ch.title,
          kpIds: [`kp_${chapterId}_${li + 1}`],
          durationSec: l.durationSec || 0,
          order: li + 1,
          url: l.url
        };
        const prev = rec.contents.find((x) => x.contentId === item.contentId);
        if (prev) Object.assign(prev, item); else rec.contents.push(item);
        stats.contentsSynced += 1;
      });
      rec.contents.sort((a, b) => a.order - b.order);
      rec.updatedAt = now;
      rec.updatedBy = 'system';
    });
  }

  console.log('==== 同步结果 ====');
  console.log(`课程 新增 ${stats.coursesAdded} / 更新 ${stats.coursesUpdated}`);
  console.log(`章节 新增 ${stats.chaptersAdded} / 更新 ${stats.chaptersUpdated}`);
  console.log(`知识点(=课时) 新增 ${stats.kpsAdded} / 刷新 ${stats.kpsUpdated}；课时明细同步 ${stats.contentsSynced}`);
  console.log(`课程总数 ${db.courses.length}，章节总数 ${db.chapters.length}，learningCatalog ${db.learningCatalog.length}`);

  if (dryRun) {
    console.log('[dry-run] 未写入文件');
    return;
  }
  const bak = saveDb(db);
  console.log(`已写入 ${DB_FILE}`);
  console.log(`数据备份: ${bak}`);
  console.log('下一步: 启动服务 → AI 命题工作台查看新课程');
}

main().catch((e) => { console.error('[ERR]', e.message); process.exit(1); });

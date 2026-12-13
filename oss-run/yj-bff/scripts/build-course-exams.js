#!/usr/bin/env node
/**
 * 课程结业卷 · 组卷 + 发布考试（运维脚本）
 *
 * 为什么需要脚本：平台没有「手工组卷」的写接口（文档库发布走的是文档流程，章节组结构会退化成单一组），
 * 而 7 门课需要结构一致的结业卷（每章一组、客观题、满分 100）。脚本只做两件确定性的事：
 *   1) 把题库里该课程的客观题按章节分组，组出 p_lcX_final；
 *   2) 生成并发布 e_lcX_final，带 unlockPolicy（learning_progress，阈值 80%）。
 * 题目本身必须先用 generate-course-questions.js 走 AI 命题链路入库，脚本不生成题目。
 *
 * 用法（须先停止服务；脚本会改 db.json）：
 *   node scripts/build-course-exams.js [--dry-run] [--threshold 80] [--course lc2,lc3]
 *
 * 幂等：按固定 id upsert；重复执行只更新题组/策略，不产生重复考试。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const PASS_RATE = 0.6;          // 及格线：总分 60%
const GROUP_THRESHOLD = 0.6;    // 章节组得分率下限
const DURATION_MIN = 60;
const TYPE_SCORE = { single: 10, multiple: 10, judge: 8, blank: 7 };
const OBJECTIVE = new Set(['single', 'multiple', 'judge', 'blank']);

function arg(name, def = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const DRY = process.argv.includes('--dry-run');
const THRESHOLD = Math.max(1, Math.min(100, Number(arg('threshold', '80')) || 80));
const ONLY = arg('course', '').split(',').map((s) => s.trim()).filter(Boolean);

const now = () => new Date();
const iso = (d) => {
  const dt = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}+08:00`;
};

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

/** 每章取题：优先 2 单选 + 2 判断 + 2 填空，凑不满再按其它客观题补到 6 题 */
function pickForChapter(db, chapterId) {
  const pool = db.questions.filter((q) => q.chapterId === chapterId && OBJECTIVE.has(q.type));
  const picked = [];
  const take = (type, n) => {
    pool.filter((q) => q.type === type && !picked.includes(q))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      .slice(0, n)
      .forEach((q) => picked.push(q));
  };
  take('single', 2); take('judge', 2); take('blank', 2);
  if (picked.length < 6) {
    pool.filter((q) => !picked.includes(q))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      .forEach((q) => { if (picked.length < 6) picked.push(q); });
  }
  return picked;
}

/** 把权重（题型分）归一化到满分 100，避免出现 96 / 104 这类总分 */
function normalizeScores(items, total = 100) {
  const sum = items.reduce((s, it) => s + it.score, 0);
  if (!sum) return items;
  let acc = 0;
  items.forEach((it, i) => {
    if (i === items.length - 1) it.score = total - acc;
    else { it.score = Math.max(1, Math.round((total * it.score) / sum)); acc += it.score; }
  });
  if (items[items.length - 1].score < 1) {
    /* 末项被四舍五入吃成 0 时，从最大的一项借 1 分，保证每题都有分 */
    const max = items.reduce((m, it) => (it.score > m.score ? it : m), items[0]);
    max.score -= 1;
    items[items.length - 1].score = 1;
  }
  return items;
}

async function main() {
  const db = loadDb();
  const courses = db.courses.filter((c) => String(c.id).startsWith('lc')).filter((c) => !ONLY.length || ONLY.includes(c.id));
  if (!courses.length) { console.error('没有 lc* 课程，请先同步课程目录'); process.exit(2); }

  if (await isServerUp()) {
    console.error('[ERR] 服务正在运行：内存态会覆盖文件写入。请先停止服务再执行。');
    process.exit(1);
  }

  const planned = [];
  for (const c of courses) {
    const chapters = db.chapters.filter((x) => x.courseId === c.id).sort((a, b) => (a.order || 0) - (b.order || 0));
    if (!chapters.length) { console.error(`✗ ${c.id} 无章节，跳过`); continue; }
    const groups = chapters.map((ch, i) => ({ id: `g${i + 1}`, name: ch.name, chapterId: ch.id, weight: 0, threshold: GROUP_THRESHOLD }));
    const items = [];
    let short = '';
    chapters.forEach((ch, i) => {
      const picked = pickForChapter(db, ch.id);
      if (picked.length < 3) short = `${ch.name} 仅 ${picked.length} 题`;
      picked.forEach((q) => items.push({ qid: q.id, score: TYPE_SCORE[q.type] || 8, group: `g${i + 1}` }));
    });
    if (short) { console.error(`✗ ${c.id} ${c.name}：${short}，需先补题（generate-course-questions.js）`); continue; }
    normalizeScores(items, 100);
    /* 组权重按该组题分占比取整，末组补齐到 100 */
    let accW = 0;
    groups.forEach((g, i) => {
      const gs = items.filter((it) => it.group === g.id).reduce((s, it) => s + it.score, 0);
      if (i === groups.length - 1) g.weight = 100 - accW;
      else { g.weight = Math.round(gs); accW += g.weight; }
      if (g.weight <= 0) g.weight = 1;
    });
    planned.push({ course: c, chapters, groups, items });
  }

  if (!planned.length) { console.error('没有可组卷的课程'); process.exit(1); }

  planned.forEach((p) => {
    console.log(`${p.course.id} ${p.course.name}：${p.items.length} 题 / 100 分，${p.groups.length} 组（${p.groups.map((g) => g.name + ' ' + g.weight + '%').join('、')}），解锁阈值 ${THRESHOLD}%`);
  });
  if (DRY) return;

  const stamp = iso(now());
  const startAt = iso(new Date(Date.now() - 60 * 1000));
  const endAt = iso(new Date(Date.now() + 365 * 24 * 3600 * 1000));
  let created = 0, updated = 0;
  for (const p of planned) {
    const paperId = `p_${p.course.id}_final`;
    const examId = `e_${p.course.id}_final`;
    const paperOld = db.papers.find((x) => x.id === paperId);
    const paper = {
      id: paperId,
      title: `${p.course.name} · 课程结业考试卷`,
      courseId: p.course.id,
      paperDesc: `依据自学平台《${p.course.name}》课时大纲命题，共 ${p.items.length} 题 / 100 分；总分不低于 60 分且各章节组得分率不低于 60% 方为通过。`,
      totalScore: 100,
      passRate: PASS_RATE,
      duration: DURATION_MIN,
      status: 'published',
      groups: p.groups,
      items: p.items,
      createdAt: (paperOld && paperOld.createdAt) || stamp,
      updatedAt: stamp,
      createdBy: (paperOld && paperOld.createdBy) || 'system',
      updatedBy: 'system'
    };
    if (paperOld) Object.assign(paperOld, paper); else { db.papers.push(paper); created += 1; }

    const examOld = db.exams.find((x) => x.id === examId);
    const exam = {
      id: examId,
      title: `${p.course.name} · 课程结业考试`,
      type: 'skill_exam',
      paperId,
      courseId: p.course.id,
      chapterIds: p.chapters.map((c) => c.id),
      duration: DURATION_MIN,
      startAt: (examOld && examOld.startAt) || startAt,
      endAt: (examOld && examOld.endAt) || endAt,
      abilityScope: p.chapters.map((c) => c.name),
      allowBacktrack: true,
      shuffleQuestion: false,
      shuffleOption: true,
      cheatLevel: 'medium',
      answerPolicy: 'after_grading',
      status: 'published',
      remark: `解锁条件：在自学平台学习本课程，学习进度达到 ${THRESHOLD}% 后方可参加考试。`,
      /* 解锁策略：服务端 unlockState 强制执行，大厅/详情/开考三处同一口径 */
      unlockPolicy: {
        type: 'learning_progress',
        courseId: p.course.id,
        threshold: THRESHOLD,
        requireCompleted: false,
        label: `本课程学习进度 ≥ ${THRESHOLD}%`
      },
      reviewStatus: 'approved',
      source: 'ops',
      publishedAt: (examOld && examOld.publishedAt) || stamp,
      publishedBy: (examOld && examOld.publishedBy) || 'system',
      publishedByName: (examOld && examOld.publishedByName) || '系统（课程结业卷）',
      createdAt: (examOld && examOld.createdAt) || stamp,
      updatedAt: stamp,
      createdBy: (examOld && examOld.createdBy) || 'system',
      updatedBy: 'system'
    };
    if (examOld) { Object.assign(examOld, exam); updated += 1; } else db.exams.push(exam);
  }
  const bak = saveDb(db);
  console.log(`已写入：新建 ${created} 套，更新 ${updated} 套；备份 ${path.basename(bak)}`);
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

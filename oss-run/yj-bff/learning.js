/**
 * 学习平台对接模块（预留接口的领域实现）
 *
 * 职责：接收学习平台（selfstudy）经 API 网关推送的「学生学习进度」与「学习内容」，
 * 落库为三层结构，并回写考试平台的章节完成状态（章节完成后解锁对应考试）。
 *
 *    learningCatalog   学习平台课程内容目录（课程 → 内容项，供考试平台对照"学生学的是什么"）
 *    learningContents  学生学习内容痕迹（学生 × 内容项，含进度、时长、播放位置）
 *    learningProgress  学生学习进度汇总（学生 × 课程 × 章节，含百分比与完成态）
 *    learningReports   上报批次流水（幂等 + 追溯，记录来源、条数、结果摘要）
 *
 * 说明：本模块只做纯数据变换，不直接写盘、不写审计。调用方（server.js）负责 save() 与 audit()。
 */
const { uid } = require('./engine');

const MAX_BATCH = 200;
/** 章节判完成阈值：进度达到该值（或学习平台显式标记 completed）即视为掌握 */
const CHAPTER_COMPLETE_PERCENT = 100;
const CONTENT_TYPES = ['video', 'audio', 'document', 'slide', 'article', 'exercise', 'live', 'other'];
const DEFAULT_SOURCE = 'selfstudy';

/* ---------------- 初始化 ---------------- */
function normalize(db) {
  db.learningCatalog = db.learningCatalog || [];
  db.learningContents = db.learningContents || [];
  db.learningProgress = db.learningProgress || [];
  db.learningReports = db.learningReports || [];
  return db;
}

/* ---------------- 小工具 ---------------- */
/** ISO 8601 + 东八区（与 server.js iso() 同口径，§9.2）；不用 toISOString()，避免输出 UTC Z */
const now = () => new Date();
const iso = (d = now()) => {
  const dt = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}+08:00`;
};
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const clampPct = (v) => Math.max(0, Math.min(100, Math.round(num(v) * 10) / 10));
const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));

/** 进度百分比的多种传法归一到 0-100：progress / percent / progressPercent / 0-1 小数 */
function pickPercent(o) {
  const candidates = [o.progress, o.percent, o.progressPercent, o.rate];
  for (const c of candidates) {
    if (c === undefined || c === null || c === '') continue;
    const n = num(c, NaN);
    if (Number.isFinite(n)) return clampPct(n > 0 && n <= 1 && !Number.isInteger(n) ? n * 100 : n);
  }
  return null;
}

function pickStatus(o, percent) {
  const s = str(o.status || o.studyStatus || '', 20).toLowerCase();
  if (['completed', 'complete', 'finished', 'done', 'passed'].includes(s)) return 'completed';
  if (['learning', 'in_progress', 'studying', 'started', 'progress'].includes(s)) return 'learning';
  if (['not_started', 'unstarted', 'pending', 'none'].includes(s)) return 'not_started';
  if (percent === null) return 'learning';
  if (percent >= CHAPTER_COMPLETE_PERCENT) return 'completed';
  return percent > 0 ? 'learning' : 'not_started';
}

/** 学生解析：userId 优先，其次 studentNo / account（学习平台可能只掌握学号） */
function resolveUser(users, o) {
  const uidv = str(o.userId || o.user_id || '', 64);
  const sno = str(o.studentNo || o.student_no || o.no || '', 64);
  let u = uidv ? users.find((x) => x.id === uidv) : null;
  if (!u && sno) u = users.find((x) => x.studentNo === sno || x.account === sno);
  if (!u) {
    return { error: 'user_not_found', detail: uidv || sno ? `平台内无此用户（userId=${uidv || '-'}，studentNo=${sno || '-'}）` : '缺少 userId 或 studentNo' };
  }
  return { user: u };
}

/** 课程解析：courseId 优先，其次 courseCode / courseName */
function resolveCourse(courses, o) {
  const cid = str(o.courseId || o.course_id || '', 64);
  const code = str(o.courseCode || o.course_code || o.code || '', 64);
  const name = str(o.courseName || o.course_name || '', 120);
  let c = cid ? courses.find((x) => x.id === cid) : null;
  if (!c && code) c = courses.find((x) => String(x.code || '').toUpperCase() === code.toUpperCase());
  if (!c && name) c = courses.find((x) => x.name === name);
  if (!c) return { error: 'course_not_found', detail: cid || code || name ? `平台内无此课程（id=${cid || '-'}，code=${code || '-'}，name=${name || '-'}）` : '缺少 courseId 或 courseCode' };
  return { course: c };
}

/** 章节解析：只认本课程下的章节；chapterId → chapterName，解析不到则内容级留痕、不联动解锁 */
function resolveChapter(chapters, courseId, o) {
  const chId = str(o.chapterId || o.chapter_id || '', 64);
  const chName = str(o.chapterName || o.chapter_name || '', 120);
  const scoped = chapters.filter((c) => c.courseId === courseId);
  let ch = chId ? scoped.find((c) => c.id === chId) : null;
  if (!ch && chName) ch = scoped.find((c) => c.name === chName);
  return { chapter: ch || null, given: chId || chName };
}

/* ---------------- 内容目录同步（学习平台的课程内容） ---------------- */
/**
 * @param {object} db
 * @param {object} payload { courseId|courseCode, title, sourcePlatform, contents:[...] } 或 { items:[{ courseId, contents:[...] }] }
 * @returns {{ synced:number, items:Array, skipped:Array }}
 */
function ingestContents(db, payload) {
  const batches = Array.isArray(payload && payload.items) ? payload.items : [payload || {}];
  const out = { synced: 0, items: [], skipped: [] };
  batches.forEach((b, bi) => {
    const rc = resolveCourse(db.courses, b || {});
    if (rc.error) {
      out.skipped.push({ index: bi, reason: rc.error, detail: rc.detail });
      return;
    }
    const list = Array.isArray(b.contents) ? b.contents : Array.isArray(b.items) ? b.items : [];
    if (!list.length) {
      out.skipped.push({ index: bi, reason: 'empty_contents', detail: `课程 ${rc.course.id} 未提交内容清单` });
      return;
    }
    const t = iso();
    let rec = db.learningCatalog.find((x) => x.courseId === rc.course.id);
    if (!rec) {
      rec = {
        id: uid('lc'), courseId: rc.course.id, sourcePlatform: str(b.sourcePlatform, 32) || DEFAULT_SOURCE,
        title: str(b.title || b.courseName, 160) || rc.course.name, contents: [],
        createdAt: t, updatedAt: t, createdBy: 'system', updatedBy: 'system'
      };
      db.learningCatalog.push(rec);
    }
    const seen = new Set();
    list.forEach((raw, i) => {
      const contentId = str(raw.contentId || raw.content_id || raw.id, 64);
      if (!contentId) {
        out.skipped.push({ index: bi, itemIndex: i, reason: 'missing_content_id', detail: '内容项缺少 contentId' });
        return;
      }
      if (seen.has(contentId)) return;
      seen.add(contentId);
      const rh = resolveChapter(db.chapters, rc.course.id, raw);
      const item = {
        contentId,
        title: str(raw.title || raw.name || raw.contentTitle, 200) || contentId,
        type: CONTENT_TYPES.includes(str(raw.type || raw.contentType, 20)) ? str(raw.type || raw.contentType, 20) : 'other',
        chapterId: rh.chapter ? rh.chapter.id : '',
        chapterName: rh.chapter ? rh.chapter.name : str(raw.chapterName, 120),
        kpIds: Array.isArray(raw.kpIds) ? raw.kpIds.map((x) => str(x, 64)).filter(Boolean) : [],
        durationSec: Math.max(0, Math.round(num(raw.durationSec || raw.duration))),
        order: num(raw.order, i + 1),
        url: str(raw.url, 500)
      };
      const prev = rec.contents.find((x) => x.contentId === contentId);
      if (prev) Object.assign(prev, item);
      else rec.contents.push(item);
      out.synced += 1;
    });
    rec.contents.sort((a, b2) => a.order - b2.order);
    rec.updatedAt = t;
    rec.updatedBy = 'system';
    out.items.push({ courseId: rec.courseId, contentCount: rec.contents.length, title: rec.title });
  });
  return out;
}

/* ---------------- 学习进度上报 ---------------- */
/**
 * 单条进度规整：解析学生 / 课程 / 章节，产出可落库的字段
 * @returns {{ error?:string, detail?:string, user?:object, course?:object, chapter?:object, item?:object }}
 */
function normalizeItem(db, raw) {
  const ru = resolveUser(db.users, raw);
  if (ru.error) return { error: ru.error, detail: ru.detail };
  const rc = resolveCourse(db.courses, raw);
  if (rc.error) return { error: rc.error, detail: rc.detail };
  const rh = resolveChapter(db.chapters, rc.course.id, raw);

  const percent = pickPercent(raw);
  if (percent === null && !raw.status && !raw.studyStatus) {
    return { error: 'missing_progress', detail: '缺少 progress（0-100）或 status' };
  }
  const status = pickStatus(raw, percent);
  const contentId = str(raw.contentId || raw.content_id || '', 64);
  const contentTitle = str(raw.contentTitle || raw.title || raw.name, 200);
  /* 章节级信号：学习平台可显式上报"整章进度/整章完成"，优先级高于按内容聚合的推断结果 */
  const chapterStatus = pickStatus({
    status: raw.chapterStatus || raw.chapter_status || ''
  }, null);

  return {
    user: ru.user,
    course: rc.course,
    chapter: rh.chapter,
    chapterRaw: rh.given,
    chapterStatus: raw.chapterStatus || raw.chapter_status ? chapterStatus : '',
    item: {
      contentId,
      contentTitle,
      contentType: CONTENT_TYPES.includes(str(raw.contentType || raw.type, 20)) ? str(raw.contentType || raw.type, 20) : 'other',
      kpIds: Array.isArray(raw.kpIds) ? raw.kpIds.map((x) => str(x, 64)).filter(Boolean) : [],
      percent: percent === null ? (status === 'completed' ? 100 : 0) : percent,
      status,
      positionSec: Math.max(0, Math.round(num(raw.positionSec || raw.position))),
      durationSec: Math.max(0, Math.round(num(raw.durationSec || raw.duration))),
      studiedSeconds: Math.max(0, Math.round(num(raw.studiedSeconds || raw.studySeconds || raw.duration))),
      startedAt: str(raw.startedAt, 32),
      lastStudiedAt: str(raw.lastStudiedAt || raw.studiedAt, 32),
      completedAt: str(raw.completedAt, 32)
    }
  };
}

/**
 * 写入一条内容痕迹（学生 × 内容项），幂等 upsert：进度只增不减，避免乱序上报把进度冲掉
 */
function upsertContent(db, n, ctx) {
  const t = iso();
  const it = n.item;
  if (!it.contentId) return null;
  const id = `lnc_${n.user.id}_${it.contentId}`.replace(/[^\w\-.]/g, '_');
  let rec = db.learningContents.find((x) => x.id === id);
  const isNew = !rec;
  if (isNew) {
    rec = {
      id, userId: n.user.id, studentNo: n.user.studentNo || '',
      courseId: n.course.id, chapterId: n.chapter ? n.chapter.id : '',
      contentId: it.contentId, contentTitle: it.contentTitle || it.contentId,
      contentType: it.contentType, kpIds: it.kpIds,
      percent: 0, positionSec: 0, durationSec: 0, studiedSeconds: 0, status: 'not_started',
      startedAt: '', lastStudiedAt: '', completedAt: '',
      sourcePlatform: ctx.sourcePlatform || DEFAULT_SOURCE, sourceBatchId: ctx.reportId || '',
      reportCount: 0, createdAt: t, updatedAt: t, createdBy: 'system', updatedBy: 'system'
    };
    db.learningContents.push(rec);
  }
  /* 进度与时长取较大值：网络乱序、重复推送都不会让已学进度倒退 */
  rec.percent = Math.max(rec.percent || 0, it.percent);
  rec.positionSec = Math.max(rec.positionSec || 0, it.positionSec);
  rec.durationSec = rec.durationSec || it.durationSec;
  rec.studiedSeconds = Math.max(rec.studiedSeconds || 0, it.studiedSeconds);
  if (it.contentTitle) rec.contentTitle = it.contentTitle;
  if (it.kpIds.length) rec.kpIds = it.kpIds;
  rec.status = it.status === 'completed' || rec.percent >= CHAPTER_COMPLETE_PERCENT ? 'completed' : it.status;
  if (n.chapter) rec.chapterId = n.chapter.id;
  rec.startedAt = rec.startedAt || it.startedAt || t;
  rec.lastStudiedAt = it.lastStudiedAt || t;
  if (rec.status === 'completed' && !rec.completedAt) rec.completedAt = it.completedAt || t;
  rec.reportCount = (rec.reportCount || 0) + 1;
  rec.sourcePlatform = ctx.sourcePlatform || rec.sourcePlatform;
  rec.sourceBatchId = ctx.reportId || rec.sourceBatchId;
  rec.updatedAt = t;
  rec.updatedBy = 'system';
  return rec;
}

/**
 * 写入一条学生-课程-章节进度汇总
 *
 * 分母优先级：学习平台同步的内容目录（learningCatalog）> 已留痕内容。
 * 完成判定优先级：显式 chapterStatus=completed / chapterProgress≥100 > 目录内容全部完成 > 已留痕内容≥2 且全部完成。
 * 单条内容学到 100% 不足以证明整章学完，因此不自动判完成、不解锁考试——避免"只看了一个视频就能报考"。
 */
function upsertProgress(db, n, ctx) {
  if (!n.chapter) return null;
  const t = iso();
  const id = `lp_${n.user.id}_${n.chapter.id}`;
  let rec = db.learningProgress.find((x) => x.id === id);
  const isNew = !rec;
  if (isNew) {
    rec = {
      id, userId: n.user.id, studentNo: n.user.studentNo || '',
      courseId: n.course.id, chapterId: n.chapter.id, chapterName: n.chapter.name,
      status: 'not_started', percent: 0, studiedSeconds: 0,
      contentTotal: 0, contentCompleted: 0,
      startedAt: '', lastStudiedAt: '', completedAt: '',
      sourcePlatform: ctx.sourcePlatform || DEFAULT_SOURCE, sourceBatchId: ctx.reportId || '',
      createdAt: t, updatedAt: t, createdBy: 'system', updatedBy: 'system'
    };
    db.learningProgress.push(rec);
  }
  const cat = db.learningCatalog.find((x) => x.courseId === n.course.id);
  const catItems = cat ? cat.contents.filter((ci) => ci.chapterId === n.chapter.id) : [];
  const contents = db.learningContents.filter((x) => x.userId === n.user.id && x.chapterId === n.chapter.id);
  const byContent = new Map(contents.map((x) => [x.contentId, x]));

  const unitTotal = catItems.length || contents.length;
  const sumPct = catItems.length
    ? catItems.reduce((s, ci) => s + ((byContent.get(ci.contentId) || {}).percent || 0), 0)
    : contents.reduce((s, x) => s + (x.percent || 0), 0);
  const completed = catItems.length
    ? catItems.filter((ci) => (byContent.get(ci.contentId) || {}).status === 'completed').length
    : contents.filter((x) => x.status === 'completed').length;
  const explicit = num(n.explicitChapterPercent, NaN);
  const explicitDone = n.chapterStatus === 'completed' || (Number.isFinite(explicit) && explicit >= CHAPTER_COMPLETE_PERCENT);

  rec.contentTotal = unitTotal;
  rec.contentCompleted = completed;
  /* 显式值取较大值（不因轻微回退撤销已完成）；聚合值直接重算，目录分母变化时能自动修正 */
  rec.percent = Number.isFinite(explicit)
    ? Math.max(rec.percent || 0, clampPct(explicit))
    : unitTotal ? Math.round((sumPct / unitTotal) * 10) / 10 : 0;
  rec.studiedSeconds = Math.max(rec.studiedSeconds || 0, contents.reduce((s, x) => s + (x.studiedSeconds || 0), 0));
  const allDone = unitTotal > 0 && completed === unitTotal;
  const chapterKnown = catItems.length > 0;
  rec.status = explicitDone || (allDone && (chapterKnown || unitTotal >= 2))
    ? 'completed'
    : rec.percent > 0 ? 'learning' : 'not_started';
  rec.startedAt = rec.startedAt || n.item.startedAt || t;
  rec.lastStudiedAt = n.item.lastStudiedAt || t;
  const justCompleted = rec.status === 'completed' && !rec.completedAt;
  if (justCompleted) rec.completedAt = n.item.completedAt || t;
  rec.sourcePlatform = ctx.sourcePlatform || rec.sourcePlatform;
  rec.sourceBatchId = ctx.reportId || rec.sourceBatchId;
  rec.updatedAt = t;
  rec.updatedBy = 'system';
  return { rec, justCompleted };
}

/** 章节完成后回写用户 completed（考试解锁依赖该字段），保持幂等 */
function markChapterCompleted(db, userId, chapterId) {
  const u = db.users.find((x) => x.id === userId);
  if (!u) return false;
  u.completed = Array.isArray(u.completed) ? u.completed : [];
  if (u.completed.includes(chapterId)) return false;
  u.completed.push(chapterId);
  u.updatedAt = iso();
  u.updatedBy = 'integration:selfstudy';
  /* 兼容 seed 中遗留的 progress 映射（学生端章节卡片读的是 user.completed） */
  if (db.progress && typeof db.progress === 'object') db.progress[userId] = u.completed.slice();
  return true;
}

/**
 * 学习平台进度上报主入口
 * @param {object} db
 * @param {object} payload 单条对象，或 { items:[...] }，或 { records:[...] }
 * @param {object} ctx { reportId, sourcePlatform }
 */
function ingestProgress(db, payload, ctx = {}) {
  const list = Array.isArray(payload && payload.items)
    ? payload.items
    : Array.isArray(payload && payload.records)
      ? payload.records
      : [payload || {}];
  const reportId = ctx.reportId || uid('lrp');
  const sourcePlatform = str((payload && payload.sourcePlatform) || ctx.sourcePlatform, 32) || DEFAULT_SOURCE;
  const out = {
    reportId, accepted: 0, skipped: [],
    chapters: [], unlockedExams: [], summaries: []
  };
  if (list.length > MAX_BATCH) {
    return { error: 'BATCH_TOO_LARGE', detail: `单次上报最多 ${MAX_BATCH} 条，本次 ${list.length} 条` };
  }
  const touched = new Map();
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      out.skipped.push({ index, reason: 'invalid_item', detail: '条目不是对象' });
      return;
    }
    const n = normalizeItem(db, raw);
    if (n.error) {
      out.skipped.push({ index, reason: n.error, detail: n.detail });
      return;
    }
    const explicit = raw.chapterProgress !== undefined ? raw.chapterProgress : raw.chapterPercent;
    n.explicitChapterPercent = explicit;
    upsertContent(db, n, { reportId, sourcePlatform });
    const up = upsertProgress(db, n, { reportId, sourcePlatform });
    out.accepted += 1;
    if (up) {
      const key = `${n.user.id}|${n.chapter.id}`;
      touched.set(key, { n, up });
      if (up.justCompleted && markChapterCompleted(db, n.user.id, n.chapter.id)) {
        out.unlockedExams.push(...examsUnlockedBy(db, n.user.id, n.chapter.id));
      }
    }
  });
  touched.forEach(({ n, up }) => {
    out.chapters.push({
      userId: n.user.id, studentNo: n.user.studentNo || '', courseId: n.course.id,
      chapterId: n.chapter.id, chapterName: n.chapter.name,
      percent: up.rec.percent, status: up.rec.status,
      contentCompleted: up.rec.contentCompleted, contentTotal: up.rec.contentTotal
    });
  });
  const seenCourse = new Set();
  touched.forEach(({ n }) => {
    const key = `${n.user.id}|${n.course.id}`;
    if (seenCourse.has(key)) return;
    seenCourse.add(key);
    out.summaries.push(courseSummary(db, n.user.id, n.course.id));
  });
  return out;
}

/** 某章节完成后，哪些已发布考试的解锁条件被满足（用于回执里告诉学习平台"可以报考了"） */
function examsUnlockedBy(db, userId, chapterId) {
  return db.exams
    .filter((e) => e.status === 'published' && e.requireChapter === chapterId)
    .map((e) => ({ examId: e.id, title: e.title, courseId: e.courseId }));
}

/**
 * 学生-课程维度进度汇总
 * coursePercent 以课程全部章节为分母（未开始的章节记 0），避免"只学一章就 100%"的误导
 */
function courseSummary(db, userId, courseId) {
  const chapters = db.chapters.filter((c) => c.courseId === courseId);
  const rows = db.learningProgress.filter((x) => x.userId === userId && x.courseId === courseId);
  const byId = new Map(rows.map((r) => [r.chapterId, r]));
  const detail = chapters
    .slice()
    .sort((a, b) => (a.order || 0) - (b.order || 0))
    .map((c) => {
      const r = byId.get(c.id);
      return {
        chapterId: c.id, chapterName: c.name, order: c.order,
        percent: r ? r.percent : 0,
        status: r ? r.status : 'not_started',
        studiedSeconds: r ? r.studiedSeconds : 0,
        contentCompleted: r ? r.contentCompleted : 0,
        contentTotal: r ? r.contentTotal : (db.learningContents.filter((x) => x.userId === userId && x.chapterId === c.id).length || 0),
        lastStudiedAt: r ? r.lastStudiedAt : ''
      };
    });
  const sum = detail.reduce((s, c) => s + c.percent, 0);
  const completedChapters = detail.filter((c) => c.status === 'completed').length;
  const learned = detail.filter((c) => c.percent > 0);
  const course = db.courses.find((c) => c.id === courseId) || {};
  return {
    userId, courseId, courseCode: course.code || '', courseName: course.name || '',
    coursePercent: chapters.length ? Math.round((sum / (chapters.length * 100)) * 1000) / 10 : 0,
    chaptersTotal: chapters.length, chaptersCompleted: completedChapters,
    chaptersStarted: learned.length,
    studiedSeconds: rows.reduce((s, r) => s + (r.studiedSeconds || 0), 0),
    lastStudiedAt: rows.reduce((m, r) => (r.lastStudiedAt > m ? r.lastStudiedAt : m), ''),
    completedAt: detail.length && completedChapters === chapters.length && chapters.length
      ? rows.reduce((m, r) => (r.completedAt > m ? r.completedAt : m), '')
      : '',
    chapters: detail
  };
}

/**
 * 查询学生学习进度与学习内容
 * @param {object} db
 * @param {object} q { userId, courseId, includeContents, includeCatalog }
 */
function queryProgress(db, q) {
  const u = db.users.find((x) => x.id === q.userId);
  if (!u) return { error: 'user_not_found', detail: `平台内无此用户（userId=${q.userId}）` };
  const courses = q.courseId
    ? db.courses.filter((c) => c.id === q.courseId)
    : db.courses.filter((c) => db.learningProgress.some((p) => p.userId === u.id && p.courseId === c.id));
  if (q.courseId && !courses.length) return { error: 'course_not_found', detail: `平台内无此课程（courseId=${q.courseId}）` };

  const out = {
    userId: u.id, studentNo: u.studentNo || '', realName: u.name,
    generatedAt: iso(),
    courses: courses.map((c) => {
      const s = courseSummary(db, u.id, c.id);
      if (q.includeContents) {
        s.contents = db.learningContents
          .filter((x) => x.userId === u.id && x.courseId === c.id)
          .sort((a, b) => (a.lastStudiedAt < b.lastStudiedAt ? 1 : -1))
          .map((x) => ({
            contentId: x.contentId, contentTitle: x.contentTitle, contentType: x.contentType,
            chapterId: x.chapterId, kpIds: x.kpIds || [],
            percent: x.percent, status: x.status, positionSec: x.positionSec,
            durationSec: x.durationSec, studiedSeconds: x.studiedSeconds,
            startedAt: x.startedAt, lastStudiedAt: x.lastStudiedAt, completedAt: x.completedAt
          }));
      }
      if (q.includeCatalog) {
        const cat = db.learningCatalog.find((x) => x.courseId === c.id);
        s.catalog = cat
          ? { title: cat.title, sourcePlatform: cat.sourcePlatform, updatedAt: cat.updatedAt, contents: cat.contents }
          : { title: '', sourcePlatform: '', updatedAt: '', contents: [] };
      }
      return s;
    })
  };
  return out;
}

module.exports = {
  normalize, ingestProgress, ingestContents, queryProgress, courseSummary,
  CHAPTER_COMPLETE_PERCENT, MAX_BATCH, CONTENT_TYPES, DEFAULT_SOURCE
};

'use strict';
/**
 * 任务出题与工坊绑定（taskgen/1.0）
 * ============================================================================
 * 三组能力，全部挂在三平台对端通道（peer-three）之上：
 *   1. 学习任务发现：GET 学习平台 /api/v1/learning/peers/tasks，本地缓存可降级
 *   2. 按任务出题：选择学习任务 → 映射课程/章节 → 复用 AI 命题引擎生成候选题
 *   3. 工坊绑定与试卷推送：出题结果绑定实训工坊（taskgen.bound）、
 *      已有试卷推送给指定工坊（paper.exported），走三平台发件箱 + 四段签名投递
 *
 * 关联关系（三张表 + 一个缓存）：
 *   taskgenJobs      出题任务：{ id, taskIds[], params, tasks[], candidates[], createdBy }
 *   taskgenBindings  绑定关系：{ bindingId, jobId, workshopId, workshopTaskId, ... } 唯一键 jobId+workshopId+workshopTaskId
 *   paperPushes      推送索引：{ paperId, workshopId, eventId } — eventId 是幂等键，重复推送不会产生新事件
 *   taskgenCache     学习任务缓存：对端不可达时降级返回（stale:true），绝不用空缓存覆盖旧数据
 *
 * 异常总原则（与三平台契约一致）：
 *   · 出站只写发件箱，投递由投递器异步完成 → 接口层永远不因对端故障而 5xx
 *   · 回源失败可降级的只降级（列表），不可降级的明确报错（出题映射）
 *   · 幂等优先：同 eventId / 同绑定键重复提交，返回原记录 + duplicated:true
 */
const crypto = require('node:crypto');

const CONTRACT_VERSION = 'taskgen/1.0';
const APP_CODE = 'exam';
const TASKS_CACHE_TTL_MS = 60_000;
const TASKS_CACHE_MAX_AGE_MS = 24 * 3600 * 1000; // 缓存超过 24h 不再作为出题依据，强制回源

/* =====================================================================
 * 1. 运行时上下文
 * ===================================================================== */
let CFG = null;
let CTX = {};
let DEPS = null; // { peerThree, genCandidates }

function init(cfg, ctx, deps) {
  CFG = cfg || {};
  CTX = ctx || {};
  DEPS = deps || {};
}

const db = () => (typeof CTX.db === 'function' ? CTX.db() : CTX.db || {});
const save = () => { if (typeof CTX.save === 'function') CTX.save(); };
const audit = (...a) => { if (typeof CTX.audit === 'function') CTX.audit(...a); };
const logLine = (m) => { if (typeof CTX.log === 'function') CTX.log(m); };
const nowIso = () => (typeof CTX.iso === 'function' ? CTX.iso() : new Date().toISOString());
const newId = (p) => (typeof CTX.uid === 'function' ? CTX.uid(p) : `${p}_${crypto.randomBytes(6).toString('hex')}`);

const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));
const num = (v, def = 0) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
const arr = (v) => (Array.isArray(v) ? v : []);

/** 业务集合（首次访问自动建） */
function coll(name, ctor) {
  const d = db();
  if (!d[name]) d[name] = typeof ctor === 'function' ? ctor() : [];
  return d[name];
}

/** 统一错误：路由层直接 fail(res, e.code, e.message, e.http) */
function err(code, http, message) {
  return { code, http, message };
}

function threeEnabled() {
  return !!(DEPS.peerThree && CFG && CFG.enabled);
}

/** 工坊通道是否具备外发条件（通道开着且配了密钥） */
function workshopChannelReady() {
  const p = DEPS.peerThree;
  if (!p) return false;
  const ch = p.channel('training');
  return !!(ch && ch.enabled && ch.secret);
}

/** 事件封套（与三平台契约的六字段封套完全一致，投递器只认这个形状） */
function envelope(eventType, eventId, data) {
  return {
    eventId,
    eventType,
    eventVersion: '1.0',
    occurredAt: nowIso(),
    sourcePlatform: APP_CODE,
    data
  };
}

/* =====================================================================
 * 2. 学习任务发现（回源 + 缓存降级）
 * ===================================================================== */

/**
 * 拉取自学平台学习任务列表。
 * 成功 → { source:'remote', stale:false, items }；同时刷新缓存。
 * 对端失败但有未过期缓存 → { source:'cache', stale:true, lastError }。
 * 对端失败且无缓存 / 缓存超龄 → { error }（503）。
 */
async function listLearningTasks(opts = {}) {
  const cacheColl = coll('taskgenCache', () => []);
  let cache = cacheColl[0];
  if (!cache) {
    cache = { tasks: [], fetchedAt: '', source: '' };
    cacheColl.push(cache);
  }

  const p = DEPS.peerThree;
  if (!threeEnabled()) throw err('THREE_DISABLED', 409, '三平台通道未启用，无法回源学习任务');
  const r = await p.callChannel('learning', 'GET', '/api/v1/learning/peers/tasks', {
    requestId: opts.requestId,
    timeoutMs: num(opts.timeoutMs, 1800)
  });

  if (r.ok && r.data && Array.isArray(r.data.items)) {
    const items = r.data.items
      .map((t) => ({
        taskId: str(t && t.taskId, 64),
        taskTitle: str(t && t.taskTitle, 200),
        courseIds: arr(t && t.courseIds).map((x) => String(x)).filter((x) => /^\d+$/.test(x)).slice(0, 20),
        totalChapters: num(t && t.totalChapters, 0),
        publishedAt: str(t && t.publishedAt, 40),
        ruleVersion: str(t && t.ruleVersion, 16) || 'v1'
      }))
      .filter((t) => t.taskId && t.courseIds.length);
    cache.tasks = items;
    cache.fetchedAt = nowIso();
    cache.source = 'remote';
    save();
    return { source: 'remote', stale: false, fetchedAt: cache.fetchedAt, contractVersion: CONTRACT_VERSION, items };
  }

  const lastError = `${r.code || 'UNKNOWN'}: ${str(r.message, 200)}`;
  const age = cache.fetchedAt ? Date.now() - new Date(cache.fetchedAt).getTime() : Infinity;
  if (cache.tasks.length && age < TASKS_CACHE_MAX_AGE_MS) {
    /* 降级：返回缓存但明确标注 stale，调用方界面必须展示「数据可能过期」 */
    logLine(`[TASKGEN] 学习任务回源失败，降级用缓存（${cache.tasks.length} 条）：${lastError}`);
    return { source: 'cache', stale: true, fetchedAt: cache.fetchedAt, lastError, contractVersion: CONTRACT_VERSION, items: cache.tasks };
  }
  throw err('LEARNING_TASKS_UNAVAILABLE', 503, `自学平台任务列表不可用且无可用缓存（${lastError}）`);
}

/** 任务 → 本平台课程的映射：courseIds(数字) ↔ 课程 learningCourseId / courseMap / 纯数字课程 id */
function courseForLearningId(digits) {
  const d = db();
  const list = arr(d.courses);
  const p = DEPS.peerThree;
  const mapped = p && typeof p.courseIdDigits === 'function' ? p.courseIdDigits(digits) : String(digits);
  return list.find((c) => {
    if (c.learningCourseId && String(c.learningCourseId) === mapped) return true;
    const cm = (CFG.courseMap || {})[c.id];
    if (cm != null && String(cm) === mapped) return true;
    if (/^\d+$/.test(String(c.id)) && String(c.id) === mapped) return true;
    return false;
  }) || null;
}

/* =====================================================================
 * 3. 按学习任务出题
 * ===================================================================== */

/**
 * 创建出题任务：taskIds[] → 学习任务缓存/回源 → courseId → 章节 → AI 命题引擎。
 * 每个任务独立产出（task 找不到课程/章节时跳过并记录原因，不拖垮整批）。
 */
async function createJob(me, body, opts = {}) {
  if (!threeEnabled()) throw err('THREE_DISABLED', 409, '三平台通道未启用');
  if (!DEPS.genCandidates || typeof DEPS.genCandidates !== 'function') {
    throw err('GENERATOR_UNAVAILABLE', 500, '命题引擎不可用（genCandidates 未注入）');
  }

  const taskIds = arr(body && body.taskIds).map((x) => str(x, 64)).filter(Boolean);
  if (!taskIds.length) throw err('VALIDATION_ERROR', 422, 'taskIds 不能为空（选择 1~10 个学习任务）');
  if (taskIds.length > 10) throw err('VALIDATION_ERROR', 422, '单次最多选择 10 个学习任务');
  if (new Set(taskIds).size !== taskIds.length) throw err('VALIDATION_ERROR', 422, 'taskIds 存在重复项');

  /* 出题参数：与既有 AI 命题接口同一套口径 */
  const count = Math.min(20, Math.max(3, num(body && body.count, 12)));
  const params = {
    count,
    typeRatio: (body && body.typeRatio) || { single: 50, multiple: 20, judge: 15, blank: 10, essay: 5 },
    difficultyRatio: (body && body.difficultyRatio) || { easy: 40, medium: 40, hard: 20 }
  };

  /* 任务来源：先回源，失败降级缓存（listLearningTasks 抛错则整单失败——出题不能建立在未知任务上） */
  const listing = await listLearningTasks({ requestId: opts.requestId });
  const byId = new Map(listing.items.map((t) => [t.taskId, t]));
  const missing = taskIds.filter((id) => !byId.has(id));
  if (missing.length) {
    throw err('TASK_NOT_FOUND', 422, `学习任务不存在或已下线：${missing.join(', ')}（来源 ${listing.source}${listing.stale ? '/缓存过期数据' : ''}）`);
  }
  const GEN_UNITS = [];

  const job = {
    id: newId('tgjob'),
    contractVersion: CONTRACT_VERSION,
    taskIds,
    params,
    tasksSource: listing.source,
    tasksStale: !!listing.stale,
    tasks: [],
    candidates: [],
    status: 'done',
    createdAt: nowIso(),
    createdBy: (me && me.id) || '',
    createdByName: (me && me.name) || ''
  };

  for (const taskId of taskIds) {
    const task = byId.get(taskId);
    const section = { taskId, taskTitle: task.taskTitle, courseIds: task.courseIds, chapters: [], candidateCount: 0, status: 'generated', reason: '' };
    job.tasks.push(section);
    const courseIds = task.courseIds.map((digits) => ({ digits, course: courseForLearningId(digits) }));
    const unmapped = courseIds.filter((x) => !x.course);
    if (unmapped.length === courseIds.length) {
      /* 整个任务都映射不到课程：跳过（YJ_THREE_COURSE_MAP 未配置是最常见原因） */
      section.status = 'skipped';
      section.reason = `课程号 ${task.courseIds.join('/')} 未映射到本平台课程（检查 course.learningCourseId 或 YJ_THREE_COURSE_MAP）`;
      continue;
    }
    const d = db();
    for (const { digits, course } of courseIds) {
      if (!course) {
        section.chapters.push({ courseLearningId: digits, status: 'skipped', reason: '课程未映射' });
        continue;
      }
      const chapters = arr(d.chapters).filter((c) => c.courseId === course.id);
      if (!chapters.length) {
        section.chapters.push({ courseId: course.id, courseName: course.name, status: 'skipped', reason: '课程下无章节' });
        continue;
      }
      for (const ch of chapters) {
        const kps = arr(ch.kps);
        if (!kps.length) {
          section.chapters.push({ chapterId: ch.id, chapterName: ch.name, status: 'skipped', reason: '章节无知识点' });
          continue;
        }
        section.chapters.push({ chapterId: ch.id, chapterName: ch.name, status: 'pending', candidateCount: 0 });
        GEN_UNITS.push({ section, chapter: ch, kps, taskId, course });
      }
    }
  }

  if (!GEN_UNITS.length) {
    const reasons = job.tasks.map((t) => `${t.taskId}: ${t.reason || '无可用章节'}`).join('；');
    throw err('NO_CANDIDATES', 422, `所选任务均未产出候选题（${reasons}）`);
  }

  /* 数量口径：count 是**本任务总量**，不是单章数量 —— 按生成单元（章）分摊配额，超出时按任务轮转裁剪，
   * 保证多任务时每个任务的候选题都保留（不能让第一个章节把配额吃光）。 */
  const perChapter = Math.max(1, Math.min(params.count, Math.ceil(params.count / GEN_UNITS.length)));
  for (const u of GEN_UNITS) {
    const cands = DEPS.genCandidates(u.chapter, u.kps, { ...params, count: perChapter }).map((c) => ({
      ...c,
      id: `${job.id}_${u.chapter.id}_${c.id}`,
      taskId: u.taskId,
      courseId: u.course.id,
      chapterId: u.chapter.id,
      origin: 'taskgen'
    }));
    job.candidates.push(...cands);
    const chEntry = u.section.chapters.find((x) => x.chapterId === u.chapter.id);
    if (chEntry) {
      chEntry.status = 'generated';
      chEntry.candidateCount = cands.length;
    }
  }

  if (job.candidates.length > params.count) {
    const groups = new Map();
    job.candidates.forEach((c) => {
      if (!groups.has(c.taskId)) groups.set(c.taskId, []);
      groups.get(c.taskId).push(c);
    });
    const lists = [...groups.values()];
    const out = [];
    for (let i = 0; out.length < params.count && lists.some((l) => i < l.length); i += 1) {
      for (const l of lists) if (i < l.length && out.length < params.count) out.push(l[i]);
    }
    job.candidates = out;
  }

  for (const t of job.tasks) {
    if (t.status !== 'generated') continue;
    t.candidateCount = job.candidates.filter((c) => c.taskId === t.taskId).length;
    if (!t.candidateCount) {
      t.status = 'skipped';
      t.reason = '未产出任何候选题';
    }
  }

  if (!job.candidates.length) {
    const reasons = job.tasks.map((t) => `${t.taskId}: ${t.reason || '无候选题'}`).join('；');
    throw err('NO_CANDIDATES', 422, `所选任务均未产出候选题（${reasons}）`);
  }

  coll('taskgenJobs').unshift(job);
  audit('任务出题', (me && me.role) || 'system', '按学习任务生成题目', job.id,
    `任务 ${taskIds.join(',')} → ${job.candidates.length} 题（来源 ${listing.source}）`);
  save();
  return jobSummary(job);
}

function jobSummary(job) {
  return {
    jobId: job.id,
    status: job.status,
    taskIds: job.taskIds,
    tasks: job.tasks,
    params: job.params,
    tasksSource: job.tasksSource,
    tasksStale: job.tasksStale,
    candidateCount: job.candidates.length,
    approvedCount: job.candidates.filter((c) => c.review === 'approved').length,
    bindings: coll('taskgenBindings').filter((b) => b.jobId === job.id)
      .map((b) => ({ bindingId: b.bindingId, workshopId: b.workshopId, workshopTaskId: b.workshopTaskId })),
    createdAt: job.createdAt,
    createdBy: job.createdByName
  };
}

function getJob(jobId) {
  const job = coll('taskgenJobs').find((j) => j.id === String(jobId || ''));
  if (!job) throw err('NOT_FOUND', 404, `出题任务 ${jobId} 不存在`);
  return { ...jobSummary(job), candidates: job.candidates };
}

function listJobs() {
  return coll('taskgenJobs').map(jobSummary);
}

/* =====================================================================
 * 4. 出题结果绑定实训工坊（taskgen.bound）
 * ===================================================================== */

/**
 * 把出题任务（候选题集合）绑定到指定工坊。
 * 幂等键：jobId + workshopId + workshopTaskId；重复绑定返回原记录 + duplicated:true。
 * notify!==false 时向工坊通道发 taskgen.bound（只写发件箱，投递异步）。
 */
function bindJob(me, jobId, body) {
  if (!threeEnabled()) throw err('THREE_DISABLED', 409, '三平台通道未启用');
  const job = coll('taskgenJobs').find((j) => j.id === String(jobId || ''));
  if (!job) throw err('NOT_FOUND', 404, `出题任务 ${jobId} 不存在`);
  if (!job.candidates.length) throw err('JOB_EMPTY', 409, `出题任务 ${jobId} 没有候选题，无可绑定内容`);

  const workshopId = str(body && body.workshopId, 64);
  if (!workshopId) throw err('VALIDATION_ERROR', 422, 'workshopId 必填（工坊在实训平台的唯一标识）');
  const workshopTaskId = str(body && body.workshopTaskId, 64);
  const note = str(body && body.note, 300);
  const notify = (body && body.notify) !== false;

  const bindings = coll('taskgenBindings');
  const key = `${job.id}__${workshopId}__${workshopTaskId}`;
  const dup = bindings.find((b) => b.key === key);
  if (dup) {
    return {
      duplicated: true,
      binding: publicBinding(dup),
      notifyEnqueued: dup.notifyEventId ? 1 : 0,
      notifyEventId: dup.notifyEventId || ''
    };
  }

  /* 绑定关系一旦建立就快照任务内容摘要：后续任务被改也不影响工坊看到的绑定口径 */
  const binding = {
    bindingId: newId('tgb'),
    key,
    jobId: job.id,
    workshopId,
    workshopTaskId,
    note,
    taskIds: job.taskIds.slice(),
    candidateCount: job.candidates.length,
    chapterIds: [...new Set(job.candidates.map((c) => c.chapterId))],
    courseIds: [...new Set(job.candidates.map((c) => c.courseId))],
    status: 'active',
    createdBy: (me && me.id) || '',
    createdByName: (me && me.name) || '',
    createdAt: nowIso()
  };
  bindings.unshift(binding);

  let notifyEventId = '';
  let notifyEnqueued = 0;
  if (notify) {
    if (!workshopChannelReady()) {
      /* 通道未就绪：绑定生效但通知暂缓（重复绑定可用 notify=true 重发） */
      binding.notifyPending = true;
      logLine(`[TASKGEN] 绑定 ${binding.bindingId} 已建立，工坊通道未就绪，通知暂缓`);
    } else {
      const eventId = `evt_tgbind_${job.id}__${workshopId}${workshopTaskId ? `__${workshopTaskId}` : ''}`;
      const payload = envelope('taskgen.bound', eventId, {
        bindingId: binding.bindingId,
        jobId: job.id,
        workshopId,
        workshopTaskId,
        taskIds: binding.taskIds,
        chapterIds: binding.chapterIds,
        courseIds: binding.courseIds,
        candidateCount: binding.candidateCount,
        params: job.params,
        note,
        boundAt: binding.createdAt,
        boundBy: binding.createdByName,
        ruleVersion: 'v1'
      });
      const r = DEPS.peerThree.enqueueOutbox({
        eventType: 'taskgen.bound',
        eventId,
        refType: 'taskgen_binding',
        refId: binding.bindingId,
        payload
      });
      if (r.ok) {
        notifyEventId = eventId;
        notifyEnqueued = r.enqueued;
        binding.notifyEventId = eventId;
        binding.notifyPending = r.enqueued === 0; // duplicated=true 时同样算已通知
      } else {
        binding.notifyPending = true;
        binding.notifyError = r.message;
      }
    }
  }

  audit('任务出题', (me && me.role) || 'system', '出题结果绑定工坊', binding.bindingId,
    `job=${job.id} workshop=${workshopId}${workshopTaskId ? ` task=${workshopTaskId}` : ''}${notifyEnqueued ? ` 通知=${notifyEventId}` : '（通知未发出）'}`);
  save();
  return { duplicated: false, binding: publicBinding(binding), notifyEnqueued, notifyEventId };
}

function publicBinding(b) {
  return {
    bindingId: b.bindingId,
    jobId: b.jobId,
    workshopId: b.workshopId,
    workshopTaskId: b.workshopTaskId,
    note: b.note,
    taskIds: b.taskIds,
    candidateCount: b.candidateCount,
    chapterIds: b.chapterIds,
    courseIds: b.courseIds,
    status: b.status,
    notifyEventId: b.notifyEventId || '',
    notifyPending: !!b.notifyPending,
    notifyError: b.notifyError || '',
    createdAt: b.createdAt,
    createdBy: b.createdByName
  };
}

function listBindings() {
  return coll('taskgenBindings').map(publicBinding);
}

/* =====================================================================
 * 5. 试卷推送给指定工坊（paper.exported）
 * ===================================================================== */

/**
 * 把已有试卷推送给一个或多个工坊。
 * 幂等键：evt_paper_{paperId}__{workshopId} —— 同卷同坊重复推送不产生新事件。
 * 答案/解析默认不外发（includeAnswers=true 才带，且要有 outbox:manage 权限，路由层控制）。
 */
function pushPaper(me, body) {
  if (!threeEnabled()) throw err('THREE_DISABLED', 409, '三平台通道未启用');
  const paperId = str(body && body.paperId, 64);
  if (!paperId) throw err('VALIDATION_ERROR', 422, 'paperId 必填');
  const workshopIds = arr(body && body.workshopIds).map((x) => str(x, 64)).filter(Boolean);
  if (!workshopIds.length) throw err('VALIDATION_ERROR', 422, 'workshopIds 不能为空（至少指定一个工坊）');
  if (new Set(workshopIds).size !== workshopIds.length) throw err('VALIDATION_ERROR', 422, 'workshopIds 存在重复项');
  if (workshopIds.length > 20) throw err('VALIDATION_ERROR', 422, '单次最多推送 20 个工坊');
  const includeAnswers = (body && body.includeAnswers) === true;
  const note = str(body && body.note, 300);

  const d = db();
  const paper = arr(d.papers).find((x) => x.id === paperId);
  if (!paper) throw err('NOT_FOUND', 404, `试卷 ${paperId} 不存在`);
  if (paper.status && paper.status !== 'published') {
    throw err('PAPER_NOT_PUBLISHED', 409, `试卷 ${paperId} 状态为 ${paper.status}，仅 published 试卷可外发`);
  }

  /* 组卷题目内容：按 items 顺序取题干与选项；答案/解析按开关决定 */
  const questions = arr(d.questions);
  const items = arr(paper.items).map((it, idx) => {
    const q = questions.find((x) => x.id === (it && it.qid)) || {};
    const base = {
      order: idx + 1,
      qid: q.id || str(it && it.qid, 64),
      type: q.type || '',
      group: str(it && it.group, 32),
      score: num(it && it.score, num(q.score, 0)),
      stem: str(q.stem, 2000),
      options: arr(q.options).map((o) => ({ id: o.id, content: str(o.content, 1000) })),
      kp: arr(q.kp).map((k) => str(k, 64))
    };
    if (includeAnswers) {
      base.answer = q.answer === undefined ? null : q.answer;
      base.analysis = str(q.analysis, 2000);
    }
    return base;
  });

  const typeDist = items.reduce((m, it) => { m[it.type || 'unknown'] = (m[it.type || 'unknown'] || 0) + 1; return m; }, {});
  const sharedBase = {
    paperId: paper.id,
    title: str(paper.title, 200),
    courseId: str(paper.courseId, 64),
    paperDesc: str(paper.paperDesc, 500),
    totalScore: num(paper.totalScore, items.reduce((n, it) => n + it.score, 0)),
    passRate: num(paper.passRate, 0),
    duration: num(paper.duration, 0),
    questionCount: items.length,
    typeDist,
    includeAnswers,
    note,
    pushedBy: (me && me.name) || '',
    pushedAt: nowIso(),
    ruleVersion: 'v1'
  };

  const outbox = coll('threeOutbox');
  const pushes = coll('paperPushes');
  const results = workshopIds.map((workshopId) => {
    const eventId = `evt_paper_${paper.id}__${workshopId}`;
    const exist = outbox.find((x) => x.eventId === eventId);
    if (exist) {
      /* 幂等：同卷同坊已有在途/已确认事件，直接返回原事件位置，不再入队 */
      return { workshopId, eventId, enqueued: 0, duplicated: true, status: exist.status, receiptStatus: exist.receiptStatus };
    }
    const payload = envelope('paper.exported', eventId, { ...sharedBase, workshopId, items });
    const r = DEPS.peerThree.enqueueOutbox({
      eventType: 'paper.exported',
      eventId,
      refType: 'paper',
      refId: paper.id,
      payload,
      meta: { taskId: workshopId }
    });
    if (!r.ok) {
      return { workshopId, eventId, enqueued: 0, error: r.code, message: r.message };
    }
    pushes.unshift({ id: newId('pp'), paperId: paper.id, workshopId, eventId, includeAnswers, createdBy: (me && me.id) || '', createdAt: nowIso() });
    return { workshopId, eventId, enqueued: 1, duplicated: false };
  });

  const okCount = results.filter((r) => r.enqueued || r.duplicated).length;
  const newCount = results.filter((r) => r.enqueued).length;
  const dupCount = results.filter((r) => r.duplicated).length;
  audit('任务出题', (me && me.role) || 'system', '试卷推送工坊', paper.id,
    `→ ${workshopIds.join(',')}（新入队 ${newCount} / 幂等命中 ${dupCount}）`);
  save();
  return {
    paperId: paper.id,
    title: sharedBase.title,
    totalScore: sharedBase.totalScore,
    questionCount: items.length,
    includeAnswers,
    workshopChannelReady: workshopChannelReady(),
    enqueued: newCount,
    duplicated: dupCount,
    results
  };
}

function listPaperPushes() {
  return coll('paperPushes').map((p) => ({
    id: p.id, paperId: p.paperId, workshopId: p.workshopId, eventId: p.eventId,
    includeAnswers: !!p.includeAnswers, createdAt: p.createdAt, createdBy: p.createdBy
  }));
}

/* =====================================================================
 * 6. 状态汇总
 * ===================================================================== */
function status() {
  const jobs = coll('taskgenJobs');
  const bindings = coll('taskgenBindings');
  const outbox = coll('threeOutbox');
  const cache = coll('taskgenCache')[0];
  return {
    contractVersion: CONTRACT_VERSION,
    threeEnabled: threeEnabled(),
    workshopChannelReady: workshopChannelReady(),
    tasksCache: cache ? { fetchedAt: cache.fetchedAt, count: cache.tasks.length, source: cache.source } : null,
    jobs: { total: jobs.length, candidates: jobs.reduce((n, j) => n + j.candidates.length, 0) },
    bindings: { total: bindings.length, notifyPending: bindings.filter((b) => b.notifyPending).length },
    paperPushes: coll('paperPushes').length,
    outbox: {
      paperEvents: outbox.filter((x) => x.eventType === 'paper.exported').length,
      boundEvents: outbox.filter((x) => x.eventType === 'taskgen.bound').length,
      pending: outbox.filter((x) => x.status === 0).length,
      dead: outbox.filter((x) => x.status === 2).length
    }
  };
}

module.exports = {
  CONTRACT_VERSION,
  init,
  listLearningTasks, createJob, getJob, listJobs,
  bindJob, listBindings,
  pushPaper, listPaperPushes,
  status, courseForLearningId
};

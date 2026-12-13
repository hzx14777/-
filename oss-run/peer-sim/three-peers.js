#!/usr/bin/env node
'use strict';
/**
 * 三平台联调实体（learning / training）· 契约 three-platform/1.0
 * ============================================================================
 * 用途：在没有真实自学平台与实训平台的环境下，按契约把「学习进度推送 / 绑定推送 /
 * 成绩接收」三条链路跑通，并支持注入故障（断网、5xx、网关兜底页 HTML、4xx）用于验收。
 *
 * 独立运行：
 *   node three-peers.js
 *   默认 learning 18111、training 18121，EXAM_BASE=http://127.0.0.1:18990
 *
 * 作为模块使用（验收脚本）：
 *   const { startPeers } = require('./three-peers');
 *   const p = await startPeers({ examBase, learningSecret, trainingSecret, learningPort, trainingPort });
 *   ... p.learning.state() / p.learning.setProgress() / p.training.setMode('html') ...
 *   await p.close();
 *
 * 故障注入（mode）：ok | down（销毁连接）| 500 | html（200 + HTML，模拟网关兜底页）| 404 | timeout
 */
const http = require('node:http');
const crypto = require('node:crypto');

const CONTRACT = 'three-platform/1.0';

const sha256 = (buf) => crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');
function sign(appCode, requestId, timestamp, rawBody, secret) {
  const canonical = [appCode, requestId, String(timestamp), sha256(rawBody)].join('\n');
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}
function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : String(body);
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}
const okBody = (data) => ({ code: 'OK', message: 'success', data });
const errBody = (code, message) => ({ code, message, data: null });
function readRaw(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let json = {};
      try { json = raw ? JSON.parse(raw) : {}; } catch { json = null; }
      resolve({ raw, json });
    });
  });
}

/* ---------------- 出站：向 exam 推事件 ---------------- */
function makeOutbound(ctx) {
  /** @returns {Promise<{status:number, body:any, requestId:string, signature:string}>} */
  return function postToExam(source, eventType, data, opts = {}) {
    const requestId = opts.requestId || `req_${crypto.randomBytes(8).toString('hex')}`;
    const eventId = opts.eventId || `evt_${source}_${crypto.randomBytes(6).toString('hex')}`;
    const envelope = {
      eventId,
      eventType,
      eventVersion: opts.eventVersion || '1.0',
      occurredAt: new Date().toISOString(),
      sourcePlatform: opts.sourcePlatform || source,
      data
    };
    /* tamper 用于验证「签名与原始字节绑定」：签名算完之后再改 body */
    let raw = JSON.stringify(envelope);
    const ts = Math.floor(Date.now() / 1000) + (opts.timestampSkewSec || 0);
    const secret = opts.secret || ctx.secrets[source];
    const signature = sign(source, requestId, ts, Buffer.from(raw, 'utf8'), secret);
    if (opts.tamper) raw = raw.replace('"score"', '"score" ');

    return new Promise((resolve) => {
      const url = new URL(`${ctx.examBase}/api/v1/exam/peers/${opts.pathSource || source}/events`);
      const rq = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          'X-App-Code': opts.appCode || source,
          'X-Request-Id': requestId,
          'X-Timestamp': String(ts),
          'X-Internal-Sign': signature
        },
        timeout: 5000
      }, (rs) => {
        let body = '';
        rs.setEncoding('utf8');
        rs.on('data', (c) => (body += c));
        rs.on('end', () => {
          let parsed = body;
          try { parsed = JSON.parse(body); } catch { /* 保留原文 */ }
          resolve({ status: rs.statusCode, body: parsed, requestId, signature, eventId, payload: envelope });
        });
      });
      rq.on('timeout', () => rq.destroy());
      rq.on('error', (e) => resolve({ status: 0, body: null, error: e.message, requestId, signature, eventId }));
      rq.write(raw);
      rq.end();
    });
  };
}

/* ---------------- 自学平台 ---------------- */
function createLearning(ctx) {
  const state = {
    mode: 'ok',
    threshold: 80,
    seq: 0,
    progress: {
      u_stu1: {
        course_2: { progress: 85, completedChapters: 4, totalChapters: 5, completedAt: null },
        course_3: { progress: 60, completedChapters: 3, totalChapters: 5, completedAt: null }
      },
      u_stu2: { course_2: { progress: 100, completedChapters: 5, totalChapters: 5, completedAt: '2026-11-05T09:00:00Z' } }
    },
    outbox: [],
    receipts: [],
    inboundAuthFails: 0,
    lastInboundHeaders: null,
    /* B5：登录态 uid ↔ 本地演示 uid 别名（生产由权威清单双人核对后登记） */
    identityAliases: { '2023011': 'u_stu1', '2023012': 'u_stu2', '2023013': 'u_stu3', '10000': 'u_stu1', 'usr_10000': 'u_stu1' },
    lastCompletionUserId: '',
    /* 学习任务主数据（taskgen /tasks 的数据源）：courseIds 用学习平台数字课程号 */
    tasks: [
      { taskId: 'ltask_201', taskTitle: 'Python 数据分析基础（自学任务）', courseIds: ['2'], totalChapters: 5, publishedAt: '2026-11-01T00:00:00Z', ruleVersion: 'v1' },
      { taskId: 'ltask_202', taskTitle: '数据警务研判（自学任务）', courseIds: ['3'], totalChapters: 5, publishedAt: '2026-11-01T00:00:00Z', ruleVersion: 'v1' },
      { taskId: 'ltask_203', taskTitle: '网络安全专题（自学任务）', courseIds: ['4'], totalChapters: 4, publishedAt: '2026-11-01T00:00:00Z', ruleVersion: 'v1' }
    ]
  };
  const post = makeOutbound(ctx);

  const getProgress = (uid, cid) => {
    const user = state.progress[uid] || (state.progress[uid] = {});
    return user[`course_${cid}`] || (user[`course_${cid}`] = { progress: 0, completedChapters: 0, totalChapters: 5, completedAt: null });
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname.replace(/\/$/, '');
    const method = req.method;

    /* ---- 管理端点（仅联调） ---- */
    if (p === '/admin/state' && method === 'GET') return send(res, 200, { mode: state.mode, progress: state.progress, outbox: state.outbox, receipts: state.receipts, inboundAuthFails: state.inboundAuthFails, lastCompletionUserId: state.lastCompletionUserId, identityAliases: state.identityAliases });
    if (p === '/admin/mode' && method === 'POST') {
      const b = await readRaw(req);
      state.mode = String((b.json && b.json.mode) || 'ok');
      return send(res, 200, { mode: state.mode });
    }
    if (p === '/admin/progress' && method === 'POST') {
      const b = await readRaw(req);
      const { userId = 'u_stu1', courseId = 2, progress = 0, push = true } = b.json || {};
      const item = getProgress(userId, courseId);
      item.progress = Number(progress);
      if (item.progress >= 100) item.completedAt = item.completedAt || new Date().toISOString();
      /* 事件一律先落本地发件箱（模拟对端真实行为），push=false 时只落不发，用于验证补拉自愈 */
      const type = item.progress >= 100 ? 'course.completed' : 'course.progress.updated';
      const ev = {
        eventId: `evt_l_${(state.seq += 1)}_${Date.now()}`,
        seq: state.outbox.length + 1,
        eventType: type,
        eventVersion: '1.0',
        occurredAt: new Date().toISOString(),
        sourcePlatform: 'learning',
        data: {
          userId, courseId: `course_${courseId}`, courseTitle: '演示课程',
          progress: item.progress, completed: item.progress >= 100,
          completedChapters: item.completedChapters, totalChapters: item.totalChapters,
          completedAt: item.completedAt, ruleVersion: 'v1'
        }
      };
      state.outbox.push(ev);
      const pushed = push ? await post('learning', type, ev.data, { eventId: ev.eventId }) : null;
      return send(res, 200, { progress: item, pushed, queued: true, queuedEventId: ev.eventId });
    }
    if (p === '/admin/emit' && method === 'POST') {
      const b = await readRaw(req);
      const o = b.json || {};
      const r = await post('learning', o.eventType || 'course.progress.updated', o.data || {}, o);
      return send(res, 200, r);
    }
    if (p === '/admin/ltask' && method === 'POST') {
      const b = await readRaw(req);
      const o = b.json || {};
      const t = { taskId: o.taskId, taskTitle: o.taskTitle || '学习任务', courseIds: (o.courseIds || ['2']).map(String), totalChapters: Number(o.totalChapters) || 5, publishedAt: new Date().toISOString(), ruleVersion: 'v1' };
      const idx = state.tasks.findIndex((x) => x.taskId === t.taskId);
      if (idx >= 0) state.tasks[idx] = t; else state.tasks.push(t);
      return send(res, 200, { task: t });
    }

    /* ---- 契约端点 ---- */
    if (p === '/api/v1/learning/peers' && method === 'GET') {
      return send(res, 200, okBody({
        platformCode: 'learning', contractVersion: CONTRACT,
        events: { publishes: [{ eventType: 'course.progress.updated', eventVersion: '1.0' }, { eventType: 'course.completed', eventVersion: '1.0' }], consumes: [] },
        paths: { completion: 'GET /api/v1/learning/peers/exam/students/{userId}/completion/{courseId}', events: 'POST /api/v1/learning/peers/exam/events' }
      }));
    }
    if (p === '/api/v1/learning/peers/exam/handshake' && method === 'GET') {
      return send(res, 200, okBody({
        appCodeMatched: true, peerEnabled: true, authMode: 'auto', registeredAppCode: 'exam', contractVersion: CONTRACT,
        /* B5：身份段列出两种写法与别名表，供考试平台核对登录态口径 */
        identity: { user_prefix: 'usr_', accepts: ['usr_<数字>', '<数字>'], aliases: state.identityAliases, recommended: '登录态返回的 usr_<数字>' }
      }));
    }
    /* 学习任务列表（taskgen 回源）：签名校验 + 故障注入与 completion 同一套 mode */
    if (p === '/api/v1/learning/peers/tasks' && method === 'GET') {
      if (state.mode === 'down') return req.socket.destroy();
      if (state.mode === 'timeout') return;
      if (state.mode === '500') return send(res, 500, errBody('INTERNAL_ERROR', '模拟对端 500'));
      if (state.mode === 'html') return send(res, 200, '<html><body>gateway fallback</body></html>', 'text/html; charset=utf-8');
      const h = req.headers;
      const expect = sign('exam', h['x-request-id'] || '', Number(h['x-timestamp'] || 0), Buffer.alloc(0), ctx.secrets.examToLearning);
      if (!safeEqual(String(h['x-internal-sign'] || '').toLowerCase(), expect)) {
        state.inboundAuthFails += 1;
        return send(res, 401, errBody('AUTH_REQUIRED', '签名不符'));
      }
      return send(res, 200, okBody({ items: state.tasks }));
    }
    let m = p.match(/^\/api\/v1\/learning\/peers\/exam\/students\/([^/]+)\/completion\/(\d+)$/);
    if (m && method === 'GET') {
      if (state.mode === 'down') return req.socket.destroy();
      if (state.mode === 'timeout') { /* 不响应，等调用方超时 */ return; }
      if (state.mode === '500') return send(res, 500, errBody('INTERNAL_ERROR', '模拟对端 500'));
      if (state.mode === 'html') return send(res, 200, '<html><body>gateway fallback</body></html>', 'text/html; charset=utf-8');
      /* B2 §3.3 / 附录 B：404 两类与 401 的可区分故障注入 */
      if (state.mode === '404_student') return send(res, 404, errBody('STUDENT_NOT_FOUND', '该学员在自学平台无账号'));
      if (state.mode === '404_record') return send(res, 404, errBody('RECORD_NOT_FOUND', '有账号但无该课程学习记录'));
      if (state.mode === '401') return send(res, 401, errBody('AUTH_REQUIRED', '模拟密钥/时钟错误'));
      const rawUid = decodeURIComponent(m[1]);
      state.lastCompletionUserId = rawUid;
      const uid = state.identityAliases[rawUid] || rawUid;
      const cid = m[2];
      const item = getProgress(uid, cid);
      const unlocked = Number(item.progress) >= state.threshold;
      return send(res, 200, okBody({
        userId: uid, courseId: `course_${cid}`, progress: Number(item.progress),
        unlockThreshold: state.threshold, unlocked, completed: !!item.completedAt,
        completedChapters: item.completedChapters, totalChapters: item.totalChapters,
        completedAt: item.completedAt, recordId: `lr_${uid}_${cid}`, ruleVersion: 'v1',
        reason: unlocked ? '' : 'progress_insufficient'
      }));
    }
    if (p === '/api/v1/learning/peers/exam/receipts' && method === 'POST') {
      const { raw, json } = await readRaw(req);
      const h = req.headers;
      const expect = sign('exam', h['x-request-id'] || '', Number(h['x-timestamp'] || 0), Buffer.from(raw, 'utf8'), ctx.secrets.examToLearning);
      if (!safeEqual(String(h['x-internal-sign'] || '').toLowerCase(), expect)) {
        state.inboundAuthFails += 1;
        return send(res, 401, errBody('AUTH_REQUIRED', '签名不符'));
      }
      state.receipts.push(json);
      return send(res, 202, okBody({ eventId: json && json.eventId, status: 'accepted' }));
    }
    if (p === '/api/v1/learning/peers/exam/pull' && method === 'GET') {
      const after = Number(url.searchParams.get('afterId') || 0);
      const items = state.outbox.filter((x) => Number(x.seq) > after);
      return send(res, 200, okBody({ items, nextAfterId: items.length ? items[items.length - 1].seq : after, hasMore: false }));
    }
    return send(res, 404, errBody('NOT_FOUND', `learning 未登记路径 ${p}`));
  });

  return {
    server, state,
    setMode: (m) => { state.mode = m; },
    setProgress: (userId, courseId, progress) => {
      const item = getProgress(userId, courseId);
      item.progress = Number(progress);
      if (item.progress >= 100) item.completedAt = item.completedAt || new Date().toISOString();
      return item;
    },
    emit: (eventType, data, opts) => post('learning', eventType, data, opts),
    post
  };
}

/* ---------------- 实训平台 ---------------- */
function createTraining(ctx) {
  const state = {
    mode: 'ok',
    events: [],
    duplicates: 0,
    inboundAuthFails: 0,
    receipts: [],
    /* taskgen 接收侧：试卷推送与出题绑定通知 */
    papers: [],
    taskgenBindings: [],
    tasks: [
      { taskId: 'task_1001', taskTitle: '数据警务综合实训', requirements: [{ courseId: 2, examId: 2 }], publishedAt: '2026-11-01T00:00:00Z', ruleVersion: 'v1' },
      { taskId: 'task_1002', taskTitle: '网络安全攻防实训', requirements: [{ courseId: 3, examId: 3 }], publishedAt: '2026-11-01T00:00:00Z', ruleVersion: 'v1' }
    ]
  };
  const post = makeOutbound(ctx);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname.replace(/\/$/, '');
    const method = req.method;

    if (p === '/admin/state' && method === 'GET') return send(res, 200, { mode: state.mode, events: state.events, duplicates: state.duplicates, inboundAuthFails: state.inboundAuthFails, receipts: state.receipts, tasks: state.tasks, papers: state.papers, taskgenBindings: state.taskgenBindings });
    if (p === '/admin/mode' && method === 'POST') {
      const b = await readRaw(req);
      state.mode = String((b.json && b.json.mode) || 'ok');
      return send(res, 200, { mode: state.mode });
    }
    if (p === '/admin/task' && method === 'POST') {
      const b = await readRaw(req);
      const o = b.json || {};
      const type = o.update ? 'training.task.updated' : 'training.task.published';
      const data = { taskId: o.taskId, taskTitle: o.taskTitle || '实训任务', requirements: o.requirements || [], publishedAt: new Date().toISOString(), ruleVersion: 'v1' };
      const idx = state.tasks.findIndex((t) => t.taskId === o.taskId);
      if (idx >= 0) state.tasks[idx] = data; else state.tasks.push(data);
      const r = await post('training', type, data, o);
      return send(res, 200, r);
    }
    if (p === '/admin/receipt' && method === 'POST') {
      const b = await readRaw(req);
      const o = b.json || {};
      const r = await postReceipt(o.eventId, o.status || 'accepted', o.reason || '');
      return send(res, 200, r);
    }

    if (p === '/api/v1/training/peers' && method === 'GET') {
      return send(res, 200, okBody({
        platformCode: 'training', contractVersion: CONTRACT,
        events: { publishes: [{ eventType: 'training.task.published', eventVersion: '1.0' }, { eventType: 'training.task.updated', eventVersion: '1.0' }], consumes: [{ eventType: 'exam.result.published', eventVersion: '1.0' }] }
      }));
    }
    if (p === '/api/v1/training/peers/exam/handshake' && method === 'GET') {
      return send(res, 200, okBody({ appCodeMatched: true, peerEnabled: true, authMode: 'auto', registeredAppCode: 'exam', contractVersion: CONTRACT }));
    }
    /* taskgen：试卷推送接收（paper.exported）——幂等键 eventId */
    if (p === '/api/v1/training/peers/papers' && method === 'POST') {
      const { raw, json } = await readRaw(req);
      if (state.mode === 'down') return req.socket.destroy();
      if (state.mode === 'timeout') return;
      if (state.mode === '500') return send(res, 500, errBody('INTERNAL_ERROR', '模拟对端 500'));
      if (state.mode === 'html') return send(res, 200, '<html><body>gateway fallback</body></html>', 'text/html; charset=utf-8');
      const h = req.headers;
      const expect = sign('exam', h['x-request-id'] || '', Number(h['x-timestamp'] || 0), Buffer.from(raw, 'utf8'), ctx.secrets.examToTraining);
      if (!safeEqual(String(h['x-internal-sign'] || '').toLowerCase(), expect)) {
        state.inboundAuthFails += 1;
        return send(res, 401, errBody('AUTH_REQUIRED', '签名不符'));
      }
      const ev = json || {};
      const data = ev.data || {};
      if (state.papers.some((x) => x.eventId === ev.eventId)) {
        state.duplicates += 1;
        return send(res, 200, okBody({ eventId: ev.eventId, duplicated: true, paperId: data.paperId }));
      }
      state.papers.push({ eventId: ev.eventId, paperId: data.paperId, title: data.title, workshopId: data.workshopId, questionCount: data.questionCount, includeAnswers: !!data.includeAnswers, requestId: h['x-request-id'], receivedAt: new Date().toISOString() });
      if (ctx.autoReceipt) setTimeout(() => postReceipt(ev.eventId, 'accepted', '').catch(() => {}), 50);
      return send(res, 200, okBody({ eventId: ev.eventId, duplicated: false, paperId: data.paperId, received: true }));
    }
    /* taskgen：出题绑定通知接收（taskgen.bound） */
    if (p === '/api/v1/training/peers/taskgen/bindings' && method === 'POST') {
      const { raw, json } = await readRaw(req);
      if (state.mode === 'down') return req.socket.destroy();
      if (state.mode === '500') return send(res, 500, errBody('INTERNAL_ERROR', '模拟对端 500'));
      const h = req.headers;
      const expect = sign('exam', h['x-request-id'] || '', Number(h['x-timestamp'] || 0), Buffer.from(raw, 'utf8'), ctx.secrets.examToTraining);
      if (!safeEqual(String(h['x-internal-sign'] || '').toLowerCase(), expect)) {
        state.inboundAuthFails += 1;
        return send(res, 401, errBody('AUTH_REQUIRED', '签名不符'));
      }
      const ev = json || {};
      const data = ev.data || {};
      if (state.taskgenBindings.some((x) => x.eventId === ev.eventId)) {
        state.duplicates += 1;
        return send(res, 200, okBody({ eventId: ev.eventId, duplicated: true }));
      }
      state.taskgenBindings.push({ eventId: ev.eventId, bindingId: data.bindingId, jobId: data.jobId, workshopId: data.workshopId, workshopTaskId: data.workshopTaskId, candidateCount: data.candidateCount, receivedAt: new Date().toISOString() });
      if (ctx.autoReceipt) setTimeout(() => postReceipt(ev.eventId, 'accepted', '').catch(() => {}), 50);
      return send(res, 200, okBody({ eventId: ev.eventId, duplicated: false, received: true }));
    }
    if (p === '/api/v1/training/peers/exam/tasks' && method === 'GET') {
      return send(res, 200, okBody({ items: state.tasks }));
    }
    if (p === '/api/v1/training/peers/exam/events' && method === 'POST') {
      const { raw, json } = await readRaw(req);
      if (state.mode === 'down') return req.socket.destroy();
      if (state.mode === 'timeout') return;
      if (state.mode === '500') return send(res, 500, errBody('INTERNAL_ERROR', '模拟对端 500'));
      if (state.mode === 'html') return send(res, 200, '<html><body>404 Not Found</body></html>', 'text/html; charset=utf-8');
      if (state.mode === '404') return send(res, 404, errBody('NOT_FOUND', '模拟契约路径不存在'));

      const h = req.headers;
      const expect = sign('exam', h['x-request-id'] || '', Number(h['x-timestamp'] || 0), Buffer.from(raw, 'utf8'), ctx.secrets.examToTraining);
      if (!safeEqual(String(h['x-internal-sign'] || '').toLowerCase(), expect)) {
        state.inboundAuthFails += 1;
        return send(res, 401, errBody('AUTH_REQUIRED', '签名不符'));
      }
      const ev = json || {};
      const data = ev.data || {};
      const key = `${ev.eventId}__${data.taskId || ''}`;
      if (state.events.some((x) => x.key === key)) {
        state.duplicates += 1;
        return send(res, 200, okBody({ eventId: ev.eventId, duplicated: true }));
      }
      state.events.push({ key, eventId: ev.eventId, eventType: ev.eventType, eventVersion: ev.eventVersion, occurredAt: ev.occurredAt, sourcePlatform: ev.sourcePlatform, data, requestId: h['x-request-id'], receivedAt: new Date().toISOString() });
      if (ctx.autoReceipt) setTimeout(() => postReceipt(ev.eventId, 'accepted', '').catch(() => {}), 50);
      return send(res, 200, okBody({ eventId: ev.eventId, duplicated: false }));
    }
    return send(res, 404, errBody('NOT_FOUND', `training 未登记路径 ${p}`));
  });

  function postReceipt(eventId, status, reason) {
    const requestId = `req_${crypto.randomBytes(8).toString('hex')}`;
    const body = { eventId, correlationId: eventId, status, sourcePlatform: 'training', reason, receivedAt: new Date().toISOString() };
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const signature = sign('training', requestId, ts, Buffer.from(raw, 'utf8'), ctx.secrets.training);
    state.receipts.push(body);
    return new Promise((resolve) => {
      const url = new URL(`${ctx.examBase}/api/v1/exam/peers/training/receipts`);
      const rq = http.request({
        hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), 'X-App-Code': 'training', 'X-Request-Id': requestId, 'X-Timestamp': String(ts), 'X-Internal-Sign': signature },
        timeout: 5000
      }, (rs) => {
        let b = '';
        rs.on('data', (c) => (b += c));
        rs.on('end', () => { try { resolve({ status: rs.statusCode, body: JSON.parse(b) }); } catch { resolve({ status: rs.statusCode, body: b }); } });
      });
      rq.on('error', (e) => resolve({ status: 0, error: e.message }));
      rq.write(raw);
      rq.end();
    });
  }

  return {
    server, state,
    setMode: (m) => { state.mode = m; },
    setTasks: (tasks) => { state.tasks = tasks; },
    emitTask: (payload) => post('training', payload.update ? 'training.task.updated' : 'training.task.published', payload, payload),
    postReceipt
  };
}

/* ---------------- 启动 ---------------- */
function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function startPeers(opts = {}) {
  const ctx = {
    examBase: String(opts.examBase || 'http://127.0.0.1:18990').replace(/\/$/, ''),
    secrets: {
      learning: opts.learningSecret || 'dev-learning-peer-secret',
      training: opts.trainingSecret || 'dev-training-peer-secret',
      /* exam 出站到对端的签名密钥：两条通道各一把，验收时与 BFF 侧配置一致 */
      examToLearning: opts.learningSecret || 'dev-learning-peer-secret',
      examToTraining: opts.trainingSecret || 'dev-training-peer-secret'
    },
    autoReceipt: opts.autoReceipt !== false
  };
  const learning = createLearning(ctx);
  const training = createTraining(ctx);
  await listen(learning.server, opts.learningPort || 18111);
  await listen(training.server, opts.trainingPort || 18121);
  return {
    learning, training, ctx,
    close: () => Promise.all([
      new Promise((r) => learning.server.close(r)),
      new Promise((r) => training.server.close(r))
    ])
  };
}

module.exports = { startPeers, sign, sha256, CONTRACT };

if (require.main === module) {
  startPeers({
    examBase: process.env.EXAM_BASE || 'http://127.0.0.1:18990',
    learningPort: Number(process.env.LEARNING_PORT || 18111),
    trainingPort: Number(process.env.TRAINING_PORT || 18121),
    learningSecret: process.env.LEARNING_SECRET || 'dev-learning-peer-secret',
    trainingSecret: process.env.TRAINING_SECRET || 'dev-training-peer-secret'
  }).then((p) => {
    console.log(`[three-peers] learning  http://127.0.0.1:${p.learning.server.address().port}`);
    console.log(`[three-peers] training  http://127.0.0.1:${p.training.server.address().port}`);
    console.log(`[three-peers] exam      ${p.ctx.examBase}`);
  });
}

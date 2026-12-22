'use strict';
/**
 * 教师端 AI 智能体专项验收（方案 A）
 *
 * 全程零外部依赖：本地起一个 OpenAI 兼容的 mock /chat/completions 服务模拟 DeepSeek，
 * 验证：多步工具调用、写操作确认/取消/越权/幂等/过期、参数校验与失败恢复、模型异常降级、
 *      开关关闭与无 Key 降级、SSE 事件序列与 HTTP 流式响应。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-ai-agent.js
 * 真实模型冒烟（可选）：YJ_VERIFY_REAL=1 YJ_DEEPSEEK_API_KEY=sk-xxx node oss-run/yj-bff/scripts/verify-ai-agent.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createAiAgent } = require('../ai-agent');
const { OFF_SCOPE_SUMMARY } = require('../ai-agent/scope-guard');
const { loadConfig } = require('../ai-agent/config');
const { openSse } = require('../ai-agent/sse');
const { createActionStore } = require('../ai-agent/action-store');

const results = [];
function pass(name) {
  results.push({ name, ok: true });
  console.log(`  PASS  ${name}`);
}

function sampleClassData(follows) {
  return {
    summary: {
      studentCount: 2,
      avgBankProgress: 55,
      weeklyExamRate: 100,
      avgExamScore: 75,
      wrongRewriteRate: 50,
      unreadNoticeCount: 1,
      totalAnomalies: 1
    },
    examBreakdown: [
      {
        examId: 'ex_1',
        title: '第1周周考',
        courseName: '网络安全',
        chapterName: '第1章',
        participantCount: 2,
        avgScore: 75,
        passRate: 100,
        maxScore: 90,
        anomalyCount: 1,
        answerReleased: true,
        endAt: '2026-12-10T00:00:00.000Z',
        topStudents: [{ userId: 'u1', score: 90, passed: true }]
      }
    ],
    bankBreakdown: [
      { bankId: 'b1', title: '第1章题库', chapterName: '第1章', questionCount: 10, activeStudents: 2, totalStudents: 2, completionRate: 55, avgAccuracy: 70 }
    ],
    students: [
      {
        userId: 'u1',
        realName: '张予安',
        studentNo: '2023011',
        dept: '数据警务学院',
        bankRate: 80,
        bankAccuracy: 75,
        bankDone: 8,
        avgExamScore: 90,
        lastExamScore: 90,
        examCount: 1,
        wrongPending: 1,
        wrongOverdue: 0,
        anomalyCount: 0,
        followed: follows.has('u1'),
        riskTag: ''
      },
      {
        userId: 'u2',
        realName: '王思远',
        studentNo: '2023012',
        dept: '网络安全学院',
        bankRate: 30,
        bankAccuracy: 50,
        bankDone: 3,
        avgExamScore: 60,
        lastExamScore: 60,
        examCount: 1,
        wrongPending: 2,
        wrongOverdue: 2,
        anomalyCount: 1,
        followed: follows.has('u2'),
        riskTag: '高风险异常'
      }
    ]
  };
}

function createFakeCtx() {
  const state = { follows: new Set(['u2']), reminders: [], fallbackCalls: 0 };
  const anomalies = [
    {
      id: 'an_1',
      studentId: 'u2',
      studentName: '王思远',
      studentNo: '2023012',
      examId: 'ex_1',
      examTitle: '第1周周考',
      riskLevel: 'high',
      status: 'sent_to_teacher',
      flags: [{ code: 'same_option', label: '全选同一选项' }],
      aiSummary: '全选同一选项，疑似异常作答。',
      metrics: { switchCount: 0 },
      createdAt: '2026-12-10T01:00:00.000Z'
    }
  ];
  const classData = () => sampleClassData(state.follows);
  return {
    state,
    classData,
    studentProfile(uid) {
      const stu = classData().students.find((x) => x.userId === uid);
      if (!stu) return null;
      return {
        student: stu,
        bankHistory: [{ bankId: 'b1', title: '第1章题库', done: stu.bankDone, total: 10, rate: stu.bankRate, accuracy: stu.bankAccuracy }],
        examHistory: [{ attemptId: 'att_1', examId: 'ex_1', examTitle: '第1周周考', score: stu.avgExamScore, passed: true, rank: 1, durationSec: 700, accuracy: 80 }],
        anomalies: anomalies.filter((a) => a.studentId === uid),
        wrongCount: stu.wrongPending
      };
    },
    anomalyView(examId) {
      return {
        exams: [{ id: 'ex_1', title: '第1周周考', totalCount: 1, pendingCount: 0, highRiskCount: 1 }],
        currentExamId: examId || 'ALL',
        summary: { totalDetected: 1, pendingConfirm: 0, sentToTeacher: 1, dismissed: 0, highRiskCount: 1 },
        items: anomalies
      };
    },
    anomalies: () => anomalies,
    exams: () => [
      {
        id: 'ex_1',
        title: '第1周周考',
        courseName: '网络安全',
        chapterName: '第1章',
        startAt: '2026-12-09T12:00:00.000Z',
        endAt: '2026-12-10T00:00:00.000Z',
        duration: 20,
        totalScore: 100,
        questionIds: ['q1', 'q2'],
        answerReleased: true
      }
    ],
    followStudent(uid, followed) {
      if (followed) state.follows.add(uid);
      else state.follows.delete(uid);
      return { userId: uid, followed: state.follows.has(uid) };
    },
    remindStudent(uid, message) {
      const rec = {
        id: `rmd_${state.reminders.length + 1}`,
        studentId: uid,
        message,
        status: 'unread',
        createdAt: new Date().toISOString()
      };
      state.reminders.push(rec);
      return rec;
    },
    buildRuleFallback(question, studentId) {
      state.fallbackCalls += 1;
      return {
        mode: studentId ? 'student' : 'class',
        title: '规则兜底 · 全班学情分析',
        summary: `按基础规则生成：${String(question || '').slice(0, 30)}`,
        metrics: [{ label: '班级均分', value: '75分' }],
        highlights: ['王思远存在高风险异常'],
        advice: '建议先关注高风险学员',
        ...(studentId ? { studentId } : {})
      };
    }
  };
}

function startMockDeepSeek(handler) {
  return new Promise((resolve) => {
    const state = { requests: [] };
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        let body = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          body = {};
        }
        state.requests.push(body);
        let out;
        try {
          out = handler(body, state.requests.length) || {};
        } catch (e) {
          out = { __status: 500, message: e.message };
        }
        if (out.__status) {
          res.writeHead(out.__status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: out.message || 'mock error' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_mock',
            choices: [
              {
                index: 0,
                message: Object.assign({ role: 'assistant' }, out.message || {}),
                finish_reason: out.finish || 'stop'
              }
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
          })
        );
      });
    });
    server.listen(0, '127.0.0.1', () => {
      state.server = server;
      state.baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve(state);
    });
  });
}

function stopServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function toolCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args || {}) } };
}

function finalMessage(obj) {
  return { message: { content: JSON.stringify(obj) }, finish: 'stop' };
}

function collectEvents() {
  const events = [];
  return { events, onEvent: (event, data) => events.push({ event, data }) };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-ai-agent-'));
  const dirs = [];
  const newDir = () => {
    const d = path.join(tmpRoot, `case_${dirs.length + 1}`);
    fs.mkdirSync(d, { recursive: true });
    dirs.push(d);
    return d;
  };
  const me = { id: 'u_teacher', name: '陈立群', roles: ['teacher'] };
  const otherTeacher = { id: 'u_teacher_2', name: '李老师', roles: ['teacher'] };

  try {
    console.log('\n[1] 多步工具调用（并行只读工具 + 最终结构化报告 + 审计）');
    {
      const mock = await startMockDeepSeek((body) => {
        const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
        if (!toolMsgs.length) {
          return {
            message: { content: '', tool_calls: [toolCall('call_1', 'get_class_overview', {}), toolCall('call_2', 'list_anomalies', { riskLevel: 'high' })] },
            finish: 'tool_calls'
          };
        }
        return finalMessage({
          mode: 'anomaly',
          title: '高风险异常排查报告',
          summary: '全班 2 名学员，共 1 条高风险异常，集中在王思远。',
          metrics: [{ label: '高风险人数', value: '1人' }, { label: '异常记录', value: '1条' }],
          highlights: ['王思远（2023012）在「第1周周考」全选同一选项'],
          advice: '建议优先与王思远面谈核实，并关注其刷题进度。',
          studentId: 'u2'
        });
      });
      const dir = newDir();
      const config = loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock.baseUrl } });
      const agent = createAiAgent({ dataDir: dir, config });
      const ctx = createFakeCtx();
      const { events, onEvent } = collectEvents();
      const result = await agent.chat({ me, payload: { question: '汇总全班高风险异常作答', sessionId: 'sess_a' }, ctx, onEvent });

      assert.equal(result.fallback, false);
      assert.equal(result.report.title, '高风险异常排查报告');
      assert.equal(result.report.mode, 'anomaly');
      assert.equal(result.report.studentId, 'u2');
      assert.equal(result.report.metrics.length, 2);
      assert.equal(result.steps.length, 2);
      assert.deepEqual(result.steps.map((s) => s.status), ['done', 'done']);
      assert.equal(result.actions.length, 0);
      assert.equal(result.usage.total_tokens, 240);
      assert.equal(mock.requests.length, 2);

      const toolNames = (mock.requests[0].tools || []).map((t) => t.function.name);
      ['get_class_overview', 'list_students', 'get_student_profile', 'list_anomalies', 'list_wrong_overdue', 'get_exam_stats', 'list_exams', 'follow_student', 'send_student_reminder'].forEach((name) => {
        assert.ok(toolNames.includes(name), `缺少工具 ${name}`);
      });
      const toolMsgs2 = mock.requests[1].messages.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs2.length, 2);
      assert.ok(toolMsgs2[0].content.includes('"avgBankProgress":55'));
      assert.ok(toolMsgs2[1].content.includes('全选同一选项'));

      const names = events.map((e) => e.event);
      assert.equal(names[0], 'meta');
      assert.equal(names[1], 'plan');
      assert.ok(names.includes('step_start') && names.includes('step_end'));
      assert.equal(names[names.length - 1], 'final');
      assert.equal(events.filter((e) => e.event === 'step_end').every((e) => e.data.ok === true), true);
      assert.equal(events.find((e) => e.event === 'final').data.report.title, '高风险异常排查报告');

      const auditFile = path.join(dir, 'ai-agent-audit.jsonl');
      const records = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
      const last = records[records.length - 1];
      assert.equal(last.mode, 'agent');
      assert.equal(last.tools.length, 2);
      assert.equal(last.tokens.total_tokens, 240);
      pass('多步工具调用 / 报告解析 / SSE 事件序列 / 审计落盘');

      /* 多轮会话摘要：同 sessionId 第二次请求应携带上一轮报告摘要 */
      mock.requests.length = 0;
      await agent.chat({ me, payload: { question: '再对比一下两位学员', sessionId: 'sess_a' }, ctx, onEvent: () => {} });
      const msgs = mock.requests[0].messages;
      assert.ok(msgs.some((m) => m.role === 'assistant' && String(m.content).includes('[上一次分析] 高风险异常排查报告')));
      pass('同 sessionId 多轮上下文摘要');
      await stopServer(mock.server);
    }

    console.log('\n[2] 写操作：确认卡片 / 越权 / 幂等 / 取消 / 过期');
    {
      let turn = 0;
      const mock = await startMockDeepSeek(() => {
        turn += 1;
        if (turn === 1) {
          return { message: { content: '', tool_calls: [toolCall('c1', 'follow_student', { name: '张予安', followed: true })] }, finish: 'tool_calls' };
        }
        return finalMessage({
          mode: 'student',
          title: '张予安学情关注',
          summary: '已为您生成关注张予安的确认卡片，请点击确认后生效。',
          metrics: [{ label: '题库进度', value: '80%' }],
          highlights: ['张予安题库完成率 80%'],
          advice: '请在卡片中确认关注操作。',
          studentId: 'u1'
        });
      });
      const dir = newDir();
      const config = loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock.baseUrl } });
      const agent = createAiAgent({ dataDir: dir, config });
      const ctx = createFakeCtx();
      const { events, onEvent } = collectEvents();
      const result = await agent.chat({ me, payload: { question: '关注一下张予安，并给我他的学情' }, ctx, onEvent });

      assert.equal(result.fallback, false);
      assert.equal(result.actions.length, 1);
      const action = result.actions[0];
      assert.equal(action.tool, 'follow_student');
      assert.ok(action.summary.includes('张予安'));
      assert.equal(result.steps[0].status, 'pending_confirm');
      assert.ok(ctx.state.follows.has('u2') && !ctx.state.follows.has('u1'), '未确认前不应写入关注');
      assert.equal(events.filter((e) => e.event === 'action_required').length, 1);

      const forbidden = await agent.confirmAction(action.actionId, otherTeacher, ctx);
      assert.equal(forbidden.ok, false);
      assert.equal(forbidden.code, 'ACTION_FORBIDDEN');
      assert.equal(ctx.state.follows.has('u1'), false);

      const confirmed = await agent.confirmAction(action.actionId, me, ctx);
      assert.equal(confirmed.ok, true);
      assert.equal(confirmed.data.status, 'done');
      assert.equal(ctx.state.follows.has('u1'), true);

      const again = await agent.confirmAction(action.actionId, me, ctx);
      assert.equal(again.ok, false);
      assert.equal(again.code, 'ACTION_CONSUMED');
      assert.equal(ctx.state.follows.has('u1'), true);
      pass('关注学员：确认前不执行 / 越权拒绝 / 确认生效 / 重复确认被拒');

      /* 提醒：取消路径 */
      const mock2 = await startMockDeepSeek((body) => {
        const hasTool = (body.messages || []).some((m) => m.role === 'tool');
        if (!hasTool) {
          return { message: { content: '', tool_calls: [toolCall('c2', 'send_student_reminder', { studentId: 'u2', message: '请本周内清空逾期错题' })] }, finish: 'tool_calls' };
        }
        return finalMessage({ mode: 'student', title: '提醒待确认', summary: '已生成提醒卡片，请确认。', metrics: [], highlights: [], advice: '确认后发送提醒' });
      });
      const dir2 = newDir();
      const agent2 = createAiAgent({
        dataDir: dir2,
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock2.baseUrl } })
      });
      const ctx2 = createFakeCtx();
      const r2 = await agent2.chat({ me, payload: { question: '提醒王思远清空逾期错题' }, ctx: ctx2, onEvent: () => {} });
      const act2 = r2.actions[0];
      assert.ok(act2.summary.includes('王思远') && act2.summary.includes('提醒'));
      const rejected = agent2.rejectAction(act2.actionId, me);
      assert.equal(rejected.ok, true);
      const confirmAfterReject = await agent2.confirmAction(act2.actionId, me, ctx2);
      assert.equal(confirmAfterReject.ok, false);
      assert.equal(confirmAfterReject.code, 'ACTION_REJECTED');
      assert.equal(ctx2.state.reminders.length, 0);
      pass('发送提醒：取消后不可确认且不产生提醒记录');

      /* 过期动作 */
      const store = createActionStore({ dataDir: newDir(), ttlMs: -1 });
      const expiredAction = store.create({ teacherId: me.id, tool: 'follow_student', label: '关注学员', args: {}, summary: '关注学员 张予安' });
      const expired = store.confirm(expiredAction.actionId, me.id);
      assert.equal(expired.ok, false);
      assert.equal(expired.code, 'ACTION_EXPIRED');
      pass('超过有效期的动作无法确认');

      await stopServer(mock.server);
      await stopServer(mock2.server);
    }

    console.log('\n[3] 参数校验失败 / 未知工具 / 工具异常均能回填并继续推理');
    {
      let turn = 0;
      const mock = await startMockDeepSeek((body) => {
        turn += 1;
        if (turn === 1) {
          return {
            message: {
              content: '',
              tool_calls: [
                toolCall('bad_1', 'list_students', { sortBy: 'unsupported' }),
                toolCall('bad_2', 'no_such_tool', {}),
                toolCall('bad_3', 'get_student_profile', { name: '查无此人' })
              ]
            },
            finish: 'tool_calls'
          };
        }
        assert.equal((body.messages || []).filter((m) => m.role === 'tool').length, 3);
        return finalMessage({ mode: 'custom', title: '容错验证报告', summary: '部分查询失败后已完成可用分析。', metrics: [], highlights: ['工具错误已正确提示给模型'], advice: '无需处理' });
      });
      const dir = newDir();
      const agent = createAiAgent({
        dataDir: dir,
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock.baseUrl } })
      });
      const ctx = createFakeCtx();
      const result = await agent.chat({ me, payload: { question: '随便问问' }, ctx, onEvent: () => {} });
      assert.equal(result.fallback, false);
      assert.equal(result.steps.length, 3);
      assert.deepEqual(result.steps.map((s) => s.status), ['error', 'error', 'error']);
      assert.ok(result.steps[0].summary.includes('参数校验失败'));
      assert.ok(result.steps[1].summary.includes('未注册的工具'));
      assert.ok(result.steps[2].summary.includes('未找到学员'));
      assert.equal(result.report.title, '容错验证报告');
      pass('非法参数 / 未知工具 / 工具业务错误均记录为 error 步骤并回填模型');
      await stopServer(mock.server);
    }

    console.log('\n[4] 降级路径：模型异常 / 开关关闭 / 无 Key / 每日额度');
    {
      const mock = await startMockDeepSeek(() => ({ __status: 500, message: 'mock upstream down' }));
      const dir = newDir();
      const agent = createAiAgent({
        dataDir: dir,
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock.baseUrl } })
      });
      const ctx = createFakeCtx();
      const { events, onEvent } = collectEvents();
      const result = await agent.chat({ me, payload: { question: '分析全班本周整体学情' }, ctx, onEvent });
      assert.equal(result.fallback, true);
      assert.equal(result.fallbackReason, 'ai_upstream_error');
      assert.equal(result.report.title, '规则兜底 · 全班学情分析');
      assert.equal(result.model, 'rule-fallback');
      assert.equal(result.steps[0].tool, 'rule_fallback');
      assert.equal(ctx.state.fallbackCalls, 1);
      const metaEvents = events.filter((e) => e.event === 'meta');
      assert.equal(metaEvents.length, 2);
      assert.equal(metaEvents[metaEvents.length - 1].data.fallback, true);
      assert.equal(events[events.length - 1].event, 'final');
      assert.equal(events[events.length - 1].data.fallback, true);
      pass('模型 500 → 自动降级规则版并推送 fallback 事件');

      const dirDisabled = newDir();
      const disabledAgent = createAiAgent({ dataDir: dirDisabled, config: loadConfig({ env: { YJ_AI_AGENT_ENABLED: '0' } }) });
      const ctxDisabled = createFakeCtx();
      const fakeEvents = collectEvents();
      const disabledResult = await disabledAgent.chat({ me, payload: { question: '查一下王思远', studentId: 'u2' }, ctx: ctxDisabled, onEvent: fakeEvents.onEvent });
      assert.equal(disabledResult.fallback, true);
      assert.equal(disabledResult.fallbackReason, 'disabled');
      assert.equal(mock.requests.length, 1, '关闭开关后不得请求模型');
      pass('YJ_AI_AGENT_ENABLED=0 → 直接规则版，不发外部请求');

      const noKeyAgent = createAiAgent({ dataDir: newDir(), config: loadConfig({ env: {} }) });
      const noKeyResult = await noKeyAgent.chat({ me, payload: { question: '分析全班' }, ctx: createFakeCtx(), onEvent: () => {} });
      assert.equal(noKeyResult.fallbackReason, 'no_api_key');
      pass('未配置 API Key → 规则版降级');

      /* 服务端本地 Key 文件：显式 localFile 时生效；环境变量优先于文件；仅存在配置不发起请求 */
      const localFile = path.join(newDir(), 'deepseek.json');
      fs.writeFileSync(localFile, JSON.stringify({ apiKey: 'local-test-key', baseUrl: 'http://127.0.0.1:9', model: 'local-model' }));
      const localCfg = loadConfig({ env: {}, localFile });
      assert.equal(localCfg.available, true);
      assert.equal(localCfg.apiKey, 'local-test-key');
      assert.equal(localCfg.model, 'local-model');
      const envCfg = loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'env-key' }, localFile });
      assert.equal(envCfg.apiKey, 'env-key');
      const localAgent = createAiAgent({ dataDir: newDir(), localFile });
      assert.equal(localAgent.status().available, true);
      assert.equal(localAgent.status().baseUrl, 'http://127.0.0.1:9');
      assert.equal(localAgent.status().apiKey, '****-key');
      pass('本地 DeepSeek Key 文件加载与环境变量优先级');

      const quotaMock = await startMockDeepSeek(() => finalMessage({ mode: 'class', title: '额度测试', summary: 'ok', metrics: [], highlights: [], advice: '' }));
      const quotaAgent = createAiAgent({
        dataDir: newDir(),
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: quotaMock.baseUrl, YJ_AI_DAILY_LIMIT: '1' } })
      });
      const first = await quotaAgent.chat({ me, payload: { question: '第一次' }, ctx: createFakeCtx(), onEvent: () => {} });
      const second = await quotaAgent.chat({ me, payload: { question: '第二次' }, ctx: createFakeCtx(), onEvent: () => {} });
      assert.equal(first.fallback, false);
      assert.equal(second.fallback, true);
      assert.equal(second.fallbackReason, 'quota_exceeded');
      pass('每教师每日额度用完后降级');
      await stopServer(mock.server);
      await stopServer(quotaMock.server);
    }

    console.log('\n[5] SSE 传输层（真实 HTTP + text/event-stream）');
    {
      const mock = await startMockDeepSeek((body) => {
        const hasTool = (body.messages || []).some((m) => m.role === 'tool');
        if (!hasTool) {
          return { message: { content: '', tool_calls: [toolCall('s1', 'get_student_profile', { name: '王思远' })] }, finish: 'tool_calls' };
        }
        return finalMessage({
          mode: 'student',
          title: '王思远学情诊断',
          summary: '王思远题库完成率 30%，逾期错题 2 道。',
          metrics: [{ label: '题库进度', value: '30%' }],
          highlights: ['存在 1 条高风险异常'],
          advice: '建议尽快面谈',
          studentId: 'u2'
        });
      });
      const agent = createAiAgent({
        dataDir: newDir(),
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock.baseUrl } })
      });
      const ctx = createFakeCtx();
      const httpServer = http.createServer(async (req, res) => {
        const sse = openSse(res);
        try {
          await agent.chat({
            me,
            payload: { question: '查一下王思远的学情', studentId: 'u2', sessionId: 'sse_sess' },
            ctx,
            onEvent: (event, data) => sse.send(event, data)
          });
        } finally {
          sse.end();
        }
      });
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${httpServer.address().port}/stream`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ question: '查一下王思远的学情', studentId: 'u2', sessionId: 'sse_sess' })
      });
      assert.ok(String(resp.headers.get('content-type')).includes('text/event-stream'));
      const text = await resp.text();
      const blocks = text.split('\n\n').filter((b) => b.trim());
      const parsed = blocks.map((b) => {
        const ev = (b.match(/^event: (.+)$/m) || [])[1];
        const dataLine = (b.match(/^data: (.+)$/m) || [])[1];
        return { event: ev, data: JSON.parse(dataLine) };
      });
      const names = parsed.map((x) => x.event);
      assert.equal(names[0], 'meta');
      assert.equal(names[1], 'plan');
      assert.ok(names.includes('step_start') && names.includes('step_end') && names.includes('action_required') === false);
      assert.equal(names[names.length - 1], 'final');
      const finalEvent = parsed.find((x) => x.event === 'final');
      assert.equal(finalEvent.data.report.title, '王思远学情诊断');
      assert.equal(finalEvent.data.steps.length, 1);
      assert.equal(finalEvent.data.steps[0].tool, 'get_student_profile');
      assert.equal(finalEvent.data.fallback, false);
      pass('HTTP SSE 输出可解析，事件顺序 meta → plan → step_start → step_end → final');
      await stopServer(mock.server);
      await stopServer(httpServer);
    }

    console.log('\n[6] 范围守卫：仅服务教学事务，拒绝天气 / 1+1 等通用问答');
    {
      const mock = await startMockDeepSeek(() =>
        finalMessage({ mode: 'class', title: '不应被调用', summary: '不应被调用', metrics: [], highlights: [], advice: '' })
      );
      const dir = newDir();
      const agent = createAiAgent({
        dataDir: dir,
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock.baseUrl } })
      });
      const ctx = createFakeCtx();

      /* 天气 / 纯算术 / 闲聊：确定性守卫直接拒答，不请求模型、不调用工具 */
      for (const [question, reason] of [
        ['今天天气怎么样？', 'weather'],
        ['1+1 等于几？', 'math'],
        ['帮我算一下 2*3 等于多少', 'math'],
        ['讲个笑话吧', 'chitchat']
      ]) {
        const before = mock.requests.length;
        const r = await agent.chat({ me, payload: { question }, ctx, onEvent: () => {} });
        assert.equal(r.fallback, false);
        assert.equal(r.report.mode, 'out_of_scope');
        assert.equal(r.report.title, '仅支持教学相关事务');
        assert.equal(r.report.summary, OFF_SCOPE_SUMMARY);
        assert.deepEqual(r.report.metrics, []);
        assert.deepEqual(r.report.highlights, []);
        assert.equal(r.report.advice, '');
        assert.equal(r.steps.length, 0);
        assert.equal(mock.requests.length, before, `范围外问题不得请求模型：${question}`);
        const rec = fs.readFileSync(path.join(dir, 'ai-agent-audit.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x)).pop();
        assert.equal(rec.mode, 'out_of_scope');
        assert.equal(rec.reason, reason);
      }
      pass('范围守卫：天气 / 1+1 / 闲聊直接拒答，不调用模型');

      /* 工具集不再暴露天气工具；系统提示词明确限制教学范围 */
      mock.requests.length = 0;
      const scopeRes = await agent.chat({ me, payload: { question: '分析全班本周整体学情' }, ctx, onEvent: () => {} });
      assert.equal(scopeRes.fallback, false);
      assert.equal(mock.requests.length, 1);
      const exposed = mock.requests[0].tools.map((t) => t.function.name);
      assert.ok(!exposed.includes('get_weather'), '不得再暴露 get_weather 工具');
      const sysPrompt = mock.requests[0].messages[0].content;
      assert.ok(sysPrompt.includes('只输出对教师教学、考试管理有用的内容'));
      assert.ok(sysPrompt.includes('严禁回答任何与教学 / 考试无关的内容'));
      assert.ok(!sysPrompt.includes('通用问答'));
      assert.ok(sysPrompt.includes('out_of_scope'));
      pass('教学问题正常调用模型；工具集与系统提示词已移除通用问答');

      /* 模型语义判定范围外：规范化后强制返回固定拒答文案，不泄露任何无关回答 */
      const mock2 = await startMockDeepSeek(() =>
        finalMessage({
          mode: 'out_of_scope',
          title: '随便写',
          summary: '1+1=2，今天晴。',
          metrics: [{ label: '不应展示', value: '1' }],
          highlights: ['不应展示'],
          advice: '不应展示'
        })
      );
      const agent2 = createAiAgent({
        dataDir: newDir(),
        config: loadConfig({ env: { YJ_DEEPSEEK_API_KEY: 'test-key', YJ_DEEPSEEK_BASE_URL: mock2.baseUrl } })
      });
      const r2 = await agent2.chat({ me, payload: { question: '给我讲个冷门知识' }, ctx: createFakeCtx(), onEvent: () => {} });
      assert.equal(r2.report.mode, 'out_of_scope');
      assert.equal(r2.report.title, '仅支持教学相关事务');
      assert.equal(r2.report.summary, OFF_SCOPE_SUMMARY);
      assert.deepEqual(r2.report.metrics, []);
      assert.deepEqual(r2.report.highlights, []);
      assert.equal(r2.report.advice, '');
      pass('模型返回 out_of_scope 时强制归一为固定拒答文案');
      await stopServer(mock.server);
      await stopServer(mock2.server);
    }

    console.log('\n[7] 真实 DeepSeek 冒烟（可选）');
    if (process.env.YJ_VERIFY_REAL === '1') {
      const agent = createAiAgent({ dataDir: newDir() });
      if (!agent.config.available) {
        console.log('  SKIP  未配置 DeepSeek API Key（环境变量 / YJ_SECRETS_FILE / config/deepseek.json）');
      } else {
        const ctx = createFakeCtx();
        const result = await agent.chat({ me, payload: { question: '分析全班本周整体学情' }, ctx, onEvent: () => {} });
        assert.equal(result.fallback, false, `真实模型调用失败：${result.fallbackReason}`);
        assert.ok(result.report.summary);
        assert.ok(result.steps.some((s) => s.tool === 'get_class_overview'));
        pass(`真实模型冒烟 · 学情分析（model=${result.model}，steps=${result.steps.length}，tokens=${result.usage.total_tokens}）`);

        const math = await agent.chat({ me, payload: { question: '1+1 等于几？' }, ctx, onEvent: () => {} });
        assert.equal(math.fallback, false, `范围守卫异常：${math.fallbackReason}`);
        assert.equal(math.report.mode, 'out_of_scope', `1+1 应被拒答：${math.report.summary}`);
        assert.equal(math.steps.length, 0);

        const weather = await agent.chat({ me, payload: { question: '今天天气怎么样？' }, ctx, onEvent: () => {} });
        assert.equal(weather.fallback, false, `范围守卫异常：${weather.fallbackReason}`);
        assert.equal(weather.report.mode, 'out_of_scope', `天气问题应被拒答：${weather.report.summary}`);
        assert.equal(weather.steps.length, 0);
        pass('真实模型冒烟 · 天气与 1+1 均被范围守卫拒答');
      }
    } else {
      console.log('  SKIP  未设置 YJ_VERIFY_REAL=1（真实模型冒烟为可选，会消耗 API 额度）');
    }

    console.log(`\n全部通过：${results.length} 项\n`);
  } catch (err) {
    console.error('\n验收失败：', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* 忽略临时目录清理失败 */
    }
  }
}

main();

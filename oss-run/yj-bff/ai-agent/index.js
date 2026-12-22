'use strict';
/**
 * 教师端 AI 智能体总入口（方案 A）
 *
 * 对外提供：
 *   chat({ me, payload, ctx, onEvent, signal }) -> Promise<result>
 *     - 配置关闭 / 无 Key / 超出每日额度 / 模型异常或超时 → 自动降级为现有规则引擎（buildRuleFallback）
 *   confirmAction(actionId, me, ctx) / rejectAction(actionId, me)
 *     - 写操作待确认卡片：同一教师、5 分钟有效、幂等
 *
 * ctx 由 v2-mobile-domain.js 注入（见 teacher-tools.js 顶部说明）。
 */
const crypto = require('node:crypto');
const { loadConfig, maskKey, resolveLocalConfigFile } = require('./config');
const { createRegistry, validateArgs } = require('./tool-registry');
const { createTeacherTools } = require('./teacher-tools');
const { createActionStore } = require('./action-store');
const { createAuditLog } = require('./run-audit');
const { createAgentRunner } = require('./agent-runner');
const client = require('./deepseek-client');
const { checkScope } = require('./scope-guard');
const { argsSummary, withTimeout } = require('./util');

const FALLBACK_REASON_LABELS = {
  disabled: '智能体开关已关闭',
  no_api_key: '未配置 DeepSeek API Key',
  quota_exceeded: '今日调用额度已用完',
  offline_demo: '离线演示模式',
  client_aborted: '请求已取消',
  ai_timeout: '模型响应超时',
  ai_auth_error: '模型鉴权失败',
  ai_rate_limited: '模型服务限流',
  ai_upstream_error: '模型服务异常',
  ai_network_error: '模型网络不可达',
  ai_empty_response: '模型未返回有效结论',
  agent_error: '智能体执行异常'
};

function reasonLabel(reason) {
  return FALLBACK_REASON_LABELS[reason] || FALLBACK_REASON_LABELS.agent_error;
}

function localDay(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 每教师每日调用额度（进程内计数，跨天自动重置） */
function createQuota(limit) {
  const map = new Map();
  function take(teacherId) {
    const day = localDay();
    let rec = map.get(teacherId);
    if (!rec || rec.day !== day) {
      rec = { day, count: 0 };
      map.set(teacherId, rec);
    }
    if (rec.count >= limit) return false;
    rec.count += 1;
    return true;
  }
  function status(teacherId) {
    const rec = map.get(teacherId);
    const used = rec && rec.day === localDay() ? rec.count : 0;
    return { limit, used, remaining: Math.max(0, limit - used) };
  }
  return { take, status };
}

/**
 * @param {object} opts
 * @param {string} opts.dataDir 数据目录（动作与审计文件落盘处）
 * @param {object} [opts.secrets] secrets.js load() 返回值（可选，读取 deepseek 节）
 * @param {object} [opts.config] 覆盖配置（测试用）
 * @param {object} [opts.env] 环境变量覆盖（测试用）
 */
function createAiAgent(opts = {}) {
  const dataDir = opts.dataDir;
  const config = opts.config || loadConfig({
    env: opts.env || process.env,
    secrets: opts.secrets || null,
    /* 生产运行读取服务端本地 Key 文件（不入前端/版本库）；显式传 env/config 的测试不读本机文件 */
    localFile: opts.localFile !== undefined
      ? opts.localFile
      : (opts.env ? '' : resolveLocalConfigFile(process.env))
  });
  const registry = createRegistry();
  createTeacherTools().forEach((tool) => registry.register(tool));
  const actionStore = createActionStore({ dataDir, ttlMs: config.actionTtlMs });
  const audit = createAuditLog({ dataDir });
  const quota = createQuota(config.dailyLimit);
  const runner = createAgentRunner({ config, registry, actionStore, audit, client });

  function teacherNameOf(me) {
    return me.name || me.realName || me.account || me.id || '';
  }

  function runRuleFallback({ me, ctx, emit, traceId, question, studentId, sessionId, fallbackReason, startedAt }) {
    const teacherName = teacherNameOf(me);
    const reason = fallbackReason || 'agent_error';
    let report = null;
    try {
      report = ctx.buildRuleFallback(question, studentId);
    } catch {
      report = null;
    }
    if (!report || typeof report !== 'object') {
      report = {
        mode: 'custom',
        title: 'AI 教学助手',
        summary: '智能体暂不可用，且基础规则分析也未成功，请稍后重试。',
        metrics: [],
        highlights: [],
        advice: ''
      };
    }
    const planText = `智能体未启用或暂不可用（${reasonLabel(reason)}），已切换至基础规则分析模式`;
    emit('meta', {
      traceId,
      model: 'rule-fallback',
      fallback: true,
      fallbackReason: reason,
      fallbackReasonText: reasonLabel(reason),
      sessionId: sessionId || ''
    });
    emit('plan', { traceId, text: planText, maxSteps: 1 });
    const step = {
      index: 1,
      tool: 'rule_fallback',
      label: '基础规则分析',
      args: {},
      status: 'done',
      readonly: true,
      summary: `按基础规则匹配生成报告（${reasonLabel(reason)}）`,
      durationMs: 0
    };
    emit('step_start', { traceId, index: 1, tool: 'rule_fallback', label: step.label, args: {}, readonly: true });
    emit('step_end', {
      traceId,
      index: 1,
      tool: 'rule_fallback',
      label: step.label,
      ok: true,
      readonly: true,
      summary: step.summary,
      durationMs: 0
    });
    const result = {
      traceId,
      fallback: true,
      fallbackReason: reason,
      fallbackReasonText: reasonLabel(reason),
      model: 'rule-fallback',
      planText,
      report,
      steps: [step],
      actions: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      durationMs: Date.now() - startedAt,
      sessionId: sessionId || ''
    };
    audit.append({
      traceId,
      teacherId: me.id,
      teacherName,
      question: String(question || '').slice(0, 200),
      studentId: studentId || '',
      sessionId: sessionId || '',
      mode: 'fallback',
      fallbackReason: reason,
      reportTitle: report.title,
      reportMode: report.mode,
      durationMs: result.durationMs
    });
    emit('final', result);
    return result;
  }

  async function chat({ me, payload, ctx, onEvent = () => {}, signal } = {}) {
    const startedAt = Date.now();
    const traceId = `ai_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const p = payload || {};
    const question = String(p.question || '').trim();
    const studentId = typeof p.studentId === 'string' ? p.studentId.trim().slice(0, 64) : '';
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId.trim().slice(0, 64) : '';
    const emit = (event, data) => {
      try {
        onEvent(event, data);
      } catch {
        /* SSE 已关闭等情况忽略 */
      }
    };

    let fallbackReason = '';
    if (!config.enabled) fallbackReason = 'disabled';
    else if (!config.available) fallbackReason = 'no_api_key';
    /* 范围外请求不调用模型，也不占用每日模型调用额度（守卫会直接返回固定拒答） */
    else if (!checkScope(question).offTopic && !quota.take(me.id)) fallbackReason = 'quota_exceeded';

    if (!fallbackReason) {
      try {
        return await runner.run({ traceId, question, studentId, sessionId, me, ctx, signal, emit, startedAt });
      } catch (err) {
        const code = (err && err.code) || 'AI_AGENT_ERROR';
        const detail = String((err && err.message) || err).slice(0, 200);
        fallbackReason = String(code).toLowerCase();
        /* 失败日志只含 traceId / 错误码 / 截断原因，不含 API Key 与提问全文 */
        console.error(
          `[ai-agent] 模型调用失败，降级基础规则 traceId=${traceId} code=${code} teacher=${me.id} message=${detail}`
        );
        try {
          audit.append({
            traceId,
            teacherId: me.id,
            teacherName: teacherNameOf(me),
            question: question.slice(0, 200),
            studentId,
            sessionId,
            mode: 'agent_error',
            errorCode: code,
            error: detail,
            durationMs: Date.now() - startedAt
          });
        } catch {
          /* 忽略审计异常 */
        }
      }
    } else {
      console.warn(
        `[ai-agent] 未调用模型，使用基础规则 traceId=${traceId} reason=${fallbackReason} teacher=${me.id}`
      );
    }
    return runRuleFallback({ me, ctx, emit, traceId, question, studentId, sessionId, fallbackReason, startedAt });
  }

  async function confirmAction(actionId, me, ctx) {
    const teacherName = teacherNameOf(me);
    const r = actionStore.confirm(actionId, me.id);
    if (!r.ok) return { ok: false, code: r.code, message: r.message, httpCode: r.httpCode || 400 };
    const action = r.action;
    const tool = registry.get(action.tool);
    if (!tool) {
      actionStore.markDone(actionId, { ok: false, summary: '工具已不可用' });
      return { ok: false, code: 'ACTION_TOOL_MISSING', message: '该动作对应的工具已不可用，请重新发起对话', httpCode: 400 };
    }
    const parsed = validateArgs(tool.parameters, action.args || {});
    if (!parsed.ok) {
      actionStore.markDone(actionId, { ok: false, summary: '参数已失效' });
      return { ok: false, code: 'ACTION_ARGS_INVALID', message: `动作参数校验失败：${parsed.errors.join('；')}`, httpCode: 400 };
    }
    const t0 = Date.now();
    try {
      const result = await withTimeout(() => tool.execute(parsed.value, ctx), config.toolTimeoutMs, '动作执行超时');
      let summary = '';
      try {
        if (typeof tool.summarize === 'function') summary = String(tool.summarize(result, parsed.value) || '');
      } catch {
        /* 摘要失败不影响执行结果 */
      }
      if (!summary) summary = '已执行';
      actionStore.markDone(actionId, { ok: true, summary });
      audit.append({
        traceId: action.traceId || actionId,
        teacherId: me.id,
        teacherName,
        mode: 'action_confirm',
        actionId,
        tool: action.tool,
        ok: true,
        argsSummary: argsSummary(parsed.value),
        durationMs: Date.now() - t0
      });
      return {
        ok: true,
        data: {
          actionId,
          status: 'done',
          tool: action.tool,
          label: action.label,
          summary,
          result: result === undefined ? null : result
        }
      };
    } catch (err) {
      const message = String((err && err.message) || '动作执行失败');
      actionStore.markDone(actionId, { ok: false, summary: message.slice(0, 120) });
      audit.append({
        traceId: action.traceId || actionId,
        teacherId: me.id,
        teacherName,
        mode: 'action_confirm',
        actionId,
        tool: action.tool,
        ok: false,
        error: message.slice(0, 150),
        durationMs: Date.now() - t0
      });
      return { ok: false, code: 'ACTION_FAILED', message, httpCode: 500 };
    }
  }

  function rejectAction(actionId, me) {
    const teacherName = teacherNameOf(me);
    const r = actionStore.reject(actionId, me.id);
    if (!r.ok) return { ok: false, code: r.code, message: r.message, httpCode: r.httpCode || 400 };
    audit.append({
      traceId: r.action.traceId || actionId,
      teacherId: me.id,
      teacherName,
      mode: 'action_reject',
      actionId,
      tool: r.action.tool
    });
    return {
      ok: true,
      data: { actionId, status: 'rejected', tool: r.action.tool, label: r.action.label, summary: '已取消该操作' }
    };
  }

  /* ===== 通用 AI 问答（服务端代理）=====
   * 客户端只提交问题与最近几轮对话；服务端用本地保存的 apiKey / baseUrl 调用 DeepSeek，
   * 通过 onEvent 把增量文本（delta）与最终结果（final）流式回传，Key 全程不出服务端。 */
  const GENERAL_SYSTEM_PROMPT = [
    '你是“桂警智慧考试平台”的教师端 AI 教学助手，回答风格参考豆包：直接、简洁、干净。',
    '【表达要求】',
    '1. 先给结论，再按需补充 1-3 条关键要点；简单问题用 1-2 句话答完，需要展开时整体控制在 300 字以内。',
    '2. 不寒暄、不铺垫、不复述问题，不说“好的”“当然可以”“希望对你有所帮助”等套话，不主动延伸无关内容。',
    '3. 分点最多 3-5 条，每条只讲一句；使用「- 」或「1. 2. 3.」分点，重点可用 **加粗**，不要使用 Markdown 标题（#）、表格、代码块或分隔线。',
    '4. 用简体中文，口语自然，不堆砌术语；教师追问时再展开细节。',
    '【内容范围】',
    '可回答教学、课程、网络安全与备考相关问题：解释概念、给出教学建议、梳理出题要点等。',
    '你没有学生数据库权限：涉及具体学员成绩、错题、异常作答等学情数据时，只用一句话提示教师改问“分析某学员的学情”，不要编造任何学生数据。'
  ].join('\n');

  const GENERAL_ERROR_TEXT = {
    AI_AUTH_ERROR: 'AI 服务鉴权失败，请联系管理员检查服务端模型配置',
    AI_RATE_LIMITED: 'AI 服务当前请求较多（限流），请稍后重试',
    AI_TIMEOUT: 'AI 响应超时，请重试',
    AI_NETWORK_ERROR: 'AI 服务网络异常，请稍后重试',
    AI_UPSTREAM_ERROR: 'AI 服务暂时不可用，请稍后重试',
    AI_EMPTY_RESPONSE: 'AI 未返回有效内容，请重试'
  };

  /** 清洗客户端带来的多轮上下文：只保留 user/assistant 纯文本、截断长度、最多最近 6 条 */
  function sanitizeHistory(history, maxTurns = 6) {
    if (!Array.isArray(history)) return [];
    const out = [];
    for (const item of history) {
      if (!item || typeof item !== 'object') continue;
      const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : '';
      const content = String(item.content || '').trim().slice(0, 1000);
      if (!role || !content) continue;
      out.push({ role, content });
    }
    const trimmed = out.slice(-maxTurns);
    while (trimmed.length && trimmed[0].role !== 'user') trimmed.shift();
    return trimmed;
  }

  async function generalChat({ me, payload, onEvent = () => {}, signal } = {}) {
    const startedAt = Date.now();
    const traceId = `ai_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const p = payload || {};
    const question = String(p.question || '').trim().slice(0, 2000);
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId.trim().slice(0, 64) : '';
    const emit = (event, data) => {
      try {
        onEvent(event, data);
      } catch {
        /* SSE 已关闭等情况忽略 */
      }
    };
    const teacherName = teacherNameOf(me);
    const logAudit = (extra) => {
      try {
        audit.append({
          traceId,
          teacherId: me.id,
          teacherName,
          question: question.slice(0, 200),
          sessionId,
          ...extra
        });
      } catch {
        /* 忽略审计异常 */
      }
    };

    emit('meta', { traceId, channel: 'general', model: config.model, stream: true, sessionId });

    if (!question) {
      emit('error', { traceId, code: 'BAD_REQUEST', message: '请输入问题' });
      return { traceId, error: 'BAD_REQUEST' };
    }
    if (!config.enabled || !config.available) {
      const code = !config.enabled ? 'AI_DISABLED' : 'AI_UNAVAILABLE';
      emit('error', { traceId, code, message: '在线 AI 暂未启用或服务端未配置模型密钥，请联系管理员' });
      logAudit({ mode: 'general_chat', ok: false, errorCode: code, durationMs: Date.now() - startedAt });
      return { traceId, error: code };
    }
    if (!quota.take(me.id)) {
      emit('error', { traceId, code: 'QUOTA_EXCEEDED', message: '今日 AI 调用额度已用完，请明天再试' });
      logAudit({ mode: 'general_chat', ok: false, errorCode: 'QUOTA_EXCEEDED', durationMs: Date.now() - startedAt });
      return { traceId, error: 'QUOTA_EXCEEDED' };
    }

    const messages = [
      { role: 'system', content: GENERAL_SYSTEM_PROMPT },
      ...sanitizeHistory(p.history),
      { role: 'user', content: question }
    ];
    let text = '';
    try {
      const res = await client.chatCompletion({
        config,
        messages,
        stream: true,
        timeoutMs: Math.max(Number(config.timeoutMs) || 45000, 90000),
        maxTokens: 1200,
        signal,
        onDelta: (delta) => {
          text += delta;
          emit('delta', { text: delta });
        }
      });
      if (signal && signal.aborted) return { traceId, aborted: true };
      if (!text.trim()) throw new client.DeepSeekError('模型未返回有效内容', { code: 'AI_EMPTY_RESPONSE' });
      const result = {
        traceId,
        channel: 'general',
        text,
        model: config.model,
        usage: (res && res.usage) || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        sessionId,
        durationMs: Date.now() - startedAt
      };
      logAudit({ mode: 'general_chat', ok: true, model: config.model, usage: result.usage, durationMs: result.durationMs });
      emit('final', result);
      return result;
    } catch (err) {
      if (signal && signal.aborted) return { traceId, aborted: true };
      const code = String((err && err.code) || 'AI_UPSTREAM_ERROR');
      const message = GENERAL_ERROR_TEXT[code] || 'AI 服务暂时不可用，请稍后重试';
      /* 日志只含 traceId / 错误码 / 截断原因，不含 API Key 与提问全文 */
      console.error(
        `[ai-agent] 通用问答模型调用失败 traceId=${traceId} code=${code} teacher=${me.id} message=${String((err && err.message) || err).slice(0, 160)}`
      );
      logAudit({ mode: 'general_chat', ok: false, errorCode: code, durationMs: Date.now() - startedAt });
      emit('error', { traceId, code, message });
      return { traceId, error: code };
    }
  }

  function status() {
    return {
      enabled: config.enabled,
      available: config.available,
      model: config.model,
      baseUrl: config.baseUrl,
      apiKey: maskKey(config.apiKey),
      maxSteps: config.maxSteps,
      timeoutMs: config.timeoutMs,
      dailyLimit: config.dailyLimit
    };
  }

  return { chat, generalChat, confirmAction, rejectAction, status, config, registry, actionStore };
}

module.exports = { createAiAgent, FALLBACK_REASON_LABELS, reasonLabel };

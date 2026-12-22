'use strict';
/**
 * DeepSeek（OpenAI 兼容）客户端 · 零依赖（Node 22 内置 fetch）
 * - 接口：POST {baseUrl}/chat/completions
 * - 支持 tools / function calling、stream(SSE) 增量解析（delta.content + delta.tool_calls 累加）
 * - 统一把网络错误 / 超时 / 429 / 5xx / 401 映射为 DeepSeekError（带 code/status/retryable）
 */

class DeepSeekError extends Error {
  constructor(message, { code = 'AI_UPSTREAM_ERROR', status = 0, retryable = true } = {}) {
    super(message);
    this.name = 'DeepSeekError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function normalizeUsage(usage) {
  const u = usage || {};
  return {
    prompt_tokens: Number(u.prompt_tokens) || 0,
    completion_tokens: Number(u.completion_tokens) || 0,
    total_tokens: Number(u.total_tokens) || 0
  };
}

function mergeStreamChunk(state, payload) {
  if (!payload || payload === '[DONE]') return;
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return;
  }
  if (obj.usage) state.usage = normalizeUsage(obj.usage);
  const choice = (obj.choices || [])[0];
  if (!choice) return;
  if (choice.finish_reason) state.finishReason = choice.finish_reason;
  const delta = choice.delta || {};
  if (typeof delta.content === 'string' && delta.content) {
    state.content += delta.content;
    if (state.onDelta) {
      try {
        state.onDelta(delta.content);
      } catch {
        /* 回调异常不影响主流程 */
      }
    }
  }
  if (Array.isArray(delta.tool_calls)) {
    delta.tool_calls.forEach((tc) => {
      const idx = Number.isInteger(tc.index) ? tc.index : state.toolCalls.size;
      if (!state.toolCalls.has(idx)) {
        state.toolCalls.set(idx, { id: '', type: 'function', function: { name: '', arguments: '' } });
      }
      const acc = state.toolCalls.get(idx);
      if (tc.id) acc.id = tc.id;
      if (tc.type) acc.type = tc.type;
      if (tc.function) {
        if (tc.function.name) acc.function.name += tc.function.name;
        if (tc.function.arguments) acc.function.arguments += tc.function.arguments;
      }
    });
  }
}

async function readStreamBody(body, onDelta) {
  const state = { content: '', toolCalls: new Map(), usage: null, finishReason: '', onDelta };
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  const feedLine = (line) => {
    const text = line.replace(/\r$/, '').trim();
    if (!text.startsWith('data:')) return;
    mergeStreamChunk(state, text.slice(5).trim());
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      feedLine(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) buf.split(/\r?\n/).forEach(feedLine);

  const toolCalls = Array.from(state.toolCalls.keys())
    .sort((a, b) => a - b)
    .map((k) => {
      const tc = state.toolCalls.get(k);
      if (!tc.id) tc.id = `call_${k}_${Date.now().toString(36)}`;
      return tc;
    });
  return {
    message: {
      role: 'assistant',
      content: state.content || null,
      tool_calls: toolCalls.length ? toolCalls : undefined
    },
    usage: state.usage || normalizeUsage(null),
    finishReason: state.finishReason || ''
  };
}

/**
 * @param {object} params
 * @param {object} params.config  ai-agent/config.js 的返回值（含 apiKey/baseUrl/model/temperature）
 * @param {Array} params.messages OpenAI 格式消息
 * @param {Array} [params.tools]  tools 声明
 * @param {string} [params.toolChoice] 'auto' | 'none' 等；未传 tools 时忽略
 * @param {boolean} [params.stream]
 * @param {number} [params.timeoutMs]
 * @param {AbortSignal} [params.signal]
 * @param {(delta: string) => void} [params.onDelta]
 * @param {number} [params.maxTokens]
 * @param {{type:string}} [params.responseFormat]  结构化输出（如 { type: 'json_object' }）
 */
async function chatCompletion(params) {
  const {
    config,
    messages,
    tools,
    toolChoice,
    stream = false,
    timeoutMs = config.singleRequestTimeoutMs || 30000,
    signal,
    onDelta,
    maxTokens,
    responseFormat
  } = params || {};

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 30000));

  try {
    const body = {
      model: config.model,
      messages,
      temperature: config.temperature,
      stream: Boolean(stream)
    };
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools;
      body.tool_choice = toolChoice || 'auto';
    }
    if (maxTokens) body.max_tokens = maxTokens;
    if (responseFormat && typeof responseFormat === 'object') body.response_format = responseFormat;

    const url = `${String(config.baseUrl || '').replace(/\/+$/, '')}/chat/completions`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {
        /* 忽略 */
      }
      const code =
        res.status === 401 || res.status === 403
          ? 'AI_AUTH_ERROR'
          : res.status === 429
            ? 'AI_RATE_LIMITED'
            : 'AI_UPSTREAM_ERROR';
      throw new DeepSeekError(`DeepSeek 接口返回 ${res.status}${detail ? `：${detail}` : ''}`, {
        code,
        status: res.status,
        retryable: res.status === 429 || res.status >= 500 || res.status === 408
      });
    }

    const ct = String(res.headers.get('content-type') || '');
    if (!stream || ct.includes('application/json')) {
      const data = await res.json();
      const choice = (data.choices || [])[0] || {};
      const msg = choice.message || {};
      return {
        message: {
          role: 'assistant',
          content: msg.content === undefined ? null : msg.content,
          tool_calls: Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined
        },
        usage: normalizeUsage(data.usage),
        finishReason: choice.finish_reason || ''
      };
    }
    if (!res.body) throw new DeepSeekError('DeepSeek 流式响应体为空', { code: 'AI_UPSTREAM_ERROR' });
    return await readStreamBody(res.body, onDelta);
  } catch (err) {
    if (err instanceof DeepSeekError) throw err;
    if ((err && err.name === 'AbortError') || controller.signal.aborted) {
      const external = signal && signal.aborted;
      throw new DeepSeekError(external ? '智能体请求已取消' : 'DeepSeek 请求超时', {
        code: external ? 'CLIENT_ABORTED' : 'AI_TIMEOUT',
        retryable: !external
      });
    }
    throw new DeepSeekError(`DeepSeek 请求失败：${err && err.message ? err.message : String(err)}`, {
      code: 'AI_NETWORK_ERROR',
      retryable: true
    });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { DeepSeekError, chatCompletion, normalizeUsage };

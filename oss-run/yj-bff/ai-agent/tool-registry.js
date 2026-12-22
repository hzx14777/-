'use strict';
/**
 * 工具注册表 + 轻量 JSON Schema 参数校验（零依赖）
 *
 * 每个工具定义：{
 *   name: 'get_class_overview',        // 模型调用名（snake_case，全局唯一）
 *   label: '全班学情概览',              // 前端步骤时间线展示名
 *   description: '...',                // 给模型看的能力说明
 *   parameters: { type:'object', properties:{...}, required:[...], additionalProperties:false },
 *   readonly: true,                    // false = 写操作，必须经教师确认卡片
 *   describeCall?: (args, ctx) => string, // 写操作的影响说明（给教师看）
 *   execute: async (args, ctx) => any,    // 只读或确认后的实际执行体
 *   summarize?: (result, args) => string  // 单步结果摘要（SSE step_end 与最终步骤列表）
 * }
 */

class ToolError extends Error {
  constructor(message, code = 'TOOL_INPUT_ERROR') {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function validateNode(schema, value, path, errors) {
  if (!schema || typeof schema !== 'object') return;
  const declared = schema.type;
  if (declared) {
    const types = Array.isArray(declared) ? declared : [declared];
    const actual = typeOf(value);
    const matches = types.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!matches) {
      errors.push(`${path} 类型应为 ${types.join('|')}`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} 必须为 ${schema.enum.join('/')} 之一`);
  }
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) errors.push(`${path} 长度不能小于 ${schema.minLength}`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${path} 长度不能超过 ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${path} 不能小于 ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${path} 不能大于 ${schema.maximum}`);
  }
  if (schema.type === 'object' || schema.properties) {
    if (typeOf(value) !== 'object') return;
    const props = schema.properties || {};
    (schema.required || []).forEach((key) => {
      if (value[key] === undefined || value[key] === null || value[key] === '') {
        errors.push(`${path}.${key} 为必填`);
      }
    });
    Object.keys(value).forEach((key) => {
      if (props[key]) validateNode(props[key], value[key], `${path}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${path}.${key} 不是允许的参数`);
    });
  }
  if (schema.type === 'array' && Array.isArray(value)) {
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path} 最多 ${schema.maxItems} 项`);
    if (schema.items) value.forEach((item, i) => validateNode(schema.items, item, `${path}[${i}]`, errors));
  }
}

/**
 * 校验并归一化入参。模型返回的 arguments 可能是 JSON 字符串，也可能是已解析对象。
 * @returns {{ ok: boolean, errors: string[], value: Record<string, any> }}
 */
function validateArgs(schema, rawArgs) {
  let value = rawArgs;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) value = {};
    else {
      try {
        value = JSON.parse(text);
      } catch {
        return { ok: false, errors: ['参数不是合法 JSON'], value: {} };
      }
    }
  }
  if (value === undefined || value === null) value = {};
  if (typeOf(value) !== 'object') {
    return { ok: false, errors: ['参数必须为对象'], value: {} };
  }
  const errors = [];
  validateNode(schema || { type: 'object', properties: {} }, value, 'args', errors);
  return { ok: errors.length === 0, errors, value };
}

function createRegistry() {
  const tools = new Map();

  function register(def) {
    if (!def || !def.name) throw new Error('工具缺少 name');
    if (typeof def.execute !== 'function') throw new Error(`工具 ${def.name} 缺少 execute`);
    tools.set(def.name, def);
  }

  function get(name) {
    return tools.get(name) || null;
  }

  function list() {
    return Array.from(tools.values());
  }

  /** OpenAI / DeepSeek tools 字段格式 */
  function openaiTools() {
    return list().map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters || { type: 'object', properties: {} }
      }
    }));
  }

  function describe() {
    return list().map((t) => ({
      name: t.name,
      label: t.label || t.name,
      readonly: t.readonly !== false,
      description: t.description
    }));
  }

  return { register, get, list, openaiTools, describe };
}

module.exports = { ToolError, validateArgs, createRegistry };

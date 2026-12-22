'use strict';
/**
 * 教师端 AI 智能体配置（方案 A：BFF 内置轻量 Agent 内核）
 *
 * 取值优先级：环境变量（YJ_DEEPSEEK_* / YJ_AI_*）> YJ_SECRETS_FILE 的 deepseek 节
 *            > 服务端本地配置文件 config/deepseek.json（或 YJ_DEEPSEEK_CONFIG 指定路径）> 默认值
 * 约束：API Key 只允许留在服务端，不写日志、不下发前端；日志只输出尾号/指纹由调用方控制。
 */
const fs = require('node:fs');
const path = require('node:path');

const LOCAL_CONFIG_FILE = path.join(__dirname, '..', 'config', 'deepseek.json');

const DEFAULTS = {
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  maxSteps: 6,
  timeoutMs: 45000,
  toolTimeoutMs: 12000,
  dailyLimit: 200,
  temperature: 0.2,
  maxObservationChars: 2400,
  maxSessionTurns: 4,
  actionTtlMs: 5 * 60 * 1000,
  maxToolCallsPerStep: 4,
  singleRequestTimeoutMs: 30000
};

/**
 * 读取本地 DeepSeek 配置文件（服务端专用，不进前端 / 版本库）。
 * 文件格式：{ "apiKey": "sk-...", "baseUrl": "", "model": "" }
 */
function readLocalConfig(file) {
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object') return null;
    return {
      apiKey: String(doc.apiKey || '').trim(),
      baseUrl: String(doc.baseUrl || '').trim(),
      model: String(doc.model || '').trim()
    };
  } catch {
    return null;
  }
}

function resolveLocalConfigFile(env = process.env) {
  const explicit = String(env.YJ_DEEPSEEK_CONFIG || '').trim();
  return explicit || LOCAL_CONFIG_FILE;
}

function toInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   secrets?: { deepseek?: { apiKey?: string, baseUrl?: string, model?: string } },
 *   localFile?: string
 * }} [opts]
 * localFile 缺省时不读取本地文件（避免测试环境意外命中本机 Key）；
 * 生产入口 createAiAgent 会显式传入 resolveLocalConfigFile() 的结果。
 */
function loadConfig(opts = {}) {
  const env = opts.env || process.env;
  const ds = (opts.secrets && opts.secrets.deepseek) || {};
  const local = readLocalConfig(opts.localFile) || {};
  const apiKey = String(env.YJ_DEEPSEEK_API_KEY || ds.apiKey || local.apiKey || '').trim();
  const baseUrl = String(env.YJ_DEEPSEEK_BASE_URL || ds.baseUrl || local.baseUrl || DEFAULTS.baseUrl)
    .trim()
    .replace(/\/+$/, '');
  const model = String(env.YJ_DEEPSEEK_MODEL || ds.model || local.model || DEFAULTS.model).trim();
  const enabled = String(env.YJ_AI_AGENT_ENABLED === undefined ? '1' : env.YJ_AI_AGENT_ENABLED) !== '0';
  return {
    enabled,
    available: enabled && Boolean(apiKey),
    apiKey,
    baseUrl,
    model,
    maxSteps: toInt(env.YJ_AI_MAX_STEPS, DEFAULTS.maxSteps, 1, 10),
    timeoutMs: toInt(env.YJ_AI_TIMEOUT_MS, DEFAULTS.timeoutMs, 5000, 120000),
    dailyLimit: toInt(env.YJ_AI_DAILY_LIMIT, DEFAULTS.dailyLimit, 1, 100000),
    maxObservationChars: toInt(env.YJ_AI_MAX_OBSERVATION_CHARS, DEFAULTS.maxObservationChars, 400, 8000),
    toolTimeoutMs: toInt(env.YJ_AI_TOOL_TIMEOUT_MS, DEFAULTS.toolTimeoutMs, 1000, 60000),
    singleRequestTimeoutMs: DEFAULTS.singleRequestTimeoutMs,
    temperature: DEFAULTS.temperature,
    maxSessionTurns: DEFAULTS.maxSessionTurns,
    actionTtlMs: DEFAULTS.actionTtlMs,
    maxToolCallsPerStep: DEFAULTS.maxToolCallsPerStep
  };
}

/** 日志用：只暴露末 4 位，防止密钥明文进日志 */
function maskKey(key) {
  const s = String(key || '');
  if (!s) return '(未配置)';
  return s.length <= 4 ? '****' : `****${s.slice(-4)}`;
}

function describeConfig(config) {
  return `enabled=${config.enabled} available=${config.available} baseUrl=${config.baseUrl} model=${config.model} `
    + `maxSteps=${config.maxSteps} timeoutMs=${config.timeoutMs} dailyLimit=${config.dailyLimit} key=${maskKey(config.apiKey)}`;
}

module.exports = { DEFAULTS, loadConfig, maskKey, describeConfig, readLocalConfig, resolveLocalConfigFile, LOCAL_CONFIG_FILE };

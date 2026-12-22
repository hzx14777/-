'use strict';
/**
 * 题目难度标识与分层
 *
 * 组卷计分已不再使用难度配比，分值仅按题型统一规划；
 * 本文件用于标识每题难度标签（AI 评分优先，本地复杂度兜底），并保留旧版分层函数兼容历史调用。
 *
 * 题库题目暂无难度标签，按题目复杂度在同题型内排序后，按管理员设定的
 * 简单 / 中档 / 困难 百分比划定三档：
 * - 复杂度分由题干长度、选项文本长度、多选题答案项数、解析长度、否定/限定提示词等信号构成；
 * - 同题型内从低到高排序（同分按题目 id 升序，保证稳定可复现）；
 * - 分档容量用最大余数法（与分值桶拆分同一函数）计算，整档边界清晰；
 * - 抽题时从各档题目池中优先高频错题、档内随机，保证题量与比例一致。
 */
const { allocByRatio, PAPER_DIFFICULTY_LEVELS } = require('./paper-score');

const OBJECTIVE_TYPES = ['single', 'multiple', 'judge'];
const CUE_PATTERN = /不属于|不正确|错误|除外|至少|最多|最|之一|不包含|不包括|直接|根本|首要/g;

/** 题目复杂度分（越高越难），纯本地确定性计算 */
function questionComplexity(q) {
  if (!q || typeof q !== 'object') return 0;
  const stem = String(q.stem || '');
  const options = Array.isArray(q.options) ? q.options : [];
  const optText = options
    .map((o) => (typeof o === 'string' ? o : (o && (o.content ?? o.text ?? o.label ?? '')) || ''))
    .join('');
  const analysis = String(q.analysis || '');
  let score = Math.min(40, stem.length * 0.5) + Math.min(24, optText.length * 0.06) + Math.min(24, analysis.length * 0.1);

  let ansCount = 0;
  if (Array.isArray(q.answer)) {
    ansCount = q.answer.length;
  } else if (typeof q.answer === 'string') {
    const raw = q.answer.replace(/[\s,，、;；]/g, '');
    if (raw.length > 1 && !/^(正确|错误|对|错|true|false)$/i.test(raw)) ansCount = raw.length;
  }
  if (q.type === 'multiple' && ansCount > 1) score += (ansCount - 1) * 5;

  const cues = (stem.match(CUE_PATTERN) || []).length;
  score += Math.min(12, cues * 4);
  if (q.type === 'essay') score += Math.min(30, stem.length * 0.2);
  return Math.round(score * 100) / 100;
}

/**
 * 从 AI 评分表（qid -> 1..5 分）取某题难度分；分数无效返回 null。
 * 支持数值、{score} 或 {difficulty} 三种形态，兼容前端透传与缓存结构。
 */
function aiScoreOf(aiScores, qid) {
  if (!aiScores || typeof aiScores !== 'object') return null;
  const raw = aiScores[String(qid)];
  if (raw === undefined || raw === null) return null;
  const n = Number(typeof raw === 'object' ? (raw.score ?? raw.difficulty ?? raw.d) : raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * 按题型把题库题目分为 简单/中档/困难 三档。
 * - 传入 aiScores（qid -> 1..5 分）时，优先按 AI 评分从低到高排序：分数越低越简单、越高越困难；
 *   仅当某题无 AI 分时才回退本地复杂度，保证 AI 评判真正决定分档。
 * - 未传 aiScores 时完全使用本地复杂度（兼容旧调用与离线兜底）。
 * @param {Array<object>} allQuestions
 * @param {{single?:{easy:number,medium:number,hard:number},multiple?:any,judge?:any}} ratios
 * @param {Record<string, number|object>} [aiScores]
 * @returns {{map: Map<string, 'easy'|'medium'|'hard'>, pools: Record<string, Record<string, Array<object>>>, caps: Record<string, {easy:number,medium:number,hard:number}>, source: 'ai'|'local', aiScored: number}}
 */
function classifyQuestions(allQuestions, ratios, aiScores) {
  const byType = { single: [], multiple: [], judge: [] };
  (Array.isArray(allQuestions) ? allQuestions : []).forEach((q) => {
    if (q && byType[q.type]) byType[q.type].push(q);
  });
  const map = new Map();
  const pools = {};
  const caps = {};
  let aiScored = 0;
  /* 预计算排序键，避免 sort 比较器重复调用导致计数膨胀 */
  const keyOf = new Map();
  for (const q of (Array.isArray(allQuestions) ? allQuestions : [])) {
    const ai = aiScoreOf(aiScores, q.id);
    if (ai !== null) {
      keyOf.set(q.id, ai); // AI 分 1..5，越低越简单
      aiScored += 1;
    } else {
      keyOf.set(q.id, 10 + questionComplexity(q)); // 无 AI 分者排在 AI 分之后，用复杂度兜底
    }
  }
  const sortKey = (q) => keyOf.get(q.id) || 0;
  for (const t of OBJECTIVE_TYPES) {
    const arr = byType[t].slice().sort((a, b) => {
      const diff = sortKey(a) - sortKey(b);
      if (Math.abs(diff) > 1e-9) return diff;
      return String(a.id).localeCompare(String(b.id));
    });
    const split = allocByRatio(arr.length, (ratios && ratios[t]) || { easy: 50, medium: 30, hard: 20 });
    pools[t] = { easy: [], medium: [], hard: [] };
    caps[t] = split;
    let idx = 0;
    for (const l of PAPER_DIFFICULTY_LEVELS) {
      for (let k = 0; k < split[l]; k += 1) {
        const q = arr[idx];
        idx += 1;
        map.set(String(q.id), l);
        pools[t][l].push(q);
      }
    }
  }
  return { map, pools, caps, source: aiScored > 0 ? 'ai' : 'local', aiScored };
}


/** 由 AI 评分（1..5）或本地复杂度直接标识单题难度，不依赖任何配比 */
function difficultyLevelOf(score, q) {
  if (score !== null && score !== undefined && Number.isFinite(Number(score))) {
    const v = Number(score);
    if (v <= 2) return 'easy';
    if (v >= 4) return 'hard';
    return 'medium';
  }
  const c = questionComplexity(q);
  if (c < 22) return 'easy';
  if (c < 40) return 'medium';
  return 'hard';
}

/**
 * 为题库每题标识 difficulty（仅用于展示，不影响抽题与计分）。
 * - 有 AI 评分时按评分分档：1–2 简单、3 中档、4–5 困难；
 * - 无 AI 分时按题目复杂度兜底。
 */
function classifyByDifficulty(allQuestions, aiScores) {
  const map = new Map();
  let aiScored = 0;
  for (const q of (Array.isArray(allQuestions) ? allQuestions : [])) {
    const score = aiScoreOf(aiScores, q.id);
    if (score !== null) aiScored += 1;
    map.set(String(q.id), difficultyLevelOf(score, q));
  }
  return { map, source: aiScored > 0 ? 'ai' : 'local', aiScored };
}

module.exports = {
  OBJECTIVE_TYPES,
  CUE_PATTERN,
  questionComplexity,
  aiScoreOf,
  classifyQuestions,
  difficultyLevelOf,
  classifyByDifficulty
};

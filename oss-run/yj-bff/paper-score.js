'use strict';
/**
 * 试卷分值规划（题量 + 目标总分 → 各题型统一单题分值）
 * 与前端 exam-front-react/src/utils/paperScorePlan.ts 保持完全一致的规则与结果（确定性 DP）。
 *
 * 计分规则：
 * - 题型基准权重：单选 4 / 多选 6 / 判断 2 / 论述 15；
 * - 不再设置难度配比，也不再按题目难度区分分值；
 * - 同一题型下所有题目使用完全相同的单题分；
 * - 每题分为 1–100 的整数，动态规划最小化 Σ 题量 × (单题分 − 理想分)²，保证合计精确等于目标总分；
 * - 理想单题分 = 题型基准权重 × 目标总分 ÷ Σ(题量 × 题型基准权重)；
 * - 目标总分缺省时沿用基准分值 4/6/2/15（各题型统一，总分自动累计）。
 */
const PAPER_SCORE_TYPES = ['single', 'multiple', 'judge', 'essay'];
const PAPER_SCORE_WEIGHTS = { single: 4, multiple: 6, judge: 2, essay: 15 };
const PAPER_SCORE_MIN_UNIT = 1;
const PAPER_SCORE_MAX_UNIT = 100;
const PAPER_SCORE_MAX_TOTAL = 1000;
const SOLVE_INF = Number.POSITIVE_INFINITY;

function normalizeCounts(countsInput) {
  const counts = {};
  for (const t of PAPER_SCORE_TYPES) {
    const rawVal = countsInput ? countsInput[t] : 0;
    const raw = rawVal === undefined || rawVal === null || rawVal === '' ? 0 : Number(rawVal);
    if (!Number.isInteger(raw) || raw < 0) return { error: '各题型题量必须为不小于 0 的整数' };
    counts[t] = raw;
  }
  return { counts };
}

/** 统计各题型题量必须为正导致的最小总分 */
function buildView(counts, unitScores, parity) {
  const scoreTable = {};
  const subtotals = {};
  let totalScore = 0;
  let totalQuestions = 0;
  for (const t of PAPER_SCORE_TYPES) {
    const u = Number(unitScores[t]) || 0;
    scoreTable[t] = u;
    subtotals[t] = counts[t] * u;
    totalScore += subtotals[t];
    totalQuestions += counts[t];
  }
  return { unitScores, scoreTable, subtotals, totalScore, totalQuestions, parity };
}

/** 按题型做整数动态规划：求各题型单题分（1–100），使合计精确等于目标总分且尽量贴近基准权重比例 */
function solveScoreDP(active, target, ideal) {
  let dp = new Array(target + 1).fill(SOLVE_INF);
  dp[0] = 0;
  const parents = [];
  for (const b of active) {
    const n = b.count;
    const limit = Math.min(PAPER_SCORE_MAX_UNIT, Math.floor(target / n));
    const ndp = new Array(target + 1).fill(SOLVE_INF);
    const parS = new Int32Array(target + 1).fill(-1);
    const parU = new Int16Array(target + 1);
    if (limit >= PAPER_SCORE_MIN_UNIT) {
      for (let s = 0; s <= target; s += 1) {
        const base = dp[s];
        if (base === SOLVE_INF) continue;
        for (let u = PAPER_SCORE_MIN_UNIT; u <= limit; u += 1) {
          const ns = s + u * n;
          if (ns > target) break;
          const diff = u - ideal[b.type];
          const cost = base + n * diff * diff;
          if (cost < ndp[ns] - 1e-9) {
            ndp[ns] = cost;
            parS[ns] = s;
            parU[ns] = u;
          }
        }
      }
    }
    parents.push({ parS, parU });
    dp = ndp;
  }
  if (dp[target] === SOLVE_INF) return null;
  const result = {};
  let cur = target;
  for (let i = active.length - 1; i >= 0; i -= 1) {
    const { parS, parU } = parents[i];
    result[active[i].type] = parU[cur];
    cur = parS[cur];
  }
  return result;
}

/**
 * 由各题型题量 + 目标总分规划统一单题分值表。
 * 兼容旧参数 ratiosInput / caps：一律忽略，不再参与计分。
 */
function allocatePaperScoreTable(countsInput, targetInput, _ratiosInput, _caps) {
  const norm = normalizeCounts(countsInput);
  if (norm.error) return norm;
  const { counts } = norm;

  /* 缺省总分：沿用基准单题分 4/6/2/15，总分随题量自动累计 */
  if (targetInput === undefined || targetInput === null || targetInput === '') {
    return buildView(counts, { ...PAPER_SCORE_WEIGHTS }, 'base');
  }

  let totalQuestions = 0;
  for (const t of PAPER_SCORE_TYPES) totalQuestions += counts[t];
  if (totalQuestions <= 0) return { error: '试卷至少需要 1 道题' };

  const raw = Number(targetInput);
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) return { error: '总分需为不小于 1 的整数' };
  const target = raw;
  const minPossible = totalQuestions * PAPER_SCORE_MIN_UNIT;
  const maxPossible = Math.min(PAPER_SCORE_MAX_TOTAL, totalQuestions * PAPER_SCORE_MAX_UNIT);
  if (target < minPossible) {
    return { error: `总分不能低于 ${minPossible} 分（当前 ${totalQuestions} 题，每题至少 ${PAPER_SCORE_MIN_UNIT} 分）` };
  }
  if (target > maxPossible) {
    return { error: `总分不能超过 ${maxPossible} 分（当前 ${totalQuestions} 题，每题最高 ${PAPER_SCORE_MAX_UNIT} 分）` };
  }

  const active = [];
  let weightSum = 0;
  for (const t of PAPER_SCORE_TYPES) {
    if (counts[t] > 0) {
      active.push({ type: t, count: counts[t] });
      weightSum += counts[t] * PAPER_SCORE_WEIGHTS[t];
    }
  }
  const ideal = {};
  for (const b of active) ideal[b.type] = (PAPER_SCORE_WEIGHTS[b.type] * target) / weightSum;

  const solved = solveScoreDP(active, target, ideal);
  if (!solved) return { error: `当前题量组合下无法将总分设为 ${target} 分，请调整总分或题量` };

  const unitScores = { single: 0, multiple: 0, judge: 0, essay: 0 };
  for (const b of active) unitScores[b.type] = solved[b.type];
  const view = buildView(counts, unitScores, 'weighted');
  return { ...view, totalScore: target };
}

/** 兼容旧调用：旧版按难度桶传题量，现按题型汇总后使用统一题量规划 */
function allocatePaperScoreTableFromBuckets(bucketCountsInput, targetInput) {
  const bucket = bucketCountsInput || {};
  const counts = {};
  for (const t of PAPER_SCORE_TYPES) {
    let n = Number(bucket[t]) || 0;
    if (t !== 'essay') {
      for (const level of ['easy', 'medium', 'hard']) n += Number(bucket[`${t}.${level}`]) || 0;
    }
    if (!Number.isInteger(n) || n < 0) return { error: '各题型题量必须为不小于 0 的整数' };
    counts[t] = n;
  }
  return allocatePaperScoreTable(counts, targetInput);
}

module.exports = {
  allocatePaperScoreTable,
  allocatePaperScoreTableFromBuckets,
  PAPER_SCORE_TYPES,
  PAPER_SCORE_WEIGHTS,
  PAPER_SCORE_MIN_UNIT,
  PAPER_SCORE_MAX_UNIT,
  PAPER_SCORE_MAX_TOTAL
};

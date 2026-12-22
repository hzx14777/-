/**
 * 题目难度分层（离线演示引擎使用；规则与后端 yj-bff/paper-difficulty.js 完全一致）
 * 按题目复杂度在同题型内排序后，按 简单/中档/困难 百分比划定三档，供离线组卷抽题。
 */
export type PaperDifficultyLevel = 'easy' | 'medium' | 'hard';
export type PaperDifficultyRatio = Record<PaperDifficultyLevel, number>;
export type PaperDifficultyRatios = Record<'single' | 'multiple' | 'judge', PaperDifficultyRatio>;

export const PAPER_DIFFICULTY_LEVELS_LOCAL: PaperDifficultyLevel[] = ['easy', 'medium', 'hard'];

/** 最大余数法把 n 道题按百分比拆成三档（仅兼容历史分层调用） */
export function allocByRatio(n: number, ratio?: Partial<PaperDifficultyRatio> | null): PaperDifficultyRatio {
  const count = Math.max(0, Math.floor(Number(n) || 0));
  const raw = PAPER_DIFFICULTY_LEVELS_LOCAL.map((l) => (count * (Number(ratio && ratio[l]) || 0)) / 100);
  const out = raw.map((v) => Math.floor(v + 1e-9));
  let rem = count - out.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v + 1e-9) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; k < order.length && rem > 0; k += 1) {
    out[order[k].i] += 1;
    rem -= 1;
  }
  return { easy: out[0], medium: out[1], hard: out[2] };
}
const CUE_PATTERN = /不属于|不正确|错误|除外|至少|最多|最|之一|不包含|不包括|直接|根本|首要/g;

/** 题目复杂度分（越高越难），纯本地确定性计算 */
export function questionComplexity(q: any): number {
  if (!q || typeof q !== 'object') return 0;
  const stem = String(q.stem || '');
  const options = Array.isArray(q.options) ? q.options : [];
  const optText = options
    .map((o: any) => (typeof o === 'string' ? o : (o && (o.content ?? o.text ?? o.label ?? '')) || ''))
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

/** 从 AI 评分表取难度分；兼容数值、{score}、{difficulty} 形态 */
function aiScoreOf(aiScores: Record<string, any> | null | undefined, qid: string): number | null {
  if (!aiScores || typeof aiScores !== 'object') return null;
  const raw = aiScores[String(qid)];
  if (raw === undefined || raw === null) return null;
  const n = Number(typeof raw === 'object' ? (raw.score ?? raw.difficulty ?? raw.d) : raw);
  return Number.isFinite(n) ? n : null;
}

/** 按题型把题目分为 简单/中档/困难 三档；传入 aiScores 时按 AI 分排序分档，否则按本地复杂度 */
export function classifyQuestions(allQuestions: any[], ratios: PaperDifficultyRatios, aiScores?: Record<string, any> | null) {
  const byType: Record<'single' | 'multiple' | 'judge', any[]> = { single: [], multiple: [], judge: [] };
  (Array.isArray(allQuestions) ? allQuestions : []).forEach((q: any) => {
    if (q && byType[q.type as 'single' | 'multiple' | 'judge']) byType[q.type as 'single' | 'multiple' | 'judge'].push(q);
  });
  const map = new Map<string, PaperDifficultyLevel>();
  const pools: Record<'single' | 'multiple' | 'judge', Record<PaperDifficultyLevel, any[]>> = {
    single: { easy: [], medium: [], hard: [] },
    multiple: { easy: [], medium: [], hard: [] },
    judge: { easy: [], medium: [], hard: [] }
  };
  const caps: Record<'single' | 'multiple' | 'judge', Record<PaperDifficultyLevel, number>> = {
    single: { easy: 0, medium: 0, hard: 0 },
    multiple: { easy: 0, medium: 0, hard: 0 },
    judge: { easy: 0, medium: 0, hard: 0 }
  };
  const keyOf = new Map<string, number>();
  let aiScored = 0;
  for (const q of (Array.isArray(allQuestions) ? allQuestions : [])) {
    const ai = aiScoreOf(aiScores, String(q.id));
    if (ai !== null) {
      keyOf.set(String(q.id), ai);
      aiScored += 1;
    } else {
      keyOf.set(String(q.id), 10 + questionComplexity(q));
    }
  }
  for (const t of ['single', 'multiple', 'judge'] as const) {
    const arr = byType[t].slice().sort((a: any, b: any) => {
      const diff = (keyOf.get(String(a.id)) || 0) - (keyOf.get(String(b.id)) || 0);
      if (Math.abs(diff) > 1e-9) return diff;
      return String(a.id).localeCompare(String(b.id));
    });
    const split = allocByRatio(arr.length, ratios[t]);
    caps[t] = split;
    let idx = 0;
    for (const l of PAPER_DIFFICULTY_LEVELS_LOCAL) {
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
export function difficultyLevelOf(score: number | null | undefined, q: any): PaperDifficultyLevel {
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
export function classifyByDifficulty(
  allQuestions: any[],
  aiScores?: Record<string, any> | null
): { map: Map<string, PaperDifficultyLevel>; source: 'ai' | 'local'; aiScored: number } {
  const map = new Map<string, PaperDifficultyLevel>();
  let aiScored = 0;
  for (const q of Array.isArray(allQuestions) ? allQuestions : []) {
    let score: number | null = null;
    if (aiScores && typeof aiScores === 'object' && q) {
      const raw = aiScores[String(q.id)];
      if (raw !== undefined && raw !== null) {
        const n = Number(typeof raw === 'object' ? (raw.score ?? raw.difficulty ?? raw.d) : raw);
        if (Number.isFinite(n)) score = n;
      }
    }
    if (score !== null) aiScored += 1;
    map.set(String(q.id), difficultyLevelOf(score, q));
  }
  return { map, source: aiScored > 0 ? 'ai' : 'local', aiScored };
}

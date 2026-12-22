/**
 * 学生端考试 · 异常作答监测公共模块（PC 与移动端 Web 共用）
 *
 * 职责边界（与 yj-bff/answer-monitor.js 保持同一套判定口径）：
 * - 客户端负责采集作答变化、按服务端下发的可配置阈值识别异常信号并打包上报；
 * - 识别四类异常：
 *   1) 选择题连续多题只选同一选项（默认 5 题，按客观题顺序）；
 *   2) 选择题在同一题长时间保持同一选项（默认 120 秒，设 0 关闭）；
 *   3) 简答/填空题填写“111”“aaaa”“abcabcabc”“不知道”等无意义重复内容；
 *   4) 答案与题目明显不符（选项字母写进简答题、抄题干/其他题选项、与题干主题词零重合）；
 * - 事件按单条或批量打包（flushIntervalMs / maxBatchSize / 交卷前 flushBeforeSubmit）上报
 *   POST /api/v1/attempts/:id/answer-events；失败进入本地离线队列，恢复后带原 eventId 重试（服务端幂等）；
 * - 不阻断作答、不向学生弹出提示（监测结果仅服务端记录并转发教师端通知插件）。
 */
import { postAnswerMonitorEvents } from '../api/request';

export interface AnswerMonitorRules {
  enabled?: boolean;
  ruleVersion?: string;
  sameOptionStreakThreshold?: number;
  sameOptionDwellMs?: number;
  dwellCheckMs?: number;
  textDebounceMs?: number;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  repeatMinLength?: number;
  repeatCharRatio?: number;
  repeatPatternMinRepeats?: number;
  repeatPatternMaxUnit?: number;
  gibberishKeywords?: string[];
  mismatchMinLength?: number;
  mismatchMinStemTerms?: number;
  mismatchMaxOverlap?: number;
  mismatchCheckOtherQuestions?: boolean;
}

export interface AnswerMonitorQuestion {
  qid: string;
  type: string;
  stem: string;
  options?: any[];
}

export interface AnswerMonitorOptions {
  attemptId: string;
  source: 'pc_web' | 'mobile_web';
  questions: AnswerMonitorQuestion[];
  rules?: AnswerMonitorRules | null;
  getAnswers?: () => Record<string, any> | undefined;
}

export interface AnswerMonitor {
  start: () => void;
  stop: () => void;
  notifyAnswerChange: (qid: string, value: any) => void;
  notifyQuestionFocus: (qid: string | null | undefined) => void;
  flushBeforeSubmit: () => Promise<void>;
}

type AnomalyType =
  | 'choice_same_option_streak'
  | 'choice_same_option_dwell'
  | 'repeated_meaningless_answer'
  | 'answer_question_mismatch';

interface AnomalyEvent {
  type: 'answer_anomaly';
  eventId: string;
  anomalyType: AnomalyType;
  ruleId: AnomalyType;
  questionId: string;
  questionType: string;
  answer: any;
  occurredAt: string;
  clientSeq: number;
  source: 'pc_web' | 'mobile_web';
  sessionId: string;
  metrics: Record<string, any>;
  ruleSnapshot: Record<string, any>;
}

interface QueuedEvent {
  event: AnomalyEvent;
  queuedAt: number;
}

const DEFAULTS = {
  sameOptionStreakThreshold: 5,
  sameOptionDwellMs: 120000,
  dwellCheckMs: 5000,
  textDebounceMs: 1500,
  flushIntervalMs: 15000,
  maxBatchSize: 20,
  repeatMinLength: 3,
  repeatCharRatio: 0.8,
  repeatPatternMinRepeats: 3,
  repeatPatternMaxUnit: 6,
  gibberishKeywords: [
    '不知道', '不会', '不会做', '随便', '略', '略过', '呵呵', '哈哈', '哈哈哈', '啊啊啊',
    'test', 'tests', 'aaa', '111', '1111', 'asdf', 'asdfgh', 'qwerty', '123456', '12345678',
    'abcdef', '瞎猜', '蒙的'
  ],
  mismatchMinLength: 12,
  mismatchMinStemTerms: 2,
  mismatchMaxOverlap: 0,
  mismatchCheckOtherQuestions: true
};

const CHOICE_TYPES = new Set(['single', 'multiple', 'judge', 'choice', 'multi']);
const TEXT_TYPES = new Set(['essay', 'blank', 'short', 'fill']);

const STOP_TERMS = new Set([
  '什么', '下列', '关于', '正确', '错误', '的是', '是哪', '一项', '说法', '简述', '说明',
  '请简', '请说', '以及', '以下', '哪个', '哪些', '如何', '为什么', '是否', '属于', '不属于',
  '描述', '论述', '分析', '试述', '并说', '结合', '材料', '回答', '问题', '本题', '题目',
  '主要', '内容', '含义', '概念', '特点', '作用', '意义', '方法', '过程', '步骤', '区别', '联系',
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'which', 'from', 'are', 'was', 'were',
  'how', 'why', 'please', 'describe', 'explain', 'answer', 'question', 'following', 'about',
  'into', 'your'
]);

function randomId(prefix: string): string {
  const c: any = typeof crypto !== 'undefined' ? crypto : null;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function safeGet(storage: Storage | null, key: string): string {
  try {
    return storage ? storage.getItem(key) || '' : '';
  } catch {
    return '';
  }
}

function safeSet(storage: Storage | null, key: string, value: string): void {
  try {
    storage?.setItem(key, value);
  } catch {
    /* 隐私模式/配额满时忽略，不阻断作答 */
  }
}

function compactText(v: any): string {
  return String(v === undefined || v === null ? '' : v)
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[，。！？；：、,.!?;:"'“”‘’（）()【】[\]{}<>《》…—\-_+=*/\\|~`@#$%^&]/g, '');
}

function textOfAnswer(answer: any): string {
  if (Array.isArray(answer)) {
    return answer.map((x) => String(x === undefined || x === null ? '' : x)).filter((x) => x.trim() !== '').join(' ');
  }
  if (answer === undefined || answer === null) return '';
  if (typeof answer === 'object') return '';
  return String(answer);
}

function normalizeChoiceKey(answer: any): string {
  if (Array.isArray(answer)) {
    return Array.from(new Set(answer.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean))).sort().join(',');
  }
  const s = String(answer === undefined || answer === null ? '' : answer).trim().toUpperCase();
  return s.replace(/\s*[,，、]\s*/g, ',');
}

function isChoiceType(type: string): boolean {
  return CHOICE_TYPES.has(String(type || '').toLowerCase());
}

function isTextType(type: string): boolean {
  return TEXT_TYPES.has(String(type || '').toLowerCase());
}

function optionTextOf(question: AnswerMonitorQuestion): string {
  const opts = Array.isArray(question.options) ? question.options : [];
  return opts.map((o) => (o && typeof o === 'object' ? String(o.content || o.text || o.label || o.id || '') : String(o || ''))).join(' ');
}

function extractTerms(text: string): Set<string> {
  const s = String(text || '').toLowerCase();
  const terms = new Set<string>();
  const wordRe = /[a-z0-9]{2,}/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(s))) {
    if (!STOP_TERMS.has(m[0])) terms.add(m[0]);
  }
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!STOP_TERMS.has(run)) terms.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOP_TERMS.has(bi)) terms.add(bi);
    }
  }
  return terms;
}

function countChars(s: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const ch of s) out[ch] = (out[ch] || 0) + 1;
  return out;
}

function analyzeRepeated(answer: any, r: Required<Pick<AnswerMonitorRules,
  'repeatMinLength' | 'repeatCharRatio' | 'repeatPatternMinRepeats' | 'repeatPatternMaxUnit'>> & { gibberishKeywords: string[] }) {
  const keywords = r.gibberishKeywords.map((x) => compactText(x)).filter(Boolean);
  const parts = Array.isArray(answer)
    ? answer.map((x) => compactText(x)).filter(Boolean)
    : [compactText(answer)];
  const candidates = parts.length ? parts : [''];
  for (let partIndex = 0; partIndex < candidates.length; partIndex += 1) {
    const compact = candidates[partIndex];
    if (!compact) continue;
    if (compact.length >= r.repeatMinLength) {
      const counts = countChars(compact);
      const maxCount = Math.max(...Object.values(counts));
      const maxRatio = maxCount / compact.length;
      const uniqueChars = Object.keys(counts).length;
      const pureDigits = /^\d+$/.test(compact);
      if ((!pureDigits || uniqueChars === 1) && maxRatio >= r.repeatCharRatio) {
        return {
          matched: 'single_char_repeat',
          length: compact.length,
          uniqueChars,
          maxCharRatio: Number(maxRatio.toFixed(3)),
          topChar: Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0],
          partIndex
        };
      }
      for (let unitLen = 1; unitLen <= Math.min(r.repeatPatternMaxUnit, Math.floor(compact.length / 2)); unitLen += 1) {
        if (compact.length % unitLen !== 0) continue;
        const repeats = compact.length / unitLen;
        if (repeats < r.repeatPatternMinRepeats) continue;
        const unit = compact.slice(0, unitLen);
        let same = true;
        for (let i = 0; i < compact.length; i += 1) {
          if (compact[i] !== unit[i % unitLen]) { same = false; break; }
        }
        if (same) {
          return {
            matched: 'repeated_pattern',
            length: compact.length,
            uniqueChars,
            maxCharRatio: Number(maxRatio.toFixed(3)),
            unit,
            repeats,
            partIndex
          };
        }
      }
    }
    if (keywords.includes(compact)) {
      const counts = countChars(compact);
      return {
        matched: 'gibberish_keyword',
        length: compact.length,
        uniqueChars: Object.keys(counts).length,
        maxCharRatio: Number((Math.max(...Object.values(counts)) / compact.length).toFixed(3)),
        partIndex
      };
    }
  }
  return null;
}

function analyzeMismatch(
  question: AnswerMonitorQuestion,
  answer: any,
  allQuestions: AnswerMonitorQuestion[],
  r: Required<Pick<AnswerMonitorRules,
    'mismatchMinLength' | 'mismatchMinStemTerms' | 'mismatchMaxOverlap' | 'mismatchCheckOtherQuestions'>>
) {
  if (!question || !isTextType(question.type)) return null;
  const text = textOfAnswer(answer).trim();
  if (!text) return null;
  const compact = compactText(text);
  if (!compact) return null;
  const qtype = String(question.type || '').toLowerCase();

  if (qtype === 'essay' && /^[a-d]$/i.test(compact)) {
    return { matched: 'option_label_only', length: compact.length, answerPreview: compact.slice(0, 20) };
  }
  if (/^(?:[a-d][,，、；;/]?){2,}$/i.test(compact)) {
    return { matched: 'option_label_only', length: compact.length, answerPreview: compact.slice(0, 20) };
  }

  const stemCompact = compactText(question.stem || '');
  if (stemCompact.length >= 4 && compact.length >= 4
    && (compact === stemCompact || (compact.includes(stemCompact) && compact.length <= stemCompact.length + 8))) {
    return { matched: 'copied_stem', length: compact.length, stemLength: stemCompact.length };
  }

  if (r.mismatchCheckOtherQuestions) {
    for (let i = 0; i < allQuestions.length; i += 1) {
      const other = allQuestions[i];
      if (!other || other.qid === question.qid) continue;
      const opts = Array.isArray(other.options) ? other.options : [];
      const candidates = [other.stem, ...opts.map((o) => (o && typeof o === 'object' ? o.content || o.text || '' : o))];
      for (const cand of candidates) {
        const cc = compactText(cand);
        if (cc.length < 4) continue;
        if (compact === cc || (cc.length >= 6 && compact.includes(cc) && compact.length <= cc.length + 8)) {
          return {
            matched: 'other_question_content',
            length: compact.length,
            refQuestionId: other.qid,
            refQuestionNo: i + 1
          };
        }
      }
    }
  }

  if (compact.length < r.mismatchMinLength) return null;
  const stemTerms = extractTerms(`${question.stem || ''} ${optionTextOf(question)}`);
  if (stemTerms.size < r.mismatchMinStemTerms) return null;
  let overlap = 0;
  const matched: string[] = [];
  stemTerms.forEach((term) => {
    if (compact.includes(term)) {
      overlap += 1;
      if (matched.length < 5) matched.push(term);
    }
  });
  if (overlap <= r.mismatchMaxOverlap) {
    return {
      matched: 'no_topic_overlap',
      length: compact.length,
      stemTermCount: stemTerms.size,
      overlapCount: overlap,
      mismatchMinLength: r.mismatchMinLength,
      mismatchMaxOverlap: r.mismatchMaxOverlap
    };
  }
  return null;
}

function sanitizeAnswer(answer: any): any {
  if (Array.isArray(answer)) return answer.slice(0, 10).map((x) => String(x === undefined || x === null ? '' : x).slice(0, 500));
  if (answer === undefined || answer === null) return '';
  if (typeof answer === 'number' || typeof answer === 'boolean') return String(answer);
  return String(answer).slice(0, 1000);
}

function normalizeRules(raw?: Partial<AnswerMonitorRules> | null) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (v: any, fallback: number, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    sameOptionStreakThreshold: Math.floor(num(r.sameOptionStreakThreshold, DEFAULTS.sameOptionStreakThreshold, 2, 100)),
    sameOptionDwellMs: Math.floor(num(r.sameOptionDwellMs, DEFAULTS.sameOptionDwellMs, 0, 24 * 3600 * 1000)),
    dwellCheckMs: Math.floor(num(r.dwellCheckMs, DEFAULTS.dwellCheckMs, 500, 60000)),
    textDebounceMs: Math.floor(num(r.textDebounceMs, DEFAULTS.textDebounceMs, 200, 10000)),
    flushIntervalMs: Math.floor(num(r.flushIntervalMs, DEFAULTS.flushIntervalMs, 1000, 120000)),
    maxBatchSize: Math.floor(num(r.maxBatchSize, DEFAULTS.maxBatchSize, 1, 200)),
    repeatMinLength: Math.floor(num(r.repeatMinLength, DEFAULTS.repeatMinLength, 2, 20)),
    repeatCharRatio: num(r.repeatCharRatio, DEFAULTS.repeatCharRatio, 0.3, 1),
    repeatPatternMinRepeats: Math.floor(num(r.repeatPatternMinRepeats, DEFAULTS.repeatPatternMinRepeats, 2, 20)),
    repeatPatternMaxUnit: Math.floor(num(r.repeatPatternMaxUnit, DEFAULTS.repeatPatternMaxUnit, 1, 20)),
    gibberishKeywords: Array.isArray(r.gibberishKeywords) && r.gibberishKeywords.length
      ? r.gibberishKeywords.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 100)
      : DEFAULTS.gibberishKeywords.slice(),
    mismatchMinLength: Math.floor(num(r.mismatchMinLength, DEFAULTS.mismatchMinLength, 2, 200)),
    mismatchMinStemTerms: Math.floor(num(r.mismatchMinStemTerms, DEFAULTS.mismatchMinStemTerms, 1, 20)),
    mismatchMaxOverlap: Math.floor(num(r.mismatchMaxOverlap, DEFAULTS.mismatchMaxOverlap, 0, 20)),
    mismatchCheckOtherQuestions: r.mismatchCheckOtherQuestions !== false
  };
}

export function createAnswerMonitor(options: AnswerMonitorOptions): AnswerMonitor {
  const { attemptId, source, getAnswers } = options;
  const rules = normalizeRules(options.rules);
  const questions: AnswerMonitorQuestion[] = (Array.isArray(options.questions) ? options.questions : []).map((q, i) => ({
    qid: String(q.qid),
    type: String(q.type || ''),
    stem: String(q.stem || ''),
    options: Array.isArray(q.options) ? q.options : [],
    ...(q as any),
    __no: i + 1
  }));
  const byQid = new Map<string, AnswerMonitorQuestion>();
  questions.forEach((q) => byQid.set(q.qid, q));
  const objectiveQuestions = questions.filter((q) => isChoiceType(q.type));

  const sessionId = randomId('asess');
  const queueKey = `yj_answer_monitor_queue_${attemptId}`;
  const seqKey = `yj_answer_monitor_seq_${attemptId}`;
  const localStore = typeof localStorage !== 'undefined' ? localStorage : null;
  const seqStore = typeof sessionStorage !== 'undefined' ? sessionStorage : null;

  const localAnswers: Record<string, any> = { ...((getAnswers && getAnswers()) || {}) };
  const emittedKeys = new Set<string>();
  const textTimers = new Map<string, ReturnType<typeof setTimeout>>();

  let started = false;
  let stopped = false;
  let flushing = false;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let dwellTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeQid: string | null = null;
  let dwell: { qid: string; option: string; since: number; locked: boolean } | null = null;

  function nextSeq(): number {
    const cur = Number(safeGet(seqStore, seqKey)) || 0;
    const next = cur + 1;
    safeSet(seqStore, seqKey, String(next));
    return next;
  }

  function readQueue(): QueuedEvent[] {
    const raw = safeGet(localStore, queueKey);
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function writeQueue(list: QueuedEvent[]): void {
    safeSet(localStore, queueKey, JSON.stringify(list.slice(-200)));
  }

  function enqueue(events: AnomalyEvent[]): void {
    const list = readQueue();
    const ids = new Set(list.map((x) => x.event.eventId));
    const now = Date.now();
    events.forEach((ev) => {
      if (!ids.has(ev.eventId)) list.push({ event: ev, queuedAt: now });
    });
    writeQueue(list);
  }

  function removeFromQueue(ids: Set<string>): void {
    const list = readQueue();
    const left = list.filter((q) => !ids.has(q.event.eventId));
    if (left.length !== list.length) writeQueue(left);
  }

  async function flushQueue(opts: { keepalive?: boolean; final?: boolean } = {}): Promise<void> {
    if (stopped && !opts.final) return;
    if (flushing) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (!opts.final) scheduleRetry(8000);
      return;
    }
    flushing = true;
    try {
      const maxRounds = opts.final ? 10 : Math.ceil(rules.maxBatchSize / rules.maxBatchSize);
      for (let round = 0; round < maxRounds; round += 1) {
        const list = readQueue();
        if (!list.length) break;
        const batch = list.slice(0, rules.maxBatchSize);
        const events = batch.map((q) => q.event);
        const batchId = `amb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        try {
          await postAnswerMonitorEvents(attemptId, events, {
            keepalive: !!opts.keepalive,
            batchId,
            channel: opts.final ? 'final_flush' : 'batch'
          });
          removeFromQueue(new Set(events.map((e) => e.eventId)));
        } catch {
          if (!opts.final) scheduleRetry(5000);
          break;
        }
        if (list.length <= rules.maxBatchSize) break;
      }
    } finally {
      flushing = false;
    }
  }

  function scheduleRetry(delay = 5000): void {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushQueue();
    }, delay);
  }

  function emitAnomaly(
    anomalyType: AnomalyType,
    question: AnswerMonitorQuestion,
    answer: any,
    metrics: Record<string, any>,
    ruleSnapshot: Record<string, any>,
    dedupeKey: string
  ): void {
    if (stopped) return;
    const key = `${question.qid}|${dedupeKey}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    const ev: AnomalyEvent = {
      type: 'answer_anomaly',
      eventId: randomId('aae'),
      anomalyType,
      ruleId: anomalyType,
      questionId: question.qid,
      questionType: question.type,
      answer: sanitizeAnswer(answer),
      occurredAt: new Date().toISOString(),
      clientSeq: nextSeq(),
      source,
      sessionId,
      metrics,
      ruleSnapshot
    };
    enqueue([ev]);
    if (readQueue().length >= rules.maxBatchSize) void flushQueue();
  }

  function evaluateText(qid: string): void {
    const q = byQid.get(qid);
    if (!q || !isTextType(q.type)) return;
    const answer = localAnswers[qid];
    const repeated = analyzeRepeated(answer, rules);
    if (repeated) {
      emitAnomaly(
        'repeated_meaningless_answer',
        q,
        answer,
        { ...repeated, threshold: rules.repeatMinLength },
        {
          repeatMinLength: rules.repeatMinLength,
          repeatCharRatio: rules.repeatCharRatio,
          repeatPatternMinRepeats: rules.repeatPatternMinRepeats,
          repeatPatternMaxUnit: rules.repeatPatternMaxUnit
        },
        'repeated_meaningless_answer'
      );
      return;
    }
    const mismatch = analyzeMismatch(q, answer, questions, rules);
    if (mismatch) {
      emitAnomaly(
        'answer_question_mismatch',
        q,
        answer,
        mismatch,
        {
          mismatchMinLength: rules.mismatchMinLength,
          mismatchMinStemTerms: rules.mismatchMinStemTerms,
          mismatchMaxOverlap: rules.mismatchMaxOverlap,
          mismatchCheckOtherQuestions: rules.mismatchCheckOtherQuestions
        },
        'answer_question_mismatch'
      );
    }
  }

  function evaluateStreak(): void {
    const threshold = rules.sameOptionStreakThreshold;
    let run: { q: AnswerMonitorQuestion; key: string }[] = [];
    const flushRun = () => {
      if (run.length >= threshold) {
        const key = run[0].key;
        for (let pos = threshold - 1; pos < run.length; pos += threshold) {
          const cur = run[pos];
          const len = pos + 1;
          const answer = localAnswers[cur.q.qid];
          emitAnomaly(
            'choice_same_option_streak',
            cur.q,
            answer,
            {
              consecutiveCount: len,
              option: key,
              threshold,
              questionIds: run.slice(0, len).map((x) => x.q.qid)
            },
            { sameOptionStreakThreshold: threshold, option: key },
            `choice_same_option_streak|${key}|${len}`
          );
        }
      }
      run = [];
    };
    for (const q of objectiveQuestions) {
      const key = normalizeChoiceKey(localAnswers[q.qid]);
      if (!key) { flushRun(); continue; }
      if (run.length && run[run.length - 1].key === key) run.push({ q, key });
      else {
        flushRun();
        run = [{ q, key }];
      }
    }
    flushRun();
  }

  function resetDwell(): void {
    if (!activeQid) { dwell = null; return; }
    const q = byQid.get(activeQid);
    if (!q || !isChoiceType(q.type) || rules.sameOptionDwellMs <= 0) { dwell = null; return; }
    const key = normalizeChoiceKey(localAnswers[q.qid]);
    if (!key) { dwell = null; return; }
    if (!dwell || dwell.qid !== q.qid || dwell.option !== key) {
      dwell = { qid: q.qid, option: key, since: Date.now(), locked: false };
    }
  }

  function checkDwell(): void {
    if (stopped || !activeQid || rules.sameOptionDwellMs <= 0) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const q = byQid.get(activeQid);
    if (!q || !isChoiceType(q.type)) return;
    const key = normalizeChoiceKey(localAnswers[q.qid]);
    if (!key) { dwell = null; return; }
    if (!dwell || dwell.qid !== q.qid || dwell.option !== key) {
      dwell = { qid: q.qid, option: key, since: Date.now(), locked: false };
      return;
    }
    if (dwell.locked) return;
    const elapsed = Date.now() - dwell.since;
    if (elapsed >= rules.sameOptionDwellMs) {
      dwell.locked = true;
      const answer = localAnswers[q.qid];
      emitAnomaly(
        'choice_same_option_dwell',
        q,
        answer,
        {
          dwellMs: elapsed,
          dwellSeconds: Math.round(elapsed / 1000),
          option: key,
          thresholdMs: rules.sameOptionDwellMs
        },
        { sameOptionDwellMs: rules.sameOptionDwellMs, option: key },
        `choice_same_option_dwell|${key}`
      );
    }
  }

  function onVisibility(): void {
    if (stopped) return;
    if (typeof document !== 'undefined' && document.hidden) {
      if (dwell) dwell.locked = true;
      void flushQueue({ keepalive: true });
    } else if (activeQid) {
      dwell = null;
      resetDwell();
    }
  }

  function onPageHide(): void {
    flushQueuedKeepalive();
  }

  function flushQueuedKeepalive(): void {
    const list = readQueue();
    if (!list.length) return;
    /* 页面卸载/提交前用 keepalive 尝试发出（不等响应，失败保留本地队列下次补偿） */
    const batch = list.slice(0, rules.maxBatchSize);
    const ids = new Set(batch.map((q) => q.event.eventId));
    postAnswerMonitorEvents(attemptId, batch.map((q) => q.event), {
      keepalive: true,
      batchId: `amb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      channel: 'keepalive'
    }).then(() => removeFromQueue(ids)).catch(() => {});
  }

  function onOnline(): void {
    void flushQueue();
  }

  function start(): void {
    if (started || stopped) return;
    started = true;
    if (options.rules && options.rules.enabled === false) return;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('beforeunload', onPageHide);
      window.addEventListener('online', onOnline);
    }
    flushTimer = setInterval(() => { void flushQueue(); }, rules.flushIntervalMs);
    if (rules.sameOptionDwellMs > 0) {
      dwellTimer = setInterval(checkDwell, rules.dwellCheckMs);
    }
    void flushQueue();
  }

  function stop(): void {
    if (stopped) return;
    /* 停止前立即把待发事件补发出去（同步触发一次 keepalive，页面跳转也能送达） */
    flushQueuedKeepalive();
    stopped = true;
    if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
    if (dwellTimer) { clearInterval(dwellTimer); dwellTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    textTimers.forEach((t) => clearTimeout(t));
    textTimers.clear();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      window.removeEventListener('online', onOnline);
    }
  }

  function notifyAnswerChange(qid: string, value: any): void {
    if (stopped) return;
    localAnswers[qid] = value;
    const q = byQid.get(qid);
    if (!q) return;
    if (isChoiceType(q.type)) {
      evaluateStreak();
      if (activeQid === qid) resetDwell();
      return;
    }
    if (isTextType(q.type)) {
      const prev = textTimers.get(qid);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        textTimers.delete(qid);
        evaluateText(qid);
      }, rules.textDebounceMs);
      textTimers.set(qid, timer);
    }
  }

  function notifyQuestionFocus(qid: string | null | undefined): void {
    if (stopped) return;
    activeQid = qid ? String(qid) : null;
    dwell = null;
    resetDwell();
  }

  async function flushBeforeSubmit(): Promise<void> {
    if (stopped) return;
    /* 交卷前立即评估所有文本题（不等输入防抖），并清空待发送队列 */
    textTimers.forEach((t, qid) => {
      clearTimeout(t);
      textTimers.delete(qid);
      evaluateText(qid);
    });
    for (const q of questions) {
      if (isTextType(q.type) && localAnswers[q.qid] !== undefined) evaluateText(q.qid);
    }
    if (rules.sameOptionDwellMs > 0 && activeQid) checkDwell();
    try {
      await flushQueue({ final: true });
    } catch {
      /* 提交不因埋点上报失败被阻断，服务端交卷兜底扫描会补齐确定性异常 */
    }
  }

  return { start, stop, notifyAnswerChange, notifyQuestionFocus, flushBeforeSubmit };
}

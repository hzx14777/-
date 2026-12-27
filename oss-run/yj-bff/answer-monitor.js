/**
 * 学生端考试 · 异常作答监测服务（数据埋点采集 + 服务端规则校验 + 教师端通知转发）
 *
 * 设计要点（与 proctoring.js 同风格：客户端采集信号 + 服务端权威校验与落库）：
 * 1. 识别四类异常：
 *    - choice_same_option_streak   选择题连续多题选择同一选项（默认阈值 5 题，按试卷客观题顺序判断）
 *    - choice_same_option_dwell    选择题在同一题上长时间保持同一选项（默认 120 秒，设 0 关闭）
 *    - repeated_meaningless_answer 简答/填空填写“111”“aaaa”“abcabcabc”“不知道”等无意义重复内容
 *    - answer_question_mismatch    答案与题目明显不符（选项字母写在简答题、照抄题干/其他题选项、与题干无任何主题词重合等）
 * 2. 所有阈值均可通过 config.json 的 answerMonitor 节或 YJ_ANSWER_* 环境变量配置，降低误报；
 * 3. 客户端按事件/批量打包上报 POST /api/v1/attempts/:id/answer-events，服务端按自身规则重新校验，
 *    通过后写入 DB.answerAnomalies（记录学生、考试、题目、作答时间、答案内容、异常类型、触发规则与指标）；
 * 4. 同一答卷 + 题目 + 异常类型 + 规则幂等去重，重复触发只累加次数并更新最新答案；
 * 5. 新增异常通过 notice-mq 主题 notice.answer_anomaly 转发教师端收件箱（teacherNotices，type=answer_anomaly），
 *    同一答卷合并为一条通知，内部维护 anomalies 明细列表；
 * 6. 交卷时服务端再做一次全卷确定性扫描（server_scan），兜底客户端离线/未及时上报的异常；
 * 7. 防刷量：按答卷滑动窗口限频、单请求事件数上限、单答卷异常记录上限、字段白名单与长度裁剪。
 */
'use strict';

const crypto = require('node:crypto');

const ANOMALY_TYPES = {
  choice_same_option_streak: '选择题连续同选同一选项',
  choice_same_option_dwell: '选择题长时间保持同一选项',
  repeated_meaningless_answer: '简答题无意义重复作答',
  answer_question_mismatch: '答案与题目明显不符',
  fast_submit: '极速交卷（用时过短）'
};

const QUESTION_TYPE_LABELS = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  blank: '填空题',
  essay: '简答题'
};

const CHOICE_TYPES = new Set(['single', 'multiple', 'judge', 'choice', 'multi']);
const TEXT_TYPES = new Set(['essay', 'blank', 'short', 'fill']);

const DEFAULT_GIBBERISH_KEYWORDS = [
  '不知道',
  '不会',
  '不会做',
  '随便',
  '略',
  '略过',
  '呵呵',
  '哈哈',
  '哈哈哈',
  '啊啊啊',
  'test',
  'tests',
  'aaa',
  '111',
  '1111',
  'asdf',
  'asdfgh',
  'qwerty',
  '123456',
  '12345678',
  'abcdef',
  '瞎猜',
  '蒙的'
];

const DEFAULT_STOP_TERMS = new Set([
  '什么', '下列', '关于', '正确', '错误', '的是', '是哪', '一项', '说法', '简述', '说明',
  '请简', '请说', '以及', '以下', '哪个', '哪些', '如何', '为什么', '是否', '属于', '不属于',
  '描述', '论述', '分析', '试述', '并说', '结合', '材料', '回答', '问题', '本题', '题目',
  '主要', '内容', '含义', '概念', '特点', '作用', '意义', '方法', '过程', '步骤', '区别', '联系',
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'which', 'from', 'are', 'was', 'were',
  'how', 'why', 'please', 'describe', 'explain', 'answer', 'question', 'following', 'about',
  'into', 'your'
]);

const DEFAULT_CONFIG = {
  enabled: true,
  ruleVersion: 'v1',
  sameOptionStreakThreshold: 5,
  sameOptionDwellMs: 120000,
  /* 极速交卷：整卷作答用时低于该秒数（默认 120 秒，即页面口径「<2分」；设 0 关闭该规则） */
  fastSubmitSec: 120,
  dwellCheckMs: 5000,
  textDebounceMs: 1500,
  flushIntervalMs: 15000,
  maxBatchSize: 20,
  repeatMinLength: 3,
  repeatCharRatio: 0.8,
  repeatPatternMinRepeats: 3,
  repeatPatternMaxUnit: 6,
  gibberishKeywords: DEFAULT_GIBBERISH_KEYWORDS,
  mismatchMinLength: 12,
  mismatchMinStemTerms: 2,
  mismatchMaxOverlap: 0,
  mismatchCheckOtherQuestions: true,
  rateLimitPerMinute: 120,
  maxEventsPerRequest: 50,
  maxAnomaliesPerAttempt: 100,
  notifyTeacher: true
};

function toNumber(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function toInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (min !== undefined && i < min) return min;
  if (max !== undefined && i > max) return max;
  return i;
}

function toBool(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function rand(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function compactText(v) {
  return String(v === undefined || v === null ? '' : v)
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[，。！？；：、,.!?;:"'“”‘’（）()【】\[\]{}<>《》…—\-_+=*/\\|~`@#$%^&]/g, '');
}

function textOfAnswer(answer) {
  if (Array.isArray(answer)) {
    return answer.map((x) => String(x === undefined || x === null ? '' : x)).filter((x) => x.trim() !== '').join(' ');
  }
  if (answer === undefined || answer === null) return '';
  if (typeof answer === 'object') return '';
  return String(answer);
}

function normalizeChoiceKey(answer) {
  if (Array.isArray(answer)) {
    return [...new Set(answer.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean))].sort().join(',');
  }
  const s = String(answer === undefined || answer === null ? '' : answer).trim().toUpperCase();
  return s.replace(/\s*[,，、]\s*/g, ',');
}

function isChoiceType(type) {
  return CHOICE_TYPES.has(String(type || '').toLowerCase());
}

function isTextType(type) {
  return TEXT_TYPES.has(String(type || '').toLowerCase());
}

function optionIdsOf(question) {
  const opts = Array.isArray(question && question.options) ? question.options : [];
  return opts.map((o) => (o && typeof o === 'object' ? String(o.id || o.value || o.key || '') : String(o || ''))).filter(Boolean);
}

function optionTextOf(question) {
  const opts = Array.isArray(question && question.options) ? question.options : [];
  return opts.map((o) => (o && typeof o === 'object' ? String(o.content || o.text || o.label || o.id || '') : String(o || ''))).join(' ');
}

function isValidChoiceAnswer(question, answer) {
  const ids = new Set(optionIdsOf(question).map((x) => x.toUpperCase()));
  if (!ids.size) return true;
  const key = normalizeChoiceKey(answer);
  if (!key) return true;
  const parts = key.split(',').filter(Boolean);
  return parts.every((p) => ids.has(p.toUpperCase()));
}

function extractTerms(text) {
  const s = String(text || '').toLowerCase();
  const terms = new Set();
  const wordRe = /[a-z0-9]{2,}/g;
  let m;
  while ((m = wordRe.exec(s))) {
    if (!DEFAULT_STOP_TERMS.has(m[0])) terms.add(m[0]);
  }
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!DEFAULT_STOP_TERMS.has(run)) terms.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!DEFAULT_STOP_TERMS.has(bi)) terms.add(bi);
    }
  }
  return terms;
}

/** 无意义重复内容检测（服务端与前端同一套判定口径） */
function analyzeRepeated(answer, cfg) {
  const keywords = Array.isArray(cfg.gibberishKeywords)
    ? cfg.gibberishKeywords.map((x) => compactText(x)).filter(Boolean)
    : [];
  const parts = Array.isArray(answer)
    ? answer.map((x) => compactText(x)).filter(Boolean)
    : [compactText(answer)];
  const candidates = parts.length ? parts : [''];
  for (let partIndex = 0; partIndex < candidates.length; partIndex += 1) {
    const compact = candidates[partIndex];
    if (!compact) continue;
    if (compact.length >= cfg.repeatMinLength) {
      const counts = countChars(compact);
      const maxCount = Math.max(...Object.values(counts));
      const maxRatio = maxCount / compact.length;
      const uniqueChars = Object.keys(counts).length;
      const pureDigits = /^\d+$/.test(compact);
      /* 纯数字答案：只有“全同数字”（111/1111）才按单字符重复判定，避免把 1000、10000 等正常数值误判 */
      if ((!pureDigits || uniqueChars === 1) && maxRatio >= cfg.repeatCharRatio) {
        return {
          matched: 'single_char_repeat',
          length: compact.length,
          uniqueChars,
          maxCharRatio: Number(maxRatio.toFixed(3)),
          topChar: Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0],
          partIndex
        };
      }
      for (let unitLen = 1; unitLen <= Math.min(cfg.repeatPatternMaxUnit, Math.floor(compact.length / 2)); unitLen += 1) {
        if (compact.length % unitLen !== 0) continue;
        const repeats = compact.length / unitLen;
        if (repeats < cfg.repeatPatternMinRepeats) continue;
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
      return {
        matched: 'gibberish_keyword',
        length: compact.length,
        uniqueChars: new Set(compact).size,
        maxCharRatio: Number((Math.max(...Object.values(countChars(compact))) / compact.length).toFixed(3)),
        partIndex
      };
    }
  }
  return null;
}

function countChars(s) {
  const out = {};
  for (const ch of s) out[ch] = (out[ch] || 0) + 1;
  return out;
}

/** 答案与题目明显不符检测（高精度启发式：选项字母作答、照抄题干/其他题内容、与题干完全无主题词重合） */
function analyzeMismatch(question, answer, allQuestions, cfg) {
  if (!question || !isTextType(question.type)) return null;
  const text = textOfAnswer(answer).trim();
  if (!text) return null;
  const compact = compactText(text);
  if (!compact) return null;
  const qtype = String(question.type || '').toLowerCase();

  /* 1) 简答/填空题只写选择题选项字母，如 "AB"、"A、C" */
  if (qtype === 'essay' && /^[a-d]$/i.test(compact)) {
    return mismatchHit('option_label_only', { length: compact.length, answerPreview: compact.slice(0, 20) });
  }
  if (/^(?:[a-d][,，、；;/]?){2,}$/i.test(compact)) {
    return mismatchHit('option_label_only', { length: compact.length, answerPreview: compact.slice(0, 20) });
  }

  /* 2) 照抄题干 */
  const stemCompact = compactText(question.stem || '');
  if (stemCompact.length >= 4 && compact.length >= 4
    && (compact === stemCompact || (compact.includes(stemCompact) && compact.length <= stemCompact.length + 8))) {
    return mismatchHit('copied_stem', { length: compact.length, stemLength: stemCompact.length });
  }

  /* 3) 填了同一张试卷其他题目的题干或选项内容 */
  if (cfg.mismatchCheckOtherQuestions && Array.isArray(allQuestions)) {
    for (const other of allQuestions) {
      if (!other || other.qid === question.qid) continue;
      const candidates = [other.stem, ...(Array.isArray(other.options) ? other.options.map((o) => (o && typeof o === 'object' ? o.content || o.text || '' : o)) : [])];
      for (const cand of candidates) {
        const cc = compactText(cand);
        if (cc.length < 4) continue;
        if (compact === cc || (cc.length >= 6 && compact.includes(cc) && compact.length <= cc.length + 8)) {
          return mismatchHit('other_question_content', {
            length: compact.length,
            refQuestionId: other.qid,
            refQuestionNo: other.__no || null
          });
        }
      }
    }
  }

  /* 4) 与题干/选项无任何主题词重合（长度达到阈值才判定，可配置阈值减少误报） */
  if (compact.length < cfg.mismatchMinLength) return null;
  const stemTerms = extractTerms(`${question.stem || ''} ${optionTextOf(question)}`);
  if (stemTerms.size < cfg.mismatchMinStemTerms) return null;
  let overlap = 0;
  const matched = [];
  for (const term of stemTerms) {
    if (compact.includes(term)) {
      overlap += 1;
      if (matched.length < 5) matched.push(term);
    }
  }
  if (overlap <= cfg.mismatchMaxOverlap) {
    return mismatchHit('no_topic_overlap', {
      length: compact.length,
      stemTermCount: stemTerms.size,
      overlapCount: overlap,
      mismatchMinLength: cfg.mismatchMinLength,
      mismatchMaxOverlap: cfg.mismatchMaxOverlap
    });
  }
  return null;
}

function mismatchHit(reason, metrics) {
  return Object.assign({ matched: reason }, metrics || {});
}

function describeRule(rule) {
  if (!rule) return '-';
  const label = rule.label || ANOMALY_TYPES[rule.id] || rule.id || '异常作答规则';
  const parts = [];
  if (rule.threshold !== undefined && rule.threshold !== null) parts.push(`阈值 ${rule.threshold}`);
  if (rule.actual !== undefined && rule.actual !== null) parts.push(`实际 ${rule.actual}`);
  return `${label}（${rule.id || '-'}${parts.length ? '，' + parts.join('，') : ''}）`;
}

function previewAnswer(answer) {
  let s = '';
  if (Array.isArray(answer)) s = answer.map((x) => String(x === undefined || x === null ? '' : x)).join(' / ');
  else if (answer !== undefined && answer !== null) s = String(answer);
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '（空）';
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

function sanitizeAnswer(answer) {
  if (Array.isArray(answer)) {
    return answer.slice(0, 10).map((x) => String(x === undefined || x === null ? '' : x).slice(0, 500));
  }
  if (answer === undefined || answer === null) return '';
  if (typeof answer === 'number' || typeof answer === 'boolean') return String(answer);
  return String(answer).slice(0, 1000);
}

function sanitizeMetrics(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of Object.keys(raw).slice(0, 20)) {
    if (!/^[\w.-]{1,40}$/.test(key)) continue;
    const v = raw[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.round(v * 1000) / 1000;
    else if (typeof v === 'boolean') out[key] = v;
    else if (typeof v === 'string') out[key] = v.slice(0, 120);
    else if (Array.isArray(v)) out[key] = v.slice(0, 20).map((x) => String(x).slice(0, 64));
  }
  return out;
}

function createAnswerMonitor(opts = {}) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, opts.config || {});
  cfg.enabled = toBool(cfg.enabled, true);
  cfg.ruleVersion = String(cfg.ruleVersion || DEFAULT_CONFIG.ruleVersion).slice(0, 20);
  cfg.sameOptionStreakThreshold = toInt(cfg.sameOptionStreakThreshold, DEFAULT_CONFIG.sameOptionStreakThreshold, 2, 100);
  cfg.sameOptionDwellMs = toInt(cfg.sameOptionDwellMs, DEFAULT_CONFIG.sameOptionDwellMs, 0, 24 * 3600 * 1000);
  cfg.fastSubmitSec = toInt(cfg.fastSubmitSec, DEFAULT_CONFIG.fastSubmitSec, 0, 7200);
  cfg.dwellCheckMs = toInt(cfg.dwellCheckMs, DEFAULT_CONFIG.dwellCheckMs, 500, 60000);
  cfg.textDebounceMs = toInt(cfg.textDebounceMs, DEFAULT_CONFIG.textDebounceMs, 200, 10000);
  cfg.flushIntervalMs = toInt(cfg.flushIntervalMs, DEFAULT_CONFIG.flushIntervalMs, 1000, 120000);
  cfg.maxBatchSize = toInt(cfg.maxBatchSize, DEFAULT_CONFIG.maxBatchSize, 1, 200);
  cfg.repeatMinLength = toInt(cfg.repeatMinLength, DEFAULT_CONFIG.repeatMinLength, 2, 20);
  cfg.repeatCharRatio = toNumber(cfg.repeatCharRatio, DEFAULT_CONFIG.repeatCharRatio, 0.3, 1);
  cfg.repeatPatternMinRepeats = toInt(cfg.repeatPatternMinRepeats, DEFAULT_CONFIG.repeatPatternMinRepeats, 2, 20);
  cfg.repeatPatternMaxUnit = toInt(cfg.repeatPatternMaxUnit, DEFAULT_CONFIG.repeatPatternMaxUnit, 1, 20);
  cfg.gibberishKeywords = (Array.isArray(cfg.gibberishKeywords) ? cfg.gibberishKeywords : DEFAULT_GIBBERISH_KEYWORDS)
    .map((x) => String(x || '').trim()).filter(Boolean).slice(0, 100);
  cfg.mismatchMinLength = toInt(cfg.mismatchMinLength, DEFAULT_CONFIG.mismatchMinLength, 2, 200);
  cfg.mismatchMinStemTerms = toInt(cfg.mismatchMinStemTerms, DEFAULT_CONFIG.mismatchMinStemTerms, 1, 20);
  cfg.mismatchMaxOverlap = toInt(cfg.mismatchMaxOverlap, DEFAULT_CONFIG.mismatchMaxOverlap, 0, 20);
  cfg.mismatchCheckOtherQuestions = toBool(cfg.mismatchCheckOtherQuestions, true);
  cfg.rateLimitPerMinute = toInt(cfg.rateLimitPerMinute, DEFAULT_CONFIG.rateLimitPerMinute, 1, 10000);
  cfg.maxEventsPerRequest = toInt(cfg.maxEventsPerRequest, DEFAULT_CONFIG.maxEventsPerRequest, 1, 1000);
  cfg.maxAnomaliesPerAttempt = toInt(cfg.maxAnomaliesPerAttempt, DEFAULT_CONFIG.maxAnomaliesPerAttempt, 1, 1000);
  cfg.notifyTeacher = toBool(cfg.notifyTeacher, true);

  const getDB = opts.getDB;
  const save = opts.save || (() => {});
  const audit = opts.audit || (() => {});
  const iso = opts.iso || ((d) => new Date(d).toISOString());
  const now = opts.now || (() => new Date());
  const log = opts.log || (() => {});
  const publishAnomaly = opts.publishAnomaly || (() => ({ queued: false, error: 'publisher_unavailable' }));

  const rateBuckets = new Map();
  const rateAudited = new Map();

  function publicRules() {
    return {
      enabled: cfg.enabled,
      ruleVersion: cfg.ruleVersion,
      sameOptionStreakThreshold: cfg.sameOptionStreakThreshold,
      sameOptionDwellMs: cfg.sameOptionDwellMs,
      fastSubmitSec: cfg.fastSubmitSec,
      dwellCheckMs: cfg.dwellCheckMs,
      textDebounceMs: cfg.textDebounceMs,
      flushIntervalMs: cfg.flushIntervalMs,
      maxBatchSize: cfg.maxBatchSize,
      repeatMinLength: cfg.repeatMinLength,
      repeatCharRatio: cfg.repeatCharRatio,
      repeatPatternMinRepeats: cfg.repeatPatternMinRepeats,
      repeatPatternMaxUnit: cfg.repeatPatternMaxUnit,
      gibberishKeywords: cfg.gibberishKeywords.slice(),
      mismatchMinLength: cfg.mismatchMinLength,
      mismatchMinStemTerms: cfg.mismatchMinStemTerms,
      mismatchMaxOverlap: cfg.mismatchMaxOverlap,
      mismatchCheckOtherQuestions: cfg.mismatchCheckOtherQuestions
    };
  }

  function allRecords() {
    const db = getDB();
    if (!Array.isArray(db.answerAnomalies)) db.answerAnomalies = [];
    return db.answerAnomalies;
  }

  function allBatches() {
    const db = getDB();
    if (!Array.isArray(db.answerMonitorBatches)) db.answerMonitorBatches = [];
    return db.answerMonitorBatches;
  }

  function recordsOfAttempt(attemptId) {
    return allRecords().filter((r) => r.attemptId === attemptId);
  }

  function attemptContext(attempt) {
    const db = getDB();
    const exam = (db.exams || []).find((e) => e.id === attempt.examId) || {};
    const user = (db.users || []).find((u) => u.id === attempt.userId) || {};
    const teacher = (db.users || []).find((u) => u.role === 'teacher' && (!exam.teacherId || u.id === exam.teacherId))
      || (db.users || []).find((u) => u.role === 'teacher')
      || {};
    return {
      examTitle: exam.title || '',
      paperId: attempt.paperId || exam.paperId || '',
      studentName: user.name || user.realName || attempt.userId,
      studentNo: user.studentNo || user.account || '',
      dept: user.dept || '',
      teacherId: exam.teacherId || teacher.id || '',
      teacherName: exam.teacherName || teacher.name || ''
    };
  }

  function publicRecord(r) {
    return {
      id: r.id,
      attemptId: r.attemptId,
      examId: r.examId,
      examTitle: r.examTitle,
      paperId: r.paperId,
      studentId: r.studentId,
      studentName: r.studentName,
      studentNo: r.studentNo,
      dept: r.dept,
      teacherId: r.teacherId,
      teacherName: r.teacherName,
      questionId: r.questionId,
      questionNo: r.questionNo,
      questionType: r.questionType,
      questionTypeLabel: QUESTION_TYPE_LABELS[r.questionType] || r.questionType,
      questionStem: r.questionStem,
      answer: r.answer,
      answerPreview: previewAnswer(r.answer),
      answerAt: r.answerAt,
      occurredAt: r.occurredAt,
      receivedAt: r.receivedAt,
      anomalyType: r.anomalyType,
      anomalyLabel: r.anomalyLabel,
      ruleId: r.ruleId,
      ruleVersion: r.ruleVersion,
      rule: r.rule,
      metrics: r.metrics,
      riskLevel: r.riskLevel,
      source: r.source,
      channel: r.channel,
      batchId: r.batchId || '',
      verified: !!r.verified,
      occurrences: r.occurrences || 1,
      firstOccurredAt: r.firstOccurredAt || r.occurredAt,
      lastOccurredAt: r.lastOccurredAt || r.occurredAt,
      notification: r.notification || null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    };
  }

  function summaryOf(attempt) {
    const list = recordsOfAttempt(attempt.id).slice().sort((a, b) => {
      const ta = new Date(b.lastOccurredAt || b.createdAt || 0).getTime();
      const tb = new Date(a.lastOccurredAt || a.createdAt || 0).getTime();
      return ta - tb;
    });
    const byType = {};
    list.forEach((r) => { byType[r.anomalyType] = (byType[r.anomalyType] || 0) + 1; });
    return {
      attemptId: attempt.id,
      examId: attempt.examId,
      enabled: cfg.enabled,
      total: list.length,
      byType,
      riskLevel: list.some((r) => r.riskLevel === 'high') ? 'high' : (list.length ? 'medium' : 'none'),
      latestAt: list.length ? (list[0].lastOccurredAt || list[0].createdAt) : null,
      anomalies: list.map(publicRecord),
      rules: publicRules()
    };
  }

  function normalizeEvent(raw, serverNowMs) {
    const e = raw && typeof raw === 'object' ? raw : {};
    const eventIdRaw = typeof e.eventId === 'string' && /^[\w:.\-]{6,80}$/.test(e.eventId) ? e.eventId : '';
    const eventId = eventIdRaw || rand('aae');
    const occurred = e.occurredAt !== undefined && e.occurredAt !== null ? new Date(e.occurredAt) : null;
    let occurredMs = occurred && !Number.isNaN(occurred.getTime()) ? occurred.getTime() : null;
    if (occurredMs !== null && occurredMs > serverNowMs + 5 * 60 * 1000) occurredMs = null;
    if (occurredMs !== null && occurredMs < serverNowMs - 24 * 3600 * 1000) occurredMs = null;
    const anomalyType = String(e.anomalyType || e.anomaly || '').trim().slice(0, 60);
    const questionId = String(e.questionId || e.qid || '').trim().slice(0, 64);
    const questionType = String(e.questionType || '').trim().toLowerCase().slice(0, 20);
    const sourceRaw = String(e.source || '').trim().toLowerCase();
    const source = ['pc_web', 'mobile_web', 'app', 'web', 'server_scan'].includes(sourceRaw) ? sourceRaw : 'web';
    const sessionId = typeof e.sessionId === 'string' ? e.sessionId.replace(/[^\w.\-]/g, '').slice(0, 64) : '';
    const clientSeqNum = Number(e.clientSeq);
    const clientSeq = Number.isFinite(clientSeqNum) && clientSeqNum >= 0 ? Math.floor(clientSeqNum) : null;
    return {
      type: String(e.type || 'answer_anomaly').trim().slice(0, 40),
      eventId,
      eventIdProvided: !!eventIdRaw,
      anomalyType,
      questionId,
      questionType,
      answer: sanitizeAnswer(e.answer),
      occurredMs,
      occurredRaw: occurredMs !== null ? iso(new Date(occurredMs)) : null,
      source,
      sessionId,
      clientSeq,
      metrics: sanitizeMetrics(e.metrics),
      ruleSnapshot: sanitizeMetrics(e.ruleSnapshot)
    };
  }

  function findQuestion(attempt, qid) {
    const snap = Array.isArray(attempt.snapshot) ? attempt.snapshot : [];
    const idx = snap.findIndex((q) => q && String(q.qid) === String(qid));
    if (idx < 0) return null;
    return { question: snap[idx], index: idx };
  }

  /** 按试卷客观题顺序重新计算某题末尾的连续同选长度（辅助参考，不因客户端尚未保存的答案误判） */
  function computeServerStreak(attempt, qid, answerOverride) {
    const snap = Array.isArray(attempt.snapshot) ? attempt.snapshot : [];
    const answers = Object.assign({}, attempt.answers || {}, answerOverride ? { [qid]: answerOverride } : {});
    let runLen = 0;
    let lastKey = '';
    let runQids = [];
    for (const q of snap) {
      if (!q || !isChoiceType(q.type)) continue;
      const key = normalizeChoiceKey(answers[q.qid]);
      if (!key) { runLen = 0; lastKey = ''; runQids = []; continue; }
      if (key === lastKey) {
        runLen += 1;
        runQids.push(q.qid);
      } else {
        runLen = 1;
        lastKey = key;
        runQids = [q.qid];
      }
      if (String(q.qid) === String(qid)) return { streak: runLen, option: key, questionIds: runQids.slice(-runLen) };
    }
    return { streak: 0, option: '', questionIds: [] };
  }

  function validateSignal(attempt, ev) {
    if (!ANOMALY_TYPES[ev.anomalyType]) return { ok: false, reason: 'unknown_anomaly_type' };
    const found = findQuestion(attempt, ev.questionId);
    if (!found) return { ok: false, reason: 'unknown_question' };
    const q = found.question;
    const qtype = String(q.type || ev.questionType || '').toLowerCase();
    const answer = ev.answer;
    const typeLabel = ANOMALY_TYPES[ev.anomalyType];

    if (ev.anomalyType === 'choice_same_option_streak') {
      if (!isChoiceType(qtype)) return { ok: false, reason: 'question_type_mismatch' };
      const option = normalizeChoiceKey(answer);
      if (!option || !isValidChoiceAnswer(q, answer)) return { ok: false, reason: 'invalid_choice_answer' };
      const totalChoice = (attempt.snapshot || []).filter((x) => x && isChoiceType(x.type)).length;
      const actual = Math.max(1, Math.min(totalChoice || 1, toInt(ev.metrics.consecutiveCount, 0, 1, 1000)));
      if (actual < cfg.sameOptionStreakThreshold) return { ok: false, reason: 'below_threshold' };
      const server = computeServerStreak(attempt, q.qid, answer);
      const rule = {
        id: 'choice_same_option_streak',
        version: cfg.ruleVersion,
        label: '连续同选同一选项',
        threshold: cfg.sameOptionStreakThreshold,
        actual,
        snapshot: { sameOptionStreakThreshold: cfg.sameOptionStreakThreshold, option, questionIds: (ev.metrics.questionIds || []).slice(0, 30) }
      };
      return {
        ok: true,
        anomaly: {
          anomalyType: ev.anomalyType,
          anomalyLabel: typeLabel,
          riskLevel: 'high',
          rule,
          metrics: {
            consecutiveCount: actual,
            option,
            threshold: cfg.sameOptionStreakThreshold,
            serverComputedStreak: server.streak,
            questionIds: Array.isArray(ev.metrics.questionIds) ? ev.metrics.questionIds.slice(0, 30) : []
          }
        }
      };
    }

    if (ev.anomalyType === 'choice_same_option_dwell') {
      if (!isChoiceType(qtype)) return { ok: false, reason: 'question_type_mismatch' };
      if (cfg.sameOptionDwellMs <= 0) return { ok: false, reason: 'rule_disabled' };
      const option = normalizeChoiceKey(answer);
      if (!option || !isValidChoiceAnswer(q, answer)) return { ok: false, reason: 'invalid_choice_answer' };
      const dwellMs = toInt(ev.metrics.dwellMs, 0, 0, 24 * 3600 * 1000);
      if (dwellMs < cfg.sameOptionDwellMs) return { ok: false, reason: 'below_threshold' };
      const rule = {
        id: 'choice_same_option_dwell',
        version: cfg.ruleVersion,
        label: '长时间保持同一选项',
        threshold: `${Math.round(cfg.sameOptionDwellMs / 1000)} 秒`,
        actual: `${Math.round(dwellMs / 1000)} 秒`,
        snapshot: { sameOptionDwellMs: cfg.sameOptionDwellMs, option }
      };
      return {
        ok: true,
        anomaly: {
          anomalyType: ev.anomalyType,
          anomalyLabel: typeLabel,
          riskLevel: 'medium',
          rule,
          metrics: { dwellMs, dwellSeconds: Math.round(dwellMs / 1000), option, thresholdMs: cfg.sameOptionDwellMs }
        }
      };
    }

    if (ev.anomalyType === 'repeated_meaningless_answer') {
      if (!isTextType(qtype)) return { ok: false, reason: 'question_type_mismatch' };
      const hit = analyzeRepeated(answer, cfg);
      if (!hit) return { ok: false, reason: 'rule_not_matched' };
      const rule = {
        id: 'repeated_meaningless_answer',
        version: cfg.ruleVersion,
        label: '无意义重复内容',
        threshold: `最短 ${cfg.repeatMinLength} 字 / 单字符占比 ≥ ${cfg.repeatCharRatio} / 重复周期 ≥ ${cfg.repeatPatternMinRepeats} 次`,
        actual: `${hit.length} 字，命中 ${hit.matched}`,
        snapshot: {
          repeatMinLength: cfg.repeatMinLength,
          repeatCharRatio: cfg.repeatCharRatio,
          repeatPatternMinRepeats: cfg.repeatPatternMinRepeats,
          repeatPatternMaxUnit: cfg.repeatPatternMaxUnit
        }
      };
      return {
        ok: true,
        anomaly: {
          anomalyType: ev.anomalyType,
          anomalyLabel: typeLabel,
          riskLevel: 'high',
          rule,
          metrics: Object.assign({}, hit, { threshold: cfg.repeatMinLength })
        }
      };
    }

    if (ev.anomalyType === 'answer_question_mismatch') {
      /* 客观题：仅接受“答案不在选项内”这一确定性不符 */
      if (isChoiceType(qtype)) {
        if (isValidChoiceAnswer(q, answer)) return { ok: false, reason: 'rule_not_matched' };
        const rule = {
          id: 'answer_question_mismatch',
          version: cfg.ruleVersion,
          label: '答案与题目明显不符',
          threshold: '选项范围校验',
          actual: '答案不在题目选项内',
          snapshot: { optionIds: optionIdsOf(q) }
        };
        return {
          ok: true,
          anomaly: {
            anomalyType: ev.anomalyType,
            anomalyLabel: typeLabel,
            riskLevel: 'medium',
            rule,
            metrics: { matched: 'invalid_option', answerPreview: previewAnswer(answer).slice(0, 40) }
          }
        };
      }
      const hit = analyzeMismatch(q, answer, attempt.snapshot || [], cfg);
      if (!hit) return { ok: false, reason: 'rule_not_matched' };
      const thresholdHint = {
        option_label_only: '简答/填空只填写选项字母（A/B/C/D）',
        copied_stem: '答案照抄题干',
        other_question_content: '答案照抄其他题目内容',
        no_topic_overlap: `答案长度 ≥ ${cfg.mismatchMinLength} 且与题干主题词重合 ≤ ${cfg.mismatchMaxOverlap}`
      };
      const rule = {
        id: 'answer_question_mismatch',
        version: cfg.ruleVersion,
        label: '答案与题目明显不符',
        threshold: thresholdHint[hit.matched] || `答案长度 ≥ ${cfg.mismatchMinLength} 且与题干主题词重合 ≤ ${cfg.mismatchMaxOverlap}`,
        actual: `命中 ${hit.matched}`,
        snapshot: {
          mismatchMinLength: cfg.mismatchMinLength,
          mismatchMinStemTerms: cfg.mismatchMinStemTerms,
          mismatchMaxOverlap: cfg.mismatchMaxOverlap,
          mismatchCheckOtherQuestions: cfg.mismatchCheckOtherQuestions
        }
      };
      return {
        ok: true,
        anomaly: {
          anomalyType: ev.anomalyType,
          anomalyLabel: typeLabel,
          riskLevel: 'medium',
          rule,
          metrics: hit
        }
      };
    }

    return { ok: false, reason: 'unknown_anomaly_type' };
  }

  function buildNoticePayload(attempt, rec, ctx) {
    const qLabel = rec.anomalyType === 'fast_submit' ? '整卷' : `第 ${rec.questionNo} 题`;
    const typeLabel = rec.anomalyType === 'fast_submit'
      ? '整卷作答'
      : (QUESTION_TYPE_LABELS[rec.questionType] || rec.questionType || '题目');
    const title = `【异常作答提醒】${rec.studentName}（${rec.studentNo}）在「${rec.examTitle}」${rec.anomalyLabel}`;
    const content = `系统于 ${rec.answerAt || rec.receivedAt} 检测到 ${rec.studentName}（学号 ${rec.studentNo || '-'}，${rec.dept || '-'}）`
      + `在「${rec.examTitle}」${qLabel}（${typeLabel}）出现「${rec.anomalyLabel}」。`
      + `触发规则：${describeRule(rec.rule)}；答案内容：${previewAnswer(rec.answer)}。请及时核实并关注该生作答状态。`;
    return {
      attemptId: attempt.id,
      examId: rec.examId,
      examTitle: rec.examTitle,
      paperId: rec.paperId,
      studentId: rec.studentId,
      studentName: rec.studentName,
      studentNo: rec.studentNo,
      dept: rec.dept,
      teacherId: rec.teacherId,
      teacherName: rec.teacherName,
      recordKey: `${rec.questionId}:${rec.anomalyType}:${rec.ruleId}`,
      anomaly: publicRecord(rec),
      anomalyCountForAttempt: recordsOfAttempt(attempt.id).length,
      riskLevel: rec.riskLevel || 'medium',
      source: rec.source,
      sourceLabel: '系统自动检测（异常作答监测）',
      dedupeKey: `answer-anomaly:${attempt.id}:${rec.questionId}:${rec.anomalyType}:${rec.ruleId}`,
      title,
      content
    };
  }

  function notifyTeacher(attempt, rec, ctx) {
    if (!cfg.notifyTeacher) return null;
    const payload = buildNoticePayload(attempt, rec, ctx);
    try {
      const r = publishAnomaly(payload) || {};
      rec.notification = {
        id: r.id || '',
        topic: 'notice.answer_anomaly',
        dedupeKey: payload.dedupeKey,
        status: r.duplicate ? 'duplicate' : (r.queued === false && r.error ? 'failed' : 'published'),
        publishedAt: iso(now())
      };
      if (rec.notification.status === 'failed') {
        rec.notification.lastError = String(r.error || 'publish_failed').slice(0, 200);
      }
    } catch (err) {
      rec.notification = {
        id: '',
        topic: 'notice.answer_anomaly',
        dedupeKey: payload.dedupeKey,
        status: 'failed',
        publishedAt: iso(now()),
        lastError: String(err && err.message ? err.message : err).slice(0, 200)
      };
      log(`[ANSWER-MONITOR] 异常作答通知发布失败 attempt=${attempt.id} ${rec.notification.lastError}`);
    }
    return payload;
  }

  function recordAnomaly(attempt, questionInfo, ev, analysis, meta = {}) {
    const db = getDB();
    const ctx = attemptContext(attempt);
    const t = iso(now());
    const q = questionInfo.question;
    const questionNo = meta.questionNo !== undefined ? meta.questionNo : questionInfo.index + 1;
    const anomalyType = analysis.anomalyType;
    const ruleId = analysis.rule && analysis.rule.id ? analysis.rule.id : anomalyType;
    const existing = allRecords().find((r) =>
      r.attemptId === attempt.id &&
      r.questionId === String(q.qid) &&
      r.anomalyType === anomalyType &&
      r.ruleId === ruleId
    );
    const answerAt = ev.occurredRaw || t;
    if (existing) {
      /* 交卷兜底扫描只补齐客户端未上报的异常：同一异常已存在时仅作确认，
         不覆盖来源/渠道/批次、不累加次数，避免客户端已上报的记录被重复计数或改标为 server_scan */
      if (meta.channel === 'server_scan') return { record: existing, created: false };
      existing.occurrences = (existing.occurrences || 1) + 1;
      existing.answer = sanitizeAnswer(ev.answer);
      existing.answerPreview = previewAnswer(existing.answer);
      existing.metrics = analysis.metrics || existing.metrics;
      existing.rule = analysis.rule || existing.rule;
      existing.lastOccurredAt = answerAt;
      existing.updatedAt = t;
      existing.answerAt = answerAt;
      if (meta.batchId) existing.batchId = meta.batchId;
      if (meta.source) existing.source = meta.source;
      if (meta.channel) existing.channel = meta.channel;
      return { record: existing, created: false };
    }
    if (recordsOfAttempt(attempt.id).length >= cfg.maxAnomaliesPerAttempt) {
      return { record: null, created: false, skipped: 'max_anomalies_per_attempt' };
    }
    const rec = {
      id: rand('aam'),
      attemptId: attempt.id,
      examId: attempt.examId,
      examTitle: ctx.examTitle,
      paperId: ctx.paperId,
      studentId: attempt.userId,
      studentName: ctx.studentName,
      studentNo: ctx.studentNo,
      dept: ctx.dept,
      teacherId: ctx.teacherId,
      teacherName: ctx.teacherName,
      questionId: String(q.qid),
      questionNo,
      questionType: String(q.type || ev.questionType || ''),
      questionStem: String(q.stem || '').slice(0, 200),
      answer: sanitizeAnswer(ev.answer),
      answerPreview: previewAnswer(ev.answer),
      answerAt,
      occurredAt: answerAt,
      receivedAt: t,
      anomalyType,
      anomalyLabel: analysis.anomalyLabel || ANOMALY_TYPES[anomalyType] || anomalyType,
      ruleId,
      ruleVersion: analysis.rule && analysis.rule.version ? analysis.rule.version : cfg.ruleVersion,
      rule: analysis.rule || null,
      metrics: analysis.metrics || {},
      riskLevel: analysis.riskLevel || 'medium',
      source: meta.source || ev.source || 'web',
      channel: meta.channel || 'batch',
      batchId: meta.batchId || '',
      sessionId: ev.sessionId || '',
      eventId: ev.eventId || '',
      verified: true,
      status: 'recorded',
      occurrences: 1,
      firstOccurredAt: answerAt,
      lastOccurredAt: answerAt,
      notification: null,
      createdAt: t,
      updatedAt: t
    };
    allRecords().push(rec);
    if (db.answerAnomalies.length > 5000) db.answerAnomalies.splice(0, db.answerAnomalies.length - 4000);
    audit('系统', 'system', '记录异常作答', attempt.id,
      `${ctx.studentName}「${ctx.examTitle}」第 ${questionNo} 题：${rec.anomalyLabel}（规则 ${ruleId}，${describeRule(rec.rule)}）`);
    notifyTeacher(attempt, rec, ctx);
    return { record: rec, created: true };
  }

  function compactResult(r) {
    return {
      accepted: !!r.accepted,
      action: r.action || 'ignored',
      anomalyType: r.anomalyType || '',
      questionId: r.questionId || '',
      recordId: r.recordId || '',
      reason: r.reason || '',
      duplicate: !!r.duplicate
    };
  }

  function handleEvents(attempt, me, rawList, meta = {}) {
    const serverNowMs = now().getTime();
    const serverIso = iso(new Date(serverNowMs));
    const list = Array.isArray(rawList) ? rawList : [rawList];
    if (!list.length) {
      return { error: { code: 'VALIDATION_ERROR', message: 'events 不能为空', http: 400 } };
    }
    if (list.length > cfg.maxEventsPerRequest) {
      return { error: { code: 'VALIDATION_ERROR', message: `单次最多上报 ${cfg.maxEventsPerRequest} 条事件`, http: 400 } };
    }
    if (!cfg.enabled) {
      const results = list.map((raw) => {
        const ev = normalizeEvent(raw, serverNowMs);
        return compactResult({ accepted: false, action: 'ignored', anomalyType: ev.anomalyType, questionId: ev.questionId, reason: 'disabled' });
      });
      return { results, ignored: results.length, accepted: 0, created: 0, updated: 0, summary: summaryOf(attempt) };
    }

    /* 防刷量：按答卷滑动窗口限频（请求数/分钟） */
    const bucket = (rateBuckets.get(attempt.id) || []).filter((t) => serverNowMs - t < 60000);
    if (bucket.length >= cfg.rateLimitPerMinute) {
      const lastAt = rateAudited.get(attempt.id) || 0;
      if (serverNowMs - lastAt > 60000) {
        rateAudited.set(attempt.id, serverNowMs);
        audit(me && me.name ? me.name : '考生', me && me.role ? me.role : 'student', '异常请求拦截', attempt.id,
          `异常作答上报超过限频（${cfg.rateLimitPerMinute} 次/分钟），已拒绝并保留原始审计`);
      }
      rateBuckets.set(attempt.id, bucket);
      return { error: { code: 'RATE_LIMITED', message: '上报过于频繁，请稍后再试', http: 429 } };
    }
    bucket.push(serverNowMs);
    rateBuckets.set(attempt.id, bucket);

    if (!attempt.answerMonitorEventResults || typeof attempt.answerMonitorEventResults !== 'object') {
      attempt.answerMonitorEventResults = {};
    }
    const eventResults = attempt.answerMonitorEventResults;
    const batchId = String(meta.batchId || '').slice(0, 80) || rand('amb');
    const channel = meta.channel || (Array.isArray(rawList) ? 'batch' : 'single');
    const results = [];
    let created = 0;
    let updated = 0;
    let rejected = 0;
    let duplicates = 0;

    for (const raw of list) {
      const ev = normalizeEvent(raw, serverNowMs);
      if (ev.eventId && eventResults[ev.eventId]) {
        duplicates += 1;
        results.push(Object.assign({}, eventResults[ev.eventId], { duplicate: true }));
        continue;
      }
      let out;
      if (ev.type && ev.type !== 'answer_anomaly' && ev.type !== 'anomaly') {
        rejected += 1;
        out = compactResult({ accepted: false, action: 'rejected', anomalyType: ev.anomalyType, questionId: ev.questionId, reason: 'unsupported_type' });
      } else {
        const check = validateSignal(attempt, ev);
        if (!check.ok) {
          rejected += 1;
          out = compactResult({ accepted: false, action: 'rejected', anomalyType: ev.anomalyType, questionId: ev.questionId, reason: check.reason });
        } else {
          const saved = recordAnomaly(attempt, findQuestion(attempt, ev.questionId), ev, check.anomaly, {
            source: ev.source,
            channel,
            batchId
          });
          if (!saved.record) {
            rejected += 1;
            out = compactResult({ accepted: false, action: 'rejected', anomalyType: ev.anomalyType, questionId: ev.questionId, reason: saved.skipped || 'record_limit' });
          } else {
            if (saved.created) created += 1;
            else updated += 1;
            out = compactResult({
              accepted: true,
              action: saved.created ? 'recorded' : 'updated',
              anomalyType: ev.anomalyType,
              questionId: ev.questionId,
              recordId: saved.record.id,
              reason: ''
            });
          }
        }
      }
      if (ev.eventId) {
        eventResults[ev.eventId] = out;
        const keys = Object.keys(eventResults);
        if (keys.length > 1000) keys.slice(0, 300).forEach((k) => delete eventResults[k]);
      }
      results.push(out);
    }

    const batches = allBatches();
    batches.push({
      id: batchId,
      attemptId: attempt.id,
      examId: attempt.examId,
      count: list.length,
      accepted: created + updated,
      created,
      updated,
      rejected,
      duplicates,
      channel,
      receivedAt: serverIso
    });
    if (batches.length > 1000) batches.splice(0, batches.length - 800);

    if (created || updated) {
      save();
    }
    return {
      batchId,
      results,
      accepted: created + updated,
      created,
      updated,
      rejected,
      duplicates,
      summary: summaryOf(attempt),
      rules: publicRules()
    };
  }

  /** 交卷兜底扫描：对整卷答案做确定性检测（无需客户端事件也能发现明显异常） */
  function scanAttemptAnswers(attempt, opts2 = {}) {
    if (!cfg.enabled) return { scanned: 0, created: 0, updated: 0 };
    const snap = Array.isArray(attempt.snapshot) ? attempt.snapshot : [];
    const answers = attempt.answers && typeof attempt.answers === 'object' ? attempt.answers : {};
    const serverIso = iso(now());
    let created = 0;
    let updated = 0;
    let scanned = 0;
    const recordOne = (q, idx, answer, analysis, extraMeta = {}) => {
      const ev = {
        eventId: rand('scan'),
        occurredAt: attempt.submittedAt || serverIso,
        occurredRaw: attempt.submittedAt || serverIso,
        answer,
        source: 'server_scan',
        questionType: q.type,
        sessionId: ''
      };
      const saved = recordAnomaly(attempt, { question: q, index: idx }, ev, analysis, Object.assign({
        source: 'server_scan',
        channel: 'server_scan',
        batchId: ''
      }, extraMeta));
      if (saved.created) created += 1;
      else if (saved.record) updated += 1;
    };

    /* 1) 客观题：非法选项 + 连续同选（按试卷客观题顺序，每达到阈值的整数倍记一条） */
    const choiceSeq = [];
    snap.forEach((q, idx) => {
      if (!q || !isChoiceType(q.type)) return;
      const ans = answers[q.qid];
      const key = normalizeChoiceKey(ans);
      if (!key) return;
      choiceSeq.push({ q, idx, key });
      if (!isValidChoiceAnswer(q, ans)) {
        recordOne(q, idx, ans, {
          anomalyType: 'answer_question_mismatch',
          anomalyLabel: ANOMALY_TYPES.answer_question_mismatch,
          riskLevel: 'medium',
          rule: {
            id: 'answer_question_mismatch',
            version: cfg.ruleVersion,
            label: '答案与题目明显不符',
            threshold: '选项范围校验',
            actual: '答案不在题目选项内',
            snapshot: { optionIds: optionIdsOf(q) }
          },
          metrics: { matched: 'invalid_option', answerPreview: previewAnswer(ans).slice(0, 40) }
        });
      }
    });
    let run = [];
    const flushRun = () => {
      if (run.length < cfg.sameOptionStreakThreshold) { run = []; return; }
      for (let pos = cfg.sameOptionStreakThreshold - 1; pos < run.length; pos += cfg.sameOptionStreakThreshold) {
        const cur = run[pos];
        const len = pos + 1;
        recordOne(cur.q, cur.idx, answers[cur.q.qid], {
          anomalyType: 'choice_same_option_streak',
          anomalyLabel: ANOMALY_TYPES.choice_same_option_streak,
          riskLevel: 'high',
          rule: {
            id: 'choice_same_option_streak',
            version: cfg.ruleVersion,
            label: '连续同选同一选项',
            threshold: cfg.sameOptionStreakThreshold,
            actual: len,
            snapshot: { sameOptionStreakThreshold: cfg.sameOptionStreakThreshold, option: cur.key, questionIds: run.slice(0, len).map((x) => x.q.qid) }
          },
          metrics: {
            consecutiveCount: len,
            option: cur.key,
            threshold: cfg.sameOptionStreakThreshold,
            questionIds: run.slice(0, len).map((x) => x.q.qid)
          }
        });
      }
      run = [];
    };
    for (const item of choiceSeq) {
      if (run.length && run[run.length - 1].key === item.key) run.push(item);
      else { flushRun(); run = [item]; }
    }
    flushRun();

    /* 2) 主观题：无意义重复 + 答案与题目明显不符 */
    snap.forEach((q, idx) => {
      if (!q || !isTextType(q.type)) return;
      const ans = answers[q.qid];
      const text = textOfAnswer(ans).trim();
      if (!text) return;
      scanned += 1;
      const rep = analyzeRepeated(ans, cfg);
      if (rep) {
        recordOne(q, idx, ans, {
          anomalyType: 'repeated_meaningless_answer',
          anomalyLabel: ANOMALY_TYPES.repeated_meaningless_answer,
          riskLevel: 'high',
          rule: {
            id: 'repeated_meaningless_answer',
            version: cfg.ruleVersion,
            label: '无意义重复内容',
            threshold: `最短 ${cfg.repeatMinLength} 字 / 单字符占比 ≥ ${cfg.repeatCharRatio} / 重复周期 ≥ ${cfg.repeatPatternMinRepeats} 次`,
            actual: `${rep.length} 字，命中 ${rep.matched}`,
            snapshot: {
              repeatMinLength: cfg.repeatMinLength,
              repeatCharRatio: cfg.repeatCharRatio,
              repeatPatternMinRepeats: cfg.repeatPatternMinRepeats,
              repeatPatternMaxUnit: cfg.repeatPatternMaxUnit
            }
          },
          metrics: rep
        });
        return;
      }
      const mis = analyzeMismatch(q, ans, snap, cfg);
      if (mis) {
        recordOne(q, idx, ans, {
          anomalyType: 'answer_question_mismatch',
          anomalyLabel: ANOMALY_TYPES.answer_question_mismatch,
          riskLevel: 'medium',
          rule: {
            id: 'answer_question_mismatch',
            version: cfg.ruleVersion,
            label: '答案与题目明显不符',
            threshold: `答案长度 ≥ ${cfg.mismatchMinLength} 且与题干主题词重合 ≤ ${cfg.mismatchMaxOverlap}`,
            actual: `命中 ${mis.matched}`,
            snapshot: {
              mismatchMinLength: cfg.mismatchMinLength,
              mismatchMinStemTerms: cfg.mismatchMinStemTerms,
              mismatchMaxOverlap: cfg.mismatchMaxOverlap,
              mismatchCheckOtherQuestions: cfg.mismatchCheckOtherQuestions
            }
          },
          metrics: mis
        });
      }
    });

    /* 3) 极速交卷：整卷实际作答用时低于阈值（默认 120 秒，页面口径「极速交卷(<2分)」） */
    if (cfg.fastSubmitSec > 0) {
      const startedMs = Date.parse(attempt.startedAt || attempt.createdAt || '');
      const submittedMs = Date.parse(attempt.submittedAt || serverIso);
      if (Number.isFinite(startedMs) && Number.isFinite(submittedMs) && submittedMs >= startedMs) {
        const durationSec = Math.floor((submittedMs - startedMs) / 1000);
        if (durationSec < cfg.fastSubmitSec) {
          const answeredCount = Object.values(answers).filter((v) => {
            if (v === undefined || v === null) return false;
            if (Array.isArray(v)) return v.length > 0;
            return String(v).trim() !== '';
          }).length;
          const virtualQ = { qid: '__attempt__', type: 'attempt', stem: '整卷作答用时' };
          recordOne(virtualQ, 0, '', {
            anomalyType: 'fast_submit',
            anomalyLabel: ANOMALY_TYPES.fast_submit,
            riskLevel: 'high',
            rule: {
              id: 'fast_submit',
              version: cfg.ruleVersion,
              label: '极速交卷（用时过短）',
              threshold: `< ${cfg.fastSubmitSec} 秒`,
              actual: `${durationSec} 秒`,
              snapshot: { fastSubmitSec: cfg.fastSubmitSec, durationSec, answeredCount }
            },
            metrics: { durationSec, thresholdSec: cfg.fastSubmitSec, answeredCount }
          }, { questionNo: 0 });
        }
      }
    }
    return { scanned, created, updated };
  }

  function listRecords(filters = {}) {
    const examId = filters.examId && filters.examId !== 'ALL' ? filters.examId : '';
    const attemptId = filters.attemptId || '';
    const studentId = filters.studentId || '';
    const anomalyType = filters.anomalyType || '';
    const items = allRecords()
      .filter((r) => (!examId || r.examId === examId))
      .filter((r) => (!attemptId || r.attemptId === attemptId))
      .filter((r) => (!studentId || r.studentId === studentId))
      .filter((r) => (!anomalyType || r.anomalyType === anomalyType))
      .slice()
      .sort((a, b) => new Date(b.lastOccurredAt || b.createdAt || 0).getTime() - new Date(a.lastOccurredAt || a.createdAt || 0).getTime());
    const byType = {};
    const attempts = new Set();
    const students = new Set();
    items.forEach((r) => {
      byType[r.anomalyType] = (byType[r.anomalyType] || 0) + 1;
      attempts.add(r.attemptId);
      students.add(r.studentId);
    });
    return {
      items: items.map(publicRecord),
      total: items.length,
      summary: {
        total: items.length,
        affectedAttempts: attempts.size,
        affectedStudents: students.size,
        byType
      },
      rules: publicRules()
    };
  }

  return {
    config: cfg,
    publicRules,
    handleEvents,
    scanAttemptAnswers,
    summaryOf,
    listRecords,
    publicRecord
  };
}

module.exports = {
  createAnswerMonitor,
  ANOMALY_TYPES,
  QUESTION_TYPE_LABELS,
  DEFAULT_CONFIG,
  analyzeRepeated,
  analyzeMismatch,
  normalizeChoiceKey
};

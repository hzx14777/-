/**
 * AI 标准答案引擎（本地规则版）
 * 依据《考试大厅改造 · 契约与分工》§4「AI 标准答案引擎」实现：
 *   - 零依赖：只用 Node 内建能力，不联网、不读写文件、不装包
 *   - 纯函数：question → 标准答案与解析，除读取 YJ_AI_ANSWER_MODE 外不依赖模块外状态
 *   - 定位：项目现状仍是「本地规则引擎」，未接入真实大模型
 *
 * 规则优先级（契约 §4 表，自上而下命中即返回）：
 *   1. 有 answer 且有 analysis        → 原样          bank    1
 *   2. 有 answer 无 analysis          → 题库答案 + 生成解析   bank+ai 0.95
 *   3. 无 answer，解析含「答案：X」   → 抽取 X        ai      0.75
 *   4. 无 answer，single/multiple/judge → 关键词重合度取最优  ai   ≤0.5（需复核）
 *   5. 无 answer，blank               → 引号/关键词抽取，按 ____ 对齐  ai  0.6
 *   6. 无 answer，essay               → scorePoints 分点参考答案      ai  0.55（需复核）
 *   兜底：任何输入都不抛异常、不返回空串，至少给「见解析」并标 needsReview。
 */

const AI_ANSWER_MODEL = 'yj-rule-answer-v1';
/** 仅用于在日志与自检中标注运行模式，不改变任何生成行为 */
const AI_ANSWER_MODE = process.env.YJ_AI_ANSWER_MODE || 'rule';

/* ---------------- 置信度（契约 §4 规则表给定值，不得随手给 1.0） ---------------- */
const CONF = {
  bank: 1, // 题库答案 + 题库解析，可直接采用
  bankWithAiAnalysis: 0.95, // 答案可信，解析由规则生成
  extracted: 0.75, // 从解析正文里抽到的答案
  blank: 0.6, // 填空题关键词抽取
  essay: 0.55, // 简答参考作答
  choiceCap: 0.5, // 客观题纯推断的上限（契约要求 ≤0.5）
  judgeGuess: 0.32,
  fallback: 0.3
};

/* ---------------- 知识点名称表 ----------------
 * 与 seed.js 章节 kps 同源的静态快照，用于把 kp 编号翻成中文考点名；
 * 查不到时一律退化为「题干关键词」，绝不输出 undefined。
 */
const KP_NAMES = {
  kp_py_11: '变量与命名规则', kp_py_12: '数值与字符串类型', kp_py_13: '类型转换与运算优先级',
  kp_py_21: '序列的索引与切片', kp_py_22: '字典的键值映射', kp_py_23: '可变与不可变对象',
  kp_py_31: '参数传递与默认值', kp_py_32: '作用域与闭包', kp_py_33: '模块导入机制',
  kp_py_41: '文件读写模式', kp_py_42: '异常捕获与处理', kp_py_43: '上下文管理器',
  kp_py_51: 'DataFrame 结构', kp_py_52: '缺失值处理', kp_py_53: '分组聚合',
  kp_dp_11: '案件字段规范', kp_dp_12: '时空编码', kp_dp_13: '数据分层',
  kp_dp_21: '去重与主键对齐', kp_dp_22: '缺失与异常值处理', kp_dp_23: '脱敏与合规',
  kp_dp_31: '时空立方体', kp_dp_32: '时空聚类', kp_dp_33: '轨迹分析',
  kp_dp_41: '热点识别方法', kp_dp_42: '预警指标设计', kp_dp_43: '研判报告结构',
  kp_ns_11: '对称加密', kp_ns_12: '非对称加密', kp_ns_13: '哈希与数字签名',
  kp_ns_21: '注入类攻击', kp_ns_22: '跨站脚本 XSS', kp_ns_23: '鉴权与越权缺陷'
};

/* ---------------- 基础文本工具（与 engine.js 的写法保持一致） ---------------- */
function text(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/\s+/g, ' ').trim();
}

function uniq(arr) {
  return Array.from(new Set(arr));
}

/** 句末补句号，避免出现「。。」 */
function sentence(s) {
  const t = text(s);
  if (!t) return '';
  return /[。！？；]$/.test(t) ? t : `${t}。`;
}

function hasAnswer(answer) {
  if (answer === null || answer === undefined) return false;
  if (Array.isArray(answer)) return answer.some((x) => hasAnswer(x));
  return text(answer).length > 0;
}

/** 题干里的填空占位数量 */
function blankCount(stem) {
  const s = text(stem);
  const m = s.match(/_{2,}|＿{2,}|（\s*）|\(\s*\)/g);
  return m ? m.length : 0;
}

/** 题干切词兜底：中英文都按标点切段，取前几段当关键词 */
function stemKeywords(stem, limit = 3) {
  const s = text(stem);
  if (!s) return [];
  const parts = s
    .split(/[，。；：？！、\s（）()“”"'‘’《》【】]/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2 && !/^(下列|以下|关于|请|简述|说明|试述|下列哪)/.test(x));
  const out = [];
  parts.forEach((p) => {
    if (out.length < limit) out.push(p.length > 12 ? p.slice(0, 12) : p);
  });
  return out;
}

function bigrams(s) {
  const t = text(s).replace(/[\s，。、；：？！的了对与和为在是]/g, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}

/** a 与 b 共享的双字片段数（用于关键词之外的弱信号） */
function overlapCount(a, b) {
  const B = bigrams(b);
  let n = 0;
  bigrams(a).forEach((x) => {
    if (B.has(x)) n += 1;
  });
  return n;
}

function splitSentences(s) {
  return String(s === null || s === undefined ? '' : s)
    .split(/[。；！？\n]/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 6);
}

/* ---------------- 类型归一 ---------------- */
const KNOWN_TYPES = ['single', 'multiple', 'judge', 'blank', 'essay'];
const TYPE_ALIAS = { choice: 'single', radio: 'single', checkbox: 'multiple', multi: 'multiple', tf: 'judge', fill: 'blank', short: 'essay', text: 'essay' };

function normalizeType(raw) {
  const s = text(raw).toLowerCase();
  if (KNOWN_TYPES.includes(s)) return { type: s, known: true };
  if (TYPE_ALIAS[s]) return { type: TYPE_ALIAS[s], known: true };
  // 未知类型按 essay 处理（契约要求）
  return { type: 'essay', known: false };
}

/* ---------------- 考点（kp）解析 ---------------- */
function resolveKpText(q) {
  const raw = Array.isArray(q.kp) ? q.kp : q.kp ? [q.kp] : [];
  const names = [];
  raw.forEach((k) => {
    if (k && typeof k === 'object') {
      const n = text(k.name || k.title || k.text || k.label);
      if (n) names.push(n);
      return;
    }
    const s = text(k);
    if (!s) return;
    if (KP_NAMES[s]) names.push(KP_NAMES[s]);
    else if (/[\u4e00-\u9fa5]/.test(s)) names.push(s); // kp 本身已是中文名称
  });
  if (names.length) return uniq(names).slice(0, 2).join('、');
  const kw = stemKeywords(q.stem, 2);
  if (kw.length) return `${kw.join('、')}（依题干关键词推断）`;
  return '题干核心表述';
}

/* ---------------- 匹配关键词（kp + scorePoints + 题干） ---------------- */
function matchKeywords(q) {
  const out = [];
  const points = Array.isArray(q.scorePoints) ? q.scorePoints : [];
  points.forEach((p) => {
    if (!p) return;
    (Array.isArray(p.keywords) ? p.keywords : []).forEach((k) => {
      const t = text(k);
      if (t) out.push(t);
    });
    const pt = text(p.text);
    if (pt) stemKeywords(pt, 2).forEach((k) => out.push(k));
  });
  const kps = Array.isArray(q.kp) ? q.kp : q.kp ? [q.kp] : [];
  kps.forEach((k) => {
    if (k && typeof k === 'object') {
      const n = text(k.name);
      if (n) out.push(n);
      return;
    }
    const s = text(k);
    if (s && KP_NAMES[s]) out.push(KP_NAMES[s]);
    else if (s && /[\u4e00-\u9fa5]/.test(s)) out.push(s);
  });
  stemKeywords(q.stem, 3).forEach((k) => out.push(k));
  return uniq(out.filter((k) => k.length >= 2));
}

/* ---------------- 答案展示格式 ---------------- */
/** 填空答案统一整理为「每个空一项」的字符串数组，与 judgeBlank 的逐空比对约定一致 */
function toBlankList(answer) {
  const raw = Array.isArray(answer) ? answer : [answer];
  const out = [];
  raw.forEach((x) => {
    if (Array.isArray(x)) {
      const first = x.map((y) => text(y)).filter(Boolean)[0];
      if (first) out.push(first);
      return;
    }
    const t = text(x);
    if (t) out.push(t);
  });
  return out;
}

/** 按题干 ____ 数量对齐填空数组，缺的补「（见解析）」，不出现空串 */
function alignBlank(list, stem) {
  const n = blankCount(stem);
  const need = Math.max(n, list.length, 1);
  const out = list.slice(0, need);
  while (out.length < need) out.push('（见解析）');
  return out.map((x) => (text(x) ? text(x) : '（见解析）'));
}

function formatAnswer(type, answer) {
  if (type === 'blank') return toBlankList(answer);
  if (type === 'multiple') {
    const arr = (Array.isArray(answer) ? answer : [answer]).map((x) => text(x)).filter(Boolean);
    return arr.length ? arr.join('') : '见解析';
  }
  if (type === 'single' || type === 'judge') {
    const v = Array.isArray(answer) ? answer.map((x) => text(x)).filter(Boolean)[0] : text(answer);
    return v || '见解析';
  }
  return text(Array.isArray(answer) ? answer.join('；') : answer) || '见解析';
}

function shownAnswer(display) {
  return Array.isArray(display) ? display.join('、') : display;
}

function optionContent(q, id) {
  const opts = Array.isArray(q.options) ? q.options : [];
  const hit = opts.find((o) => o && text(o.id) === text(id));
  return hit ? text(hit.content) : '';
}

/* ---------------- 规则说明（无题库解析时用于拼解析） ---------------- */
function ruleExplain(q, type, display) {
  const d = shownAnswer(display);
  if (type === 'single') {
    const c = optionContent(q, d);
    return c ? `本题为单项选择，正确项为 ${d}，即「${c}」，其余选项与题干要求不符` : `本题为单项选择，只有一项符合题干要求，正确项为 ${d}`;
  }
  if (type === 'multiple') {
    const letters = Array.from(d);
    const cs = letters.map((x) => optionContent(q, x)).filter(Boolean);
    return cs.length
      ? `本题为多项选择，正确项为 ${d}（${cs.join('；')}），漏选不得满分、错选不得分`
      : `本题为多项选择，正确项为 ${d}，漏选不得满分、错选不得分`;
  }
  if (type === 'judge') {
    return `本题为判断题，命题表述${d === 'T' ? '成立，故答案为正确（T）' : d === 'F' ? '不成立，故答案为错误（F）' : `应判为 ${d}`}`;
  }
  if (type === 'blank') {
    return `本题为填空题，共 ${blankCount(q.stem) || (Array.isArray(display) ? display.length : 1)} 个空，须按 ____ 出现顺序逐空对应，同义表述可酌情给分`;
  }
  return `本题为简答题，须按题干要求分点作答，见参考要点`;
}

/* ---------------- 解析生成 ---------------- */
function buildAnalysis(q, type, display, bankAnalysis, kpText) {
  const kp = kpText || resolveKpText(q);
  const body = text(bankAnalysis) || ruleExplain(q, type, display);
  if (type === 'essay') {
    const n = (Array.isArray(q.scorePoints) ? q.scorePoints : []).length;
    const tail = n
      ? `参考作答按 ${n} 个评分要点分点展开，答出要点关键词即可对应得分，表述完整、层次清晰者优先。`
      : '未提供结构化评分要点，建议按「概念—依据—做法」三层给分，并由教师复核。';
    const head = `本题考查${kp}`;
    // 题库解析本身以「考查」开头时改用逗号衔接，避免「考查…考查…」的重复表述
    if (/^考查/.test(body)) return `${head}，${body.replace(/[。.．]\s*$/, '')}。${tail}`;
    return `${sentence(head)}${sentence(body)}${tail}`;
  }
  // 客观题统一模板：正确答案为 X。{题库解析或规则说明}。考查 … 的掌握情况。
  const lead = type === 'blank' ? `正确答案依次为 ${shownAnswer(display)}` : `正确答案为 ${shownAnswer(display)}`;
  return `${sentence(lead)}${sentence(body)}${sentence(`考查${kp}的掌握情况`)}`;
}

/* ---------------- 规则 3：从解析正文里抽答案 ---------------- */
function extractFromAnalysis(analysis, type) {
  const s = text(analysis);
  if (!s) return null;
  const re = /(?:正确答案|参考答案|标准答案|答案|应选|应填|正确选项)(?:为|是|应为|应是|：|:)\s*([A-ZＡ-Ｚ]{1,6}|正确|错误|对|错|[^\s。；，,、]{1,30})/;
  const m = s.match(re);
  if (!m) return null;
  const raw = text(m[1]).replace(/[。．.]$/, '');
  if (!raw) return null;
  if (type === 'judge') {
    if (/^(正确|对|T|TRUE|是)$/i.test(raw)) return 'T';
    if (/^(错误|错|F|FALSE|否)$/i.test(raw)) return 'F';
    return raw;
  }
  if (type === 'blank') return toBlankList(raw.split(/[、，,\/]/).map((x) => x.trim()));
  if (type === 'multiple') return raw.replace(/[\s、，,\/]/g, '');
  return raw;
}

/** 剔除解析里「答案：X」这类已单独成句的声明，避免与模板重复 */
function stripAnswerDeclare(analysis) {
  return text(analysis)
    .replace(
      /(?:正确答案|参考答案|标准答案|答案|应选|应填|正确选项)(?:为|是|应为|应是|：|:)\s*(?:[A-ZＡ-Ｚ]{1,6}|正确|错误|对|错|[^\s。；，,、]{1,30})[。.．]?/g,
      ''
    )
    .replace(/^[。；，\s]+/, '')
    .trim();
}

/* ---------------- 规则 4：客观题按关键词重合度取最优 ---------------- */
function pickOptions(q, type) {
  const opts = (Array.isArray(q.options) ? q.options : []).filter((o) => o && (text(o.id) || text(o.content)));
  const kws = matchKeywords(q);
  const scored = opts.map((o, i) => {
    const content = text(o.content);
    let score = 0;
    kws.forEach((k) => {
      if (content.includes(k)) score += 2;
      else if (k.length >= 3 && content.includes(k.slice(0, 2)) && content.includes(k.slice(-2))) score += 1;
    });
    // 与题干共享术语属于弱信号，限幅避免长选项占便宜
    score += Math.min(3, overlapCount(content, q.stem)) * 0.3;
    return { id: text(o.id) || 'ABCDEF'[i] || String(i + 1), content, score, order: i };
  });
  if (!scored.length) return { chosen: [], best: 0, guessed: false };
  const best = scored.reduce((a, b) => (b.score > a.score ? b : a), scored[0]);
  if (best.score <= 0) return { chosen: [best], best: 0, guessed: true };
  if (type !== 'multiple') return { chosen: [best], best: best.score, guessed: false };
  const floor = best.score * 0.75;
  const chosen = scored.filter((x) => x.score > 0 && x.score >= floor).slice(0, 3);
  return { chosen: chosen.length ? chosen : [best], best: best.score, guessed: false };
}

function judgeByStem(stem) {
  const s = text(stem);
  // 绝对化/否定式表述的判断题多为错误命题，纯陈述句按成立处理
  const absolute = /(不能|不可|不得|无需|不需要|不必|只能|一律|一概|均|所有|任何|直接|只要|即可)/.test(s);
  return absolute ? 'F' : 'T';
}

/* ---------------- 规则 5：填空题抽取 ---------------- */
function pickBlank(q, analysis) {
  const kws = [];
  (Array.isArray(q.scorePoints) ? q.scorePoints : []).forEach((p) => {
    if (p && Array.isArray(p.keywords)) p.keywords.forEach((k) => {
      const t = text(k);
      if (t) kws.push(t);
    });
  });
  if (kws.length) return alignBlank(kws, q.stem);
  // 解析中的引号内容
  const s = text(analysis);
  const quoted = [];
  const re = /[「『“"'‘]([^」』”"'’]{1,20})[」』”"'’]/g;
  let m = re.exec(s);
  while (m) {
    if (text(m[1])) quoted.push(text(m[1]));
    m = re.exec(s);
  }
  if (quoted.length) return alignBlank(quoted, q.stem);
  // ____ 邻近的 2~8 字短语
  const near = s.match(/[_＿]{2,}\s*([^\s，。；、]{2,8})/g);
  if (near) {
    const picked = near.map((x) => x.replace(/^[_＿]{2,}\s*/, '')).filter(Boolean);
    if (picked.length) return alignBlank(picked, q.stem);
  }
  return alignBlank([], q.stem);
}

/* ---------------- 规则 6：简答题分点参考作答 ---------------- */
function buildEssayAnswer(q, kpText, analysis) {
  const kp = kpText || resolveKpText(q);
  const points = (Array.isArray(q.scorePoints) ? q.scorePoints : []).filter(
    (p) => p && (text(p.text) || (Array.isArray(p.keywords) && p.keywords.some((k) => text(k))))
  );
  const lines = [];
  if (points.length) {
    points.forEach((p, i) => {
      const t = text(p.text) || (p.keywords || []).map((k) => text(k)).filter(Boolean).join('、');
      lines.push(`${i + 1}. ${t || '（见解析）'}`);
    });
    const ws = points.map((p) => (typeof p.weight === 'number' ? `${Math.round(p.weight * 100) / 100}` : ''));
    const weightText = ws.every(Boolean) ? `，权重 ${ws.join(' / ')}` : '';
    lines.push(`评分要点：共 ${points.length} 个要点${weightText}，答出要点关键词即得分，表述完整、层次清晰者优先。`);
    return lines.join('\n');
  }
  // 无 scorePoints 时，把解析拆句当要点，仍保持分点结构
  const sents = splitSentences(analysis).slice(0, 3);
  if (sents.length) {
    sents.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
    lines.push(`评分要点：共 ${sents.length} 个要点，按解析中「${kp}」相关表述逐点给分，缺要点按比例扣分。`);
    return lines.join('\n');
  }
  lines.push(`1. 先界定题干所问的核心概念与判断依据（${kp}）`);
  lines.push('2. 再分条列出关键做法、适用条件与注意事项');
  lines.push('3. 最后说明常见误区或风险点，呼应题干要求');
  lines.push(`评分要点：上述 3 个维度各占约三分之一，答案须与「${kp}」直接相关，未结合题干者不得分。`);
  return lines.join('\n');
}

/* ---------------- 结果封装（字段顺序与契约一致） ---------------- */
function result(answer, analysis, source, confidence, needsReview) {
  return {
    answer,
    analysis,
    source,
    confidence,
    needsReview,
    model: AI_ANSWER_MODEL,
    generatedAt: new Date().toISOString()
  };
}

/**
 * 生成单题标准答案
 * question: { qid, type, stem, options, answer, analysis, scorePoints, kp }
 * → { answer, analysis, source: 'bank'|'ai'|'bank+ai', confidence, needsReview, model, generatedAt }
 */
function generateStandardAnswer(question) {
  const q = question && typeof question === 'object' ? question : {};
  try {
    const { type, known } = normalizeType(q.type);
    const kpText = resolveKpText(q);
    const bankAnalysis = text(q.analysis);

    /* ---- 规则 1 / 2：题库已有答案 ---- */
    if (hasAnswer(q.answer)) {
      const display = formatAnswer(type, q.answer);
      if (type === 'blank') {
        // 填空统一对齐到 ____ 数量
        const aligned = alignBlank(Array.isArray(display) ? display : [display], q.stem);
        const analysis = bankAnalysis
          ? bankAnalysis
          : buildAnalysis(q, type, aligned, '', kpText);
        return result(aligned, analysis, bankAnalysis ? 'bank' : 'bank+ai', bankAnalysis ? CONF.bank : CONF.bankWithAiAnalysis, !bankAnalysis && !known);
      }
      if (bankAnalysis) {
        // 有答案有解析：原样返回（题库可信度最高）
        return result(display, q.analysis, 'bank', CONF.bank, false);
      }
      // 有答案无解析：答案照用，解析依 kp / scorePoints / 题干生成
      const analysis = buildAnalysis(q, type, display, '', kpText);
      return result(display, analysis, 'bank+ai', CONF.bankWithAiAnalysis, !known);
    }

    /* ---- 规则 3：从解析正文抽取答案（简答除外，简答必须保持分点结构） ---- */
    if (type !== 'essay') {
      const extracted = extractFromAnalysis(bankAnalysis, type);
      if (extracted && hasAnswer(extracted)) {
        const display = type === 'blank' ? alignBlank(extracted, q.stem) : formatAnswer(type, extracted);
        const body = stripAnswerDeclare(bankAnalysis);
        return result(display, buildAnalysis(q, type, display, body, kpText), 'ai', CONF.extracted, !known);
      }
    }

    /* ---- 规则 5：填空题 ---- */
    if (type === 'blank') {
      const display = pickBlank(q, bankAnalysis);
      const analysis = `${buildAnalysis(q, type, display, bankAnalysis, kpText)}该答案由规则引擎自${bankAnalysis ? '解析表述' : '评分要点'}中抽取，请人工复核。`;
      return result(display, analysis, 'ai', CONF.blank, !known);
    }

    /* ---- 规则 6：简答题（含未知类型兜底） ---- */
    if (type === 'essay') {
      const answer = buildEssayAnswer(q, kpText, bankAnalysis);
      const analysis = buildAnalysis(q, type, '', bankAnalysis, kpText);
      return result(answer, analysis, 'ai', CONF.essay, true);
    }

    /* ---- 规则 4：客观题按关键词重合度取最优 ---- */
    if (type === 'judge' && !(Array.isArray(q.options) && q.options.length)) {
      const display = judgeByStem(q.stem);
      const analysis = `${buildAnalysis(q, type, display, '', kpText)}该判断由规则引擎依据题干表述倾向推断，未经题库校验，请人工复核。`;
      return result(display, analysis, 'ai', CONF.judgeGuess, true);
    }
    const picked = pickOptions(q, type);
    if (!picked.chosen.length) {
      // 选项缺失：仍给可判定结论，绝不返回空串
      const answer = type === 'multiple' ? '见解析' : type === 'judge' ? '见解析' : '见解析';
      const analysis = `${sentence(`本题考查${kpText}`)}题干未提供可选项，规则引擎无法定位答案，请人工补录后复核。`;
      return result(answer, analysis, 'ai', CONF.fallback, true);
    }
    const display = type === 'multiple' ? picked.chosen.map((x) => x.id).join('') : picked.chosen[0].id;
    const conf = picked.guessed
      ? CONF.fallback
      : Math.min(CONF.choiceCap, Number((0.28 + Math.min(0.18, picked.best * 0.04)).toFixed(2)));
    const analysis = `${buildAnalysis(q, type, display, '', kpText)}该答案由规则引擎依选项文本与知识点/评分要点的关键词重合度推断，可信度有限，请人工复核。`;
    return result(display, analysis, 'ai', conf, true);
  } catch (e) {
    // 兜底：任何异常都降级为「见解析」，保证不阻断发布流程
    return result('见解析', `本题考查题干核心表述，答案生成时出现异常（${text(e && e.message)}），请人工复核。`, 'ai', CONF.fallback, true);
  }
}

/**
 * 批量生成标准答案（顺序与入参一致）
 * questions: question[]
 * → { source: 'ai'|'bank'|'mixed', model, generatedAt, items: [{ qid, answer, analysis, answerSource, confidence, needsReview }] }
 */
function buildStandardAnswers(questions) {
  const list = Array.isArray(questions) ? questions : [];
  const raws = list.map((q) => generateStandardAnswer(q));
  const items = list.map((q, i) => {
    const r = raws[i];
    const src = q && typeof q === 'object' ? q : {};
    return {
      qid: text(src.qid || src.id),
      answer: r.answer,
      analysis: r.analysis,
      // 契约 §3.2 限定 answerSource ∈ {ai, bank}：bank+ai 的「答案」仍来自题库
      answerSource: r.source === 'ai' ? 'ai' : 'bank',
      confidence: r.confidence,
      needsReview: r.needsReview
    };
  });
  const kinds = uniq(raws.map((r) => r.source));
  let source = 'mixed';
  if (list.length === 0) source = 'bank'; // 无题目时不存在 AI 生成内容
  else if (kinds.length === 1 && kinds[0] === 'bank') source = 'bank';
  else if (kinds.length === 1 && kinds[0] === 'ai') source = 'ai';
  return { source, model: AI_ANSWER_MODEL, generatedAt: new Date().toISOString(), items };
}

/* ---------------- 自检：node ai-answer.js --selftest ---------------- */
function clip(s, n) {
  const t = text(s);
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function summary(r) {
  const a = Array.isArray(r.answer) ? `[${r.answer.join(' | ')}]` : text(r.answer);
  return `source=${r.source} conf=${r.confidence} review=${r.needsReview} answer=${clip(a, 40)} analysis=${clip(r.analysis, 56)}`;
}

function runSelfTest() {
  const cases = [
    {
      name: '有答案+有解析（题库原样）',
      q: {
        id: 'q_t1', type: 'single', stem: '警务数据规范中，对案件编号的要求是？',
        options: [{ id: 'A', content: '同一案件可重复编号' }, { id: 'B', content: '全局唯一且不可复用' }],
        answer: 'B', analysis: '案件编号是案件数据的唯一主键，必须全局唯一且不可复用。', kp: ['kp_dp_11']
      },
      check: (r) => [
        [r.source === 'bank', `source 应为 bank，实为 ${r.source}`],
        [r.confidence === 1, `confidence 应为 1，实为 ${r.confidence}`],
        [r.needsReview === false, 'needsReview 应为 false'],
        [r.answer === 'B', `answer 应为 B，实为 ${r.answer}`],
        [/唯一主键/.test(r.analysis), '解析应保留题库原文']
      ]
    },
    {
      name: '有答案无解析（bank+ai）',
      q: {
        id: 'q_t2', type: 'judge', stem: '数据分层中，汇总层的数据必须能够回溯到贴源层记录。',
        options: null, answer: 'T', analysis: '', kp: ['kp_dp_13']
      },
      check: (r) => [
        [r.source === 'bank+ai', `source 应为 bank+ai，实为 ${r.source}`],
        [r.confidence === 0.95, `confidence 应为 0.95，实为 ${r.confidence}`],
        [r.answer === 'T', `answer 应为 T，实为 ${r.answer}`],
        [/正确答案为 T/.test(r.analysis), '解析应含「正确答案为 T」'],
        [/考查数据分层/.test(r.analysis), '解析应点出考点（kp 名称）'],
        [!/undefined/.test(r.analysis), '解析不得出现 undefined']
      ]
    },
    {
      name: '无答案客观题（关键词重合度）',
      q: {
        id: 'q_t3', type: 'single', stem: '数据分层中，贴源层的主要职责是？',
        options: [
          { id: 'A', content: '面向研判主题做聚合' },
          { id: 'B', content: '保持数据原始形态，不做清洗' },
          { id: 'C', content: '统一做脱敏后入库' },
          { id: 'D', content: '对外提供报表服务' }
        ],
        answer: null, analysis: '', kp: ['kp_dp_13'],
        scorePoints: [{ text: '贴源层保持原始形态，不做清洗', keywords: ['原始形态', '不做清洗'], weight: 1 }]
      },
      check: (r) => [
        [r.source === 'ai', `source 应为 ai，实为 ${r.source}`],
        [r.confidence <= 0.5, `confidence 应 ≤0.5，实为 ${r.confidence}`],
        [r.needsReview === true, 'needsReview 应为 true'],
        [r.answer === 'B', `answer 应为 B，实为 ${r.answer}`],
        [/考查/.test(r.analysis), '解析应点出考点']
      ]
    },
    {
      name: '填空题（数组 + ____ 对齐）',
      q: {
        id: 'q_t4', type: 'blank', stem: '预警指标中，观察短期波动用 ____ 指标，观察长期趋势用 ____ 指标。',
        answer: null, analysis: '环比反映相邻周期变化，同比消除季节因素。', kp: ['kp_dp_42'],
        scorePoints: [{ text: '短期波动用环比', keywords: ['环比'], weight: 0.5 }, { text: '长期趋势用同比', keywords: ['同比'], weight: 0.5 }]
      },
      check: (r) => [
        [Array.isArray(r.answer), 'answer 应为数组'],
        [r.answer.length === 2, `answer 长度应为 2，实为 ${r.answer.length}`],
        [r.answer[0] === '环比' && r.answer[1] === '同比', `answer 应为 [环比, 同比]，实为 ${JSON.stringify(r.answer)}`],
        [r.confidence === 0.6, `confidence 应为 0.6，实为 ${r.confidence}`],
        [r.source === 'ai', `source 应为 ai，实为 ${r.source}`]
      ]
    },
    {
      name: '简答题（scorePoints 分点）',
      q: {
        id: 'q_t5', type: 'essay', stem: '简述案件数据清洗中「去重」与「缺失值处理」的判断依据。',
        answer: null, analysis: '考查清洗规则能否落到可执行判断。', kp: ['kp_dp_21', 'kp_dp_22'],
        scorePoints: [
          { text: '去重以案件编号为主键，保留更新时间最新记录', keywords: ['案件编号', '最新'], weight: 0.4 },
          { text: '主键冲突无法判定时转人工核验', keywords: ['人工核验'], weight: 0.3 },
          { text: '缺失值区分随机缺失与系统性缺失', keywords: ['随机缺失', '系统性', '缺失机制'], weight: 0.3 }
        ]
      },
      check: (r) => [
        [r.source === 'ai', `source 应为 ai，实为 ${r.source}`],
        [r.confidence === 0.55, `confidence 应为 0.55，实为 ${r.confidence}`],
        [r.needsReview === true, 'needsReview 应为 true'],
        [/^1\. .+\n2\. .+\n3\. /s.test(r.answer), 'answer 应为 1./2./3. 分点结构'],
        [/评分要点/.test(r.answer), 'answer 应含「评分要点」'],
        [/option/.test('') === false, 'noop']
      ]
    },
    {
      name: '空对象（兜底不抛异常）',
      q: {},
      check: (r) => [
        [typeof r.answer === 'string' && r.answer.length > 0, `answer 不得为空，实为 ${JSON.stringify(r.answer)}`],
        [text(r.analysis).length > 0, 'analysis 不得为空'],
        [r.needsReview === true, 'needsReview 应为 true'],
        [r.confidence <= 0.55, `confidence 应 ≤0.55，实为 ${r.confidence}`],
        [r.source === 'ai', `source 应为 ai，实为 ${r.source}`]
      ]
    },
    {
      name: '补充：无答案但从解析抽取「答案：X」',
      q: {
        id: 'q_t7', type: 'single', stem: 'AES 属于哪一类算法？',
        options: [{ id: 'A', content: '非对称加密' }, { id: 'B', content: '对称加密' }],
        answer: null, analysis: '答案：B。AES 加解密使用同一把密钥，属于对称加密。', kp: ['kp_ns_11']
      },
      check: (r) => [
        [r.source === 'ai', `source 应为 ai，实为 ${r.source}`],
        [r.confidence === 0.75, `confidence 应为 0.75，实为 ${r.confidence}`],
        [r.answer === 'B', `answer 应为 B，实为 ${r.answer}`]
      ]
    }
  ];

  console.log(`AI 标准答案引擎自检 · model=${AI_ANSWER_MODEL} mode=${AI_ANSWER_MODE}`);
  let failed = 0;
  cases.forEach((c, i) => {
    let r = null;
    const problems = [];
    try {
      r = generateStandardAnswer(c.q);
    } catch (e) {
      problems.push(`抛出异常：${e && e.message}`);
    }
    if (r) {
      if (!hasAnswer(r.answer)) problems.push('answer 为空');
      if (!text(r.analysis)) problems.push('analysis 为空');
      if (!['bank', 'ai', 'bank+ai'].includes(r.source)) problems.push(`source 非法：${r.source}`);
      try {
        c.check(r).forEach(([ok, msg]) => {
          if (!ok) problems.push(msg);
        });
      } catch (e) {
        problems.push(`断言异常：${e && e.message}`);
      }
    }
    const ok = problems.length === 0;
    if (!ok) failed += 1;
    console.log(`[${i + 1}] ${ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (r) console.log(`     ${summary(r)}`);
    problems.forEach((p) => console.log(`     ✗ ${p}`));
  });

  // 批量接口冒烟：顺序、qid、source 汇总
  const batch = buildStandardAnswers([cases[0].q, cases[2].q]);
  const orderOk = batch.items[0].qid === 'q_t1' && batch.items[1].qid === 'q_t3';
  const batchOk = orderOk && batch.source === 'mixed' && batch.items.every((it) => hasAnswer(it.answer));
  if (!batchOk) failed += 1;
  console.log(`[${cases.length + 1}] ${batchOk ? 'PASS' : 'FAIL'}  批量接口 buildStandardAnswers`);
  console.log(`     source=${batch.source} items=${batch.items.map((it) => `${it.qid}:${it.answerSource}/${it.confidence}`).join(' ')}`);

  console.log(`\n结果：${cases.length + 1 - failed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exitCode = 1;
  return failed === 0;
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) runSelfTest();
  else console.log('用法：node ai-answer.js --selftest');
}

module.exports = { AI_ANSWER_MODEL, AI_ANSWER_MODE, generateStandardAnswer, buildStandardAnswers };

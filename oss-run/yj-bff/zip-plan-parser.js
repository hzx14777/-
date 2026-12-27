/**
 * 多周学习方案与真题压缩包解析引擎（支持 .zip / .md / .txt / .json）
 *
 * 针对真实题库结构（如《25网二_Web安全13周题库_零基础版.zip》）：
 * - 纯 JS 解析 ZIP（零依赖、不依赖系统命令），自动识别 UTF-8 / GBK 文件名，忽略 __MACOSX / 隐藏文件
 * - 自动识别按周划分的目录（第01周_xxx / 第1周 / 第一周 / Week01 / 周次写在扁平文件名中）
 * - 周次归属以「题目编号前缀 W01-」为最高优先级做复核，避免错放文件导致某周题目串到其他周
 * - 支持单文件 .md / .txt 内按「## 第N周」分节解析多周
 * - 精准解析 单选题.md / 多选题.md / 判断题.md / 论述题.md 的题目块与「参考答案与解析」块
 */
const path = require('node:path');
const zlib = require('node:zlib');

const TYPE_RANK = { single: 0, multiple: 1, judge: 2, essay: 3 };

function detectTypeFromName(name) {
  const s = String(name || '');
  if (/多选|多项选择|不定项/i.test(s)) return 'multiple';
  if (/单选|单项选择/i.test(s)) return 'single';
  if (/判断/i.test(s)) return 'judge';
  if (/论述|简答|主观|问答|案例/i.test(s)) return 'essay';
  return '';
}

function inferTypeFromQuestionId(id) {
  const m = String(id || '').match(/[-_]([SMJE])(?=\d|[-_]|$)/i);
  if (!m) return '';
  return { S: 'single', M: 'multiple', J: 'judge', E: 'essay' }[m[1].toUpperCase()] || '';
}

function inferTypeForQuestion(id, qText, aText, fallback) {
  if (fallback) return fallback;
  const byId = inferTypeFromQuestionId(id);
  if (byId) return byId;
  const q = String(qText || '');
  if (/正确\s*\/\s*错误|请选择.*正确/.test(q)) return 'judge';
  const optCount = (q.match(/^\s*[A-F][.、．:：\)]\s*\S/gm) || []).length;
  if (optCount >= 2) return 'single';
  return 'essay';
}

/* ------------------------------------------------------------------ */
/* 周次识别                                                             */
/* ------------------------------------------------------------------ */

const CN_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cnToNum(s) {
  const str = String(s || '').trim();
  if (!str) return NaN;
  if (/^\d+$/.test(str)) return Number(str);
  if (str === '十') return 10;
  const idx = str.indexOf('十');
  if (idx < 0) return CN_DIGITS[str] || NaN;
  const tens = idx === 0 ? 1 : (CN_DIGITS[str[0]] || 0);
  const ones = idx === str.length - 1 ? 0 : (CN_DIGITS[str[idx + 1]] || 0);
  return tens * 10 + ones;
}

function weekMarkerFromText(text, strictStart) {
  // 「13周题库」「13周题」这类是资料标题里的数量，不是周次目录，排除
  const s = strictStart ? `^${String(text || '').trim()}` : String(text || '');
  const head = strictStart ? '^' : '';
  let m = s.match(new RegExp(`${head}\\s*第\\s*0*(\\d{1,2})\\s*周(?!题|库|目)`));
  if (m) return { weekNo: Number(m[1]), index: m.index, length: m[0].length };
  m = s.match(new RegExp(`${head}\\s*第\\s*([一二三四五六七八九十]{1,3})\\s*周(?!题|库|目)`));
  if (m) {
    const n = cnToNum(m[1]);
    if (n >= 1 && n <= 60) return { weekNo: n, index: m.index, length: m[0].length };
  }
  if (strictStart) {
    m = s.match(/^\s*week[\s_-]*0*(\d{1,2})(?![0-9])/i);
  } else {
    m = s.match(/(?:^|[^A-Za-z])week[\s_-]*0*(\d{1,2})(?![0-9])/i);
  }
  if (m) {
    const num = m[0].match(/(\d{1,2})$/);
    if (num) return { weekNo: Number(num[1]), index: m.index, length: m[0].length };
  }
  return null;
}

function isPlanDocName(s) {
  return /学习计划|学习总览|总览|说明|目录|大纲|README|索引/i.test(String(s || ''));
}

function cleanChapterSuffix(s) {
  let t = String(s || '').trim();
  t = t.replace(
    /[\s_\-—·]+(?:单选题|多选题|判断题|论述题|简答题|选择题|学习计划|学习总览|总览|说明|目录|大纲|README)$/i,
    ''
  ).trim();
  return t;
}

function isTypeOnlyName(s) {
  const t = String(s || '').trim();
  if (!t) return true;
  const stripped = t
    .replace(/(单选题|多选题|判断题|论述题|简答题|选择题|学习计划|学习总览|总览|说明|目录|大纲|README|single|multiple|judge|essay|题)/gi, '')
    .replace(/[\s_\-—0-9]+/g, '');
  if (stripped.length === 0 && /(单选|多选|判断|论述|简答|选择|学习计划|总览|说明|目录|大纲|README|single|multiple|judge|essay)/i.test(t)) return true;
  return isPlanDocName(t);
}

function parseWeekFromQuestionId(id) {
  const s = String(id || '');
  const m = s.match(/^W(\d{1,2})[\-_]/i);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 60) return n;
  }
  const m2 = s.match(/^第(\d{1,2})周/);
  if (m2) {
    const n = Number(m2[1]);
    if (n >= 1 && n <= 60) return n;
  }
  return null;
}

/** 从文件/目录相对路径里找到最近的周次标记及章节名（优先「第N周」开头的目录） */
function locateWeek(rel) {
  const segs = String(rel || '').split('/').filter(Boolean);
  const build = (i, mk) => {
    const seg = segs[i].replace(/\.(md|txt|json)$/i, '');
    let chap = seg.slice(mk.index + mk.length).replace(/^[\s_\-—·:：.、]+/, '');
    chap = cleanChapterSuffix(chap);
    if (isTypeOnlyName(chap)) chap = '';
    return { weekNo: mk.weekNo, chapterName: chap, fromFile: i === segs.length - 1 };
  };
  // 第一轮：目录/文件名以「第N周」或 WeekN 开头
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i].replace(/\.(md|txt|json)$/i, '');
    const mk = weekMarkerFromText(seg, true);
    if (mk) return build(i, mk);
  }
  // 第二轮：宽松匹配（如 法律与授权边界_第01周_单选题.md）
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i].replace(/\.(md|txt|json)$/i, '');
    const mk = weekMarkerFromText(seg, false);
    if (mk) return build(i, mk);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 纯 JS ZIP 读取（支持 store / deflate，UTF-8 与 GBK 文件名）            */
/* ------------------------------------------------------------------ */

function decodeZipName(buf, utf8Flag) {
  if (utf8Flag) return buf.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    /* 非 UTF-8 文件名：Windows 压缩工具常用 GBK */
  }
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

function decodeText(buf) {
  let s = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
  if (s.length >= 3 && s[0] === 0xef && s[1] === 0xbb && s[2] === 0xbf) s = s.subarray(3);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(s);
  } catch {
    try {
      return new TextDecoder('gbk').decode(s);
    } catch {
      return s.toString('utf8');
    }
  }
}

function isJunkPath(rel) {
  const segs = String(rel || '').split('/');
  return segs.some(
    (s) =>
      s === '__MACOSX' ||
      s === '.DS_Store' ||
      s === 'Thumbs.db' ||
      s.startsWith('._') ||
      s.startsWith('~$') ||
      (s.startsWith('.') && s.length > 1)
  );
}

function readZipTxtEntries(buf) {
  const min = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 压缩包');
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) throw new Error('暂不支持 ZIP64 压缩包，请重新压缩为标准 ZIP');

  const entries = [];
  let off = cdOffset;
  for (let i = 0; i < total; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('ZIP 目录损坏，无法读取文件列表');
    const flag = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const nameBuf = buf.subarray(off + 46, off + 46 + nlen);
    const name = decodeZipName(nameBuf, (flag & 0x800) !== 0).replace(/\\/g, '/');
    off += 46 + nlen + elen + clen;
    if (!name || name.endsWith('/')) continue;
    if (!/\.(md|txt|json)$/i.test(name)) continue;
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('ZIP 文件头损坏');
    const lnlen = buf.readUInt16LE(lho + 26);
    const lelen = buf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + lnlen + lelen;
    if (dataStart + csize > buf.length) throw new Error(`ZIP 文件内容被截断：${name}`);
    const data = buf.subarray(dataStart, dataStart + csize);
    let content;
    try {
      if (method === 0) content = Buffer.from(data);
      else if (method === 8) content = zlib.inflateRawSync(data);
      else continue; // 不支持的压缩算法直接跳过
    } catch {
      throw new Error(`ZIP 文件解压失败（可能已损坏）：${name}`);
    }
    entries.push({ rel: name, content });
  }
  return entries;
}

/* ------------------------------------------------------------------ */
/* Markdown 题目解析                                                    */
/* ------------------------------------------------------------------ */

/** 把 Markdown 拆成「题目块 / 答案块」，兼容答案区在前或在后 */
function parseBlocks(content) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const knownIds = new Set();
  for (const raw of lines) {
    const m = raw.match(/^###\s+([A-Za-z0-9_-]+)\s*[｜|]\s*(.+)$/);
    if (m) knownIds.add(m[1].trim());
  }

  const blocks = [];
  let currentId = null;
  let currentMode = null;
  let pipeTopic = '';
  let sectionTopic = '';
  let buffer = [];

  const flush = () => {
    if (!currentId || !currentMode) return;
    const text = buffer.join('\n').trim();
    if (!text) return;
    blocks.push({
      id: currentId,
      mode: currentMode,
      text,
      topic: currentMode === 'q' ? pipeTopic || sectionTopic : ''
    });
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const topicM = line.match(/^##\s+主题\d*[:：]?\s*(.+)$/);
    if (topicM) {
      sectionTopic = topicM[1].trim();
      continue;
    }
    // 题目头：### W01-S001｜知识点
    const qHead = line.match(/^###\s+([A-Za-z0-9_-]+)\s*[｜|]\s*(.+)$/);
    if (qHead) {
      flush();
      currentId = qHead[1].trim();
      pipeTopic = qHead[2].trim();
      currentMode = 'q';
      buffer = [];
      continue;
    }
    // 答案头：### W01-S001（无竖线，且必须是已出现过的题号）
    const aHead = line.match(/^###\s+([A-Za-z0-9_-]+)\s*$/);
    if (aHead && knownIds.has(aHead[1].trim())) {
      flush();
      currentId = aHead[1].trim();
      currentMode = 'a';
      buffer = [];
      continue;
    }
    if (currentId) buffer.push(line);
  }
  flush();
  return blocks;
}

function normalizeQuestion(rec, type, chapterName) {
  const qText = rec.qText || '';
  const aText = rec.aText || '';
  const stemLines = [];
  const options = [];
  let inlineAns = '';
  let inlineAnalysis = '';

  for (const rawLine of qText.split('\n')) {
    const l = rawLine;
    const t = l.trim();
    const ansLine = t.match(/^[*_]{0,2}参考答案[*_]{0,2}\s*[:：]\s*[*_]{0,2}\s*(.+?)\s*[*_]{0,2}$/);
    if (ansLine) {
      inlineAns = ansLine[1].trim();
      continue;
    }
    const anaLine = t.match(/^[*_]{0,2}(?:答案解析|解析)[*_]{0,2}\s*[:：]\s*[*_]{0,2}\s*(.*?)\s*[*_]{0,2}$/);
    if (anaLine) {
      inlineAnalysis = anaLine[1].trim();
      continue;
    }
    const optM = l.match(/^\s*([A-F])[.、．:：\)]\s*(.+)$/);
    if (optM && (type === 'single' || type === 'multiple')) {
      options.push({ id: optM[1].toUpperCase(), content: optM[2].trim() });
      continue;
    }
    if (type === 'judge' && /^请选择[:：]\s*正确\s*\/\s*错误/.test(t)) continue;
    stemLines.push(l);
  }
  // 题库 Markdown 常用「--- + ## 参考答案与解析」分隔题目与答案区，避免把这行分隔符留在题干里
  const stripNoise = () => {
    for (;;) {
      while (stemLines.length && !stemLines[stemLines.length - 1].trim()) stemLines.pop();
      if (
        !stemLines.length ||
        !/^(?:-{3,}|\*{3,}|#{2,4}\s*(?:参考答案与解析|参考答案|答案与解析|参考答案及解析)\s*)$/.test(
          stemLines[stemLines.length - 1].trim()
        )
      ) {
        break;
      }
      stemLines.pop();
    }
  };
  stripNoise();
  const stem = stemLines.join('\n').trim();

  let rawAns = '';
  const fullAns = aText.match(/[*_]{0,2}参考答案[*_]{0,2}\s*[:：]\s*[*_]{0,2}\s*([^\n]+)/);
  if (fullAns) rawAns = fullAns[1].trim();
  else if (inlineAns) rawAns = inlineAns;

  let answer;
  if (type === 'single') {
    const m = rawAns.match(/[A-F]/i);
    answer = m ? m[0].toUpperCase() : rawAns;
  } else if (type === 'multiple') {
    const letters = rawAns.toUpperCase().match(/[A-F]/g) || [];
    answer = letters.length ? Array.from(new Set(letters)).sort() : (rawAns ? [rawAns] : []);
  } else if (type === 'judge') {
    if (!rawAns) answer = '';
    else if (/错误|不对|不正确|错|×|✗|FALSE|^F$/i.test(rawAns)) answer = 'F';
    else answer = 'T';
  } else {
    answer = rawAns;
  }

  let analysis = aText.replace(/[*_]{0,2}参考答案[*_]{0,2}\s*[:：]\s*[*_]{0,2}\s*[^\n]+\n?/, '').trim();
  if (!analysis) analysis = inlineAnalysis;

  return {
    id: rec.id,
    type,
    kpName: rec.topic || chapterName || '',
    chapterName: chapterName || '',
    stem,
    options,
    answer,
    analysis
  };
}

/**
 * 解析单个题型 Markdown（题目块 + 答案块），保留导出供兼容调用。
 * type 传空字符串时按题号（W01-S001 / -M / -J / -E）或内容自动判定题型。
 */
function parseQuestionMarkdown(content, type, chapterName) {
  const blocks = parseBlocks(content);
  const order = [];
  const byId = new Map();
  for (const b of blocks) {
    let rec = byId.get(b.id);
    if (!rec) {
      rec = { id: b.id, qText: '', aText: '', topic: '' };
      byId.set(b.id, rec);
      order.push(rec);
    }
    if (b.mode === 'q') {
      rec.qText = b.text;
      if (b.topic) rec.topic = b.topic;
    } else {
      rec.aText = b.text;
    }
  }
  const out = [];
  for (const rec of order) {
    const qType = inferTypeForQuestion(rec.id, rec.qText, rec.aText, type || '');
    const q = normalizeQuestion(rec, qType, chapterName);
    if (q.stem) out.push(q);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 多周聚合：周次复核 + 去重 + 稳定排序                                  */
/* ------------------------------------------------------------------ */

function weekKeyOf(no) {
  return `W${String(no).padStart(2, '0')}`;
}

function ensureWeek(map, weekNo, chapterName, fromFolder) {
  const key = weekKeyOf(weekNo);
  let w = map.get(key);
  if (!w) {
    w = {
      weekKey: key,
      weekNo,
      weekLabel: `第${String(weekNo).padStart(2, '0')}周`,
      chapterName: chapterName || '',
      chapterFromFolder: !!fromFolder && !!chapterName,
      planSummary: '',
      questions: [],
      _seen: new Set()
    };
    map.set(key, w);
  } else if (fromFolder && chapterName && !w.chapterFromFolder) {
    w.chapterName = chapterName;
    w.chapterFromFolder = true;
  }
  return w;
}

/**
 * 题目入池：优先以题号前缀（W02-…）决定周次，题号缺失或无前缀时才用目录周次，
 * 保证即使文件被放到别的周目录里，题目也不会串周。
 */
function addQuestion(map, folderWeekNo, folderChapter, q, fromFolder) {
  const idWeek = parseWeekFromQuestionId(q.id);
  const targetNo = idWeek || folderWeekNo;
  if (!targetNo) return;
  const targetFromFolder = !!fromFolder && targetNo === folderWeekNo;
  let w = map.get(weekKeyOf(targetNo));
  if (!w) w = ensureWeek(map, targetNo, targetFromFolder ? folderChapter : '', targetFromFolder);
  else if (targetFromFolder && folderChapter && !w.chapterFromFolder) ensureWeek(map, targetNo, folderChapter, true);

  // 题目错放到其他周目录时，章节名回退到来源目录/知识点
  let chap = w.chapterName;
  if (!chap) {
    const originWeek = folderWeekNo ? map.get(weekKeyOf(folderWeekNo)) : null;
    chap = (originWeek && originWeek.chapterName) || folderChapter || `第${String(targetNo).padStart(2, '0')}周`;
    if (!w.chapterFromFolder) w.chapterName = chap;
  }
  q.chapterName = w.chapterName || chap;
  if (!q.kpName) q.kpName = q.chapterName;

  const key = String(q.id || '').trim();
  if (!key || w._seen.has(key)) return;
  w._seen.add(key);
  w.questions.push(q);
}

/** 单文件 Markdown/TXT 按「第N周」标题分节；无分节标题返回 null */
function splitWeekSections(text) {
  const re = /^#{1,4}\s*第\s*(0*\d{1,2}|[一二三四五六七八九十]{1,3})\s*周\s*[：:、._\-—]?\s*([^\n#]*)$/;
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(re);
    if (m) {
      const no = cnToNum(m[1]);
      if (no >= 1 && no <= 60) {
        let chap = m[2].trim().replace(/^[：:、._\-—\s]+/, '');
        if (isTypeOnlyName(chap)) chap = '';
        current = { weekNo: no, chapterName: chap, lines: [] };
        sections.push(current);
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (!sections.length) return null;
  const chapByWeek = new Map();
  for (const s of sections) {
    if (!s.chapterName && chapByWeek.has(s.weekNo)) s.chapterName = chapByWeek.get(s.weekNo);
    if (s.chapterName) chapByWeek.set(s.weekNo, s.chapterName);
    s.text = s.lines.join('\n');
  }
  return sections;
}

function ingestMarkdown(map, text, opts) {
  const { defaultType = '', defaultWeekNo = null, defaultChapter = '', fromFolder = false } = opts || {};
  const sections = splitWeekSections(text);
  const work =
    sections && sections.length
      ? sections.map((s) => ({
          weekNo: s.weekNo,
          // 文件已放在某周目录内时，目录章节名优先于文件内标题（避免“第1周 单选题”之类标题覆盖章节）
          chapterName:
            fromFolder && s.weekNo === defaultWeekNo && defaultChapter
              ? defaultChapter
              : s.chapterName || (s.weekNo === defaultWeekNo ? defaultChapter : ''),
          text: s.text
        }))
      : [{ weekNo: defaultWeekNo, chapterName: defaultChapter, text: String(text || '') }];

  for (const sec of work) {
    const qs = parseQuestionMarkdown(sec.text, defaultType, sec.chapterName);
    for (const q of qs) {
      addQuestion(map, sec.weekNo, sec.chapterName, q, fromFolder && sec.weekNo === defaultWeekNo);
    }
  }
}

function sortQuestions(list) {
  return list.slice().sort((a, b) => {
    const ra = TYPE_RANK[a.type] ?? 9;
    const rb = TYPE_RANK[b.type] ?? 9;
    if (ra !== rb) return ra - rb;
    const na = Number((String(a.id).match(/(\d+)(?!.*\d)/) || [])[1] || 0);
    const nb = Number((String(b.id).match(/(\d+)(?!.*\d)/) || [])[1] || 0);
    if (na !== nb) return na - nb;
    return String(a.id).localeCompare(String(b.id));
  });
}

/* ------------------------------------------------------------------ */
/* JSON 题库导入                                                        */
/* ------------------------------------------------------------------ */

function normalizeJsonQuestion(raw, weekNo, chapterName, idx) {
  const q = raw && typeof raw === 'object' ? raw : {};
  const id = String(q.id || q.qid || `${weekKeyOf(weekNo)}-Q${String(idx + 1).padStart(3, '0')}`);
  let type = detectTypeFromName(q.type || '');
  if (!type) {
    const t = String(q.type || '').toLowerCase();
    if (t === 'single' || t === 'multiple' || t === 'judge' || t === 'essay') type = t;
  }
  if (!type) type = inferTypeForQuestion(id, q.stem || q.question || '', '', '');
  let options = [];
  if (Array.isArray(q.options)) {
    options = q.options
      .map((o, i) => {
        if (o && typeof o === 'object') {
          return { id: String(o.id || o.key || String.fromCharCode(65 + i)).toUpperCase(), content: String(o.content ?? o.text ?? o.label ?? '') };
        }
        const s = String(o);
        const m = s.match(/^\s*([A-F])[.、．:：\)]\s*(.+)$/);
        return m ? { id: m[1].toUpperCase(), content: m[2].trim() } : { id: String.fromCharCode(65 + i), content: s };
      })
      .filter((o) => o.content);
  }
  let answer = q.answer ?? q.correctAnswer ?? '';
  if (type === 'multiple') {
    if (Array.isArray(answer)) answer = answer.map((x) => String(x).toUpperCase()).sort();
    else answer = String(answer).toUpperCase().match(/[A-F]/g) || [];
  } else if (type === 'judge') {
    if (typeof answer === 'boolean') answer = answer ? 'T' : 'F';
    else {
      const s = String(answer).trim();
      if (/错误|不对|不正确|错|×|✗|FALSE|^F$/i.test(s)) answer = 'F';
      else if (s) answer = 'T';
    }
  } else if (type === 'single') {
    const m = String(answer).match(/[A-F]/i);
    answer = m ? m[0].toUpperCase() : String(answer || '').trim();
  } else {
    answer = String(answer ?? '');
  }
  return {
    id,
    type,
    kpName: String(q.kpName || q.topic || chapterName || ''),
    chapterName: chapterName || '',
    stem: String(q.stem ?? q.question ?? q.title ?? '').trim(),
    options,
    answer,
    analysis: String(q.analysis ?? q.explain ?? q.explanation ?? '').trim()
  };
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

/** 解压 ZIP / 解析多周学习方案与完整题池 */
function parseUploadedPackage({ fileName, base64Content }) {
  const ext = path.extname(fileName || '').toLowerCase();
  const buf = Buffer.from(String(base64Content || '').replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (!buf.length) throw new Error('文件内容为空');
  if (ext && !['.zip', '.md', '.txt', '.json'].includes(ext)) {
    throw new Error('仅支持 .zip / .md / .txt / .json 文件');
  }

  const weeksMap = new Map();
  let overviewText = '';

  if (ext === '.zip') {
    const entries = readZipTxtEntries(buf);
    for (const f of entries) {
      if (isJunkPath(f.rel)) continue;
      const text = decodeText(f.content);
      if (!text.trim()) continue;
      const base = path.posix.basename(f.rel);
      const loc = locateWeek(f.rel);
      const typeByName = detectTypeFromName(base);
      const hasQuestionHead = /^###\s+[A-Za-z0-9_-]+\s*[｜|]/m.test(text);

      if (!hasQuestionHead) {
        // 非题目文件：学习计划 / 总览，挂到对应周或作为方案总览
        if (loc) {
          const w = ensureWeek(weeksMap, loc.weekNo, loc.chapterName, true);
          if (!w.planSummary) w.planSummary = text.slice(0, 600);
        } else if (isPlanDocName(base)) {
          overviewText += text.slice(0, 800) + '\n';
        }
        continue;
      }

      ingestMarkdown(weeksMap, text, {
        defaultType: typeByName,
        defaultWeekNo: loc ? loc.weekNo : null,
        defaultChapter: loc ? loc.chapterName : '',
        fromFolder: !!loc
      });
    }
  } else if (ext === '.json') {
    const j = JSON.parse(decodeText(buf));
    const list = Array.isArray(j)
      ? j
      : Array.isArray(j.weeks)
        ? j.weeks
        : [{ weekNo: j.weekNo || 1, chapterName: j.chapterName || path.basename(fileName || '', ext), questions: j.questions || [] }];
    list.forEach((item, idx) => {
      const no = Number(item && (item.weekNo ?? item.week)) || idx + 1;
      const chap = String((item && item.chapterName) || `第${String(no).padStart(2, '0')}周章节`);
      ensureWeek(weeksMap, no, chap, true);
      const qs = Array.isArray(item && item.questions) ? item.questions : [];
      qs.forEach((raw, qi) => {
        const q = normalizeJsonQuestion(raw, no, chap, qi);
        addQuestion(weeksMap, no, chap, q, true);
      });
    });
  } else {
    // .md / .txt 单文件：支持按「第N周」分节，未分节时整份归属第1周或文件名中的周次
    const text = decodeText(buf);
    const loc = locateWeek(String(fileName || ''));
    const chapterName = loc && loc.chapterName ? loc.chapterName : path.basename(fileName || '导入章节', ext);
    const defaultWeekNo = loc ? loc.weekNo : 1;
    const typeByName = detectTypeFromName(fileName || '');
    ingestMarkdown(weeksMap, text, {
      defaultType: typeByName,
      defaultWeekNo,
      defaultChapter: chapterName,
      fromFolder: false
    });
    const w = weeksMap.get(weekKeyOf(defaultWeekNo));
    if (w && !w.planSummary) w.planSummary = text.slice(0, 400);
  }

  const weeks = Array.from(weeksMap.values())
    .filter((w) => w.questions.length > 0)
    .sort((a, b) => a.weekNo - b.weekNo)
    .map((w) => ({
      weekKey: w.weekKey,
      weekNo: w.weekNo,
      weekLabel: w.weekLabel,
      chapterName: w.chapterName || `${w.weekLabel}章节`,
      chapterFromFolder: w.chapterFromFolder,
      planSummary: w.planSummary || '',
      questions: sortQuestions(w.questions).map((q) => ({ ...q, chapterName: q.chapterName || w.chapterName || w.weekLabel }))
    }));

  const totalQuestions = weeks.reduce((s, w) => s + w.questions.length, 0);
  return { weeks, totalQuestions, overviewText: overviewText.trim() };
}

module.exports = { parseUploadedPackage, parseQuestionMarkdown };

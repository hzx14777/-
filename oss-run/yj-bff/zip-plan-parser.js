/**
 * 多周学习方案与真题压缩包解析引擎（支持 .zip / .md / .txt / .json）
 *
 * 针对真实题库结构（如《25网二_Web安全13周题库_零基础版.zip》）：
 * - 自动识别按周划分的子目录（如 第01周_法律与授权边界 ~ 第13周_命令执行与综合防护）
 * - 精准解析 单选题.md / 多选题.md / 判断题.md / 论述题.md 的题目块与后半部分「参考答案与解析」块
 * - 同时兼容单文件 .md / .txt / .json 导入
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function detectTypeFromName(name) {
  if (/单选/i.test(name)) return 'single';
  if (/多选/i.test(name)) return 'multiple';
  if (/判断/i.test(name)) return 'judge';
  if (/论述|简答|主观/i.test(name)) return 'essay';
  return 'single';
}

/** 解析单个题型 Markdown 文件（前半部分题目 + 后半部分答案与解析） */
function parseQuestionMarkdown(content, type, chapterName) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const qMap = new Map();
  const order = [];

  let currentId = null;
  let currentMode = null; // 'q' | 'a'
  let buffer = [];
  let currentTopic = chapterName;

  const flush = () => {
    if (!currentId || !currentMode) return;
    const text = buffer.join('\n').trim();
    if (!text) return;

    if (currentMode === 'q') {
      const qLines = text.split('\n');
      const stemLines = [];
      const options = [];
      for (const l of qLines) {
        const optM = l.trim().match(/^([A-F])[.、．]\s*(.+)$/);
        if (optM && (type === 'single' || type === 'multiple')) {
          options.push({ id: optM[1].toUpperCase(), content: optM[2].trim() });
        } else if (!/^请选择[:：]\s*正确\s*\/\s*错误/.test(l.trim())) {
          stemLines.push(l);
        }
      }
      const stem = stemLines.join('\n').trim();
      const obj = qMap.get(currentId) || {
        id: currentId,
        type,
        kpName: currentTopic || chapterName,
        chapterName,
        stem: '',
        options: [],
        answer: type === 'multiple' ? [] : '',
        analysis: ''
      };
      obj.stem = stem;
      if (options.length) obj.options = options;
      qMap.set(currentId, obj);
      if (!order.includes(currentId)) order.push(currentId);
    } else if (currentMode === 'a') {
      const obj = qMap.get(currentId);
      if (!obj) return;
      const ansM = text.match(/\*\*参考答案[:：]\*\*\s*([^\n]+)/);
      if (ansM) {
        const rawAns = ansM[1].trim();
        if (type === 'single') {
          const m = rawAns.match(/[A-F]/i);
          obj.answer = m ? m[0].toUpperCase() : rawAns;
        } else if (type === 'multiple') {
          const letters = rawAns.toUpperCase().match(/[A-F]/g);
          obj.answer = letters ? Array.from(new Set(letters)).sort() : [rawAns];
        } else if (type === 'judge') {
          obj.answer = /正确|对|T|TRUE|√/i.test(rawAns) ? 'T' : 'F';
        } else {
          obj.answer = rawAns;
        }
      }
      const analysisText = text.replace(/\*\*参考答案[:：]\*\*\s*[^\n]+\n?/, '').trim();
      obj.analysis = analysisText || obj.analysis;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const topicM = line.match(/^##\s+主题\d*[:：]?\s*(.+)$/);
    if (topicM) {
      currentTopic = topicM[1].trim();
      continue;
    }
    // 题目头：### W01-S001｜知识点
    const qHead = line.match(/^###\s+([A-Z0-9_-]+)\s*[｜|]\s*(.+)$/);
    if (qHead) {
      flush();
      currentId = qHead[1].trim();
      currentTopic = qHead[2].trim();
      currentMode = 'q';
      buffer = [];
      continue;
    }
    // 答案头：### W01-S001（无竖线）
    const aHead = line.match(/^###\s+([A-Z0-9_-]+)\s*$/);
    if (aHead && qMap.has(aHead[1].trim())) {
      flush();
      currentId = aHead[1].trim();
      currentMode = 'a';
      buffer = [];
      continue;
    }
    if (currentId) {
      buffer.push(line);
    }
  }
  flush();

  return order.map((id) => qMap.get(id)).filter((q) => q && q.stem);
}

/** 递归收集目录下所有文件 */
function walkFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else {
      out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
    }
  }
  return out;
}

/** 解压 ZIP 并解析多周学习方案与完整题池 */
function parseUploadedPackage({ fileName, base64Content }) {
  const ext = path.extname(fileName || '').toLowerCase();
  const buf = Buffer.from(String(base64Content || '').replace(/^data:[^;]+;base64,/, ''), 'base64');
  const tmpDir = path.join(os.tmpdir(), `yj_plan_${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    const weeksMap = new Map();
    let overviewText = '';

    if (ext === '.zip') {
      const zipPath = path.join(tmpDir, 'upload.zip');
      const outDir = path.join(tmpDir, 'unzipped');
      fs.writeFileSync(zipPath, buf);
      fs.mkdirSync(outDir, { recursive: true });
      // 使用 Windows PowerShell .NET ZipFile（支持中文 UTF-8 路径，零依赖）
      const psScript = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${outDir.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8)`;
      execFileSync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 30000 });

      const files = walkFiles(outDir);
      for (const f of files) {
        if (!/\.(md|txt|json)$/i.test(f.rel)) continue;
        const text = fs.readFileSync(f.full, 'utf8');
        const weekM = f.rel.match(/第(\d+)周[_-]?([^/]+)\/([^/]+)$/);
        if (weekM) {
          const weekNo = Number(weekM[1]);
          const chapterName = weekM[2].trim();
          const subFile = weekM[3];
          const key = `W${String(weekNo).padStart(2, '0')}`;
          if (!weeksMap.has(key)) {
            weeksMap.set(key, {
              weekKey: key,
              weekNo,
              weekLabel: `第${String(weekNo).padStart(2, '0')}周`,
              chapterName,
              planSummary: '',
              questions: []
            });
          }
          const w = weeksMap.get(key);
          if (/学习计划/i.test(subFile)) {
            w.planSummary = text.slice(0, 600);
          } else if (/(单选|多选|判断|论述|简答)/i.test(subFile)) {
            const type = detectTypeFromName(subFile);
            const parsed = parseQuestionMarkdown(text, type, chapterName);
            w.questions.push(...parsed);
          }
        } else if (/学习计划|总览/i.test(f.rel)) {
          overviewText += text.slice(0, 800) + '\n';
        }
      }
    } else if (ext === '.json') {
      const j = JSON.parse(buf.toString('utf8'));
      const list = Array.isArray(j.weeks) ? j.weeks : [{ weekNo: 1, chapterName: j.chapterName || path.basename(fileName, ext), questions: j.questions || [] }];
      list.forEach((item, idx) => {
        const no = Number(item.weekNo) || idx + 1;
        const key = `W${String(no).padStart(2, '0')}`;
        weeksMap.set(key, {
          weekKey: key,
          weekNo: no,
          weekLabel: `第${String(no).padStart(2, '0')}周`,
          chapterName: item.chapterName || `第${no}周章节`,
          planSummary: item.planSummary || '',
          questions: Array.isArray(item.questions) ? item.questions : []
        });
      });
    } else {
      // .md / .txt 单文件上传
      const text = buf.toString('utf8');
      const chapterName = path.basename(fileName || '导入章节', ext);
      const parsed = parseQuestionMarkdown(text, detectTypeFromName(fileName || ''), chapterName);
      weeksMap.set('W01', {
        weekKey: 'W01',
        weekNo: 1,
        weekLabel: '第01周',
        chapterName,
        planSummary: text.slice(0, 400),
        questions: parsed
      });
    }

    const weeks = Array.from(weeksMap.values()).sort((a, b) => a.weekNo - b.weekNo);
    const totalQuestions = weeks.reduce((s, w) => s + w.questions.length, 0);
    return { weeks, totalQuestions, overviewText: overviewText.trim() };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 忽略清理错误 */
    }
  }
}

module.exports = { parseUploadedPackage, parseQuestionMarkdown };

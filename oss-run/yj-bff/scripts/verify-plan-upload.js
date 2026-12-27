'use strict';
/**
 * 学习方案/题库包上传解析 + 生成试卷 + 发布到学生端 全链路验收脚本
 *
 * 覆盖：
 * 1) 解析器：标准 13 周包、嵌套目录、无章节名周目录、扁平文件名、中文周次、重复周目录、
 *    单文件多周 Markdown、JSON 导入、__MACOSX 垃圾文件、损坏压缩包；
 * 2) 防串周：正常包与「第 2 周目录混入 W01 题目」的错放包，解析结果、题库文件、试卷草稿中
 *    每道题的编号前缀必须与其所在周一致；
 * 3) 服务端接口：上传 → 自动生成各周题库 → 生成试卷草稿 → 发布 → 学生端大厅可见 → 学生开考作答交卷；
 * 4) 试卷库链路：移交试卷库 → 发布 → 学生端可见；
 * 5) 异常上传返回 400 友好提示（不 500）。
 *
 * 运行：node oss-run/yj-bff/scripts/verify-plan-upload.js
 * 零外部依赖：临时数据目录 + 临时端口，不碰仓库 data/。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const BFF_DIR = path.resolve(__dirname, '..');
const SERVER_JS = path.join(BFF_DIR, 'server.js');
const { parseUploadedPackage } = require(path.join(BFF_DIR, 'zip-plan-parser.js'));

const TEST_PASS = 'Qz7#Lk2@Vp9!Rw4$';
const ADMIN_PASS = 'Hm4$Tb8!Nc3@Yx6%';
process.env.YJ_TEST_PASSWORD = TEST_PASS;
process.env.YJ_ADMIN_PASSWORD = ADMIN_PASS;
const seed = require(path.join(BFF_DIR, 'seed.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n        ') : e}`);
  }
}

/* ------------------------------------------------------------------ */
/* 纯 JS 生成测试 ZIP（store / deflate，UTF-8 文件名）                    */
/* ------------------------------------------------------------------ */

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries, { deflate = false } = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(String(e.content), 'utf8');
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, name, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

/* ------------------------------------------------------------------ */
/* 测试题库内容生成（每题编号自带周次前缀 W01- / W02- …）                 */
/* ------------------------------------------------------------------ */

const WEEKS_13 = [
  '法律与授权边界', '网络通信基础', 'HTTP与HTTPS', '浏览器与身份状态', 'Web架构与数据基础',
  'HTML与JavaScript基础', 'Python基础', 'SQL与数据库编程', '服务端编程与数据流',
  'SQL注入与XSS原理', '认证授权与CSRF原理', '文件类漏洞与SSRF原理', '命令执行与综合防护'
];
const TYPE_DEFS = [
  { label: '单选', code: 'S', type: 'single', count: 2 },
  { label: '多选', code: 'M', type: 'multiple', count: 2 },
  { label: '判断', code: 'J', type: 'judge', count: 2 },
  { label: '论述', code: 'E', type: 'essay', count: 1 }
];
const Q_COUNTS = TYPE_DEFS.reduce((a, t) => a + t.count, 0);

function qidOf(weekNo, code, n) {
  return `W${String(weekNo).padStart(2, '0')}-${code}${String(n).padStart(3, '0')}`;
}

function questionBlock(weekNo, def, n) {
  const id = qidOf(weekNo, def.code, n);
  if (def.type === 'single') {
    return `### ${id}｜第${weekNo}周知识点${n}\n\n第${weekNo}周单选题干${n}？\n\nA. 第${weekNo}周A选项\nB. 第${weekNo}周B选项\nC. 第${weekNo}周C选项\nD. 第${weekNo}周D选项\n`;
  }
  if (def.type === 'multiple') {
    return `### ${id}｜第${weekNo}周多选知识点${n}\n\n第${weekNo}周多选题干${n}？\n\nA. 第${weekNo}周A\nB. 第${weekNo}周B\nC. 第${weekNo}周C\nD. 第${weekNo}周D\n`;
  }
  if (def.type === 'judge') {
    return `### ${id}｜第${weekNo}周判断知识点${n}\n\n第${weekNo}周判断题干${n}。\n\n请选择：正确 / 错误\n`;
  }
  return `### ${id}｜第${weekNo}周论述知识点${n}\n\n第${weekNo}周论述题干${n}，请说明理由。\n`;
}

function answerBlock(weekNo, def, n) {
  const id = qidOf(weekNo, def.code, n);
  if (def.type === 'single') return `### ${id}\n\n**参考答案：** C\n**解析：** 第${weekNo}周单选解析${n}\n`;
  if (def.type === 'multiple') return `### ${id}\n\n**参考答案：** ABD\n**解析：** 第${weekNo}周多选解析${n}\n`;
  if (def.type === 'judge') return `### ${id}\n\n**参考答案：** ${n % 2 ? '正确' : '错误'}\n**解析：** 第${weekNo}周判断解析${n}\n`;
  return `### ${id}\n\n**参考答案：** 第${weekNo}周论述参考答案${n}\n**解析：** 第${weekNo}周论述解析${n}\n`;
}

function typeMarkdown(weekNo, def) {
  const qs = [];
  const ans = [];
  for (let i = 1; i <= def.count; i += 1) {
    qs.push(questionBlock(weekNo, def, i));
    ans.push(answerBlock(weekNo, def, i));
  }
  return `# 第${weekNo}周 ${def.label}题\n\n${qs.join('\n')}\n## 参考答案与解析\n\n${ans.join('\n')}\n`;
}

function standardWeekEntries(base, weekNo, chapter, opts = {}) {
  const out = [];
  for (const def of TYPE_DEFS) {
    const content = typeMarkdown(weekNo, def);
    const folder = `${base ? `${base}/` : ''}第${String(weekNo).padStart(2, '0')}周_${chapter}`;
    if (opts.flat) out.push({ name: `${folder}_${def.label}题.md`, content });
    else if (opts.nested) out.push({ name: `${folder}/${def.label}题/${def.label}题.md`, content });
    else out.push({ name: `${folder}/${def.label}题.md`, content });
  }
  out.push({
    name: `${base ? `${base}/` : ''}第${String(weekNo).padStart(2, '0')}周_${chapter}/学习计划.md`,
    content: `# 第${weekNo}周 学习计划\n- 主题：${chapter}\n`
  });
  return out;
}

function standardEntries(weeks = WEEKS_13, opts = {}) {
  const entries = [];
  for (let i = 0; i < weeks.length; i += 1) {
    entries.push(...standardWeekEntries(opts.base === undefined ? '25网二_Web安全13周题库_零基础版' : opts.base, i + 1, weeks[i], opts));
  }
  if (opts.junk) {
    entries.push({ name: '__MACOSX/._第01周_法律与授权边界', content: 'junk' });
    entries.push({ name: '25网二_Web安全13周题库_零基础版/第01周_法律与授权边界/._单选题.md', content: 'junk' });
  }
  return entries;
}

function standardZipBuffer(weeks = WEEKS_13, opts = {}) {
  return makeZip(standardEntries(weeks, opts), { deflate: opts.deflate !== false });
}

function base64Of(buf) {
  return Buffer.from(buf).toString('base64');
}

/** 断言：每周题目编号前缀与周次一致 + 数量正确 */
function assertNoCrossWeek(weeks, expectedWeeks, perWeek = Q_COUNTS) {
  assert.equal(weeks.length, expectedWeeks, `周数应为 ${expectedWeeks}，实际 ${weeks.length}`);
  weeks.forEach((w, idx) => {
    const no = idx + 1;
    assert.equal(w.weekNo, no, `第 ${idx + 1} 个周的周次应为 ${no}，实际 ${w.weekNo}`);
    assert.equal(w.weekKey, `W${String(no).padStart(2, '0')}`);
    assert.equal(w.questions.length, perWeek, `${w.weekKey} 题量应为 ${perWeek}，实际 ${w.questions.length}`);
    for (const q of w.questions) {
      const m = String(q.id).match(/^W0*(\d+)-/);
      assert.ok(m, `题号格式异常：${q.id}`);
      assert.equal(Number(m[1]), no, `${w.weekKey} 中发现串周题目 ${q.id}`);
      assert.equal(q.chapterName, w.chapterName, `${w.weekKey} 题目章节应与周章节一致（${q.id}）`);
      assert.ok(q.type === 'single' || q.type === 'multiple' || q.type === 'judge' || q.type === 'essay');
      assert.ok(q.stem, `${q.id} 题干为空`);
    }
    const types = w.questions.reduce((a, q) => { a[q.type] = (a[q.type] || 0) + 1; return a; }, {});
    const want = TYPE_DEFS.reduce((a, t) => { a[t.type] = t.count; return a; }, {});
    assert.deepEqual(types, want, `${w.weekKey} 题型分布异常`);
  });
}

/* ------------------------------------------------------------------ */
/* 服务启动与请求封装                                                    */
/* ------------------------------------------------------------------ */

async function boot({ port, dataDir }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(seed.build(), null, 2));
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.join(BFF_DIR, '..'),
    env: {
      ...process.env,
      YJ_PORT: String(port),
      YJ_HOST: '127.0.0.1',
      YJ_DATA_DIR: dataDir,
      YJ_SSO_MODE: 'mock',
      YJ_GATEWAY_VERIFY_SIGN: '0',
      YJ_AI_GRADING_ENABLED: '0',
      YJ_TEST_PASSWORD: TEST_PASS,
      YJ_ADMIN_PASSWORD: ADMIN_PASS
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  child.stdout.on('data', (b) => logs.push(b.toString()));
  child.stderr.on('data', (b) => logs.push(b.toString()));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* waiting */ }
    await sleep(200);
  }
  if (!ready) { child.kill(); throw new Error(`服务启动超时：${logs.join('').slice(-500)}`); }
  async function req(method, p, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text };
  }
  async function login(account, password) {
    const r = await req('POST', '/api/v1/auth/password/login', { body: { account, password } });
    const token = r.json && r.json.data && r.json.data.accessToken;
    assert.ok(token, `登录失败 ${account}: ${r.text.slice(0, 200)}`);
    return token;
  }
  return { child, req, login, dataDir, logs, stop: async () => { child.kill(); await sleep(200); } };
}

/* ------------------------------------------------------------------ */
/* 一、解析器专项                                                        */
/* ------------------------------------------------------------------ */

async function parserTests() {
  console.log('\n[解析器]');

  await test('标准 13 周 ZIP（deflate）：13 周完整识别，题目编号前缀与周次完全一致，无串周', async () => {
    const buf = standardZipBuffer(WEEKS_13, { junk: true });
    const r = parseUploadedPackage({ fileName: '25网二_Web安全13周题库_零基础版.zip', base64Content: base64Of(buf) });
    assert.equal(r.totalQuestions, 13 * Q_COUNTS);
    assertNoCrossWeek(r.weeks, 13);
    r.weeks.forEach((w, i) => {
      assert.equal(w.chapterName, WEEKS_13[i], `第 ${i + 1} 周章节名错误`);
      assert.ok(w.planSummary.includes('学习计划'), `第 ${i + 1} 周学习计划未识别`);
    });
    /* 答案与解析：单选 C、多选 ABD、判断 T/F 交替（首题正确）、论述为参考答案文本 */
    const w1 = r.weeks[0];
    const single = w1.questions.find((q) => q.id === 'W01-S001');
    assert.equal(single.answer, 'C');
    assert.equal(single.options.length, 4);
    const multi = w1.questions.find((q) => q.id === 'W01-M001');
    assert.deepEqual(multi.answer, ['A', 'B', 'D']);
    const judge1 = w1.questions.find((q) => q.id === 'W01-J001');
    const judge2 = w1.questions.find((q) => q.id === 'W01-J002');
    assert.equal(judge1.answer, 'T');
    assert.equal(judge2.answer, 'F');
    const essay = w1.questions.find((q) => q.id === 'W01-E001');
    assert.ok(essay.answer.includes('第1周论述参考答案'));
    /* 每周题目排序固定 单选→多选→判断→论述 */
    const ranks = w1.questions.map((q) => ({ single: 0, multiple: 1, judge: 2, essay: 3 }[q.type]));
    assert.deepEqual(ranks, ranks.slice().sort((a, b) => a - b), '题目应按 单选→多选→判断→论述 排序');
  });

  await test('嵌套子目录（第01周_章节/单选题/单选题.md）不丢题', async () => {
    const buf = standardZipBuffer(['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'], { base: '题库', nested: true, deflate: false });
    const r = parseUploadedPackage({ fileName: 'nested.zip', base64Content: base64Of(buf) });
    assertNoCrossWeek(r.weeks, 3);
    assert.deepEqual(r.weeks.map((w) => w.chapterName), ['法律与授权边界', '网络通信基础', 'HTTP与HTTPS']);
  });

  await test('周目录无章节名（第01周/单选题.md）正常解析，章节回退为「第01周」', async () => {
    const entries = [];
    for (let wk = 1; wk <= 3; wk += 1) {
      for (const def of TYPE_DEFS) entries.push({ name: `第${String(wk).padStart(2, '0')}周/${def.label}题.md`, content: typeMarkdown(wk, def) });
    }
    const r = parseUploadedPackage({ fileName: 'weekonly.zip', base64Content: base64Of(makeZip(entries)) });
    assertNoCrossWeek(r.weeks, 3);
    assert.equal(r.weeks[0].chapterName, '第01周');
  });

  await test('错放文件防串周：第 2 周目录混入 W01 编号题目 → 自动归回第 1 周，第 2 周不残留', async () => {
    const entries = standardEntries(['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'], { base: '错放测试' });
    /* 追加：放在第02周目录下、但题号是 W01- 的整份文件 */
    for (const def of TYPE_DEFS) entries.push({ name: `错放测试/第02周_网络通信基础/补充${def.label}题.md`, content: typeMarkdown(1, def) });
    const r = parseUploadedPackage({ fileName: 'misplaced.zip', base64Content: base64Of(makeZip(entries, { deflate: false })) });
    assertNoCrossWeek(r.weeks, 3);
  });

  await test('单文件多周 Markdown（## 第N周 分节）按周拆开，不全部堆到第 1 周', async () => {
    const parts = [];
    for (let wk = 1; wk <= 3; wk += 1) {
      const chapter = ['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'][wk - 1];
      parts.push(`# 第${String(wk).padStart(2, '0')}周 ${chapter}\n`);
      for (const def of TYPE_DEFS) parts.push(typeMarkdown(wk, def).replace(/^# 第\d+周 .*\n/, ''));
    }
    const r = parseUploadedPackage({ fileName: 'multi.md', base64Content: base64Of(Buffer.from(parts.join('\n'), 'utf8')) });
    assertNoCrossWeek(r.weeks, 3);
    assert.deepEqual(r.weeks.map((w) => w.chapterName), ['法律与授权边界', '网络通信基础', 'HTTP与HTTPS']);
  });

  await test('扁平文件名（第01周_章节_单选题.md 全在根目录）按文件名周次归属', async () => {
    const buf = standardZipBuffer(['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'], { base: '扁平', flat: true });
    const r = parseUploadedPackage({ fileName: 'flat.zip', base64Content: base64Of(buf) });
    assertNoCrossWeek(r.weeks, 3);
    assert.equal(r.weeks[1].chapterName, '网络通信基础');
  });

  await test('中文数字周次（第一周 / 第二周 / 第三周）', async () => {
    const cn = ['一', '二', '三'];
    const entries = [];
    const chapters = ['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'];
    for (let wk = 1; wk <= 3; wk += 1) {
      for (const def of TYPE_DEFS) entries.push({ name: `中文周次/第${cn[wk - 1]}周_${chapters[wk - 1]}/${def.label}题.md`, content: typeMarkdown(wk, def) });
    }
    const r = parseUploadedPackage({ fileName: 'cn.zip', base64Content: base64Of(makeZip(entries)) });
    assertNoCrossWeek(r.weeks, 3);
  });

  await test('重复周目录（同一周两份重复文件）去重，不重复计数、不串章节', async () => {
    const entries = standardEntries(['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'], { base: '重复周' });
    for (const def of TYPE_DEFS) entries.push({ name: `重复周/第01周_重复章节/${def.label}题.md`, content: typeMarkdown(1, def) });
    const r = parseUploadedPackage({ fileName: 'dup.zip', base64Content: base64Of(makeZip(entries, { deflate: false })) });
    assertNoCrossWeek(r.weeks, 3);
    assert.equal(r.weeks[0].chapterName, '法律与授权边界');
  });

  await test('JSON 多周题库导入：字段归一化 + 题号前缀复核', async () => {
    const data = {
      weeks: [
        { weekNo: 1, chapterName: '法律与授权边界', questions: [{ id: 'W01-S001', type: 'single', stem: '第1周题', options: ['A. 甲', 'B. 乙'], answer: 'A' }] },
        { weekNo: 2, chapterName: '网络通信基础', questions: [{ id: 'W02-S001', stem: '第2周题', options: [{ id: 'A', content: '甲' }, { id: 'B', content: '乙' }], answer: 'B' }, { id: 'W01-M001', type: 'multiple', stem: '错放题', options: ['A. 甲', 'B. 乙'], answer: 'AB' }] }
      ]
    };
    const r = parseUploadedPackage({ fileName: 'bank.json', base64Content: base64Of(Buffer.from(JSON.stringify(data), 'utf8')) });
    assert.equal(r.totalQuestions, 3);
    assert.equal(r.weeks.length, 2);
    assert.ok(r.weeks[0].questions.some((q) => q.id === 'W01-M001'), '靠近 W01 的错放 JSON 题应归回第 1 周');
    assert.ok(!r.weeks[1].questions.some((q) => q.id === 'W01-M001'));
    assert.deepEqual(r.weeks[1].questions[0].answer, 'B');
  });

  await test('损坏压缩包 / 非法内容抛出明确错误（由接口层转 400，不 500）', async () => {
    assert.throws(() => parseUploadedPackage({ fileName: 'bad.zip', base64Content: base64Of(Buffer.from('not a zip')) }), /不是有效的 ZIP/);
    assert.throws(() => parseUploadedPackage({ fileName: 'x.exe', base64Content: base64Of(Buffer.from('x')) }), /仅支持/);
    assert.throws(() => parseUploadedPackage({ fileName: 'empty.zip', base64Content: base64Of(Buffer.from('')) }), /文件内容为空/);
    /* 合法 ZIP 但没有题目：返回空周，由接口层提示 */
    const r = parseUploadedPackage({ fileName: 'note.zip', base64Content: base64Of(makeZip([{ name: '说明.md', content: '# 说明\n无题目' }])) });
    assert.equal(r.weeks.length, 0);
    assert.equal(r.totalQuestions, 0);
  });
}

/* ------------------------------------------------------------------ */
/* 二、服务端全链路（上传 → 题库 → 生成试卷 → 发布 → 学生端作答）          */
/* ------------------------------------------------------------------ */

async function main() {
  await parserTests();

  console.log('\n[全链路]');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-plan-upload-verify-'));
  const srv = await boot({ port: 18103, dataDir: path.join(tmp, 'data') });
  const { req } = srv;
  try {
    const ADMIN = await srv.login('admin', ADMIN_PASS);
    const STU = await srv.login('2023012', TEST_PASS);

    const uploadZip = async (fileName, buf, extra = {}) =>
      req('POST', '/api/v1/v2/admin/plans/upload', {
        token: ADMIN,
        body: {
          title: '验收上传方案',
          courseId: 'course_websec',
          courseName: 'Web 安全',
          direction: '网络安全方向',
          fileName,
          base64Content: base64Of(buf),
          autoCreateBanks: true,
          clearMock: false,
          seedActivity: false,
          ...extra
        }
      });

    let planId = '';
    let week1BankId = '';

    await test('上传标准 13 周题库包 → 生成 13 套周题库，方案与题库详情可查', async () => {
      const r = await uploadZip('25网二_Web安全13周题库_零基础版.zip', standardZipBuffer(WEEKS_13));
      assert.equal(r.status, 200, `HTTP ${r.status}: ${r.text.slice(0, 300)}`);
      assert.equal(r.json && r.json.code, 'OK', `上传失败：${r.text.slice(0, 300)}`);
      const d = r.json.data;
      assert.equal(d.createdBankCount, 13);
      assert.equal(d.totalQuestions, 13 * Q_COUNTS);
      assert.equal(d.weeks.length, 13);
      assert.equal(d.weeks[0].weekKey, 'W01');
      assert.equal(d.weeks[12].weekKey, 'W13');
      planId = d.plan.id;

      const hub = await req('GET', '/api/v1/v2/admin/publish-hub?typeCounts=1', { token: ADMIN });
      assert.equal(hub.json.code, 'OK');
      const plan = hub.json.data.plans.find((p) => p.id === planId);
      assert.ok(plan, '发布中心应出现新方案');
      assert.equal(plan.weekCount, 13);
      const banks = hub.json.data.banks.filter((b) => b.planId === planId);
      assert.equal(banks.length, 13, `应为 13 套周题库，实际 ${banks.length}`);
      banks.forEach((b, i) => {
        assert.equal(b.weekKey, `W${String(i + 1).padStart(2, '0')}`);
        assert.equal(b.questionCount, Q_COUNTS);
        assert.equal(b.weekLabel, `第${String(i + 1).padStart(2, '0')}周`);
        assert.equal(b.chapterName, WEEKS_13[i]);
        assert.deepEqual(b.typeCounts, { single: 2, multiple: 2, judge: 2, essay: 1 });
      });
      week1BankId = banks[0].id;
    });

    await test('各周题库文件内容无串周：第 N 周题库内全部题目编号都是 WN 前缀', async () => {
      const hub = await req('GET', '/api/v1/v2/admin/publish-hub', { token: ADMIN });
      const banks = hub.json.data.banks.filter((b) => b.planId === planId);
      for (const b of banks) {
        const pv = await req('GET', `/api/v1/v2/admin/banks/${b.id}/preview?page=1&pageSize=50`, { token: ADMIN });
        assert.equal(pv.json.code, 'OK', `预览题库失败 ${b.weekKey}: ${pv.text.slice(0, 200)}`);
        assert.equal(pv.json.data.total, Q_COUNTS);
        const prefix = `${b.weekKey}-`;
        for (const q of pv.json.data.items) {
          assert.ok(String(q.id).startsWith(prefix), `${b.weekKey} 题库混入其他周题目 ${q.id}`);
          assert.ok(String(q.stem).includes(`第${b.weekNo ?? Number(b.weekKey.slice(1))}周`), `题干与周次不符 ${q.id}: ${q.stem}`);
        }
      }
    });

    let draft = null;
    let publishedExamId = '';

    await test('用上传生成的「第01周题库」生成试卷草稿：题型完整、总分 100、题目全部属于第 1 周', async () => {
      const r = await req('POST', '/api/v1/v2/admin/exams/draft', { token: ADMIN, body: { bankId: week1BankId, totalScore: 100 } });
      assert.equal(r.json && r.json.code, 'OK', `生成试卷失败：${r.text.slice(0, 300)}`);
      draft = r.json.data;
      assert.equal(draft.items.length, Q_COUNTS);
      assert.equal(draft.totalScore, 100);
      assert.ok(draft.items.every((it) => String(it.id).startsWith('W01-')), '草稿混入非第 1 周题目');
      const ranks = draft.items.map((it) => ({ single: 0, multiple: 1, judge: 2, essay: 3 }[it.type]));
      assert.deepEqual(ranks, ranks.slice().sort((a, b) => a - b), '整卷题型顺序必须为 单选→多选→判断→论述');
      assert.ok(draft.items.every((it) => Number(it.score) > 0));
    });

    await test('发布生成的试卷 → 学生端大厅可见、详情可打开、能开考作答并交卷判分', async () => {
      assert.ok(draft, '前置草稿未生成');
      const pub = await req('POST', '/api/v1/v2/admin/exams/publish', {
        token: ADMIN,
        body: {
          bankId: week1BankId,
          title: '第01周 · 上传题库验收卷',
          questionIds: draft.items.map((it) => it.id),
          totalScore: 100
        }
      });
      assert.equal(pub.json && pub.json.code, 'OK', `发布试卷失败：${pub.text.slice(0, 300)}`);
      publishedExamId = pub.json.data.exam.id;
      assert.ok(publishedExamId);
      assert.equal(pub.json.data.exam.bankId, week1BankId);

      /* 学生端大厅 */
      const hall = await req('GET', '/api/v1/hall', { token: STU });
      assert.equal(hall.json.code, 'OK');
      const card = hall.json.data.exams.find((e) => e.id === publishedExamId);
      assert.ok(card, '学生端大厅未看到刚发布的试卷');
      assert.equal(card.title, '第01周 · 上传题库验收卷');
      assert.equal(card.questionCount, Q_COUNTS);
      assert.equal(card.totalScore, 100);
      assert.equal(card.currentUser, undefined);

      /* 学生开考 */
      const st = await req('POST', `/api/v1/exams/${publishedExamId}/attempts`, { token: STU, body: {} });
      assert.equal(st.json && st.json.code, 'OK', `开考失败：${st.text.slice(0, 300)}`);
      const attemptId = st.json.data.attemptId;
      assert.ok(attemptId);
      const att = await req('GET', `/api/v1/attempts/${attemptId}`, { token: STU });
      assert.equal(att.json.code, 'OK');
      const qs = att.json.data.questions;
      assert.equal(qs.length, Q_COUNTS);
      assert.ok(qs.every((q) => String(q.qid).startsWith('W01-')), '学生答卷混入非第 1 周题目');
      /* 按参考答案作答：单选 C、多选 ABD、判断 T/F、论述文本 */
      const answers = {};
      qs.forEach((q) => {
        if (q.type === 'single') answers[q.qid] = 'C';
        else if (q.type === 'multiple') answers[q.qid] = ['A', 'B', 'D'];
        else if (q.type === 'judge') answers[q.qid] = String(q.qid).endsWith('001') ? 'T' : 'F';
        else answers[q.qid] = '这是验收作答内容';
      });
      const save = await req('PATCH', `/api/v1/attempts/${attemptId}/answers`, { token: STU, body: { answers } });
      assert.equal(save.json && save.json.code, 'OK', `保存答案失败：${save.text.slice(0, 200)}`);
      const sub = await req('POST', `/api/v1/attempts/${attemptId}/submit`, { token: STU, body: { answers } });
      assert.equal(sub.json && sub.json.code, 'OK', `交卷失败：${sub.text.slice(0, 300)}`);
      assert.ok(sub.json.data.status === 'graded' || sub.json.data.status === 'submitted');
      const objective = Number(sub.json.data.objectiveScore);
      const expectedObjective = draft.items.filter((it) => it.type !== 'essay').reduce((a, it) => a + Number(it.score), 0);
      assert.equal(objective, expectedObjective, `客观题全对时得分应等于客观题满分 ${expectedObjective}，实际 ${objective}`);
      assert.ok(Number(sub.json.data.totalScore) >= objective, '总分不应低于客观题得分');
      assert.ok(Number(sub.json.data.totalScore) <= 100, '总分不应超过试卷满分 100');
    });

    await test('试卷库链路：已上传题库 → 移交试卷库 → 发布 → 学生端可见', async () => {
      const hub = await req('GET', '/api/v1/v2/admin/publish-hub', { token: ADMIN });
      const w2 = hub.json.data.banks.find((b) => b.planId === planId && b.weekKey === 'W02');
      assert.ok(w2, '未找到第 2 周题库');
      const pv = await req('GET', `/api/v1/v2/admin/banks/${w2.id}/preview?page=1&pageSize=50`, { token: ADMIN });
      const ids = pv.json.data.items.map((q) => q.id);
      const save = await req('POST', '/api/v1/v2/admin/exams/library', {
        token: ADMIN,
        body: { bankId: w2.id, title: '第02周 · 试卷库验收卷', totalScore: 100, questionIds: ids }
      });
      assert.equal(save.json && save.json.code, 'OK', `移交试卷库失败：${save.text.slice(0, 300)}`);
      const libId = save.json.data.item.id;
      const pub = await req('POST', `/api/v1/v2/admin/exams/library/${libId}/publish`, { token: ADMIN, body: {} });
      assert.equal(pub.json && pub.json.code, 'OK', `试卷库发布失败：${pub.text.slice(0, 300)}`);
      const examId = pub.json.data.exam.id;
      const hall = await req('GET', '/api/v1/hall', { token: STU });
      assert.ok(hall.json.data.exams.some((e) => e.id === examId), '学生端大厅未看到试卷库发布的试卷');
      const detail = await req('GET', `/api/v1/exams/${examId}`, { token: STU });
      assert.equal(detail.json && detail.json.code, 'OK', `学生打开试卷详情失败：${detail.text.slice(0, 200)}`);
    });

    await test('上传「第 2 周目录混入 W01 题目」的错放包 → 生成题库与试卷草稿均无串周', async () => {
      const entries = standardEntries(['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'], { base: '错放复验' });
      for (const def of TYPE_DEFS) entries.push({ name: `错放复验/第02周_网络通信基础/补充${def.label}题.md`, content: typeMarkdown(1, def) });
      const r = await uploadZip('错放复验.zip', makeZip(entries, { deflate: false }), { title: '错放复验方案' });
      assert.equal(r.json && r.json.code, 'OK', `上传失败：${r.text.slice(0, 300)}`);
      const pid = r.json.data.plan.id;
      assert.equal(r.json.data.totalQuestions, 3 * Q_COUNTS, '错放重复题应归回原周并去重');
      const hub = await req('GET', '/api/v1/v2/admin/publish-hub', { token: ADMIN });
      const banks = hub.json.data.banks.filter((b) => b.planId === pid);
      assert.equal(banks.length, 3);
      for (const b of banks) {
        const pv = await req('GET', `/api/v1/v2/admin/banks/${b.id}/preview?page=1&pageSize=50`, { token: ADMIN });
        assert.equal(pv.json.data.total, Q_COUNTS);
        for (const q of pv.json.data.items) {
          assert.ok(String(q.id).startsWith(`${b.weekKey}-`), `${b.weekKey} 题库混入串周题目 ${q.id}`);
        }
      }
      const w2 = banks.find((b) => b.weekKey === 'W02');
      const dr = await req('POST', '/api/v1/v2/admin/exams/draft', { token: ADMIN, body: { bankId: w2.id } });
      assert.equal(dr.json && dr.json.code, 'OK', `错放包生成的题库无法生成试卷：${dr.text.slice(0, 300)}`);
      assert.ok(dr.json.data.items.every((it) => String(it.id).startsWith('W02-')), '错放包生成的试卷混入其他周题目');
      assert.ok(dr.json.data.items.every((it) => String(it.stem).includes('第2周')), '错放包试卷题干不是第 2 周内容');
    });

    await test('单文件多周 Markdown 上传 → 按周生成题库并可生成第 3 周试卷', async () => {
      const parts = [];
      const chapters = ['法律与授权边界', '网络通信基础', 'HTTP与HTTPS'];
      for (let wk = 1; wk <= 3; wk += 1) {
        parts.push(`# 第${String(wk).padStart(2, '0')}周 ${chapters[wk - 1]}\n`);
        for (const def of TYPE_DEFS) parts.push(typeMarkdown(wk, def).replace(/^# 第\d+周 .*\n/, ''));
      }
      const r = await uploadZip('Markdown多周包.md', Buffer.from(parts.join('\n'), 'utf8'), { title: 'Markdown多周包' });
      assert.equal(r.json && r.json.code, 'OK', `上传失败：${r.text.slice(0, 300)}`);
      assert.equal(r.json.data.createdBankCount, 3);
      assert.equal(r.json.data.totalQuestions, 3 * Q_COUNTS);
      const pid = r.json.data.plan.id;
      const hub = await req('GET', '/api/v1/v2/admin/publish-hub', { token: ADMIN });
      const w3 = hub.json.data.banks.find((b) => b.planId === pid && b.weekKey === 'W03');
      const dr = await req('POST', '/api/v1/v2/admin/exams/draft', { token: ADMIN, body: { bankId: w3.id } });
      assert.equal(dr.json && dr.json.code, 'OK', `第 3 周题库生成试卷失败：${dr.text.slice(0, 200)}`);
      assert.ok(dr.json.data.items.every((it) => String(it.id).startsWith('W03-') && String(it.stem).includes('第3周')));
    });

    await test('异常上传：损坏压缩包 / 无题目文件返回 400 友好提示（非 500）', async () => {
      const bad = await uploadZip('broken.zip', Buffer.from('this is not a zip file'));
      assert.equal(bad.status, 400, `损坏包应返回 400，实际 ${bad.status}: ${bad.text.slice(0, 200)}`);
      assert.equal(bad.json && bad.json.code, 'BAD_REQUEST');
      assert.match(bad.json.message || '', /文件解析失败/);
      const empty = await uploadZip('empty.zip', makeZip([{ name: '说明.md', content: '# 说明\n没有题目' }]));
      assert.equal(empty.status, 400);
      assert.equal(empty.json.code, 'BAD_REQUEST');
      assert.match(empty.json.message || '', /未能从文件中解析/);
    });
  } finally {
    await srv.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('脚本异常', e);
  process.exit(1);
});

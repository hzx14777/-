/**
 * 三平台对端通道（契约 three-platform/1.0）
 * 依据：《三平台对接方案 V2.0》《三平台对接清单 V2.0》《考试平台（exam）三平台对接任务清单》
 *
 * 资格链：自学平台（学习进度权威）→ 考试平台（考试准入与成绩权威）→ 实训平台（实训任务与准入权威）
 *
 * 职责（examl 侧全部落点，任务编号与清单一一对应）：
 *   · 模块 A/B  通道登记（每条通道一把密钥）、四段签名出站、四头验签入站、鉴权档位
 *   · 模块 C    被调用方：能力发现 / 握手 / 事件接收 / 收件箱幂等 / 发件箱状态机 / 补拉 / 回执与重放 / 成绩查询
 *   · 模块 D    考试闸门：实时回源 learning 的 completion，三态判定（放行 / 拦截 / 待定），不缓存
 *   · 模块 E    成绩回传：判分成功后同事务写发件箱，按实训任务逐条 fan-out，投递器四类返回处置
 *   · 模块 F    任务绑定：training.task.published / updated 落库 + 按 examId / courseId 反查
 *   · 模块 G    学习进度：course.progress.updated / course.completed 落快照（只展示，绝不放行）
 *   · 模块 H    闭环：回执、游标补拉、每日对账、四项告警、requestId 全链路
 *
 * 三条硬红线（改动前先读）：
 *   1) 闸门不缓存：gateExamStart() 每次开考前都回源，任何本地快照（含 threeProgress / prerequisites）
 *      都不得参与放行判定。回源失败一律判「待定」，绝不判「不合格」，也绝不默认放行。
 *   2) 成绩只流向 training：本模块不向 learning 发送任何分数事件（I1）。
 *   3) 未配密钥按通道不可用处理：宁可 403 PEER_NOT_OPEN，也绝不跳过验签（B3）。
 *
 * 与既有模块的边界：
 *   · gateway-adapter.js  —— 网关七可信头 + L2 七行签名，与对端层四段签名是两套算法，不得混用
 *   · peer-learning.js    —— 旧契约 learning-progress/1.0（I-01~I-08），本模块启用时由本模块接管闸门
 *   · training.js         —— 旧的成绩单/推送流水实现；本模块发件箱是 three-platform/1.0 的唯一出口
 */
const crypto = require('node:crypto');
const { buildReceiptBody } = require('./receipt-body');

/* =====================================================================
 * 0. 常量
 * ===================================================================== */
const CONTRACT_VERSION = 'three-platform/1.0';
const EVENT_VERSION = '1.0';
const APP_CODE = 'exam';

const SRC_LEARNING = 'learning';
const SRC_TRAINING = 'training';

/** 入站事件白名单：来源平台 → 允许的事件类型（C3） */
const EVENT_WHITELIST = Object.freeze({
  [SRC_LEARNING]: ['course.progress.updated', 'course.completed'],
  [SRC_TRAINING]: ['training.task.published', 'training.task.updated']
});
/** 出站事件目录：本平台生产并声明给对端（C1）。成绩之外的事件（试卷推送 / 出题绑定）共用同一条投递通道 */
const PUBLISHED_EVENTS = Object.freeze([
  { eventType: 'exam.result.published', eventVersion: EVENT_VERSION, target: SRC_TRAINING, note: '成绩回传，实训闸门（≥90）的唯一输入' },
  { eventType: 'paper.exported', eventVersion: EVENT_VERSION, target: SRC_TRAINING, note: '已有试卷推送给指定实训工坊（taskgen 接口组）' },
  { eventType: 'taskgen.bound', eventVersion: EVENT_VERSION, target: SRC_TRAINING, note: '出题任务与工坊任务的绑定关系通知（taskgen 接口组）' }
]);
/** 出站事件 → 对端路径：按 eventType 分流，新增出站事件必须在这里登记路径 */
const OUT_PATHS = Object.freeze({
  'exam.result.published': `/api/v1/${SRC_TRAINING}/peers/exam/events`,
  'paper.exported': `/api/v1/${SRC_TRAINING}/peers/papers`,
  'taskgen.bound': `/api/v1/${SRC_TRAINING}/peers/taskgen/bindings`
});
/** 已知的进度不足原因枚举（D2：枚举外的 reason 一律按待定处理） */
const KNOWN_DENY_REASONS = ['progress_insufficient', 'course_not_started', 'not_completed'];
/** 投递退避（E5）：1s / 5s / 30s / 2min / 10min / 1h，六次后死信 */
const DEFAULT_BACKOFF_MS = [1000, 5000, 30000, 120000, 600000, 3600000];
/** 永久失败状态码（E5）：4xx 是契约错误，重试一百次结果一样 */
const PERMANENT_FAIL_CODES = [400, 401, 403, 404, 422];
const DEFAULT_THRESHOLD = 80;
/** B2 §3.4：对端实测 <100ms，超时设 2s（学员在等，不做长重试） */
const DEFAULT_GATE_TIMEOUT_MS = 2000;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const DEFAULTS = {
  enabled: false,
  appCode: APP_CODE,
  contractVersion: CONTRACT_VERSION,
  signMode: 'auto', // auto | none（仅联调档，生产禁止）
  signSkewSec: 300,
  gateTimeoutMs: DEFAULT_GATE_TIMEOUT_MS,
  localThreshold: DEFAULT_THRESHOLD,
  /* B5：回源 userId 取自登录态（usr_<数字> / 纯数字），不用本地自增 id 猜；local 为灰度回退档 */
  identityMode: 'login',
  /* 存量数据课程号映射：{ 'c_py': 2 }，等价于 YJ_THREE_COURSE_MAP="c_py:2" */
  courseMap: {},
  outboxIntervalMs: 5000,
  outboxBatch: 10,
  maxAttempts: 6,
  backoffMs: DEFAULT_BACKOFF_MS,
  channels: {
    [SRC_LEARNING]: { code: SRC_LEARNING, enabled: true, baseUri: '', secret: '', secretPrevious: '' },
    [SRC_TRAINING]: { code: SRC_TRAINING, enabled: true, baseUri: '', secret: '', secretPrevious: '' }
  }
};

/* =====================================================================
 * 1. 注入与工具
 * ===================================================================== */
let CFG = Object.assign({}, DEFAULTS);
let HTTP = async () => ({ status: 0, body: null, error: 'not-initialized' });
let CTX = {};
let TIMER = null;

function init(cfg, httpJson, ctx) {
  const conf = JSON.parse(JSON.stringify(DEFAULTS));
  const src = cfg || {};
  Object.keys(DEFAULTS).forEach((k) => {
    if (k === 'channels') return;
    if (src[k] !== undefined) conf[k] = src[k];
  });
  if (src.channels) {
    Object.keys(conf.channels).forEach((code) => {
      if (src.channels[code]) Object.assign(conf.channels[code], src.channels[code]);
    });
  }
  CFG = conf;
  if (httpJson) HTTP = httpJson;
  CTX = ctx || {};
}

const db = () => (typeof CTX.db === 'function' ? CTX.db() : CTX.db || {});
const save = () => { if (typeof CTX.save === 'function') CTX.save(); };
const audit = (...a) => { if (typeof CTX.audit === 'function') CTX.audit(...a); };
const logLine = (m) => { if (typeof CTX.log === 'function') CTX.log(m); };
const nowIso = () => (typeof CTX.iso === 'function' ? CTX.iso() : new Date().toISOString());
const nowMs = () => Date.now();
const newId = (p) => (typeof CTX.uid === 'function' ? CTX.uid(p) : `${p}_${crypto.randomBytes(6).toString('hex')}`);

const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const bool = (v) => v === true || v === 'true' || v === 1;
const arr = (v) => (Array.isArray(v) ? v : []);

const sha256hex = (buf) => crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');

/** 常量时间比对（B2）：普通 === 会在第一个不同字节提前返回，理论上可被逐字节试探 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? '' : a), 'utf8');
  const y = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

const newRequestId = () => 'req_' + crypto.randomBytes(8).toString('hex');

/** 纯数字 courseId：进路径必须是数字，course_2 只允许出现在 body / 响应（I5） */
function courseIdDigits(raw) {
  const s = str(raw, 64);
  if (!s) return '';
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/(\d+)$/);
  return m ? m[1] : '';
}

/**
 * 解析「学习平台侧课程号」。优先级：
 *   1) exam.learningCourseId（单场考试覆盖）
 *   2) course.learningCourseId（课程主数据上的对端编号，推荐）
 *   3) courseId 自身尾号（course_2 → 2，仅当本身就是数字形态）
 *   4) CFG.courseMap（YJ_THREE_COURSE_MAP="c_py:2,c_dp:3"，用于存量数据免改库）
 * 解析不到返回空串：闸门按「未绑定课程」跳过，绝不拿错号去查别人的进度。
 */
function learningCourseId(exam) {
  const direct = str(exam && exam.learningCourseId, 32);
  if (/^\d+$/.test(direct)) return direct;
  const courseId = str(exam && exam.courseId, 64);
  const course = (db().courses || []).find((c) => c.id === courseId) || null;
  const fromCourse = str(course && course.learningCourseId, 32);
  if (/^\d+$/.test(fromCourse)) return fromCourse;
  const digits = courseIdDigits(courseId);
  if (digits) return digits;
  const map = CFG.courseMap || {};
  const mapped = map[courseId];
  return /^\d+$/.test(str(mapped, 32)) ? str(mapped, 32) : '';
}
/** userId 归一为十进制 uid 形态（E4）：u_1001 → 1001 */
/** B5：身份口径解析（纯函数，两条闸门链路共用）
 * 自学平台认的是登录态里的 usr_<数字> 或纯数字（其默认 user_prefix=usr_，纯数字也能查），
 * 本平台的 u_stu1 是本地自增 id，直接回源必然 404 STUDENT_NOT_FOUND。
 * 优先级：登录态带回的 uid → 学号（认证中心 studentNo）→ 账号（纯数字）→ 本地 id 兜底。
 * 绝不自造前缀、绝不用本地自增序号去猜；身份映射错误会导致跨学员数据，属数据事故（B5）。
 */
function peerUserId(user, opts = {}) {
  const mode = str((opts && opts.mode) || CFG.identityMode || 'login', 16).toLowerCase();
  if (mode === 'local') return str(user && user.id, 64);
  const candidates = [
    user && user.ssoUid, user && user.forumUid, user && user.platformUserId,
    user && user.peerUserId, user && user.ssoUserId, user && user.studentNo, user && user.account
  ];
  const hit = candidates.map((x) => str(x, 64)).find((x) => x && (/^usr_\d+$/.test(x) || /^\d+$/.test(x)));
  return hit || str(user && user.id, 64);
}

function userIdDecimal(raw) {
  const s = str(raw, 64);
  const m = s.match(/^(?:u|user|stu)[_-]?(\d+)$/i);
  return m ? m[1] : s;
}
/** examId 兼容 exam_2 与裸数字（E4） */
function examIdNormalized(raw) {
  const s = str(raw, 64);
  const m = s.match(/^(?:exam[_-]?)?(\d+)$/i);
  return m ? Number(m[1]) : s;
}
/** RFC3339 UTC：实训平台用它做旧成绩回冲保护，禁填推送时刻（E4） */
function rfc3339Utc(v) {
  const d = v ? new Date(v) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/* 集合惰性初始化：不依赖 server.js 的 normalize()，独立测试也能跑 */
function coll(name, ctor) {
  const d = db();
  if (!Array.isArray(d[name])) d[name] = [];
  return d[name];
}
function counters() {
  const d = db();
  d.threeSeq = d.threeSeq || { inbox: 0, outbox: 0 };
  return d.threeSeq;
}
function stats() {
  const d = db();
  d.threeStats = d.threeStats || {
    gate: { total: 0, allow: 0, deny: 0, pending: 0, timeout: 0, totalMs: 0, lastAt: '' },
    auth: { total: 0, pass: 0, reject: 0, lastRejects: [] },
    deliver: { attempts: 0, delivered: 0, failed: 0, deadLettered: 0, lastAt: '' }
  };
  return d.threeStats;
}

/* =====================================================================
 * 2. 通道登记与四段签名（模块 A3 / B1 / B2 / B3）
 * ===================================================================== */
function channel(source) {
  const code = str(source, 32).toLowerCase();
  return CFG.channels[code] || null;
}
function channelReady(ch) {
  return !!(ch && ch.enabled && ch.secret);
}

/**
 * 对端层四段签名（B1）。规范串只有四段，用换行连接：
 *   canonical = appCode \n requestId \n timestamp \n sha256_hex(rawBody)
 *   X-Internal-Sign = hex(HMAC_SHA256(secret, canonical))，小写 hex
 * 四个易错点（本函数已固化，不要绕开它自己拼）：
 *   · 必须对**原始字节**求哈希：解析成对象再序列化一次，空格/字段顺序/数字格式都会变
 *   · GET 空体也要算哈希：空串的 sha256 是 e3b0c442…b855，少一段签名必错
 *   · 时间戳是秒级整数
 *   · 输出小写 hex
 */
function peerSign({ appCode, requestId, timestamp, rawBody, secret }) {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody == null ? '' : rawBody), 'utf8');
  const bodyHash = sha256hex(bodyBuf);
  const canonical = [String(appCode), String(requestId), String(timestamp), bodyHash].join('\n');
  const signature = crypto.createHmac('sha256', String(secret || '')).update(canonical, 'utf8').digest('hex');
  return { canonical, signature, bodyHash };
}

/** 出站签名头：X-App-Code 标识**调用方自己**，与规范串里的 appCode 同一取值 */
function signHeaders({ appCode, requestId, timestamp, rawBody, secret }) {
  const { signature } = peerSign({ appCode, requestId, timestamp, rawBody, secret });
  return {
    'X-App-Code': String(appCode),
    'X-Request-Id': String(requestId),
    'X-Timestamp': String(timestamp),
    /* 契约规定的正式头名；X-Peer-Sign 为直连兼容别名（网关注入链路上同名头可能被剥离） */
    'X-Internal-Sign': signature,
    'X-Peer-Sign': signature
  };
}

/**
 * 入站验签（B2/B3）。判定顺序：通道在不在 → 开没开 → 有没有密钥 → appCode 是否本通道 → 时间窗 → 签名。
 * 返回 { ok, code, http, reason, requestId, appCode }；任何失败都不执行业务。
 */
function verifyPeerSign(source, headers, rawBody) {
  const h = headers || {};
  const ch = channel(source);
  const rid = str(h['x-request-id'], 128);
  const st = stats();
  st.auth.total += 1;

  const deny = (code, http, reason, extra) => {
    st.auth.reject += 1;
    st.auth.lastRejects.unshift({ at: nowIso(), code, reason, source: str(source, 32), requestId: rid });
    if (st.auth.lastRejects.length > 100) st.auth.lastRejects.length = 100;
    return Object.assign({ ok: false, code, http, reason, requestId: rid }, extra || {});
  };

  if (!ch) return deny('PEER_NOT_FOUND', 403, `通道 ${source || '(空)'} 未登记`);
  if (!ch.enabled) return deny('PEER_NOT_OPEN', 403, `通道 ${ch.code} 未开启`);
  /* 未配密钥按「通道不可用」处理，绝不跳过验签（B3 反直觉但必须遵守） */
  if (!ch.secret) return deny('PEER_NOT_OPEN', 403, `通道 ${ch.code} 未配置密钥，按不可用处理`);

  /* requestId：8~128 位，字符集字母数字与 ._:-（要进日志/告警，不限制会带来日志注入） */
  if (!REQUEST_ID_RE.test(rid)) return deny('AUTH_REQUIRED', 401, 'X-Request-Id 缺失或格式非法（要求 8~128 位 [A-Za-z0-9._:-]）');

  const appCode = str(h['x-app-code'], 32);
  if (appCode && appCode !== ch.code) {
    /* 用 learning 的密钥访问 training 通道 = 越权 */
    return deny('PEER_SCOPE_DENIED', 403, `请求头 X-App-Code=${appCode} 与通道 ${ch.code} 不一致`);
  }
  if (!appCode) return deny('AUTH_REQUIRED', 401, '缺少请求头 X-App-Code');

  const tsRaw = str(h['x-timestamp'], 20);
  if (!/^\d{10,13}$/.test(tsRaw)) return deny('AUTH_REQUIRED', 401, '缺少或非法的时间戳 X-Timestamp（秒级整数）');
  const ts = Number(tsRaw.length === 13 ? Math.floor(Number(tsRaw) / 1000) : tsRaw);
  const drift = Math.abs(Math.floor(nowMs() / 1000) - ts);
  if (drift > num(CFG.signSkewSec, 300)) {
    /* 错误信息直接给偏移秒数：对端看到这句话能立刻查 NTP（B2） */
    return deny('AUTH_REQUIRED', 401, `时间戳偏移 ${drift} 秒，上限 ${num(CFG.signSkewSec, 300)} 秒，请检查 NTP`);
  }

  const given = str(h['x-internal-sign'] || h['x-peer-sign'], 128).toLowerCase();
  if (!given) return deny('AUTH_REQUIRED', 401, '缺少签名头 X-Internal-Sign');

  /* signMode=none 仅联调档：仍要求四头齐全，只是不做 HMAC 比对 */
  if (CFG.signMode === 'none') {
    st.auth.pass += 1;
    return { ok: true, requestId: rid, appCode, signSkipped: true };
  }

  const secretList = [ch.secret, ch.secretPrevious].filter(Boolean);
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody == null ? '' : rawBody), 'utf8');
  for (const secret of secretList) {
    const { signature } = peerSign({ appCode: ch.code, requestId: rid, timestamp: ts, rawBody: bodyBuf, secret });
    if (safeEqual(given, signature)) {
      st.auth.pass += 1;
      return { ok: true, requestId: rid, appCode };
    }
  }
  return deny('AUTH_REQUIRED', 401, '签名不符（X-Internal-Sign 与 canonical 串计算结果不一致）');
}

/* =====================================================================
 * 3. 出站客户端（A1 / A2 / D1 / E5 共用）
 * ===================================================================== */
function channelBase(ch) {
  return String((ch && ch.baseUri) || '').replace(/\/$/, '');
}

/**
 * 调用对端通道。rawBody 只序列化一次，签名与实际发送字节完全一致。
 * @returns {{ok, code, httpStatus, status, requestId, data, raw, elapsedMs}}
 */
async function callChannel(source, method, subPath, opts = {}) {
  const ch = channel(source);
  if (!ch) return { ok: false, code: 'PEER_NOT_FOUND', message: `通道 ${source} 未登记` };
  if (!ch.enabled) return { ok: false, code: 'PEER_NOT_OPEN', message: `通道 ${ch.code} 未开启` };
  if (!ch.secret && CFG.signMode !== 'none') {
    return { ok: false, code: 'PEER_NOT_OPEN', message: `通道 ${ch.code} 未配置密钥，拒绝外发` };
  }
  const base = channelBase(ch);
  if (!base) return { ok: false, code: 'PEER_UNCONFIGURED', message: `未配置 ${ch.code} 通道地址（baseUri）` };

  const m = String(method || 'GET').toUpperCase();
  const rid = str(opts.requestId, 128) || newRequestId();
  const ts = Math.floor(nowMs() / 1000);
  const payload = m === 'GET' || opts.body === undefined || opts.body === null ? null : opts.body;
  const rawBody = payload === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload), 'utf8');

  const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
  if (ch.secret || CFG.signMode === 'none') {
    Object.assign(headers, signHeaders({ appCode: APP_CODE, requestId: rid, timestamp: ts, rawBody, secret: ch.secret }));
  }

  const url = `${base}${subPath}`;
  const started = nowMs();
  const r = await HTTP(m, url, headers, payload, num(opts.timeoutMs, num(ch.timeoutMs, DEFAULT_GATE_TIMEOUT_MS)), payload === null ? undefined : rawBody);
  const elapsedMs = nowMs() - started;
  const out = { requestId: rid, status: r.status, raw: r.body, elapsedMs };
  if (!r.status) return Object.assign(out, { ok: false, code: 'TIMEOUT_OR_NETWORK', message: r.error || '网络失败或超时' });

  const bodyObj = r.body && typeof r.body === 'object' ? r.body : null;
  /* 业务码为唯一成功判据：网关兜底页也会返回 200 + HTML（D1） */
  if (r.status >= 200 && r.status < 300 && bodyObj) {
    if (Object.prototype.hasOwnProperty.call(bodyObj, 'code') && bodyObj.code !== 'OK') {
      return Object.assign(out, { ok: false, code: String(bodyObj.code), message: str(bodyObj.message, 300) });
    }
    return Object.assign(out, { ok: true, code: 'OK', data: bodyObj.data !== undefined ? bodyObj.data : bodyObj });
  }
  if (r.status >= 200 && r.status < 300) {
    return Object.assign(out, { ok: false, code: 'NON_JSON_RESPONSE', message: '响应为 HTML/非 JSON，疑似网关兜底页' });
  }
  return Object.assign(out, { ok: false, code: (bodyObj && bodyObj.code) ? String(bodyObj.code) : `HTTP_${r.status}`, message: str(bodyObj && bodyObj.message, 300) });
}

/* =====================================================================
 * 4. 能力发现与握手（C1 / C2 / A1 / A2）
 * ===================================================================== */
function discover() {
  const base = '/api/v1/exam';
  return {
    platformCode: APP_CODE,
    platformName: '警院智慧考试平台',
    contractVersion: CONTRACT_VERSION,
    contractVersions: [CONTRACT_VERSION],
    appCode: APP_CODE,
    signSpec: {
      algorithm: 'HMAC-SHA256',
      canonical: 'appCode\\nrequestId\\ntimestamp\\nsha256_hex(rawBody)',
      headers: ['X-App-Code', 'X-Request-Id', 'X-Timestamp', 'X-Internal-Sign'],
      signHeader: 'X-Internal-Sign',
      timestampUnit: 'second',
      hex: 'lowercase',
      skewSec: num(CFG.signSkewSec, 300),
      authMode: CFG.signMode === 'none' ? 'none' : 'auto'
    },
    events: {
      publishes: PUBLISHED_EVENTS.map((e) => Object.assign({}, e)),
      consumes: [
        { eventType: 'course.progress.updated', eventVersion: EVENT_VERSION, source: SRC_LEARNING },
        { eventType: 'course.completed', eventVersion: EVENT_VERSION, source: SRC_LEARNING },
        { eventType: 'training.task.published', eventVersion: EVENT_VERSION, source: SRC_TRAINING },
        { eventType: 'training.task.updated', eventVersion: EVENT_VERSION, source: SRC_TRAINING }
      ]
    },
    paths: {
      peers: `GET ${base}/peers`,
      handshake: `GET ${base}/peers/{source}/handshake`,
      events: `POST ${base}/peers/{source}/events`,
      pull: `GET ${base}/peers/{source}/pull?afterId=&limit=`,
      receipts: `POST ${base}/peers/{source}/receipts`,
      replay: `POST ${base}/peers/{source}/replay`,
      scoreQuery: `GET ${base}/students/{userId}/scores?taskId=`,
      completionSource: 'GET /api/v1/learning/peers/exam/students/{userId}/completion/{courseId}'
    },
    /* 如实声明：本期不开放题库、试卷、答题明细接口（I2 / 1.3 节） */
    notProvided: ['questionBank', 'paperContent', 'answerDetail']
  };
}

/** 握手：只自检「编码是否对得上 / 通道开没开 / 当前鉴权档位」，不承担验签（A2） */
function handshake(source) {
  const ch = channel(source);
  return {
    appCodeMatched: !!(ch && ch.code === str(source, 32).toLowerCase()),
    peerEnabled: !!(ch && ch.enabled),
    authMode: CFG.signMode === 'none' ? 'none' : (ch && ch.secret ? 'auto' : 'unconfigured'),
    registeredAppCode: ch ? ch.code : '',
    contractVersion: CONTRACT_VERSION,
    /* 握手免鉴权，因此它证明不了签名正确；这一句写给对端，省掉联调时的一轮扯皮 */
    note: 'handshake 不校验签名。验证签名请打业务端点 POST /api/v1/exam/peers/{source}/events'
  };
}

/** 出站握手自检（A2）：固化成可重复调用的能力，每次改配置/切档位/对端发版都重跑 */
async function selfCheck(source, opts = {}) {
  const r = await callChannel(source, 'GET', `/api/v1/${source}/peers`, { requestId: opts.requestId });
  const hs = await callChannel(source, 'GET', `/api/v1/${source}/peers/exam/handshake`, { requestId: opts.requestId });
  return {
    source,
    discover: r.ok ? { ok: true, data: r.data } : { ok: false, code: r.code, message: r.message },
    handshake: hs.ok ? { ok: true, data: hs.data } : { ok: false, code: hs.code, message: hs.message },
    pass: !!(r.ok && hs.ok && hs.data && hs.data.appCodeMatched === true && hs.data.peerEnabled === true)
  };
}

/* =====================================================================
 * 5. 入站：事件接收（C3 / C4 / G1 / F1）
 * ===================================================================== */
function findInbox(source, eventId) {
  return coll('threeInbox').find((x) => x.sourcePlatform === source && x.eventId === eventId) || null;
}

/** 进度快照（G1）：按 (userId, courseId) 覆盖，进度单调不减（事件可能乱序到达） */
function applyProgress(ev, sourceEventId) {
  const list = coll('threeProgress');
  const userId = str(ev.data.userId, 64);
  const courseId = str(ev.data.courseId, 64);
  const prev = list.find((x) => x.userId === userId && x.courseId === courseId);
  const incoming = Math.max(0, Math.min(100, num(ev.data.progress, 0)));
  const completed = bool(ev.data.completed) || ev.eventType === 'course.completed';

  if (!prev) {
    const item = {
      userId, courseId,
      courseTitle: str(ev.data.courseTitle, 200),
      progress: completed ? Math.max(incoming, 100) : incoming,
      completed,
      completedAt: completed ? (ev.data.completedAt || ev.occurredAt || nowIso()) : null,
      completedChapters: num(ev.data.completedChapters, 0),
      totalChapters: num(ev.data.totalChapters, 0),
      durationSec: num(ev.data.durationSec, 0),
      ruleVersion: str(ev.data.ruleVersion, 16) || 'v1',
      sourcePlatform: ev.sourcePlatform,
      sourceEventId,
      receivedAt: nowIso(),
      updatedAt: nowIso()
    };
    list.push(item);
    return { action: 'created', snapshot: item };
  }

  const prevProgress = num(prev.progress, 0);
  /* 单调不减：乱序到达的旧事件直接丢弃（保留较大的进度值） */
  const nextProgress = Math.max(prevProgress, completed ? Math.max(incoming, 100) : incoming);
  const action = nextProgress === prevProgress && prev.completed === (prev.completed || completed)
    ? 'merged_noop' : 'updated';
  if (action === 'updated') {
    Object.assign(prev, {
      progress: nextProgress,
      completed: !!prev.completed || completed,
      completedAt: prev.completedAt || (completed ? (ev.data.completedAt || ev.occurredAt || nowIso()) : null),
      courseTitle: prev.courseTitle || str(ev.data.courseTitle, 200),
      completedChapters: Math.max(num(prev.completedChapters, 0), num(ev.data.completedChapters, 0)),
      totalChapters: num(ev.data.totalChapters, 0) || prev.totalChapters,
      durationSec: Math.max(num(prev.durationSec, 0), num(ev.data.durationSec, 0)),
      ruleVersion: str(ev.data.ruleVersion, 16) || prev.ruleVersion,
      sourcePlatform: ev.sourcePlatform,
      sourceEventId,
      updatedAt: nowIso()
    });
  }
  return { action, snapshot: prev };
}

/** 任务绑定落库（F1）：保留 requirements 完整列表（courseId ↔ examId 的对应关系不能丢） */
function applyBinding(ev, sourceEventId) {
  const list = coll('threeBindings');
  const d = ev.data || {};
  const taskId = str(d.taskId, 64);
  if (!taskId) return { action: 'rejected_no_task' };
  const requirements = arr(d.requirements)
    .map((r) => ({
      courseId: str(r && (r.courseId || r.course), 64),
      examId: str(r && (r.examId || r.exam), 64)
    }))
    .filter((r) => r.courseId || r.examId);

  const idx = list.findIndex((x) => x.taskId === taskId);
  const item = {
    taskId,
    taskTitle: str(d.taskTitle, 200),
    requirements,
    publishedAt: d.publishedAt || ev.occurredAt || nowIso(),
    ruleVersion: str(d.ruleVersion, 16) || 'v1',
    sourcePlatform: ev.sourcePlatform,
    sourceEventId,
    updatedAt: nowIso()
  };
  if (idx < 0) {
    list.push(item);
    return { action: 'created', taskId, requirementCount: requirements.length };
  }
  /* F3：以 taskId 为单位整体重建，不做逐条 patch（事件乱序/重投都不会永久偏离） */
  list[idx] = item;
  return { action: 'rebuilt', taskId, requirementCount: requirements.length };
}

function normalizeInbound(json) {
  const b = json && typeof json === 'object' ? json : {};
  const d = b.data && typeof b.data === 'object' ? b.data : {};
  return {
    eventId: str(b.eventId, 128),
    eventType: str(b.eventType, 64),
    eventVersion: str(b.eventVersion, 16),
    occurredAt: str(b.occurredAt, 40),
    sourcePlatform: str(b.sourcePlatform, 32),
    data: d
  };
}

/** 封套六字段校验（C3 表） */
function validateEnvelope(ev, source) {
  const missing = ['eventId', 'eventType', 'eventVersion', 'occurredAt', 'sourcePlatform'].filter((k) => !ev[k]);
  if (!ev.data || !Object.keys(ev.data).length) missing.push('data');
  if (missing.length) return { http: 400, code: 'VALIDATION_ERROR', message: `封套缺少字段：${missing.join(', ')}` };
  if (!EVENT_WHITELIST[source] || !EVENT_WHITELIST[source].includes(ev.eventType)) {
    return { http: 422, code: 'EVENT_NOT_ALLOWED', message: `${source} 通道允许的事件为 ${(EVENT_WHITELIST[source] || []).join('/')}，收到 ${ev.eventType}` };
  }
  if (ev.eventVersion !== EVENT_VERSION) {
    return { http: 422, code: 'EVENT_NOT_ALLOWED', message: `仅接受 eventVersion=${EVENT_VERSION}，收到 ${ev.eventVersion}` };
  }
  if (ev.sourcePlatform !== source) {
    /* 不认「用 learning 密钥发 training 事件」 */
    return { http: 422, code: 'EVENT_NOT_ALLOWED', message: `sourcePlatform=${ev.sourcePlatform} 与通道 ${source} 不一致` };
  }
  return null;
}

/**
 * 事件接收主流程：验签 → 封套 → 幂等 → 事务内落库 → (异步) 回执。
 * @returns {{httpStatus:number, payload:object, record?:object, duplicate?:boolean}}
 */
function ingest({ source, headers = {}, rawBody = '', json, requestId, trusted = false } = {}) {
  const src = str(source, 32).toLowerCase();
  /* trusted=true 仅用于「本平台主动补拉」：请求本身已用四段签名验过，拉回来的批次不再逐条验签 */
  const vs = trusted ? { ok: true, signSkipped: false, viaPull: true } : verifyPeerSign(src, headers, rawBody);
  const rid = str(requestId, 128) || str(headers['x-request-id'], 128) || newRequestId();
  if (!vs.ok) {
    logLine(`[THREE-AUDIT] inbound reject source=${src} code=${vs.code} reason=${vs.reason} rid=${rid}`);
    return { httpStatus: vs.http || 401, payload: { code: vs.code, message: vs.reason, requestId: rid } };
  }

  const ev = normalizeInbound(json);
  const bad = validateEnvelope(ev, src);
  if (bad) {
    logLine(`[THREE-AUDIT] inbound contract reject source=${src} code=${bad.code} rid=${rid}`);
    return { httpStatus: bad.http, payload: { code: bad.code, message: bad.message, requestId: rid } };
  }

  /* 幂等（C4）：(source, eventId) 命中即返回首次结果，绝不返回错误——对端会重试，重试还是重复 */
  const dup = findInbox(src, ev.eventId);
  if (dup) {
    return {
      httpStatus: 200,
      duplicate: true,
      record: dup,
      payload: { code: 'OK', message: 'duplicate', data: { eventId: ev.eventId, status: dup.status, duplicated: true, applyAction: dup.applyAction } }
    };
  }

  /* 事务边界卡在「封套校验通过之后、业务落库之前」，整笔成功或整笔回滚 */
  const d = db();
  const backup = {
    threeInbox: JSON.stringify(d.threeInbox || []),
    threeProgress: JSON.stringify(d.threeProgress || []),
    threeBindings: JSON.stringify(d.threeBindings || [])
  };
  let apply = { action: 'ignored' };
  try {
    if (src === SRC_LEARNING) apply = applyProgress(ev, ev.eventId);
    else if (src === SRC_TRAINING) apply = applyBinding(ev, ev.eventId);
    if (apply.action === 'rejected_no_task') {
      throw Object.assign(new Error('任务绑定事件缺少 data.taskId'), { validation: true });
    }
  } catch (e) {
    d.threeInbox = JSON.parse(backup.threeInbox);
    d.threeProgress = JSON.parse(backup.threeProgress);
    d.threeBindings = JSON.parse(backup.threeBindings);
    const http = e.validation ? 400 : 500;
    const code = e.validation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
    logLine(`[THREE-AUDIT] inbound error source=${src} code=${code} msg=${e.message} rid=${rid}`);
    return { httpStatus: http, payload: { code, message: e.message, requestId: rid } };
  }

  const seq = (counters().inbox += 1);
  const rec = {
    seq,
    sourcePlatform: src,
    eventId: ev.eventId,
    eventType: ev.eventType,
    eventVersion: ev.eventVersion,
    occurredAt: ev.occurredAt,
    receivedAt: nowIso(),
    requestId: rid,
    status: 'accepted',
    applyAction: apply.action,
    signVerified: !vs.signSkipped,
    via: vs.viaPull ? 'pull' : 'push',
    receiptStatus: '',
    receiptAt: '',
    receiptError: '',
    data: ev.data
  };
  coll('threeInbox').unshift(rec);
  if (d.threeInbox.length > 5000) d.threeInbox.length = 5000;
  save();

  audit('三平台对接', 'system', `接收事件 ${ev.eventType}`, ev.eventId,
    `来源 ${src}，处理 ${apply.action}${apply.taskId ? `（任务 ${apply.taskId}）` : ''}`);
  logLine(`[THREE-IN] source=${src} type=${ev.eventType} event=${ev.eventId} apply=${apply.action} rid=${rid}`);

  return {
    httpStatus: 200,
    record: rec,
    payload: { code: 'OK', message: 'success', data: { eventId: ev.eventId, status: 'accepted', applyAction: apply.action, duplicated: false } }
  };
}

/** 入站事件回执（H1）：推回来源平台，失败只留痕，不影响入站响应 */
async function receiptAfterIngest(rec) {
  if (!rec || rec.sourcePlatform !== SRC_LEARNING) return null; // 只对 learning 推进度事件回执
  const ch = channel(SRC_LEARNING);
  if (!channelReady(ch)) return null;
  const body = buildReceiptBody({
    eventId: rec.eventId, correlationId: rec.eventId, status: 'accepted',
    reason: rec.applyAction, sourcePlatform: APP_CODE, at: nowIso()
  });
  const r = await callChannel(SRC_LEARNING, 'POST', `/api/v1/${SRC_LEARNING}/peers/exam/receipts`, {
    body, requestId: rec.requestId, timeoutMs: 3000
  });
  const item = coll('threeInbox').find((x) => x.eventId === rec.eventId);
  if (item) {
    item.receiptStatus = r.ok ? 'accepted' : 'failed';
    item.receiptAt = nowIso();
    item.receiptError = r.ok ? '' : `${r.code || ''} ${r.message || ''}`.trim();
    save();
  }
  return r;
}

/* =====================================================================
 * 6. 绑定反查（F2）
 * ===================================================================== */
function taskIdsForExam(examId) {
  const id = str(examId, 64);
  if (!id) return [];
  const alt = String(examIdNormalized(id));
  const out = [];
  coll('threeBindings').forEach((t) => {
    if (arr(t.requirements).some((r) => r.examId === id || str(examIdNormalized(r.examId)) === alt)) out.push(t.taskId);
  });
  return Array.from(new Set(out));
}
function examIdsForCourse(courseId) {
  const id = str(courseId, 64);
  const digits = courseIdDigits(id);
  const out = [];
  coll('threeBindings').forEach((t) => {
    arr(t.requirements).forEach((r) => {
      if (!r.examId) return;
      if (r.courseId === id || (digits && courseIdDigits(r.courseId) === digits)) out.push(r.examId);
    });
  });
  return Array.from(new Set(out));
}
function bindingSummary() {
  const list = coll('threeBindings');
  return {
    taskCount: list.length,
    requirementCount: list.reduce((n, t) => n + arr(t.requirements).length, 0),
    tasks: list.map((t) => ({ taskId: t.taskId, taskTitle: t.taskTitle, requirements: arr(t.requirements), updatedAt: t.updatedAt }))
  };
}

/**
 * F4 绑定漂移纠正：人工触发的全量重同步，以实训平台为准整体重建本地绑定。
 * 依赖对端提供全量快照（GET /api/v1/training/peers/exam/tasks）；对端未提供时明确返回 NOT_SUPPORTED，
 * 不做「猜」出来的重建——猜错比不同步更糟。
 */
async function resyncBindings(opts = {}) {
  const ch = channel(SRC_TRAINING);
  if (!channelReady(ch)) return { ok: false, code: 'PEER_NOT_OPEN', message: '实训通道未开启或未配置密钥' };
  const r = await callChannel(SRC_TRAINING, 'GET', `/api/v1/${SRC_TRAINING}/peers/exam/tasks`, { requestId: opts.requestId, timeoutMs: 5000 });
  if (!r.ok) {
    return { ok: false, code: r.code === 'HTTP_404' || r.code === 'NOT_FOUND' ? 'NOT_SUPPORTED' : r.code,
      message: r.code === 'HTTP_404' || r.code === 'NOT_FOUND' ? '对端未提供绑定快照接口（能力发现中未声明），无法自动重同步' : (r.message || '快照拉取失败') };
  }
  const list = Array.isArray(r.data && r.data.items) ? r.data.items : Array.isArray(r.data) ? r.data : [];
  const local = coll('threeBindings');
  const before = new Set(local.map((t) => t.taskId));
  const remote = new Set(list.map((t) => str(t.taskId, 64)));
  const drift = [...remote].filter((id) => !before.has(id)).concat([...before].filter((id) => !remote.has(id)));
  local.length = 0;
  list.forEach((t) => {
    const taskId = str(t.taskId, 64);
    if (!taskId) return;
    local.push({
      taskId,
      taskTitle: str(t.taskTitle, 200),
      requirements: arr(t.requirements).map((x) => ({ courseId: str(x && x.courseId, 64), examId: str(x && x.examId, 64) })),
      publishedAt: t.publishedAt || nowIso(),
      ruleVersion: str(t.ruleVersion, 16) || 'v1',
      sourcePlatform: SRC_TRAINING,
      sourceEventId: 'resync',
      updatedAt: nowIso()
    });
  });
  save();
  if (drift.length) alert('binding_drift', 'warn', `人工重同步发现 ${drift.length} 项漂移：${drift.slice(0, 10).join(',')}`);
  return { ok: true, total: local.length, drift, driftedTasks: drift };
}

/* =====================================================================
 * 7. 考试闸门（D1~D7）
 * ===================================================================== */
function gateStats() { return stats().gate; }

function recordGate(decision, elapsedMs, extra = {}) {
  const g = gateStats();
  g.total += 1;
  g[decision] = (g[decision] || 0) + 1;
  g.totalMs += elapsedMs;
  g.lastAt = nowIso();
  if (extra.timeout) g.timeout += 1;
}

/**
 * 开考准入判定的唯一入口（D1）。三态：
 *   allow   —— 回源 unlocked=true
 *   deny    —— 回源明确 unlocked=false 且 reason 在枚举内（progress_insufficient 等）
 *   pending —— 超时 / 5xx / 网络失败 / 401 / 403 / 契约不符 / 未知 reason
 * 绝不读本地进度快照放行（D5/G2/I7），绝不因回源失败判学员不合格（D2）。
 */
async function gateExamStart(userId, exam, opts = {}) {
  const rid = str(opts.requestId, 128) || newRequestId();
  if (!CFG.enabled) return { ok: true, decision: 'skip', skipped: 'disabled', requestId: rid };

  const courseId = learningCourseId(exam);
  if (!courseId) {
    /* 未绑定课程的考试（如部分技能卷）不参与 80% 闸门，但仍做 D6 勾选缺失识别 */
    const taskIds = taskIdsForExam(exam && exam.id);
    if (!taskIds.length && exam && exam.id) alert('binding_missing', 'info', `考试 ${exam.id} 不在任何实训任务绑定清单内`);
    return { ok: true, decision: 'skip', skipped: 'no_course_bound', requestId: rid };
  }

  /* D6：勾选缺失只告警不阻断——exam 上的绝大多数考试可能根本没参与实训 */
  const taskIds = taskIdsForExam(exam && exam.id);
  if (!taskIds.length) alert('binding_missing', 'info', `考试 ${exam.id} 未匹配到任何实训任务绑定（不影响普通课程考试）`);

  const started = nowMs();
  const path = `/api/v1/${SRC_LEARNING}/peers/exam/students/${encodeURIComponent(str(userId, 64))}/completion/${courseId}`;
  const r = await callChannel(SRC_LEARNING, 'GET', path, {
    requestId: rid,
    timeoutMs: num(CFG.gateTimeoutMs, DEFAULT_GATE_TIMEOUT_MS)
  });
  const elapsedMs = nowMs() - started;

  const base = {
    requestId: rid, userId: str(userId, 64), courseId: `course_${courseId}`,
    courseIdDigits: courseId, elapsedMs,
    threshold: num(CFG.localThreshold, DEFAULT_THRESHOLD),
    learningUrl: str(opts.learningUrl || CFG.learningUrl, 300),
    taskIds
  };

  if (r.ok) {
    const d = r.data || {};
    if (typeof d.unlocked !== 'boolean') {
      recordGate('pending', elapsedMs);
      alert('gate_pending', 'warn', `回源响应缺少布尔 unlocked（契约不符），按待定处理：userId=${userId} course=${courseId}`);
      return Object.assign(base, {
        ok: false, decision: 'pending', code: 'PENDING', http: 425,
        message: '学习进度校验中（对端响应不符合契约），请稍后重试'
      });
    }
    const threshold = num(d.unlockThreshold, num(CFG.localThreshold, DEFAULT_THRESHOLD));
    const progress = num(d.progress, 0);
    const reasonCode = str(d.reason, 64);
    if (d.unlocked) {
      recordGate('allow', elapsedMs);
      logLine(`[THREE-GATE] allow userId=${userId} course=${courseId} progress=${progress} threshold=${threshold} ms=${elapsedMs} rid=${rid}`);
      return Object.assign(base, {
        ok: true, decision: 'allow', code: 'OK',
        progress, unlockThreshold: threshold, completed: bool(d.completed),
        completedChapters: num(d.completedChapters, 0), totalChapters: num(d.totalChapters, 0),
        recordId: str(d.recordId, 64), ruleVersion: str(d.ruleVersion, 16) || 'v1'
      });
    }
    /* 明确不合格 + reason 在枚举内才拦截；枚举外的字符串无法解释，按待定（D2） */
    const known = !reasonCode || KNOWN_DENY_REASONS.includes(reasonCode);
    if (!known) {
      recordGate('pending', elapsedMs);
      alert('gate_pending', 'warn', `回源 reason 不在枚举内（${reasonCode}），按待定处理：userId=${userId} course=${courseId}`);
      return Object.assign(base, {
        ok: false, decision: 'pending', code: 'PENDING', http: 425,
        progress, unlockThreshold: threshold,
        message: `学习进度状态未知（${reasonCode}），请稍后重试`
      });
    }
    recordGate('deny', elapsedMs);
    logLine(`[THREE-GATE] deny userId=${userId} course=${courseId} progress=${progress}/${threshold} ms=${elapsedMs} rid=${rid}`);
    return Object.assign(base, {
      ok: false, decision: 'deny', code: 'FORBIDDEN', http: 403, reason: 'progress_insufficient',
      progress, unlockThreshold: threshold, completed: bool(d.completed),
      completedChapters: num(d.completedChapters, 0), totalChapters: num(d.totalChapters, 0),
      message: `需在自学平台完成「${str(exam.courseName || exam.title || courseId, 60)}」学习进度达 ${threshold}% 方可开考，当前 ${progress}%`
    });
  }

  /* 回源失败：一律不放行（B2 §3.3 fail-closed），但必须按错误类型给学员可行动的文案。
   * 404 两类属于「身份/选课配置问题」，重试一万次也不会变，直接拦截并区分提示。 */
  const code = str(r.code, 64);
  if (code === 'STUDENT_NOT_FOUND' || code === 'RECORD_NOT_FOUND') {
    recordGate('deny', elapsedMs);
    if (code === 'STUDENT_NOT_FOUND') {
      /* 配置类问题（B5 身份口径不一致是最常见成因），必须告警 */
      alert('gate_identity', 'error', `学员在自学平台无账号 code=${code} userId=${userId} course=${courseId}（B5 身份映射核对）`);
    }
    logLine(`[THREE-GATE] deny userId=${userId} course=${courseId} code=${code} ms=${elapsedMs} rid=${rid}`);
    return Object.assign(base, {
      ok: false, decision: 'deny', code: 'FORBIDDEN', http: 403,
      reason: code === 'STUDENT_NOT_FOUND' ? 'student_not_found' : 'record_not_found',
      upstream: { code, message: r.message },
      message: code === 'STUDENT_NOT_FOUND'
        ? '你在自学平台没有账号，请联系教务'
        : '你未选该课程，无法考试'
    });
  }

  const timeout = ['TIMEOUT_OR_NETWORK', 'PEER_UNCONFIGURED', 'PEER_NOT_OPEN', 'NON_JSON_RESPONSE'].includes(code)
    || /^HTTP_5\d\d$/.test(code);
  const authIssue = ['AUTH_REQUIRED', 'PEER_SCOPE_DENIED', 'FORBIDDEN', 'QUERY_NOT_OPEN', 'HTTP_401', 'HTTP_403'].includes(code);
  recordGate('pending', elapsedMs, { timeout });
  alert(authIssue ? 'gate_auth' : 'gate_pending', authIssue ? 'error' : 'warn',
    `回源失败 code=${code} userId=${userId} course=${courseId} ms=${elapsedMs} rid=${rid}`);
  logLine(`[THREE-GATE] pending userId=${userId} course=${courseId} code=${code} ms=${elapsedMs} rid=${rid}`);
  return Object.assign(base, {
    ok: false, decision: 'pending', code: 'PENDING', http: 425,
    upstream: { code, message: r.message },
    /* B2 §3.3 表格：401/403 是系统侧故障（提示「不是你的问题」），超时/5xx 才提示校验服务暂不可用 */
    message: authIssue
      ? '系统校验失败，请稍后重试'
      : '校验服务暂不可用，请稍后重试或联系监考'
  });
}

/* =====================================================================
 * 8. 成绩回传：发件箱（E1~E7）
 * ===================================================================== */
function attemptNoOf(attempt) {
  const list = (db().attempts || []).filter((a) => a.userId === attempt.userId && a.examId === attempt.examId);
  const ordered = list.slice().sort((a, b) => String(a.startedAt || a.createdAt || '').localeCompare(String(b.startedAt || b.createdAt || '')));
  const idx = ordered.findIndex((a) => a.id === attempt.id);
  return idx < 0 ? 1 : idx + 1;
}

/** eventId 与「一次考试尝试」一一对应：同一次尝试重推必须复用同一 id（E2） */
function eventIdFor(attempt, taskId) {
  const base = `evt_${str(attempt.examId, 32)}_${str(attempt.userId, 32)}_${attemptNoOf(attempt)}`;
  return taskId ? `${base}__${str(taskId, 32)}` : base;
}

function buildResultPayload(attempt, exam, taskId, eventId) {
  /* courseId 在 body 里可传数字（只有路径要求纯数字，I5）；先把 course_2 归一为 2 */
  const courseDigits = learningCourseId(exam) || courseIdDigits(exam && exam.courseId);
  return {
    eventId,
    eventType: 'exam.result.published',
    eventVersion: EVENT_VERSION,
    occurredAt: nowIso(),
    sourcePlatform: APP_CODE,
    data: {
      userId: userIdDecimal(attempt.userId),
      courseId: courseDigits ? Number(courseDigits) : str(exam && exam.courseId, 64),
      examId: examIdNormalized(attempt.examId),
      taskId: str(taskId, 64),
      score: Math.round(num(attempt.totalScore, 0)),
      maxScore: Math.round(num(attempt.maxScore, num(exam && exam.maxScore, 100))) || 100,
      passed: attempt.dualPass === true,
      /* takenAt 必须真实反映完成时刻：填推送时刻会让一次重投把晚到的旧成绩覆盖新成绩（E4） */
      takenAt: rfc3339Utc(attempt.submittedAt || attempt.updatedAt || nowIso()),
      ruleVersion: 'v1'
    }
  };
}

/**
 * 判分成功后写发件箱（E1）。由 server.js 在「成绩落库的同一段同步逻辑」里调用，
 * 不发起网络请求；失败也不回滚成绩（成绩是 exam 的权威数据），只记告警由对账兜底。
 * @returns {{ok:boolean, enqueued:number, eventIds:string[], skipped?:string}}
 */
function publishResult(attempt, exam, opts = {}) {
  if (!CFG.enabled) return { ok: true, enqueued: 0, eventIds: [], skipped: 'disabled' };
  if (!attempt || attempt.status !== 'graded') return { ok: true, enqueued: 0, eventIds: [], skipped: 'not_graded' };

  const taskIds = taskIdsForExam(attempt.examId);
  if (!taskIds.length) {
    /* E7：没有被任何实训任务勾选的考试，不产生事件、不报错，只记调试日志 */
    const skips = coll('threeSkips');
    skips.unshift({ at: nowIso(), attemptId: attempt.id, examId: attempt.examId, reason: 'unbound' });
    if (skips.length > 500) skips.length = 500;
    logLine(`[THREE-OUT] skip unbound exam=${attempt.examId} attempt=${attempt.id}`);
    save();
    return { ok: true, enqueued: 0, eventIds: [], skipped: 'unbound' };
  }

  const outbox = coll('threeOutbox');
  const ids = [];
  taskIds.forEach((taskId) => {
    const eventId = eventIdFor(attempt, taskId);
    if (outbox.some((x) => x.eventId === eventId)) return; // 幂等：重进去重
    const payload = buildResultPayload(attempt, exam, taskId, eventId);
    counters().outbox += 1;
    outbox.unshift({
      seq: counters().outbox,
      eventId,
      eventType: payload.eventType,
      eventVersion: payload.eventVersion,
      targetPlatform: SRC_TRAINING,
      attemptId: attempt.id,
      examId: attempt.examId,
      userId: attempt.userId,
      taskId,
      status: 0, // 0 待发 / 1 已发待回执 / 2 死信
      receiptStatus: '', // '' | accepted | rejected（rejected 60s 后重发）
      attempts: 0,
      nextAt: nowIso(),
      lastAt: '',
      lastError: '',
      responseCode: 0,
      payload,
      createdAt: nowIso(),
      confirmedAt: ''
    });
    ids.push(eventId);
  });
  if (ids.length) {
    audit('三平台对接', 'system', '成绩事件入队', attempt.id, `attempt=${attempt.id} task=${taskIds.join(',')} event=${ids.join(',')}`);
    logLine(`[THREE-OUT] enqueue attempt=${attempt.id} exam=${attempt.examId} tasks=${taskIds.length} events=${ids.join(',')}`);
    save();
  }
  return { ok: true, enqueued: ids.length, eventIds: ids, taskIds };
}

/**
 * 通用出站入队（成绩事件之外的事件共用）：幂等键 eventId、同一个发件箱、同一个投递器。
 * 与 publishResult 的差别：不绑定 attempt/exam/user，用 refType/refId 记录业务来源。
 * @returns {{ok, enqueued, eventId, duplicated?, status?, receiptStatus?}}
 */
function enqueueOutbox({ eventType, eventId, refType = '', refId = '', payload, meta = {} } = {}) {
  if (!CFG.enabled) return { ok: false, code: 'DISABLED', message: '三平台通道未启用（YJ_THREE_ENABLED=0）' };
  const et = str(eventType, 64);
  if (!PUBLISHED_EVENTS.some((x) => x.eventType === et)) {
    return { ok: false, code: 'EVENT_NOT_ALLOWED', message: `未声明的出站事件类型 ${et || '(空)'}，先在 PUBLISHED_EVENTS/OUT_PATHS 登记` };
  }
  const id = str(eventId, 128);
  if (!id) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 eventId（幂等键）' };
  if (!payload || typeof payload !== 'object') return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 payload（事件封套）' };
  const outbox = coll('threeOutbox');
  const exist = outbox.find((x) => x.eventId === id);
  if (exist) {
    /* 幂等：同一 eventId 重复入队返回已有记录，调用方据此向用户报 duplicated */
    return { ok: true, enqueued: 0, eventId: id, duplicated: true, status: exist.status, receiptStatus: exist.receiptStatus };
  }
  counters().outbox += 1;
  outbox.unshift(Object.assign({
    seq: counters().outbox,
    eventId: id,
    eventType: et,
    eventVersion: EVENT_VERSION,
    targetPlatform: SRC_TRAINING,
    attemptId: '',
    examId: '',
    userId: '',
    taskId: '',
    refType: str(refType, 32),
    refId: str(refId, 128),
    status: 0,
    receiptStatus: '',
    attempts: 0,
    nextAt: nowIso(),
    lastAt: '',
    lastError: '',
    responseCode: 0,
    payload,
    createdAt: nowIso(),
    confirmedAt: ''
  }, meta && typeof meta === 'object' ? meta : {}));
  logLine(`[THREE-OUT] enqueue ${et} event=${id} ref=${refType}:${refId}`);
  save();
  return { ok: true, enqueued: 1, eventId: id };
}

/** 单条投递判定（E5 四类返回） */
function classifyDelivery(r) {
  if (!r || !r.status) return { kind: 'retry', reason: `网络失败或超时（${(r && r.error) || 'unknown'}）` };
  if (r.status === 200 || (r.status >= 200 && r.status < 300)) {
    if (r.body && typeof r.body === 'object') {
      if (r.body.code && r.body.code !== 'OK') {
        /* 对端用业务码拒绝：按契约错误处理，重试无意义 */
        return { kind: PERMANENT_FAIL_CODES.includes(r.status) ? 'dead' : 'retry', reason: `业务码 ${r.body.code}` };
      }
      return { kind: 'delivered' };
    }
    /* 2xx + HTML：网关对未注册路径有兜底页，只看状态码会「100% 成功、成绩全丢」 */
    return { kind: 'retry', reason: '2xx 但响应不是 JSON（疑似网关兜底页）' };
  }
  if (PERMANENT_FAIL_CODES.includes(r.status)) return { kind: 'dead', reason: `HTTP ${r.status}（契约错误，不重试）` };
  return { kind: 'retry', reason: `HTTP ${r.status}` };
}

function dueOutboxItems(nowMsValue, limit) {
  const out = coll('threeOutbox');
  return out
    .filter((x) => {
      if (x.status === 0) return true;
      if (x.status === 1 && x.receiptStatus === 'rejected') return true; // rejected 置回待发
      return false;
    })
    .filter((x) => !x.nextAt || new Date(x.nextAt).getTime() <= nowMsValue)
    .slice(-limit); // unshift 入队，尾部是最早的，先发最早的
}

/**
 * 投递器（C5/E5）：业务事务只写发件箱，投递与业务解耦。
 * 单个 tick 内串行发送最多 batch 条，避免打爆对端。
 */
async function deliverOnce(opts = {}) {
  const st = stats().deliver;
  const batch = Math.max(1, num(opts.batch, num(CFG.outboxBatch, 10)));
  const items = dueOutboxItems(nowMs(), batch);
  const result = { at: nowIso(), picked: items.length, delivered: 0, retried: 0, dead: 0, errors: [] };
  if (!items.length) return result;

  for (const item of items) {
    const ch = channel(SRC_TRAINING);
    if (!channelReady(ch)) {
      item.lastError = '实训通道未开启或未配置密钥';
      item.nextAt = new Date(nowMs() + 60000).toISOString();
      result.errors.push({ eventId: item.eventId, code: 'PEER_NOT_OPEN' });
      continue;
    }
    const rid = str(item.requestId, 128) || newRequestId();
    item.requestId = rid;
    /* 按事件类型分流对端路径（OUT_PATHS 未登记的类型按成绩事件路径兜底，不会误发到未声明端点） */
    const path = OUT_PATHS[item.eventType] || OUT_PATHS['exam.result.published'];
    const r = await callChannel(SRC_TRAINING, 'POST', path, { body: item.payload, requestId: rid, timeoutMs: num(CFG.pushTimeoutMs, 5000) });
    item.attempts = num(item.attempts, 0) + 1;
    item.lastAt = nowIso();
    item.responseCode = r.status || 0;
    st.attempts += 1;
    st.lastAt = item.lastAt;

    const verdict = classifyDelivery({ status: r.status, body: r.raw, error: r.message });
    if (verdict.kind === 'delivered') {
      item.status = 1;
      item.receiptStatus = '';
      item.lastError = '';
      item.nextAt = '';
      st.delivered += 1;
      result.delivered += 1;
      logLine(`[THREE-DELIVER] ok event=${item.eventId} attempt=${item.attempts} rid=${rid}`);
    } else if (verdict.kind === 'dead') {
      item.status = 2;
      item.lastError = verdict.reason;
      st.deadLettered += 1;
      result.dead += 1;
      alert('outbox_dead_letter', 'error', `${item.eventType} 进入死信：${item.eventId}（${verdict.reason}）`);
      logLine(`[THREE-DELIVER] dead event=${item.eventId} reason=${verdict.reason} rid=${rid}`);
    } else {
      st.failed += 1;
      result.retried += 1;
      const maxAttempts = num(CFG.maxAttempts, 6);
      if (item.attempts >= maxAttempts) {
        item.status = 2;
        item.lastError = `${verdict.reason}；重试 ${item.attempts} 次后死信`;
        st.deadLettered += 1;
        result.dead += 1;
        alert('outbox_dead_letter', 'error', `${item.eventType} 重试耗尽进入死信：${item.eventId}（${verdict.reason}）`);
      } else {
        const delays = arr(CFG.backoffMs).length ? CFG.backoffMs : DEFAULT_BACKOFF_MS;
        const wait = num(delays[item.attempts - 1], delays[delays.length - 1]);
        item.lastError = verdict.reason;
        item.nextAt = new Date(nowMs() + wait).toISOString();
      }
      result.errors.push({ eventId: item.eventId, code: verdict.reason });
      logLine(`[THREE-DELIVER] retry event=${item.eventId} attempt=${item.attempts} reason=${verdict.reason} rid=${rid}`);
    }
  }
  save();
  return result;
}

/** 定时投递器（独立于业务进程：交卷不会因为实训平台不可用而失败） */
function start(opts = {}) {
  if (TIMER) return;
  const interval = Math.max(1000, num(opts.intervalMs, num(CFG.outboxIntervalMs, 5000)));
  TIMER = setInterval(() => { deliverOnce().catch((e) => logLine(`[THREE-DELIVER] tick error ${e.message}`)); }, interval);
  if (TIMER.unref) TIMER.unref();
  logLine(`[THREE] 投递器已启动，间隔 ${interval}ms`);
}
function stop() {
  if (!TIMER) return;
  clearInterval(TIMER);
  TIMER = null;
}

/* =====================================================================
 * 9. 回执 / 补拉 / 重放 / 成绩查询（C6 / C7 / C8 / H1 / H2）
 * ===================================================================== */
function receipt({ source, body, requestId } = {}) {
  const src = str(source, 32).toLowerCase();
  const b = body && typeof body === 'object' ? body : {};
  const correlationId = str(b.correlationId || b.eventId, 128);
  if (!correlationId) return { http: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 correlationId / eventId' } };
  const outbox = coll('threeOutbox');
  const item = outbox.find((x) => x.eventId === correlationId);
  if (!item) return { http: 422, payload: { code: 'TARGET_EVENT_NOT_FOUND', message: `事件 ${correlationId} 不存在` } };

  const status = b.status === 'rejected' ? 'rejected' : 'accepted';
  if (item.receiptStatus === status) {
    return { http: 202, payload: { code: 'OK', message: 'duplicate', data: { eventId: item.eventId, status, duplicate: true } } };
  }
  item.receiptStatus = status;
  item.receiptAt = nowIso();
  item.receiptReason = str(b.reason, 300);
  if (status === 'accepted') {
    item.confirmedAt = item.receiptAt;
    item.nextAt = '';
    logLine(`[THREE-RECEIPT] accepted event=${item.eventId} source=${src}`);
  } else {
    /* rejected 60 秒后重发，不立即重发（立即重发大概率还是同样的错，只会刷屏） */
    item.nextAt = new Date(nowMs() + 60000).toISOString();
    alert('outbox_rejected', 'warn', `成绩事件被 ${src} 拒绝：${item.eventId}（${item.receiptReason || '无原因'}）`);
  }
  save();
  return { http: 202, payload: { code: 'OK', message: 'accepted', data: { eventId: item.eventId, status } } };
}

/** 游标补拉（C6）：afterId 用自增主键，不用时间戳（同秒多事件会重复或漏读） */
function pull({ source, afterId = 0, limit = 100 } = {}) {
  const src = str(source, 32).toLowerCase();
  if (src !== SRC_TRAINING) return { http: 404, payload: { code: 'NOT_FOUND', message: `通道 ${src} 无出站事件可补拉` } };
  const after = num(afterId, 0);
  const size = Math.min(200, Math.max(1, num(limit, 100)));
  const all = coll('threeOutbox').slice().sort((a, b) => num(a.seq) - num(b.seq));
  const rest = all.filter((x) => num(x.seq) > after);
  const page = rest.slice(0, size);
  return {
    http: 200,
    payload: {
      code: 'OK',
      message: 'success',
      data: {
        sourcePlatform: APP_CODE,
        items: page.map((x) => ({ id: x.seq, eventId: x.eventId, eventType: x.eventType, status: x.status, receiptStatus: x.receiptStatus, payload: x.payload })),
        nextAfterId: page.length ? page[page.length - 1].seq : after,
        hasMore: rest.length > page.length
      }
    }
  };
}

/** 重放（C7）：只允许对 status=2 的记录操作，且保留原 eventId（换 id 会让对端幂等键失效） */
function replay({ eventId } = {}) {
  const id = str(eventId, 128);
  if (!id) return { http: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 eventId' } };
  const item = coll('threeOutbox').find((x) => x.eventId === id);
  if (!item) return { http: 422, payload: { code: 'TARGET_EVENT_NOT_FOUND', message: `事件 ${id} 不存在` } };
  if (item.status !== 2) return { http: 409, payload: { code: 'CONFLICT', message: `只有死信可重放（当前 status=${item.status}）` } };
  item.status = 0;
  item.attempts = 0;
  item.receiptStatus = '';
  item.lastError = '';
  item.nextAt = nowIso();
  save();
  audit('三平台对接', 'system', '重放死信事件', id, '人工重放，保留原 eventId');
  return { http: 200, payload: { code: 'OK', message: 'replayed', data: { eventId: item.eventId, status: 0 } } };
}

/** 成绩查询（C8）：只返回对外主键与分数，不返回答题明细（I2 / I4） */
function scoreQuery({ userId, taskId } = {}) {
  const uid = str(userId, 64);
  if (!uid) return { http: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 userId' } };
  const alt = userIdDecimal(uid);
  let examFilter = null;
  if (str(taskId, 64)) {
    const task = coll('threeBindings').find((t) => t.taskId === str(taskId, 64));
    if (!task) return { http: 200, payload: { code: 'OK', message: 'success', data: { userId: alt, taskId: str(taskId, 64), items: [] } } };
    examFilter = arr(task.requirements).map((r) => r.examId).filter(Boolean);
  }
  const items = (db().attempts || [])
    .filter((a) => a.status === 'graded' && (a.userId === uid || a.userId === alt))
    .filter((a) => !examFilter || examFilter.some((e) => str(examIdNormalized(e)) === str(examIdNormalized(a.examId))))
    .map((a) => {
      const exam = (db().exams || []).find((e) => e.id === a.examId) || {};
      return {
        scoreId: `sc_${a.id}`,
        userId: alt,
        courseId: courseIdDigits(exam.courseId) || str(exam.courseId, 64),
        examId: examIdNormalized(a.examId),
        taskId: str(taskId, 64) || taskIdsForExam(a.examId)[0] || '',
        score: Math.round(num(a.totalScore, 0)),
        maxScore: 100,
        passed: a.dualPass === true,
        takenAt: rfc3339Utc(a.submittedAt || a.updatedAt),
        ruleVersion: 'v1'
      };
    });
  return { http: 200, payload: { code: 'OK', message: 'success', data: { userId: alt, taskId: str(taskId, 64), items } } };
}

/* =====================================================================
 * 10. 对账与告警（H2 / H3 / H4）
 * ===================================================================== */
/**
 * H2 游标补拉自愈：主动向 learning 补拉漏收的进度事件。
 * 游标用自增 id 并持久化到 DB.threeLearningPullCursor——进程重启后从上次位置继续，
 * 不从头拉（从头拉会让对端日志被大量重复事件淹没）。
 */
async function pullFromLearning(opts = {}) {
  const ch = channel(SRC_LEARNING);
  if (!channelReady(ch)) return { ok: false, code: 'PEER_NOT_OPEN', message: '自学通道未开启或未配置密钥' };
  let after = num(db().threeLearningPullCursor, 0);
  let pulled = 0;
  let ingested = 0;
  const errors = [];
  for (let page = 0; page < 5; page += 1) {
    const r = await callChannel(SRC_LEARNING, 'GET', `/api/v1/${SRC_LEARNING}/peers/exam/pull?afterId=${after}&limit=100`, { requestId: opts.requestId, timeoutMs: 4000 });
    if (!r.ok) { errors.push({ stage: 'pull', code: r.code, message: r.message }); break; }
    const items = Array.isArray(r.data && r.data.items) ? r.data.items : Array.isArray(r.data) ? r.data : [];
    pulled += items.length;
    for (const raw of items) {
      const evId = str(raw && raw.eventId, 128);
      if (!evId || findInbox(SRC_LEARNING, evId)) continue;
      const mapped = Object.assign({}, raw, { sourcePlatform: SRC_LEARNING });
      const out = ingest({ source: SRC_LEARNING, rawBody: JSON.stringify(mapped), json: mapped, requestId: r.requestId, trusted: true });
      if (out.httpStatus === 200) ingested += 1;
    }
    const next = r.data && r.data.nextAfterId !== undefined
      ? r.data.nextAfterId
      : (items.length ? (items[items.length - 1].seq || items[items.length - 1].id) : after);
    after = num(next, after);
    if (!items.length || (r.data && r.data.hasMore === false)) break;
  }
  db().threeLearningPullCursor = after;
  save();
  logLine(`[THREE-PULL] 自学平台补拉 after=${after} pulled=${pulled} ingested=${ingested} errors=${errors.length}`);
  return { ok: errors.length === 0, pulled, ingested, cursor: after, errors };
}

function alert(type, level, message) {
  const list = coll('threeAlerts');
  list.unshift({ at: nowIso(), type: str(type, 40), level: str(level, 10), message: str(message, 300) });
  if (list.length > 200) list.length = 200;
  logLine(`[THREE-ALERT] ${level} ${type} ${message}`);
}

/** 四项告警 + 回源待定占比（H4）：阈值联调期先给默认值，有真实流量后再调 */
function evaluateAlerts() {
  const outbox = coll('threeOutbox');
  const dead = outbox.filter((x) => x.status === 2).length;
  const pending = outbox.filter((x) => x.status === 0).length;
  const g = gateStats();
  const pendingRatio = g.total ? Math.round((num(g.pending) / g.total) * 1000) / 10 : 0;
  const a = stats().auth;
  const rejectRatio = a.total ? Math.round((num(a.reject) / a.total) * 1000) / 10 : 0;
  const dist = {};
  outbox.forEach((x) => { const k = String(x.responseCode || 0); dist[k] = (dist[k] || 0) + 1; });
  const issues = [];
  if (dead > 10) issues.push({ type: 'dead_letter_backlog', level: 'error', message: `死信积压 ${dead} 条（阈值 10）` });
  if (pending > 100) issues.push({ type: 'pending_backlog', level: 'warn', message: `待发积压 ${pending} 条（阈值 100）` });
  if (a.total >= 20 && rejectRatio > 5) issues.push({ type: 'auth_reject_rate', level: 'error', message: `鉴权失败率 ${rejectRatio}%（阈值 5%）` });
  if (g.total >= 10 && pendingRatio > 30) issues.push({ type: 'gate_pending_ratio', level: 'warn', message: `回源待定占比 ${pendingRatio}%（阈值 30%，learning 可能不稳定）` });
  issues.forEach((i) => alert(i.type, i.level, i.message));
  return { deadLetters: dead, pendingBacklog: pending, authRejectRatio: rejectRatio, gatePendingRatio: pendingRatio, responseCodeDistribution: dist, issues };
}

/**
 * 每日对账（H3）：扫「有成绩但无发件箱记录」，只补不改、可重复执行。
 * 不修正已发出的数据，也不重发已送达的事件。
 */
function reconcile() {
  const d = db();
  const result = { at: nowIso(), scanned: 0, bound: 0, unbound: 0, enqueued: 0, eventIds: [], errors: [] };
  const outbox = coll('threeOutbox');
  (d.attempts || []).forEach((a) => {
    if (a.status !== 'graded') return;
    result.scanned += 1;
    const taskIds = taskIdsForExam(a.examId);
    if (!taskIds.length) { result.unbound += 1; return; }
    result.bound += 1;
    taskIds.forEach((taskId) => {
      const eventId = eventIdFor(a, taskId);
      if (outbox.some((x) => x.eventId === eventId)) return;
      const exam = (d.exams || []).find((e) => e.id === a.examId) || {};
      const r = publishResult(a, exam, {});
      if (r.enqueued) { result.enqueued += r.enqueued; result.eventIds.push(eventId); }
    });
  });
  d.threeReconcileAt = result.at;
  save();
  if (result.enqueued) audit('三平台对接', 'system', '成绩事件对账', 'outbox', `补写 ${result.enqueued} 条：${result.eventIds.join(',')}`);
  logLine(`[THREE-RECONCILE] ${JSON.stringify({ scanned: result.scanned, bound: result.bound, enqueued: result.enqueued })}`);
  return result;
}

/* =====================================================================
 * 11. 状态与运维
 * ===================================================================== */
function status() {
  const outbox = coll('threeOutbox');
  const byStatus = { pending: 0, sent: 0, dead: 0, confirmed: 0, rejected: 0 };
  outbox.forEach((x) => {
    if (x.status === 0) byStatus.pending += 1;
    else if (x.status === 2) byStatus.dead += 1;
    else if (x.status === 1) {
      if (x.receiptStatus === 'accepted') byStatus.confirmed += 1;
      else if (x.receiptStatus === 'rejected') byStatus.rejected += 1;
      else byStatus.sent += 1;
    }
  });
  const inbox = coll('threeInbox');
  const chs = {};
  Object.keys(CFG.channels).forEach((code) => {
    const ch = CFG.channels[code];
    chs[code] = {
      enabled: !!ch.enabled,
      secretConfigured: !!ch.secret,
      secretPreviousConfigured: !!ch.secretPrevious,
      baseUri: ch.baseUri || '',
      ready: channelReady(ch)
    };
  });
  return {
    enabled: !!CFG.enabled,
    contractVersion: CONTRACT_VERSION,
    signMode: CFG.signMode,
    channels: chs,
    gate: Object.assign({}, gateStats(), {
      avgMs: gateStats().total ? Math.round(gateStats().totalMs / gateStats().total) : 0
    }),
    auth: { total: stats().auth.total, pass: stats().auth.pass, reject: stats().auth.reject },
    deliver: stats().deliver,
    outbox: { total: outbox.length, byStatus },
    inbox: {
      total: inbox.length,
      progress: inbox.filter((x) => x.sourcePlatform === SRC_LEARNING).length,
      binding: inbox.filter((x) => x.sourcePlatform === SRC_TRAINING).length,
      lastAt: inbox[0] ? inbox[0].receivedAt : null
    },
    progressSnapshots: coll('threeProgress').length,
    bindings: bindingSummary(),
    alerts: coll('threeAlerts').slice(0, 10),
    lastReconcileAt: db().threeReconcileAt || null
  };
}

/** 对端路径判定：这些路径走对端层签名，不走网关可信身份校验 */
function isPeerPath(p) {
  const path = String(p || '');
  return path === '/api/v1/exam/peers'
    || path.startsWith('/api/v1/exam/peers/')
    || /^\/api\/v1\/exam\/students\/[^/]+\/scores$/.test(path);
}

/** 解析入站对端路径 → { handler, source, params }；未登记返回 null */
function matchInbound(p) {
  const path = String(p || '');
  if (path === '/api/v1/exam/peers') return { handler: 'discover' };
  let m = path.match(/^\/api\/v1\/exam\/peers\/([a-z0-9_-]+)\/handshake$/i);
  if (m) return { handler: 'handshake', source: m[1].toLowerCase() };
  m = path.match(/^\/api\/v1\/exam\/peers\/([a-z0-9_-]+)\/events$/i);
  if (m) return { handler: 'events', source: m[1].toLowerCase() };
  m = path.match(/^\/api\/v1\/exam\/peers\/([a-z0-9_-]+)\/pull$/i);
  if (m) return { handler: 'pull', source: m[1].toLowerCase() };
  m = path.match(/^\/api\/v1\/exam\/peers\/([a-z0-9_-]+)\/receipts$/i);
  if (m) return { handler: 'receipts', source: m[1].toLowerCase() };
  m = path.match(/^\/api\/v1\/exam\/peers\/([a-z0-9_-]+)\/replay$/i);
  if (m) return { handler: 'replay', source: m[1].toLowerCase() };
  m = path.match(/^\/api\/v1\/exam\/students\/([^/]+)\/scores$/i);
  if (m) return { handler: 'scores', userId: decodeURIComponent(m[1]) };
  return null;
}

/** 免鉴权路径：只有能力发现与握手（C1/C2 明确免鉴权） */
function isOpenPath(handler) {
  return handler === 'discover' || handler === 'handshake';
}

module.exports = {
  CONTRACT_VERSION, EVENT_VERSION, EVENT_WHITELIST, PUBLISHED_EVENTS, PERMANENT_FAIL_CODES,
  init, status, start, stop,
  peerSign, signHeaders, verifyPeerSign, safeEqual, courseIdDigits, learningCourseId, userIdDecimal, peerUserId, examIdNormalized, rfc3339Utc,
  discover, handshake, selfCheck, callChannel,
  ingest, receiptAfterIngest, applyProgress, applyBinding,
  taskIdsForExam, examIdsForCourse, bindingSummary, resyncBindings,
  gateExamStart, publishResult, buildResultPayload, eventIdFor,
  enqueueOutbox, channelReady,
  deliverOnce, classifyDelivery, receipt, pull, replay, scoreQuery,
  reconcile, pullFromLearning, evaluateAlerts, alert,
  isPeerPath, matchInbound, isOpenPath, channel
};

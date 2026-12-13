/**
 * 账户批量导入（BFF 侧解析 / 校验 / 去重 / 落库）
 *
 * 为什么单独成模块：server.js 已承载路由与判定逻辑，这里只做「把一批文本变成一批账号」，
 * 不碰 HTTP、不碰审计，便于单测与复用（CLI、后台、后续对接教务系统都用同一套规则）。
 *
 * 设计要点：
 * 1) 输入三种形态：CSV 文本（含中文表头）、JSON 数组、已解析的行对象数组；
 * 2) 校验口径与 scripts/account.js 完全一致：账号名正则、角色白名单、口令策略（checkPassword）；
 * 3) 重复检测分两层：文件内重复（同一账号出现两次）与库内重复（账号/邮箱/学号已被占用）；
 * 4) 两种冲突处理：skip（默认，跳过并给出原因）/ update（用本行数据覆盖既有账号的档案并重置口令）；
 * 5) 全程逐行给结论，不做「整批要么全成要么全败」——批量导入最常见的场景是 90% 成功 10% 报错，
 *    失败行原样返回行号与原因，前端只重投失败行即可（重投是幂等的，见 mode=skip）。
 */
const { ROLE_PERMISSIONS, ROLES } = require('./roles');
const { checkPassword, hashPassword } = require('./auth');

/** 单次导入上限：再多就不该走浏览器上传，应走教务库同步 */
const MAX_ROWS = 2000;

/* 账号名：字母/汉字/数字开头，2-32 位。
   数字开头是有意的——本平台存量学生账号就是学号（2023011），导入时必须认。 */
const ACCOUNT_RE = /^[\u4e00-\u9fa5A-Za-z0-9][\u4e00-\u9fa5A-Za-z0-9._-]{1,31}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 表头别名 → 内部字段（中英文都收，教务导出常见的列名也一并兼容） */
const FIELD_ALIASES = {
  account: ['account', '账号', '用户名', '登录名', '登录账号', 'username', 'login', 'user'],
  name: ['name', '姓名', '名字', '真实姓名', '显示名', 'displayname', 'realname'],
  role: ['role', '角色', '身份', '账号类型', '类型'],
  password: ['password', '密码', '口令', 'pwd', 'pass'],
  dept: ['dept', '部门', '院系', '单位', '所属部门', 'department'],
  email: ['email', '邮箱', '邮件', '电子邮箱', 'mail'],
  studentNo: ['studentno', '学号', '工号', '学号/工号', '编号', 'sno'],
  organizationId: ['organizationid', '组织', '组织id', '机构', '机构id', 'org'],
  classId: ['classid', '班级', '班级id', 'class'],
  status: ['status', '状态']
};

/** 角色别名 → 角色码（中文名按 roles.js 的 ROLE_LABEL 训练习惯给出） */
const ROLE_ALIASES = {
  student: ['student', '学生', '学员'],
  teacher: ['teacher', '教师', '老师', '教员'],
  admin: ['admin', '管理员', '系统管理员', '管理']
};

/** 失败/跳过原因码 → 人话（前端直接展示，不把编码抛给用户） */
const REASON_LABEL = {
  ACCOUNT_REQUIRED: '缺少账号',
  ACCOUNT_INVALID: '账号格式不合法（2-32 位，须以字母/汉字/数字开头，可含 . _ -）',
  NAME_REQUIRED: '缺少姓名',
  ROLE_REQUIRED: '缺少角色',
  ROLE_INVALID: '角色不支持（仅 student/teacher/admin）',
  PASSWORD_REQUIRED: '缺少口令',
  PASSWORD_WEAK: '口令不满足策略（≥10 位且含大写、小写、数字、符号）',
  EMAIL_INVALID: '邮箱格式不正确',
  DUPLICATE_IN_FILE: '文件内账号重复',
  DUPLICATE_EXISTING: '账号已存在',
  EMAIL_TAKEN: '邮箱已被其他账号占用',
  STUDENT_NO_TAKEN: '学号已被其他账号占用',
  EMPTY_FILE: '文件为空或没有可识别的数据行',
  TOO_MANY_ROWS: `单次最多导入 ${MAX_ROWS} 行`,
  NO_HEADER: '未识别到表头（需包含「账号」或 account 列）',
  BAD_JSON: 'JSON 格式不正确，应为对象数组'
};

class ImportError extends Error {
  constructor(code, msg) {
    super(msg || REASON_LABEL[code] || code);
    this.name = 'ImportError';
    this.code = code;
  }
}

const trim = (v) => String(v === undefined || v === null ? '' : v).trim();
const lower = (v) => trim(v).toLowerCase();

/** 表头单元格 → 内部字段名；认不出返回 '' */
function fieldOf(cell) {
  const k = lower(cell).replace(/\s|_/g, '');
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    if (aliases.some((a) => a.replace(/\s|_/g, '') === k)) return field;
  }
  return '';
}

/** 角色单元格 → 角色码 */
function roleOf(cell) {
  const k = lower(cell);
  if (!k) return '';
  for (const [role, aliases] of Object.entries(ROLE_ALIASES)) {
    if (aliases.includes(k)) return role;
  }
  return '';
}

/**
 * 极简 CSV 解析：支持双引号包裹、字段内逗号/换行、"" 转义、CRLF、UTF-8 BOM。
 * 不引入外部依赖（部署包只带 server.js 全家桶，装 npm 依赖会破坏离线发布）。
 */
function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => trim(c) !== ''));
}

/** 单行对象 → 内部字段（中文/英文列名统一归一，CSV 与 JSON 共用一份） */
function normalizeRow(it, line) {
  const o = { __line: (it && it.__line) || line };
  Object.entries(it || {}).forEach(([k, v]) => {
    if (k === '__line') return;
    const f = fieldOf(k) || k;
    if (o[f] === undefined) o[f] = v;
  });
  return o;
}

/** CSV → 行对象数组（首行当表头；识别不出「账号」列则报错） */
function rowsFromCsv(text) {
  const table = parseCsv(text);
  if (!table.length) throw new ImportError('EMPTY_FILE');
  const header = table[0].map((c) => fieldOf(c));
  if (!header.includes('account')) throw new ImportError('NO_HEADER');
  return table.slice(1).map((cells, idx) => {
    const o = { __line: idx + 2 };
    header.forEach((f, i) => { if (f && o[f] === undefined) o[f] = cells[i]; });
    return o;
  });
}

/** JSON → 行对象数组（接受纯数组 / {accounts:[]} / {rows:[]}） */
function rowsFromJson(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch {
    throw new ImportError('BAD_JSON');
  }
  const list = Array.isArray(data) ? data : (data && (data.accounts || data.rows || data.users)) || null;
  if (!Array.isArray(list)) throw new ImportError('BAD_JSON');
  return list.map((it, idx) => normalizeRow(it, idx + 1));
}

/**
 * 统一入口：把请求体变成行数组
 * body 支持 { csv: '...' } / { text: '...' } / { rows: [...] } / 直接数组
 */
function parseInput(input) {
  let rows;
  if (Array.isArray(input)) rows = input.map((it, i) => normalizeRow(it, i + 1));
  else if (input && Array.isArray(input.rows)) rows = input.rows.map((it, i) => normalizeRow(it, i + 1));
  else {
    const text = trim((input && (input.csv || input.text || input.content)) || '');
    if (!text) throw new ImportError('EMPTY_FILE');
    const isJson = /^[\[{]/.test(text);
    rows = isJson ? rowsFromJson(text) : rowsFromCsv(text);
  }
  if (!rows.length) throw new ImportError('EMPTY_FILE');
  if (rows.length > MAX_ROWS) throw new ImportError('TOO_MANY_ROWS');
  return rows;
}

function newId() {
  return `u_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function nowIso() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

/** 基础校验（与口令无关）：账号、姓名、角色、邮箱格式 */
function validateBase(row) {
  const account = trim(row.account);
  const name = trim(row.name);
  const role = roleOf(row.role) || trim(row.role);
  const email = trim(row.email);

  if (!account) return { ok: false, code: 'ACCOUNT_REQUIRED' };
  if (!ACCOUNT_RE.test(account)) return { ok: false, code: 'ACCOUNT_INVALID', account };
  if (!name) return { ok: false, code: 'NAME_REQUIRED', account };
  if (!role) return { ok: false, code: 'ROLE_REQUIRED', account };
  if (!ROLES.includes(role)) return { ok: false, code: 'ROLE_INVALID', account, detail: trim(row.role) };
  if (email && !EMAIL_RE.test(email)) return { ok: false, code: 'EMAIL_INVALID', account, detail: email };

  return {
    ok: true,
    data: {
      account, name, role, email,
      studentNo: trim(row.studentNo),
      rawPassword: trim(row.password),
      dept: trim(row.dept),
      organizationId: trim(row.organizationId) || 'org_jw',
      classId: trim(row.classId) || null,
      status: lower(row.status) === 'disabled' ? 'disabled' : 'active'
    }
  };
}

/**
 * 口令校验：行内口令优先，其次默认口令；策略与 CLI 一致。
 * 单独拆出来是因为「重复账号」在 skip 模式下根本用不到口令——
 * 先判重复能给用户更准确的原因（已存在），而不是被弱口令挡在前面。
 */
function checkPwd(raw, opts) {
  const password = raw || trim(opts.defaultPassword);
  if (!password) return { ok: false, code: 'PASSWORD_REQUIRED' };
  if (!opts.allowWeakPassword) {
    const v = checkPassword(password);
    if (!v.ok) return { ok: false, code: 'PASSWORD_WEAK', detail: v.message };
  }
  return { ok: true, password };
}

/** 单行整体校验（基础 + 口令），供外部/单测使用 */
function validateRow(row, opts) {
  const base = validateBase(row);
  if (!base.ok) return base;
  const pwd = checkPwd(base.data.rawPassword, opts);
  if (!pwd.ok) return { ...pwd, account: base.data.account };
  return { ok: true, data: { ...base.data, password: pwd.password } };
}

/**
 * 生成导入计划（不修改 db）
 * @param {object} db            当前数据对象（只读使用）
 * @param {Array}  rows          parseInput 的输出
 * @param {object} opts          { mode: 'skip'|'update', allowWeakPassword, defaultPassword }
 */
function plan(db, rows, opts = {}) {
  const mode = opts.mode === 'update' ? 'update' : 'skip';
  const options = { allowWeakPassword: opts.allowWeakPassword === true, defaultPassword: opts.defaultPassword || '' };
  const users = (db && db.users) || [];
  const byAccount = new Map(users.map((u) => [String(u.account), u]));
  const byEmail = new Map(users.filter((u) => trim(u.email)).map((u) => [lower(u.email), u]));
  const byStudentNo = new Map(users.filter((u) => trim(u.studentNo)).map((u) => [String(trim(u.studentNo)), u]));

  const seen = new Set();
  /* 本批已占用的邮箱/学号：库内去重只比对现有数据，同批两行抢同一个邮箱/学号必须在这里拦住 */
  const seenEmail = new Map();
  const seenStudentNo = new Map();
  const items = [];
  let created = 0; let updated = 0; let skipped = 0; let failed = 0;

  rows.forEach((row) => {
    const line = row.__line;
    const base = validateBase(row);
    if (!base.ok) {
      failed += 1;
      items.push({ line, account: base.account || trim(row.account), name: trim(row.name), role: roleOf(row.role), action: 'fail', code: base.code, reason: REASON_LABEL[base.code] || base.code, detail: base.detail || '' });
      return;
    }
    const d = base.data;
    /** 统一记账 + 生成结论，避免每种分支各写一遍计数 */
    const push = (action, code, detail) => {
      if (action === 'fail') failed += 1;
      else if (action === 'skip') skipped += 1;
      else if (action === 'update') updated += 1;
      else created += 1;
      items.push({
        line, account: d.account, name: d.name, role: d.role, action,
        code: code || '', reason: code ? (REASON_LABEL[code] || code) : '', detail: detail || '',
        data: action === 'create' || action === 'update' ? d : undefined
      });
    };

    if (seen.has(d.account)) return push('fail', 'DUPLICATE_IN_FILE');
    seen.add(d.account);

    const hit = byAccount.get(d.account);
    if (hit) {
      /* 重复账号先给结论：skip 模式下这一行压根不会写库，口令合不合规都不该挡住「已存在」这个更重要的判断 */
      if (mode !== 'update') return push('skip', 'DUPLICATE_EXISTING');
      /* 覆盖模式也不允许把别人的邮箱/学号抢过来 */
      if (d.email && byEmail.has(lower(d.email)) && byEmail.get(lower(d.email)) !== hit) return push('fail', 'EMAIL_TAKEN', d.email);
      if (d.email && seenEmail.has(lower(d.email)) && seenEmail.get(lower(d.email)) !== d.account) return push('fail', 'EMAIL_TAKEN', d.email);
      if (d.studentNo && byStudentNo.has(d.studentNo) && byStudentNo.get(d.studentNo) !== hit) return push('fail', 'STUDENT_NO_TAKEN', d.studentNo);
      if (d.studentNo && seenStudentNo.has(d.studentNo) && seenStudentNo.get(d.studentNo) !== d.account) return push('fail', 'STUDENT_NO_TAKEN', d.studentNo);
      const pwd = checkPwd(d.rawPassword, options);
      if (!pwd.ok) return push('fail', pwd.code, pwd.detail);
      d.password = pwd.password;
      if (d.email) seenEmail.set(lower(d.email), d.account);
      if (d.studentNo) seenStudentNo.set(d.studentNo, d.account);
      return push('update');
    }

    if (d.email && byEmail.has(lower(d.email))) return push('fail', 'EMAIL_TAKEN', d.email);
    if (d.email && seenEmail.has(lower(d.email))) return push('fail', 'EMAIL_TAKEN', d.email);
    if (d.studentNo && byStudentNo.has(d.studentNo)) return push('fail', 'STUDENT_NO_TAKEN', d.studentNo);
    if (d.studentNo && seenStudentNo.has(d.studentNo)) return push('fail', 'STUDENT_NO_TAKEN', d.studentNo);
    const pwd = checkPwd(d.rawPassword, options);
    if (!pwd.ok) return push('fail', pwd.code, pwd.detail);
    d.password = pwd.password;
    if (d.email) seenEmail.set(lower(d.email), d.account);
    if (d.studentNo) seenStudentNo.set(d.studentNo, d.account);
    return push('create');
  });

  return {
    mode,
    items,
    summary: buildSummary(items.length, created, updated, skipped, failed, items)
  };
}

/** 按原因码聚合，前端直接渲染「失败原因分布」 */
function buildSummary(total, created, updated, skipped, failed, items) {
  const map = new Map();
  items.forEach((it) => {
    if (!it.code) return;
    const cur = map.get(it.code) || { code: it.code, label: it.reason || it.code, count: 0, action: it.action };
    cur.count += 1;
    map.set(it.code, cur);
  });
  return {
    total,
    created,
    updated,
    skipped,
    failed,
    ok: created + updated,
    reasons: Array.from(map.values()).sort((a, b) => b.count - a.count)
  };
}

/**
 * 落库（会修改 db.users）
 * 返回 { summary, items }：items 与 plan 同序，带最终 action 与原因。
 */
function apply(db, planned, meta = {}) {
  const users = db.users || (db.users = []);
  const actor = meta.actor || 'cli:import';
  const ts = nowIso();
  const applied = [];

  planned.items.forEach((it) => {
    if (it.action === 'create') {
      const d = it.data;
      const user = {
        id: newId(),
        account: d.account,
        email: d.email,
        name: d.name,
        role: d.role,
        roles: [d.role],
        dept: d.dept,
        avatarColor: '#1e5eff',
        completed: [],
        points: 0,
        studentNo: d.studentNo || (d.role === 'student' ? d.account : null),
        organizationId: d.organizationId,
        classId: d.classId,
        permissions: ROLE_PERMISSIONS[d.role].slice(),
        status: d.status,
        passwordHash: hashPassword(d.password),
        passwordAlgo: 'scrypt',
        passwordUpdatedAt: ts,
        mustChangePassword: false,
        lastLoginAt: null,
        lastLoginIp: null,
        createdAt: ts,
        updatedAt: ts,
        createdBy: actor,
        updatedBy: actor
      };
      users.push(user);
      applied.push({ line: it.line, account: it.account, name: it.name, role: it.role, action: 'created', code: '', reason: '', userId: user.id });
      return;
    }
    if (it.action === 'update') {
      const d = it.data;
      const u = users.find((x) => String(x.account) === d.account);
      if (!u) {
        applied.push({ line: it.line, account: it.account, name: it.name, role: it.role, action: 'failed', code: 'DUPLICATE_EXISTING', reason: '账号在写入前已被删除，请重试' });
        return;
      }
      u.name = d.name || u.name;
      u.role = d.role || u.role;
      u.roles = [u.role];
      u.permissions = ROLE_PERMISSIONS[u.role].slice();
      if (d.dept) u.dept = d.dept;
      if (d.email) u.email = d.email;
      if (d.studentNo) u.studentNo = d.studentNo;
      if (d.organizationId) u.organizationId = d.organizationId;
      if (d.classId) u.classId = d.classId;
      u.status = d.status || u.status;
      u.passwordHash = hashPassword(d.password);
      u.passwordAlgo = 'scrypt';
      u.passwordUpdatedAt = ts;
      u.mustChangePassword = false;
      /* 账号锁定策略已下线：改密后不再维护失败计数与锁定时间 */
      u.updatedAt = ts;
      u.updatedBy = actor;
      applied.push({ line: it.line, account: it.account, name: it.name, role: it.role, action: 'updated', code: '', reason: '', userId: u.id });
      return;
    }
    /* skip / fail 原样带过去，前端要的是一份完整的分行结论 */
    applied.push({
      line: it.line, account: it.account, name: it.name, role: it.role,
      action: it.action === 'skip' ? 'skipped' : 'failed',
      code: it.code || '', reason: it.reason || '', detail: it.detail || ''
    });
  });

  const created = applied.filter((x) => x.action === 'created').length;
  const updated = applied.filter((x) => x.action === 'updated').length;
  const skipped = applied.filter((x) => x.action === 'skipped').length;
  const failed = applied.filter((x) => x.action === 'failed').length;
  return { summary: buildSummary(applied.length, created, updated, skipped, failed, applied), items: applied };
}

/** CSV 模板（前端「下载模板」与文档共用一份，避免两处各写一份表头） */
function templateCsv() {
  return [
    '账号,姓名,角色,密码,部门,邮箱,学号',
    'stu1001,张三,学生,Abc@123456,数据警务学院 · 2023 级,stu1001@jy.edu.cn,20231001',
    'T2001,李四,教师,Abc@123456,数据警务学院 · 教研室,T2001@jy.edu.cn,',
    'audit01,王五,管理员,Abc@123456,教务处,audit01@jy.edu.cn,'
  ].join('\n');
}

module.exports = {
  MAX_ROWS, ACCOUNT_RE, EMAIL_RE, REASON_LABEL, ImportError,
  parseInput, parseCsv, plan, apply, templateCsv, fieldOf, roleOf, validateRow
};

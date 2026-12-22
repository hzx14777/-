'use strict';
/**
 * 内部密钥集中加载器（密钥管理方案 v1 · 2026-11-06）
 *
 * 覆盖六要素（对应密钥管理方案）：
 *  - 生成：rotate-key.js / 会话密钥兜底统一 crypto.randomBytes(32).toString('hex')（256-bit）
 *  - 存储：生产优先 YJ_SECRETS_FILE 指向 JSON 文件（POSIX 强制 600）；未设置时回退环境变量
 *  - 分发：仅允许 scp / 运维手工拷贝，严禁聊天工具明文流转（见 gw-integration/README.md 密钥管理章节）
 *  - 轮换：gateway_sign.current + previous 双密钥重叠，重叠期内旧密钥仍可验签（见 rotate-key.js）
 *  - 访问控制：POSIX 校验 mode 的组/其他位必须为 0，否则拒绝加载（strict）/告警（宽松）
 *  - 审计：只输出 sha256 指纹前 12 位与来源，任何代码路径都不得打印密钥明文
 *
 * 文件格式（YJ_SECRETS_FILE 指向的 JSON）：
 * {
 *   "gateway_sign": {
 *     "current":  { "secret": "<64hex>", "since": "2026-11-06T09:00:00+08:00" },
 *     "previous": { "secret": "<64hex>", "since": "...", "retiredAt": "..." }   // 轮换期间才存在
 *   },
 *   "l2_app": { "key": "jy-exam-svc", "secret": "<64hex>" },
 *   "session": "<可选，≥32 字符；不填则沿用 data/.session-secret 机制>"
 * }
 *
 * 取值优先级（每类密钥独立判断）：
 *   网关签名：YJ_SECRETS_FILE.gateway_sign → env YJ_GATEWAY_SIGN_SECRET →（无）
 *   L2 出站：YJ_SECRETS_FILE.l2_app        → env YJ_GATEWAY_APP_SECRET →（无）
 *   会话：   env YJ_SESSION_SECRET → YJ_SECRETS_FILE.session → data/.session-secret → 随机生成
 */
const fs = require('node:fs');
const crypto = require('node:crypto');

const MIN_KEY_LEN = 32;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** sha256 指纹前 12 位：足够比对「是不是同一把」，无法还原明文 */
function digest(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 12);
}

function keyStrengthIssue(value, label) {
  const s = String(value || '');
  if (!s) return `${label} 缺失`;
  if (s.length < MIN_KEY_LEN) return `${label} 长度不足（${s.length} < ${MIN_KEY_LEN}）`;
  if (!HEX64_RE.test(s)) return `${label} 不是 64 位小写十六进制（密钥强度存疑，建议 rotate-key.js 重新生成）`;
  return '';
}

/** POSIX 权限校验：组/其他位必须为 0；Windows（win32）无 POSIX mode 语义，降级为告警 */
function checkPerms(file) {
  try {
    const st = fs.statSync(file);
    if (process.platform === 'win32') {
      return { ok: true, mode: st.mode & 0o777, posix: false, warning: 'Windows 平台无 POSIX 权限语义，请确保文件位于受限目录且不入代码库' };
    }
    const groupOther = st.mode & 0o077;
    if (groupOther !== 0) {
      return { ok: false, mode: st.mode & 0o777, posix: true, warning: `权限 ${(st.mode & 0o777).toString(8)} 过宽（要求 600），已拒绝加载` };
    }
    return { ok: true, mode: st.mode & 0o777, posix: true, warning: '' };
  } catch (e) {
    return { ok: false, mode: 0, posix: process.platform !== 'win32', warning: `stat 失败：${e.message}` };
  }
}

function parseGatewaySign(node, issues, warnings) {
  const out = { signSecret: '', signSecretPrevious: '', since: '', previousSince: '', retiredAt: '' };
  if (!node || typeof node !== 'object') {
    issues.push('gateway_sign 节缺失或非法');
    return out;
  }
  const cur = node.current && node.current.secret;
  const prev = node.previous && node.previous.secret;
  let issue = keyStrengthIssue(cur, 'gateway_sign.current.secret');
  if (issue) issues.push(issue);
  else {
    out.signSecret = cur;
    out.since = String(node.current.since || '');
  }
  if (prev) {
    issue = keyStrengthIssue(prev, 'gateway_sign.previous.secret');
    if (issue) warnings.push(`轮换重叠密钥被忽略：${issue}`);
    else {
      out.signSecretPrevious = prev;
      out.previousSince = String(node.previous.since || '');
      out.retiredAt = String(node.previous.retiredAt || '');
      if (!out.retiredAt) warnings.push('previous 密钥缺少 retiredAt，无法审计轮换窗口起点');
    }
  }
  if (prev && prev === cur) warnings.push('current 与 previous 为同一把密钥：重叠无意义，建议完成轮换后清空 previous');
  return out;
}

function parseL2(node, issues) {
  const out = { key: '', secret: '' };
  if (!node || typeof node !== 'object') {
    issues.push('l2_app 节缺失或非法');
    return out;
  }
  out.key = String(node.key || '');
  const issue = keyStrengthIssue(node.secret, 'l2_app.secret');
  if (issue) issues.push(issue);
  else out.secret = node.secret;
  return out;
}

/**
 * 加载内部密钥。永远不抛异常、不打印明文；致命问题进 issues，非致命进 warnings。
 * @param {{file?:string, env?:NodeJS.ProcessEnv}} opts
 */
function load(opts = {}) {
  const env = opts.env || process.env;
  const file = String(opts.file || env.YJ_SECRETS_FILE || '').trim();
  const result = {
    ok: true, source: 'env', file: '', fileMode: 0, permsOk: true,
    gateway: { signSecret: '', signSecretPrevious: '', since: '', previousSince: '', retiredAt: '', digest: '', previousDigest: '' },
    /* 自学平台对端层四行签名密钥（learning_peer）：与 gateway_sign / l2_app 各自独立，禁止复用 */
    learningPeer: { signSecret: '', signSecretPrevious: '', since: '', previousSince: '', retiredAt: '', digest: '', previousDigest: '' },
    l2: { key: '', secret: '', digest: '' },
    /* DeepSeek 智能体（可选）：YJ_SECRETS_FILE 的 deepseek 节 { apiKey, baseUrl?, model? } */
    deepseek: { apiKey: '', baseUrl: '', model: '' },
    session: '',
    issues: [], warnings: []
  };

  if (file) {
    result.file = file;
    const perm = checkPerms(file);
    result.fileMode = perm.mode;
    result.permsOk = perm.ok;
    if (perm.warning) result.warnings.push(`YJ_SECRETS_FILE 权限：${perm.warning}`);
    let doc = null;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      result.issues.push(`YJ_SECRETS_FILE 解析失败：${e.message}`);
      doc = null;
    }
    if (doc) {
      if (!perm.ok && process.platform !== 'win32') {
        /* 权限过宽时明确拒绝使用文件内容，防止密钥在弱权限文件中长期暴露 */
        result.issues.push('密钥文件权限不合规，文件内容未被采用（chmod 600 后重启生效）');
      } else {
        result.source = 'file';
        Object.assign(result.gateway, parseGatewaySign(doc.gateway_sign, result.issues, result.warnings));
        /* 对端层密钥节（可选）：格式与 gateway_sign 一致，支持 current/previous 双密钥重叠 */
        if (doc.learning_peer) {
          const lpIssues = [];
          const lpWarnings = [];
          Object.assign(result.learningPeer, parseGatewaySign(doc.learning_peer, lpIssues, lpWarnings));
          lpIssues.forEach((x) => result.warnings.push(`learning_peer 节：${x}`));
          lpWarnings.forEach((x) => result.warnings.push(`learning_peer 节：${x}`));
        }
        Object.assign(result.l2, parseL2(doc.l2_app, result.issues));
        if (doc.session) {
          const issue = keyStrengthIssue(doc.session, 'session');
          if (issue) result.warnings.push(`secrets 文件 session 被忽略：${issue}`);
          else result.session = doc.session;
        }
        /* DeepSeek 智能体密钥（可选）：仅校验字段类型，格式由 ai-agent/config.js 读取 */
        if (doc.deepseek && typeof doc.deepseek === 'object') {
          result.deepseek.apiKey = String(doc.deepseek.apiKey || '').trim();
          result.deepseek.baseUrl = String(doc.deepseek.baseUrl || '').trim();
          result.deepseek.model = String(doc.deepseek.model || '').trim();
        }
      }
    }
  }

  /* 环境变量兜底（未配置文件或文件不含对应节时逐项回退，保证向后兼容） */
  if (!result.gateway.signSecret && env.YJ_GATEWAY_SIGN_SECRET) {
    result.gateway.signSecret = env.YJ_GATEWAY_SIGN_SECRET;
    result.gateway.since = '';
    result.warnings.push('网关签名密钥来自环境变量（未使用 YJ_SECRETS_FILE），建议迁移到密钥文件');
  }
  if (!result.l2.secret && env.YJ_GATEWAY_APP_SECRET) {
    result.l2.secret = env.YJ_GATEWAY_APP_SECRET;
    result.l2.key = result.l2.key || env.YJ_GATEWAY_APP_KEY || '';
    result.warnings.push('L2 AppSecret 来自环境变量（未使用 YJ_SECRETS_FILE），建议迁移到密钥文件');
  }

  result.gateway.digest = result.gateway.signSecret ? digest(result.gateway.signSecret) : '';
  result.gateway.previousDigest = result.gateway.signSecretPrevious ? digest(result.gateway.signSecretPrevious) : '';
  /* 对端层密钥：密钥文件优先，env 兜底（与 server.js 的取值顺序保持一致） */
  if (!result.learningPeer.signSecret && env.YJ_LEARNING_PEER_SIGN_SECRET) {
    result.learningPeer.signSecret = env.YJ_LEARNING_PEER_SIGN_SECRET;
    result.learningPeer.since = '';
  }
  result.learningPeer.digest = result.learningPeer.signSecret ? digest(result.learningPeer.signSecret) : '';
  result.learningPeer.previousDigest = result.learningPeer.signSecretPrevious ? digest(result.learningPeer.signSecretPrevious) : '';
  result.l2.digest = result.l2.secret ? digest(result.l2.secret) : '';
  result.ok = result.issues.length === 0;
  return result;
}

/** 生成一把新的 256-bit hex 密钥（轮换/初始化统一入口） */
function newSecret() {
  return crypto.randomBytes(32).toString('hex');
}

module.exports = { load, digest, newSecret, keyStrengthIssue, checkPerms };

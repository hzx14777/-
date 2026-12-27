/**
 * 警院智慧考试平台 · 需求适配服务（BFF）
 * 在砚考 exam-platform 之上补齐 SRS 规定的判定规则：双达标、人机共判、准入资格、AI 命题任务
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const seed = require('./seed');
const learning = require('./learning');
const training = require('./training');
/* 跨子系统统一对接层：论坛 / 自学 / 实训 / 成果展示四平台的契约路由与出站客户端 */
const interop = require('./interop');
/* 自学平台「对端通道」（契约 learning-progress/1.0）：I-01~I-08 出站客户端 +
   I-05 事件接收（验签/幂等/投影）+ 开考准入门 + 每日对账，见 peer-learning.js 头部说明 */
const peerLearning = require('./peer-learning');
/* 三平台对端通道（契约 three-platform/1.0）：自学→考试→实训的资格链，
   见《考试平台（exam）三平台对接任务清单》模块 A~I 与 peer-three.js 头部说明 */
const peerThree = require('./peer-three');
/* 学习进度只读（准入联调 §M3）：对端按学员读一次，补齐「只有写入没有读出」的缺口 */
const progressRead = require('./progress-read');
const taskGen = require('./taskgen');
/* 统一 API 网关协议适配层：七可信头 + X-Internal-Sign 验签、L2 出站签名、错误码双层映射
   依据《警院WeChat五平台_统一API网关部署报告》+ verify_gateway.py + 接入说明 §5.5/§6.5/§8.5 */
const gw = require('./gateway-adapter');
const scores = require('./scores');
/* 账号批量导入：CSV/JSON 解析、逐行校验、文件内 + 库内去重、skip/update 两种冲突策略 */
const accountsImport = require('./accounts-import');
const { gradeAttempt, summarizeAttempt, gradeQuestion, similarity, selfCheck, round1, uid, seededShuffle } = require('./engine');
const { verifyPassword, hashPassword, randomPassword, checkPassword, HASH_INFO } = require('./auth');
/* 登录增强：预置凭据（口令不出服务端）与谷歌账号登录（OAuth 2.0 + PKCE） */
const quickLogin = require('./quick-login');
const googleAuth = require('./google-auth');
/* 论坛注册账号首次登录自动建档（方案 B）：本地无账号时向统一登录服务核验并开户 */
const { createJitProvisioner } = require('./jit-provision');
/* 内部密钥集中加载（密钥管理方案 v1）：YJ_SECRETS_FILE(600) 优先，环境变量兜底；
   轮换期间 current + previous 双密钥重叠。任何日志只输出 sha256 指纹，绝不回显明文。 */
const secretsMgr = require('./secrets');
/* 学生答案上传前的防篡改校验：拒绝客户端提交本地分数/报告/通过结论等字段 */
const { findClientScoreFields } = require('./score-guard');
const { createV2Domain } = require('./v2-mobile-domain');
/* 三端实时数据同步中心（SSE 长连接广播：学生/教师/管理员任一写入 → 服务端处理 → 实时推送到对应端） */
const { createSyncHub } = require('./sync-hub');
/* 考试防作弊 · 页面切换检测状态机（方案 A：客户端采集 + 服务端权威判定 + 心跳兜底） */
const { createProctoring } = require('./proctoring');
/* 学生端考试 · 异常作答监测服务（数据埋点 + 服务端规则校验 + 教师端通知转发） */
const { createAnswerMonitor } = require('./answer-monitor');
/* 主观题 AI 评分：复用教师端 AI 的 DeepSeek 配置与客户端，独立队列/状态机 */
const aiConfigLoader = require('./ai-agent/config');
const deepseekClient = require('./ai-agent/deepseek-client');
const {
  createAiGrader,
  STATUS: AI_GRADING_STATUS,
  parseGradeApiRequest,
  gradeQuestionWithAI,
  scorePointsOf,
  normalizeWeights,
  blankAnswerGrade,
  gradeApiErrorInfo,
  API_FAILURE_MESSAGES
} = require('./ai-grader');
const SEC = secretsMgr.load({ file: process.env.YJ_SECRETS_FILE, env: process.env });
const AI_GRADING_ENABLED = String(process.env.YJ_AI_GRADING_ENABLED === undefined ? '1' : process.env.YJ_AI_GRADING_ENABLED) !== '0';
/* 评分专用覆写：默认沿用教师端 AI 的 DeepSeek 配置，可用 YJ_AI_GRADING_* 独立指定模型/密钥/温度 */
const AI_GRADING_BASE_CONFIG = aiConfigLoader.loadConfig({
  env: process.env,
  secrets: SEC,
  /* 与教师端 AI 助手共用 config/deepseek.json（可用 YJ_DEEPSEEK_CONFIG 覆盖） */
  localFile: aiConfigLoader.resolveLocalConfigFile(process.env)
});
const AI_GRADING_CONFIG = (() => {
  const base = AI_GRADING_BASE_CONFIG;
  const rawTemp = process.env.YJ_AI_GRADING_TEMPERATURE;
  const temp = rawTemp !== undefined && rawTemp !== '' && Number.isFinite(Number(rawTemp))
    ? Math.min(1, Math.max(0, Number(rawTemp)))
    : base.temperature;
  return {
    ...base,
    apiKey: String(process.env.YJ_AI_GRADING_API_KEY || base.apiKey || '').trim(),
    baseUrl: String(process.env.YJ_AI_GRADING_BASE_URL || base.baseUrl || 'https://api.deepseek.com')
      .trim()
      .replace(/\/+$/, ''),
    model: String(process.env.YJ_AI_GRADING_MODEL || base.model || 'deepseek-chat').trim(),
    temperature: temp,
    /* 默认启用 DeepSeek JSON Output；若切换到不支持的兼容服务可设 YJ_AI_GRADING_JSON_MODE=0 关闭 */
    jsonMode: String(process.env.YJ_AI_GRADING_JSON_MODE === undefined ? '1' : process.env.YJ_AI_GRADING_JSON_MODE) !== '0'
  };
})();

const PORT = Number(process.env.YJ_PORT || 80);
const HOST = process.env.YJ_HOST || '0.0.0.0';
const STARTED_AT = new Date().toISOString();
/* 支持独立数据目录：联调 / 验收可起隔离实例，不碰演示库（不设置时沿用 data/） */
const DATA_DIR = process.env.YJ_DATA_DIR ? path.resolve(process.env.YJ_DATA_DIR) : path.join(__dirname, 'data');
/* 三端实时同步中心：先于 v2 域创建，供 v2 接口与主服务各写入点共用同一事件序号与在线连接表 */
const syncHub = createSyncHub({ dataDir: DATA_DIR });
/* corsHeaders 供 v2 域模块给 SSE 响应补 CORS 头（函数声明提升，真正调用发生在请求期；App 壳跨域流式必需） */
const v2Domain = createV2Domain({ dataDir: DATA_DIR, secrets: SEC, corsHeaders, syncHub });
/* 前端生产产物（vite build 输出），由本服务同源托管，避免依赖 vite dev server */
const DIST = process.env.YJ_DIST || path.join(__dirname, '..', 'exam-front-react', 'dist');
const DB_FILE = path.join(DATA_DIR, 'db.json');

/*
 * §14：密钥不得硬编码在代码里。取值顺序：环境变量 YJ_SESSION_SECRET → data/.session-secret
 * （首次启动随机生成并落盘，重启后会话仍有效；该文件已加入 .gitignore）。
 */
const SECRET = (() => {
  if (process.env.YJ_SESSION_SECRET) return process.env.YJ_SESSION_SECRET;
  /* 密钥文件显式提供时优先（便于统一轮换），其次沿用 data/.session-secret 自动生成机制 */
  if (SEC.session) return SEC.session;
  const f = path.join(DATA_DIR, '.session-secret');
  try {
    if (fs.existsSync(f)) {
      const s = fs.readFileSync(f, 'utf8').trim();
      if (s) return s;
    }
  } catch (e) { /* 读取失败则重新生成 */ }
  const s = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(f, s, { mode: 0o600 });
  } catch (e) { /* 落盘失败时仅本次进程有效 */ }
  return s;
})();

/* ---------------- 五平台约束：运行配置（§14，禁止在业务代码写死服务地址） ---------------- */
const CONFIG = (() => {
  const c = {
    appCode: process.env.YJ_APP_CODE || 'exam',
    sourcePlatform: 'exam',
    /* 安全加固（2026-12-15）：不再提供公开的默认平台密钥（原 yj-demo-platform-key）。
       未显式配置 YJ_PLATFORM_KEY / config.json platformKey 时，平台密钥直连通道整体关闭（fail-closed）。 */
    platformKey: process.env.YJ_PLATFORM_KEY || '',
    sso: {
      mode: process.env.YJ_SSO_MODE || 'mock', // mock = 本服务内置联调认证中心；real = 论坛统一认证
      baseUrl: process.env.YJ_SSO_BASE_URL || `http://127.0.0.1:${process.env.YJ_PORT || 80}/sso`,
      clientId: process.env.YJ_SSO_CLIENT_ID || 'exam-platform-client',
      clientSecret: process.env.YJ_SSO_CLIENT_SECRET || 'exam-platform-secret',
      /* §7.4 回调地址白名单：默认只允许本平台回调路径，跨域部署时用 YJ_SSO_REDIRECT_HOSTS 追加主机 */
      redirectPath: process.env.YJ_SSO_REDIRECT_PATH || '/yj/sso/callback',
      redirectHosts: (process.env.YJ_SSO_REDIRECT_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean),
      /* P1-10 App 回跳白名单（自定义 scheme）：App 形态授权后由系统浏览器跳回壳内，逐字符匹配 */
      appRedirects: (process.env.YJ_SSO_APP_REDIRECTS || 'cn.edu.jy.exam://sso/callback')
        .split(',').map((x) => x.trim()).filter(Boolean),
      /* 对外基址（M1）：授权入口必须是绝对地址。留空则按请求 Host 拼，跨机/经网关部署时必须显式指定 */
      publicBase: process.env.YJ_SSO_PUBLIC_BASE || process.env.YJ_PUBLIC_BASE || ''
    },
    /*
     * 论坛注册账号「首次登录自动建档」（JIT，方案 B，实现见 jit-provision.js）
     * 作用：mock 模式下账号只来自本地 db.json，论坛新注册用户无同步通道 → 登录必 401。
     * 开启后，本地查不到账号时用同一份凭据向统一登录服务核验，通过即按论坛 uid 建档。
     * 关闭方式：YJ_JIT_ENABLED=0（代码回滚之外的一键开关）。
     */
    jit: {
      enabled: process.env.YJ_JIT_ENABLED !== '0',
      /* 直连本机统一登录服务，绕开 nginx：避免依赖 80 端口与反向代理配置 */
      base: process.env.YJ_JIT_IDENTITY_BASE || 'http://127.0.0.1:9100/sso',
      /* 身份源即论坛；改为 exam 需网关侧按考试平台 AppKey 放行 */
      platform: process.env.YJ_JIT_PLATFORM || 'forum',
      timeoutMs: Number(process.env.YJ_JIT_TIMEOUT_MS || 4000),
      /* 自助注册者在论坛为普通用户；管理员角色需显式放行，防止注册即提权 */
      allowAdmin: process.env.YJ_JIT_ALLOW_ADMIN === '1',
      maxPerIp: Number(process.env.YJ_JIT_MAX_PER_IP || 6),
      maxPerAccount: Number(process.env.YJ_JIT_MAX_PER_ACCOUNT || 3),
      maxPerHour: Number(process.env.YJ_JIT_MAX_PER_HOUR || 60),
      windowMs: Number(process.env.YJ_JIT_WINDOW_MS || 600000)
    },
    /*
     * 谷歌账号登录（可选通道，详见 docs/登录增强-预置凭据与谷歌登录.md）
     * clientId / clientSecret 由 Google Cloud Console 的「OAuth 2.0 客户端 ID（Web 应用）」签发，
     * 两者缺一即视为未开通：前端按钮不跳转，只展示配置指引。
     * redirectUri 必须与 Console 里登记的回调地址逐字符一致，否则 Google 直接返回 redirect_uri_mismatch。
     */
    google: {
      enabled: process.env.YJ_GOOGLE_ENABLED !== '0',
      clientId: process.env.YJ_GOOGLE_CLIENT_ID || '',
      clientSecret: process.env.YJ_GOOGLE_CLIENT_SECRET || '',
      /* 留空则按当前请求主机拼成 {scheme}://{host}/sso/google/callback */
      redirectUri: process.env.YJ_GOOGLE_REDIRECT_URI || '',
      scopes: process.env.YJ_GOOGLE_SCOPES || 'openid email profile',
      /* 仅允许指定 Workspace 域（hd 声明）登录，例如 police-academy.edu.cn */
      hostedDomain: process.env.YJ_GOOGLE_HOSTED_DOMAIN || '',
      /* 邮箱域名白名单；留空且 autoProvision=false 时只认显示映射表 */
      allowDomains: (process.env.YJ_GOOGLE_ALLOW_DOMAINS || '').split(',').map((x) => x.trim()).filter(Boolean),
      /* 谷歌身份首次登录时自动开户（角色取 defaultRole，权限点按角色表下发） */
      autoProvision: process.env.YJ_GOOGLE_AUTO_PROVISION === '1',
      defaultRole: process.env.YJ_GOOGLE_DEFAULT_ROLE || 'student',
      /* 显式绑定：{"someone@gmail.com":"auditor"}，优先于域名策略 */
      emailMap: {},
      issuer: process.env.YJ_GOOGLE_ISSUER || '',
      /* 自建/代理 IdP 时可覆盖端点；生产留空走谷歌官方地址 */
      authEndpoint: process.env.YJ_GOOGLE_AUTH_ENDPOINT || '',
      tokenEndpoint: process.env.YJ_GOOGLE_TOKEN_ENDPOINT || '',
      jwksUri: process.env.YJ_GOOGLE_JWKS_URI || '',
      /* 未配置 HTTPS 的联调环境可临时关闭，生产禁止 */
      verifySignature: process.env.YJ_GOOGLE_VERIFY_SIGNATURE !== '0'
    },
    event: {
      baseUrl: process.env.YJ_EVENT_BASE_URL || '',
      ingestPath: process.env.YJ_EVENT_INGEST_PATH || '/api/v1/events'
    },
    file: { baseUrl: process.env.YJ_FILE_BASE_URL || '' },
    /*
     * 五平台统一 API 网关（部署报告 §3/§4 + 接入说明 §2.4/§5.5/§8.5）：
     *   入站 —— 业务侧只认网关注入的七个可信头，且必须校验 X-Internal-Sign；
     *   出站 —— 跨平台调用一律经网关公网入口，按 L2（AppKey + HMAC-SHA256）签名。
     * 密钥全部走环境变量 / config.json / systemd EnvironmentFile，禁止写死在代码里。
     */
    gateway: {
      platformCode: process.env.YJ_GATEWAY_PLATFORM_CODE || 'exam',
      /* 直连联调用的平台密钥：与网关注入头并列的第二条可信通道（gateway-adapter 分支①）。
         缺此字段时 verifyGatewayRequest 无法识别 X-Platform-Key，服务态接口只能经网关调用。
         安全加固：默认空串（不再内置公开默认值），未配置即拒绝平台密钥直连。 */
      platformKey: process.env.YJ_PLATFORM_KEY || '',
      /* 网关公网入口（部署报告：http://8.138.246.181）；为空时所有出站调用直接拒绝，不外发 */
      publicBase: process.env.YJ_GATEWAY_PUBLIC_BASE || '',
      /* 严格模式：=1 时所有 /api/v1/exam/* 请求必须携带有效内部签名，禁止直连。
         本机联调默认关闭，启动时打印醒目告警；测试/生产必须显式置 1（§5.5） */
      verifySign: process.env.YJ_GATEWAY_VERIFY_SIGN === '1',
      /* exam 平台独立的内部签名密钥（来源：YJ_SECRETS_FILE → 环境变量）；
         signSecretPrevious 为轮换重叠期旧密钥，仅验签用、永不用于计算新签名 */
      signSecret: SEC.gateway.signSecret || process.env.YJ_GATEWAY_SIGN_SECRET || '',
      signSecretPrevious: SEC.gateway.signSecretPrevious || '',
      signSkewSec: Number(process.env.YJ_GATEWAY_SIGN_SKEW_SEC || 300),
      /* 联调兜底：若网关侧七字段顺序不同，改此配置即可，无需改代码 */
      signFields: (process.env.YJ_GATEWAY_SIGN_FIELDS || '').split(',').map((s) => s.trim()).filter(Boolean),
      /* 来源网段白名单（与签名双重判断）；为空表示由安全组/回环监听保证 */
      trustedProxies: (process.env.YJ_GATEWAY_TRUSTED_PROXIES || '').split(',').map((s) => s.trim()).filter(Boolean),
      /* L2 出站凭证：网关预置的 AppKey（部署报告：jy-exam-svc），与内部签名密钥不复用 */
      appKey: SEC.l2.key || process.env.YJ_GATEWAY_APP_KEY || 'jy-exam-svc',
      appSecret: SEC.l2.secret || process.env.YJ_GATEWAY_APP_SECRET || '',
      connectTimeoutMs: Number(process.env.YJ_GATEWAY_CONNECT_TIMEOUT_MS || 1000),
      totalTimeoutMs: Number(process.env.YJ_GATEWAY_TOTAL_TIMEOUT_MS || 2000)
    },
    /* 学习平台（selfstudy）对接：来源平台标识，写入学习进度与内容的 sourcePlatform */
    learning: {
      sourcePlatform: process.env.YJ_LEARNING_SOURCE || 'selfstudy'
    },
    /*
     * 自学平台「对端通道」（契约 learning-progress/1.0，见《考试平台与自学平台对接技术文档》I-01~I-08）：
     *   enabled  —— 是否接入对端通道；未接入时开考判定只用本地章节解锁逻辑（演示环境默认行为）
     *   mode     —— off 关闭 / advisory 回源失败放行（灰度）/ enforce 回源失败即拒绝
     *   signMode —— auto 强制四行签名；none 联调免签（对端切 auto 后，无签调用一律 401）
     *   secret   —— 对端对等密钥（线下交换）。四把密钥互不复用：网关内部签名 / L2 AppSecret /
     *               对端层密钥 / 事件总线平台密钥。
     */
    learningPeer: {
      enabled: process.env.YJ_LEARNING_PEER_ENABLED === '1',
      mode: process.env.YJ_LEARNING_PEER_MODE || 'advisory',
      appCode: process.env.YJ_LEARNING_PEER_APP_CODE || 'exam',
      prefix: process.env.YJ_LEARNING_PEER_PREFIX || '/api/v1/learning/internal',
      /* 登记给自学平台的接收路径（I-05），必须与握手自检返回的 peers.exam.push_path 一致 */
      eventPath: process.env.YJ_LEARNING_EVENT_PATH || '/api/v1/exam/internal/events/learning',
      /* B1（修改方案 V1.0 §2）：自学平台指定的正式推送路径，与旧 eventPath 并存，两条都收 */
      b1Path: process.env.YJ_LEARNING_B1_PATH || '/api/v1/exam/internal/learning/progress',
      /* B6 推荐策略：经网关时由网关完成 L2 与七可信头验签，业务侧只校验来源、不重复验四段签名；
         仅在 strict 验签开启且命中 B1 路径时生效，直连联调仍走原四段验签 */
      trustGateway: process.env.YJ_LEARNING_PEER_TRUST_GATEWAY === '1',
      signMode: process.env.YJ_LEARNING_PEER_SIGN_MODE || 'auto',
      signSecret: SEC.learningPeer.signSecret || process.env.YJ_LEARNING_PEER_SIGN_SECRET || '',
      signSecretPrevious: SEC.learningPeer.signSecretPrevious || '',
      signSkewSec: Number(process.env.YJ_LEARNING_PEER_SKEW_SEC || 300),
      connectTimeoutMs: Number(process.env.YJ_LEARNING_PEER_CONNECT_TIMEOUT_MS || 1000),
      totalTimeoutMs: Number(process.env.YJ_LEARNING_PEER_TIMEOUT_MS || 2000),
      /* 仅用于「回源超时 + 本地投影兜底」的阈值，正常判定一律用响应里的 unlockThreshold */
      defaultThreshold: Number(process.env.YJ_LEARNING_UNLOCK_THRESHOLD || 80),
      /* 默认经网关（文档 §3.1）；本地联调可置 YJ_LEARNING_PEER_DIRECT=1 直连 mock 对端 */
      useGateway: process.env.YJ_LEARNING_PEER_DIRECT !== '1',
      directBase: process.env.YJ_LEARNING_PEER_BASE || '',
      appKey: process.env.YJ_LEARNING_PEER_APP_KEY || '',
      appSecret: process.env.YJ_LEARNING_PEER_APP_SECRET || '',
      autoReceipt: process.env.YJ_LEARNING_PEER_AUTO_RECEIPT !== '0',
      reconcileEnabled: process.env.YJ_LEARNING_RECONCILE !== '0',
      reconcileAt: process.env.YJ_LEARNING_RECONCILE_AT || '03:47'
    },
    /*
     * 三平台对端通道（契约 three-platform/1.0，见《三平台对接方案 V2.0》）：
     *   自学平台（learning）—— 学习进度权威，exam 只读消费：开考闸门回源 80% 判定
     *   实训平台（training）—— 实训任务与准入权威，exam 推送成绩（exam.result.published）
     * 每条通道一把密钥（learning↔exam、training↔exam 各一把），环境变量注入、不入库不写日志。
     * 三把密钥互不复用：网关内部签名密钥 / L2 AppSecret / 对端通道密钥（技术债 R-8 的教训）。
     */
    threePlatform: {
      enabled: process.env.YJ_THREE_ENABLED === '1',
      appCode: 'exam',
      contractVersion: 'three-platform/1.0',
      /* auto=强制四段签名（生产）；none=联调免签，切换须三方同一时刻，建议单通道灰度（B4） */
      signMode: process.env.YJ_THREE_SIGN_MODE || 'auto',
      signSkewSec: Number(process.env.YJ_THREE_SKEW_SEC || 300),
      /* B5：回源身份口径 login=登录态 uid/studentNo（推荐），local=本地 me.id（灰度回退） */
      identityMode: process.env.YJ_THREE_IDENTITY_MODE || 'login',
      /* 回源超时必须短于网关总超时，否则降级逻辑来不及生效（D2）；B2 §3.4 定为 2s，重试沿用 D1 不重试口径 */
      gateTimeoutMs: Number(process.env.YJ_THREE_GATE_TIMEOUT_MS || 2000),
      pushTimeoutMs: Number(process.env.YJ_THREE_PUSH_TIMEOUT_MS || 5000),
      /* 本地阈值只用于兜底展示，判定一律以 learning 响应里的 unlockThreshold 为准（A4） */
      localThreshold: Number(process.env.YJ_THREE_LOCAL_THRESHOLD || 80),
      /* 前端「回自学平台」跳转地址（D4），留空则前端不显示跳转 */
      learningUrl: process.env.YJ_LEARNING_HOME_URL || '',
      /* 存量数据课程号映射：exam.courseId → 学习平台课程号，形如 "c_py:2,c_dp:3"（I5 要求路径纯数字）。
         课程主数据上写了 learningCourseId 时以主数据为准，此配置只作为免改库的兜底。 */
      courseMap: (process.env.YJ_THREE_COURSE_MAP || '').split(',')
        .map((kv) => kv.split(':').map((x) => String(x || '').trim()))
        .filter(([k, v]) => k && /^\d+$/.test(v))
        .reduce((acc, [k, v]) => { acc[k] = Number(v); return acc; }, {}),
      outboxIntervalMs: Number(process.env.YJ_THREE_OUTBOX_INTERVAL_MS || 5000),
      outboxBatch: Number(process.env.YJ_THREE_OUTBOX_BATCH || 10),
      maxAttempts: Number(process.env.YJ_THREE_MAX_ATTEMPTS || 6),
      backoffMs: (process.env.YJ_THREE_BACKOFF_MS || '1000,5000,30000,120000,600000,3600000')
        .split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0),
      reconcileAt: process.env.YJ_THREE_RECONCILE_AT || '03:47',
      channels: {
        learning: {
          code: 'learning',
          enabled: process.env.YJ_THREE_LEARNING_ENABLED !== '0',
          baseUri: process.env.YJ_THREE_LEARNING_BASE || '',
          secret: process.env.YJ_THREE_LEARNING_SECRET || '',
          secretPrevious: process.env.YJ_THREE_LEARNING_SECRET_PREV || ''
        },
        training: {
          code: 'training',
          enabled: process.env.YJ_THREE_TRAINING_ENABLED !== '0',
          baseUri: process.env.YJ_THREE_TRAINING_BASE || '',
          secret: process.env.YJ_THREE_TRAINING_SECRET || '',
          secretPrevious: process.env.YJ_THREE_TRAINING_SECRET_PREV || ''
        }
      }
    },
    /*
     * 实训平台（training）对接（预留，详见 docs/training-integration.md）：
     * 入站：实训平台经网关查询成绩单 / 回执 / 上报实训成绩；
     * 出站：本平台把已发布成绩推送到实训平台，未配置地址时只留痕不投递（status=skipped）。
     * 所有地址、密钥一律走环境变量或 config.json，禁止写死在业务代码里（§14）。
     */
    training: {
      enabled: process.env.YJ_TRAINING_ENABLED === '1',
      platformCode: process.env.YJ_TRAINING_PLATFORM_CODE || 'training',
      baseUrl: process.env.YJ_TRAINING_BASE_URL || '',
      scorePushPath: process.env.YJ_TRAINING_SCORE_PUSH_PATH || '/api/v1/integration/exam/scores/push',
      /* 出站签名算法：hmac-sha256-v1（直连占位，五要素）| none（仅平台密钥）；经网关时固定走双层签名 */
      signScheme: process.env.YJ_TRAINING_SIGN_SCHEME || 'hmac-sha256-v1',
      signSecret: process.env.YJ_TRAINING_SIGN_SECRET || '',
      /* 出站调用凭证：仅当对方网关用 AppKey 校验时配置，留空则不发送 X-Platform-Key */
      appKey: process.env.YJ_TRAINING_APP_KEY || '',
      /*
       * 经统一网关投递（生产推荐）：开启后
       *   · 目标地址 = CONFIG.gateway.publicBase + gatewayPath（baseUrl 仅作直连/兜底）
       *   · 鉴权 = 网关 L2 七行签名（appKey/appSecret）+ 对端层四行签名（X-Peer-Sign，signSecret）
       *   · 不再使用五要素占位签名；对端先验网关签名再验平台签名，双层缺一即拒绝
       */
      useGateway: process.env.YJ_TRAINING_USE_GATEWAY === '1',
      gatewayPath: process.env.YJ_TRAINING_GATEWAY_PATH || '/api/v1/training/internal/exam/scores/push',
      /* 网关 L2 AppSecret：留空则沿用 CONFIG.gateway.appSecret（同一调用方身份 jy-exam-svc） */
      appSecret: process.env.YJ_TRAINING_APP_SECRET || '',
      timeoutMs: Number(process.env.YJ_TRAINING_TIMEOUT_MS || 8000),
      /* 入站来源白名单：非空时只接受这些 X-Client-Id（平台密钥直连不受限） */
      allowedClients: (process.env.YJ_TRAINING_ALLOWED_CLIENTS || '').split(',').map((x) => x.trim()).filter(Boolean),
      /* 成绩生效后自动入队并投递（默认关闭，避免演示环境无对端时产生失败流水） */
      autoPush: process.env.YJ_TRAINING_AUTO_PUSH === '1',
      /* 推送失败后的自动重试：同一 pushId 重放，对端按 scoreId 幂等覆盖 */
      retryEnabled: process.env.YJ_TRAINING_RETRY !== '0',
      retryDelaysMs: (process.env.YJ_TRAINING_RETRY_DELAYS || '5000,30000,120000,600000,3600000')
        .split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0),
      maxAttempts: Number(process.env.YJ_TRAINING_MAX_ATTEMPTS || 6),
      /* 对账：比对推送流水与回执，缺哪条补推哪条（只补不改、可重复执行） */
      reconcileEnabled: process.env.YJ_TRAINING_RECONCILE !== '0'
    }
    ,
    /*
     * 考试防作弊 · 页面切换检测（方案 A，见《警院智慧考试平台防作弊页面切换检测方案》）
     * 所有阈值均可配置：YJ_PROCTOR_* 环境变量或 config.json 的 proctor 节。
     * 默认：离开阈值 0 秒，首次离开立即警告、第二次立即判定作弊嫌疑并通知两端；不做时间窗归并/失焦延迟；心跳 10 秒/超时 25 秒。
     */
    proctor: {
      enabled: process.env.YJ_PROCTOR_ENABLED !== '0',
      warnThreshold: Number(process.env.YJ_PROCTOR_WARN_THRESHOLD || 1),
      /* 高频切屏口径「≥3 次」：第 3 次有效离开判定作弊嫌疑并自动交卷（小窗口径独立，仍为第 2 次） */
      cheatThreshold: Number(process.env.YJ_PROCTOR_CHEAT_THRESHOLD || 3),
      /* 达到 cheatThreshold 时立即自动提交试卷并锁定作答；设为 0 可关闭，仅告警不交卷 */
      autoSubmitOnCheat: process.env.YJ_PROCTOR_AUTO_SUBMIT_ON_CHEAT !== '0',
      /* 移动端小窗/悬浮窗单独计数：首次警告、第二次判定作弊并自动交卷（与切屏计数互不混合） */
      smallWindowWarnThreshold: Number(process.env.YJ_PROCTOR_SMALL_WINDOW_WARN_THRESHOLD || 1),
      smallWindowCheatThreshold: Number(process.env.YJ_PROCTOR_SMALL_WINDOW_CHEAT_THRESHOLD || 2),
      /* 默认 0 秒阈值：不设置归并窗口与失焦确认延迟；仅在显式配置时才启用旧行为 */
      mergeWindowMs: Number(process.env.YJ_PROCTOR_MERGE_WINDOW_MS || 0),
      blurConfirmMs: Number(process.env.YJ_PROCTOR_BLUR_CONFIRM_MS || 0),
      heartbeatIntervalMs: Number(process.env.YJ_PROCTOR_HEARTBEAT_INTERVAL_MS || 10000),
      heartbeatTimeoutMs: Number(process.env.YJ_PROCTOR_HEARTBEAT_TIMEOUT_MS || 25000),
      heartbeatSweepMs: Number(process.env.YJ_PROCTOR_HEARTBEAT_SWEEP_MS || 5000),
      rateLimitPerMinute: Number(process.env.YJ_PROCTOR_RATE_LIMIT_PER_MINUTE || 120),
      maxEventsPerRequest: Number(process.env.YJ_PROCTOR_MAX_EVENTS_PER_REQUEST || 200)
    },
    /*
     * 学生端考试 · 异常作答监测（埋点识别 + 服务端校验 + 教师端通知）
     * 阈值均可通过 YJ_ANSWER_* 环境变量或 config.json 的 answerMonitor 节配置；
     * 默认偏保守（连续同选 5 题、同题同一选项停留 120 秒、重复内容最短 3 字、答案不符最短 12 字且无主题词重合）。
     */
    answerMonitor: {
      enabled: process.env.YJ_ANSWER_MONITOR_ENABLED !== '0',
      ruleVersion: process.env.YJ_ANSWER_RULE_VERSION || 'v1',
      sameOptionStreakThreshold: Number(process.env.YJ_ANSWER_SAME_OPTION_STREAK || 5),
      sameOptionDwellMs: Number(process.env.YJ_ANSWER_SAME_OPTION_DWELL_MS || 120000),
      /* 极速交卷阈值（秒）：整卷作答用时低于该值记入异常，默认 120 秒（页面口径「<2分」） */
      fastSubmitSec: Number(process.env.YJ_ANSWER_FAST_SUBMIT_SEC || 120),
      dwellCheckMs: Number(process.env.YJ_ANSWER_DWELL_CHECK_MS || 5000),
      textDebounceMs: Number(process.env.YJ_ANSWER_TEXT_DEBOUNCE_MS || 1500),
      flushIntervalMs: Number(process.env.YJ_ANSWER_FLUSH_INTERVAL_MS || 15000),
      maxBatchSize: Number(process.env.YJ_ANSWER_MAX_BATCH_SIZE || 20),
      repeatMinLength: Number(process.env.YJ_ANSWER_REPEAT_MIN_LENGTH || 3),
      repeatCharRatio: Number(process.env.YJ_ANSWER_REPEAT_CHAR_RATIO || 0.8),
      repeatPatternMinRepeats: Number(process.env.YJ_ANSWER_REPEAT_PATTERN_MIN_REPEATS || 3),
      repeatPatternMaxUnit: Number(process.env.YJ_ANSWER_REPEAT_PATTERN_MAX_UNIT || 6),
      mismatchMinLength: Number(process.env.YJ_ANSWER_MISMATCH_MIN_LENGTH || 12),
      mismatchMinStemTerms: Number(process.env.YJ_ANSWER_MISMATCH_MIN_STEM_TERMS || 2),
      mismatchMaxOverlap: Number(process.env.YJ_ANSWER_MISMATCH_MAX_OVERLAP || 0),
      mismatchCheckOtherQuestions: process.env.YJ_ANSWER_MISMATCH_CHECK_OTHER !== '0',
      rateLimitPerMinute: Number(process.env.YJ_ANSWER_RATE_LIMIT_PER_MINUTE || 120),
      maxEventsPerRequest: Number(process.env.YJ_ANSWER_MAX_EVENTS_PER_REQUEST || 50),
      maxAnomaliesPerAttempt: Number(process.env.YJ_ANSWER_MAX_ANOMALIES_PER_ATTEMPT || 100),
      notifyTeacher: process.env.YJ_ANSWER_NOTIFY_TEACHER !== '0'
    }
  };
  try {
    const f = path.join(__dirname, 'config.json');
    if (fs.existsSync(f)) {
      const o = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (o.appCode) c.appCode = o.appCode;
      if (o.platformKey) c.platformKey = o.platformKey;
      if (o.sso) Object.assign(c.sso, o.sso);
      if (o.google) {
        Object.assign(c.google, o.google);
        if (Array.isArray(o.google.allowDomains)) c.google.allowDomains = o.google.allowDomains;
        if (o.google.emailMap && typeof o.google.emailMap === 'object') c.google.emailMap = o.google.emailMap;
      }
      if (o.event) Object.assign(c.event, o.event);
      if (o.file) Object.assign(c.file, o.file);
      if (o.gateway) {
        /* 网关密钥优先取环境变量 / systemd EnvironmentFile；config.json 里的空串是占位，
           不能把已注入的真实密钥覆盖掉。下划线开头的说明字段一并忽略。 */
        for (const [k, v] of Object.entries(o.gateway)) {
          if (k.startsWith('_') || v === undefined || v === null || v === '') continue;
          c.gateway[k] = v;
        }
      }
      if (o.learning) Object.assign(c.learning, o.learning);
      if (o.training) Object.assign(c.training, o.training);
      if (o.proctor && typeof o.proctor === 'object') {
        for (const [k, v] of Object.entries(o.proctor)) {
          if (k.startsWith('_') || v === undefined || v === null || v === '') continue;
          c.proctor[k] = v;
        }
      }
      if (o.answerMonitor && typeof o.answerMonitor === 'object') {
        for (const [k, v] of Object.entries(o.answerMonitor)) {
          if (k.startsWith('_') || v === undefined || v === null || v === '') continue;
          c.answerMonitor[k] = v;
        }
      }
      /* 三平台通道：密钥同样只认非空值，避免 config.json 里的空格位覆盖环境变量注入的真密钥 */
      if (o.threePlatform) {
        for (const [k, v] of Object.entries(o.threePlatform)) {
          if (k.startsWith('_') || v === undefined || v === null) continue;
          if (k === 'channels' && v && typeof v === 'object') {
            for (const code of Object.keys(c.threePlatform.channels)) {
              const ch = v[code];
              if (!ch) continue;
              for (const [ck, cv] of Object.entries(ch)) {
                if (ck === 'secret' || ck === 'secretPrevious' || ck === 'baseUri') {
                  if (cv) c.threePlatform.channels[code][ck] = cv;
                } else if (cv !== undefined && cv !== null) {
                  c.threePlatform.channels[code][ck] = cv;
                }
              }
            }
            continue;
          }
          if (v === '') continue;
          c.threePlatform[k] = v;
        }
      }
    }
  } catch (e) { /* 配置文件可选 */ }
  return c;
})();

/* 跨子系统对接层初始化：注入运行配置与统一 HTTP 客户端（httpJson 为函数声明，已提升） */
interop.init(CONFIG, httpJson);

/*
 * 自学平台对端通道初始化（I-01~I-08）。
 * 网关 L2 凭据缺省沿用 exam 的 AppKey/AppSecret（同一调用方身份），对端层密钥独立配置。
 */
peerLearning.init(
  Object.assign({}, CONFIG.learningPeer, {
    appKey: CONFIG.learningPeer.appKey || CONFIG.gateway.appKey,
    appSecret: CONFIG.learningPeer.appSecret || CONFIG.gateway.appSecret,
    gatewayBase: CONFIG.gateway.publicBase
  }),
  httpJson,
  { db: () => DB, save: () => save(), audit: (...a) => audit(...a), iso: () => iso(now()), uid, log: (m) => logLine(m), gateway: CONFIG.gateway }
);

/*
 * 三平台对端通道初始化（契约 three-platform/1.0）。
 * 与网关协议完全解耦：对端层四段签名直接在 rawBody 上计算，不经 gateway-adapter 的七行串。
 */
peerThree.init(
  CONFIG.threePlatform,
  httpJson,
  { db: () => DB, save: () => save(), audit: (...a) => audit(...a), iso: () => iso(now()), uid, log: (m) => logLine(m) }
);
/* 学习进度只读：阈值与开考前回源共用同一份配置，避免「展示说 80、判定说 85」的口径撕裂 */
progressRead.init(
  { threshold: CONFIG.threePlatform.localThreshold, courseMap: CONFIG.threePlatform.courseMap },
  { db: () => DB, learning }
);
/* 任务出题与工坊绑定：复用三平台通道做外发（taskgen.bound / paper.exported），复用 AI 命题引擎做生成 */
taskGen.init(
  CONFIG.threePlatform,
  { db: () => DB, save: () => save(), audit: (...a) => audit(...a), iso: () => iso(now()), uid, log: (m) => logLine(m) },
  { peerThree, genCandidates }
);
if (CONFIG.threePlatform.enabled) {
  logLine(`[THREE] 三平台对端通道已启用：契约 ${peerThree.CONTRACT_VERSION}｜鉴权档位 ${CONFIG.threePlatform.signMode}｜`
    + `learning ${CONFIG.threePlatform.channels.learning.baseUri || '(未配置地址)'}｜`
    + `training ${CONFIG.threePlatform.channels.training.baseUri || '(未配置地址)'}`);
  if (CONFIG.threePlatform.signMode === 'none') {
    logLine('[THREE][WARN] 对端通道处于 none（免签）档位，仅允许联调期使用；生产环境必须 YJ_THREE_SIGN_MODE=auto');
  }
  if (!CONFIG.threePlatform.channels.learning.secret || !CONFIG.threePlatform.channels.training.secret) {
    logLine('[THREE][WARN] 存在未配置密钥的通道，该通道入站一律 403 PEER_NOT_OPEN（不跳过验签）');
  }
} else {
  /* 断点 1 的另一半：「考试 → 自学（回源）接口通、业务断」——通道代码在，但开关没开，调用方等于不存在。
   * 启动就把这句话打出来，避免又出现「接口 200、业务没接」的错觉。 */
  logLine('[THREE][WARN] 三平台闸门未启用（YJ_THREE_ENABLED≠1）：开考不校验自学平台学习进度，'
    + '详情页学习进度显示为「未接入」；生产对接须置 1 并配齐通道地址与密钥');
}

/*
 * 论坛账号 JIT 建档器：只在 mock 模式生效。
 * real 模式下登录由认证中心回调 /api/v1/sso/exchange 完成，该路径自身已含建号逻辑，
 * 两条路同时开会产生两套建号规则，故这里显式互斥。
 */
const JIT = CONFIG.jit.enabled && CONFIG.sso.mode === 'mock'
  ? createJitProvisioner(Object.assign({}, CONFIG.jit, { log: (m) => logLine(m) }))
  : null;

/* ---------------- 五平台约束：统一角色权限点（§8.2，资源:动作） ---------------- */
/* 角色权限表已抽到 roles.js，账号创建脚本与服务端共用同一份定义 */
const { ROLE_PERMISSIONS } = require('./roles');

/* §11.3 统一事件名称白名单：本平台只生产/消费清单内的事件，新增事件须先过架构评审 */
const REGISTERED_EVENTS = ['exam.passed', 'exam.failed', 'course.completed'];

/* ---------------- 存储 ---------------- */
/**
 * §7.1 权限以认证中心为准：认证中心下发的 permissions 原样保留，
 * 只有缺失时才按 §8.2 的统一角色表兜底（Mock 认证中心返回的正是同一份映射）。
 *
 * 2026-12-13 调整：改为始终按角色表重算。权限点会随策略变化（阅卷从教师端收回、新增 grading:manage），
 * 而库里存的 permissions 是建号快照，会盖住新规则——出现「管理员缺新权限点进不去、教师留旧权限点仍能进」的反向偏差。
 * 角色表是唯一数据源，存储字段仅作留档，每次启动/登录按角色重算。
 */
function setUserPerms(u) {
  u.roles = [u.role];
  u.permissions = (ROLE_PERMISSIONS[u.role] || ROLE_PERMISSIONS.student).slice();
  return u;
}

/* 统一数据字典（§9.2）：核心对象补齐 id/createdAt/updatedAt/createdBy/updatedBy/status；事件统一信封（§11.3） */
function normalize(db) {
  const t = iso(now());
  const touch = (o) => {
    o.createdAt = o.createdAt || o.startedAt || o.at || t;
    o.updatedAt = o.updatedAt || o.createdAt;
    o.createdBy = o.createdBy || 'system';
    o.updatedBy = o.updatedBy || o.createdBy;
    return o;
  };
  ['courses', 'chapters', 'questions', 'papers', 'exams', 'users', 'attempts', 'admissions', 'jobs', 'audits'].forEach((k) => (db[k] || []).forEach(touch));
  /* 审计主体归一：历史数据的 role='system' 迁到 actorType，role 只保留三个可登录角色 */
  (db.audits || []).forEach((a) => {
    if (!a.actorType) a.actorType = !a.role || a.role === 'system' ? 'system' : 'user';
    if (a.role === 'system') a.role = '';
  });
  /* §11.3：events 表只保留统一事件清单内的名称（exam.passed / exam.failed / course.completed），
     历史遗留的 exam.submitted 等非清单事件在此过滤掉，避免出现在跨平台事件页面 */
  db.events = (db.events || [])
    .map((e) => e.eventType ? e : {
      eventId: e.id || uid('evt'),
      eventType: e.event || '',
      occurredAt: e.at || t,
      sourcePlatform: CONFIG.sourcePlatform,
      operatorId: e.operatorId || '',
      data: e.payload || {}
    })
    .filter((e) => REGISTERED_EVENTS.includes(e.eventType));
  db.inbox = db.inbox || [];
  db.outbox = db.outbox || [];
  db.sessions = db.sessions || [];
  /* 防作弊：每份答卷一条违规汇总记录（页面切换警告/作弊嫌疑、时间线、通知状态、复核信息） */
  db.proctorRecords = Array.isArray(db.proctorRecords) ? db.proctorRecords : [];
  /* 异常作答监测：逐题异常明细（学生/考试/题目/作答时间/答案内容/异常类型/触发规则）与上报批次流水 */
  db.answerAnomalies = Array.isArray(db.answerAnomalies) ? db.answerAnomalies : [];
  db.answerMonitorBatches = Array.isArray(db.answerMonitorBatches) ? db.answerMonitorBatches : [];
  /* 文档库：教师/管理员基于题库勾选生成的试卷与练习 */
  db.documents = db.documents || [];
  /* 学习平台对接：学习内容目录 / 学习内容痕迹 / 学习进度汇总 / 上报批次流水 */
  learning.normalize(db);
  /* 实训平台对接：出站推送流水 / 回执 / 实训侧成绩 */
  training.normalize(db);
  /* 三平台对端通道（three-platform/1.0）：收件箱 / 进度快照 / 任务绑定 / 发件箱 / 告警 */
  ['threeInbox', 'threeProgress', 'threeBindings', 'threeOutbox', 'threeReceipts', 'threeAlerts', 'threeSkips'].forEach((k) => {
    db[k] = Array.isArray(db[k]) ? db[k] : [];
  });
  db.threeSeq = Object.assign({ inbox: 0, outbox: 0 }, db.threeSeq || {});
  /* 兼容历史数据：文档默认待审核，考试默认审核通过（存量考试直接视为已发布） */
  db.documents.forEach((d) => {
    if (!d.reviewStatus) d.reviewStatus = 'pending';
    if (!d.reviewNote) d.reviewNote = '';
  });
  (db.exams || []).forEach((e) => {
    if (!e.reviewStatus) e.reviewStatus = 'approved';
    if (!e.source) e.source = e.documentId ? 'doclib' : 'seed';
  });
  (db.users || []).forEach(setUserPerms);
  return db;
}

function load() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const db = JSON.parse(raw);
    if (db && db.users && db.exams) return normalize(db);
  } catch (e) {
    /* 首次运行 */
  }
  const db = normalize(seed.build());
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  return db;
}
let DB = null;
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(DB_FILE, JSON.stringify(DB, null, 2), () => {});
  }, 300);
}

/* ---------------- 会话 ---------------- */
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url').slice(0, 24);
  return `${body}.${mac}`;
}
/* 定长、定时安全比较，避免通过响应耗时逐字节猜测签名/密钥 */
function timingSafeEqualStr(a, b) {
  const x = Buffer.from(String(a == null ? '' : a), 'utf8');
  const y = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
/* 平台间共享密钥校验：未配置时一律拒绝（避免「空密钥 == 空请求头」被绕过），配置后定时安全比较 */
function platformKeyOk(presented) {
  const expect = String(CONFIG.platformKey || '');
  return !!expect && timingSafeEqualStr(String(presented || ''), expect);
}
function verify(token) {
  if (!token || !token.includes('.')) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [body, mac] = parts;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url').slice(0, 24);
  if (!timingSafeEqualStr(mac, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.exp < Date.now()) return { expired: true };
    return p;
  } catch {
    return null;
  }
}

/* ---------------- 领域工具 ---------------- */
const now = () => new Date();
/**
 * §9.2 统一 ISO 8601 + 时区：对外固定东八区。
 * 不能直接用 getHours() 拼 +08:00 —— 服务器时区非东八区时（如云上 UTC）会把 UTC 时钟标成 +08:00，
 * 因此先按 +8 小时偏移再取 UTC 字段，保证任何部署环境输出的都是同一时刻。
 */
const iso = (d) => {
  const dt = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}+08:00`;
};
const userById = (id) => DB.users.find((u) => u.id === id);
DB = load();
/* 启动时把历史真实异常（异常作答记录 / ≥3 次切屏记录）回填到 v2 异常分析数据源，避免旧数据在 AI 异常分析页仍显示 0 例 */
try { v2Domain.syncAnomaliesFromDB(DB); } catch (e) { /* 回填失败不影响启动，后续查询/上报会再次兜底汇聚 */ }

/* ---------------- 主观题 AI 评分实例 ----------------
 * 交卷后入队异步批改；AI 进入终态后由服务端自动生成最终成绩（无需教师确认），见 finalizeAttemptAfterAi。 */
const aiGrader = createAiGrader({
  getDB: () => DB,
  save: () => save(),
  recompute: (a) => recomputeAttemptAfterAi(a),
  /* AI 评分终态回调：自动转为 graded、计算双达标/准入并完成下游同步 */
  onFinished: (a, aiStatus) => {
    try {
      finalizeAttemptAfterAi(a, aiStatus);
    } catch (e) {
      logLine(`[AI-GRADING][ERROR] 自动生效异常 attempt=${a && a.id} ${e && e.message ? e.message : e}`);
    }
  },
  nowIso: () => iso(now()),
  log: (m) => logLine(m),
  config: AI_GRADING_CONFIG,
  client: deepseekClient,
  enabled: AI_GRADING_ENABLED,
  concurrency: Number(process.env.YJ_AI_GRADING_CONCURRENCY) || 2,
  timeoutMs: Number(process.env.YJ_AI_GRADING_TIMEOUT_MS) || 60000
});

/* ---------------- 主观题 AI 评分接口（POST /api/v1/ai/grade-essay）限制 ----------------
 * 进程内限流 + 并发保护；多实例部署时仍需在网关/入口层叠加限流。
 * 鉴权：X-AI-Grade-Key（YJ_AI_GRADE_API_KEY）或 X-Platform-Key（YJ_PLATFORM_KEY 回退），
 *       或教师/管理员登录态（grading:manage）。规范见 docs/ai-grading-api.md。 */
const AI_GRADE_API_RPM = Math.max(1, Number(process.env.YJ_AI_GRADE_API_RPM) || 60);
const AI_GRADE_API_CONCURRENCY = Math.max(1, Number(process.env.YJ_AI_GRADE_CONCURRENCY) || 4);
const AI_GRADE_API_TIMEOUT_MS = Math.max(5000, Number(process.env.YJ_AI_GRADE_TIMEOUT_MS) || 60000);
const AI_GRADE_API_WINDOW_MS = 60 * 1000;
const aiGradeApiRate = new Map();
let aiGradeApiActive = 0;
function aiGradeApiRateOk(key) {
  const nowMs = Date.now();
  const rec = aiGradeApiRate.get(key);
  if (!rec || nowMs - rec.start >= AI_GRADE_API_WINDOW_MS) {
    aiGradeApiRate.set(key, { start: nowMs, count: 1 });
    if (aiGradeApiRate.size > 2000) {
      for (const [k, v] of aiGradeApiRate) {
        if (nowMs - v.start >= AI_GRADE_API_WINDOW_MS) aiGradeApiRate.delete(k);
      }
    }
    return true;
  }
  rec.count += 1;
  return rec.count <= AI_GRADE_API_RPM;
}

/* ---------------- 防作弊状态机实例 ----------------
 * 判定规则、计数、时间线落库在 proctorRecords；作弊告警经 v2Domain 的 notice-mq 投递到两端收件箱。
 * 回调延迟求值（函数内再取 DB/audit/save），保证与脚本内函数声明提升及后续初始化顺序无关。 */
const proctoring = createProctoring({
  config: CONFIG.proctor,
  getDB: () => DB,
  save: () => save(),
  audit: (actor, role, action, target, detail) => audit(actor, role, action, target, detail),
  iso,
  now,
  log: (m) => logLine(m),
  publishCheat: (payload) => v2Domain.publishCheatAlert(payload),
  syncCheatCount: (attemptId, n) => v2Domain.syncCheatCount(attemptId, n),
  syncCheatReview: (attemptId, review) => v2Domain.syncCheatReview(attemptId, review),
  getNoticeState: (attemptId) => v2Domain.getCheatNoticeState(attemptId),
  /* 第二次离开达到作弊阈值：立即自动交卷（与手动交卷共用 finalizeAttemptSubmission，提交幂等只执行一次） */
  autoSubmit: (attempt, rec, info) => {
    const owner = (DB.users || []).find((u) => u.id === attempt.userId)
      || { id: attempt.userId, name: attempt.userId, role: 'student' };
    const actor = {
      id: owner.id,
      name: owner.name || owner.realName || owner.account || owner.id,
      role: owner.role || 'student',
      account: owner.account || ''
    };
    const out = finalizeAttemptSubmission(attempt, actor, {
      auto: true,
      leaveCount: info && info.leaveCount,
      answers: info && info.answers
    });
    return {
      done: true,
      already: !!out.already,
      status: attempt.status,
      submittedAt: attempt.submittedAt,
      objectiveScore: attempt.objectiveScore,
      totalScore: attempt.totalScore
    };
  }
});

/* ---------------- 异常作答监测实例 ----------------
 * 客户端埋点上报 → 服务端按自身规则重新校验 → 落库 DB.answerAnomalies → notice-mq 转发教师端通知插件。 */
const answerMonitor = createAnswerMonitor({
  config: CONFIG.answerMonitor,
  getDB: () => DB,
  save: () => save(),
  audit: (actor, role, action, target, detail) => audit(actor, role, action, target, detail),
  iso,
  now,
  log: (m) => logLine(m),
  publishAnomaly: (payload) => {
    /* 异常作答落库后先汇聚进 v2 异常分析数据源（s.anomalies），再投递两端通知；单点异常不影响主流程 */
    try { v2Domain.syncAnomaliesFromDB(DB, { broadcast: true }); } catch (e) { logLine(`[ANOMALY-SYNC] 异常汇聚失败 ${e.message}`); }
    return v2Domain.publishAnswerAnomaly(payload);
  }
});

/* ---------------- 登录标识：用户名 / 邮箱双通道（2026-11-07） ----------------
 * 同一输入框既收用户名（学号 / 工号 / 管理员账号），也收邮箱。
 * ① 用户名通道沿用原有精确匹配，行为完全不变；
 * ② 邮箱通道按 email 字段大小写不敏感匹配（邮箱惯例忽略大小写）；
 * ③ 老库没有 email 字段时按 <account>@<域> 幂等补齐，教务导入真实邮箱后直接覆盖即可。
 */
const LOGIN_EMAIL_DOMAIN = process.env.YJ_LOGIN_EMAIL_DOMAIN || 'jy.edu.cn';
const LOGIN_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isEmailLoginId = (v) => String(v || '').includes('@');
function findUserByLoginId(raw) {
  const id = String(raw || '').trim();
  if (!id) return null;
  const byName = DB.users.find((x) => x.account === id || x.studentNo === id);
  if (byName) return byName;
  if (!isEmailLoginId(id)) return null;
  const lower = id.toLowerCase();
  return DB.users.find((x) =>
    String(x.email || '').trim().toLowerCase() === lower ||
    String(x.account || '').trim().toLowerCase() === lower
  ) || null;
}
/** 只补空值、不覆盖已有邮箱；可在任何一次启动时重复执行 */
function ensureLoginEmails() {
  let filled = 0;
  for (const u of DB.users) {
    if (!u.account || String(u.email || '').trim()) continue;
    u.email = `${String(u.account).toLowerCase()}@${LOGIN_EMAIL_DOMAIN}`;
    filled++;
  }
  if (filled) {
    save();
    logLine(`[AUTH] 登录邮箱幂等补齐 ${filled} 个账号（默认域 ${LOGIN_EMAIL_DOMAIN}，可用 YJ_LOGIN_EMAIL_DOMAIN 调整）`);
  }
}
ensureLoginEmails();
const examById = (id) => DB.exams.find((e) => e.id === id);
const paperById = (id) => DB.papers.find((p) => p.id === id);
const attemptsOf = (uidv) => DB.attempts.filter((a) => a.userId === uidv);
const bestOf = (uidv, examId) => {
  const list = attemptsOf(uidv).filter((a) => a.examId === examId && a.status === 'graded');
  if (!list.length) return null;
  return list.reduce((m, a) => (a.totalScore > m.totalScore ? a : m), list[0]);
};

function chapterCompleted(userId, chapterId) {
  const u = userById(userId);
  return !!(u && u.completed.includes(chapterId));
}

/**
 * 考试上声明的「学习进度解锁」策略（对应《课程结业考试》一类按课程进度开锁的考试）
 *   unlockPolicy = { type:'learning_progress', courseId:'lc2', threshold:80, requireCompleted:false }
 * 未声明（或显式 enabled:false）返回 null，考试按原有规则（前置章节 / 时间窗）判定。
 */
function learningPolicyOf(exam) {
  const p = exam && exam.unlockPolicy;
  if (!p || p.type !== 'learning_progress' || p.enabled === false) return null;
  const courseId = String(p.courseId || (exam && exam.courseId) || '');
  if (!courseId) return null;
  const raw = Number(p.threshold);
  const fallback = Number(CONFIG.threePlatform.localThreshold);
  const threshold = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : (Number.isFinite(fallback) ? fallback : 80);
  return { type: 'learning_progress', courseId, threshold, requireCompleted: p.requireCompleted === true };
}

/** 进度解锁的拦截文案：把「当前值 / 阈值 / 数据来源」都说清楚，避免学员看到空白原因 */
function progressLockReason(courseName, threshold, gate) {
  const name = courseName || '本课程';
  if (!gate || gate.source === 'none') {
    return `需先在自学平台学习「${name}」：该课程学习进度达 ${threshold}% 后自动解锁（当前无学习记录）`;
  }
  return `需在自学平台完成「${name}」学习进度达 ${threshold}% 方可开考（当前 ${gate.progress}%）`;
}

/**
 * 学员端「考试准入」开关（2026-12-13 起关闭）
 *
 * 关闭后学员不再受两道学习类门槛限制：
 *   1) 前置章节 exam.requireChapter
 *   2) 学习进度解锁 learningPolicyOf(exam)（自学平台进度 ≥ 阈值）
 * 保留的仍校验：考试状态（已下架不可进）、开放时间窗（未到开考 / 已过截止）。
 * 管理员测试开考、教师视角、成绩与统计口径均不受影响。
 * 需要恢复原闸门时设置环境变量 YJ_STUDENT_LEARNING_GATE=1 并重启服务，无需改代码。
 */
const STUDENT_LEARNING_GATE = process.env.YJ_STUDENT_LEARNING_GATE === '1';

/** 考试解锁状态（6.1 / FR-EX-002） */
function unlockState(exam, userId, opts = {}) {
  if (exam.status !== 'published') return { unlocked: false, reason: '考试已下架' };
  /** 两道学习门槛的跳过条件：管理员测试显式跳过，或学员端准入已整体关闭 */
  const skipPrereq = !!opts.ignorePrereq || !STUDENT_LEARNING_GATE;
  const skipLearning = !!opts.skipLearningPolicy || !STUDENT_LEARNING_GATE;
  if (!skipPrereq && exam.requireChapter && !chapterCompleted(userId, exam.requireChapter)) {
    const ch = DB.chapters.find((c) => c.id === exam.requireChapter);
    return { unlocked: false, reason: `需先完成《${ch ? ch.name : '前置章节'}》章节学习`, chapterId: exam.requireChapter };
  }
  /* 学习进度解锁：三平台实时回源通道启用时由回源结果决定（调用方传 skipLearningPolicy），
     未启用时按本地进度投影判定——这是本部署唯一可用的进度口径，必须在服务端强制执行。 */
  const pol = learningPolicyOf(exam);
  if (pol && !skipLearning) {
    const gate = progressRead.courseGate(userId, pol.courseId, pol.threshold);
    const courseName = gate.courseName || (DB.courses.find((c) => c.id === pol.courseId) || {}).name || '';
    if (!gate.met) {
      return {
        unlocked: false, lockType: 'learning_progress', chapterId: null,
        reason: progressLockReason(courseName, pol.threshold, gate),
        progress: gate.progress, unlockThreshold: pol.threshold,
        progressSource: gate.source, lockCourseId: pol.courseId
      };
    }
    const t = now().getTime();
    if (Number.isFinite(windowStartMs(exam)) && t < windowStartMs(exam)) return { unlocked: false, reason: '尚未到考试开始时间' };
    if (Number.isFinite(windowEndMs(exam)) && t > windowEndMs(exam)) return { unlocked: false, reason: '考试已结束' };
    return {
      unlocked: true, reason: '', progress: gate.progress, unlockThreshold: pol.threshold,
      progressSource: gate.source, lockCourseId: pol.courseId
    };
  }
  const t = now().getTime();
  if (Number.isFinite(windowStartMs(exam)) && t < windowStartMs(exam)) return { unlocked: false, reason: '尚未到考试开始时间' };
  if (Number.isFinite(windowEndMs(exam)) && t > windowEndMs(exam)) return { unlocked: false, reason: '考试已结束' };
  return { unlocked: true, reason: '' };
}

/** 考试开放时间窗（毫秒时间戳）：按时间戳比较，避免混用 +08:00 / Z 两种 ISO 字符串时字典序误判 */
function windowStartMs(exam) {
  if (!exam || !exam.startAt) return NaN;
  return new Date(exam.startAt).getTime();
}
function windowEndMs(exam) {
  if (!exam || !exam.endAt) return NaN;
  return new Date(exam.endAt).getTime();
}

/** 考试阶段（服务端时钟）：未开始 / 进行中 / 已结束，学生端大厅与详情页统一展示 */
function examPhaseOf(exam, nowMs = Date.now()) {
  const startMs = windowStartMs(exam);
  const endMs = windowEndMs(exam);
  if (Number.isFinite(startMs) && nowMs < startMs) return 'upcoming';
  if (Number.isFinite(endMs) && nowMs > endMs) return 'ended';
  return 'ongoing';
}

/* 管理员测试开考：管理员账号要验证「入考 → 作答 → 交卷 → 判分 → 成绩」全链路，
 * 但其身份不是本场考生——管理员在自学平台没有学习记录，走学习进度闸门必然 deny。
 * 故仅对 role==='admin' 跳过学习进度闸门（状态与开放时间仍由 unlockState 按服务端时钟校验）。
 * 教师不在此列：教师账号保持「不参与本场考试」。 */
function isAdminTester(user) {
  return !!user && user.role === 'admin';
}

function examCard(exam, userId, opts = {}) {
  const paper = paperById(exam.paperId);
  const course = DB.courses.find((c) => c.id === exam.courseId);
  const list = attemptsOf(userId).filter((a) => a.examId === exam.id);
  const graded = list.filter((a) => a.status === 'graded');
  const best = graded.length ? graded.reduce((m, a) => (a.totalScore > m.totalScore ? a : m), graded[0]) : null;
  const ongoing = list.find((a) => a.status === 'answering');
  const pending = list.find((a) => a.status === 'submitted');
  const un = unlockState(exam, userId, opts);
  return {
    id: exam.id,
    title: exam.title,
    type: exam.type,
    typeName: { chapter_quiz: '章节随堂测', skill_exam: '专项技能卷', admission_exam: '项目准入卷' }[exam.type],
    courseName: course ? course.name : '',
    courseId: exam.courseId,
    questionCount: paper ? paper.items.length : 0,
    totalScore: paper ? paper.totalScore : 100,
    passRate: paper ? paper.passRate : 0.7,
    duration: exam.duration,
    startAt: exam.startAt,
    endAt: exam.endAt,
    phase: examPhaseOf(exam),
    abilityScope: exam.abilityScope || [],
    groups: (paper ? paper.groups : []).map((g) => ({ id: g.id, name: g.name, weight: g.weight, threshold: g.threshold })),
    attemptCount: list.length,
    bestScore: best ? best.totalScore : null,
    bestPassed: best ? best.dualPass : null,
    bestAttemptId: best ? best.id : (pending ? pending.id : null),
    passLine: paper ? round1(paper.totalScore * paper.passRate) : 70,
    unlocked: un.unlocked,
    lockReason: un.reason,
    lockChapterId: un.chapterId || null,
    lockType: un.lockType || '',
    /* 管理员测试开考标记：仅由调用方显式传入，其它角色/页面拿到的仍是 false */
    adminTester: opts.adminTester === true,
    /* 学习进度解锁（unlockPolicy）：大厅与详情页据此展示「解锁条件 / 当前进度 / 数据来源」 */
    unlockPolicy: learningPolicyOf(exam),
    unlockProgress: Number.isFinite(Number(un.progress)) ? Number(un.progress) : null,
    unlockThreshold: Number.isFinite(Number(un.unlockThreshold)) ? Number(un.unlockThreshold) : null,
    progressSource: un.progressSource || '',
    ongoingAttemptId: ongoing ? ongoing.id : null,
    pendingAttemptId: pending ? pending.id : null,
    status: exam.status,
    source: exam.source || (exam.documentId ? 'doclib' : 'seed'),
    documentId: exam.documentId || '',
    publishedAt: exam.publishedAt || exam.createdAt,
    publishedByName: exam.publishedByName || '',
    remark: exam.remark,
    answerPolicy: exam.answerPolicy,
    cheatLevel: exam.cheatLevel
  };
}

function attemptBrief(a) {
  const exam = examById(a.examId);
  const paper = paperById(a.paperId);
  return {
    id: a.id,
    examId: a.examId,
    examTitle: exam ? exam.title : '',
    examType: exam ? exam.type : '',
    paperTitle: paper ? paper.title : '',
    courseName: (DB.courses.find((c) => c.id === (exam && exam.courseId)) || {}).name || '',
    status: a.status,
    totalScore: a.totalScore,
    objectiveScore: a.objectiveScore,
    essayScore: a.essayScore,
    dualPass: a.dualPass,
    level: a.level,
    passLine: paper ? round1(paper.totalScore * paper.passRate) : 70,
    submittedAt: a.submittedAt,
    eventCount: (a.events || []).length,
    failReason: a.failReason
  };
}

/* 判断题在题库中以 answer=T/F 存储、不带选项行；答题与导出统一用标准二选一补齐 */
const JUDGE_OPTIONS = [{ id: 'T', content: '正确' }, { id: 'F', content: '错误' }];

function optionList(q) {
  const list = Array.isArray(q && q.options) ? q.options.filter((o) => o && o.id) : [];
  if (list.length) return list.map((o) => ({ id: o.id, content: o.content }));
  if (q && q.type === 'judge') return JUDGE_OPTIONS.map((o) => ({ ...o }));
  return [];
}

/**
 * 题型分组乱序：整卷题型顺序固定为 单选 → 多选 → 判断 → 论述，
 * 开启「打乱题序」时仅在各题型分组内部做种子洗牌，绝不跨题型打乱整卷结构。
 */
const SHUFFLE_TYPE_RANK = { single: 0, multiple: 1, judge: 2, essay: 3 };
function seededShuffleByType(items, seed) {
  const rankOf = (q) => (q && SHUFFLE_TYPE_RANK[q.type] != null ? SHUFFLE_TYPE_RANK[q.type] : 99);
  const grouped = items.slice().sort((a, b) => rankOf(a) - rankOf(b));
  const out = [];
  let i = 0;
  while (i < grouped.length) {
    let j = i + 1;
    while (j < grouped.length && rankOf(grouped[j]) === rankOf(grouped[i])) j += 1;
    out.push(...seededShuffle(grouped.slice(i, j), seed + i * 131));
    i = j;
  }
  return out;
}

function snapshotOf(paper, seedNum) {
  return paper.items.map((it) => {
    const q = DB.questions.find((x) => x.id === it.qid);
    let options = optionList(q);
    const exam = DB.exams.find((e) => e.paperId === paper.id);
    if (exam && exam.shuffleOption && options.length) options = seededShuffle(options, seedNum + it.qid.length);
    return {
      qid: q.id,
      type: q.type,
      stem: q.stem,
      options,
      score: it.score,
      /* v2 组卷试卷条目用 groupId，旧数据用 group；两种都要落到快照，否则分组达标全为空组 */
      group: it.group || it.groupId || null,
      answer: q.answer,
      analysis: q.analysis,
      kp: q.kp,
      scorePoints: q.scorePoints,
      chapterId: q.chapterId,
      difficulty: q.difficulty
    };
  });
}

/**
 * 审计留痕（§7.4 / §8.1）
 * role 只允许 student / teacher / admin 三个可登录角色；系统自动动作不是「角色」，
 * 单独用 actorType='system' 标记，避免在数据字典里出现第四种角色编码。
 */
function audit(actor, role, action, target, detail) {
  const isSystem = !role || role === 'system';
  DB.audits.unshift({
    id: uid('au'), at: iso(now()),
    actor: actor || '系统',
    role: isSystem ? '' : role,
    actorType: isSystem ? 'system' : 'user',
    action, target, detail
  });
  save();
}

function issueAdmission(attempt, exam, teacher) {
  const exist = DB.admissions.find((x) => x.userId === attempt.userId && x.examId === exam.id);
  const issued = now();
  const expire = new Date(issued);
  expire.setFullYear(expire.getFullYear() + 1);
  const u = userById(attempt.userId);
  if (exist) {
    const upgrade = attempt.totalScore > exist.score;
    if (upgrade) {
      Object.assign(exist, {
        score: attempt.totalScore,
        level: attempt.level,
        attemptId: attempt.id,
        issuedAt: iso(issued),
        expireAt: iso(expire),
        status: 'active',
        updatedAt: iso(issued),
        updatedBy: teacher ? teacher.id : attempt.userId
      });
    }
    return { admission: exist, created: false, upgraded: upgrade };
  }
  const adm = {
    id: uid('adm'),
    userId: attempt.userId,
    userName: u.name,
    examId: exam.id,
    examTitle: exam.title,
    attemptId: attempt.id,
    abilityScope: exam.abilityScope || [],
    score: attempt.totalScore,
    level: attempt.level,
    issuedAt: iso(issued),
    expireAt: iso(expire),
    status: 'active',
    revokedReason: '',
    createdAt: iso(issued),
    updatedAt: iso(issued),
    createdBy: teacher ? teacher.id : 'system',
    updatedBy: teacher ? teacher.id : 'system'
  };
  DB.admissions.push(adm);
  return { admission: adm, created: true };
}

/* ---------------- AI 命题（本地命题引擎 + 可切换模型） ---------------- */

/**
 * 章节正文取值（统一入口）
 * 课程/章节由自学平台维护时，本地只存目录（标题 / 课时 / 知识点），没有 body。
 * 命题、溯源摘要都依赖正文，历史实现直接 `chapter.body.join(...)`，遇到外部章节会抛
 * TypeError 并回落成 500「服务内部错误」，所以这里统一收口，任何形态都不抛错。
 */
function chapterBodyLines(chapter) {
  const raw = chapter && chapter.body;
  if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  return [];
}
function chapterBodyText(chapter) {
  return chapterBodyLines(chapter).join(' ');
}
/** 溯源摘要：有正文取正文摘要；无正文时取目录摘要，保证同一章节稳定且可与正文区分 */
function chapterBodyHash(chapter) {
  const seed = chapterBodyText(chapter) || `outline:${(chapter && chapter.id) || ''}#${(chapter && chapter.name) || ''}`;
  return crypto.createHash('md5').update(seed).digest('hex').slice(0, 12);
}

function genCandidates(chapter, kps, params) {
  const out = [];
  const bodySent = chapterBodyText(chapter);
  const hasBody = bodySent.length > 0;
  /* 干扰项池：去空、去重，避免外部知识点的占位 brief 重复导致“选项全等”或空选项。
     同时区分「同课程」与「全库」两级：优先用同课程知识点做干扰项，题目才自洽；
     同课程不足时才回落到全库。 */
  const seen = new Set();
  const others = [];
  DB.chapters.forEach((c) => {
    (c.kps || []).forEach((k) => {
      if (kps.find((x) => x.id === k.id)) return;
      const b = String(k.brief || '').trim();
      if (!b || seen.has(b)) return;
      seen.add(b);
      others.push({ name: k.name, brief: b, courseId: c.courseId });
    });
  });
  const sameCourse = others.filter((k) => k.courseId === chapter.courseId);
  const pickFrom = (list, i) => list[(((i * 7 + 3) % list.length) + list.length) % list.length];
  const pickOther = (i) =>
    sameCourse.length ? pickFrom(sameCourse, i) : others.length ? pickFrom(others, i) : { name: '其他章节内容', brief: '', courseId: '' };

  kps.forEach((kp, idx) => {
    const stemSource = String(kp.brief || '').trim() || `${kp.name}属于「${chapter.name}」的学习内容`;
    // 单选：正确项为知识点要点，干扰项取自其它知识点的要点
    // 干扰项取自其它知识点的表述，正确项位置随知识点序号轮转，避免答案恒为 A
    const pool = [];
    [sameCourse, others].forEach((list) => {
      for (let j = 0; j < list.length && pool.length < 3; j++) {
        const b = String((pickFrom(list, idx + j) || {}).brief || '').trim();
        if (b && b !== stemSource && !pool.includes(b)) pool.push(b);
      }
    });
    /* 兜底：其它知识点不足时补足 3 个互不相同的干扰项，绝不出现空选项（空选项会让整题作废） */
    const blankFillers = [
      `该表述与「${chapter.name}」的考核要求无关`,
      `该表述描述的是本章以外的学习内容`,
      `该表述不适用于「${kp.name}」所述场景`
    ];
    blankFillers.forEach((f) => { if (pool.length < 3 && !pool.includes(f)) pool.push(f); });
    const correctIdx = idx % 4;
    const contents = [];
    let di = 0;
    for (let i = 0; i < 4; i++) contents.push(i === correctIdx ? stemSource : pool[di++ % pool.length]);
    const opts = contents.map((content, i) => ({ id: ['A', 'B', 'C', 'D'][i], content }));
    const single = {
      type: 'single',
      stem: `关于「${kp.name}」，下列表述正确的是？`,
      options: opts,
      answer: ['A', 'B', 'C', 'D'][correctIdx],
      analysis: `${stemSource}。其余选项分别描述的是「${pickOther(idx).name}」「${pickOther(idx + 1).name}」等其他知识点。`,
      kp: [kp.id],
      difficulty: 'medium',
      score: 5,
      sourceType: 'ai',
      scorePoints: [],
      fromBody: hasBody ? (bodySent.includes(stemSource.slice(0, 6)) ? '正文原句' : '正文改写') : '课时大纲'
    };
    out.push(single);

    // 判断题
    if (hasBody) {
      // 有正文：改写正文陈述，制造错误项
      const wrongVersion = stemSource.replace(/不|必须|只能|禁止/, (m) => (m === '不' ? '一定' : m === '必须' ? '无需' : m === '只能' ? '可以' : '允许'));
      const isTrue = wrongVersion === stemSource;
      out.push({
        type: 'judge',
        stem: `判断：${wrongVersion}。`,
        options: [],
        answer: isTrue ? 'T' : 'F',
        analysis: isTrue ? `与章节正文一致：${stemSource}。` : `题干与正文相反，正文表述为：${stemSource}。`,
        kp: [kp.id],
        difficulty: 'easy',
        score: 5,
        sourceType: 'ai',
        scorePoints: [],
        fromBody: '正文改写'
      });
    } else {
      /* 无正文（章节由自学平台维护，本地只有目录）：按“知识点归属哪一章节”出题，
         交替构造真/假项，避免全部答案为“对”，也避免用未核实的内容硬编错误项。 */
      const otherCh =
        DB.chapters.find((c) => c.id !== chapter.id && c.courseId === chapter.courseId && (c.kps || []).length) ||
        DB.chapters.find((c) => c.id !== chapter.id && (c.kps || []).length);
      const flip = idx % 2 === 1 && !!otherCh;
      out.push({
        type: 'judge',
        stem: flip
          ? `判断：「${kp.name}」属于「${otherCh.name}」的学习内容。`
          : `判断：「${kp.name}」属于「${chapter.name}」的学习内容。`,
        options: [],
        answer: flip ? 'F' : 'T',
        analysis: flip
          ? `「${kp.name}」属于「${chapter.name}」，不属于「${otherCh.name}」，故题干表述错误。`
          : `与课程目录一致：「${kp.name}」是「${chapter.name}」下的学习内容。`,
        kp: [kp.id],
        difficulty: 'easy',
        score: 5,
        sourceType: 'ai',
        scorePoints: [],
        fromBody: '课时大纲'
      });
    }

    // 填空题：挖掉知识点名称本身，答案即知识点术语
    /* 无正文时要点是“…是《课程》「章节」中的课时”，各知识点挖空后剩余文字完全相同，
       题干会互相判重（入库时按题干去重会丢掉一题），所以改用带序位、可回答的题干。 */
    const blankStem = !hasBody
      ? `「${chapter.name}」中第 ${idx + 1} 个学习内容的名称是：____`
      : stemSource.includes(kp.name)
        ? stemSource.replace(kp.name, '____')
        : `本节要求掌握的知识点「____」，其要点为：${stemSource}。`;
    out.push({
      type: 'blank',
      stem: `填空：${blankStem}`,
      options: [],
      answer: [[kp.name]],
      analysis: hasBody
        ? `该空对应知识点名称「${kp.name}」，正文依据：${stemSource}。`
        : `本章目录中第 ${idx + 1} 个学习内容为「${kp.name}」，对应课时：${stemSource}。`,
      kp: [kp.id],
      difficulty: 'medium',
      score: 5,
      sourceType: 'ai',
      scorePoints: [],
      fromBody: hasBody ? '正文原句' : '课时大纲'
    });

    if (idx < 2) {
      out.push({
        type: 'essay',
        stem: `结合本章内容，简述「${kp.name}」在实际业务中的作用与注意事项。`,
        options: [],
        answer: null,
        analysis: '按知识点定义与业务场景要点给分，答出作用与注意事项两条主线即可。',
        kp: [kp.id],
        difficulty: 'hard',
        score: 10,
        sourceType: 'ai',
        scorePoints: [
          { text: `准确说明「${kp.name}」的定义或要求`, keywords: [kp.name.slice(0, 4), kp.name.slice(0, 2)], weight: 0.4 },
          { text: '结合业务场景说明作用', keywords: ['业务', '场景', '作用', '用于'], weight: 0.35 },
          { text: '指出落地时的注意事项或常见错误', keywords: ['注意', '风险', '避免', '问题'], weight: 0.25 }
        ],
        fromBody: hasBody ? '正文改写' : '课时大纲'
      });
    }
  });

  // 按题型/难度分布裁剪
  const want = params.count || 12;
  const typeOrder = Object.keys(params.typeRatio || {}).sort((a, b) => (params.typeRatio[b] || 0) - (params.typeRatio[a] || 0));
  let picked = [];
  typeOrder.forEach((t) => {
    const quota = Math.round(want * (params.typeRatio[t] || 0) / 100);
    picked = picked.concat(out.filter((q) => q.type === t).slice(0, quota));
  });
  if (picked.length < want) {
    out.forEach((q) => {
      if (picked.length < want && !picked.includes(q)) picked.push(q);
    });
  }
  picked = picked.slice(0, want);

  /* 同批次题干去重：多知识点套同一模板时可能撞题干，入库会按题干判重导致数量变少，
     这里提前剔除，保证“生成 N 题”与“可入库 N 题”一致。 */
  const seenStem = new Set();
  picked = picked.filter((q) => {
    const s = String(q.stem || '').trim();
    if (!s || seenStem.has(s)) return false;
    seenStem.add(s);
    return true;
  });

  // 四道自检 + 相似度判重
  return picked.map((c, i) => {
    const cand = { ...c, id: `cand_${i + 1}` };
    const issues = [];
    // 单选干扰项互斥性校验（模拟真实模型的偶发错误）
    if (cand.type === 'single') {
      const dup = cand.options.find((o, oi) => cand.options.some((p, pi) => pi !== oi && p.content === o.content));
      if (dup) issues.push({ code: 'exclusive', text: '干扰项与正确项重复，选项不互斥' });
    }
    const chk = selfCheck(cand);
    const sims = DB.questions
      .map((q) => ({ qid: q.id, stem: q.stem, sim: similarity(q.stem, cand.stem) }))
      .sort((a, b) => b.sim - a.sim);
    const top = sims[0];
    const dupHit = top && top.sim >= 0.9;
    return {
      ...cand,
      checked: chk.ok && !dupHit,
      issues: [...chk.issues, ...(dupHit ? [{ code: 'dup', text: `与题库题目相似度 ${Math.round(top.sim * 100)}%，判定重复` }] : [])],
      duplicate: dupHit ? { qid: top.qid, stem: top.stem, sim: top.sim } : null,
      trace: {
        courseId: chapter.courseId,
        chapterId: chapter.id,
        chapterName: chapter.name,
        bodyHash: chapterBodyHash(chapter),
        jobId: '',
        model: 'yj-local-generator-v1'
      }
    };
  });
}

function jobProgress(job) {
  const elapsed = Date.now() - new Date(job.createdAt).getTime();
  const stages = [
    { t: 0, name: '拉取章节正文与知识点' },
    { t: 700, name: '文本切片与知识点绑定' },
    { t: 1500, name: '模型生成候选题' },
    { t: 2600, name: '四道自检与相似度去重' },
    { t: 3600, name: '等待教师审核' }
  ];
  let idx = 0;
  stages.forEach((s, i) => {
    if (elapsed >= s.t) idx = i;
  });
  return { stage: stages[idx].name, index: idx, percent: Math.min(100, Math.round(((idx + 1) / stages.length) * 100)), done: idx >= 3 };
}

/* 对外的任务状态统一走平台数据字典（§9.2）：in_progress / completed
   内部仍保留 running / done / reviewed 三个持久化取值，避免历史数据需要迁移 */
function jobStatusOut(job) {
  if (job.status === 'done' || job.status === 'reviewed' || job.status === 'completed') return 'completed';
  return 'in_progress';
}

/* ---------------- 五平台约束：鉴权与分页助手（§8.2/§10.2） ---------------- */
class HttpError extends Error {
  constructor(code, message, httpCode = 200) { super(message); this.code = code; this.httpCode = httpCode; }
}
function need(me, expired, perm) {
  if (!me) throw new HttpError(expired ? 'AUTH_TOKEN_EXPIRED' : 'AUTH_REQUIRED', expired ? '登录状态已过期，请重新登录' : '未登录', 401);
  if (perm && !(me.permissions || []).includes(perm)) throw new HttpError('FORBIDDEN', `缺少权限点 ${perm}`, 403);
}
function paginate(list, url) {
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize')) || 20));
  return { items: list.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: list.length };
}

/* ---------------- 统一 API 网关：入站可信身份（接入说明 §2.4 / §5.5） ----------------
 * 协议实现统一收敛在 gateway-adapter.js，本处只做适配，禁止再复制一份签名算法：
 *   signGatewayHeaders() —— 按网关七字段顺序计算 X-Internal-Sign（诊断 / 自检用）
 *   gatewayAuth()        —— 完整入站判定，供 interop.js 的 resolveIdentity 复用
 *   verifyGateway()      —— 全局中间件，统一拦截 /api/v1/exam/*
 * 业务代码不解析 Authorization（§5.8），只看网关注入头。
 */
function signGatewayHeaders(req) {
  return gw.computeInternalSign(gw.parseIdentity(req.headers || {}), CONFIG.gateway.signSecret);
}
function safeEqual(a, b) { return gw.safeEqual(a, b); }

/**
 * @returns {{ok:boolean, message?:string, authMode:string, userId:string, roles:string[],
 *            requestId:string, clientId:string, signVerified:boolean, code:string, http:number}}
 */
function gatewayAuth(req) {
  const r = gw.verifyGatewayRequest(req, CONFIG.gateway, {
    pathname: new URL(req.url, 'http://gateway.local').pathname,
    remoteAddress: req.socket && req.socket.remoteAddress
  });
  return {
    ok: r.ok, message: r.message, authMode: r.authMode, userId: r.userId, roles: r.roles,
    clientId: r.clientId, requestId: r.requestId, tokenExp: r.tokenExp, timestamp: r.timestamp,
    signVerified: r.signVerified, verifyReason: r.verifyReason, numericCode: r.numericCode,
    code: r.code, http: r.http, channel: r.channel
  };
}

/**
 * 全局网关中间件：在契约路由分发之前执行。
 *   - 严格模式（YJ_GATEWAY_VERIFY_SIGN=1）：任何 /api/v1/exam/* 都必须带有效内部签名；
 *   - 宽松模式：验签失败仍拒绝（防止伪造头），但「没有网关头」交给本地会话链路处理；
 *   - 验签结果挂 req.gw，供下游读取；数字码只进结构化日志，不出现在响应体。
 * 白名单路径（health / auth/* / ping）在严格模式下允许匿名（网关仍注入匿名身份头）。
 */
function verifyGateway(req, res, p) {
  const r = gw.verifyGatewayRequest(req, CONFIG.gateway, {
    pathname: p, remoteAddress: req.socket && req.socket.remoteAddress
  });
  req.gw = r;
  if (r.channel === 'rejected') {
    /* §6.5：字符串码 + HTTP 状态成对，禁止 200 + FORBIDDEN */
    if (r.numericCode) logLine(`[GW-AUDIT] reject numericCode=${r.numericCode} reason=${r.verifyReason} rid=${res.rid} ip=${req.socket && req.socket.remoteAddress}`);
    fail(res, r.code, r.message, r.http);
    return false;
  }
  if (CONFIG.gateway.verifySign && r.channel === 'local' && !r.publicPath) {
    logLine(`[GW-AUDIT] reject numericCode=40303 reason=direct_access rid=${res.rid}`);
    fail(res, 'FORBIDDEN', '未检测到有效的网关可信身份，拒绝直连调用（40303）', 403);
    return false;
  }
  return true;
}

/* ---------------- 五平台约束：统一业务事件 + 出站投递与失败留痕（§11.3/§11.4） ----------------
 * 封套按接入说明 §9.2 升级：eventVersion / sourceEntityId / actorId / correlationId / requestId 必填，
 * operatorId 为历史展示字段保留。opts.requestId 由调用方透传 X-Request-Id（全链路追踪）。 */
function emitBusiness(eventType, operatorId, data, opts = {}) {
  const ev = interop.buildEventEnvelope({ eventType, operatorId, data, requestId: opts.requestId || '', correlationId: opts.correlationId, sourceEntityId: opts.sourceEntityId });
  ev.operatorId = operatorId || '';
  DB.events.unshift(ev);
  const ob = {
    eventId: ev.eventId, eventType,
    target: CONFIG.event.baseUrl || '(未配置事件总线 EVENT_BASE_URL)',
    status: CONFIG.event.baseUrl ? 'pending' : 'skipped',
    attempts: 0, lastAt: null, lastError: '',
    payloadDigest: crypto.createHash('sha1').update(JSON.stringify(ev)).digest('hex').slice(0, 12),
    createdAt: ev.occurredAt
  };
  DB.outbox.unshift(ob);
  if (CONFIG.event.baseUrl) dispatchOutbox(ob, ev);
  return ev;
}
function dispatchOutbox(ob, ev) {
  ob.status = 'delivering';
  ob.attempts += 1;
  ob.lastAt = iso(now());
  httpJson('POST', CONFIG.event.baseUrl.replace(/\/$/, '') + CONFIG.event.ingestPath, { 'X-Platform-Key': CONFIG.platformKey }, ev, 5000).then((r) => {
    if (r.status >= 200 && r.status < 300) ob.status = 'delivered';
    else { ob.status = 'failed'; ob.lastError = `HTTP ${r.status} ${r.error || ''}`.trim(); }
    save();
  });
}
/**
 * 统一出站 HTTP 客户端。
 * 第 6 参数 rawBodyOverride：网关 L2 签名覆盖的是「实际发送的原始字节」，调用方必须把
 * prepareL2() 返回的 rawBody 原样传进来，绝不能让本函数重新 JSON.stringify（否则 40105）。
 */
function httpJson(method, urlStr, headers, payload, timeoutMs = 5000, rawBodyOverride) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === 'https:' ? require('node:https') : http;
      const data = rawBodyOverride !== undefined
        ? (Buffer.isBuffer(rawBodyOverride) ? rawBodyOverride : Buffer.from(String(rawBodyOverride), 'utf8'))
        : (payload ? Buffer.from(JSON.stringify(payload), 'utf8') : null);
      const rq = mod.request({
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': Buffer.byteLength(data) } : {}, headers || {}),
        timeout: timeoutMs
      }, (rs) => {
        let raw = '';
        rs.setEncoding('utf8');
        rs.on('data', (c) => (raw += c));
        rs.on('end', () => { try { done({ status: rs.statusCode, body: JSON.parse(raw) }); } catch (e) { done({ status: rs.statusCode, body: raw }); } });
      });
      /* 总超时兜底（Node 的 request timeout 只是 socket 空闲超时） */
      timer = setTimeout(() => { rq.destroy(); done({ status: 0, body: null, error: 'timeout' }); }, timeoutMs);
      rq.on('timeout', () => { rq.destroy(); done({ status: 0, body: null, error: 'timeout' }); });
      rq.on('error', (e) => done({ status: 0, body: null, error: e.message }));
      if (data) rq.write(data);
      rq.end();
    } catch (e) { done({ status: 0, body: null, error: e.message }); }
  });
}

/* ---------------- 实训平台对接：出站投递（预留占位实现） ----------------
 * 链路：本平台 → API 网关 /gw/exam/... → 实训平台 /api/v1/integration/exam/scores/push
 * 现状：未配置 YJ_TRAINING_ENABLED / YJ_TRAINING_BASE_URL 时只写流水（status=skipped），不发起任何网络请求，
 *       保证演示环境不因缺少对端而报错；配置齐全后即走真实投递，无需改业务代码。
 * TODO(实训对接) 待对端确认后补齐三件事：
 *   1) 真实地址与路径（TRAINING_BASE_URL / TRAINING_SCORE_PUSH_PATH）；
 *   2) 鉴权方式：HMAC 签名串（training.signOutbound）或平台 AppKey，二选一；
 *   3) 重试策略：目前单次投递，失败由管理端带同一 pushId 重新触发（对端按 pushId 幂等）。
 */
function trainingClientAllowed(gw) {
  const list = CONFIG.training.allowedClients;
  if (!list.length) return true;
  if (gw.authMode === 'platform-key') return true;
  return !!gw.clientId && list.includes(gw.clientId);
}
function dispatchTrainingPush(pl, body) {
  const t = CONFIG.training;
  const gatewayMode = !!t.useGateway;
  pl.attempts = Number(pl.attempts || 0) + 1;
  pl.lastAt = iso(now());
  pl.mode = gatewayMode ? 'gateway' : 'direct';
  if (!t.enabled) {
    pl.status = 'skipped';
    pl.lastError = '未启用实训推送（YJ_TRAINING_ENABLED≠1）';
    save();
    return Promise.resolve(pl);
  }
  const base = gatewayMode
    ? String(CONFIG.gateway.publicBase || '').replace(/\/$/, '')
    : String(t.baseUrl || '').replace(/\/$/, '');
  if (!base) {
    pl.status = 'skipped';
    pl.lastError = gatewayMode
      ? '未配置网关公网入口（YJ_GATEWAY_PUBLIC_BASE）'
      : '未配置实训平台地址（YJ_TRAINING_BASE_URL）';
    save();
    return Promise.resolve(pl);
  }
  if (gatewayMode) {
    if (!t.signSecret) {
      pl.status = 'failed';
      pl.lastError = '未配置对端层签名密钥（YJ_TRAINING_SIGN_SECRET）';
      save();
      return Promise.resolve(pl);
    }
    if (!(t.appSecret || CONFIG.gateway.appSecret)) {
      pl.status = 'failed';
      pl.lastError = '未配置网关 L2 AppSecret（YJ_TRAINING_APP_SECRET / YJ_GATEWAY_APP_SECRET）';
      save();
      return Promise.resolve(pl);
    }
  } else if (t.signScheme !== 'none' && !t.signSecret) {
    pl.status = 'failed';
    pl.lastError = '未配置出站签名密钥（YJ_TRAINING_SIGN_SECRET）';
    save();
    return Promise.resolve(pl);
  }

  const pushPath = gatewayMode
    ? (String(t.gatewayPath || '').startsWith('/') ? t.gatewayPath : `/${t.gatewayPath}`)
    : (t.scorePushPath.startsWith('/') ? t.scorePushPath : `/${t.scorePushPath}`);
  const requestId = `req_${String(pl.pushId || '').replace(/[^\w-]/g, '').slice(0, 24)}_${pl.attempts}`;
  const headers = {
    'X-Platform': CONFIG.appCode,
    'X-Client-Id': t.platformCode,
    'X-Request-Id': requestId,
    'X-Data-Type': training.DATA_TYPE
  };
  let rawBody;

  if (gatewayMode) {
    /* 双层签名：L2（网关校验）+ 四行（实训平台校验）。rawBody 只序列化一次，两层共用同一份字节。 */
    const ts = String(Math.floor(Date.now() / 1000));
    const l2 = gw.prepareL2(
      t.appKey || CONFIG.gateway.appKey,
      t.appSecret || CONFIG.gateway.appSecret,
      { method: 'POST', path: pushPath, body, timestamp: ts }
    );
    if (!l2.ok) {
      pl.status = 'failed';
      pl.lastError = l2.message || 'L2 签名生成失败';
      save();
      return Promise.resolve(pl);
    }
    Object.assign(headers, l2.headers, {
      'X-App-Code': CONFIG.appCode,
      'X-Peer-Sign': peerLearning.peerSign({
        appCode: CONFIG.appCode, requestId, timestamp: ts, rawBody: l2.rawBody, secret: t.signSecret
      }).signature
    });
    rawBody = l2.rawBody;
  } else {
    headers['X-Timestamp'] = String(Date.now());
    if (t.appKey) headers['X-Platform-Key'] = t.appKey;
    if (t.signScheme === 'hmac-sha256-v1') {
      headers['X-Internal-Sign'] = training.signOutbound({
        method: 'POST', path: pushPath, requestId, timestamp: headers['X-Timestamp'], body, secret: t.signSecret
      });
    }
    rawBody = undefined;
  }

  pl.status = 'delivering';
  pl.target = base + pushPath;
  pl.requestId = requestId;
  save();
  return httpJson('POST', base + pushPath, headers, body, t.timeoutMs, rawBody).then((r) => {
    const okJson = r.status >= 200 && r.status < 300 && (!r.body || typeof r.body !== 'object' || r.body.code === undefined || r.body.code === 'OK');
    if (okJson) {
      pl.status = 'delivered';
      pl.lastError = '';
    } else {
      pl.status = 'failed';
      pl.lastError = r.status ? `HTTP ${r.status} ${JSON.stringify(r.body || '').slice(0, 200)}` : `网络错误：${r.error || 'unknown'}`;
    }
    save();
    return pl;
  });
}


/* ---------------- 成绩推送的唯一入口（成绩中心 / 管理端共用） ----------------
 * 无论从教师端「成绩中心」还是管理端触发，都走这里：
 *   选成绩 → training.buildScoreRecord（同一 schema）→ training.buildPushPayload（同一报文）
 *   → dispatchTrainingPush（同一投递与留痕）→ 流水落库 → 审计
 * 这样页面上看到的分数与网关/实训平台收到的分数永远同源，不会出现两套口径。
 * @returns {{error?:string, message?:string, data?:object}}
 */
async function runTrainingPush(me, b, opts = {}) {
  const limit = Math.min(training.MAX_PAGE, Math.max(1, Number(b.limit) || 50));
  /* 同一 pushId 重复触发 = 重试：按首次记录的 attemptIds 重放，对端据此幂等覆盖 */
  const prev = b.pushId ? DB.trainingPushLogs.find((x) => x.pushId === b.pushId) : null;
  let attempts;
  if (prev) {
    const ids = new Set(prev.attemptIds || []);
    attempts = DB.attempts.filter((a) => ids.has(a.id) && a.status === 'graded');
  } else {
    attempts = DB.attempts.filter((a) => a.status === 'graded');
    if (b.examId) attempts = attempts.filter((a) => a.examId === b.examId);
    if (b.userId || b.studentNo) {
      const u = training.resolveUser(DB, b);
      if (!u) return { error: 'NOT_FOUND', message: '用户不存在' };
      attempts = attempts.filter((a) => a.userId === u.id);
    }
    if (Array.isArray(b.attemptIds) && b.attemptIds.length) {
      const ids = new Set(b.attemptIds.map((x) => String(x)));
      attempts = attempts.filter((a) => ids.has(a.id));
    }
    attempts = attempts.slice(0, limit);
  }
  if (!attempts.length) return { error: 'VALIDATION_ERROR', message: '没有可推送的已生效成绩' };

  const records = attempts.map((a) => training.buildScoreRecord(DB, a, { detail: !!b.detail }));
  const { pushId, body: payload, digest } = training.buildPushPayload(records, { pushId: prev ? prev.pushId : b.pushId });

  /* 联调用：只看报文不投递，便于对方按样例开发 */
  if (b.dryRun) {
    return {
      data: {
        pushId, dryRun: true, count: records.length, digest, payload,
        target: CONFIG.training.baseUrl || '', enabled: CONFIG.training.enabled
      }
    };
  }

  const log = prev || {
    pushId, trigger: opts.trigger || 'manual', operatorId: me.id, operatorName: me.name,
    scoreCount: records.length, attemptIds: records.map((x) => x.attemptId),
    examIds: [...new Set(records.map((x) => x.examId))],
    status: 'pending', attempts: 0, lastAt: null, lastError: '',
    receiptStatus: '', digest, target: '', requestId: '', createdAt: iso(now())
  };
  if (prev) {
    log.scoreCount = records.length;
    log.attemptIds = records.map((x) => x.attemptId);
  }
  if (!prev) DB.trainingPushLogs.unshift(log);
  if (DB.trainingPushLogs.length > 200) DB.trainingPushLogs = DB.trainingPushLogs.slice(0, 200);
  save();

  const out = await dispatchTrainingPush(log, payload);
  audit(me.name, me.role, prev ? '重试成绩推送' : '推送成绩至实训平台', pushId,
    `${records.length} 条 → ${CONFIG.training.baseUrl || '(未配置地址)'}，结果 ${out.status}${out.lastError ? '：' + out.lastError : ''}`);
  save();
  return {
    data: {
      pushId: out.pushId, status: out.status, scoreCount: records.length,
      target: out.target, attempts: out.attempts, lastError: out.lastError,
      receiptStatus: out.receiptStatus || '', digest,
      enabled: CONFIG.training.enabled,
      trigger: log.trigger
    }
  };
}

/* ---------------- 成绩同步队列：自动入队、按 pushId 重放、退避重试 ----------------
 * 成绩同步是「实训平台依赖考试数据」的主链路（对接文档 §4.1）：
 *   成绩一生效即入队 → 定时投递 → 失败留痕 → 同一 pushId 按首次 attemptIds 重放（对端 scoreId 幂等覆盖）
 * 失败绝不回滚考试业务：队列只是留痕，学员照常看分。
 */
function enqueueTrainingAutoPush(attemptId) {
  if (!CONFIG.training.autoPush || !attemptId) return null;
  const a = DB.attempts.find((x) => x.id === attemptId);
  if (!a || a.status !== 'graded') return null;
  /* 同一条成绩已在某个批次里（含已送达/已确认）则不重复入队，避免重复推送 */
  const dup = DB.trainingPushLogs.find((l) => Array.isArray(l.attemptIds) && l.attemptIds.includes(attemptId));
  if (dup) return dup;
  const log = {
    pushId: uid('tp'),
    trigger: 'auto',
    operatorId: 'system',
    operatorName: '系统自动',
    scoreCount: 1,
    attemptIds: [attemptId],
    examIds: [a.examId],
    status: 'pending',
    attempts: 0,
    lastAt: null,
    lastError: '',
    receiptStatus: '',
    digest: '',
    target: '',
    requestId: '',
    createdAt: iso(now())
  };
  DB.trainingPushLogs.unshift(log);
  if (DB.trainingPushLogs.length > 200) DB.trainingPushLogs = DB.trainingPushLogs.slice(0, 200);
  save();
  return log;
}

/** 按流水重放一个批次：重试沿用同一 pushId，成绩记录重新从 DB 组装（口径唯一） */
async function pushTrainingLog(log) {
  const ids = new Set(log.attemptIds || []);
  const attempts = DB.attempts.filter((a) => ids.has(a.id) && a.status === 'graded');
  if (!attempts.length) {
    log.status = 'dead';
    log.lastError = '批次内成绩均已失效（非 graded），不再投递';
    log.lastAt = iso(now());
    save();
    return log;
  }
  const records = attempts.map((a) => training.buildScoreRecord(DB, a));
  const { body: payload, digest } = training.buildPushPayload(records, { pushId: log.pushId });
  log.digest = digest;
  log.scoreCount = records.length;
  return dispatchTrainingPush(log, payload);
}

/**
 * 队列冲刷：只处理待投递/失败的批次，按退避间隔节流；达到上限进死信（dead）等人处理。
 * @param {{only?:string[]}} opts only=指定 pushId（管理端手工重试用）
 */
async function flushTrainingQueue(opts = {}) {
  const t = CONFIG.training;
  if (!t.enabled || !t.baseUrl) return { skipped: true, reason: t.enabled ? 'no_base_url' : 'disabled', pushed: 0 };
  const only = Array.isArray(opts.only) ? opts.only : [];
  const delays = Array.isArray(t.retryDelaysMs) && t.retryDelaysMs.length ? t.retryDelaysMs : [5000, 30000, 120000, 600000, 3600000];
  const list = DB.trainingPushLogs.filter((l) => {
    if (only.length && !only.includes(l.pushId)) return false;
    return ['pending', 'failed'].includes(l.status);
  });
  let pushed = 0;
  for (const log of list) {
    if (Number(log.attempts || 0) >= Number(t.maxAttempts || 6)) {
      log.status = 'dead';
      log.lastError = `已达最大重试次数 ${t.maxAttempts}，转人工处理`;
      save();
      continue;
    }
    /* 退避：距上次尝试不足间隔则本轮跳过（首次投递不等待） */
    if (Number(log.attempts || 0) > 0 && log.lastAt) {
      const gap = delays[Math.min(Number(log.attempts) - 1, delays.length - 1)];
      if (Date.now() - new Date(log.lastAt).getTime() < gap) continue;
    }
    await pushTrainingLog(log);
    pushed += 1;
  }
  return { pushed, scanned: list.length };
}

/* ---------------- 推送对账：以流水与回执为准，缺哪条补哪条 ---------------- */
function reconcileTraining() {
  const pushed = new Set();
  DB.trainingPushLogs.forEach((l) => (l.attemptIds || []).forEach((id) => pushed.add(id)));
  const graded = DB.attempts.filter((a) => a.status === 'graded');
  const missing = graded
    .filter((a) => !pushed.has(a.id))
    .map((a) => ({ attemptId: a.id, examId: a.examId, userId: a.userId, scoreId: training.scoreIdOf(a.id) }));
  const awaitingReceipt = DB.trainingPushLogs
    .filter((l) => ['delivered', 'acknowledged'].includes(l.status) && !l.receiptStatus)
    .map((l) => ({ pushId: l.pushId, status: l.status, scoreCount: l.scoreCount, lastAt: l.lastAt }));
  const rejected = DB.trainingPushLogs
    .filter((l) => l.receiptStatus === 'rejected' || l.status === 'dead')
    .map((l) => ({ pushId: l.pushId, status: l.status, receiptStatus: l.receiptStatus || '', lastError: l.lastError }));
  return {
    at: iso(now()),
    gradedCount: graded.length,
    pushedCount: pushed.size,
    missingCount: missing.length,
    missing,
    awaitingReceipt,
    rejected,
    receiptCount: DB.trainingReceipts.length,
    consistent: missing.length === 0 && rejected.length === 0
  };
}

/* ---------------- 定时任务：推送重试 + 自学平台事件对账 ---------------- */
let lastReconcileDay = '';
let lastThreeReconcileDay = '';
function startIntegrationTimers() {
  /* 实训推送队列：每 30 秒扫一次，未配置对端时立即返回，不产生任何网络请求 */
  setInterval(() => {
    flushTrainingQueue().catch((e) => logLine(`[TRAINING] 队列冲刷异常 ${e.message}`));
  }, Number(process.env.YJ_TRAINING_QUEUE_INTERVAL_MS || 30000)).unref?.();

  /* 自学平台对账：每天 reconcileAt（默认 03:47）跑一次，只补不改、可重复执行 */
  setInterval(() => {
    const cfg = CONFIG.learningPeer;
    if (!cfg.enabled || !cfg.reconcileEnabled) return;
    const d = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    if (hm !== String(cfg.reconcileAt || '03:47') || lastReconcileDay === day) return;
    lastReconcileDay = day;
    peerLearning.reconcile().catch((e) => logLine(`[PEER] 对账异常 ${e.message}`));
  }, 60000).unref?.();

  /* 三平台：成绩发件箱投递器（独立于业务进程运行）+ 每日对账与告警巡检 */
  const t3 = CONFIG.threePlatform;
  if (!t3.enabled) return;
  peerThree.start({ intervalMs: t3.outboxIntervalMs });
  setInterval(() => {
    const d = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    if (hm !== String(t3.reconcileAt || '03:47') || lastThreeReconcileDay === day) return;
    lastThreeReconcileDay = day;
    try {
      const r = peerThree.reconcile();
      logLine(`[THREE] 每日对账完成：扫描 ${r.scanned} 份成绩、补写 ${r.enqueued} 条事件`);
      /* H2：再按游标补拉一次自学平台的进度事件（先推后补，漏推靠这里自愈） */
      peerThree.pullFromLearning().then((p) => {
        if (p.pulled) logLine(`[THREE] 自学平台补拉：拉取 ${p.pulled} 条、落库 ${p.ingested} 条`);
      }).catch((e) => logLine(`[THREE] 补拉异常 ${e.message}`));
    } catch (e) {
      logLine(`[THREE] 对账异常 ${e.message}`);
    }
  }, 60000).unref?.();
  /* 告警巡检：四项指标每 5 分钟算一次，阈值先接日志，后续接监控平台（H4） */
  setInterval(() => { try { peerThree.evaluateAlerts(); } catch (e) { /* 告警失败不影响业务 */ } }, 300000).unref?.();
}

/* ---------------- 五平台约束：SSO 客户端 + 联调 Mock 认证中心（§7） ---------------- */
/*
 * 口令校验（§7.1）：生产由论坛统一认证中心校验，本平台不接触口令；
 * 联调环境支持两类账号：① 配置了 passwordHash 的独立账号（scrypt 加盐哈希校验）；
 * ② 无 passwordHash 的演示账号（回退到统一的 MOCK_PASSWORD）。
 * 数据库只保存 passwordHash（scrypt$N$r$p$salt$hash），不保存明文或可逆密文。
 */
const MOCK_PASSWORD = String(process.env.YJ_MOCK_PASSWORD || '');

/*
 * 无密码哈希历史账号的「演示口令」回退（安全加固 2026-12-19 / F-01）：
 * - 不再提供默认口令（原默认 123456 已移除，YJ_MOCK_PASSWORD 未配置时为空）；
 * - 默认关闭：仅当显式设置 YJ_ALLOW_LEGACY_DEMO_LOGIN=1、非生产环境、mock 模式且 YJ_MOCK_PASSWORD 非空时才允许；
 * - 生产环境（NODE_ENV=production）一律禁止回退；启动自检发现无哈希账号且未显式开启回退时拒绝启动。
 */
const LEGACY_DEMO_LOGIN = process.env.YJ_ALLOW_LEGACY_DEMO_LOGIN === '1'
  && process.env.NODE_ENV !== 'production'
  && CONFIG.sso.mode === 'mock'
  && !!MOCK_PASSWORD;

/*
 * 账号锁定已下线（2026-12-13）：原「连续输错 5 次锁定 15 分钟」的策略要求把 lockedUntil 写回用户记录，
 * 演示/验收环境里一旦被锁只能干等 15 分钟或直接改库，又没有自助解锁入口，反而把测试账号锁死。
 * 现在只拒绝本次口令并记审计，不累计失败次数、不写锁定时间；暴力尝试的拦截交由网关侧限流。
 * 历史库中的 failedAttempts / lockedUntil 字段保留（避免老数据迁移），登录成功时就地清零，
 * 因此旧库里已被锁定的账号会在下一次登录时自动恢复。
 */
/*
 * 登录失败限流（安全加固 2026-12-15）：
 * 账号锁定策略下线后，暴力破解只能靠网关限流；直连 BFF 部署时没有网关，这里补一层进程内滑动窗口限流。
 * 只限速、不锁号：同一账号 5 分钟内失败 ≥ 8 次，或同一来源 IP 5 分钟内失败 ≥ 20 次，后续尝试返回 429，
 * 窗口过后自动恢复；登录成功即清空该账号计数。阈值可用 YJ_LOGIN_MAX_FAIL_PER_ACCOUNT / YJ_LOGIN_MAX_FAIL_PER_IP 调整。
 * 来源 IP 必须取真实客户端 IP（nginx 反代下用 X-Real-IP，回退 X-Forwarded-For 最右一跳，最后才用 socket 地址）；
 * 否则所有用户都会共用 ip:127.0.0.1 这一个桶，任意账号连续输错就会把整站登录一起限流。
 */
const LOGIN_FAIL_WINDOW_MS = Math.max(10000, Number(process.env.YJ_LOGIN_FAIL_WINDOW_MS) || 5 * 60 * 1000);
const LOGIN_MAX_FAIL_ACCOUNT = Math.max(1, Number(process.env.YJ_LOGIN_MAX_FAIL_PER_ACCOUNT) || 8);
const LOGIN_MAX_FAIL_IP = Math.max(1, Number(process.env.YJ_LOGIN_MAX_FAIL_PER_IP) || 20);
const loginFails = new Map();
/** 真实来源 IP：X-Real-IP（反代覆写，不可伪造）→ X-Forwarded-For 最右一跳（反代追加）→ socket 地址 */
function requestClientIp(req) {
  const real = String((req.headers && req.headers['x-real-ip']) || '').trim();
  if (real) return real;
  const xff = String((req.headers && req.headers['x-forwarded-for']) || '').trim();
  if (xff) {
    const hops = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return (req.socket && req.socket.remoteAddress) || '';
}
function loginFailKeys(ip, account) {
  const keys = [];
  if (ip) keys.push({ key: `ip:${String(ip).slice(0, 64)}`, max: LOGIN_MAX_FAIL_IP });
  const acc = String(account || '').trim().toLowerCase().slice(0, 128);
  if (acc) keys.push({ key: `acc:${acc}`, max: LOGIN_MAX_FAIL_ACCOUNT });
  return keys;
}
function loginThrottled(ip, account) {
  const t = Date.now();
  if (loginFails.size > 5000) for (const [k, v] of loginFails) if (v.resetAt < t) loginFails.delete(k);
  return loginFailKeys(ip, account).some(({ key, max }) => {
    const rec = loginFails.get(key);
    return !!rec && rec.resetAt > t && rec.count >= max;
  });
}
function loginFailRecord(ip, account) {
  const t = Date.now();
  for (const { key } of loginFailKeys(ip, account)) {
    const rec = loginFails.get(key);
    if (!rec || rec.resetAt <= t) loginFails.set(key, { count: 1, resetAt: t + LOGIN_FAIL_WINDOW_MS });
    else rec.count += 1;
  }
}
function loginFailReset(account) {
  const acc = String(account || '').trim().toLowerCase().slice(0, 128);
  if (acc) loginFails.delete(`acc:${acc}`);
}
/** 依据账号是否存在、是否停用、口令是否匹配给出判定；通过后刷新登录时间与来源 IP */
function verifyAccount(u, pwd, ip) {
  if (!u) return { ok: false, reason: 'bad' };
  if (u.status === 'disabled') return { ok: false, reason: 'disabled' };
  /* 无 passwordHash 的历史/演示账号默认一律拒绝登录（fail-closed）；
     只有显式开启 YJ_ALLOW_LEGACY_DEMO_LOGIN=1 的非生产联调环境才允许回退比对 YJ_MOCK_PASSWORD（已无默认值）。 */
  const ok = u.passwordHash
    ? verifyPassword(pwd, u.passwordHash)
    : (LEGACY_DEMO_LOGIN && timingSafeEqualStr(String(pwd || ''), MOCK_PASSWORD));
  if (!ok) return { ok: false, reason: 'bad' };
  /* 清理历史锁定痕迹（老库可能残留 failedAttempts / lockedUntil） */
  u.failedAttempts = 0;
  u.lockedUntil = null;
  u.lastLoginAt = iso(now());
  u.lastLoginIp = ip || '';
  return { ok: true, reason: 'ok' };
}
const ssoCodes = new Map();
const ssoTokens = new Map();
const ssoStates = new Map();
function ssoUserInfo(u) {
  return {
    userId: u.id,
    studentNo: u.studentNo || (u.role === 'student' ? u.account : null),
    realName: u.name,
    roles: [u.role],
    permissions: u.permissions || ROLE_PERMISSIONS[u.role] || [],
    organizationId: u.organizationId || null,
    classId: u.classId || null
  };
}

/** 认证通过后统一下发授权码（§7.2.4：口令路径与预置凭据路径共用出口） */
function finishConsent(req, res, u, redirectUri, state, detail) {
  audit(u.name, u.role, '统一认证登录', u.id, detail);
  const code = crypto.randomBytes(12).toString('hex');
  ssoCodes.set(code, { userId: u.id, redirectUri, exp: Date.now() + 5 * 60000 });
  const joiner = redirectUri.includes('?') ? '&' : '?';
  return ok(res, { redirect: `${redirectUri}${joiner}code=${code}&state=${encodeURIComponent(state)}` });
}

/* ---------------- 谷歌账号登录（可选 IdP，授权码 + PKCE） ---------------- */
const googleStates = new Map();
const googleTickets = new Map();
const G_STATE_TTL = 10 * 60 * 1000;
const G_TICKET_TTL = 2 * 60 * 1000;

function gSweep() {
  const t = Date.now();
  for (const [k, v] of googleStates) if (v.exp < t) googleStates.delete(k);
  for (const [k, v] of googleTickets) if (v.exp < t) googleTickets.delete(k);
}

function reqScheme(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'https') return 'https';
  return req.socket && req.socket.encrypted ? 'https' : 'http';
}

/**
 * 统一登录的对外基址（M1）
 *
 * 授权入口 `/sso/oauth/authorize` 由本服务提供，但调用方可能来自网关域或对端域：
 * 返回相对路径时会被拼到「调用方所在域名」下（实测网关域 `/sso/*` 落到论坛页面、考试平台旧版 404）。
 * 因此这里一律产出绝对地址——优先 YJ_SSO_PUBLIC_BASE（生产固定填公网地址），缺省按请求 Host 推导，
 * 与 googleRedirectUri 同口径；回调地址也走同一基址，保证 authorize 与 exchange 的 redirect_uri 一致。
 */
function ssoPublicBase(req) {
  const fixed = String(CONFIG.sso.publicBase || '').replace(/\/+$/, '');
  if (fixed) return fixed;
  return `${reqScheme(req)}://${req.headers.host || '127.0.0.1'}`;
}

/**
 * 详情页「学习进度」视图（对应《平台对接方案调研》断点 2：准入页没有学习进度的展示位）
 *
 * 改造前只有 decision=deny 时前端才拿得到 progress/unlockThreshold，allow 与 skip 在页面上都是空白：
 * 学员看不出这场考试有没有接自学平台，教师也分不清「已达标」与「压根没接」。
 * 这里把闸门结果统一成固定形状，source 明确区分两种来源，前端按同一套字段渲染：
 *   source=learning  已接入，progress/unlockThreshold 有效（实时回源结果，不是本地缓存）
 *   source=none      本场不参与学习闸门（未接入对端通道 / 试卷未绑定课程）
 */
function eligibilityView(elig, exam, courseName) {
  const e = elig || {};
  const decision = ['allow', 'deny', 'pending'].includes(e.decision) ? e.decision : 'skip';
  const gated = decision !== 'skip';
  const asNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    decision,
    skipped: gated ? '' : String(e.skipped || ''),
    source: gated ? String(e.source || 'learning') : 'none',
    courseId: String(e.courseId || ''),
    courseName: String(courseName || (exam && exam.courseName) || ''),
    progress: gated ? asNum(e.progress) : null,
    unlockThreshold: gated ? asNum(e.unlockThreshold) : null,
    completed: gated ? e.completed === true : null,
    completedChapters: gated ? asNum(e.completedChapters) : null,
    totalChapters: gated ? asNum(e.totalChapters) : null,
    /* 回源耗时与 requestId 都要下发：线上排障时这是唯一能把页面现象和网关日志对上号的字段 */
    elapsedMs: asNum(e.elapsedMs),
    requestId: String(e.requestId || ''),
    learningUrl: String(e.learningUrl || ''),
    message: String(e.message || ''),
    upstream: e.upstream ? { code: String(e.upstream.code || ''), message: String(e.upstream.message || '') } : null,
    checkedAt: iso(now())
  };
}

/** 谷歌控制台登记的回调地址；未显式配置时按当前请求主机推导 */
function googleRedirectUri(req) {
  return CONFIG.google.redirectUri || `${reqScheme(req)}://${req.headers.host || '127.0.0.1'}/sso/google/callback`;
}

function googleFingerprint(req) {
  return crypto.createHash('sha256')
    .update([quickLogin.clientIp(req), String(req.headers['user-agent'] || '').slice(0, 180)].join('|'))
    .digest('hex').slice(0, 32);
}

function redirect(res, location, extraCookies = []) {
  const cookies = extraCookies.concat('yj_g_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': cookies });
  res.end();
}

/** 登录页提示：把服务端原因带回前端，前端只展示固定文案 */
function loginError(res, code, message) {
  const q = new URLSearchParams({ google: 'error', google_error: code });
  if (message) q.set('google_msg', message.slice(0, 120));
  return redirect(res, `/yj/login?${q.toString()}`);
}

async function googleCallback(req, res, url) {
  const q = url.searchParams;
  if (q.get('error')) return loginError(res, String(q.get('error')), '谷歌账号授权未完成');
  const state = String(q.get('state') || '');
  const code = String(q.get('code') || '');
  gSweep();
  const rec = googleStates.get(state);
  googleStates.delete(state);
  if (!rec || rec.exp < Date.now()) return loginError(res, 'state_invalid', '登录状态已过期，请重试');
  /* state 必须与浏览器 Cookie 一致：阻断「把受害者会话绑到攻击者账号」的登录 CSRF */
  if (readCookie(req, 'yj_g_state') !== state) return loginError(res, 'state_mismatch', '登录状态校验失败，请在同一个浏览器中重试');
  if (!code) return loginError(res, 'no_code', '谷歌未返回授权码');

  let claims;
  try {
    const tokens = await googleAuth.exchangeCode(CONFIG.google, {
      code,
      redirectUri: googleRedirectUri(req),
      codeVerifier: rec.verifier
    });
    claims = await googleAuth.verifyIdToken(CONFIG.google, tokens.id_token);
  } catch (e) {
    logLine(`google login failed: ${e.code || ''} ${e.message || e}`);
    return loginError(res, e.code || 'token_failed', e.message || '谷歌登录失败');
  }

  let ident;
  try {
    ident = googleAuth.mapIdentity(CONFIG.google, claims);
  } catch (e) {
    logLine(`google identity rejected: ${claims.email} ${e.code} ${e.message}`);
    return loginError(res, e.code || 'not_allowed', e.message);
  }

  /* 账号匹配顺序：已绑定的 googleSub → 显式映射/自动开户得到的 account */
  let u = DB.users.find((x) => x.googleSub && x.googleSub === claims.sub)
    || DB.users.find((x) => x.account === ident.account);
  if (!u) {
    /* 显式邮箱映射由管理员授权，首次登录时按映射账号开户；域名自动开户受 autoProvision 约束 */
    const role = ROLE_PERMISSIONS[ident.role] ? ident.role : 'student';
    u = {
      id: uid('u'),
      account: ident.account,
      name: String(claims.name || ident.email.split('@')[0]).slice(0, 32),
      role,
      roles: [role],
      dept: '',
      avatarColor: '#1e5eff',
      completed: [],
      points: 0,
      studentNo: null,
      organizationId: '',
      classId: null,
      permissions: ROLE_PERMISSIONS[role].slice(),
      status: 'active',
      passwordHash: null,
      source: 'google',
      googleSub: claims.sub,
      createdAt: iso(now()),
      updatedAt: iso(now())
    };
    DB.users.push(u);
  }
  u.googleSub = claims.sub;
  u.googleEmail = ident.email;
  if (!u.name && claims.name) u.name = claims.name;
  setUserPerms(u);
  u.lastLoginAt = iso(now());
  u.lastLoginIp = quickLogin.clientIp(req);

  const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
  const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
  DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()) });
  if (DB.sessions.length > 200) DB.sessions = DB.sessions.slice(-100);
  audit(u.name, u.role, '谷歌账号登录', u.id, `google sub=${String(claims.sub).slice(0, 12)}… 邮箱=${ident.email} 方式=${ident.mode === 'mapped' ? '显式绑定' : '域名自动开户'}`);
  save();
  setRefreshCookie(req, res, refreshToken);

  /* 平台令牌不落 URL：只把 2 分钟有效的一次性票据带回 SPA，由前端换取令牌 */
  const ticket = crypto.randomBytes(24).toString('base64url');
  googleTickets.set(ticket, { userId: u.id, back: rec.back, exp: Date.now() + G_TICKET_TTL, fp: googleFingerprint(req) });
  return redirect(res, `/yj/sso/google?ticket=${ticket}`);
}

function googleLogin(req, res, url, method, p) {
  if (!googleAuth.configured(CONFIG.google)) {
    if (p === '/sso/google/start') return redirect(res, '/yj/login?google=unconfigured');
    return loginError(res, 'not_configured', '谷歌登录尚未配置 client_id / client_secret');
  }
  if (p === '/sso/google/start' && method === 'GET') {
    /* 保留用户在平台内的原始去向：优先取外层 SSO 的 state，其次取显式 redirect */
    const from = url.searchParams.get('from') || '';
    const rawBack = url.searchParams.get('redirect') || '';
    const outer = from ? ssoStates.get(from) : null;
    let back = '/yj/hall';
    if (outer && outer.exp > Date.now() && String(outer.redirect || '').startsWith('/')) back = outer.redirect;
    else if (rawBack.startsWith('/') && !rawBack.startsWith('//')) back = rawBack;

    gSweep();
    const state = crypto.randomBytes(24).toString('base64url');
    const pkce = googleAuth.createPkce();
    googleStates.set(state, { verifier: pkce.verifier, back, exp: Date.now() + G_STATE_TTL });
    const secure = reqScheme(req) === 'https' ? '; Secure' : '';
    const cookie = `yj_g_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
    res.writeHead(302, {
      Location: googleAuth.buildAuthUrl(CONFIG.google, {
        state,
        redirectUri: googleRedirectUri(req),
        codeChallenge: pkce.challenge
      }),
      'Cache-Control': 'no-store',
      'Set-Cookie': cookie
    });
    res.end();
    return;
  }
  if (p === '/sso/google/callback' && method === 'GET') {
    googleCallback(req, res, url).catch((e) => {
      logLine(`google callback error: ${e && e.message}`);
      try { loginError(res, 'unexpected', '谷歌登录出现异常，请重试'); } catch (err) { /* 响应已发送 */ }
    });
    return;
  }
  return fail(res, 'NOT_FOUND', '未知谷歌登录端点', 404);
}

/* 服务端拼装 HTML 时的转义工具（安全加固 2026-12-15）：
 * - escHtml：文本 / 属性上下文转义，防止账号、提示语等进入模板造成 XSS；
 * - jsonForScript：把数据安全嵌入 <script>，转义 < > & 与行分隔符，阻断 </script> 逃逸。 */
function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function jsonForScript(v) {
  return JSON.stringify(v === undefined ? null : v)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function ssoMock(req, res, url, method, p) {
  if (CONFIG.sso.mode !== 'mock') return fail(res, 'NOT_FOUND', '当前未启用 Mock 认证中心', 404);
  if (p === '/sso/oauth/authorize' && method === 'GET') {
    const redirectUri = url.searchParams.get('redirect_uri') || '';
    const state = url.searchParams.get('state') || '';
    /* §7.4 白名单外一律拒绝，避免授权码被引导到第三方地址 */
    if (!isAllowedRedirect(redirectUri, req)) return fail(res, 'VALIDATION_ERROR', '回调地址未登记，拒绝授权', 400);
    /*
     * 预置凭据（登录增强）：页面渲染时签发一次性票据，账号预填、密码只显示掩码。
     * 口令始终留在服务端；票据 120 秒、单次使用、绑定 IP+UA+state，换浏览器即失效。
     * manual=1 时回到纯手工表单（多账号演示/自动化用例走这条路径）。
     */
    const manual = url.searchParams.get('manual') === '1';
    const qUser = DB.users.find((x) => x.account === quickLogin.config().account);
    const quick = manual ? null : quickLogin.issueTicket(req, { state, user: qUser });
    const quickAuto = !!quick && (url.searchParams.get('quick') === '1' || quickLogin.config().autoLogin === 'always');
    const quickNote = quickLogin.config().note || '凭据由服务端凭据库托管，口令既不下发浏览器，也不出现在页面源码里';
    const googleOn = googleAuth.configured(CONFIG.google);
    const manualHref = `?response_type=code&client_id=${encodeURIComponent(CONFIG.sso.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=openid&state=${encodeURIComponent(state)}&manual=1`;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
    });
    res.end(`<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>警院统一认证中心</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
font-family:"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;color:#16202e;
background:radial-gradient(95% 75% at 10% 0%,#e7eefb 0%,#f3f6fb 44%,#edf1f7 100%);}
.card{width:432px;max-width:100%;background:#fff;border:1px solid #e6ecf6;border-radius:16px;
box-shadow:0 18px 48px rgba(20,40,80,.10);padding:30px 34px 22px}
.brand{display:flex;align-items:center;gap:11px}
.mark{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;color:#fff;
background:linear-gradient(140deg,#3d7bf0,#1450c8);box-shadow:0 4px 12px rgba(21,80,200,.32)}
.brand b{display:block;font-size:14.5px;letter-spacing:.4px}
.brand i{display:block;font-style:normal;font-size:8.8px;color:#94a3b8;letter-spacing:2.4px;margin-top:3px}
.rule{height:1px;background:#eef2f8;margin:19px 0 17px}
h1{font-size:19px;margin:0;font-weight:600;letter-spacing:-.2px}
.sub{font-size:11.6px;color:#6b7a90;line-height:1.85;margin:8px 0 18px}
label{display:block;font-size:11.4px;color:#415066;margin:0 0 6px;font-weight:600}
.field{margin-bottom:14px}
input{width:100%;height:42px;border:1px solid #dfe6f1;border-radius:9px;padding:0 12px;font-size:13px;
color:#16202e;background:#fbfcfe;outline:none;transition:.16s;font-family:inherit}
input:focus{border-color:#1657d6;background:#fff;box-shadow:0 0 0 3px rgba(22,87,214,.10)}
input::placeholder{color:#a9b5c6}
.err{display:none;font-size:11.6px;color:#c0392b;background:#fdeceb;border:1px solid #f7d5d1;
border-radius:8px;padding:8px 10px;margin:0 0 12px;line-height:1.6}
.err.on{display:block}
button{width:100%;height:42px;border:none;border-radius:9px;color:#fff;font-size:13.5px;font-weight:600;
letter-spacing:2px;cursor:pointer;font-family:inherit;
background:linear-gradient(120deg,#2f6fe4,#1657d6);box-shadow:0 6px 16px rgba(22,87,214,.24);transition:.16s}
button:hover{filter:brightness(1.05)}
button:disabled{opacity:.72;cursor:default;letter-spacing:0}
.vault{display:flex;gap:7px;align-items:flex-start;margin:-6px 0 13px;padding:8px 10px;border-radius:8px;
background:#f1f8f0;border:1px solid #d8e9d4;font-size:10.4px;color:#3f6b3a;line-height:1.7}
.vault svg{flex:none;margin-top:2px}
.vault span{display:block;color:#78906f}
.or{display:flex;align-items:center;gap:10px;margin:14px 0 11px;color:#a9b5c6;font-size:10.5px}
.or:before,.or:after{content:"";flex:1;height:1px;background:#eef2f8}
.gbtn{width:100%;height:42px;border:1px solid #dfe6f1;border-radius:9px;background:#fff;color:#2b3a50;
font-size:12.8px;font-weight:600;letter-spacing:.3px;display:flex;align-items:center;justify-content:center;
gap:9px;box-shadow:none;cursor:pointer;transition:.16s}
.gbtn:hover{background:#f7fafd;border-color:#c7d5e8;filter:none}
.gbtn:disabled{opacity:.62;cursor:not-allowed}
.other{margin:11px 0 0;text-align:center;font-size:10.8px}
.other a{color:#1657d6;text-decoration:none}
.other a:hover{text-decoration:underline}
.tip{margin-top:14px;background:#f6f9ff;border:1px dashed #cddffb;border-radius:8px;padding:8px 10px;
font-size:10.5px;color:#4a5f80;line-height:1.75}
.tip b{color:#1657d6}
.meta{margin-top:14px;padding-top:12px;border-top:1px solid #eef2f8;font-size:10.4px;color:#8a97a8;
display:flex;justify-content:space-between;gap:10px;line-height:1.7}
@media(max-width:480px){.card{padding:24px 20px 18px}.meta{flex-direction:column;gap:4px}}
</style></head>
<body>
<div class="card">
  <div class="brand">
    <div class="mark"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.2-2.9 7.7-7 9-4.1-1.3-7-4.8-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg></div>
    <div><b>警院统一认证中心</b><i>POLICE ACADEMY SSO</i></div>
  </div>
  <div class="rule"></div>
  <h1>登录统一身份账号</h1>
  <p class="sub">使用论坛（统一认证）账号的用户名或邮箱登录，认证通过后自动返回「警院智慧考试平台」，无需再次输入。</p>
  <form id="yjf" novalidate>
    <label for="acc">用户名或邮箱</label>
    <div class="field"><input id="acc" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="请输入用户名或邮箱" value="${escHtml(quick ? quick.account : '')}"></div>
    <label for="pwd">密码</label>
    <div class="field"><input id="pwd" type="password" autocomplete="current-password" placeholder="${quick ? '••••••••••' : '请输入登录密码'}"></div>
    ${quick ? `<div class="vault">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#3f8a36" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
      <div>${escHtml(quickNote)}<span>票据 ${Number(quick.ttl) || 0} 秒内有效、仅可使用一次，已绑定当前浏览器与登录会话</span></div>
    </div>` : ''}
    <div class="err" id="err"></div>
    <button id="btn" type="submit">${quickAuto ? '正在使用预置凭据登录…' : '登 录'}</button>
  </form>
  ${quick ? `<div class="other"><a href="${escHtml(manualHref)}">使用其他账号登录</a></div>` : ''}
  <div class="or"><span>或</span></div>
  <button type="button" class="gbtn" id="gbtn"${googleOn ? '' : ' disabled'}>
    <svg width="15" height="15" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M45.1 24.5c0-1.6-.1-2.8-.4-4H24v7.6h12c-.2 2-1.5 5-4.4 7l-.1.3 6.4 4.9.4.1c4-3.7 6.8-9.1 6.8-15.9z"/><path fill="#34A853" d="M24 46c5.9 0 10.9-1.9 14.5-5.3l-6.9-5.3c-1.9 1.3-4.4 2.2-7.6 2.2-5.6 0-10.4-3.7-12.1-8.8l-.3.1-6.6 5.1-.1.3C8.5 41 15.7 46 24 46z"/><path fill="#FBBC05" d="M11.9 28.8c-.5-1.4-.7-2.8-.7-4.3s.3-2.9.7-4.3l-.1-.3-6.7-5.2-.2.1C3.6 18.5 3 21.2 3 24.5s.7 6 2 8.7l6.9-4.4z"/><path fill="#EA4335" d="M24 11.4c3.9 0 6.6 1.7 8.1 3.1l5.9-5.8C34.3 5.3 29.3 3 24 3 15.7 3 8.5 8 5 15.3l6.9 5.3c1.7-5.1 6.5-9.2 12.1-9.2z"/></svg>
    ${googleOn ? '使用谷歌账号登录' : '使用谷歌账号登录（未配置）'}
  </button>
  ${googleOn ? '' : '<div class="other" style="margin-top:8px;color:#8a97a8">谷歌登录需先在服务端配置 client_id / client_secret</div>'}
  <div class="tip">联调环境（Mock 认证中心）：演示账号口令由管理员发放，页面不再明文展示；独立账号使用各自口令（服务端仅存 scrypt 加盐哈希）。生产环境由论坛平台校验，本平台不接触口令。</div>
  <div class="meta"><span>账号由教务统一发放</span><span>client_id=${escHtml(CONFIG.sso.clientId)}</span></div>
</div>
<script>
var REDIRECT = ${jsonForScript(redirectUri)};
var STATE = ${jsonForScript(state)};
/* 票据对象里只有一次性票据，不含口令；auto 为真时页面加载后自动提交 */
var QUICK = ${quick ? jsonForScript({ ticket: quick.ticket, account: quick.account, ttl: quick.ttl, auto: quickAuto }) : 'null'};
var form = document.getElementById('yjf');
var err = document.getElementById('err');
var btn = document.getElementById('btn');
var accEl = document.getElementById('acc');
var EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
var pwdEl = document.getElementById('pwd');
var gbtn = document.getElementById('gbtn');

function fail(msg) {
  err.textContent = msg;
  err.className = 'err on';
  btn.disabled = false;
  btn.textContent = '登 录';
}

/* 票据失效时退回手工口令，不让用户卡在死表单上 */
function dropQuick(msg) {
  QUICK = null;
  pwdEl.placeholder = '请输入登录密码';
  if (msg) fail(msg);
  pwdEl.focus();
}

function submit() {
  var acc = accEl.value.trim();
  var pwd = pwdEl.value;
  err.className = 'err';
  if (!acc) { fail('请输入用户名或邮箱'); return; }
  if (acc.indexOf('@') >= 0 && !EMAIL_RE.test(acc)) { fail('邮箱格式不正确，请检查后重试'); return; }
  var useQuick = !pwd && QUICK && acc === QUICK.account;
  if (!pwd && !useQuick) { fail('请输入密码，或改用页面下方的「使用其他账号登录」'); return; }
  var payload = { account: acc, redirect_uri: REDIRECT, state: STATE };
  if (useQuick) payload.quickTicket = QUICK.ticket; else payload.password = pwd;
  btn.disabled = true;
  btn.textContent = '正在校验身份…';
  fetch('/sso/oauth/consent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).then(function (r) { return r.json(); }).then(function (j) {
    if (j && j.code === 'OK' && j.data && j.data.redirect) { window.location.href = j.data.redirect; return; }
    if (j && j.code === 'QUICK_TICKET_INVALID') { dropQuick(j.message); return; }
    fail((j && j.message) || '登录失败，请稍后重试');
  }).catch(function () {
    fail('无法连接认证中心，请检查网络后重试');
  });
}

form.addEventListener('submit', function (e) { e.preventDefault(); submit(); });

/* 用户开始手动输入即取消自动提交，避免覆盖正在输入的内容 */
function cancelAuto() { if (QUICK) QUICK.auto = false; }
accEl.addEventListener('input', cancelAuto);
pwdEl.addEventListener('input', cancelAuto);

if (gbtn) {
  gbtn.addEventListener('click', function () {
    if (gbtn.disabled) return;
    window.location.href = '/sso/google/start?from=' + encodeURIComponent(STATE);
  });
}

if (QUICK && QUICK.auto) {
  setTimeout(function () { if (QUICK && QUICK.auto) submit(); }, 280);
} else {
  btn.focus();
}
</script>
</body></html>`);
    return;
  }
  /* 授权码下发：账号口令由认证中心校验，平台只接收授权码（§7.1、§7.2.4） */
  if (p === '/sso/oauth/consent' && method === 'POST') {
    body(req).then((b) => {
      const redirectUri = String(b.redirect_uri || '');
      const state = String(b.state || '');
      if (!isAllowedRedirect(redirectUri, req)) return fail(res, 'VALIDATION_ERROR', '回调地址未登记，拒绝下发授权码', 400);
      const account = String(b.account || '').trim();
      if (isEmailLoginId(account) && !LOGIN_EMAIL_RE.test(account)) {
        return fail(res, 'VALIDATION_ERROR', '邮箱格式不正确，请检查后重试', 400);
      }

      /*
       * 预置凭据路径：只认一次性票据，不接收口令。
       * 票据在页面渲染时签发，绑定 IP+UA+state，单次使用；核销后再复核账号哈希，
       * 防止「口令在别处被重置」后旧票据仍然可用。
       */
      if (b.quickTicket) {
        const used = quickLogin.consumeTicket(b.quickTicket, req, { state, account });
        if (!used.ok) {
          audit(account || '未知账号', 'guest', '预置凭据登录失败', account, quickLogin.REASON_TEXT[used.reason] || '票据校验失败');
          return fail(res, 'QUICK_TICKET_INVALID', quickLogin.REASON_TEXT[used.reason] || '预置凭据已失效，请手动输入口令', 401);
        }
        const qu = DB.users.find((x) => x.account === used.account);
        if (!qu || !quickLogin.bindingValid(qu)) {
          audit(qu ? qu.name : used.account, qu ? qu.role : 'guest', '预置凭据登录失败', used.account, '账号已停用或口令哈希已变更');
          return fail(res, 'QUICK_TICKET_INVALID', '预置凭据已失效（账号状态或口令已变更），请手动输入口令', 401);
        }
        return finishConsent(req, res, qu, redirectUri, state, '预置凭据（服务端托管，口令未下发浏览器）');
      }

      const u = findUserByLoginId(account);
      const consentIp = requestClientIp(req);
      if (loginThrottled(consentIp, account)) {
        audit(account, 'guest', '统一认证登录限流', account, '登录失败次数过多，已临时限流');
        return fail(res, 'TOO_MANY_REQUESTS', '登录尝试过于频繁，请稍后再试', 429);
      }
      const verdict = verifyAccount(u, String(b.password || ''), consentIp);
      if (!verdict.ok) {
        if (u) save();
        loginFailRecord(consentIp, account);
        const msg = verdict.reason === 'disabled'
          ? '账号已停用，请联系管理员'
          : '账号或密码不正确（支持用户名或邮箱登录）';
        audit(u ? u.name : account, u ? u.role : 'guest', '统一认证登录失败', u ? u.id : account, msg);
        return fail(res, 'AUTH_REQUIRED', msg, 401);
      }
      loginFailReset(account);
      save();
      return finishConsent(req, res, u, redirectUri, state, `账号 ${u.account} · 口令方式 ${u.passwordHash ? '独立口令（scrypt）' : '联调演示口令（显式回退）'}`);
    }).catch(() => fail(res, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制', 413));
    return;
  }
  if (p === '/sso/oauth/token' && method === 'POST') {
    body(req).then((b) => {
      const rec = ssoCodes.get(b.code || '');
      ssoCodes.delete(b.code || '');
      if (!rec || rec.exp < Date.now()) return fail(res, 'AUTH_REQUIRED', '授权码无效、过期或已使用', 400);
      const clientOk = timingSafeEqualStr(b.clientId || b.client_id || '', CONFIG.sso.clientId)
        && timingSafeEqualStr(b.clientSecret || b.client_secret || '', CONFIG.sso.clientSecret);
      if (!clientOk) {
        return fail(res, 'AUTH_REQUIRED', '客户端凭证无效', 401);
      }
      /* RFC 6749 §4.1.3：换票时的 redirect_uri 必须与授权时一致 */
      if (b.redirect_uri && b.redirect_uri !== rec.redirectUri) return fail(res, 'VALIDATION_ERROR', '回调地址与授权时不一致', 400);
      const at = 'at_' + crypto.randomBytes(16).toString('hex');
      const rt = 'rt_' + crypto.randomBytes(16).toString('hex');
      ssoTokens.set(at, { userId: rec.userId, exp: Date.now() + 7200 * 1000 });
      return raw(res, 200, { access_token: at, token_type: 'Bearer', expires_in: 7200, refresh_token: rt, scope: 'openid exam' });
    }).catch(() => fail(res, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制', 413));
    return;
  }
  if (p === '/sso/oauth/userinfo' && method === 'GET') {
    const at = (req.headers.authorization || '').replace('Bearer ', '');
    const rec = ssoTokens.get(at);
    if (!rec || rec.exp < Date.now()) return fail(res, 'AUTH_TOKEN_EXPIRED', '访问令牌无效或已过期', 401);
    const u = userById(rec.userId);
    if (!u) return fail(res, 'NOT_FOUND', '用户不存在', 404);
    return raw(res, 200, ssoUserInfo(u));
  }
  return fail(res, 'NOT_FOUND', '未知认证端点', 404);
}

/* ---------------- 路由 ---------------- */
/* §14：跨域由部署方确认。默认同源部署不带 CORS 头；需要跨域时用 YJ_CORS_ORIGINS 显式列白名单
   （新增 httpOnly Cookie 后不能再回 `*`，否则浏览器会拒绝携带凭证）
   P1-03：App 壳页面来源（Capacitor 两端统一 https://localhost、鸿蒙 ArkWeb 实测来源）单独走 YJ_CORS_APP_ORIGINS：
   App 不使用 Cookie 凭证（刷新令牌走 Authorization + 响应体），因此不返回 Access-Control-Allow-Credentials；
   两套来源都允许 Authorization / X-Client-Platform 请求头。 */
const CORS_ORIGINS = (process.env.YJ_CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const CORS_APP_ORIGINS = (process.env.YJ_CORS_APP_ORIGINS || 'https://localhost,resource://rawfile')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
/* X-YJ-Actor：混合包（离线 App + 在线同步）反馈问题身份透传，仅服务账号请求解析，见 v2-mobile-domain.js */
const CORS_ALLOW_HEADERS = 'Content-Type,Authorization,X-Platform-Key,X-Client-Platform,X-Request-Id,X-YJ-Actor';
function corsHeaders(res) {
  const origin = (res.req && res.req.headers.origin) || '';
  if (!origin) return {};
  if (CORS_ORIGINS.includes(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
      'Vary': 'Origin'
    };
  }
  if (CORS_APP_ORIGINS.includes(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
      'Access-Control-Max-Age': '600',
      'Vary': 'Origin'
    };
  }
  return {};
}

function json(res, httpCode, body) {
  const rid = res.rid || crypto.randomUUID().slice(0, 8);
  const data = JSON.stringify(Object.assign({ requestId: rid }, body));
  res.writeHead(httpCode, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Expose-Headers': 'X-Request-Id',
    'X-Request-Id': rid,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer'
  }, corsHeaders(res)));
  res.end(data);
}
/* §10.1 统一响应：code/message/data/requestId */
const ok = (res, data) => json(res, 200, { code: 'OK', message: 'success', data });
const fail = (res, code, msg, httpCode = 200) => json(res, httpCode, { code, message: msg, data: null });
/* OAuth 协议端点按 RFC 6749 返回原始载荷（不做平台信封，保证与真实认证中心互通） */
const raw = (res, httpCode, body) => {
  const rid = res.rid || crypto.randomUUID().slice(0, 8);
  res.writeHead(httpCode, { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-Id': rid, 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

/**
 * 读取请求体并保留原始字节。
 * 对端层 / 网关 L2 签名覆盖的都是「实际收到的字节」，验签不能用 JSON.stringify 重新序列化的结果
 * （改一个空格签名即失效，文档 §6.3）——因此这里缓存 raw，供验签与业务解析共用同一次读取。
 */
/* 请求体上限（安全加固 2026-12-15）：防止超大 JSON / 上传包耗尽内存（DoS）。
 * 默认 32MB（学习方案压缩包以 base64 上传，需留出余量），可用 YJ_MAX_BODY_BYTES 调整。 */
const MAX_BODY_BYTES = Math.max(64 * 1024, Number(process.env.YJ_MAX_BODY_BYTES) || 32 * 1024 * 1024);
function bodyRaw(req) {
  if (req.__bodyRaw) return Promise.resolve(req.__bodyRaw);
  return new Promise((resolve) => {
    let raw = '';
    let size = 0;
    let tooLarge = false;
    const done = () => {
      let json = {};
      if (!tooLarge) {
        try { json = raw ? JSON.parse(raw) : {}; } catch { json = {}; }
      }
      req.__bodyRaw = { raw, json, tooLarge };
      resolve(req.__bodyRaw);
    };
    req.on('data', (c) => {
      if (tooLarge) return;
      size += Buffer.byteLength(c);
      if (size > MAX_BODY_BYTES) { tooLarge = true; raw = ''; return; }
      raw += c;
    });
    req.on('end', done);
    req.on('error', done);
  });
}
function body(req) {
  return bodyRaw(req).then((x) => {
    if (x.tooLarge) throw new HttpError('PAYLOAD_TOO_LARGE', '请求体超过大小限制', 413);
    return x.json;
  });
}

/* ---------- §7.2.4 刷新令牌承载：httpOnly Cookie，前端不持有长期凭证 ---------- */
const RT_COOKIE = 'yj_rt';
const RT_MAX_AGE = 7 * 24 * 3600;
function readCookie(req, name) {
  const parts = String(req.headers.cookie || '').split(';');
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
function setRefreshCookie(req, res, token, maxAge = RT_MAX_AGE) {
  const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || !!req.socket.encrypted;
  const cookie = `${RT_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : cookie);
}

/* ---------- App 壳会话通道（P1-03）----------
 * 背景：App 壳内页面 origin（https://localhost）与 API 域名不同站，SameSite=Lax 的刷新 Cookie 不会随跨站请求发送，
 * 因此 2 小时后无法续期。App 客户端（X-Client-Platform: android | ios | harmony）改为：
 *   1) 刷新令牌在 HTTPS 响应体下发与轮换（仅 App 头且链路为 https），由客户端存入原生安全存储；
 *   2) 刷新只认请求体里的 refreshToken，不再读写 Cookie；旧令牌轮换后立即失效，被重复使用即吊销该用户全部会话；
 *   3) Web 形态（无 App 头 / web）行为完全不变：httpOnly Cookie + 同源。
 * 防降级：App 头但链路非 HTTPS 时拒绝签发（本机联调可显式设 YJ_APP_ALLOW_INSECURE_HTTP=1）。 */
const APP_PLATFORMS = new Set(['android', 'ios', 'harmony']);
function clientPlatform(req) {
  const v = String(req.headers['x-client-platform'] || '').trim().toLowerCase();
  return APP_PLATFORMS.has(v) ? v : 'web';
}
function isAppClient(req) {
  return clientPlatform(req) !== 'web';
}
function appChannelSecure(req) {
  return process.env.YJ_APP_ALLOW_INSECURE_HTTP === '1' || reqScheme(req) === 'https';
}
/** 会话签发：Web 下发 httpOnly Cookie；App 把 refreshToken 放响应体（不设 Cookie）
 *  platformOverride（P1-10）：exchange 以 state 记录的平台为准兜底，防止 App 流程的回跳 WebView 漏带 X-Client-Platform */
function grantSession(req, res, payload, refreshToken, platformOverride) {
  const platform = platformOverride || clientPlatform(req);
  if (platform !== 'web') {
    return Object.assign({}, payload, { refreshToken, refreshExpiresIn: RT_MAX_AGE, platform });
  }
  setRefreshCookie(req, res, refreshToken);
  return payload;
}
/** App 头但非 HTTPS：拒绝签发会话令牌（400），避免刷新令牌在明文链路泄露 */
function rejectInsecureApp(req, res) {
  if (isAppClient(req) && !appChannelSecure(req)) {
    fail(res, 'INSECURE_TRANSPORT', 'App 端请通过 HTTPS 访问', 400);
    return true;
  }
  return false;
}

/* §7.4 回调地址白名单：只允许本平台回调路径 + 当前主机（或 YJ_SSO_REDIRECT_HOSTS 追加的主机）
 * 规范契约回调 /api/v1/exam/auth/oauth/callback（接入说明 §4.1）与历史 SPA 回调并行放行；
 * P1-10：App 壳回跳（自定义 scheme，如 cn.edu.jy.exam://sso/callback）只认 YJ_SSO_APP_REDIRECTS 白名单逐字符匹配 */
function isAllowedRedirect(uri, req) {
  if (!uri) return false;
  if (CONFIG.sso.appRedirects.includes(uri)) return true;
  let u;
  try {
    u = new URL(uri, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    return false;
  }
  const sameOrigin = u.host === (req.headers.host || '');
  const pathOk = [CONFIG.sso.redirectPath, interop.CALLBACK_PATH].includes(u.pathname);
  return pathOk && (sameOrigin || CONFIG.sso.redirectHosts.includes(u.host));
}

/* ---------------- 静态资源 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

/* SPA 页面路径段（与 routes.tsx 的路由表保持一致）：用于缺失 /yj 前缀时的 302 自愈。
 * 注意 /sso 下的 oauth/google 是服务端端点，在更早的分支已处理，这里只兜 /sso/callback 等前端路由。 */
const SPA_PAGE_SEG = new Set([
  'login', 'hall', 'wrong', 'admission', 'workbench', 'ai-bank', 'doclib',
  'publish', 'grading', 'scores', 'manage', 'audit', 'exam', 'result', 'stats', 'answer', 'sso'
]);

function serveStatic(req, res, pathname) {
  /* 安全加固：静态资源响应统一附加基础安全响应头（HTML 由 Vite 构建，页面内含首帧内联脚本，故 CSP 允许 inline 脚本；
     仍禁用 object/base 外链/外部脚本源，降低 XSS 与点击劫持面）。 */
  const secHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    /* AI 助手客户端直连 DeepSeek：connect-src 额外放行大模型域名（apiKey/baseUrl 由 /teacher/ai-client-config 下发） */
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'self'; base-uri 'self'; object-src 'none'"
  };
  // React Router basename 为 /yj，根路径直接 302 进平台
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(302, Object.assign({ Location: '/yj/login' }, secHeaders));
    res.end();
    return true;
  }
  if (!fs.existsSync(DIST)) {
    res.writeHead(503, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, secHeaders));
    res.end('<h3>前端产物缺失</h3><p>请先执行 build-front.bat 生成 dist 目录。</p>');
    return true;
  }
  /* 防目录穿越（安全加固）：
     - 非法百分号编码 / 含 NUL 的路径直接 404，不再抛出未捕获异常；
     - 用 path.resolve 归一化后按「目录 + 分隔符」前缀判断，避免 dist 同前缀兄弟目录（如 dist-old）绕过；
     - 越界一律 404，不回退 index.html（避免把探测请求伪装成页面）。 */
  const DIST_ROOT = path.resolve(DIST);
  let rel = '';
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch (e) {
    res.writeHead(400, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, secHeaders));
    res.end('400 Bad Request');
    return true;
  }
  if (rel.includes('\0')) {
    res.writeHead(400, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, secHeaders));
    res.end('400 Bad Request');
    return true;
  }
  let file = path.resolve(DIST_ROOT, rel);
  if (file !== DIST_ROOT && !file.startsWith(DIST_ROOT + path.sep)) {
    res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, secHeaders));
    res.end('404 Not Found');
    return true;
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    // 带扩展名的资源不存在 -> 404；其余当作前端路由，回退 index.html
    const looksLikeAsset = /\.[a-z0-9]{2,5}$/i.test(pathname);
    if (looksLikeAsset && stat === null) {
      res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, secHeaders));
      res.end('404 Not Found');
      return true;
    }
    file = path.join(DIST_ROOT, 'index.html');
    try {
      stat = fs.statSync(file);
    } catch (e) {
      res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, secHeaders));
      res.end('index.html missing');
      return true;
    }
  }
  const ext = path.extname(file).toLowerCase();
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, Object.assign({ ETag: etag }, secHeaders));
    res.end();
    return true;
  }
  const headers = Object.assign({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    ETag: etag,
    /* P1-08：入口页、Service Worker、PWA 清单不缓存，避免发版后拿到旧壳 / 旧 SW；其余静态资源沿用 7 天缓存 */
    'Cache-Control': ext === '.html' || rel === 'sw.js' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=604800'
  }, secHeaders);
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

/* ---------------- 主观题 AI 评分辅助：结果对外视图 / 分数重算 ---------------- */

/**
 * 历史答卷补触发：功能上线前已交卷、仍处于待阅卷的答卷没有 aiGrading 记录。
 * 学生打开成绩单或教师打开阅卷详情时惰性初始化一次并入队；已处于 AI 终态但尚未生效的历史答卷
 * 直接按新规则自动生效（无需教师确认）；进行中的等待队列完成即可。
 */
function ensureLegacyAiGrading(a) {
  if (!a || a.status !== 'submitted') return;
  if (!(a.details || []).some((d) => d.type === 'essay')) return;
  const currentStatus = a.aiGrading && a.aiGrading.status;
  const terminal = [AI_GRADING_STATUS.DONE, AI_GRADING_STATUS.PARTIAL, AI_GRADING_STATUS.FAILED, AI_GRADING_STATUS.DISABLED];
  if (terminal.includes(currentStatus)) {
    try { finalizeAttemptAfterAi(a, currentStatus); } catch (e) {
      logLine(`[AI-GRADING] 历史答卷自动生效异常 attempt=${a.id} ${e && e.message ? e.message : e}`);
    }
    return;
  }
  if (currentStatus && currentStatus !== AI_GRADING_STATUS.NONE) return;
  try {
    const st = aiGrader.prepare(a);
    save();
    if (st === AI_GRADING_STATUS.PENDING) aiGrader.enqueue(a.id);
    else if (terminal.includes(st)) finalizeAttemptAfterAi(a, st);
  } catch (e) {
    logLine(`[AI-GRADING] 历史答卷补触发异常 attempt=${a.id} ${e && e.message ? e.message : e}`);
  }
}

/**
 * 启动兜底：把历史上因「等教师确认」遗留的 submitted 答卷按新规则自动生效，
 * 并触发尚未评分的简答题入队（缺试卷/考试数据的脏答卷跳过，不阻断启动）。
 */
function autoFinalizeLegacySubmissions() {
  let finalized = 0;
  for (const a of (DB.attempts || [])) {
    if (!a || a.status !== 'submitted') continue;
    if (!(a.details || []).some((d) => d.type === 'essay')) continue;
    const st = a.aiGrading && a.aiGrading.status;
    if ([AI_GRADING_STATUS.DONE, AI_GRADING_STATUS.PARTIAL, AI_GRADING_STATUS.FAILED, AI_GRADING_STATUS.DISABLED].includes(st)) {
      try { if (finalizeAttemptAfterAi(a, st)) finalized += 1; } catch (e) {
        logLine(`[AI-GRADING] 启动兜底自动生效异常 attempt=${a.id} ${e && e.message ? e.message : e}`);
      }
    } else if (!st || st === AI_GRADING_STATUS.NONE) {
      /* 试卷/考试主数据缺失的脏答卷不触发模型调用，避免无意义消耗 */
      if (paperById(a.paperId) && examById(a.examId)) ensureLegacyAiGrading(a);
    }
  }
  if (finalized) logLine(`[AI-GRADING] 启动兜底自动生效 ${finalized} 份历史待确认答卷`);
  return finalized;
}

/** 学生提交答卷/答案时，服务端只接受作答内容；客户端自带的分数、通过结论、评分报告等字段一律拒绝 */
function rejectClientScoreFields(res, body) {
  const fields = findClientScoreFields(body);
  if (!fields.length) return false;
  fail(
    res,
    'VALIDATION_ERROR',
    `请求包含客户端评分/报告字段（${fields.join('、')}）；考试评分与成绩报告只能由服务端生成`,
    400
  );
  return true;
}

/** 对外返回 AI 评分状态：只暴露状态与进度，不回传内部 runId、原始错误或学生作答 */
function publicAiGrading(a) {
  const g = (a && a.aiGrading) || {};
  return {
    status: g.status || 'none',
    totalCount: Number(g.totalCount) || 0,
    doneCount: Number(g.doneCount) || 0,
    failedCount: Number(g.failedCount) || 0,
    startedAt: g.startedAt || null,
    finishedAt: g.finishedAt || null,
    failureCode: g.failureCode || '',
    failureMessage: g.failureMessage || ''
  };
}

/**
 * AI 更新主观题后的分数重算（不改变 status、不触发录取/对外事件）。
 * 统一复用 engine.summarizeAttempt：与自动判分、教师确认保持同一套双达标与分组口径（含 F-03 分组回退）。
 */
function recomputeAttemptAfterAi(a) {
  const paper = paperById(a.paperId);
  if (!paper || !Array.isArray(a.details)) return;
  const s = summarizeAttempt(paper, a.details);
  Object.assign(a, {
    objectiveScore: s.objective,
    essayScore: s.essay,
    totalScore: s.total,
    groups: s.groups,
    totalPassed: s.totalPassed,
    dualPass: s.dualPass,
    level: s.level,
    failReason: s.failReason,
    failType: s.failType
  });
  /* 三端实时同步：AI 评分进度/结果变化 → 教师端、管理员端实时刷新 */
  try {
    syncHub.publish('exam.ai_scored', {
      roles: ['teacher', 'admin'],
      userIds: [a.userId],
      data: {
        attemptId: a.id,
        examId: a.examId,
        userId: a.userId,
        totalScore: s.total,
        status: a.status,
        aiGradingStatus: a.aiGrading ? a.aiGrading.status : null
      }
    });
  } catch {
    /* 同步广播失败不影响评分结果 */
  }
}

/**
 * AI 评分自动生效（2026-12-19：取消教师确认门槛）。
 * AI 评分进入终态（done/partial/failed/disabled）后，服务端自动生成最终成绩：
 * graded 状态、总分/分组/双达标、准入资格、对外事件、实训成绩同步、错题本/榜单与三端实时通知一并完成。
 * 幂等：仅处理 status === 'submitted'，重复调用或教师已确认的答卷直接跳过。
 */
function finalizeAttemptAfterAi(a, aiStatus) {
  if (!a || a.status !== 'submitted') return false;
  const st = (a.aiGrading && a.aiGrading.status) || aiStatus || AI_GRADING_STATUS.NONE;
  if (st === AI_GRADING_STATUS.PENDING || st === AI_GRADING_STATUS.GRADING) return false;
  const paper = paperById(a.paperId);
  const exam = examById(a.examId);
  if (!paper || !exam) {
    logLine(`[AI-GRADING] 自动生效跳过 attempt=${a.id}：${!paper ? '试卷' : '考试'}数据缺失`);
    return false;
  }
  /* 历史快照可能缺 group（v2 组卷用 groupId），按试卷题目归属回填后再汇总，避免分组达标误判 */
  const groupIds = new Set((paper.groups || []).map((g) => g.id));
  const itemGroup = new Map((paper.items || []).map((it) => [it.qid, it.groupId || it.group || null]));
  const details = (a.details || []).map((d) => {
    if (d && d.group && groupIds.has(d.group)) return d;
    const g = (d && itemGroup.get(d.qid)) || (d && d.group) || null;
    return d && g === d.group ? d : { ...d, group: g };
  });
  const s = summarizeAttempt(paper, details);
  const nowStr = iso(now());
  Object.assign(a, {
    status: 'graded',
    details,
    objectiveScore: s.objective,
    essayScore: s.essay,
    totalScore: s.total,
    groups: s.groups,
    totalPassed: s.totalPassed,
    dualPass: s.dualPass,
    level: s.level,
    failReason: s.failReason,
    failType: s.failType,
    gradedAt: nowStr,
    gradedBy: 'system:ai-grader',
    aiAutoGraded: true,
    updatedAt: nowStr,
    updatedBy: 'system:ai-grader'
  });
  let adm = null;
  if (s.dualPass && exam.type !== 'chapter_quiz') {
    try {
      const r = issueAdmission(a, exam, { id: 'system:ai-grader' });
      adm = r.admission;
    } catch (e) {
      logLine(`[AI-GRADING] 准入签发异常 attempt=${a.id} ${e.message}`);
    }
  }
  try {
    emitBusiness(s.dualPass ? 'exam.passed' : 'exam.failed', 'system:ai-grader', {
      attemptId: a.id, examId: exam.id, examType: exam.type, userId: a.userId,
      totalScore: s.total, dualPass: s.dualPass, admissionId: adm ? adm.id : null
    }, {});
  } catch (e) {
    logLine(`[AI-GRADING] 成绩事件异常 attempt=${a.id} ${e.message}`);
  }
  try {
    enqueueTrainingAutoPush(a.id);
  } catch (e) {
    logLine(`[TRAINING] 成绩自动推送入队异常 attempt=${a.id} ${e.message}`);
  }
  try {
    peerThree.publishResult(a, Object.assign({}, exam, { maxScore: paper.totalScore }));
  } catch (e) {
    logLine(`[THREE] 成绩事件入队异常 attempt=${a.id} ${e.message}`);
  }
  save();
  try {
    v2Domain.syncExamWrongs(DB, a.userId);
  } catch (e) {
    logLine(`[V2] 自动阅卷后错题同步异常 attempt=${a.id} ${e.message}`);
  }
  try {
    v2Domain.syncAttemptLeaderboard(DB, a);
  } catch (e) {
    logLine(`[V2] 自动阅卷后榜单同步异常 attempt=${a.id} ${e.message}`);
  }
  audit('AI 自动阅卷', 'system', 'AI 评分生效', a.id,
    `AI 评分状态 ${st}，总分 ${s.total}，${s.dualPass ? '双达标通过' : '未达标'}（自动生效，无需教师确认）`);
  try {
    const stu = (DB.users || []).find((u) => u.id === a.userId) || {};
    syncHub.publish('exam.graded', {
      roles: ['teacher', 'admin'],
      userIds: [a.userId],
      data: {
        attemptId: a.id,
        examId: a.examId,
        userId: a.userId,
        studentName: stu.name || stu.realName || a.userId,
        totalScore: s.total,
        dualPass: s.dualPass,
        status: 'graded',
        gradedBy: 'AI 自动阅卷',
        gradedAt: nowStr,
        aiGradingStatus: st,
        autoGraded: true
      }
    });
  } catch (e) {
    logLine(`[SYNC] 自动阅卷同步事件异常 attempt=${a.id} ${e.message}`);
  }
  logLine(`[AI-GRADING] auto-finalized attempt=${a.id} ai=${st} total=${s.total} dualPass=${s.dualPass}`);
  return true;
}

/* ---------------- 服务端权威成绩单报告 ----------------
 * 成绩单的所有汇总口径（总分、得分率、错题数、双达标、结论与提示）都由服务端计算；
 * 学生端只接收本函数生成的结果，不在本地重新算分或判定通过与否。
 * 同时对学生结果做 AI 字段脱敏：不返回评分要点、权重、命中清单、置信度、是否建议复核等内部评分规则/元数据。
 */
/** 答案开放口径：学员交卷后即可查看分数，标准答案/解析/评分反馈在本场考试结束时间 endAt 到达后自动开放 */
function isAnswerReleasedByExamEnd(exam, atMs = now().getTime()) {
  if (!exam || !exam.endAt) return true;
  const endMs = new Date(exam.endAt).getTime();
  return Number.isFinite(endMs) ? atMs >= endMs : true;
}

function publicAiFeedback(ai) {
  if (!ai) return null;
  const source = String(ai.source || '');
  /* 仅 deepseek/blank 是正式 AI 评分结果；启发式初评只作教师阅卷基线，不向学生成绩单暴露 */
  if (source !== 'deepseek' && source !== 'blank') return null;
  /* 优先使用独立的学生可见扣分原因，避免把内部逐点评分原因/要点文本下发。
     历史存量 AI 结果没有 publicDeductionReasons 时，也绝不回退到完整 deductionReasons（其中含逐点评分原因），
     只对未作答/未掌握情况给出通用改进提示。 */
  let reasons = Array.isArray(ai.publicDeductionReasons) ? ai.publicDeductionReasons : [];
  if (!reasons.length && source === 'blank') {
    reasons = Array.isArray(ai.deductionReasons) ? ai.deductionReasons : [];
  }
  if (!reasons.length && source === 'deepseek') {
    const weak = (Array.isArray(ai.points) ? ai.points : []).some(
      (p) => p && p.ratio !== null && p.ratio !== undefined && Number(p.ratio) < 0.999
    );
    if (weak || Number(ai.score) === 0) reasons = ['部分作答内容未完全满足题目要求，请结合评语和改进建议继续完善。'];
  }
  return {
    source,
    score: Number(ai.score) || 0,
    deductionReasons: reasons
      .filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
      .slice(0, 8)
      .map((x) => String(x)),
    comment: String(ai.comment || ''),
    suggestions: (Array.isArray(ai.suggestions) ? ai.suggestions : [])
      .filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
      .slice(0, 5)
      .map((x) => String(x))
  };
}

function attemptReportState(a) {
  const graded = a.status === 'graded';
  const st = (a.aiGrading && a.aiGrading.status) || 'none';
  if (graded) return a.dualPass ? 'graded_pass' : 'graded_fail';
  if (st === AI_GRADING_STATUS.PENDING || st === AI_GRADING_STATUS.GRADING) return 'ai_grading';
  if (st === AI_GRADING_STATUS.DONE) return 'ai_done';
  if (st === AI_GRADING_STATUS.PARTIAL) return 'ai_partial';
  if (st === AI_GRADING_STATUS.FAILED) return 'ai_failed';
  return 'pending_teacher';
}

function buildAttemptReport(a, passLine) {
  const graded = a.status === 'graded';
  const details = Array.isArray(a.details) ? a.details : [];
  const fullScore = round1(details.reduce((s, d) => s + (Number(d.score) || 0), 0));
  const totalScore = round1(Number(a.totalScore) || 0);
  const scorePercent = fullScore > 0 ? Math.min(100, Math.max(0, Math.round((totalScore / fullScore) * 100))) : 0;
  const wrongCount = details.filter((d) => Number(d.awarded || 0) < Number(d.score || 0)).length;
  const groups = Array.isArray(a.groups) ? a.groups : [];
  const notPassedGroupCount = groups.filter((g) => !g.passed).length;
  const passed = graded && !!a.dualPass;
  const state = attemptReportState(a);
  const hasEssay = details.some((d) => d.type === 'essay');
  /* 取消教师确认门槛（2026-12-19）：未出分只可能是 AI 正在评分/生成成绩，不再显示「待教师确认」 */
  const verdict = graded ? (passed ? '双达标通过' : '未达到双达标') : (state === 'ai_grading' ? 'AI 评分中' : '评分处理中');

  let verdictTip = '';
  if (state === 'graded_pass') {
    verdictTip = '总分与知识点组均达标，双达标通过。';
  } else if (state === 'graded_fail') {
    verdictTip = notPassedGroupCount > 0
      ? `还有 ${notPassedGroupCount} 个知识点组未达标，可再次作答。`
      : (a.failReason || '总分未达及格线，可再次作答。');
  } else if (state === 'ai_grading') {
    verdictTip = '主观题 AI 正在评分，完成后自动生成最终成绩；页面会自动刷新。';
  } else if (state === 'ai_done') {
    verdictTip = '主观题 AI 评分已完成，正在生成最终成绩。';
  } else if (state === 'ai_partial') {
    verdictTip = '部分主观题 AI 评分未完成，已按已有评分生成成绩。';
  } else if (state === 'ai_failed') {
    verdictTip = '主观题 AI 评分暂不可用，已按初评生成成绩。';
  } else if (hasEssay) {
    verdictTip = '答卷已提交，AI 正在评分，完成后自动生成成绩。';
  } else {
    verdictTip = '答卷已提交，正在生成成绩。';
  }

  return {
    version: 1,
    state,
    graded,
    passed,
    verdict,
    verdictTip,
    fullScore,
    totalScore,
    scorePercent,
    wrongCount,
    notPassedGroupCount,
    passLine: Number(passLine) || 0,
    /* 仅当“AI 已评完且尚未经教师确认”时给出参考总分，避免学生把待确认分数当最终成绩 */
    aiReference: state === 'ai_done' ? { totalScore, fullScore } : null,
    generatedAt: iso(now())
  };
}

/* ==================== 交卷核心：手动交卷与防作弊自动交卷共用 ====================
 * - status==='answering' 守卫：同一答卷只真正提交/判分一次（重复触发返回 already:true）；
 * - 已答内容原样保留并参与判分；提交后 status 变为 submitted/graded，PATCH /answers 返回 CONFLICT，作答状态锁定；
 * - 自动交卷（opts.auto）额外写 submitCause='proctor_cheat_auto'、autoSubmitted/autoSubmittedAt，并审计「自动交卷」。 */

/** 裁剪客户端上报的答案：只接受基本类型与合理长度，键名限 64 字符 */
function sanitizeAnswersPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k0, v] of Object.entries(raw).slice(0, 500)) {
    const k = String(k0).slice(0, 64);
    if (!k) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 20000);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 60).map((x) => String(x).slice(0, 128));
  }
  return out;
}

/** 合并答案到答卷：只接受试卷快照内的题号，避免脏键写入 */
function applyAnswersToAttempt(a, raw) {
  const safe = sanitizeAnswersPayload(raw);
  if (!safe) return 0;
  const qids = new Set((a.snapshot || []).map((q) => q.qid));
  let n = 0;
  for (const [k, v] of Object.entries(safe)) {
    if (qids.size && !qids.has(k)) continue;
    a.answers[k] = v;
    n += 1;
  }
  if (n) {
    a.updatedAt = iso(now());
    a.updatedBy = a.userId;
  }
  return n;
}

/* ==================== 考试截止时间（P0-1 / F-04） ====================
 * 有效截止时刻 = min(答卷自身截止 deadlineAt, 考试场次截止 exam.endAt)。
 * 到达/超过截止时刻后：
 *   1) PATCH /attempts/:id/answers 一律拒绝，不再接受任何答案修改（并触发到期自动交卷）；
 *   2) 随事件上报 / 交卷请求携带的 answers 不再写入，只认截止前已保存的答案；
 *   3) 答卷按已保存答案自动交卷并锁定（submitCause='deadline_auto'），后台巡检兜底无请求场景。 */
function attemptDeadlineMs(a, exam) {
  const list = [];
  if (a && a.deadlineAt) {
    const ms = new Date(a.deadlineAt).getTime();
    if (Number.isFinite(ms)) list.push(ms);
  }
  if (exam && exam.endAt) {
    const ms = new Date(exam.endAt).getTime();
    if (Number.isFinite(ms)) list.push(ms);
  }
  return list.length ? Math.min(...list) : null;
}

function attemptDeadlineExpired(a, exam, atMs = now().getTime()) {
  const ms = attemptDeadlineMs(a, exam);
  return ms !== null && atMs >= ms;
}

function attemptOwnerActor(a) {
  const u = (DB.users || []).find((x) => x.id === (a && a.userId)) || {};
  return {
    id: (a && a.userId) || u.id,
    name: u.name || u.realName || u.account || (a && a.userId) || '',
    role: u.role || 'student',
    account: u.account || ''
  };
}

/* 到期自动交卷：只按已保存答案判分，不接受任何迟到答案；调用方保证幂等（finalize 内部有状态守卫） */
function finalizeExpiredAttempt(a, exam, opts = {}) {
  if (!a || a.status !== 'answering') return { already: true, expired: true };
  if (!attemptDeadlineExpired(a, exam, opts.atMs)) return { already: false, expired: false };
  const out = finalizeAttemptSubmission(a, attemptOwnerActor(a), {
    auto: true,
    cause: 'deadline',
    requestId: opts.requestId
  });
  return { already: !!out.already, expired: true, out };
}

function deadlineFail(res, a) {
  return json(res, 409, {
    code: 'DEADLINE_EXCEEDED',
    message: '考试时间已到，已不能再作答，系统已自动交卷并锁定答卷',
    data: {
      attemptId: a.id,
      status: a.status,
      deadlineAt: a.deadlineAt,
      submittedAt: a.submittedAt || null,
      submitCause: a.submitCause || 'deadline_auto',
      autoSubmitted: true
    }
  });
}

/* 后台巡检：对已到期待交卷的答卷自动交卷（防止学生关闭页面后一直停留在 answering） */
function sweepExpiredAttempts(atMs = now().getTime()) {
  let n = 0;
  for (const a of (DB.attempts || [])) {
    if (!a || a.status !== 'answering') continue;
    const exam = examById(a.examId);
    if (!attemptDeadlineExpired(a, exam, atMs)) continue;
    try {
      const r = finalizeExpiredAttempt(a, exam, { atMs });
      if (r.expired && !r.already) n += 1;
    } catch (e) {
      logLine(`[DEADLINE] 到期自动交卷异常 attempt=${a.id} ${e && e.message ? e.message : e}`);
    }
  }
  return n;
}

function finalizeAttemptSubmission(a, actor, opts = {}) {
  if (a.status !== 'answering') return { already: true, result: null, hasEssay: false };
  const who = actor || {};
  const auto = !!opts.auto;
  const autoByDeadline = auto && opts.cause === 'deadline';
  const submitCause = auto ? (autoByDeadline ? 'deadline_auto' : 'proctor_cheat_auto') : 'manual';
  if (opts.answers) applyAnswersToAttempt(a, opts.answers);
  const paper = paperById(a.paperId);
  const exam = examById(a.examId);
  const result = gradeAttempt(paper, a.snapshot, a.answers);
  const hasEssay = a.snapshot.some((q) => q.type === 'essay');
  const submittedAt = iso(now());
  Object.assign(a, {
    status: 'submitted',
    submittedAt,
    submitCause,
    autoSubmitted: auto,
    ...(auto ? { autoSubmittedAt: submittedAt } : {}),
    objectiveScore: result.objective,
    essayScore: result.essay,
    totalScore: result.total,
    groups: result.groups,
    dualPass: result.dualPass,
    totalPassed: result.totalPassed,
    failReason: result.failReason,
    failType: result.failType,
    level: result.level,
    details: result.details
  });
  /* 主观题进入 AI 评分队列（未配 Key/关闭开关时 prepare 会记录对应状态，不阻塞交卷） */
  if (hasEssay) aiGrader.prepare(a);
  const actorName = who.name || who.account || who.id || a.userId;
  const actorRole = who.role || 'student';
  audit(actorName, actorRole, autoByDeadline ? '到期自动交卷' : (auto ? '自动交卷' : '提交答卷'), a.id, auto
    ? (autoByDeadline
      ? `超过考试截止时间，系统自动提交答卷「${exam.title}」，仅保留截止前已保存的作答并锁定作答`
      : `第 ${opts.leaveCount || 2} 次离开考试页面，系统自动提交答卷「${exam.title}」，客观题 ${result.objective} 分；已保留已答内容并锁定作答`)
    : `「${exam.title}」客观题 ${result.objective} 分`);
  /* 交卷只记审计留痕，不产生跨平台事件：§11.3 清单里没有 exam.submitted，
     对外联动只发 exam.passed / exam.failed（成绩生效时由下方 emitBusiness 统一发出） */
  if (!hasEssay) {
    a.status = 'graded';
    a.updatedAt = iso(now());
    a.updatedBy = who.id || a.userId;
    let adm = null;
    if (result.dualPass && exam.type !== 'chapter_quiz') { const r = issueAdmission(a, exam); adm = r.admission; }
    emitBusiness(result.dualPass ? 'exam.passed' : 'exam.failed', who.id || a.userId, {
      attemptId: a.id, examId: exam.id, examType: exam.type, userId: a.userId,
      totalScore: result.total, dualPass: result.dualPass, admissionId: adm ? adm.id : null
    }, opts.requestId ? { requestId: opts.requestId } : {});
    /* 成绩同步入队（实训平台依赖考试数据）：失败只留痕，不回滚成绩（对接文档 §7.1） */
    try {
      enqueueTrainingAutoPush(a.id);
    } catch (e) {
      logLine(`[TRAINING] 成绩自动推送入队异常 attempt=${a.id} ${e.message}`);
    }
    /* 三平台成绩回传（E1）：与成绩落库同一段同步逻辑内写发件箱，按实训任务逐条 fan-out。 */
    try {
      peerThree.publishResult(a, Object.assign({}, exam, { maxScore: paper.totalScore }));
    } catch (e) {
      logLine(`[THREE] 成绩事件入队异常 attempt=${a.id} ${e.message}`);
    }
  }
  save();
  /* 考试交卷后立即把未得分题目同步进错题本（考试错题），错题本读取时还会做一次幂等补同步 */
  try {
    v2Domain.syncExamWrongs(DB, a.userId);
  } catch (e) {
    logLine(`[V2] 考试错题同步异常 attempt=${a.id} ${e.message}`);
  }
  /* 交卷成绩同步进 v2 榜单：教师端（含其他设备）成员列表 / 学员主页 / 学情总览可立即看到本次作答记录 */
  try {
    v2Domain.syncAttemptLeaderboard(DB, a);
  } catch (e) {
    logLine(`[V2] 交卷榜单同步异常 attempt=${a.id} ${e.message}`);
  }
  /* 异常作答兜底扫描：对最终提交答案做确定性复检（客户端离线/漏报时仍能记录并通知教师） */
  try {
    answerMonitor.scanAttemptAnswers(a, { channel: 'server_scan' });
    /* 交卷扫描可能新增极速交卷 / 主观题敷衍等异常：立即汇聚进 AI 异常分析并广播两端 */
    try { v2Domain.syncAnomaliesFromDB(DB, { broadcast: true }); } catch (e) { logLine(`[ANOMALY-SYNC] 交卷异常汇聚失败 ${e.message}`); }
  } catch (e) {
    logLine(`[ANSWER-MONITOR] 交卷兜底扫描异常 attempt=${a.id} ${e.message}`);
  }
  save();
  /* 三端实时同步：学生交卷 → 服务端立即广播给教师端 / 管理员端（以及该学员本人其他设备），页面即时刷新无需手动刷新 */
  try {
    const stu = (DB.users || []).find((u) => u.id === a.userId) || {};
    syncHub.publish('exam.submitted', {
      roles: ['teacher', 'admin'],
      userIds: [a.userId],
      data: {
        attemptId: a.id,
        examId: a.examId,
        examTitle: exam.title,
        examType: exam.type,
        userId: a.userId,
        studentName: stu.name || stu.realName || actorName,
        studentNo: stu.studentNo || stu.account || '',
        totalScore: a.totalScore,
        objectiveScore: a.objectiveScore,
        status: a.status,
        hasEssay,
        pendingReview: hasEssay,
        autoSubmitted: auto,
        submitCause: a.submitCause || 'manual',
        submittedAt: a.submittedAt
      }
    });
  } catch (e) {
    logLine(`[SYNC] 交卷同步事件异常 attempt=${a.id} ${e.message}`);
  }
  /* 交卷事务落盘后再入队，避免 AI 结果先于答卷状态写入；失败不影响交卷响应 */
  if (hasEssay && a.aiGrading && a.aiGrading.status === AI_GRADING_STATUS.PENDING) {
    try {
      aiGrader.enqueue(a.id);
    } catch (e) {
      logLine(`[AI-GRADING] 入队异常 attempt=${a.id} ${e && e.message ? e.message : e}`);
    }
  } else if (hasEssay && a.status === 'submitted') {
    /* AI 评分未配置或已关闭：没有可等待的模型结果，直接按初评基线生成最终成绩（无需教师确认） */
    try {
      finalizeAttemptAfterAi(a, a.aiGrading && a.aiGrading.status);
    } catch (e) {
      logLine(`[AI-GRADING] 自动生效异常 attempt=${a.id} ${e && e.message ? e.message : e}`);
    }
  }
  return { already: false, result, hasEssay };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  let p = url.pathname.replace(/\/$/, '');
  const method = req.method;
  // 同源部署：前端仍按 /yjapi 调用，这里直接剥掉前缀
  if (p === '/yjapi') p = '';
  else if (p.startsWith('/yjapi/')) p = p.slice(6);
  /* 全链路追踪：沿用网关注入的 X-Request-Id（§4.3），没有则本地生成 */
  res.rid = String(req.headers['x-request-id'] || '').slice(0, 32) || crypto.randomUUID().slice(0, 8);
  if (method === 'OPTIONS') return json(res, 204, {});
  /* 请求体大小预检：声明超大 Content-Length 的请求直接拒绝，不进入业务解析 */
  const declaredLen = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    return fail(res, 'PAYLOAD_TOO_LARGE', `请求体超过大小限制（上限 ${MAX_BODY_BYTES} 字节）`, 413);
  }

  /* 统一 API 网关：所有 /api/v1/exam/* 入站请求先过可信身份校验（§5.5 剥离→鉴权→注入顺序）
   * 三平台对端路径例外：它走独立的四段签名（X-App-Code / X-Request-Id / X-Timestamp / X-Internal-Sign），
   * 与网关七可信头是两套信任域，叠加校验只会互相打架；这里直接交给 peer-three 验签（未配密钥即 403）。 */
  const peerRoute = CONFIG.threePlatform.enabled ? peerThree.matchInbound(p) : null;
  /* 学习进度只读（§M3）同为服务态接口：它自带双信任域（网关注入头 / 对端四段签名），
     若先过网关中间件，直连联调会在入口就被 401 挡掉，故与对端路径一并豁免。 */
  const progressRoute = progressRead.match(p);
  if (gw.isGatewayPath(p) && !peerRoute && !progressRoute && !verifyGateway(req, res, p)) return;

  /* ==================== 三平台对端通道（契约 three-platform/1.0，服务态，不依赖学员登录态） ==================== */
  if (peerRoute) {
    const out = (httpStatus, payload) => json(res, httpStatus, Object.assign({ requestId: res.rid }, payload));
    if (peerRoute.handler === 'discover' && method === 'GET') return ok(res, peerThree.discover());
    if (peerRoute.handler === 'handshake' && method === 'GET') return ok(res, peerThree.handshake(peerRoute.source));
    if (peerRoute.handler === 'events' && method === 'POST') {
      const rawIn = await bodyRaw(req);
      const r = peerThree.ingest({ source: peerRoute.source, headers: req.headers, rawBody: rawIn.raw, json: rawIn.json, requestId: res.rid });
      /* 回执异步提交：失败只留痕，不影响入站响应（H1） */
      if (r.httpStatus === 200 && r.record && !r.duplicate) {
        peerThree.receiptAfterIngest(r.record).catch((e) => logLine(`[THREE] 回执提交异常 ${e.message}`));
      }
      return out(r.httpStatus, r.payload);
    }
    if (peerRoute.handler === 'pull' && method === 'GET') {
      const r = peerThree.pull({
        source: peerRoute.source,
        afterId: url.searchParams.get('afterId') || 0,
        limit: url.searchParams.get('limit') || 100
      });
      return out(r.http, r.payload);
    }
    if (peerRoute.handler === 'receipts' && method === 'POST') {
      const b = await body(req);
      const r = peerThree.receipt({ source: peerRoute.source, body: b, requestId: res.rid });
      return out(r.http, r.payload);
    }
    if (peerRoute.handler === 'replay' && method === 'POST') {
      const b = await body(req);
      const r = peerThree.replay({ eventId: b.eventId, source: peerRoute.source });
      return out(r.http, r.payload);
    }
    if (peerRoute.handler === 'scores' && method === 'GET') {
      const r = peerThree.scoreQuery({ userId: peerRoute.userId, taskId: url.searchParams.get('taskId') || '' });
      return out(r.http, r.payload);
    }
    return fail(res, 'METHOD_NOT_ALLOWED', `对端路径 ${p} 不支持 ${method}`, 405);
  }

  /* ==================== 学习进度只读（准入联调 §M3，服务态，不依赖学员登录） ====================
   * 为什么要有它：三平台契约只实现了「写入」（事件落快照）与「判定」（开考前回源），
   * 对端没有任何「按学员读一次」的入口——`/api/v1/exam/internal/students/{id}/progress`
   * 等四条路径实测全 404，页面因此读不出 85% 这类「未完成但已可准入」的学员。
   *
   * 信任域（二者取一，都没有直接 401，绝不裸奔）：
   *   ① 网关七可信头：生产链路，identity 由网关注入（入口已过 verifyGateway 的不变量在严格模式仍成立）；
   *   ② 对端四段签名：直连联调，`appCode\nrequestId\ntimestamp\nsha256(rawBody)`，GET 的 body 为空串。
   * 只读约束：本路径只聚合返回，不写任何状态；准入判定仍由开考时的 gateExamStart 回源决定。
   */
  if (progressRoute) {
    if (method !== 'GET') return fail(res, 'METHOD_NOT_ALLOWED', '学习进度只读接口仅支持 GET', 405);
    const gwWho = gatewayAuth(req);
    let authMode = '';
    if (gwWho.ok) {
      authMode = `gateway:${gwWho.authMode || 'signed'}`;
    } else {
      const srcApp = String(req.headers['x-app-code'] || '').toLowerCase();
      if (srcApp && req.headers['x-internal-sign']) {
        const vs = peerThree.verifyPeerSign(srcApp, req.headers, '');
        if (!vs.ok) {
          logLine(`[PROGRESS-READ] reject sign app=${srcApp} reason=${vs.reason} rid=${res.rid}`);
          return fail(res, 'AUTH_REQUIRED', `对端签名校验失败：${vs.reason}`, 401);
        }
        authMode = `peer:${srcApp}`;
      }
    }
    if (!authMode) {
      return fail(res, 'AUTH_REQUIRED', '学习进度只读接口需要网关身份或对端签名，匿名请求不受理', 401);
    }
    const q = {
      userId: progressRoute.userId || url.searchParams.get('userId') || '',
      studentNo: url.searchParams.get('studentNo') || '',
      courseId: url.searchParams.get('courseId') || url.searchParams.get('learningCourseId') || '',
      threshold: CONFIG.threePlatform.localThreshold
    };
    const out = progressRead.studentProgress(q);
    const who = q.userId || q.studentNo || '(空)';
    if (out.httpStatus !== 200) {
      logLine(`[PROGRESS-READ] ${authMode} user=${who} course=${q.courseId || '-'} -> ${out.httpStatus} ${out.payload.code} rid=${res.rid}`);
      return json(res, out.httpStatus, Object.assign({ requestId: res.rid }, out.payload));
    }
    /* 服务态高频读，只留痕不写审计，避免把审计表撑爆；异常才升级为审计 */
    logLine(`[PROGRESS-READ] ${authMode} user=${who} course=${q.courseId || '-'} progress=${out.payload.progress} source=${out.payload.source} rid=${res.rid}`);
    return ok(res, out.payload);
  }


  /* Mock 认证中心（§7：生产环境由论坛平台提供，本 Mock 仅供联调） */
  if (p.startsWith('/sso/oauth')) return ssoMock(req, res, url, method, p);
  /* 谷歌账号登录：授权跳转与回调都由服务端处理，令牌不下发浏览器 */
  if (p.startsWith('/sso/google')) return googleLogin(req, res, url, method, p);

  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const session = verify(token);
  const expired = !!(session && session.expired);
  const me = session && !session.expired ? userById(session.u) : null;

  // 非接口请求（页面、静态资源）一律走静态托管
  if (!p.startsWith('/api') && (method === 'GET' || method === 'HEAD')) {
    /* 前缀自愈（§16）：React Router basename 为 /yj，旧书签/旧链接若少了这段前缀
     * （如 http://host/login、http://host/hall），SPA 会落进通配 404。
     * 这里按已知页面段重定向补全前缀；/sso、/api、/yjapi 等服务端路径不受影响。 */
    if (!url.pathname.startsWith('/yj/') && url.pathname !== '/yj' && url.pathname !== '/') {
      const seg = url.pathname.split('/')[1] || '';
      if (SPA_PAGE_SEG.has(seg)) {
        return redirect(res, `/yj${url.pathname === '/' ? '' : url.pathname}${url.search}`);
      }
    }
    return serveStatic(req, res, url.pathname === '/yjapi' ? '/' : url.pathname);
  }

  try {
    /* ---- 基础 ---- */
    if (p === '/api/v1/health') return ok(res, { ok: true, at: iso(now()) });
    if (p === '/api/v1/meta') {
      return ok(res, {
        title: '警院智慧考试平台',
        subtitle: 'Smart Examination Platform · EXAM-SRS-V1.0',
        appCode: CONFIG.appCode,
        sourcePlatform: CONFIG.sourcePlatform,
        ssoMode: CONFIG.sso.mode,
        /* 登录增强能力：前端据此决定是否展示「一键登录」「谷歌登录」入口。
         * usable 是给运维/验收脚本看的「本平台当前到底有没有可用登录方式」——
         * 断点 1 的现场教训：授权入口 404 + quick/google 全关，页面上没有任何可点的登录路径，
         * 而接口层面全是 200，只有把结论显式下发才能被监控发现。 */
        login: (() => {
          const quick = quickLogin.status();
          const google = googleAuth.publicInfo(Object.assign({}, CONFIG.google, { redirectUri: googleRedirectUri(req) }));
          const sso = {
            mode: CONFIG.sso.mode,
            authorizePath: '/sso/oauth/authorize',
            publicBase: ssoPublicBase(req),
            redirectUri: `${ssoPublicBase(req)}/yj/sso/callback`,
            /* 手工口令登录始终可用（认证中心页面本身），所以 mock/real 两种模式都算「有登录方式」 */
            manual: true
          };
          return {
            quick,
            google,
            sso,
            usable: true,
            methods: ['password']
              .concat(quick.enabled ? ['quick'] : [])
              .concat(google.enabled ? ['google'] : [])
          };
        })(),
        statusDict: {
          draft: '草稿', pending: '待审核', approved: '已通过', rejected: '已驳回',
          published: '已发布', offline: '已下架', archived: '已归档',
          in_progress: '进行中', completed: '已完成', failed: '已失败',
          answering: '答题中', submitted: '待阅卷', graded: '成绩已生效',
          active: '有效', used: '已使用', revoked: '已撤销', expired: '已过期',
          delivering: '投递中', delivered: '已投递', skipped: '已跳过', processed: '已处理'
        },
        permissions: ROLE_PERMISSIONS,
        eventTypes: REGISTERED_EVENTS,
        courses: DB.courses,
        chapters: DB.chapters.map((c) => ({ id: c.id, name: c.name, courseId: c.courseId, order: c.order, kps: c.kps })),
        examTypes: [
          { value: 'chapter_quiz', label: '章节随堂测', desc: '章节学习完成后解锁，不发放准入资格' },
          { value: 'skill_exam', label: '专项技能卷', desc: '自主报考，量化专项能力' },
          { value: 'admission_exam', label: '项目准入卷', desc: '工坊任务要求时报考，发放准入资格' }
        ],
        questionTypes: [
          { value: 'single', label: '单选题' },
          { value: 'multiple', label: '多选题' },
          { value: 'judge', label: '判断题' },
          { value: 'blank', label: '填空题' },
          { value: 'essay', label: '简答题' }
        ],
        policy: { passRate: 0.7, groupThreshold: 0.6, aiReviewThreshold: 0.75, admissionMonths: 12, similarity: 0.9 },
        /* 学习平台对接（预留）：供联调方读取本轮接口清单与来源平台标识 */
        integration: {
          learning: {
            version: 'v1',
            sourcePlatform: CONFIG.learning.sourcePlatform,
            progressIngest: 'POST /api/v1/integration/learning/progress',
            contentsSync: 'POST /api/v1/integration/learning/contents',
            progressQuery: 'GET /api/v1/integration/learning/progress?userId=&courseId=&detail=1&catalog=1',
            selfQuery: 'GET /api/v1/me/learning',
            completePercent: learning.CHAPTER_COMPLETE_PERCENT,
            maxBatch: learning.MAX_BATCH
          },
          /* 对端通道清单（自学平台对接方直接读这一段，不必再猜路径）：
           * 断点 3 的现场教训——对端按文档推 B1 路径，平台侧却是旧版本、一推 404，
           * 而 404 与「路径写错」在外部完全无法区分。这里把「本实例实际挂载的路径 + 契约版本 + 闸门开关」
           * 一并下发，升级后一眼可验。 */
          peer: {
            contract: peerThree.CONTRACT_VERSION,
            enabled: CONFIG.threePlatform.enabled,
            eventPush: [CONFIG.learningPeer.eventPath, CONFIG.learningPeer.b1Path],
            eventMeta: 'GET /api/v1/exam/peers/{source}/events/{eventId}',
            progressReadOnly: 'GET /api/v1/exam/internal/students/{userId}/progress',
            admissionRoster: 'GET /api/v1/exams/{examId}/admission',
            receipts: 'POST /api/v1/exam/peers/{source}/receipts',
            threshold: CONFIG.threePlatform.localThreshold,
            courseMap: CONFIG.threePlatform.courseMap,
            learningBase: CONFIG.threePlatform.channels.learning.baseUri || ''
          },
          /* 实训平台对接（预留）：成绩类业务数据的出入站接口清单，字段与 docs/training-integration.md 一致 */
          training: {
            version: training.SCHEMA_VERSION,
            enabled: CONFIG.training.enabled,
            dataType: training.DATA_TYPE,
            scoreQuery: 'GET /api/v1/integration/training/scores?userId=&examId=&updatedAfter=&cursor=&limit=',
            scoreDetail: 'GET /api/v1/integration/training/scores/{attemptId}?detail=1',
            admissions: 'GET /api/v1/integration/training/admissions?userId=',
            receipt: 'POST /api/v1/integration/training/receipts',
            practicumScores: 'POST /api/v1/integration/training/practicum-scores',
            push: 'POST /api/v1/admin/integration/training/push',
            pushLogs: 'GET /api/v1/admin/integration/training/push',
            maxPage: training.MAX_PAGE,
            pushTarget: CONFIG.training.baseUrl || '(未配置 TRAINING_BASE_URL)'
          }
        },
        accounts: DB.users.map((u) => ({ account: u.account, name: u.name, role: u.role, dept: u.dept }))
      });
    }

    /* ==================== 自学平台对端通道（契约 learning-progress/1.0） ====================
     * 必须排在 /api/v1/exam/* 契约分发之前：契约分发对未登记路径统一 404（interop.js 末尾）。
     * 三层鉴权：网关 L2 五头（入口 verifyGateway 已执行）→ 对端层四行签名（本处校验）→ 服务态通道，
     * 全程不依赖学员登录态；签名失败说明请求绕过网关或密钥不对，直接 401 并告警。
     *
     * B1（修改方案 V1.0 §2）：新增 /api/v1/exam/internal/learning/progress 别名，解决对端实测 404。
     * B6 §7.2 推荐策略：该路径经网关时 X-Internal-Sign 是网关按七字段重算注入的，
     * 与四段签名不是同一套 HMAC，业务侧不得拿四段密钥复算；故此时只校验来源 X-App-Code: learning。
     */
    if ((p === CONFIG.learningPeer.eventPath || p === CONFIG.learningPeer.b1Path) && method === 'POST') {
      const rawIn = await bodyRaw(req);
      const trustGateway = !!(CONFIG.learningPeer.trustGateway && CONFIG.gateway.verifySign && p === CONFIG.learningPeer.b1Path);
      const out = peerLearning.ingestEvent({
        headers: req.headers, rawBody: rawIn.raw, json: rawIn.json, trustGateway, requestId: res.rid
      });
      if (out.httpStatus === 200 && out.event) {
        /* 回执异步提交：失败只留痕，不影响入站响应（文档 §7.1 / B3 先落库后回执） */
        peerLearning.receiptAfterIngest(out.event).catch((e) => logLine(`[PEER] 回执提交异常 ${e.message}`));
      }
      return json(res, out.httpStatus, out.payload);
    }

    /* 对端通道诊断（管理员）：状态、握手自检、回源判定、补拉、重放、对账、事件列表 */
    if (p === '/api/v1/admin/integration/learning/peer' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, peerLearning.status());
    }
    if (p === '/api/v1/admin/integration/learning/discover' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = await peerLearning.discover();
      if (!r.ok) return fail(res, r.code || 'UPSTREAM_ERROR', r.message || '能力发现失败', 502);
      return ok(res, { requestId: r.requestId, data: r.data });
    }
    if (p === '/api/v1/admin/integration/learning/handshake' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = await peerLearning.handshake();
      if (!r.ok) return fail(res, r.code || 'UPSTREAM_ERROR', r.message || '握手自检失败', 502);
      return ok(res, { requestId: r.requestId, data: r.data, local: peerLearning.status() });
    }
    if (p === '/api/v1/admin/integration/learning/admission' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      const r = await peerLearning.admission(b.userId || me.id, b.courseId, { requestId: res.rid });
      if (!r.ok) return fail(res, r.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR' : 'UPSTREAM_ERROR', r.message || '回源失败', r.code === 'VALIDATION_ERROR' ? 400 : 502);
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/learning/pull' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      const r = await peerLearning.pull({ userId: b.userId || '', afterId: b.afterId || 0, limit: b.limit || 50 });
      if (!r.ok) return fail(res, 'UPSTREAM_ERROR', r.message || '补拉失败', 502);
      return ok(res, { requestId: r.requestId, data: r.data });
    }
    if (p === '/api/v1/admin/integration/learning/replay' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      const r = await peerLearning.replay({ eventId: b.eventId, reason: b.reason || 'manual replay' });
      if (!r.ok) return fail(res, 'UPSTREAM_ERROR', r.message || '重放失败', 502);
      return ok(res, { requestId: r.requestId, data: r.data });
    }
    if (p === '/api/v1/admin/integration/learning/reconcile' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = await peerLearning.reconcile();
      audit(me.name, me.role, '自学平台事件对账', 'learning', `补拉 ${r.pulled} 条、落库 ${r.ingested} 条、补回执 ${r.receiptRetried} 条`);
      save();
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/learning/events' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(DB.learningEvents || [], url));
    }

    /* ---- 三平台对端通道诊断（仅本地管理员会话）：状态 / 自检 / 发件箱 / 对账 / 重放 / 绑定重同步 ---- */
    if (p === '/api/v1/admin/integration/three/status' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, peerThree.status());
    }
    if (p === '/api/v1/admin/integration/three/selfcheck' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      const src = String(b.source || '');
      if (!['learning', 'training'].includes(src)) return fail(res, 'VALIDATION_ERROR', 'source 只能是 learning 或 training', 400);
      const r = await peerThree.selfCheck(src, { requestId: res.rid });
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/three/outbox' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      const status = url.searchParams.get('status');
      const rows = (DB.threeOutbox || []).filter((x) => status === null || String(x.status) === status);
      return ok(res, paginate(rows, url));
    }
    if (p === '/api/v1/admin/integration/three/deliver' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = await peerThree.deliverOnce({ batch: 20 });
      audit(me.name, me.role, '手动冲刷成绩发件箱', 'three-outbox', `投递 ${r.delivered} 条、重试 ${r.retried} 条、死信 ${r.dead} 条`);
      save();
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/three/replay' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      const r = peerThree.replay({ eventId: b.eventId });
      if (r.http !== 200) return json(res, r.http, r.payload);
      audit(me.name, me.role, '重放成绩事件', b.eventId, '人工重放，保留原 eventId');
      return ok(res, r.payload.data);
    }
    if (p === '/api/v1/admin/integration/three/reconcile' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = peerThree.reconcile();
      audit(me.name, me.role, '三平台成绩对账', 'three-outbox', `扫描 ${r.scanned} 份、补写 ${r.enqueued} 条`);
      save();
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/three/pull' && method === 'POST') {
      /* H2 手工触发：按持久化游标向自学平台补拉漏收的进度事件 */
      need(me, expired, 'outbox:manage');
      const r = await peerThree.pullFromLearning({ requestId: res.rid });
      if (!r.ok && r.code) return fail(res, r.code === 'PEER_NOT_OPEN' ? 'PEER_NOT_OPEN' : 'UPSTREAM_ERROR', r.message || '补拉失败', 502);
      audit(me.name, me.role, '自学平台事件补拉', 'three-inbox', `拉取 ${r.pulled} 条、落库 ${r.ingested} 条、游标 ${r.cursor}`);
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/three/alerts' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, { metrics: peerThree.evaluateAlerts(), recent: (DB.threeAlerts || []).slice(0, 50) });
    }
    if (p === '/api/v1/admin/integration/three/bindings' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, peerThree.bindingSummary());
    }
    if (p === '/api/v1/admin/integration/three/bindings/resync' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = await peerThree.resyncBindings({ requestId: res.rid });
      if (!r.ok) return fail(res, r.code || 'UPSTREAM_ERROR', r.message || '重同步失败', 502);
      audit(me.name, me.role, '绑定全量重同步', 'three-bindings', `任务 ${r.total} 个，漂移 ${r.drift.length} 项`);
      return ok(res, r);
    }
    if (p === '/api/v1/admin/integration/three/inbox' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(DB.threeInbox || [], url));
    }

    /* ================= 任务出题与工坊绑定（taskgen/1.0） =================
     * 学习任务发现 → 按任务出题 → 出题结果绑定工坊 → 试卷推送工坊。
     * 出题/绑定用 question:create（命题工作台权限），推送用 outbox:manage（对外发放权限）。 */
    if (p === '/api/v1/taskgen/learning-tasks' && method === 'GET') {
      need(me, expired, 'question:create');
      try {
        return ok(res, await taskGen.listLearningTasks({ requestId: res.rid }));
      } catch (e) {
        if (e && e.code && e.http) return fail(res, e.code, e.message, e.http);
        return fail(res, 'UPSTREAM_ERROR', e.message || '学习任务拉取失败', 502);
      }
    }
    if (p === '/api/v1/taskgen/jobs' && method === 'POST') {
      need(me, expired, 'question:create');
      const b = await body(req);
      try {
        const r = await taskGen.createJob(me, b, { requestId: res.rid });
        return ok(res, r);
      } catch (e) {
        if (e && e.code && e.http) return fail(res, e.code, e.message, e.http);
        logLine(`[TASKGEN] 出题异常 ${e.message}`);
        return fail(res, 'GENERATION_FAILED', e.message || '出题失败', 500);
      }
    }
    if (p === '/api/v1/taskgen/jobs' && method === 'GET') {
      need(me, expired, 'question:create');
      return ok(res, paginate(taskGen.listJobs(), url));
    }
    const tm1 = p.match(/^\/api\/v1\/taskgen\/jobs\/([\w-]+)$/);
    if (tm1 && method === 'GET') {
      need(me, expired, 'question:create');
      try {
        return ok(res, taskGen.getJob(tm1[1]));
      } catch (e) {
        if (e && e.code && e.http) return fail(res, e.code, e.message, e.http);
        return fail(res, 'INTERNAL_ERROR', e.message, 500);
      }
    }
    const tm2 = p.match(/^\/api\/v1\/taskgen\/jobs\/([\w-]+)\/bind$/);
    if (tm2 && method === 'POST') {
      need(me, expired, 'question:create');
      const b = await body(req);
      try {
        const r = taskGen.bindJob(me, tm2[1], b);
        audit(me.name, me.role, 'taskgen 绑定工坊', r.binding.bindingId, `job=${tm2[1]} workshop=${r.binding.workshopId}${r.duplicated ? '（幂等命中）' : ''}`);
        return ok(res, r);
      } catch (e) {
        if (e && e.code && e.http) return fail(res, e.code, e.message, e.http);
        return fail(res, 'BIND_FAILED', e.message || '绑定失败', 500);
      }
    }
    if (p === '/api/v1/taskgen/bindings' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(taskGen.listBindings(), url));
    }
    if (p === '/api/v1/taskgen/papers/push' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      try {
        return ok(res, taskGen.pushPaper(me, b));
      } catch (e) {
        if (e && e.code && e.http) return fail(res, e.code, e.message, e.http);
        return fail(res, 'PUSH_FAILED', e.message || '推送失败', 500);
      }
    }
    if (p === '/api/v1/taskgen/paper-pushes' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(taskGen.listPaperPushes(), url));
    }
    if (p === '/api/v1/taskgen/status' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, taskGen.status());
    }

    if (p === '/api/v1/admin/integration/three/progress' && method === 'GET') {
      /* 只读展示：进度快照仅用于页面展示与参考，任何代码都不得据此放行（G2） */
      need(me, expired, 'outbox:manage');
      const userId = url.searchParams.get('userId');
      const rows = (DB.threeProgress || []).filter((x) => !userId || x.userId === userId);
      return ok(res, rows);
    }

    /* ---- 跨子系统契约路由（接入说明 §6.3 表 6-2，预留接口） ----
     * /api/v1/exam/*：论坛登录链路、自学/实训/成果展示的查询与服务间接口；
     * /api/v1/admin/interop/*：对接状态与回源排障（仅本地管理员会话）。
     * 统一在 legacy 路由之前分发，避免被旧前缀逻辑吞掉。 */
    {
      const opCtx = {
        req, res, p, url, method,
        CONFIG, DB, save, ok, fail, raw, body, paginate, need, audit,
        iso, now, userById, examById, me, expired,
        gatewayAuth, ssoStates, ssoUserInfo, setUserPerms, sign,
        setRefreshCookie, readCookie, RT_COOKIE,
        startedAt: STARTED_AT, emitBusiness
      };
      if (await interop.handleInterop(req, res, opCtx)) return;
      if (await interop.handleAdminInterop(req, res, opCtx)) return;
    }

    /* ---- 统一登录（§7：OAuth 2.1 授权码模式；平台不自建账号密码体系、不保存密码） ---- */
    if (p === '/api/v1/sso/url' && method === 'GET') {
      /*
       * P1-10：platform=app 走 App 回跳协议——redirect_uri 取 YJ_SSO_APP_REDIRECTS 白名单（自定义 scheme），
       * state 记录来源平台与所用 redirect_uri，exchange 换票时原样复用（RFC 6749 §4.1.3 要求两次一致）。
       */
      const platformParam = String(url.searchParams.get('platform') || '').trim().toLowerCase();
      const isApp = platformParam === 'app' || (platformParam !== 'web' && isAppClient(req));
      const defBack = isApp ? '/hall' : '/yj/hall';
      const rawBack = url.searchParams.get('redirect') || defBack;
      /* 登录后跳转只允许站内相对路径，避免被拼成外部地址 */
      const back = rawBack.startsWith('/') && !rawBack.startsWith('//') ? rawBack : defBack;
      const base = ssoPublicBase(req);
      let redirectUri = `${base}/yj/sso/callback`;
      if (isApp) {
        const requested = String(url.searchParams.get('redirect_uri') || '').trim();
        if (requested) {
          if (!CONFIG.sso.appRedirects.includes(requested)) {
            return fail(res, 'VALIDATION_ERROR', 'App 回调地址未登记，拒绝授权', 400);
          }
          redirectUri = requested;
        } else {
          redirectUri = CONFIG.sso.appRedirects[0] || '';
          if (!redirectUri) return fail(res, 'VALIDATION_ERROR', '未配置 App 回调地址（YJ_SSO_APP_REDIRECTS）', 400);
        }
      }
      const state = crypto.randomBytes(8).toString('hex');
      ssoStates.set(state, {
        redirect: back,
        exp: Date.now() + 10 * 60000,
        platform: isApp ? 'app' : 'web',
        redirectUri
      });
      const qs = `response_type=code&client_id=${encodeURIComponent(CONFIG.sso.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=openid&state=${state}`;
      /* quick=1 表示从「一键登录」进入：认证中心页面加载后立即用预置凭据提交 */
      const wantQuick = url.searchParams.get('quick') === '1' && quickLogin.status().enabled;
      const authorizeUrl = CONFIG.sso.mode === 'mock'
        ? `${base}/sso/oauth/authorize?${qs}${wantQuick ? '&quick=1' : ''}`
        : `${CONFIG.sso.baseUrl}/oauth/authorize?${qs}`;
      return ok(res, {
        authorizeUrl,
        state,
        redirectUri,
        mode: CONFIG.sso.mode,
        absolute: /^https?:\/\//.test(authorizeUrl),
        platform: isApp ? 'app' : 'web'
      });
    }

    /* ---- 谷歌账号登录（可选 IdP）：配置摘要 + 回调票据换令牌 ---- */
    if (p === '/api/v1/auth/google/config' && method === 'GET') {
      return ok(res, googleAuth.publicInfo(Object.assign({}, CONFIG.google, { redirectUri: googleRedirectUri(req) })));
    }
    if (p === '/api/v1/auth/google/exchange' && method === 'POST') {
      if (rejectInsecureApp(req, res)) return;
      const b = await body(req);
      const key = String(b.ticket || '');
      const rec = googleTickets.get(key);
      googleTickets.delete(key); // 一次性：无论校验成败立即作废
      if (!rec || rec.exp < Date.now()) return fail(res, 'AUTH_REQUIRED', '谷歌登录票据无效或已过期，请重新登录', 401);
      if (rec.fp !== googleFingerprint(req)) return fail(res, 'AUTH_REQUIRED', '谷歌登录票据与当前浏览器不匹配，请重新登录', 401);
      const u = userById(rec.userId);
      if (!u) return fail(res, 'AUTH_REQUIRED', '账号不存在', 401);
      if ((u.status || 'active') !== 'active') return fail(res, 'AUTH_REQUIRED', '账号已停用，请联系管理员', 403);
      const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
      const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
      DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()), platform: clientPlatform(req) });
      if (DB.sessions.length > 200) DB.sessions = DB.sessions.slice(-100);
      save();
      const back = String(rec.back || '/yj/hall');
      const googlePayload = grantSession(req, res, {
        accessToken,
        expiresIn: 7200,
        user: ssoUserInfo(u),
        redirect: back.startsWith('/') && !back.startsWith('//') ? back : '/yj/hall',
        provider: 'google'
      }, refreshToken);
      return ok(res, googlePayload);
    }
    if (p === '/api/v1/sso/exchange' && method === 'POST') {
      if (rejectInsecureApp(req, res)) return;
      const b = await body(req);
      if (!b.code) return fail(res, 'VALIDATION_ERROR', '缺少授权码 code');
      const st = ssoStates.get(b.state || '');
      if (!st || st.exp < Date.now()) return fail(res, 'AUTH_REQUIRED', '登录状态校验失败（state 无效或已过期）', 401);
      ssoStates.delete(b.state);
      /* P1-10：state 记录 App 来源时，回跳 WebView 漏带 X-Client-Platform 也按 App 通道签发，且必须 HTTPS */
      const isAppFlow = st.platform === 'app';
      if (isAppFlow && !appChannelSecure(req)) {
        return fail(res, 'INSECURE_TRANSPORT', 'App 端请通过 HTTPS 访问', 400);
      }
      /* M1：与 /api/v1/sso/url 用同一 redirect_uri（App 为白名单里的自定义 scheme），否则认证中心拒绝换票 */
      const host = ssoPublicBase(req);
      const tokenRedirectUri = st.redirectUri || `${host}/yj/sso/callback`;
      const tokenResp = await httpJson('POST', `${CONFIG.sso.baseUrl}/oauth/token`, {}, {
        grant_type: 'authorization_code', code: b.code,
        client_id: CONFIG.sso.clientId, client_secret: CONFIG.sso.clientSecret,
        redirect_uri: tokenRedirectUri
      });
      if (tokenResp.status === 0) return fail(res, 'SERVICE_UNAVAILABLE', `认证中心不可用：${tokenResp.error || '网络错误'}`);
      if (tokenResp.status !== 200 || !tokenResp.body || !tokenResp.body.access_token) {
        logLine(`sso exchange token 失败 status=${tokenResp.status} body=${JSON.stringify(tokenResp.body).slice(0, 200)} err=${tokenResp.error || ''}`);
        return fail(res, 'AUTH_REQUIRED', '授权码换取令牌失败', 401);
      }
      const uiResp = await httpJson('GET', `${CONFIG.sso.baseUrl}/oauth/userinfo`, { Authorization: `Bearer ${tokenResp.body.access_token}` }, null);
      if (uiResp.status !== 200 || !uiResp.body || !uiResp.body.userId) return fail(res, 'AUTH_REQUIRED', '获取统一用户信息失败', 401);
      const info = uiResp.body;
      let u = userById(info.userId);
      if (!u) {
        u = {
          id: info.userId, account: info.studentNo || info.userId, name: info.realName || info.userId,
          role: (Array.isArray(info.roles) && info.roles[0]) || 'student', dept: '', avatarColor: '#1e5eff',
          completed: [], points: 0, studentNo: info.studentNo || '',
          organizationId: info.organizationId || '', classId: info.classId || ''
        };
        DB.users.push(u);
      }
      /* §7.3：角色与权限点以认证中心返回为准，本平台只在缺失时按角色表兜底 */
      u.role = (Array.isArray(info.roles) && info.roles[0]) || u.role;
      if (Array.isArray(info.permissions) && info.permissions.length) u.permissions = info.permissions.slice();
      setUserPerms(u);
      const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
      const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
      /* App 流程优先记录真实终端平台（android/ios/harmony）；仅 state 标明 app 且无头时回落通用 app */
      const effectivePlatform = isAppFlow ? (isAppClient(req) ? clientPlatform(req) : 'app') : clientPlatform(req);
      DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()), platform: effectivePlatform });
      if (DB.sessions.length > 200) DB.sessions = DB.sessions.slice(-100);
      audit(u.name, u.role, '统一登录', u.id, `经认证中心（${CONFIG.sso.mode}）建立本地会话${isAppFlow ? ' · App 回跳' : ''}`);
      save();
      /* §7.2.4 长期凭证：Web 只经 httpOnly Cookie 下发；App（P1-03 / P1-10）在 HTTPS 下经响应体下发 */
      const exchangePayload = grantSession(
        req, res,
        { accessToken, expiresIn: 7200, user: ssoUserInfo(u), redirect: st.redirect },
        refreshToken,
        isAppFlow ? effectivePlatform : undefined
      );
      return ok(res, exchangePayload);
    }
    /* ---- 登录页内嵌表单直登（仅联调 Mock 认证中心开放） ---- */
    /* §7.1：生产环境口令一律由论坛统一认证中心校验，本端点自动关闭，前端退回跳转式登录；
     * 联调模式下与 /sso/oauth/consent 的口令路径共用 verifyAccount（只做口令校验，不做失败计数与锁定），会话签发与谷歌回调路径一致。 */
    if (p === '/api/v1/auth/password/login' && method === 'POST') {
      if (CONFIG.sso.mode !== 'mock') {
        return fail(res, 'NOT_SUPPORTED', '生产环境由统一认证中心完成登录，请改用「继续使用密码」跳转认证中心', 400);
      }
      if (rejectInsecureApp(req, res)) return;
      const b = await body(req);
      const account = String(b.account || '').trim();
      const pwd = String(b.password || '');
      if (!account || !pwd) return fail(res, 'VALIDATION_ERROR', '请输入用户名（或邮箱）与密码', 400);
      if (isEmailLoginId(account) && !LOGIN_EMAIL_RE.test(account)) {
        return fail(res, 'VALIDATION_ERROR', '邮箱格式不正确，请检查后重试', 400);
      }
      const ip = requestClientIp(req);
      if (loginThrottled(ip, account)) {
        audit(account, 'guest', '统一认证登录限流', account, '登录失败次数过多，已临时限流');
        return fail(res, 'TOO_MANY_REQUESTS', '登录尝试过于频繁，请稍后再试', 429);
      }
      let u = findUserByLoginId(account);
      let provisioned = false;

      /*
       * 统一身份兜底（方案 B，实现见 jit-provision.js）：
       *  ① 本地查不到该账号 → 用同一份凭据向统一登录服务核验，通过即按论坛 uid 建档（JIT）；
       *  ② 论坛建档用户（authSource=forum）→ 每次登录回源复核，论坛改密后本平台自动跟随，
       *     本地哈希只在认证中心不可用时作降级兜底；
       *  ③ 其余本地账号完全走原有校验，行为与改造前一致。
       * 任何 JIT 失败都不改变对外错误文案，避免通过响应差异枚举账号是否存在。
       */
      if (JIT && JIT.enabled && (!u || u.authSource === 'forum')) {
        const r = await JIT.verify({
          account: u ? u.account : account,
          password: pwd,
          ip,
          purpose: u ? 'login' : 'provision'
        });
        if (r.ok) {
          if (!u) {
            const newId = 'u_gw' + r.profile.uid;
            if (DB.users.some((x) => x.id === newId)) {
              /* uid 已被其它账号占用：不覆盖既有数据，留给管理员人工处理 */
              logLine(`[JIT] uid conflict uid=${r.profile.uid} exists, skip provisioning for ${account}`);
            } else {
              u = {
                id: newId,
                account: r.profile.username,
                name: r.profile.displayName,
                role: r.profile.role,
                dept: '',
                avatarColor: '#1e5eff',
                completed: [],
                points: 0,
                studentNo: /^\d{6,}$/.test(r.profile.username) ? r.profile.username : '',
                email: `${String(r.profile.username).toLowerCase()}@${LOGIN_EMAIL_DOMAIN}`,
                organizationId: '',
                classId: '',
                gatewayUserId: r.profile.uid,
                authSource: 'forum',
                status: 'active',
                passwordHash: hashPassword(pwd),
                createdAt: iso(now()),
                updatedAt: iso(now())
              };
              setUserPerms(u);
              DB.users.push(u);
              provisioned = true;
              audit(u.name, u.role, '统一身份自动建档', u.id, `论坛 uid=${r.profile.uid} · 首次登录自动开户（JIT）`);
              logLine(`[JIT] provision ok account=${u.account} uid=${r.profile.uid} role=${u.role}`);
            }
          } else {
            /* 回源复核通过：刷新本地哈希，保证认证中心短时不可用时仍可登录 */
            u.passwordHash = hashPassword(pwd);
            u.updatedAt = iso(now());
          }
        } else if (!u && r.reason !== 'invalid_credentials') {
          logLine(`[JIT] provision skip account=${account} reason=${r.reason}`);
        }
      }
      const verdict = verifyAccount(u, pwd, ip);
      if (!verdict.ok && provisioned) {
        /* 刚建的账号立即校验失败属异常分支，回收记录，避免脏账号堆积 */
        const idx = DB.users.indexOf(u);
        if (idx >= 0) DB.users.splice(idx, 1);
        save();
        logLine(`[JIT] rollback provision account=${account}`);
      }
      if (!verdict.ok) {
        if (u) save();
        loginFailRecord(ip, account);
        const msg = verdict.reason === 'disabled'
          ? '账号已停用，请联系管理员'
          : '账号或密码不正确（支持用户名或邮箱登录）';
        audit(u ? u.name : account, u ? u.role : 'guest', '统一认证登录失败', u ? u.id : account, msg);
        return fail(res, 'AUTH_REQUIRED', msg, 401);
      }
      loginFailReset(account);
      save();
      audit(u.name, u.role, '统一认证登录', u.id, `账号 ${u.account} · 登录页内嵌口令方式 ${u.authSource === 'forum' ? '论坛统一身份（JIT 建档）' : u.passwordHash ? '独立口令（scrypt）' : '联调演示口令（显式回退）'}`);
      const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
      const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
      DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()), platform: clientPlatform(req) });
      if (DB.sessions.length > 200) DB.sessions = DB.sessions.slice(-100);
      /* 登录后跳转只允许站内相对路径，避免被拼成外部地址 */
      const rawBack = String(b.redirect || '/yj/hall');
      const back = rawBack.startsWith('/') && !rawBack.startsWith('//') ? rawBack : '/yj/hall';
      /* §7.2.4 长期凭证：Web 只经 httpOnly Cookie 下发；App（P1-03）在 HTTPS 下经响应体下发，由客户端存原生安全存储 */
      const loginPayload = grantSession(req, res, { accessToken, expiresIn: 7200, user: ssoUserInfo(u), redirect: back, provider: 'password', provisioned }, refreshToken);
      return ok(res, loginPayload);
    }
    if (p === '/api/v1/sso/refresh' && method === 'POST') {
      const b = await body(req);
      const app = isAppClient(req);
      if (rejectInsecureApp(req, res)) return;
      /* App 只认请求体令牌（无 Cookie 可用）；Web 兼容原行为：请求体或 httpOnly Cookie */
      const presented = app ? String(b.refreshToken || '') : (b.refreshToken || readCookie(req, RT_COOKIE));
      const rec = presented ? DB.sessions.find((x) => x.token === presented) : null;
      if (!rec) return fail(res, 'AUTH_TOKEN_EXPIRED', '续期凭证无效或已过期', 401);
      /* P1-03 复用检测：已轮换的旧令牌再次出现 = 疑似泄露，吊销该用户全部未吊销会话（登出 / 过期的旧令牌只按普通 401 处理） */
      if (rec.revoked) {
        if (rec.revokedReason === 'rotated') {
          let revokedCount = 0;
          DB.sessions.forEach((x) => {
            if (x.userId === rec.userId && !x.revoked) {
              x.revoked = true;
              x.revokedReason = 'reuse_detected';
              revokedCount += 1;
            }
          });
          const owner = userById(rec.userId);
          audit(owner ? owner.name : rec.userId, owner ? owner.role : 'system', '刷新令牌复用', rec.userId, `已轮换的旧刷新令牌被重复使用，吊销该用户 ${revokedCount} 个会话`);
          save();
        }
        return fail(res, 'AUTH_TOKEN_EXPIRED', '续期凭证已失效，请重新登录', 401);
      }
      if (!(rec.exp > Date.now())) {
        rec.revoked = true;
        rec.revokedReason = 'expired';
        save();
        return fail(res, 'AUTH_TOKEN_EXPIRED', '续期凭证无效或已过期', 401);
      }
      rec.revoked = true;
      rec.revokedReason = 'rotated';
      const u = userById(rec.userId);
      if (!u) return fail(res, 'AUTH_TOKEN_EXPIRED', '用户不存在', 401);
      const accessToken = sign({ u: u.id, exp: Date.now() + 7200 * 1000 });
      const refreshToken = 'lj_rt_' + crypto.randomBytes(16).toString('hex');
      DB.sessions.push({ token: refreshToken, userId: u.id, exp: Date.now() + 7 * 24 * 3600 * 1000, revoked: false, createdAt: iso(now()), platform: app ? clientPlatform(req) : 'web' });
      audit(u.name, u.role, '令牌续期', u.id, app ? `App（${clientPlatform(req)}）刷新令牌轮换` : '刷新令牌轮换');
      save();
      const refreshPayload = grantSession(req, res, { accessToken, expiresIn: 7200 }, refreshToken);
      return ok(res, refreshPayload);
    }
    if ((p === '/api/v1/auth/logout' || p === '/api/v1/sso/logout') && method === 'POST') {
      const b = await body(req);
      const app = isAppClient(req);
      /* App 只认请求体令牌；Web 兼容原行为：请求体或 httpOnly Cookie */
      const presented = app ? String(b.refreshToken || '') : (b.refreshToken || readCookie(req, RT_COOKIE));
      /* 只注销本次会话对应的令牌；不能因为没传 token 就把所有人的会话全清掉 */
      if (presented) {
        DB.sessions.forEach((x) => {
          if (x.token === presented) {
            x.revoked = true;
            if (!x.revokedReason) x.revokedReason = 'logout';
          }
        });
      }
      if (me) audit(me.name, me.role, '退出登录', me.id, app ? `App（${clientPlatform(req)}）退出，刷新令牌已吊销` : '本地会话已清理，统一退出见 endSessionUrl');
      save();
      if (!app) setRefreshCookie(req, res, '', 0);
      const endSessionUrl = CONFIG.sso.mode === 'mock' ? '/yj/login' : `${CONFIG.sso.baseUrl}/protocol/logout`;
      return ok(res, { endSessionUrl });
    }
    if (p === '/api/v1/me') {
      need(me, expired);
      const classInfo = v2Domain.classInfoOf(DB, me);
      return ok(res, {
        userId: me.id,
        studentNo: me.studentNo || (me.role === 'student' ? me.account : null),
        realName: me.name,
        roles: [me.role],
        permissions: me.permissions || [],
        organizationId: me.organizationId || null,
        classId: classInfo.classId,
        classIds: classInfo.classIds,
        className: classInfo.className,
        classNames: classInfo.classNames,
        account: me.account,
        dept: me.dept,
        avatarColor: me.avatarColor,
        admissions: DB.admissions.filter((a) => a.userId === me.id).length
      });
    }

    /* ---- 考试门户 ---- */
    if (p === '/api/v1/hall') {
      need(me, expired);
      /* 学生端只接收「已发布」考试；草稿/已下架/未通过审核的考试不进入大厅 */
      /* 管理员测试开考：大厅卡片同样按「跳过学习进度闸门」计算，否则入口按钮会显示未解锁、进不去详情 */
      const tester = isAdminTester(me);
      const list = DB.exams
        .filter((e) => e.status === 'published' && (e.reviewStatus || 'approved') !== 'rejected')
        .map((e) => examCard(e, me.id, tester ? { skipLearningPolicy: true, ignorePrereq: true, adminTester: true } : {}));
      return ok(res, {
        courses: DB.courses,
        exams: list.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || ''))),
        serverNow: iso(now()),
        stats: {
          available: list.filter((x) => x.unlocked).length,
          done: list.filter((x) => x.bestScore !== null).length,
          admissions: DB.admissions.filter((a) => a.userId === me.id && a.status === 'active').length
        }
      });
    }

    let m = p.match(/^\/api\/v1\/exams\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired);
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const paper = paperById(exam.paperId);
      /* 管理员测试开考：不回源、不校验学习进度，只按考试状态与服务端时钟判定能否进入。
         教师仍走原有闸门——教师账号不参与本场考试，前端只给说明不给作答入口。 */
      const tester = isAdminTester(me);
      const card = examCard(exam, me.id);
      let elig;
      if (tester) {
        const un = unlockState(exam, me.id, { skipLearningPolicy: true, ignorePrereq: true });
        card.unlocked = un.unlocked;
        card.lockReason = un.reason;
        card.lockType = un.lockType || '';
        card.eligibilitySource = 'admin_test';
        card.adminTester = true;
        elig = {
          decision: un.unlocked ? 'allow' : 'deny',
          source: 'admin_test',
          skipped: un.unlocked ? '' : 'admin_test',
          message: un.reason,
          requestId: res.rid,
          checkedAt: iso(now())
        };
      } else if (!STUDENT_LEARNING_GATE) {
        /* 学员端准入已取消：不再回调自学平台，详情页也不展示进度门槛。
           card.unlocked 已由 examCard 按「考试状态 + 开放时间窗」算好，这里不再覆盖。 */
        elig = { decision: 'skip', skipped: 'student_gate_disabled', message: '', requestId: res.rid, checkedAt: iso(now()) };
      } else {
      /* 开考准入回源（D1~D5）：详情页打开即判定。deny 才置灰；pending 不置灰（服务端仍有兜底拦截），
         避免一次网络抖动把学员挡在门外，也绝不在失败时放行。 */
      /* B5：回源用登录态身份，不用本地自增 id（详见 peerThree.peerUserId） */
      elig = await peerThree.gateExamStart(peerThree.peerUserId(me), exam, {
        requestId: res.rid, learningUrl: CONFIG.threePlatform.learningUrl
      });
      if (elig.decision === 'deny') {
        card.unlocked = false;
        card.lockReason = elig.message;
        card.lockType = 'learning_progress';
      } else if (elig.decision === 'allow') {
        card.unlocked = true;
        card.lockReason = '';
        card.eligibilitySource = 'learning';
      } else {
        /* 回源通道未启用（skip）：若本场声明了学习进度解锁，则用本地进度投影给出
           同一套展示字段。判定口径与开考端点完全一致（progressRead.courseGate）。 */
        const pol = learningPolicyOf(exam);
        if (pol) {
          const gate = progressRead.courseGate(me.id, pol.courseId, pol.threshold);
          const msg = gate.met ? '' : progressLockReason(gate.courseName, pol.threshold, gate);
          elig = {
            decision: gate.met ? 'allow' : 'deny',
            source: 'local',
            progress: gate.progress,
            unlockThreshold: pol.threshold,
            completed: gate.completed,
            completedChapters: gate.completedChapters,
            totalChapters: gate.totalChapters,
            courseId: gate.courseId,
            courseName: gate.courseName,
            message: msg,
            requestId: res.rid,
            checkedAt: iso(now())
          };
          card.unlocked = gate.met;
          card.lockReason = msg;
          card.lockType = gate.met ? '' : 'learning_progress';
        }
      }
      }
      const history = attemptsOf(me.id).filter((a) => a.examId === exam.id).map(attemptBrief);
      const typeDist = {};
      const groupCounts = {};
      paper.items.forEach((it) => {
        const q = DB.questions.find((x) => x.id === it.qid);
        typeDist[q.type] = (typeDist[q.type] || 0) + 1;
        groupCounts[it.group] = (groupCounts[it.group] || 0) + 1;
      });
      return ok(res, {
        ...card,
        /* D4/D5：详情页是「开始考试」按钮所在入口，打开即实时回源判定，绝不读缓存、绝不用本地进度快照；
           断点 2 修复：无论 allow/deny/pending/skip 都下发展示位需要的字段，页面常驻「学习进度」而非只在拦截时出现 */
        eligibility: eligibilityView(elig, exam, card.courseName),
        paperDesc: paper.paperDesc,
        typeDist,
        groupCounts,
        passLine: round1(paper.totalScore * paper.passRate),
        rules: {
          allowBacktrack: exam.allowBacktrack ?? exam.rules?.allowBacktrack ?? true,
          shuffleQuestion: exam.shuffleQuestion ?? exam.rules?.shuffleQuestion ?? false,
          shuffleOption: exam.shuffleOption ?? exam.rules?.shuffleOption ?? true,
          cheatLevel: exam.cheatLevel ?? exam.rules?.cheatLevel ?? 'medium',
          /* 答案开放口径：学员交卷后即可查看分数，标准答案与解析待本场考试结束时间 endAt 到达后自动开放；每人限作答一次 */
          answerPolicy: exam.answerPolicy || 'after_exam_end',
          partialScore: true,
          retryLimit: '每人限作答 1 次，交卷后仅见分数，考试结束后开放答案与解析，不可重考'
        },
        history
      });
    }

    /* 学员准入名单（§M3）：教师/管理员按考试看全班进度，三类分组清晰可见。
       口径要点：不按 completed 过滤——「85%、未完成但已过阈值」的学员必须出现，
       那正是准入环节最需要盯的一类；判定仍以开考回源为准，这里只提供排布依据。 */
    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/admission$/);
    if (m && method === 'GET') {
      need(me, expired, 'stats:read');
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const pol = learningPolicyOf(exam);
      const out = progressRead.examAdmission(exam, { threshold: pol ? pol.threshold : CONFIG.threePlatform.localThreshold });
      if (out.httpStatus !== 200) return fail(res, out.payload.code || 'BUSINESS_ERROR', out.payload.message, out.httpStatus);
      return ok(res, out.payload);
    }

    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/attempts$/);
    if (m && method === 'POST') {
      need(me, expired);
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      /* 管理员测试开考：跳过学习进度闸门（状态/开放时间仍按服务端时钟校验），
         使管理员能完整验证「入考 → 作答 → 交卷 → 判分 → 成绩」；教师与学员不受影响。 */
      const tester = isAdminTester(me);
      /* 三平台回源启用时由回源闸门决定，本地进度策略让位（回源优先）；否则按本地投影强制判定 */
      const un = unlockState(exam, me.id, { skipLearningPolicy: tester || CONFIG.threePlatform.enabled, ignorePrereq: tester });
      if (!un.unlocked) return fail(res, 'BUSINESS_ERROR', un.reason);
      /* 考试准入回源自学平台（I-03）：unlocked 是唯一放行权，禁止用前端缓存或本地投影直接放行。
         未接入对端通道 / 回源超时按 learningPeer.mode 降级，enforce 档下超时返回 425 让学员重试。 */
      /* 三平台闸门（D1~D3）：启用时以 learning 实时回源为唯一放行依据。
         三态处置——allow 放行 / deny 403 FORBIDDEN 并回传当前进度与阈值 / pending 425 让学员稍后重试。
         未启用时退回旧 learning-progress/1.0 通道，保证灰度期不中断。 */
      if (tester) {
        /* 管理员账号在自学平台没有学员进度，回源必然 deny，故此处不回源；仅留审计说明 */
      } else if (!STUDENT_LEARNING_GATE) {
        /* 学员端准入已取消：学习进度/前置章节已由 unlockState 放行，这里不再回源自学平台，
           只保留下方按服务端时钟的开考校验（openState 已在 unlockState 内完成）。 */
      } else if (CONFIG.threePlatform.enabled) {
        const g3 = await peerThree.gateExamStart(peerThree.peerUserId(me), exam, { requestId: res.rid, learningUrl: CONFIG.threePlatform.learningUrl });
        if (g3.decision === 'deny') {
          return json(res, 403, {
            code: 'FORBIDDEN',
            message: g3.message,
            data: { reason: 'progress_insufficient', progress: g3.progress, unlockThreshold: g3.unlockThreshold, courseId: g3.courseId, requestId: res.rid }
          });
        }
        if (g3.decision === 'pending') {
          return json(res, 425, {
            code: 'PENDING',
            message: g3.message,
            data: { retryAfterSec: 5, upstream: g3.upstream || null, requestId: res.rid }
          });
        }
      } else {
        /* B5：灰度期旧通道同样按登录态口径回源 */
        const gate = await peerLearning.gateExamStart(peerThree.peerUserId(me), exam, { requestId: res.rid });
        if (!gate.ok) return fail(res, gate.code, gate.message, gate.http || 403);
      }
      const exists = DB.attempts.find((a) => a.examId === exam.id && a.userId === me.id && a.status === 'answering');
      if (exists) {
        /* 已过期未交卷的答卷先按截止前已保存内容自动交卷，避免返回一个永远 0 秒但仍在作答中的会话 */
        if (attemptDeadlineExpired(exists, exam)) finalizeExpiredAttempt(exists, exam);
        return ok(res, {
          attemptId: exists.id,
          resumed: true,
          deadlineAt: exists.deadlineAt,
          status: exists.status,
          submitCause: exists.submitCause || null,
          autoSubmitted: !!exists.autoSubmitted
        });
      }
      /* 防刷分（D-3）：交卷后即可查看标准答案，故每名学员每场考试仅允许一次正式作答；
         已交卷（含待阅卷）后再次开考一律拒绝，管理员测试开考不受限。 */
      const finished = DB.attempts.find((a) => a.examId === exam.id && a.userId === me.id && a.status !== 'answering');
      if (finished && !tester) {
        return fail(res, 'BUSINESS_ERROR', '本场考试已交卷，每人限作答一次，不可重新开考');
      }
      const paper = paperById(exam.paperId);
      const seedNum = Math.floor(Math.random() * 9999) + 1;
      let snap = snapshotOf(paper, seedNum);
      if (exam.shuffleQuestion) snap = seededShuffleByType(snap, seedNum);
      const started = now();
      /* 答卷截止 = min(开考 + 考试时长, 场次结束时间)，保证前端倒计时与后端强制截止口径一致 */
      const durationEndMs = started.getTime() + exam.duration * 60000;
      const examEndMs = exam.endAt ? new Date(exam.endAt).getTime() : NaN;
      const deadlineMs = Number.isFinite(examEndMs) ? Math.min(durationEndMs, examEndMs) : durationEndMs;
      const att = {
        id: uid('att'),
        createdAt: iso(started),
        createdBy: me.id,
        examId: exam.id,
        paperId: paper.id,
        userId: me.id,
        status: 'answering',
        startedAt: iso(started),
        deadlineAt: iso(new Date(deadlineMs)),
        submittedAt: null,
        snapshot: snap,
        answers: {},
        seed: seedNum,
        events: [],
        reviews: [],
        /* 管理员测试答卷：留痕字段，不改变任何判分/统计口径，便于事后区分测试数据 */
        adminTest: tester
      };
      DB.attempts.push(att);
      /* 开考即初始化该答卷的防作弊违规汇总（正常状态 0 次离开），后续事件都汇总到同一条记录 */
      if (CONFIG.proctor && CONFIG.proctor.enabled !== false) {
        try { proctoring.ensureRecord(att); } catch (e) { logLine(`[PROCTOR] 初始化违规记录失败 attempt=${att.id} ${e.message}`); }
      }
      audit(me.name, me.role, '开始考试', att.id, tester ? `管理员测试开考：进入「${exam.title}」` : `进入「${exam.title}」`);
      save();
      return ok(res, { attemptId: att.id, deadlineAt: att.deadlineAt, resumed: false, adminTest: tester });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可访问他人答卷', 403);
      const exam = examById(a.examId) || {};
      /* 已超过截止时间的作答中答卷：读取时即按截止前已保存答案自动交卷并锁定 */
      if (a.status === 'answering' && attemptDeadlineExpired(a, exam)) finalizeExpiredAttempt(a, exam);
      const deadlineMs = attemptDeadlineMs(a, exam);
      const remain = deadlineMs === null ? 0 : Math.max(0, Math.round((deadlineMs - now().getTime()) / 1000));
      return ok(res, {
        id: a.id,
        examId: a.examId,
        examTitle: exam.title,
        status: a.status,
        submitCause: a.submitCause || null,
        autoSubmitted: !!a.autoSubmitted,
        autoSubmittedAt: a.autoSubmittedAt || null,
        submittedAt: a.submittedAt || null,
        deadlineAt: deadlineMs === null ? a.deadlineAt : iso(new Date(deadlineMs)),
        remainSeconds: a.status === 'answering' ? remain : 0,
        /* 历史移动端周考只写了 rules.allowBacktrack，这里兼容回退，保证「上一题」与答题卡可回看已答题 */
        allowBacktrack: exam.allowBacktrack ?? exam.rules?.allowBacktrack ?? true,
        events: (a.events || []).filter((e) => e.type !== 'heartbeat'),
        answers: a.answers,
        /* 防作弊当前状态（刷新/重连后用于恢复警告与常驻标识，不信任本地缓存） */
        proctor: proctoring.summaryOf(a),
        /* 异常作答监测：仅下发开关与可配置规则阈值，客户端据此采集识别（历史异常记录不对学生下发） */
        answerMonitor: {
          enabled: CONFIG.answerMonitor.enabled !== false,
          ruleVersion: answerMonitor.config.ruleVersion,
          rules: answerMonitor.publicRules()
        },
        groups: (paperById(a.paperId).groups || []).map((g) => ({ id: g.id, name: g.name })),
        questions: a.snapshot.map((q) => ({
          qid: q.qid,
          type: q.type,
          stem: q.stem,
          options: optionList(q),
          score: q.score,
          group: q.group,
          blankCount: Array.isArray(q.answer) ? q.answer.length : 1
        }))
      });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/answers$/);
    if (m && method === 'PATCH') {
      need(me, expired);
      /* 先读完请求体再做状态与截止时间判断：期间若已交卷或已到截止时间，迟到答案一律不写入 */
      const b = await body(req);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a || a.userId !== me.id) return fail(res, 'FORBIDDEN', '不可保存他人答卷', 403);
      const exam = examById(a.examId) || {};
      const expiredNow = attemptDeadlineExpired(a, exam);
      if (a.status !== 'answering') {
        /* 已因到期自动交卷：仍返回明确截止错误码，前端据此切到“已自动交卷”视图 */
        if (a.submitCause === 'deadline_auto') return deadlineFail(res, a);
        return fail(res, 'CONFLICT', '答卷已提交');
      }
      if (expiredNow) {
        finalizeExpiredAttempt(a, exam, { requestId: res.rid });
        return deadlineFail(res, a);
      }
      if (rejectClientScoreFields(res, b)) return true;
      applyAnswersToAttempt(a, b.answers || {});
      save();
      return ok(res, { savedAt: iso(now()), count: Object.keys(a.answers).length });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/events$/);
    if (m && method === 'POST') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* §8.2 数据范围：只能写自己的答卷（教师不可代写；管理员仅测试答卷场景兼容原逻辑） */
      if (a.userId !== me.id && me.role !== 'admin') return fail(res, 'FORBIDDEN', '不可写入他人答卷', 403);
      const b = await body(req);
      if (rejectClientScoreFields(res, b)) return true;
      /* 最新答案可随事件一并上报：第二次离开触发自动交卷时，确保已答内容（含尚未等到 20 秒自动保存的作答）一并保留并参与判分。
         仅答卷本人、作答中且未超过截止时间时有效；字段经白名单裁剪且只接受试卷内题号。 */
      if (b && b.answers && a.status === 'answering' && a.userId === me.id
        && !attemptDeadlineExpired(a, examById(a.examId) || {})) {
        try { applyAnswersToAttempt(a, b.answers); } catch (e) { logLine(`[PROCTOR] 随事件合并答案失败 attempt=${a.id} ${e.message}`); }
      }
      const list = Array.isArray(b.events) ? b.events : [b];
      if (!list.length) return fail(res, 'VALIDATION_ERROR', 'events 不能为空', 400);
      if (list.length > ((CONFIG.proctor && CONFIG.proctor.maxEventsPerRequest) || 200)) {
        return fail(res, 'VALIDATION_ERROR', '单次上报事件数量超过上限', 400);
      }
      /* 兼容字段校验：每条事件必须为对象且带 type；其余字段由 proctoring 白名单裁剪 */
      const invalid = list.some((e) => !e || typeof e !== 'object' || typeof e.type !== 'string' || !e.type.trim());
      if (invalid) return fail(res, 'VALIDATION_ERROR', '事件格式不合法（需为包含 type 的对象）', 400);
      const handled = proctoring.handleEvents(a, me, list);
      if (handled.error) return fail(res, handled.error.code, handled.error.message, handled.error.http || 400);
      save();
      /* 切屏累计达阈值（默认第 3 次）→ 汇聚为「高频切屏」异常并广播管理员端与教师端 */
      try { v2Domain.syncAnomaliesFromDB(DB, { broadcast: true }); } catch (e) { logLine(`[ANOMALY-SYNC] 切屏异常汇聚失败 ${e.message}`); }
      /* 三端实时同步：学生考试中离开页面 / 触发作弊嫌疑等异常 → 服务端立即广播给教师端、管理员端 */
      try {
        const results = Array.isArray(handled.results) ? handled.results : [];
        const leaveRelated = results.some(
          (r) => r && (r.counted || r.cheatNewlyTriggered || r.action === 'warned' || r.action === 'cheat_suspect')
        );
        const proctor = handled.proctor || {};
        if (leaveRelated || proctor.cheatTriggered || (proctor.effectiveLeaveCount || 0) > 0) {
          const stu = (DB.users || []).find((u) => u.id === a.userId) || {};
          const ex = examById(a.examId) || {};
          syncHub.publish('exam.proctor_event', {
            roles: ['teacher', 'admin'],
            data: {
              attemptId: a.id,
              examId: a.examId,
              examTitle: ex.title || proctor.examTitle || '',
              userId: a.userId,
              studentName: stu.name || stu.realName || proctor.studentName || a.userId,
              studentNo: stu.studentNo || stu.account || proctor.studentNo || '',
              leaveCount: proctor.effectiveLeaveCount || 0,
              overlayCount: proctor.overlayCount || 0,
              cheatTriggerMethod: proctor.cheatTriggerMethod || null,
              status: proctor.status || 'normal',
              cheatTriggered: !!proctor.cheatTriggered,
              autoSubmitted: !!proctor.autoSubmitted,
              occurredAt: iso(now())
            }
          });
        }
      } catch (e) {
        logLine(`[SYNC] 监考异常同步事件异常 attempt=${a.id} ${e.message}`);
      }
      /* 原返回 count 字段保留兼容旧客户端；新增 results（按事件顺序的判定结果）与 proctor（当前状态摘要） */
      return ok(res, { count: a.events.length, results: handled.results, proctor: handled.proctor });
    }

    /* ---------- 异常作答监测：学生端埋点采集上报（单事件或批量打包） ---------- */
    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/answer-events$/);
    if (m && method === 'POST') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* 数据范围：只能写自己的答卷（管理员测试答卷兼容） */
      if (a.userId !== me.id && me.role !== 'admin') return fail(res, 'FORBIDDEN', '不可写入他人答卷异常作答事件', 403);
      const b = await body(req);
      if (rejectClientScoreFields(res, b)) return true;
      const list = Array.isArray(b && b.events) ? b.events : [b];
      if (!list.length || list.some((e) => !e || typeof e !== 'object')) {
        return fail(res, 'VALIDATION_ERROR', 'events 不能为空且每条须为对象', 400);
      }
      const handled = answerMonitor.handleEvents(a, me, list, {
        batchId: b && b.batchId ? b.batchId : '',
        /* 保留客户端上报方式（批量/单条/交卷前补发/卸载兜底），非法值回退为 batch/single */
        channel: ['batch', 'single', 'final_flush', 'keepalive'].includes(b && b.channel)
          ? b.channel
          : (Array.isArray(b && b.events) ? 'batch' : 'single')
      });
      if (handled.error) return fail(res, handled.error.code, handled.error.message, handled.error.http || 400);
      save();
      /* 三端实时同步：学生作答异常事件入库 → 服务端广播教师端、管理员端刷新异常提醒 */
      try {
        if ((handled.created || 0) + (handled.updated || 0) > 0) {
          const stu = (DB.users || []).find((u) => u.id === a.userId) || {};
          const ex = examById(a.examId) || {};
          syncHub.publish('exam.answer_anomaly', {
            roles: ['teacher', 'admin'],
            data: {
              attemptId: a.id,
              examId: a.examId,
              examTitle: ex.title || '',
              userId: a.userId,
              studentName: stu.name || stu.realName || a.userId,
              studentNo: stu.studentNo || stu.account || '',
              created: handled.created || 0,
              updated: handled.updated || 0,
              receivedAt: iso(now())
            }
          });
        }
      } catch (e) {
        logLine(`[SYNC] 异常作答同步事件异常 attempt=${a.id} ${e.message}`);
      }
      return ok(res, handled);
    }

    /* ---------- 异常作答监测：规则查询（客户端也可从答卷接口获取） ---------- */
    if (p === '/api/v1/answer-monitor/rules' && method === 'GET') {
      need(me, expired);
      return ok(res, {
        enabled: CONFIG.answerMonitor.enabled !== false,
        ruleVersion: answerMonitor.config.ruleVersion,
        rules: answerMonitor.publicRules()
      });
    }

    /* ---------- 异常作答监测：教师/管理员查询异常明细列表 ---------- */
    if (p === '/api/v1/answer-monitor/records' && method === 'GET') {
      need(me, expired);
      if (me.role !== 'teacher' && me.role !== 'admin') return fail(res, 'FORBIDDEN', '仅教师或管理员可查看异常作答记录', 403);
      return ok(res, answerMonitor.listRecords({
        examId: url.searchParams.get('examId') || 'ALL',
        attemptId: url.searchParams.get('attemptId') || '',
        studentId: url.searchParams.get('studentId') || '',
        anomalyType: url.searchParams.get('anomalyType') || ''
      }));
    }

    /* ---------- 异常作答监测：单份答卷异常汇总（教师/管理员/本人） ---------- */
    m = p.match(/^\/api\/v1\/answer-monitor\/attempts\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      if (me.role === 'student' && a.userId !== me.id) return fail(res, 'FORBIDDEN', '不可查看他人异常作答记录', 403);
      return ok(res, answerMonitor.summaryOf(a));
    }

    /* ---------- 防作弊：违规汇总查询与复核（教师/管理员/本人） ---------- */
    m = p.match(/^\/api\/v1\/proctor\/attempts\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      if (me.role === 'student' && a.userId !== me.id) return fail(res, 'FORBIDDEN', '不可查看他人防作弊记录', 403);
      return ok(res, proctoring.summaryOf(a));
    }

    if (p === '/api/v1/proctor/records' && method === 'GET') {
      need(me, expired);
      if (me.role !== 'teacher' && me.role !== 'admin') return fail(res, 'FORBIDDEN', '仅教师或管理员可查看防作弊记录', 403);
      const examId = url.searchParams.get('examId') || 'ALL';
      return ok(res, proctoring.listRecords({ examId }));
    }

    m = p.match(/^\/api\/v1\/proctor\/records\/([\w-]+)\/review$/);
    if (m && method === 'POST') {
      need(me, expired);
      if (me.role !== 'teacher' && me.role !== 'admin') return fail(res, 'FORBIDDEN', '仅教师或管理员可复核作弊记录', 403);
      const b = await body(req);
      const action = String(b.action || '');
      if (action !== 'confirm_cheat' && action !== 'dismiss' && action !== 'withdraw') {
        return fail(res, 'VALIDATION_ERROR', 'action 仅支持 confirm_cheat / dismiss / withdraw', 400);
      }
      const r = proctoring.review(m[1], action, me, b.note);
      if (!r.ok) return fail(res, r.code || 'BAD_REQUEST', r.message || '复核失败', r.http || 400);
      return ok(res, r.data);
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/submit$/);
    if (m && method === 'POST') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* §8.2 数据范围：只能交自己的答卷 */
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可提交他人答卷', 403);
      /* 提交幂等：已交卷（含第二次离开 / 到期自动交卷后）再次提交直接返回，不改写成绩与作答内容 */
      if (a.status !== 'answering') {
        return ok(res, {
          alreadySubmitted: true,
          attemptId: a.id,
          status: a.status,
          submittedAt: a.submittedAt,
          submitCause: a.submitCause || null,
          autoSubmitted: !!a.autoSubmitted,
          deadlineExpired: a.submitCause === 'deadline_auto',
          message: a.submitCause === 'deadline_auto'
            ? '考试时间已到，答卷已由系统自动提交并锁定，无需重复交卷'
            : (a.submitCause === 'proctor_cheat_auto'
              ? '检测到再次离开考试页面，答卷已由系统自动提交并锁定，不可重复交卷'
              : '答卷已提交，无需重复交卷')
        });
      }
      const exam = examById(a.examId) || {};
      const b = await body(req);
      if (rejectClientScoreFields(res, b)) return true;
      /* 请求体读取期间可能刚跨过截止时间或已被到期巡检自动交卷：重新校验，超时后不再接受任何迟到答案 */
      if (a.status !== 'answering') {
        return ok(res, {
          alreadySubmitted: true,
          attemptId: a.id,
          status: a.status,
          submittedAt: a.submittedAt,
          submitCause: a.submitCause || null,
          autoSubmitted: !!a.autoSubmitted,
          deadlineExpired: a.submitCause === 'deadline_auto',
          message: a.submitCause === 'deadline_auto'
            ? '考试时间已到，答卷已由系统自动提交并锁定，无需重复交卷'
            : '答卷已提交，无需重复交卷'
        });
      }
      const deadlineExpired = attemptDeadlineExpired(a, exam);
      const out = finalizeAttemptSubmission(a, me, {
        /* 超过截止时间：忽略客户端随交卷提交的迟到答案，仅按截止前已保存的作答判分 */
        answers: deadlineExpired ? undefined : (b && b.answers),
        auto: deadlineExpired,
        cause: deadlineExpired ? 'deadline' : undefined,
        requestId: res.rid
      });
      if (out.already) {
        return ok(res, {
          alreadySubmitted: true,
          attemptId: a.id,
          status: a.status,
          submittedAt: a.submittedAt,
          submitCause: a.submitCause || null,
          autoSubmitted: !!a.autoSubmitted,
          deadlineExpired: a.submitCause === 'deadline_auto' || deadlineExpired,
          message: '答卷已提交，无需重复交卷'
        });
      }
      const result = out.result;
      const hasEssay = out.hasEssay;
      const ag = a.aiGrading || null;
      let message = hasEssay ? '简答题已进入 AI 评分' : '成绩已生效';
      if (deadlineExpired) {
        message = hasEssay
          ? '考试时间已到，已按截止前保存的答案自动交卷；简答题已进入 AI 评分'
          : '考试时间已到，已按截止前保存的答案自动交卷';
      } else if (hasEssay && a.status === 'graded') {
        const st = ag && ag.status;
        message = st === AI_GRADING_STATUS.DONE || st === AI_GRADING_STATUS.PARTIAL
          ? '主观题 AI 评分已完成，成绩已生效'
          : '成绩已生效（AI 评分不可用，按初评计分）';
      } else if (hasEssay && ag) {
        if (ag.status === AI_GRADING_STATUS.PENDING || ag.status === AI_GRADING_STATUS.GRADING) {
          message = '主观题已提交，AI 正在评分，完成后自动生成成绩';
        } else if (ag.status === AI_GRADING_STATUS.DONE || ag.status === AI_GRADING_STATUS.PARTIAL) {
          message = '主观题 AI 评分已完成，成绩已生效';
        } else if (ag.status === AI_GRADING_STATUS.FAILED) {
          message = '主观题已提交，AI 评分暂不可用，已按初评计分';
        }
      }
      return ok(res, {
        attemptId: a.id,
        objectiveScore: result.objective,
        totalScore: a.status === 'graded' ? a.totalScore : result.total,
        status: a.status,
        deadlineExpired,
        autoSubmitted: deadlineExpired,
        submitCause: a.submitCause || (deadlineExpired ? 'deadline_auto' : 'manual'),
        needReview: hasEssay && a.status !== 'graded',
        aiGrading: publicAiGrading(a),
        message
      });
    }

    m = p.match(/^\/api\/v1\/attempts\/([\w-]+)\/result$/);
    if (m && method === 'GET') {
      need(me, expired);
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      /* §8.2 数据范围：成绩单只对本人开放，教师/管理员可查（阅卷与统计需要） */
      if (a.userId !== me.id && me.role === 'student') return fail(res, 'FORBIDDEN', '不可查看他人成绩单', 403);
      /* 已超时仍显示作答中的答卷：查看成绩前先按截止前已保存答案自动交卷，保证成绩与状态一致 */
      if (a.status === 'answering' && attemptDeadlineExpired(a, examById(a.examId) || {})) {
        finalizeExpiredAttempt(a, examById(a.examId) || {});
      }
      ensureLegacyAiGrading(a);
      const exam = examById(a.examId);
      const paper = paperById(a.paperId);
      const graded = a.status === 'graded';
      /* 答案开放口径：学员交卷后立即可见分数，标准答案/解析/评分反馈须等本场考试 endAt 到达后自动开放；
         教师/管理员因阅卷与复核需要直接进入答案。 */
      const isStaff = ['admin', 'teacher'].includes(me.role) || (Array.isArray(me.roles) && me.roles.some((r) => ['admin', 'teacher'].includes(r)));
      const canSeeAnswer = isStaff || isAnswerReleasedByExamEnd(exam);
      const admission = DB.admissions.find((x) => x.attemptId === a.id);
      const aiGrading = publicAiGrading(a);
      const passLine = round1(paper.totalScore * paper.passRate);
      const report = buildAttemptReport(a, passLine);
      let pendingReason = graded ? a.failReason : '成绩正在生成';
      if (!graded) {
        if (aiGrading.status === AI_GRADING_STATUS.PENDING || aiGrading.status === AI_GRADING_STATUS.GRADING) {
          pendingReason = '主观题 AI 正在评分，完成后自动生成成绩';
        } else if (aiGrading.status === AI_GRADING_STATUS.DONE) {
          pendingReason = '主观题 AI 评分已完成，正在生成成绩';
        } else if (aiGrading.status === AI_GRADING_STATUS.PARTIAL) {
          pendingReason = '部分主观题 AI 未完成，已按已有评分生成成绩';
        } else if (aiGrading.status === AI_GRADING_STATUS.FAILED) {
          pendingReason = '主观题 AI 评分暂不可用，已按初评生成成绩';
        }
      }
      return ok(res, {
        id: a.id,
        examId: a.examId,
        examTitle: exam.title,
        examType: exam.type,
        paperTitle: paper.title,
        status: a.status,
        submittedAt: a.submittedAt,
        submitCause: a.submitCause || null,
        autoSubmitted: !!a.autoSubmitted,
        autoSubmittedAt: a.autoSubmittedAt || null,
        totalScore: a.totalScore,
        objectiveScore: a.objectiveScore,
        essayScore: a.essayScore,
        passLine,
        totalPassed: a.totalPassed,
        dualPass: graded ? a.dualPass : null,
        estimateDualPass: a.dualPass,
        failReason: pendingReason,
        report,
        aiGrading,
        failType: a.failType,
        level: a.level,
        groups: a.groups,
        events: (a.events || []).filter((e) => e.type !== 'heartbeat'),
        /* 防作弊复核状态：作弊嫌疑答卷成绩显示"待复核"，最终认定归教师 */
        proctor: proctoring.summaryOf(a),
        admission: admission || null,
        canSeeAnswer,
        answersLocked: !canSeeAnswer,
        endAt: exam.endAt || null,
        answerReleaseAt: exam.endAt || null,
        details: (a.details || []).map((d) => {
          const snap = a.snapshot.find((s) => s.qid === d.qid);
          return {
            qid: d.qid,
            type: d.type,
            stem: snap.stem,
            options: optionList(snap),
            score: d.score,
            awarded: d.awarded,
            group: d.group,
            groupName: (a.groups || []).find((g) => g.id === d.group)?.name || '',
            answer: canSeeAnswer ? snap.answer : null,
            analysis: canSeeAnswer ? snap.analysis : null,
            myAnswer: canSeeAnswer ? d.answer : null,
            wrong: Number(d.awarded || 0) < Number(d.score || 0),
            /* 学生成绩单只下发 AI 反馈文本，不下发评分要点/权重/命中清单等评分规则；答案未开放时连反馈一起锁定 */
            ai: canSeeAnswer ? publicAiFeedback(d.ai) : null,
            aiGradingError: canSeeAnswer && d.aiGradingError ? { message: String(d.aiGradingError.message || 'AI 评分未完成') } : null,
            review: canSeeAnswer ? ((a.reviews || []).find((r) => r.qid === d.qid) || null) : null,
            chapterId: snap.chapterId,
            kp: snap.kp
          };
        })
      });
    }

    if (p === '/api/v1/records') {
      need(me, expired);
      const rows = attemptsOf(me.id).slice()
        .sort((a, b) => ((a.submittedAt || a.startedAt) < (b.submittedAt || b.startedAt) ? 1 : -1))
        .map((a) => {
          const brief = attemptBrief(a);
          const exam = examById(a.examId);
          const paper = paperById(a.paperId);
          const passLine = paper ? round1(paper.totalScore * paper.passRate) : brief.passLine;
          const report = buildAttemptReport(a, passLine);

          /* 排名同样由服务端按本场考试已确认成绩计算；待教师确认的答卷不参与排名 */
          let rank = null;
          let beatPercent = null;
          let totalParticipants = 0;
          if (report.graded) {
            const bestByUser = new Map();
            for (const x of DB.attempts.filter((y) => y.examId === a.examId && y.status === 'graded')) {
              const prev = bestByUser.get(x.userId);
              if (
                !prev ||
                Number(x.totalScore || 0) > Number(prev.totalScore || 0) ||
                (Number(x.totalScore || 0) === Number(prev.totalScore || 0) &&
                  String(x.submittedAt || '') < String(prev.submittedAt || ''))
              ) {
                bestByUser.set(x.userId, x);
              }
            }
            const ranked = Array.from(bestByUser.values()).sort((x, y) => {
              const diff = Number(y.totalScore || 0) - Number(x.totalScore || 0);
              return diff || String(x.submittedAt || '').localeCompare(String(y.submittedAt || ''));
            });
            totalParticipants = ranked.length;
            const myBest = ranked.find((x) => x.userId === me.id);
            const idx = myBest && myBest.id === a.id ? ranked.findIndex((x) => x.userId === me.id) : -1;
            if (idx >= 0) {
              rank = idx + 1;
              beatPercent = ranked.length > 1 ? Math.round(((ranked.length - rank) / (ranked.length - 1)) * 100) : 100;
            }
          }

          const started = a.startedAt ? new Date(a.startedAt).getTime() : 0;
          const submitted = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
          const durationSec = started && submitted && submitted >= started ? Math.round((submitted - started) / 1000) : 0;
          const chapterName =
            (a.snapshot && a.snapshot.length
              ? (DB.chapters.find((c) => c.id === a.snapshot[0].chapterId) || {}).name
              : '') || '';

          return {
            ...brief,
            /* 老答卷所属考试已被删除时仍给出可读标题，避免历史报告卡片空白 */
            examTitle: brief.examTitle || brief.paperTitle || '历史考试',
            attemptId: a.id,
            report,
            aiGrading: publicAiGrading(a),
            score: a.totalScore,
            passed: report.passed,
            rank,
            beatPercent,
            totalParticipants,
            durationSec,
            wrongCount: report.wrongCount,
            chapterName,
            /* 成绩单/报告页均可查看；标准答案须等本场考试结束时间到达后才开放 */
            answerReleased: a.status !== 'answering' && isAnswerReleasedByExamEnd(exam),
            answerReleaseAt: exam ? exam.endAt || null : null,
            canViewReport: a.status !== 'answering',
            status: a.status
          };
        });
      return ok(res, paginate(rows, url));
    }

    /* ==================== 成绩中心（教师端） ====================
     * 数据来源：attempts(status='graded')，与「分析看板」同源，不另建成绩表。
     * 字段口径：对外成绩单字段由 training.buildScoreRecord() 统一产出，教师端只追加展示字段，
     *           因此「页面看到的分数」与「推给实训平台的分数」必然一致（详见 docs/training-integration.md §11）。
     * 权限：查看需 stats:read；推送需 score:push（教师端只能按考试或勾选推送，不能推全平台）。
     */
    if (p === '/api/v1/teacher/scores' && method === 'GET') {
      need(me, expired, 'stats:read');
      const r = scores.list(DB, {
        examId: url.searchParams.get('examId') || '',
        courseId: url.searchParams.get('courseId') || '',
        keyword: url.searchParams.get('keyword') || '',
        passed: url.searchParams.get('passed'),
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        page: url.searchParams.get('page'),
        pageSize: url.searchParams.get('pageSize')
      });
      return ok(res, { ...r, schemaVersion: training.SCHEMA_VERSION, generatedAt: iso(now()) });
    }

    /* 推送流水（教师端）：只看与本场考试相关的批次，用于回答「这份成绩到底同步出去没有」 */
    if (p === '/api/v1/teacher/scores/push-logs' && method === 'GET') {
      need(me, expired, 'score:push');
      const examId = String(url.searchParams.get('examId') || '');
      const list = examId
        ? DB.trainingPushLogs.filter((x) => (x.examIds || []).includes(examId))
        : DB.trainingPushLogs;
      return ok(res, {
        ...paginate(list, url),
        training: {
          enabled: CONFIG.training.enabled,
          target: CONFIG.training.baseUrl || '',
          platformCode: CONFIG.training.platformCode
        }
      });
    }

    /* 成绩推送：教师端入口。限定 examId 或勾选的 attemptIds，避免一键推走全平台成绩 */
    if (p === '/api/v1/teacher/scores/push' && method === 'POST') {
      need(me, expired, 'score:push');
      const b = await body(req);
      /* 重试（带 pushId）按首次记录的 attemptIds 重放，不再要求 examId */
      if (!b.pushId && !b.examId && !(Array.isArray(b.attemptIds) && b.attemptIds.length)) {
        return fail(res, 'VALIDATION_ERROR', '请指定考试 examId 或勾选要推送的答卷 attemptIds');
      }
      const r = await runTrainingPush(me, b, { trigger: 'teacher' });
      if (r.error) return fail(res, r.error, r.message);
      return ok(res, r.data);
    }

    /* 单条成绩详情：教师端内部视图，含逐题得分与题干（对外接口不提供这些字段） */
    m = p.match(/^\/api\/v1\/teacher\/scores\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'stats:read');
      const r = scores.detail(DB, m[1]);
      if (r.error === 'not_found') return fail(res, 'NOT_FOUND', '成绩记录不存在');
      if (r.error === 'not_graded') return fail(res, 'BUSINESS_ERROR', `该答卷当前状态为 ${r.status}，成绩尚未生效`);
      return ok(res, { schemaVersion: training.SCHEMA_VERSION, ...r });
    }

    /* ---- V2 三端移动端领域接口（题库刷题 / 错题重写 / 排行榜 / 学习方案 / AI出题与融合错题组卷 / 异常检测与埋点 / 教师学情与通知） ---- */
    if (p.startsWith('/api/v1/v2/')) {
      const handled = await v2Domain.handle({ p, method, req, res, url, me, expired, body, ok, fail, DB, save, audit });
      if (handled) return;
    }

    /* ---- 错题本 ----
       教师端已收敛为「查看学生考试情况 + 成绩」，错题本是学员作答链路，教师不持有权限点。 */
    if (p === '/api/v1/wrong-book') {
      need(me, expired, 'wrongbook:manage');
      const map = new Map();
      attemptsOf(me.id)
        .filter((a) => a.status === 'graded')
        .forEach((a) => {
          (a.details || []).forEach((d) => {
            if (d.type === 'essay') return;
            if (d.level === 'full') return;
            const snap = a.snapshot.find((s) => s.qid === d.qid);
            const key = d.qid;
            const prev = map.get(key);
            /* 考试未结束时，错题本只保留错题痕迹与自作答，不提前泄露标准答案与解析 */
            const released = isAnswerReleasedByExamEnd(examById(a.examId));
            const item = {
              qid: d.qid,
              stem: snap.stem,
              type: d.type,
              options: snap.options,
              answer: released ? snap.answer : (prev ? prev.answer : null),
              analysis: released ? snap.analysis : (prev ? prev.analysis : null),
              myAnswer: d.answer,
              kp: snap.kp,
              chapterId: snap.chapterId,
              chapterName: (DB.chapters.find((c) => c.id === snap.chapterId) || {}).name || '',
              courseId: snap.courseId || (DB.chapters.find((c) => c.id === snap.chapterId) || {}).courseId,
              wrongCount: (prev ? prev.wrongCount : 0) + 1,
              lastAt: a.submittedAt,
              mastered: prev ? prev.mastered : false
            };
            map.set(key, item);
          });
        });
      // 已掌握状态持久化在 users 上
      const mastered = (me.masteredWrong || []);
      const allKps = DB.chapters.flatMap((c) => c.kps);
      const list = [...map.values()].map((x) => ({
        ...x,
        mastered: mastered.includes(x.qid),
        kpNames: (x.kp || []).map((k) => (allKps.find((y) => y.id === k) || {}).name || k)
      }));
      const kpStat = {};
      list.forEach((x) => (x.kp || []).forEach((k) => (kpStat[k] = (kpStat[k] || 0) + 1)));
      return ok(res, {
        list: list.sort((a, b) => b.wrongCount - a.wrongCount),
        kpStat: Object.entries(kpStat).map(([id, n]) => ({
          id, n, name: (DB.chapters.flatMap((c) => c.kps).find((k) => k.id === id) || {}).name || id
        })).sort((a, b) => b.n - a.n)
      });
    }
    if (p === '/api/v1/wrong-book/master' && method === 'POST') {
      need(me, expired, 'wrongbook:manage');
      const b = await body(req);
      me.masteredWrong = me.masteredWrong || [];
      if (b.mastered) {
        if (!me.masteredWrong.includes(b.qid)) me.masteredWrong.push(b.qid);
      } else {
        me.masteredWrong = me.masteredWrong.filter((x) => x !== b.qid);
      }
      save();
      return ok(res, { qid: b.qid, mastered: !!b.mastered });
    }

    /* ---- 准入资格 ---- */
    if (p === '/api/v1/admissions') {
      need(me, expired, 'admission:read');
      const rows = DB.admissions
        .filter((a) => (me.role === 'student' ? a.userId === me.id : true))
        .map((a) => ({ ...a, expired: new Date(a.expireAt) < now(), examType: (examById(a.examId) || {}).type }))
        .sort((x, y) => (x.expireAt < y.expireAt ? 1 : -1));
      return ok(res, paginate(rows, url));
    }

    /* ---- 课程与章节（命题原料） ---- */
    if (p === '/api/v1/courses') {
      need(me, expired, 'course:read');
      const rows = DB.courses.map((c) => ({
        ...c,
        chapterCount: DB.chapters.filter((x) => x.courseId === c.id).length,
        questionCount: DB.questions.filter((q) => q.courseId === c.id).length
      }));
      return ok(res, paginate(rows, url));
    }
    m = p.match(/^\/api\/v1\/chapters\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'chapter:read');
      const ch = DB.chapters.find((c) => c.id === m[1]);
      if (!ch) return fail(res, 'NOT_FOUND', '章节不存在');
      return ok(res, {
        ...ch,
        kpStats: ch.kps.map((k) => ({ ...k, questionCount: DB.questions.filter((q) => q.kp.includes(k.id)).length })),
        questionCount: DB.questions.filter((q) => q.chapterId === ch.id).length
      });
    }

    /* ---- AI 命题 ---- */
    if (p === '/api/v1/ai/jobs' && method === 'POST') {
      need(me, expired, 'question:create');
      const b = await body(req);
      const ch = DB.chapters.find((c) => c.id === b.chapterId);
      if (!ch) return fail(res, 'NOT_FOUND', '章节不存在');
      const params = {
        count: Math.min(20, Math.max(3, Number(b.count) || 12)),
        typeRatio: b.typeRatio || { single: 50, multiple: 20, judge: 15, blank: 10, essay: 5 },
        difficultyRatio: b.difficultyRatio || { easy: 40, medium: 40, hard: 20 },
        kpIds: b.kpIds && b.kpIds.length ? b.kpIds : ch.kps.map((k) => k.id)
      };
      const job = {
        id: uid('job'),
        chapterId: ch.id,
        courseId: ch.courseId,
        params,
        createdAt: iso(now()),
        createdBy: me.id,
        candidates: [],
        status: 'running'
      };
      const kps = ch.kps.filter((k) => params.kpIds.includes(k.id));
      job.candidates = genCandidates(ch, kps.length ? kps : ch.kps, params).map((c) => ({
        ...c,
        trace: { ...c.trace, jobId: job.id }
      }));
      DB.jobs.unshift(job);
      audit(me.name, me.role, 'AI 命题', job.id, `「${ch.name}」生成 ${job.candidates.length} 题`);
      save();
      return ok(res, { jobId: job.id });
    }
    if (p === '/api/v1/ai/jobs' && method === 'GET') {
      need(me, expired, 'job:manage');
      const jobRows = DB.jobs.map((j) => ({
        id: j.id,
        chapterName: (DB.chapters.find((c) => c.id === j.chapterId) || {}).name,
        createdAt: j.createdAt,
        // 历史任务可能因提前中断仍停留在 running，按已耗时长重新判定，避免列表永久显示“进行中”
        status: jobProgress(j).done ? 'completed' : 'in_progress',
        count: j.candidates.length,
        approved: j.candidates.filter((c) => c.review === 'approved').length
      }));
      return ok(res, paginate(jobRows, url));
    }
    m = p.match(/^\/api\/v1\/ai\/jobs\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'job:manage');
      const job = DB.jobs.find((j) => j.id === m[1]);
      if (!job) return fail(res, 'NOT_FOUND', '任务不存在');
      const ch = DB.chapters.find((c) => c.id === job.chapterId);
      const prog = jobProgress(job);
      if (prog.done) job.status = 'done';
      if (!prog.done) {
        return ok(res, { id: job.id, status: 'in_progress', progress: prog, chapter: { id: ch.id, name: ch.name }, candidates: [] });
      }
      return ok(res, {
        id: job.id,
        status: jobStatusOut(job),
        progress: prog,
        chapter: { id: ch.id, name: ch.name, body: ch.body, kps: ch.kps },
        params: job.params,
        candidates: job.candidates
      });
    }
    m = p.match(/^\/api\/v1\/ai\/jobs\/([\w-]+)\/review$/);
    if (m && method === 'POST') {
      need(me, expired, 'question:review');
      const job = DB.jobs.find((j) => j.id === m[1]);
      if (!job) return fail(res, 'NOT_FOUND', '任务不存在');
      const b = await body(req);
      const approveIds = b.approve || [];
      const reject = b.reject || [];
      let created = 0;
      approveIds.forEach((cid) => {
        const c = job.candidates.find((x) => x.id === cid);
        if (!c) return;
        if (DB.questions.some((q) => q.stem === c.stem)) return;
        const q = {
          id: uid('q'),
          type: c.type,
          courseId: job.courseId,
          chapterId: job.chapterId,
          kp: c.kp,
          stem: c.stem,
          options: c.options,
          answer: c.answer,
          analysis: c.analysis,
          difficulty: c.difficulty,
          score: c.score,
          scorePoints: c.scorePoints,
          sourceType: 'ai',
          sourceJobId: job.id,
          bank: 'ai',            // 归档去向：AI 题库
          origin: 'ai_workbench', // 来源链路：AI 命题工作台审核入库
          trace: c.trace,        // 正文溯源：课程/章节/正文哈希/任务/模型
          fromBody: c.fromBody,
          status: 'published',
          reviewedBy: me.name,
          reviewedById: me.id,
          reviewedAt: iso(now()),
          stats: { attempts: 0, correct: 0 },
          createdAt: iso(now()),
          updatedAt: iso(now()),
          createdBy: me.id,
          updatedBy: me.id
        };
        DB.questions.push(q);
        c.review = 'approved';
        c.questionId = q.id;
        created += 1;
      });
      reject.forEach((r) => {
        const c = job.candidates.find((x) => x.id === (r.id || r));
        if (c) {
          c.review = 'rejected';
          c.rejectReason = r.reason || '教师淘汰';
        }
      });
      job.status = 'reviewed';
      audit(me.name, me.role, '题目审核', job.id, `通过 ${created} 题，淘汰 ${reject.length} 题`);
      save();
      return ok(res, { created, rejected: reject.length });
    }

    /* ---- 题库 ---- */
    if (p === '/api/v1/questions') {
      need(me, expired, 'question:read');
      const type = url.searchParams.get('type');
      const kw = url.searchParams.get('kw');
      let list = DB.questions.slice();
      if (type) list = list.filter((q) => q.type === type);
      if (kw) list = list.filter((q) => q.stem.includes(kw));
      const rows = list.map((q) => ({
        ...q,
        chapterName: (DB.chapters.find((c) => c.id === q.chapterId) || {}).name,
        kpNames: (q.kp || []).map((k) => (DB.chapters.flatMap((c) => c.kps).find((x) => x.id === k) || {}).name || k)
      }));
      return ok(res, paginate(rows, url));
    }

    /* ---- AI 题库（仅收录 AI 命题工作台审核通过的题目） ---- */
    const aiBankQuestions = () => DB.questions.filter((q) => q.bank === 'ai' || (q.sourceType === 'ai' && q.sourceJobId));
    const kpNameOf = (id) => (DB.chapters.flatMap((c) => c.kps).find((x) => x.id === id) || {}).name || id;

    if (p === '/api/v1/ai-bank/summary' && method === 'GET') {
      need(me, expired, 'question:read');
      const list = aiBankQuestions();
      const countBy = (fn) => list.reduce((acc, q) => {
        const k = fn(q) || 'unknown';
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {});
      const byStatus = countBy((q) => q.status || 'published');
      return ok(res, {
        total: list.length,
        byStatus: { published: byStatus.published || 0, offline: byStatus.offline || 0, archived: byStatus.archived || 0 },
        byType: countBy((q) => q.type),
        byDifficulty: countBy((q) => q.difficulty),
        jobs: new Set(list.map((q) => q.sourceJobId)).size,
        courses: DB.courses.map((c) => ({ id: c.id, name: c.name, count: list.filter((q) => q.courseId === c.id).length })),
        latestAt: list.reduce((t, q) => (String(q.createdAt) > t ? String(q.createdAt) : t), '')
      });
    }
    if (p === '/api/v1/ai-bank/questions' && method === 'GET') {
      need(me, expired, 'question:read');
      const qp = (k) => (url.searchParams.get(k) || '').trim();
      const courseId = qp('courseId');
      const chapterId = qp('chapterId');
      const kpId = qp('kpId');
      const type = qp('type');
      const difficulty = qp('difficulty');
      const status = qp('status');
      const kw = qp('kw');
      let list = aiBankQuestions().slice();
      if (courseId) list = list.filter((q) => q.courseId === courseId);
      if (chapterId) list = list.filter((q) => q.chapterId === chapterId);
      if (kpId) list = list.filter((q) => (q.kp || []).includes(kpId));
      if (type) list = list.filter((q) => q.type === type);
      if (difficulty) list = list.filter((q) => q.difficulty === difficulty);
      if (status) list = list.filter((q) => (q.status || 'published') === status);
      if (kw) list = list.filter((q) => q.stem.includes(kw) || String(q.analysis || '').includes(kw));
      list.sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? 1 : -1));
      const rows = list.map((q) => ({
        ...q,
        courseName: (DB.courses.find((c) => c.id === q.courseId) || {}).name || '',
        chapterName: (DB.chapters.find((c) => c.id === q.chapterId) || {}).name || '',
        kpNames: (q.kp || []).map(kpNameOf),
        status: q.status || 'published',
        // 早期入库的题目未落 trace，这里按章节正文补算，保证溯源信息始终可查
        trace: q.trace || (() => {
          const ch = DB.chapters.find((c) => c.id === q.chapterId);
          if (!ch) return null;
          return {
            courseId: ch.courseId,
            chapterId: ch.id,
            chapterName: ch.name,
            bodyHash: chapterBodyHash(ch),
            jobId: q.sourceJobId || '',
            model: 'yj-local-generator-v1'
          };
        })()
      }));
      return ok(res, paginate(rows, url));
    }
    m = p.match(/^\/api\/v1\/ai-bank\/questions\/([\w-]+)\/status$/);
    if (m && method === 'POST') {
      need(me, expired, 'question:review');
      const q = DB.questions.find((x) => x.id === m[1] && (x.bank === 'ai' || x.sourceType === 'ai'));
      if (!q) return fail(res, 'NOT_FOUND', '题目不存在或不属于 AI 题库');
      const b = await body(req);
      const allow = ['published', 'offline', 'archived'];
      if (!allow.includes(b.status)) return fail(res, 'VALIDATION_ERROR', `status 仅支持 ${allow.join(' / ')}`);
      q.status = b.status;
      q.updatedAt = iso(now());
      q.updatedBy = me.id;
      audit(me.name, me.role, 'AI 题库维护', q.id, `「${q.stem.slice(0, 24)}」状态调整为 ${b.status}`);
      save();
      return ok(res, { id: q.id, status: q.status });
    }

    /* ---- 文档库：题目增删改（管理员） ---- */
    if (p === '/api/v1/ai-bank/questions' && method === 'POST') {
      need(me, expired, 'bank:manage');
      const b = await body(req);
      const ch = DB.chapters.find((c) => c.id === b.chapterId);
      if (!ch) return fail(res, 'VALIDATION_ERROR', '请选择有效的章节');
      const type = ['single', 'multiple', 'judge', 'blank', 'essay'].includes(b.type) ? b.type : 'single';
      const stem = String(b.stem || '').trim();
      if (!stem) return fail(res, 'VALIDATION_ERROR', '题干不能为空');
      let options = (Array.isArray(b.options) ? b.options : []).filter((o) => o && o.id && String(o.content || '').trim());
      const answer = b.answer;
      if (type === 'single' || type === 'multiple') {
        if (options.length < 2) return fail(res, 'VALIDATION_ERROR', '选择题至少需要 2 个选项');
        const ok = type === 'single' ? options.some((o) => o.id === answer) : Array.isArray(answer) && answer.every((a) => options.some((o) => o.id === a));
        if (!ok) return fail(res, 'VALIDATION_ERROR', '正确答案必须是选项之一');
      } else {
        options = [];
      }
      if (type === 'judge' && !['T', 'F'].includes(answer)) return fail(res, 'VALIDATION_ERROR', '判断题答案只能是 T / F');
      if (type === 'essay' && answer != null) return fail(res, 'VALIDATION_ERROR', '简答题不需要预设答案');
      const kp = (Array.isArray(b.kp) ? b.kp : []).filter((id) => ch.kps.some((k) => k.id === id));
      const q = {
        id: uid('q'),
        type,
        courseId: ch.courseId,
        chapterId: ch.id,
        kp,
        stem,
        options,
        answer: type === 'essay' ? null : type === 'blank' ? (Array.isArray(answer) ? answer : [[String(answer || '').trim()]]) : answer,
        analysis: String(b.analysis || ''),
        difficulty: ['easy', 'medium', 'hard'].includes(b.difficulty) ? b.difficulty : 'medium',
        score: Number(b.score) > 0 ? Number(b.score) : 5,
        scorePoints: [],
        sourceType: 'manual',
        bank: 'ai',
        origin: 'doclib_manual',
        status: 'published',
        stats: { attempts: 0, correct: 0 },
        trace: {
          courseId: ch.courseId,
          chapterId: ch.id,
          chapterName: ch.name,
          bodyHash: chapterBodyHash(ch),
          jobId: '',
          model: 'manual-entry'
        },
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        updatedBy: me.id
      };
      DB.questions.push(q);
      audit(me.name, me.role, '题目新增', q.id, `手工录入「${q.stem.slice(0, 24)}」`);
      save();
      return ok(res, q);
    }
    m = p.match(/^\/api\/v1\/ai-bank\/questions\/([\w-]+)$/);
    if (m && method === 'PATCH') {
      need(me, expired, 'bank:manage');
      const q = DB.questions.find((x) => x.id === m[1] && (x.bank === 'ai' || x.sourceType === 'ai'));
      if (!q) return fail(res, 'NOT_FOUND', '题目不存在或不属于本库');
      const b = await body(req);
      const type = b.type && ['single', 'multiple', 'judge', 'blank', 'essay'].includes(b.type) ? b.type : q.type;
      if (b.stem !== undefined) {
        if (!String(b.stem).trim()) return fail(res, 'VALIDATION_ERROR', '题干不能为空');
        q.stem = String(b.stem).trim();
      }
      if (b.chapterId && b.chapterId !== q.chapterId) {
        const ch = DB.chapters.find((c) => c.id === b.chapterId);
        if (!ch) return fail(res, 'VALIDATION_ERROR', '章节不存在');
        q.chapterId = ch.id;
        q.courseId = ch.courseId;
      }
      const ch = DB.chapters.find((c) => c.id === q.chapterId);
      q.type = type;
      if (b.options !== undefined) q.options = (Array.isArray(b.options) ? b.options : []).filter((o) => o && o.id && String(o.content || '').trim());
      if (type !== 'single' && type !== 'multiple') q.options = [];
      if ((type === 'single' || type === 'multiple') && q.options.length < 2) return fail(res, 'VALIDATION_ERROR', '选择题至少需要 2 个选项');
      if (b.answer !== undefined) q.answer = b.answer;
      if (type === 'essay') q.answer = null;
      if (type === 'judge' && !['T', 'F'].includes(q.answer)) return fail(res, 'VALIDATION_ERROR', '判断题答案只能是 T / F');
      if (type === 'single' && !q.options.some((o) => o.id === q.answer)) return fail(res, 'VALIDATION_ERROR', '正确答案必须是选项之一');
      if (b.difficulty && ['easy', 'medium', 'hard'].includes(b.difficulty)) q.difficulty = b.difficulty;
      if (b.score !== undefined && Number(b.score) > 0) q.score = Number(b.score);
      if (b.analysis !== undefined) q.analysis = String(b.analysis || '');
      if (b.status && ['published', 'offline', 'archived'].includes(b.status)) q.status = b.status;
      if (Array.isArray(b.kp) && ch) q.kp = b.kp.filter((id) => ch.kps.some((k) => k.id === id));
      q.updatedAt = iso(now());
      q.updatedBy = me.id;
      audit(me.name, me.role, '题目修改', q.id, `更新「${q.stem.slice(0, 24)}」`);
      save();
      return ok(res, q);
    }
    if (m && method === 'DELETE') {
      need(me, expired, 'bank:manage');
      const idx = DB.questions.findIndex((x) => x.id === m[1] && (x.bank === 'ai' || x.sourceType === 'ai'));
      if (idx < 0) return fail(res, 'NOT_FOUND', '题目不存在或不属于本库');
      const [gone] = DB.questions.splice(idx, 1);
      audit(me.name, me.role, '题目删除', gone.id, `删除「${gone.stem.slice(0, 24)}」`);
      save();
      return ok(res, { id: gone.id, deleted: true });
    }

    /* ---- 文档库：分类维护（管理员） ---- */
    if (p === '/api/v1/catalog' && method === 'GET') {
      need(me, expired, 'doclib:read');
      const rows = DB.courses.map((c) => {
        const chapters = DB.chapters.filter((x) => x.courseId === c.id).sort((a, b) => (a.order || 0) - (b.order || 0));
        return {
          id: c.id,
          name: c.name,
          code: c.code || '',
          questionCount: DB.questions.filter((q) => q.courseId === c.id).length,
          chapterCount: chapters.length,
          chapters: chapters.map((ch) => ({
            id: ch.id,
            name: ch.name,
            order: ch.order || 0,
            questionCount: DB.questions.filter((q) => q.chapterId === ch.id).length,
            kps: (ch.kps || []).map((k) => ({
              ...k,
              questionCount: DB.questions.filter((q) => (q.kp || []).includes(k.id)).length
            }))
          }))
        };
      });
      return ok(res, { courses: rows });
    }
    /* §3 职责边界：课程 / 章节 / 知识点由自学平台维护，考试平台只读引用。
       原分类维护写接口已按规范下线，保留 GET 供组卷与命题读取（§11.1 通过公开 API 查询）。 */
    if (/^\/api\/v1\/catalog(\/|$)/.test(p) && method !== 'GET') {
      return fail(res, 'FORBIDDEN', '课程目录由自学平台维护，考试平台只读引用，不提供分类维护', 403);
    }

    /* ---- 文档库：试卷 / 练习 ---- */
    if (p === '/api/v1/doclib/documents' && method === 'POST') {
      need(me, expired, 'doclib:compose');
      const b = await body(req);
      const title = String(b.title || '').trim();
      if (!title) return fail(res, 'VALIDATION_ERROR', '请填写试卷 / 练习名称');
      const ids = Array.isArray(b.questionIds) ? [...new Set(b.questionIds)] : [];
      if (!ids.length) return fail(res, 'VALIDATION_ERROR', '请至少勾选 1 道题目');
      const picked = ids.map((id) => DB.questions.find((q) => q.id === id));
      const missing = ids.filter((id, i) => !picked[i]);
      if (missing.length) return fail(res, 'VALIDATION_ERROR', `有 ${missing.length} 道题目已被删除，请刷新后重选`);
      const qs = picked.filter(Boolean).slice();
      const order = { single: 1, multiple: 2, judge: 3, blank: 4, essay: 5 };
      qs.sort((x, y) => (order[x.type] || 9) - (order[y.type] || 9));
      const n = qs.length;
      const scoreMode = b.scoreMode === 'total' ? 'total' : 'perQuestion';
      let scores = [];
      let totalScore = 0;
      if (scoreMode === 'total') {
        totalScore = Math.max(1, Number(b.totalScore) || 100);
        const base = Math.floor((totalScore / n) * 10) / 10;
        scores = new Array(n).fill(base);
        let rest = round1(totalScore - base * n);
        for (let i = 0; rest > 0 && i < n; i += 1) {
          scores[i] = round1(scores[i] + 0.1);
          rest = round1(rest - 0.1);
        }
      } else {
        const per = Math.max(0.5, Number(b.scorePerQuestion) || 5);
        scores = new Array(n).fill(per);
        totalScore = round1(per * n);
      }
      const kpNameOf = (id) => (DB.chapters.flatMap((x) => x.kps).find((k) => k.id === id) || {}).name || id;
      const course = DB.courses.find((c) => c.id === qs[0].courseId) || {};
      const d = {
        id: uid('doc'),
        type: b.type === 'practice' ? 'practice' : 'paper',
        title,
        courseId: course.id || '',
        courseName: course.name || '',
        questionCount: n,
        totalScore,
        scoreMode,
        duration: Number(b.duration) > 0 ? Number(b.duration) : 0,
        includeAnswer: b.includeAnswer !== false,
        items: qs.map((q, i) => ({
          qid: q.id,
          order: i + 1,
          type: q.type,
          score: scores[i],
          stem: q.stem,
          options: optionList(q),
          answer: q.answer,
          analysis: q.analysis || '',
          difficulty: q.difficulty,
          kpNames: (q.kp || []).map(kpNameOf),
          chapterName: (DB.chapters.find((c) => c.id === q.chapterId) || {}).name || ''
        })),
        status: 'published',
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        createdByName: me.name,
        updatedBy: me.id
      };
      DB.documents.unshift(d);
      audit(me.name, me.role, d.type === 'paper' ? '生成试卷' : '生成练习', d.id, `「${title}」共 ${n} 题 / ${totalScore} 分`);
      save();
      return ok(res, d);
    }
    if (p === '/api/v1/doclib/documents' && method === 'GET') {
      need(me, expired, 'doclib:read');
      const type = url.searchParams.get('type');
      const kw = (url.searchParams.get('kw') || '').trim();
      let list = DB.documents.slice();
      if (type) list = list.filter((d) => d.type === type);
      if (kw) list = list.filter((d) => d.title.includes(kw));
      const rows = list.map((d) => ({
        id: d.id,
        type: d.type,
        title: d.title,
        courseName: d.courseName,
        questionCount: d.questionCount,
        totalScore: d.totalScore,
        duration: d.duration,
        includeAnswer: d.includeAnswer,
        createdAt: d.createdAt,
        createdBy: d.createdBy,
        createdByName: d.createdByName || (userById(d.createdBy) || {}).name || '',
        reviewStatus: d.reviewStatus || 'pending',
        reviewNote: d.reviewNote || '',
        reviewedByName: d.reviewedByName || '',
        reviewedAt: d.reviewedAt || '',
        examId: d.examId || '',
        examStatus: (() => {
          const ex = d.examId ? examById(d.examId) : null;
          return ex ? ex.status : '';
        })(),
        examTitle: (() => {
          const ex = d.examId ? examById(d.examId) : null;
          return ex ? ex.title : '';
        })()
      }));
      return ok(res, Object.assign(paginate(rows, url), {
        stats: {
          total: DB.documents.length,
          papers: DB.documents.filter((d) => d.type === 'paper').length,
          practices: DB.documents.filter((d) => d.type === 'practice').length
        }
      }));
    }
    m = p.match(/^\/api\/v1\/doclib\/documents\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired, 'doclib:read');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '试卷不存在');
      return ok(res, d);
    }
    if (m && method === 'PATCH') {
      need(me, expired, 'doclib:compose');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '试卷不存在');
      if (d.createdBy !== me.id && !(me.permissions || []).includes('bank:manage')) return fail(res, 'FORBIDDEN', '只能修改自己创建的试卷', 403);
      const b = await body(req);
      if (b.title !== undefined) {
        const title = String(b.title).trim();
        if (!title) return fail(res, 'VALIDATION_ERROR', '名称不能为空');
        d.title = title;
      }
      d.updatedAt = iso(now());
      d.updatedBy = me.id;
      audit(me.name, me.role, '修改试卷', d.id, `重命名为「${d.title}」`);
      save();
      return ok(res, d);
    }
    if (m && method === 'DELETE') {
      need(me, expired, 'doclib:read');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '试卷不存在');
      if (d.createdBy !== me.id && !(me.permissions || []).includes('bank:manage')) return fail(res, 'FORBIDDEN', '只能删除自己创建的试卷', 403);
      DB.documents = DB.documents.filter((x) => x.id !== d.id);
      audit(me.name, me.role, '删除试卷', d.id, `删除「${d.title}」`);
      save();
      return ok(res, { id: d.id, deleted: true });
    }

    /* ---- 在线考试发布：文档审核 → 发布考试 → 发布管理 ---- */
    /* 审核状态：pending 待审核 / approved 审核通过 / rejected 已驳回 */

    const pubDocRow = (d) => {
      const ex = d.examId ? examById(d.examId) : null;
      const atts = ex ? DB.attempts.filter((a) => a.examId === ex.id) : [];
      const graded = atts.filter((a) => a.status === 'graded');
      return {
        id: d.id,
        title: d.title,
        type: d.type,
        courseId: d.courseId,
        courseName: d.courseName,
        questionCount: d.questionCount,
        totalScore: d.totalScore,
        duration: d.duration,
        includeAnswer: d.includeAnswer,
        createdAt: d.createdAt,
        createdBy: d.createdBy,
        createdByName: d.createdByName || (userById(d.createdBy) || {}).name || '',
        reviewStatus: d.reviewStatus || 'pending',
        reviewNote: d.reviewNote || '',
        reviewedByName: d.reviewedByName || '',
        reviewedAt: d.reviewedAt || '',
        publishedAt: d.publishedAt || '',
        publishedByName: d.publishedByName || '',
        examId: ex ? ex.id : '',
        examTitle: ex ? ex.title : '',
        examStatus: ex ? ex.status : '',
        examStartAt: ex ? ex.startAt : '',
        examEndAt: ex ? ex.endAt : '',
        attemptCount: atts.length,
        gradedCount: graded.length,
        avgScore: graded.length ? round1(graded.reduce((s, a) => s + (a.totalScore || 0), 0) / graded.length) : null
      };
    };

    if (p === '/api/v1/publish/documents' && method === 'GET') {
      need(me, expired, 'exam:manage');
      const reviewStatus = url.searchParams.get('reviewStatus');
      const kw = (url.searchParams.get('kw') || '').trim();
      const mine = url.searchParams.get('mine');
      let list = DB.documents.filter((d) => d.type === 'paper');
      if (reviewStatus) list = list.filter((d) => (d.reviewStatus || 'pending') === reviewStatus);
      if (kw) list = list.filter((d) => d.title.includes(kw) || (d.courseName || '').includes(kw));
      if (mine === '1') list = list.filter((d) => d.createdBy === me.id);
      const rows = list.map(pubDocRow);
      const all = DB.documents.filter((d) => d.type === 'paper').map(pubDocRow);
      return ok(res, Object.assign(paginate(rows, url), {
        stats: {
          pending: all.filter((x) => x.reviewStatus === 'pending').length,
          approved: all.filter((x) => x.reviewStatus === 'approved' && !(x.examStatus === 'published')).length,
          rejected: all.filter((x) => x.reviewStatus === 'rejected').length,
          published: all.filter((x) => x.examStatus === 'published').length
        }
      }));
    }

    m = p.match(/^\/api\/v1\/publish\/documents\/([\w-]+)\/review$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '文档不存在');
      if (d.type !== 'paper') return fail(res, 'VALIDATION_ERROR', '只有「试卷」类型文档可以发布为考试，练习文档仅用于自主练习');
      const ex = d.examId ? examById(d.examId) : null;
      if (ex && ex.status === 'published') return fail(res, 'BUSINESS_ERROR', '该文档已发布考试，请先在发布管理中下架后再重新审核');
      const b = await body(req);
      const action = b.action === 'reject' ? 'reject' : b.action === 'approve' ? 'approve' : '';
      if (!action) return fail(res, 'VALIDATION_ERROR', 'action 仅支持 approve / reject');
      if (action === 'reject' && !String(b.note || '').trim()) return fail(res, 'VALIDATION_ERROR', '驳回时请填写原因，便于组卷人修改');
      d.reviewStatus = action === 'approve' ? 'approved' : 'rejected';
      d.reviewNote = String(b.note || '').trim();
      d.reviewedBy = me.id;
      d.reviewedByName = me.name;
      d.reviewedAt = iso(now());
      d.updatedAt = iso(now());
      d.updatedBy = me.id;
      audit(me.name, me.role, action === 'approve' ? '审核通过文档' : '驳回文档', d.id,
        `「${d.title}」${action === 'approve' ? '审核通过，可发布考试' : `退回修改：${d.reviewNote}`}`);
      save();
      return ok(res, pubDocRow(d));
    }

    m = p.match(/^\/api\/v1\/publish\/documents\/([\w-]+)\/publish$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const d = DB.documents.find((x) => x.id === m[1]);
      if (!d) return fail(res, 'NOT_FOUND', '文档不存在');
      if (d.type !== 'paper') return fail(res, 'VALIDATION_ERROR', '只有「试卷」类型文档可以发布为考试');
      if ((d.reviewStatus || 'pending') !== 'approved') {
        return fail(res, 'BUSINESS_ERROR', (d.reviewStatus === 'rejected' ? '文档已被驳回，请修改后重新提交审核' : '文档尚未通过审核，请先完成审核'));
      }
      const old = d.examId ? examById(d.examId) : null;
      if (old && old.status === 'published') return fail(res, 'BUSINESS_ERROR', '该文档已有进行中的考试，请先下架后再重新发布');
      const b = await body(req);
      const title = String(b.title || d.title || '').trim();
      if (!title) return fail(res, 'VALIDATION_ERROR', '请填写考试名称');
      const duration = Number(b.duration) > 0 ? Math.min(300, Math.round(Number(b.duration))) : (Number(d.duration) > 0 ? Number(d.duration) : 60);
      const passRate = Math.min(0.95, Math.max(0.3, Number(b.passRate) > 1 ? Number(b.passRate) / 100 : (Number(b.passRate) || 0.6)));
      const type = ['chapter_quiz', 'skill_exam', 'admission_exam'].includes(b.type) ? b.type : 'skill_exam';
      const startAt = b.startAt ? iso(new Date(b.startAt)) : iso(now());
      const endAt = b.endAt ? iso(new Date(b.endAt)) : iso(new Date(now() + 90 * 24 * 3600 * 1000));
      if (new Date(endAt) <= new Date(startAt)) return fail(res, 'VALIDATION_ERROR', '截止时间必须晚于开放时间');
      const missing = d.items.filter((it) => !DB.questions.find((q) => q.id === it.qid));
      if (missing.length) return fail(res, 'BUSINESS_ERROR', `有 ${missing.length} 道题目已从题库删除，无法发布，请重新组卷`);
      const paper = {
        id: uid('p'),
        title,
        courseId: d.courseId,
        paperDesc: `由文档库《${d.title}》发布，${d.questionCount} 题 / ${d.totalScore} 分。`,
        totalScore: d.totalScore,
        passRate,
        duration,
        status: 'published',
        groups: [{ id: 'g1', name: '综合', chapterId: '', weight: 100, threshold: Math.max(0.3, passRate - 0.1) }],
        items: d.items.map((it) => ({ qid: it.qid, score: it.score, group: 'g1' })),
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        updatedBy: me.id
      };
      DB.papers.push(paper);
      const exam = {
        id: uid('e'),
        title,
        type,
        paperId: paper.id,
        courseId: d.courseId,
        chapterIds: [],
        duration,
        startAt,
        endAt,
        allowBacktrack: b.allowBacktrack !== false,
        shuffleQuestion: !!b.shuffleQuestion,
        shuffleOption: b.shuffleOption !== false,
        cheatLevel: ['low', 'medium', 'high'].includes(b.cheatLevel) ? b.cheatLevel : 'medium',
        /* 统一口径：学员交卷后立即可见分数，标准答案与解析在本场考试结束时间 endAt 到达后自动开放 */
        answerPolicy: 'after_exam_end',
        status: 'published',
        remark: String(b.remark || '').trim() || `发布于 ${iso(now()).replace('T', ' ').slice(0, 16)}`,
        documentId: d.id,
        source: 'doclib',
        reviewStatus: 'approved',
        publishedAt: iso(now()),
        publishedBy: me.id,
        publishedByName: me.name,
        createdAt: iso(now()),
        updatedAt: iso(now()),
        createdBy: me.id,
        updatedBy: me.id
      };
      DB.exams.push(exam);
      d.examId = exam.id;
      d.publishedAt = exam.publishedAt;
      d.publishedBy = me.id;
      d.publishedByName = me.name;
      d.updatedAt = iso(now());
      d.updatedBy = me.id;
      audit(me.name, me.role, '发布考试', exam.id, `「${title}」由文档《${d.title}》发布，${d.questionCount} 题 / ${d.totalScore} 分 / ${duration} 分钟`);
      save();
      /* 三端实时同步：管理员发布新考试 → 学生端题库/考试大厅、教师端、管理员端其他设备实时刷新 */
      try {
        syncHub.publish('exam.published', {
          roles: ['student', 'teacher', 'admin'],
          data: { examId: exam.id, title, status: 'published', source: 'doclib', publishedAt: exam.publishedAt }
        });
      } catch {
        /* 同步广播失败不影响发布结果 */
      }
      return ok(res, { examId: exam.id, paperId: paper.id, title, status: exam.status, startAt, endAt, document: pubDocRow(d) });
    }

    if (p === '/api/v1/publish/exams' && method === 'GET') {
      need(me, expired, 'exam:manage');
      const status = url.searchParams.get('status');
      const kw = (url.searchParams.get('kw') || '').trim();
      let list = DB.exams.slice().sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)));
      if (status) list = list.filter((e) => e.status === status);
      if (kw) list = list.filter((e) => e.title.includes(kw));
      const rows = list.map((e) => {
        const paper = paperById(e.paperId) || {};
        const doc = DB.documents.find((d) => d.id === e.documentId);
        const atts = DB.attempts.filter((a) => a.examId === e.id);
        const graded = atts.filter((a) => a.status === 'graded');
        return {
          id: e.id,
          title: e.title,
          type: e.type,
          typeName: { chapter_quiz: '章节随堂测', skill_exam: '专项技能卷', admission_exam: '项目准入卷' }[e.type] || '考试',
          status: e.status,
          courseName: doc ? doc.courseName : ((DB.courses.find((c) => c.id === e.courseId) || {}).name || ''),
          documentId: e.documentId || '',
          documentTitle: doc ? doc.title : '',
          source: e.source || (e.documentId ? 'doclib' : 'seed'),
          questionCount: (paper.items || []).length,
          totalScore: paper.totalScore,
          passRate: paper.passRate,
          duration: e.duration,
          startAt: e.startAt,
          endAt: e.endAt,
          publishedAt: e.publishedAt || e.createdAt,
          publishedByName: e.publishedByName || (userById(e.createdBy) || {}).name || '平台预置',
          publishedBy: e.publishedBy || e.createdBy,
          attemptCount: atts.length,
          gradedCount: graded.length,
          avgScore: graded.length ? round1(graded.reduce((s, a) => s + (a.totalScore || 0), 0) / graded.length) : null,
          passCount: graded.filter((a) => a.dualPass).length,
          remark: e.remark || ''
        };
      });
      const all = DB.exams.map((e) => ({ status: e.status, source: e.source || (e.documentId ? 'doclib' : 'seed') }));
      return ok(res, Object.assign(paginate(rows, url), {
        stats: {
          total: all.length,
          published: all.filter((x) => x.status === 'published').length,
          archived: all.filter((x) => x.status === 'archived').length,
          doclib: all.filter((x) => x.source === 'doclib').length,
          attempts: DB.attempts.length,
          pendingGrading: DB.attempts.filter((a) => a.status === 'submitted').length
        }
      }));
    }

    m = p.match(/^\/api\/v1\/exams\/([\w-]+)$/);
    if (m && method === 'DELETE') {
      if (me.role !== 'admin' && !(me.permissions || []).includes('bank:manage')) {
        return fail(res, 'FORBIDDEN', '只有管理员可以删除考试，教师可先下架', 403);
      }
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const atts = DB.attempts.filter((a) => a.examId === exam.id);
      if (atts.length) return fail(res, 'BUSINESS_ERROR', `该考试已有 ${atts.length} 份答卷，不能删除，请使用下架保留成绩`);
      DB.exams = DB.exams.filter((x) => x.id !== exam.id);
      DB.papers = DB.papers.filter((x) => x.id !== exam.paperId);
      const doc = DB.documents.find((d) => d.examId === exam.id);
      if (doc) {
        doc.examId = '';
        doc.publishedAt = '';
        doc.publishedBy = '';
        doc.publishedByName = '';
        doc.updatedAt = iso(now());
      }
      audit(me.name, me.role, '删除考试', exam.id, `删除「${exam.title}」及其试卷`);
      save();
      return ok(res, { id: exam.id, deleted: true });
    }

    /* ---- 主观题 AI 评分接口（单题同步评分，供服务端 / 可信系统集成）----
     * 提交「题目 + 学生答案 + 评分标准」→ 返回分数、评分理由、改进建议。
     * 与交卷后的异步批量评分共用同一评分内核（ai-grader.js），但不写答卷、不改变任何考试状态。
     * 请求/响应/错误码/鉴权/安全规范见 docs/ai-grading-api.md。 */
    if (p === '/api/v1/ai/grade-essay' && method === 'POST') {
      const expectedKey = String(process.env.YJ_AI_GRADE_API_KEY || CONFIG.platformKey || '');
      const presentedKey = String(req.headers['x-ai-grade-key'] || req.headers['x-platform-key'] || '');
      let actorType = '';
      let actorLabel = '';
      if (expectedKey && presentedKey && timingSafeEqualStr(presentedKey, expectedKey)) {
        actorType = 'service';
        actorLabel = 'service:api-key';
      } else {
        need(me, expired, 'grading:manage');
        actorType = 'user';
        actorLabel = `${me.role}:${me.id}`;
      }
      const clientIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
      const rateKey = actorType === 'service' ? `svc:${clientIp}` : `u:${me.id}`;
      if (!aiGradeApiRateOk(rateKey)) {
        res.setHeader('Retry-After', '5');
        return fail(res, 'AI_RATE_LIMITED', `评分请求过于频繁，请稍后重试（每分钟上限 ${AI_GRADE_API_RPM} 次）`, 429);
      }
      const startedAt = Date.now();
      const b = await body(req);
      const parsed = parseGradeApiRequest(b);
      if (!parsed.ok) return fail(res, 'VALIDATION_ERROR', parsed.error, 400);
      if (!AI_GRADING_ENABLED) return fail(res, 'AI_NOT_CONFIGURED', 'AI 评分功能已关闭（YJ_AI_GRADING_ENABLED=0）', 503);
      if (!AI_GRADING_CONFIG.apiKey) return fail(res, 'AI_NOT_CONFIGURED', API_FAILURE_MESSAGES.ai_not_configured, 503);
      if (aiGradeApiActive >= AI_GRADE_API_CONCURRENCY) {
        res.setHeader('Retry-After', '2');
        return fail(res, 'AI_BUSY', '评分服务繁忙，请稍后重试', 429);
      }
      aiGradeApiActive += 1;
      try {
        let grade;
        if (!String(parsed.studentAnswer || '').trim()) {
          /* 空白作答直接判 0，不调用模型（与交卷批量评分口径一致） */
          const points = normalizeWeights(scorePointsOf(parsed.question));
          grade = { ...blankAnswerGrade(points, parsed.fullScore), model: '' };
        } else {
          grade = await gradeQuestionWithAI({
            question: parsed.question,
            detail: { answer: parsed.studentAnswer },
            fullScore: parsed.fullScore,
            config: AI_GRADING_CONFIG,
            client: deepseekClient,
            timeoutMs: AI_GRADE_API_TIMEOUT_MS
          });
          grade = { ...grade, source: 'deepseek', model: grade.model || AI_GRADING_CONFIG.model };
        }
        const data = {
          score: grade.score,
          fullScore: parsed.fullScore,
          reason: grade.comment,
          comment: grade.comment,
          deductionReasons: Array.isArray(grade.deductionReasons) ? grade.deductionReasons : [],
          suggestions: Array.isArray(grade.suggestions) ? grade.suggestions : [],
          confidence: grade.confidence,
          needReview: grade.needReview === true,
          points: Array.isArray(grade.points)
            ? grade.points.map((pt) => ({
                index: pt.index,
                text: pt.text,
                weight: pt.weight,
                ratio: pt.ratio,
                hit: pt.hit === true,
                evidence: pt.evidence || '',
                reason: pt.reason || '',
                score: pt.score,
                maxScore: pt.maxScore
              }))
            : [],
          source: grade.source || 'deepseek',
          model: grade.model || AI_GRADING_CONFIG.model,
          usage: grade.usage || null,
          gradedAt: iso(now())
        };
        /* 日志与审计只记录元数据（状态码/分值/耗时/token），不记录题目、学生答案、评分标准与密钥 */
        logLine(`[AI-GRADE-API] ok actor=${actorLabel} rid=${res.rid} score=${data.score}/${data.fullScore} needReview=${data.needReview} tokens=${data.usage ? data.usage.total_tokens : 0} ms=${Date.now() - startedAt}`);
        if (actorType === 'user') {
          audit(me.name, me.role, 'AI 主观题评分', `单题评分 ${res.rid}`,
            `得分 ${data.score}/${data.fullScore}，置信度 ${data.confidence}，改进建议 ${data.suggestions.length} 条`);
        }
        return ok(res, data);
      } catch (err) {
        const info = gradeApiErrorInfo(err);
        logLine(`[AI-GRADE-API] fail actor=${actorLabel} rid=${res.rid} code=${info.code} ms=${Date.now() - startedAt}`);
        if (info.retryable) res.setHeader('Retry-After', '2');
        return fail(res, info.code, info.message, info.httpStatus);
      } finally {
        aiGradeApiActive = Math.max(0, aiGradeApiActive - 1);
      }
    }

    /* ---- 阅卷中心 · AI 评分运行状态与人工重试 ---- */
    if (p === '/api/v1/grading/ai/status' && method === 'GET') {
      need(me, expired, 'grading:manage');
      return ok(res, {
        ...aiGrader.status(),
        apiKeyConfigured: Boolean(AI_GRADING_CONFIG.apiKey),
        timeoutMs: Math.max(5000, Number(process.env.YJ_AI_GRADING_TIMEOUT_MS) || 60000),
        upstream: AI_GRADING_CONFIG.baseUrl,
        apiRpm: AI_GRADE_API_RPM,
        apiConcurrency: AI_GRADE_API_CONCURRENCY
      });
    }
    m = p.match(/^\/api\/v1\/grading\/([\w-]+)\/ai-retry$/);
    if (m && method === 'POST') {
      need(me, expired, 'grading:manage');
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在', 404);
      const b = (await body(req)) || {};
      const force = b.force === true;
      const r = aiGrader.retry(a, { force });
      if (!r.ok) {
        const httpStatus = r.reason === 'IN_PROGRESS' ? 409 : (r.reason === 'NOT_CONFIGURED' || r.reason === 'DISABLED') ? 503 : 400;
        const code = r.reason === 'IN_PROGRESS'
          ? 'CONFLICT'
          : (r.reason === 'NOT_CONFIGURED' || r.reason === 'DISABLED')
            ? 'AI_NOT_CONFIGURED'
            : 'BUSINESS_ERROR';
        return fail(res, code, r.message || 'AI 评分重试失败', httpStatus);
      }
      audit(me.name, me.role, 'AI 评分重试', a.id, `模式 ${force ? '全部重评' : '失败/未评题目'}，重试 ${r.retried} 题`);
      save();
      return ok(res, {
        attemptId: a.id,
        status: a.aiGrading.status,
        retried: r.retried,
        enqueued: r.enqueued,
        aiGrading: publicAiGrading(a)
      });
    }

    /* ---- 阅卷中心 ---- */
    if (p === '/api/v1/grading/queue') {
      need(me, expired, 'grading:manage');
      const pending = DB.attempts.filter((a) => a.status === 'submitted');
      return ok(res, pending.map((a) => {
        /* 关联数据缺失不再抛 500：降级展示占位文案，队列仍可正常返回（此前会让前端误判为空） */
        const exam = examById(a.examId);
        const u = userById(a.userId);
        const essays = (a.details || []).filter((d) => d.type === 'essay');
        const minConf = essays.length ? Math.min(...essays.map((d) => (d.ai ? d.ai.confidence : 1))) : 1;
        return {
          attemptId: a.id,
          examTitle: exam ? exam.title : '（考试数据缺失）',
          examType: exam ? exam.type : '',
          userName: u ? u.name : '（考生数据缺失）',
          userAccount: u ? u.account : a.userId,
          submittedAt: a.submittedAt,
          objectiveScore: a.objectiveScore,
          essayCount: essays.length,
          confidence: minConf,
          needReview: minConf < 0.75,
          eventCount: (a.events || []).length,
          estimatedTotal: a.totalScore,
          aiGradingStatus: (a.aiGrading && a.aiGrading.status) || 'none'
        };
      }).sort((x, y) => x.confidence - y.confidence));
    }
    m = p.match(/^\/api\/v1\/grading\/([\w-]+)$/);
    if (m && method === 'GET') {
      need(me, expired, 'grading:manage');
      const a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在');
      const exam = examById(a.examId);
      const u = userById(a.userId);
      /* 试卷/考生数据不存在时返回明确的业务错误，而不是抛 500，前端据此退出加载态 */
      if (!exam || !u) return fail(res, 'DATA_MISSING', '答卷关联的考试或考生数据缺失，无法阅卷，请联系管理员核查数据', 410);
      ensureLegacyAiGrading(a);
      return ok(res, {
        attemptId: a.id,
        examTitle: exam.title,
        userName: u.name,
        userAccount: u.account,
        objectiveScore: a.objectiveScore,
        totalScore: a.totalScore,
        groups: a.groups,
        status: a.status,
        aiGrading: publicAiGrading(a),
        items: a.details.filter((d) => d.type === 'essay').map((d) => {
          /* 题目快照缺失时降级占位，不让单题缺数据拖垮整份答卷 */
          const snap = a.snapshot.find((s) => s.qid === d.qid) || {};
          return {
            qid: d.qid,
            stem: snap.stem || '（题目快照缺失）',
            score: d.score,
            awarded: d.awarded,
            myAnswer: d.answer,
            scorePoints: snap.scorePoints || null,
            ai: d.ai ? { ...d.ai, score: d.awarded } : null,
            review: (a.reviews || []).find((r) => r.qid === d.qid) || null
          };
        }),
        events: a.events
      });
    }
    m = p.match(/^\/api\/v1\/grading\/([\w-]+)\/confirm$/);
    if (m && method === 'POST') {
      need(me, expired, 'grading:manage');
      let a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在', 404);
      if (a.status === 'graded') return ok(res, { alreadyGraded: true });
      if (a.status !== 'submitted') return fail(res, 'CONFLICT', '答卷当前状态不允许阅卷确认', 409);

      const b = (await body(req)) || {};
      /* 并发保护（安全加固 2026-12-19）：await 请求体期间可能已被其他阅卷人确认，必须重新读取并复查状态 */
      a = DB.attempts.find((x) => x.id === m[1]);
      if (!a) return fail(res, 'NOT_FOUND', '答卷不存在', 404);
      if (a.status === 'graded') return ok(res, { alreadyGraded: true });
      if (a.status !== 'submitted') return fail(res, 'CONFLICT', '答卷当前状态不允许阅卷确认', 409);

      /* 输入校验（F-02 修复）：只允许对本答卷的主观题评分，必须覆盖全部主观题、不得重复；
         分值必须为有限数字且落在 [0, 该题满分] 内，不允许修改客观题或写入越界/非数值 */
      if (!Array.isArray(b.items)) return fail(res, 'VALIDATION_ERROR', 'items 必须为数组', 400);
      const essayDetails = (a.details || []).filter((d) => d.type === 'essay');
      const essayMap = new Map(essayDetails.map((d) => [d.qid, d]));
      if (b.items.length !== essayDetails.length) {
        return fail(res, 'VALIDATION_ERROR', `需提交全部 ${essayDetails.length} 道主观题的评分，不能增删题目`, 400);
      }
      const validated = [];
      const seenQids = new Set();
      for (const it of b.items) {
        if (!it || typeof it !== 'object' || Array.isArray(it)) {
          return fail(res, 'VALIDATION_ERROR', 'items 元素格式不正确', 400);
        }
        const qid = typeof it.qid === 'string' ? it.qid.trim() : '';
        const d = qid ? essayMap.get(qid) : null;
        if (!d) return fail(res, 'VALIDATION_ERROR', `题号 ${qid || '(空)'} 不属于本答卷的主观题`, 400);
        if (seenQids.has(qid)) return fail(res, 'VALIDATION_ERROR', `题号 ${qid} 重复提交`, 400);
        seenQids.add(qid);
        let num = NaN;
        if (typeof it.score === 'number') num = it.score;
        else if (typeof it.score === 'string' && /^-?\d+(?:\.\d+)?$/.test(it.score.trim())) num = Number(it.score.trim());
        if (!Number.isFinite(num)) return fail(res, 'VALIDATION_ERROR', `题号 ${qid} 的评分必须为有限数字`, 400);
        const maxScore = Number(d.score) || 0;
        if (num < 0 || num > maxScore) {
          return fail(res, 'VALIDATION_ERROR', `题号 ${qid} 的评分必须在 0–${maxScore} 之间`, 400);
        }
        const score = Math.min(maxScore, round1(num));
        const comment = typeof it.comment === 'string' ? it.comment.slice(0, 500) : '';
        validated.push({ qid, score, comment, previous: Number(d.awarded) || 0 });
      }

      /* 教师确认后成绩立即生效，AI 评分仍在途的结果必须作废，避免回写覆盖教师最终分 */
      if (a.aiGrading && (a.aiGrading.status === AI_GRADING_STATUS.PENDING || a.aiGrading.status === AI_GRADING_STATUS.GRADING)) {
        a.aiGrading.status = AI_GRADING_STATUS.SUPERSEDED;
        a.aiGrading.finishedAt = iso(now());
        a.aiGrading.failureCode = '';
        a.aiGrading.failureMessage = '';
      }
      a.reviews = validated.map((it) => ({
        qid: it.qid,
        score: it.score,
        comment: it.comment,
        confirmedBy: me.id,
        confirmedByName: me.name,
        confirmedAt: iso(now())
      }));
      // 用教师确认分重算；总分/分组/双达标/等级统一复用 engine.summarizeAttempt，与自动判分保持同一口径
      const reviewByQid = new Map(a.reviews.map((r) => [r.qid, r]));
      const details = a.details.map((d) => {
        const r = reviewByQid.get(d.qid);
        return r ? { ...d, awarded: r.score } : d;
      });
      const paper = paperById(a.paperId);
      if (!paper) return fail(res, 'DATA_MISSING', '答卷关联的试卷数据缺失，无法确认成绩，请联系管理员核查数据', 410);
      const exam = examById(a.examId);
      if (!exam) return fail(res, 'DATA_MISSING', '答卷关联的考试数据缺失，无法确认成绩，请联系管理员核查数据', 410);
      const summary = summarizeAttempt(paper, details);
      const { objective, essay, total, groups, passLine, totalPassed, dualPass, weak, failReason, failType, level } = summary;
      Object.assign(a, {
        status: 'graded',
        details,
        objectiveScore: objective,
        essayScore: essay,
        totalScore: total,
        groups,
        totalPassed,
        dualPass,
        level,
        failReason,
        failType
      });
      let adm = null;
      if (dualPass && exam.type !== 'chapter_quiz') { const r = issueAdmission(a, exam, me); adm = r.admission; }
      a.updatedAt = iso(now());
      a.updatedBy = me.id;
      emitBusiness(dualPass ? 'exam.passed' : 'exam.failed', me.id, {
        attemptId: a.id, examId: exam.id, examType: exam.type, userId: a.userId,
        totalScore: total, dualPass, admissionId: adm ? adm.id : null
      }, { requestId: res.rid });
      /* 审计记录每道题的修改前后分值，便于追溯（截断避免日志过长） */
      const changes = validated.map((v) => `${v.qid}:${v.previous}→${v.score}`).join('、').slice(0, 400);
      audit(me.name, me.role, '阅卷确认', a.id, `确认 ${validated.length} 道简答题，总分 ${total}，${dualPass ? '双达标通过' : '未达标'}；评分变更 ${changes}`);
      /* E1：判分成功后写成绩发件箱（同一段同步逻辑内），补考每次尝试独立 eventId（E6） */
      try {
        peerThree.publishResult(a, Object.assign({}, exam, { maxScore: paper.totalScore }));
      } catch (e) {
        logLine(`[THREE] 成绩事件入队异常 attempt=${a.id} ${e.message}`);
      }
      save();
      /* 阅卷确认后补同步简答题错题，确保成绩生效即进入错题本 */
      try {
        v2Domain.syncExamWrongs(DB, a.userId);
      } catch (e) {
        logLine(`[V2] 阅卷后错题同步异常 attempt=${a.id} ${e.message}`);
      }
      /* 阅卷确认后把最终成绩同步进 v2 榜单（覆盖交卷时的 pendingReview 记录） */
      try {
        v2Domain.syncAttemptLeaderboard(DB, a);
      } catch (e) {
        logLine(`[V2] 阅卷后榜单同步异常 attempt=${a.id} ${e.message}`);
      }
      /* 三端实时同步：教师/管理员确认最终成绩 → 学员成绩页、教师端学情/榜单、管理员端实时刷新 */
      try {
        const stu = (DB.users || []).find((u) => u.id === a.userId) || {};
        syncHub.publish('exam.graded', {
          roles: ['teacher', 'admin'],
          userIds: [a.userId],
          data: {
            attemptId: a.id,
            examId: a.examId,
            userId: a.userId,
            studentName: stu.name || stu.realName || a.userId,
            totalScore: total,
            dualPass,
            status: 'graded',
            gradedBy: me.name || me.account || '',
            gradedAt: iso(now())
          }
        });
      } catch (e) {
        logLine(`[SYNC] 阅卷确认同步事件异常 attempt=${a.id} ${e.message}`);
      }
      return ok(res, { totalScore: total, dualPass, groups, admission: adm });
    }

    /* ---- 分析看板 ---- */
    m = p.match(/^\/api\/v1\/stats\/([\w-]+)$/);
    if (m) {
      need(me, expired, 'stats:read');
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const paper = paperById(exam.paperId);
      const list = DB.attempts.filter((a) => a.examId === exam.id && a.status === 'graded');
      const scores = list.map((a) => a.totalScore);
      const passLine = round1(paper.totalScore * paper.passRate);
      const buckets = [0, 60, 70, 80, 90].map((lo, i, arr) => {
        const hi = arr[i + 1] === undefined ? 101 : arr[i + 1];
        return { label: `${lo}-${hi === 101 ? 100 : hi - 1}`, count: scores.filter((s) => s >= lo && s < hi).length };
      });
      const sorted = scores.slice().sort((a, b) => a - b);
      const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : round1((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)) : 0;
      const groupAgg = (paper.groups || []).map((g) => {
        const rates = list.map((a) => (a.groups.find((x) => x.id === g.id) || {}).rate || 0);
        const avg = rates.length ? Number((rates.reduce((s, r) => s + r, 0) / rates.length).toFixed(3)) : 0;
        const passedCount = list.filter((a) => (a.groups.find((x) => x.id === g.id) || {}).passed).length;
        return { id: g.id, name: g.name, threshold: g.threshold, avgRate: avg, passCount: passedCount, total: list.length };
      });
      const qStat = (paper.items || []).filter((it) => (DB.questions.find((x) => x.id === it.qid) || {}).type !== 'essay').map((it) => {
        const q = DB.questions.find((x) => x.id === it.qid);
        const ds = list.map((a) => a.details.find((d) => d.qid === it.qid)).filter(Boolean);
        const correct = ds.filter((d) => d.level === 'full').length;
        const rate = ds.length ? Number((correct / ds.length).toFixed(2)) : 0;
        return {
          qid: it.qid,
          stem: q.stem,
          type: q.type,
          score: it.score,
          group: (paper.groups.find((g) => g.id === it.group) || {}).name,
          answered: ds.length,
          correctRate: rate,
          flag: rate >= 0.95 ? '过易' : rate <= 0.3 ? '疑似错题' : ''
        };
      });
      return ok(res, {
        exam: { id: exam.id, title: exam.title, type: exam.type },
        summary: {
          attendees: list.length,
          avg: scores.length ? round1(scores.reduce((s, x) => s + x, 0) / scores.length) : 0,
          median,
          passRate: scores.length ? Number((list.filter((a) => a.dualPass).length / scores.length).toFixed(2)) : 0,
          excellentRate: scores.length ? Number((list.filter((a) => a.totalScore >= 85).length / scores.length).toFixed(2)) : 0,
          max: scores.length ? Math.max(...scores) : 0,
          min: scores.length ? Math.min(...scores) : 0,
          passLine
        },
        buckets,
        groups: groupAgg,
        questions: qStat.sort((a, b) => a.correctRate - b.correctRate),
        users: Object.values(
          list.reduce((acc, a) => {
            const prev = acc[a.userId];
            const item = {
              userId: a.userId,
              name: (userById(a.userId) || {}).name,
              score: a.totalScore,
              dualPass: a.dualPass,
              attempts: 1,
              events: (a.events || []).length
            };
            if (!prev) return { ...acc, [a.userId]: item };
            return {
              ...acc,
              [a.userId]: {
                ...prev,
                score: Math.max(prev.score, item.score),
                dualPass: prev.dualPass || item.dualPass,
                attempts: prev.attempts + 1,
                events: prev.events + item.events
              }
            };
          }, {})
        ).sort((x, y) => y.score - x.score)
      });
    }

    /* ---- 管理与审计 ---- */
    if (p === '/api/v1/papers') {
      need(me, expired, 'exam:manage');
      const paperRows = DB.papers.map((x) => ({
        id: x.id, title: x.title, courseId: x.courseId,
        courseName: (DB.courses.find((c) => c.id === x.courseId) || {}).name,
        questionCount: x.items.length, totalScore: x.totalScore, passRate: x.passRate,
        duration: x.duration, groups: x.groups, status: x.status,
        examCount: DB.exams.filter((e) => e.paperId === x.id).length
      }));
      return ok(res, paginate(paperRows, url));
    }
    if (p === '/api/v1/exams' && method === 'GET') {
      need(me, expired, 'exam:manage');
      const rows = DB.exams.map((e) => ({ ...examCard(e, me.id), createdAt: e.createdAt, updatedAt: e.updatedAt, createdBy: e.createdBy }));
      return ok(res, paginate(rows, url));
    }
    m = p.match(/^\/api\/v1\/exams\/([\w-]+)\/status$/);
    if (m && method === 'POST') {
      need(me, expired, 'exam:manage');
      const exam = examById(m[1]);
      if (!exam) return fail(res, 'NOT_FOUND', '考试不存在');
      const b = await body(req);
      if (!['published', 'archived'].includes(b.status)) return fail(res, 'VALIDATION_ERROR', 'status 仅支持 published / archived');
      if (exam.source === 'doclib' && exam.createdBy !== me.id && me.role !== 'admin') {
        return fail(res, 'FORBIDDEN', '只能上下架自己发布的考试，需要管理员操作请联系平台管理员', 403);
      }
      if (exam.source === 'doclib' && b.status === 'published' && exam.documentId) {
        const doc = DB.documents.find((d) => d.id === exam.documentId);
        if (!doc) return fail(res, 'BUSINESS_ERROR', '来源文档已删除，无法重新上架，请重新组卷发布');
        if ((doc.reviewStatus || 'pending') !== 'approved') return fail(res, 'BUSINESS_ERROR', '来源文档审核状态已变更，请先重新审核');
      }
      exam.status = b.status;
      exam.updatedAt = iso(now());
      exam.updatedBy = me.id;
      if (b.status === 'published' && !exam.publishedAt) exam.publishedAt = iso(now());
      audit(me ? me.name : '管理员', me ? me.role : 'admin', b.status === 'published' ? '发布考试' : '下架考试', exam.id, exam.title);
      save();
      try {
        syncHub.publish('exam.status', {
          roles: ['student', 'teacher', 'admin'],
          data: { examId: exam.id, title: exam.title, status: exam.status, updatedAt: exam.updatedAt }
        });
      } catch {
        /* 同步广播失败不影响状态变更结果 */
      }
      return ok(res, { id: exam.id, status: exam.status });
    }
    if (p === '/api/v1/audit') {
      need(me, expired, 'audit:read');
      return ok(res, paginate(DB.audits, url));
    }
    /* ---- 账号批量导入（管理员）：与 CLI 建号同一套规则，供 App/Web 直接使用 ----
     * 两步走：dryRun=1 只做校验与去重（前端据此预览「能建几行、哪几行有问题」）；
     * 正式提交再落库。逐行返回结论，失败行可原样重投（mode=skip 时幂等）。 */
    if (p === '/api/v1/accounts/import' && method === 'GET') {
      need(me, expired, 'user:manage');
      return ok(res, { template: accountsImport.templateCsv(), maxRows: accountsImport.MAX_ROWS });
    }
    if (p === '/api/v1/accounts/import' && method === 'POST') {
      need(me, expired, 'user:manage');
      const b = await body(req);
      let rows;
      try {
        rows = accountsImport.parseInput(b);
      } catch (e) {
        if (e instanceof accountsImport.ImportError) return fail(res, 'VALIDATION_ERROR', e.message, 400);
        throw e;
      }
      const opts = {
        mode: b.mode === 'update' ? 'update' : 'skip',
        allowWeakPassword: b.allowWeakPassword === true,
        defaultPassword: typeof b.defaultPassword === 'string' ? b.defaultPassword : ''
      };
      const planned = accountsImport.plan(DB, rows, opts);
      if (b.dryRun === true) {
        return ok(res, { dryRun: true, mode: opts.mode, summary: planned.summary, items: planned.items });
      }
      const out = accountsImport.apply(DB, planned, { actor: `user:${me.account}` });
      /* D-4：批量导入同步写入 v2 学员元数据（studentsMeta），否则教师端成员/学情/个人主页看不到导入学员 */
      const touchedIds = Array.from(new Set(out.items
        .filter((x) => x.action === 'created' || x.action === 'updated')
        .map((x) => x.userId)
        .filter(Boolean)));
      let syncedStudents = 0;
      if (touchedIds.length) {
        const touchedUsers = DB.users.filter((u) => touchedIds.includes(u.id));
        syncedStudents = v2Domain.syncImportedAccounts(DB, touchedUsers);
      }
      save();
      audit(me.name, me.role, '账户批量导入', `批次 ${rows.length} 行`,
        `新增 ${out.summary.created} · 更新 ${out.summary.updated} · 跳过 ${out.summary.skipped} · 失败 ${out.summary.failed}`
        + `（冲突策略 ${opts.mode}${opts.allowWeakPassword ? ' · 已允许弱口令' : ''}）`);
      if (touchedIds.length) {
        /* 三端实时同步：导入账号 → 管理员端刷新最近账号列表；教师端依赖 admin.account 刷新成员/学情 */
        try {
          syncHub.publish('admin.account', {
            roles: ['admin'],
            data: { source: 'import', created: out.summary.created, updated: out.summary.updated, syncedStudents }
          });
        } catch {
          /* 同步广播失败不影响导入结果 */
        }
      }
      return ok(res, { dryRun: false, mode: opts.mode, summary: out.summary, items: out.items, syncedStudents });
    }
    /* ==================== 学习平台对接（预留接口，§11 跨平台联动） ====================
     * 链路：学习平台(selfstudy) → API 网关 /gw/selfstudy/... → 本平台 /yjapi/api/v1/integration/learning/*
     * 两个方向：入站接收学习进度与学习内容；出站供学习平台/工坊回查学习进度。
     * 鉴权：平台密钥（直连联调）或网关注入头 + X-Internal-Sign（生产）。
     */
    if (p === '/api/v1/integration/learning/progress' && method === 'POST') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      const b = await body(req);
      /* 幂等：Idempotency-Key（网关重试）→ batchId（学习平台批次）→ reportId */
      const idemKey = String(req.headers['idempotency-key'] || b.batchId || b.reportId || '').slice(0, 128);
      if (idemKey) {
        const prev = DB.learningReports.find((x) => x.idempotencyKey === idemKey);
        if (prev) return ok(res, { ...prev.result, reportId: prev.reportId, idempotencyKey: idemKey, duplicate: true });
      }
      const reportId = idemKey || uid('lrp');
      const sourcePlatform = String(b.sourcePlatform || CONFIG.learning.sourcePlatform).slice(0, 32);
      const r = learning.ingestProgress(DB, b, { reportId, sourcePlatform });
      if (r.error) return fail(res, 'VALIDATION_ERROR', r.detail || r.error);
      DB.learningReports.unshift({
        reportId, idempotencyKey: idemKey, sourcePlatform,
        authMode: gw.authMode, gatewayUserId: gw.userId, requestId: res.rid,
        itemCount: Array.isArray(b.items) ? b.items.length : Array.isArray(b.records) ? b.records.length : 1,
        accepted: r.accepted, skipped: r.skipped.length,
        chapters: r.chapters.length, unlockedExams: r.unlockedExams.length,
        result: r, at: iso(now())
      });
      if (DB.learningReports.length > 500) DB.learningReports = DB.learningReports.slice(0, 500);
      audit('学习平台', 'system', '同步学习进度', r.chapters.map((c) => c.chapterId).join(',') || '-',
        `批次 ${reportId}（${gw.authMode}）接收 ${r.accepted} 条、跳过 ${r.skipped.length} 条，解锁考试 ${r.unlockedExams.length} 个`);
      save();
      return ok(res, { ...r, sourcePlatform, authMode: gw.authMode });
    }

    /* 学习内容目录同步：把学习平台的课程内容清单映射到本平台章节 / 知识点，供进度对照与内容级回查 */
    if (p === '/api/v1/integration/learning/contents' && method === 'POST') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      const b = await body(req);
      const r = learning.ingestContents(DB, b);
      if (!r.items.length && r.skipped.length) return fail(res, 'VALIDATION_ERROR', r.skipped[0].detail || r.skipped[0].reason);
      audit('学习平台', 'system', '同步学习内容目录', r.items.map((x) => x.courseId).join(',') || '-',
        `（${gw.authMode}）更新 ${r.synced} 个内容项，覆盖 ${r.items.length} 门课程`);
      save();
      return ok(res, r);
    }

    /* 学习进度查询（服务态）：学习平台/实训工坊按 userId 或 studentNo 回查，供跨平台判定 */
    if (p === '/api/v1/integration/learning/progress' && method === 'GET') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      const target = String(url.searchParams.get('userId') || url.searchParams.get('studentNo') || '').slice(0, 64);
      if (!target) return fail(res, 'VALIDATION_ERROR', '缺少 userId 或 studentNo 参数');
      const u = DB.users.find((x) => x.id === target || x.studentNo === target || x.account === target);
      if (!u) return fail(res, 'NOT_FOUND', '用户不存在');
      const r = learning.queryProgress(DB, {
        userId: u.id,
        courseId: String(url.searchParams.get('courseId') || '').slice(0, 64),
        includeContents: url.searchParams.get('detail') !== '0',
        includeCatalog: url.searchParams.get('catalog') === '1'
      });
      if (r.error) return fail(res, 'NOT_FOUND', r.detail || r.error);
      return ok(res, r);
    }

    /* 学习进度查询（用户态）：学生看自己的学习进度与已学内容；教师/管理员可带 userId 查他人 */
    if (p === '/api/v1/me/learning' && method === 'GET') {
      need(me, expired, 'course:read');
      const target = String(url.searchParams.get('userId') || me.id).slice(0, 64);
      if (target !== me.id) need(me, expired, 'stats:read');
      const u = DB.users.find((x) => x.id === target);
      if (!u) return fail(res, 'NOT_FOUND', '用户不存在');
      const r = learning.queryProgress(DB, {
        userId: u.id,
        courseId: String(url.searchParams.get('courseId') || '').slice(0, 64),
        includeContents: url.searchParams.get('detail') !== '0',
        includeCatalog: url.searchParams.get('catalog') === '1'
      });
      if (r.error) return fail(res, 'NOT_FOUND', r.detail || r.error);
      return ok(res, r);
    }

    /* ==================== 实训平台对接（预留接口） ====================
     * 链路：实训平台(training) ↔ API 网关 ↔ 本平台 /yjapi/api/v1/integration/training/*
     * 方向一（本平台供数）：GET 成绩单列表 / 单条成绩 / 准入资格
     * 方向二（本平台推数）：POST /api/v1/admin/integration/training/push（管理端触发，占位投递）
     * 方向三（实训回传）：POST 回执 / POST 实训成绩（只落库，不参与考试判定）
     * 鉴权：gatewayAuth —— 平台密钥直连，或网关注入头 + X-Internal-Sign（YJ_GATEWAY_VERIFY_SIGN=1 时强制）
     * 职责边界：只对外提供「成绩与准入」结果，不提供题干/选项/标准答案/解析。
     */
    if (p === '/api/v1/integration/training/scores' && method === 'GET') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      if (!trainingClientAllowed(gw)) return fail(res, 'FORBIDDEN', `调用方 ${gw.clientId || '(空)'} 不在实训对接白名单内`, 403);
      /* 不允许不带任何条件全量导出：至少要有一个增量或对象维度条件 */
      const selector = ['userId', 'studentNo', 'examId', 'courseId', 'updatedAfter', 'cursor']
        .some((k) => url.searchParams.get(k));
      if (!selector) {
        /* 契约文档 §7.2：参数校验失败必须 400 + VALIDATION_ERROR（服务态接口不带前端信封习惯） */
        return fail(res, 'VALIDATION_ERROR', '至少提供一个筛选条件：userId / studentNo / examId / courseId / updatedAfter / cursor', 400);
      }
      const limit = Number(url.searchParams.get('limit') || 50);
      if (!Number.isFinite(limit) || limit < 1 || limit > training.MAX_PAGE) {
        return fail(res, 'VALIDATION_ERROR', `limit 取值范围 1-${training.MAX_PAGE}`, 400);
      }
      const r = training.queryScores(DB, {
        userId: url.searchParams.get('userId') || '',
        studentNo: url.searchParams.get('studentNo') || '',
        examId: url.searchParams.get('examId') || '',
        courseId: url.searchParams.get('courseId') || '',
        passed: url.searchParams.get('passed'),
        updatedAfter: url.searchParams.get('updatedAfter') || '',
        submittedFrom: url.searchParams.get('submittedFrom') || '',
        submittedTo: url.searchParams.get('submittedTo') || '',
        cursor: url.searchParams.get('cursor') || '',
        limit,
        detail: url.searchParams.get('detail') === '1'
      });
      return ok(res, {
        dataType: training.DATA_TYPE,
        schemaVersion: training.SCHEMA_VERSION,
        authMode: gw.authMode,
        ...r
      });
    }

    /* 单条成绩单：实训平台按 attemptId 精确回查（push 失败对账时使用） */
    if (p.startsWith('/api/v1/integration/training/scores/') && method === 'GET') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      if (!trainingClientAllowed(gw)) return fail(res, 'FORBIDDEN', `调用方 ${gw.clientId || '(空)'} 不在实训对接白名单内`, 403);
      const attemptId = decodeURIComponent(p.slice('/api/v1/integration/training/scores/'.length));
      const a = DB.attempts.find((x) => x.id === attemptId);
      if (!a) return fail(res, 'NOT_FOUND', '成绩记录不存在');
      if (a.status !== 'graded') return fail(res, 'BUSINESS_ERROR', `该答卷当前状态为 ${a.status}，成绩尚未生效`);
      if (gw.authMode === 'user' && gw.userId && a.userId !== gw.userId) {
        return fail(res, 'FORBIDDEN', '用户态调用只能查询本人成绩', 403);
      }
      return ok(res, {
        dataType: training.DATA_TYPE,
        authMode: gw.authMode,
        score: training.buildScoreRecord(DB, a, { detail: url.searchParams.get('detail') === '1' })
      });
    }

    /* 准入资格查询：实训平台判断「该生能否进入某项目」，与成绩单 admission 字段同源 */
    if (p === '/api/v1/integration/training/admissions' && method === 'GET') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      if (!trainingClientAllowed(gw)) return fail(res, 'FORBIDDEN', `调用方 ${gw.clientId || '(空)'} 不在实训对接白名单内`, 403);
      const u = training.resolveUser(DB, {
        userId: url.searchParams.get('userId') || '',
        studentNo: url.searchParams.get('studentNo') || ''
      });
      if (!u) return fail(res, 'NOT_FOUND', '用户不存在');
      const items = training.listAdmissions(DB, u);
      return ok(res, {
        userId: u.id,
        studentNo: u.studentNo || '',
        realName: u.name || '',
        generatedAt: iso(now()),
        activeCount: items.filter((x) => x.status === 'active').length,
        items
      });
    }

    /* 回执：实训平台确认某次推送的接收结果（按 pushId 覆盖式留存，可重复调用） */
    if (p === '/api/v1/integration/training/receipts' && method === 'POST') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      if (!trainingClientAllowed(gw)) return fail(res, 'FORBIDDEN', `调用方 ${gw.clientId || '(空)'} 不在实训对接白名单内`, 403);
      const b = await body(req);
      const r = training.applyReceipt(DB, b, gw);
      if (r.error) return fail(res, 'VALIDATION_ERROR', r.detail || r.error);
      audit('实训平台', 'system', '成绩推送回执', r.receipt.pushId,
        `${r.receipt.status}（接受 ${r.receipt.acceptedCount}/${r.receipt.scoreCount}，驳回 ${r.receipt.rejected.length} 条，${gw.authMode}）`);
      save();
      return ok(res, { receipt: r.receipt, pushLogStatus: r.pushLog ? r.pushLog.status : null });
    }

    /* 实训成绩上报：只落库供综合画像使用，不改考试成绩、不触发准入（职责边界见对接文档 §2） */
    if (p === '/api/v1/integration/training/practicum-scores' && method === 'POST') {
      const gw = gatewayAuth(req);
      if (!gw.ok) return fail(res, 'FORBIDDEN', gw.message, 403);
      if (!trainingClientAllowed(gw)) return fail(res, 'FORBIDDEN', `调用方 ${gw.clientId || '(空)'} 不在实训对接白名单内`, 403);
      const b = await body(req);
      const r = training.ingestPracticumScores(DB, b);
      if (!r.accepted && r.skipped.length) {
        return fail(res, 'VALIDATION_ERROR', `全部条目被跳过：${r.skipped[0].reason}`);
      }
      audit('实训平台', 'system', '上报实训成绩', r.sourcePlatform,
        `（${gw.authMode}）接收 ${r.accepted} 条、跳过 ${r.skipped.length} 条`);
      save();
      return ok(res, { accepted: r.accepted, skipped: r.skipped, items: r.items, sourcePlatform: r.sourcePlatform });
    }

    /* 管理端触发成绩推送（占位实现：未配置对端时只写流水，不发起请求） */
    if (p === '/api/v1/admin/integration/training/push' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      const r = await runTrainingPush(me, b, { trigger: 'manual' });
      if (r.error) return fail(res, r.error, r.message);
      return ok(res, r.data);
    }

    /* 推送流水：运维对账用（含被跳过的批次，便于确认「是没配还是发失败」） */
    if (p === '/api/v1/admin/integration/training/push' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(DB.trainingPushLogs, url));
    }

    /* 手工重试：按同一 pushId 重放首次记录的 attemptIds（对端 scoreId 幂等覆盖） */
    if (p === '/api/v1/admin/integration/training/retry' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      if (!CONFIG.training.enabled || !CONFIG.training.baseUrl) {
        return fail(res, 'VALIDATION_ERROR', '实训推送未启用或未配置对端地址（YJ_TRAINING_ENABLED / YJ_TRAINING_BASE_URL）');
      }
      const r = await flushTrainingQueue({ only: b.pushId ? [String(b.pushId)] : [] });
      audit(me.name, me.role, '重试成绩推送', b.pushId || '(全部待投递)',
        `本轮投递 ${r.pushed} 个批次（扫描 ${r.scanned}）`);
      save();
      return ok(res, r);
    }

    /* 对账：比对已生效成绩与推送流水，缺哪条补哪条（只补不改、可重复执行） */
    if (p === '/api/v1/admin/integration/training/reconcile' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const r = reconcileTraining();
      audit(me.name, me.role, '成绩推送对账', 'training',
        `已生效 ${r.gradedCount} 条、已入队 ${r.pushedCount} 条、缺失 ${r.missingCount} 条、待回执 ${r.awaitingReceipt.length} 个批次`);
      save();
      return ok(res, r);
    }

    /* ---- 跨平台事件入站（§11.3，统一信封 + eventId 幂等消费） ---- */
    if (p === '/api/v1/events' && method === 'POST') {
      if (!platformKeyOk(req.headers['x-platform-key'])) return fail(res, 'FORBIDDEN', '平台密钥校验失败', 403);
      const b = await body(req);
      if (!b.eventId || !b.eventType) return fail(res, 'VALIDATION_ERROR', '缺少 eventId 或 eventType');
      if (DB.inbox.some((x) => x.eventId === b.eventId)) return ok(res, { duplicate: true, eventId: b.eventId });
      const entry = {
        eventId: b.eventId, eventType: b.eventType, occurredAt: b.occurredAt || iso(now()),
        sourcePlatform: b.sourcePlatform || 'unknown', operatorId: b.operatorId || null,
        receivedAt: iso(now()), status: 'processed'
      };
      if (b.eventType === 'course.completed' && b.data) {
        const src = String(b.sourcePlatform || '');
        /* 兼容期：自学平台旧枚举 selfstudy 与新枚举 learning 都接受（接入说明 §8.3），下一版本只认 learning；
           其他来源一律按未知来源隔离，不写投影 */
        if (src !== 'learning' && src !== 'selfstudy') {
          entry.status = 'ignored_unknown_source';
        } else if (b.data.userId && b.data.courseId) {
          /* 新契约（§8.3）：课程级完成 → 准入投影表，供 /admissions 回源判定快路径使用；
             幂等：同一 userId+courseId 以 completedAt 较晚者为准（投影表建唯一语义） */
          DB.prerequisites = DB.prerequisites || [];
          const item = {
            userId: String(b.data.userId), courseId: String(b.data.courseId),
            completedAt: b.data.completedAt || b.occurredAt || iso(now()),
            ruleVersion: b.data.ruleVersion || 'v1',
            eventId: b.eventId, receivedAt: iso(now())
          };
          const prev = DB.prerequisites.find((x) => x.userId === item.userId && x.courseId === item.courseId);
          if (!prev) DB.prerequisites.push(item);
          else if (String(prev.completedAt) <= String(item.completedAt)) Object.assign(prev, item);
          else entry.status = 'processed_stale_out_of_order';
          if (entry.status === 'processed') {
            audit('系统', 'system', '同步课程完成', item.courseId,
              `用户 ${item.userId} 完成课程（事件 ${b.eventId}，来源 ${src || '未知'}），准入投影已更新`);
          }
        } else if (b.data.userId && b.data.chapterId) {
          /* 旧契约：章节级完成，沿用既有解锁逻辑 */
          const u = userById(b.data.userId);
          if (u && !u.completed.includes(b.data.chapterId)) u.completed.push(b.data.chapterId);
          entry.status = u ? 'processed' : 'ignored_user_not_found';
          audit('系统', 'system', '同步自学完成', b.data.chapterId, `用户 ${b.data.userId} 完成章节（事件 ${b.eventId}），考试解锁已更新`);
        } else {
          entry.status = 'ignored_invalid_payload';
        }
      } else {
        entry.status = 'ignored_unknown_type';
      }
      DB.inbox.unshift(entry);
      save();
      return ok(res, { duplicate: false, eventId: b.eventId, status: entry.status });
    }

    /* ---- 对外公开查询：考试通过状态（§11.2.3，供实训工坊判断项目准入） ---- */
    if (p === '/api/v1/public/exam-pass' && method === 'GET') {
      if (!platformKeyOk(req.headers['x-platform-key'])) return fail(res, 'FORBIDDEN', '平台密钥校验失败', 403);
      const targetUser = url.searchParams.get('userId');
      if (!targetUser) return fail(res, 'VALIDATION_ERROR', '缺少 userId 参数');
      const u = userById(targetUser);
      if (!u) return fail(res, 'NOT_FOUND', '用户不存在');
      const results = {};
      attemptsOf(targetUser).filter((a) => a.status === 'graded').forEach((a) => {
        const prev = results[a.examId];
        if (!prev || (a.totalScore || 0) > (prev.totalScore || 0)) {
          results[a.examId] = { examId: a.examId, attemptId: a.id, totalScore: a.totalScore, dualPass: a.dualPass, gradedAt: a.submittedAt };
        }
      });
      return ok(res, {
        userId: targetUser,
        realName: u.name,
        passedExamIds: Object.values(results).filter((r) => r.dualPass).map((r) => r.examId),
        results: Object.values(results),
        admissions: DB.admissions.filter((a) => a.userId === targetUser).map((a) => ({
          examId: a.examId, examTitle: a.examTitle, status: a.status, level: a.level,
          grantedAt: a.issuedAt, expireAt: a.expireAt
        }))
      });
    }

    /* ---- 事件出站人工重放（§11.4，预留日志与重试字段） ---- */
    if (p === '/api/v1/admin/outbox' && method === 'GET') {
      need(me, expired, 'outbox:manage');
      return ok(res, paginate(DB.outbox, url));
    }
    if (p === '/api/v1/admin/outbox/retry' && method === 'POST') {
      need(me, expired, 'outbox:manage');
      const b = await body(req);
      if (!b.eventId) return fail(res, 'VALIDATION_ERROR', '缺少 eventId');
      const ob = DB.outbox.find((x) => x.eventId === b.eventId);
      if (!ob) return fail(res, 'NOT_FOUND', '出站事件不存在');
      if (!CONFIG.event.baseUrl) return fail(res, 'BUSINESS_ERROR', '未配置事件总线地址（EVENT_BASE_URL）');
      const ev = DB.events.find((x) => x.eventId === b.eventId);
      dispatchOutbox(ob, ev);
      save();
      return ok(res, ob);
    }

    if (p === '/api/v1/events' && method === 'GET') {
      need(me, expired, 'event:read');
      /* operatorId 是系统内部账号标识，界面不应直接展示；补一份姓名字段供前端渲染（§9.3）
         历史结构的事件把操作者放在 data.userId 上，这里一并兜底解析 */
      const pageData = paginate(DB.events, url);
      pageData.items = (pageData.items || []).map((ev) => {
        const uidKey = ev.operatorId || (ev.data && ev.data.userId) || '';
        const u = (DB.users || []).find((x) => x.id === uidKey);
        return { ...ev, operatorName: (u && u.name) || '' };
      });
      return ok(res, pageData);
    }

    return fail(res, 'NOT_FOUND', `未知接口 ${method} ${p}`, 404);
  } catch (e) {
    if (typeof HttpError !== 'undefined' && e instanceof HttpError) return fail(res, e.code, e.message, e.httpCode);
    logLine(`500 ${method} ${p} :: ${e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : e}`);
    return fail(res, 'INTERNAL_ERROR', '服务内部错误', 500);
  }
});

/* 计划任务方式启动时没有控制台，写一份日志便于事后定位 */
const LOG_DIR = path.join(__dirname, '..', 'run-logs');
function logLine(msg) {
  const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${msg}\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'service.log'), line);
  } catch (e) {
    /* 日志失败不影响主流程 */
  }
  process.stdout.write(line);
}

function listen(port, retry) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && retry) {
      logLine(`端口 ${port} 被占用，改用 ${retry} 重启`);
      setTimeout(() => listen(retry, 0), 200);
      return;
    }
    logLine(`启动失败 port=${port}: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    logLine(`listening on http://127.0.0.1:${port}  (LAN: http://<本机IP>:${port})`);
    logLine(`static -> ${DIST}`);
    logLine(`data   -> ${DB_FILE}`);
    /* 安全自检（2026-12-15，2026-12-19 加固）：
       - 生产环境禁止默认启用内置 mock 认证中心（须切 real 或显式 YJ_ALLOW_MOCK_IDP=1）；
       - 启用账号必须写入 scrypt 口令哈希；mock 模式下发现无哈希账号默认拒绝启动（除非显式开启非生产回退）。 */
    if (process.env.NODE_ENV === 'production' && CONFIG.sso.mode === 'mock' && process.env.YJ_ALLOW_MOCK_IDP !== '1') {
      logLine('[SEC][ERROR] 生产环境（NODE_ENV=production）禁止启用内置 mock 认证中心：请设置 YJ_SSO_MODE=real，'
        + '或确需联调时显式设置 YJ_ALLOW_MOCK_IDP=1');
      process.exit(1);
    }
    if (!CONFIG.platformKey) {
      logLine('[SEC] 未配置 YJ_PLATFORM_KEY：平台密钥直连（X-Platform-Key）已关闭，服务态接口只能经网关调用');
    }
    const noHash = (DB.users || []).filter((u) => (u.status || 'active') !== 'disabled' && !u.passwordHash);
    if (noHash.length) {
      const names = `${noHash.slice(0, 5).map((u) => u.account).join(',')}${noHash.length > 5 ? '…' : ''}`;
      if (LEGACY_DEMO_LOGIN) {
        logLine(`[SEC][WARN] ${noHash.length} 个启用账号未设置口令哈希，正以 YJ_ALLOW_LEGACY_DEMO_LOGIN=1 显式回退联调演示口令`
          + `（仅限非生产联调，生产禁止）：${names}`);
        if (MOCK_PASSWORD === '123456' || MOCK_PASSWORD.length < 12) {
          logLine('[SEC][WARN] YJ_MOCK_PASSWORD 为弱口令或默认值，请立即更换为强随机值，并尽快为账号写入 scrypt 哈希');
        }
      } else {
        logLine(`[SEC][ERROR] ${noHash.length} 个启用账号未设置 scrypt 口令哈希（${names}），mock 模式下拒绝启动。`
          + '请停止服务后执行 `node scripts/harden-credentials.js` 为缺失账号生成并写入独立强口令（仅显示一次），'
          + '或在非生产联调环境显式设置 YJ_ALLOW_LEGACY_DEMO_LOGIN=1 + 强随机 YJ_MOCK_PASSWORD');
        process.exit(1);
      }
    }
    if (CONFIG.sso.mode === 'mock') {
      logLine('[SEC] 当前启用内置 mock 认证中心：登录口令均为账号独立 scrypt 哈希；生产环境请设置 YJ_SSO_MODE=real');
    }
    logLine(quickLogin.describe());
    logLine(googleAuth.configured(CONFIG.google)
      ? `谷歌登录：已启用 client_id=${String(CONFIG.google.clientId).slice(0, 12)}…`
      : '谷歌登录：未配置（设置 YJ_GOOGLE_CLIENT_ID / YJ_GOOGLE_CLIENT_SECRET 后生效）');
    /* 登录可用性自检（断点 1）：把「有没有人能登进来」变成启动日志里的一句话。
     * 现场症状是授权入口 404 + 预置凭据/谷歌全关，接口全 200 却没有任何可点的登录路径。 */
    const lq = quickLogin.status();
    const lg = googleAuth.configured(CONFIG.google);
    logLine(`[AUTH] 登录方式 mode=${CONFIG.sso.mode} 授权入口=/sso/oauth/authorize（本版本内置，不再 404） `
      + `publicBase=${CONFIG.sso.publicBase || '(未配置→按请求 Host 推导)'} `
      + `可用方式=口令${lq.enabled ? '+一键登录' : ''}${lg ? '+谷歌' : ''}`);
    if (!CONFIG.sso.publicBase) {
      logLine('[AUTH][WARN] 未配置 YJ_SSO_PUBLIC_BASE：跨机/经网关调用时 authorizeUrl 会按请求 Host 推导，'
        + '可能指到内网地址或对端域名；公网部署必须显式配置');
    }
    if (CONFIG.sso.mode === 'mock' && !lq.enabled && !lg) {
      logLine('[AUTH][WARN] 当前仅支持认证中心手工口令登录：若线上账号口令未知，执行 '
        + '`node scripts/quick-login.js bind --account <账号>` 绑定预置凭据，或配置谷歌登录');
    }
    /* 网关接入状态：启动即自检，避免「以为接了其实没验签」 */
    const gwd = gw.describe(CONFIG.gateway);
    logLine(`[GW] 接入状态 publicBase=${gwd.publicBase || '(未配置→出站拒绝)'} strict=${gwd.strict} `
      + `signSecret=${gwd.signSecretConfigured ? '已配置' : '未配置'} `
      + `l2=${gwd.l2AppKey || '(空)'}/${gwd.l2AppSecretConfigured ? '已配置' : '未配置'} skew=${gwd.signSkewSec}s`);
    if (!gwd.strict) logLine('[GW][WARNING] YJ_GATEWAY_VERIFY_SIGN≠1：当前为本地直连宽松模式，测试/生产必须显式置 1（接入说明 §5.5）');
    if (!gwd.signSecretConfigured) logLine('[GW][WARNING] 未配置 exam 内部签名密钥，X-Internal-Sign 无法校验；上线前须由网关管理员下发');
    /* 论坛账号 JIT 建档：启动即自检，明确当前是否会在登录时回源建号 */
    logLine(JIT && JIT.enabled
      ? `[JIT] 论坛账号自动建档=开启 base=${CONFIG.jit.base} platform=${CONFIG.jit.platform} `
        + `allowAdmin=${CONFIG.jit.allowAdmin} timeout=${CONFIG.jit.timeoutMs}ms `
        + `限频=IP ${CONFIG.jit.maxPerIp}/账号 ${CONFIG.jit.maxPerAccount}/时 ${CONFIG.jit.maxPerHour}`
      : `[JIT] 论坛账号自动建档=关闭（${CONFIG.jit.enabled ? 'real 模式下由认证中心回调建号' : 'YJ_JIT_ENABLED=0'}）`);
    /* 密钥审计（密钥管理方案 §6）：只打指纹与来源，绝不回显明文 */
    logLine(`[SEC] 密钥来源=${SEC.source}${SEC.file ? ` file=${SEC.file} mode=${SEC.fileMode.toString(8)}` : ''} `
      + `sign=${SEC.gateway.digest || '(空)'}`
      + `${SEC.gateway.previousDigest ? ` signPrev(轮换重叠)=${SEC.gateway.previousDigest}(retiredAt=${SEC.gateway.retiredAt || '?'})` : ''} `
      + `l2=${SEC.l2.digest || '(空)'} session=${SEC.session ? 'file-provided' : 'auto/env'}`);
    for (const w of SEC.warnings) logLine(`[SEC][WARN] ${w}`);
    if (CONFIG.gateway.verifySign && SEC.issues.length) {
      logLine(`[SEC][ERROR] 严格模式下密钥配置存在致命问题，拒绝启动：${SEC.issues.join('；')}`);
      process.exit(1);
    }
    /* 跨平台对接自检：一眼看出「是没接、还是接了没签名」 */
    const lp = peerLearning.status();
    logLine(`[PEER] 自学平台对端通道 ${lp.enabled ? 'enabled' : 'disabled'} mode=${lp.mode} `
      + `sign=${lp.signConfigured ? '已配置' : '未配置(联调免签档)'} entry=${lp.entry} eventPath=${lp.eventPath}`);
    if (lp.enabled && !lp.signConfigured) {
      logLine('[PEER][WARNING] 未配置对端层密钥（YJ_LEARNING_PEER_SIGN_SECRET）：按 signMode=none 联调档运行，对端切 auto 后必须补配');
    }
    logLine(`[TRAINING] 成绩同步 enabled=${CONFIG.training.enabled} autoPush=${CONFIG.training.autoPush} `
      + `retry=${CONFIG.training.retryEnabled} target=${CONFIG.training.baseUrl || '(未配置→只留痕)'}`);
    /* 主观题 AI 评分自检：不输出 Key，仅说明是否可用与模型；启动时恢复未完成队列 */
    const ags = aiGrader.status();
    logLine(`[AI-GRADING] enabled=${ags.enabled} available=${ags.available} model=${ags.model} baseUrl=${ags.baseUrl} `
      + `jsonMode=${ags.jsonMode} temperature=${ags.temperature} concurrency=${ags.concurrency}`
      + `${ags.available ? '' : ' (未配置 DeepSeek API Key 或已关闭，考试仍可由教师人工阅卷)'}`);
    try {
      /* 启动兜底：历史「待确认」答卷按新规则自动生效，未评分的补入队 */
      autoFinalizeLegacySubmissions();
      aiGrader.resumePending();
    } catch (e) {
      logLine(`[AI-GRADING][ERROR] 恢复队列异常 ${e && e.message ? e.message : e}`);
    }
    startIntegrationTimers();
    /* 防作弊：心跳兜底巡检（仅扫描作答中且已启动监测的答卷，失联超阈值记一次疑似离开） */
    const pc = CONFIG.proctor || {};
    logLine(`[PROCTOR] 页面切换检测 enabled=${pc.enabled !== false} 警告阈值=${pc.warnThreshold || 1} 作弊阈值=${pc.cheatThreshold || 3} `
      + `归并=${pc.mergeWindowMs ?? 0}ms 失焦确认=${pc.blurConfirmMs ?? 0}ms 心跳=${pc.heartbeatIntervalMs || 10000}ms/超时${pc.heartbeatTimeoutMs || 25000}ms `
      + `限频=${pc.rateLimitPerMinute || 120}次/分钟`);
    if (pc.enabled !== false) {
      const sweep = setInterval(() => {
        try { proctoring.sweepHeartbeats(); } catch (e) { logLine(`[PROCTOR] 心跳巡检异常 ${e.message}`); }
      }, Math.max(1000, Number(pc.heartbeatSweepMs) || 5000));
      if (sweep.unref) sweep.unref();
    }
    /* 考试截止时间巡检（与防作弊开关无关）：到期仍未交卷的答卷按已保存答案自动交卷并锁定 */
    const deadlineSweepMs = Math.max(500, Number(process.env.YJ_DEADLINE_SWEEP_MS) || 5000);
    const deadlineSweep = setInterval(() => {
      try {
        const n = sweepExpiredAttempts();
        if (n > 0) logLine(`[DEADLINE] 到期自动交卷 ${n} 份`);
      } catch (e) {
        logLine(`[DEADLINE] 巡检异常 ${e && e.message ? e.message : e}`);
      }
    }, deadlineSweepMs);
    if (deadlineSweep.unref) deadlineSweep.unref();
    logLine(`[DEADLINE] 截止时间强制生效：保存答案/交卷校验 deadlineAt 与 exam.endAt；巡检查询间隔=${deadlineSweepMs}ms`);
  });
}

process.on('uncaughtException', (e) => {
  logLine(`uncaughtException: ${e && e.stack ? e.stack.split('\n')[0] : e}`);
});
process.on('unhandledRejection', (e) => {
  logLine(`unhandledRejection: ${e && e.message ? e.message : e}`);
});
listen(PORT, PORT === 80 ? 8090 : 0);

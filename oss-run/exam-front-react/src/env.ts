/**
 * 环境配置统一入口（约束规范 §4.3、§14）
 *
 * 四套环境：development / test / staging / production，分别对应
 * `.env.development` / `.env.test` / `.env.staging` / `.env.production`。
 * 业务代码只从这里读配置，不得直接访问 import.meta.env，更不得写死服务地址。
 */
export type AppEnv = 'development' | 'test' | 'staging' | 'production';

interface EnvConfig {
  /** 平台标识 */
  appCode: string;
  /** 当前环境 */
  env: AppEnv;
  /** 是否生产形态（生产不输出调试信息，§14） */
  isProd: boolean;
  /** 接口基地址 */
  apiBaseUrl: string;
  /** 统一认证中心地址 */
  ssoBaseUrl: string;
  /** 统一文件服务地址（预留，§13） */
  fileBaseUrl: string;
  /** 事件总线地址（预留，§11） */
  eventBaseUrl: string;
  /**
   * 是否 App 壳形态（P1-01）：由 VITE_APP_SHELL=true 标记（.env.app-prod / .env.app-staging）。
   * true 时：会话刷新令牌走原生安全存储 + 响应体（不再依赖 Cookie）、请求带 X-Client-Platform、
   * 隐藏 Web 专属入口（安装引导等）、100dvh 与安全区基线生效。
   */
  shell: boolean;
  /**
   * 路由 basename（Web 部署 `/yj`，App 打包 `/` → 归一化为 ''）。
   * 2026-12-12 新增：APK/H5 独立包不存在 `/yj` 子路径，需按构建产物切换，
   * 否则 BrowserRouter 会以 `/yj/...` 初始化而整站 404。
   */
  routerBase: string;
  /**
   * 离线演示模式（仅 Android 离线 APK 构建使用：VITE_OFFLINE_DEMO=true）：
   * true 时登录、答题、交卷判分、成绩单、错题本、排行榜与教师 AI 助手全部由本地离线引擎
   * （src/api/offlineDemo.ts + 内置数据集）响应，不发起任何网络请求。
   */
  offlineDemo: boolean;
  /**
   * 混合 AI 通道（离线数据 + 在线 AI）：
   * 离线模式（offlineDemo=true）下默认开启：教师端 AI 助手与学员列表优先走真实网络（aiBaseUrl）
   * 调用服务端已接入的大模型（DeepSeek），失败自动回退本地离线规则。
   * 仅显式 VITE_AI_ONLINE=false 时才在离线包中关闭。
   */
  aiOnline: boolean;
  /** 在线 AI 接口基地址（VITE_AI_BASE_URL，缺省回退 VITE_API_BASE_URL；统一去尾部斜杠） */
  aiBaseUrl: string;
  /**
   * 在线 AI 服务账号（VITE_AI_SERVICE_ACCOUNT / VITE_AI_SERVICE_PASSWORD，仅离线混合包内测用）：
   * 离线登录的教师/管理员会话在后台换取在线令牌时使用该服务账号（teacher 只读权限），
   * 不再依赖教师个人口令；学生会话仍使用本人账号。正式发布前必须移除该配置并改走 HTTPS 登录体系。
   */
  aiServiceAccount: string;
  aiServicePassword: string;
  /**
   * 在线数据同步（VITE_DATA_SYNC=true，仅离线混合包使用）：
   * 学生刷题/错题重写/考试开考/保存答案/交卷、教师端学员列表/学员主页/学情总览/榜单等接口
   * 优先走在线 BFF 读写（与 AI 通道共用同一份在线登录令牌），另一台设备可立即看到；
   * 网络不可用或接口异常时自动回退本地离线引擎，保证纯离线仍可演示。
   */
  dataSync: boolean;
}

const rawEnv = (import.meta.env.VITE_ENV || 'development') as AppEnv;
const offlineDemoFlag = import.meta.env.VITE_OFFLINE_DEMO === 'true';
const aiOnlineFlag =
  import.meta.env.VITE_AI_ONLINE === 'true' ||
  (offlineDemoFlag && import.meta.env.VITE_AI_ONLINE !== 'false');

/** basename 归一化：'/' 与 '/yj/' 统一成 '' 与 '/yj'，便于拼接绝对路径 */
function normalizeBase(raw: string): string {
  const s = String(raw || '').trim();
  if (!s || s === '/') return '';
  return s.replace(/\/+$/, '');
}

export const config: EnvConfig = {
  appCode: import.meta.env.VITE_APP_CODE || 'exam',
  env: rawEnv,
  isProd: rawEnv === 'production',
  apiBaseUrl: import.meta.env.VITE_API_BASE_URL || '',
  ssoBaseUrl: import.meta.env.VITE_SSO_BASE_URL || '',
  fileBaseUrl: import.meta.env.VITE_FILE_BASE_URL || '',
  eventBaseUrl: import.meta.env.VITE_EVENT_BASE_URL || '',
  shell: import.meta.env.VITE_APP_SHELL === 'true',
  routerBase: normalizeBase(import.meta.env.VITE_ROUTER_BASE ?? '/yj'),
  offlineDemo: offlineDemoFlag,
  aiOnline: aiOnlineFlag,
  aiBaseUrl: String(import.meta.env.VITE_AI_BASE_URL || import.meta.env.VITE_API_BASE_URL || '')
    .trim()
    .replace(/\/+$/, ''),
  dataSync: import.meta.env.VITE_DATA_SYNC === 'true',
  aiServiceAccount: String(import.meta.env.VITE_AI_SERVICE_ACCOUNT || '').trim(),
  aiServicePassword: String(import.meta.env.VITE_AI_SERVICE_PASSWORD || '')
};

/**
 * AI 服务地址是否可用：
 * - App 壳（Capacitor）页面 origin 为 https://localhost，正常必须配置 HTTPS 绝对地址
 *   （Android 默认禁止明文，且在线 AI 登录会携带账号口令）；
 *   内测临时开关 VITE_AI_ALLOW_HTTP=true 时允许 http:// 绝对地址（无域名直连 IP 内测用，正式包禁止开启）。
 * - Web / 本地联调形态允许同源相对路径（如 /yjapi，由 BFF 剥前缀）或本机 HTTP 地址，
 *   便于离线数据 + 本机 BFF 大模型联调；其余 http:// 一律拒绝。
 */
const allowHttpAi = import.meta.env.VITE_AI_ALLOW_HTTP === 'true';

function isUsableAiBase(raw: string, shell: boolean): boolean {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (shell) return /^https:\/\//i.test(s) || (allowHttpAi && /^http:\/\//i.test(s));
  return (
    /^https:\/\//i.test(s) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(s) ||
    (s.startsWith('/') && !s.startsWith('//'))
  );
}

/**
 * 混合 AI 通道就绪条件：离线模式 + 开启在线 AI + 可用 AI 服务地址。
 * 就绪时教师端 AI 助手优先调用 BFF / DeepSeek；未就绪或调用失败时自动走本地规则（基础模式）。
 */
export const aiReady = config.offlineDemo && config.aiOnline && isUsableAiBase(config.aiBaseUrl, config.shell);

if (config.offlineDemo && config.aiOnline && !aiReady) {
  console.error(
    '[env] 离线模式已开启在线 AI，但 AI 服务地址不可用（App 壳需 HTTPS 绝对地址，Web 可用同源 /yjapi；内测可配 VITE_AI_ALLOW_HTTP=true 临时放行 HTTP），在线 AI 不会启用：',
    config.aiBaseUrl || '(空)'
  );
}

/**
 * 拼出带 basename 的绝对路径，用于 window.location 跳转（路由 basename 不作用于它）。
 * `appPath('/login')` → Web: `/yj/login`；App: `/login`
 */
export function appPath(p: string): string {
  const path = p.startsWith('/') ? p : `/${p}`;
  return `${config.routerBase}${path}`;
}

/**
 * 剥掉 basename，得到 React Router 内部可用的路径（`/yj/hall` → `/hall`）。
 * App 包 basename 为空时原样返回，其它前缀（外部深链）也不误伤。
 */
export function stripBase(p: string): string {
  const path = String(p || '');
  if (!config.routerBase) return path;
  if (path === config.routerBase) return '/';
  return path.startsWith(`${config.routerBase}/`) ? path.slice(config.routerBase.length) : path;
}

/** 开发期自检：必需变量缺失时明确报错，避免带病上线（§14 禁止写死地址） */
if (!config.apiBaseUrl) {
  console.error('[env] 缺少 VITE_API_BASE_URL，请检查对应 .env.' + rawEnv + ' 配置');
}

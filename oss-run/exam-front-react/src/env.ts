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
  /** 是否离线演示模式（APK 无后端演示专用） */
  offlineDemo: boolean;
  /**
   * 路由 basename（Web 部署 `/yj`，App 打包 `/` → 归一化为 ''）。
   * 2026-12-12 新增：APK/H5 独立包不存在 `/yj` 子路径，需按构建产物切换，
   * 否则 BrowserRouter 会以 `/yj/...` 初始化而整站 404。
   */
  routerBase: string;
}

const rawEnv = (import.meta.env.VITE_ENV || 'development') as AppEnv;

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
  offlineDemo: import.meta.env.VITE_OFFLINE_DEMO === 'true',
  routerBase: normalizeBase(import.meta.env.VITE_ROUTER_BASE ?? '/yj')
};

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

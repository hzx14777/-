/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_CODE: string;
  readonly VITE_ENV: string;
  readonly VITE_API_BASE_URL: string;
  readonly VITE_SSO_BASE_URL: string;
  readonly VITE_FILE_BASE_URL: string;
  readonly VITE_EVENT_BASE_URL: string;
  /** 路由 basename：Web 部署为 /yj；App（APK/H5 独立包）为 /，由 .env.app 指定 */
  readonly VITE_ROUTER_BASE?: string;
  readonly VITE_OFFLINE_DEMO?: string;
  readonly VITE_AI_ONLINE?: string;
  readonly VITE_AI_BASE_URL?: string;
  /** 内测临时开关：为 true 时 App 壳也允许 http:// 的 AI 地址（仅无域名直连 IP 内测用，正式包不得开启） */
  readonly VITE_AI_ALLOW_HTTP?: string;
  /** 内测混合包：离线教师/管理员会话换取在线令牌所用的服务账号（teacher 权限，正式发布移除） */
  readonly VITE_AI_SERVICE_ACCOUNT?: string;
  readonly VITE_AI_SERVICE_PASSWORD?: string;
  /** 在线数据同步（混合包可选）：true 时刷题/考试/答卷与教师端学情优先走在线 BFF，跨设备可见 */
  readonly VITE_DATA_SYNC?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** 构建期虚拟模块：离线构建转发到本地离线引擎，在线构建为桩（见 vite.config.ts offlineBridgePlugin） */
declare module 'virtual:offline-bridge' {
  export function offlineApi(rawPath: string, opts?: { method?: string; body?: any }): Promise<any>;
  export function offlineLogin(account: string, password: string, redirect?: string): Promise<any>;
  /** 在线账号登录成功后缓存为本地离线身份（混合包方案 A），返回离线会话用户 */
  export function offlineAdoptOnlineUser(account: string, password: string, profile: any): any;
  export function offlineCurrentRole(): string;
}

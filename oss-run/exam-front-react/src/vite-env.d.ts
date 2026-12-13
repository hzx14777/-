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
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

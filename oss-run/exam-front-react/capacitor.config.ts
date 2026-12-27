/**
 * Capacitor 配置（App / APK / IPA 打包形态，P1-02 生产化）
 *
 * 2026-12-12 首次新增，仅服务于 `npm run build:app` → `npx cap sync android|ios` → 原生出包，
 * Web 部署（nginx 同源 /yj）完全不经过这里。
 *
 * 2026-12-15 P1-02 调整（方案二）：
 * 1) 默认按「生产（安全）」输出：androidScheme / iosScheme 统一 https（页面 origin = https://localhost），
 *    cleartext=false、allowMixedContent=false、webContentsDebuggingEnabled=false、CapacitorHttp=false；
 * 2) 仅 APP_ENV=staging 的内测包打开 WebView 调试，便于 chrome://inspect / Safari 检查；任何环境都不再开明文；
 * 3) 关闭 CapacitorHttp：AI 助教 SSE（src/api/request.ts#streamApi）依赖流式响应，原生 HTTP 补丁会缓冲响应体；
 *    且鸿蒙 ArkWeb 没有该补丁，三端必须统一走 WebView fetch + BFF CORS 白名单（见 yj-bff server.js 的 YJ_CORS_APP_ORIGINS）；
 * 4) 页面 origin 一经发布不得更改（localStorage / 会话按 origin 隔离，改了要重配 BFF 白名单）。
 *
 * 2026-12-19 内测临时放开（无域名直连 IP）：cleartext=true、allowMixedContent=true，
 * 配合 AndroidManifest `usesCleartextTraffic="true"` 支持 WebView 从 https://localhost 请求
 * http://8.134.60.240/yjapi（阿里云 BFF）。仅限内测/演示包；正式发布前必须改回 false 并换回 HTTPS 域名。
 * *
 * 用法：
 *   APP_ENV=staging npx cap sync android     # 内测包（开 WebView 调试）
 *   npx cap sync android                     # 默认 = prod（https / 关调试 / 关 CapacitorHttp）
 */
import type { CapacitorConfig } from '@capacitor/cli';

const appEnv = String(process.env.APP_ENV || process.env.CAP_ENV || 'prod').toLowerCase();
const isStaging = appEnv === 'staging';

const config: CapacitorConfig = {
  appId: 'cn.edu.jy.exam',
  appName: '桂警智慧考试',
  webDir: 'dist-app',
  server: {
    /* 两端壳统一 https://localhost：origin 一致，BFF CORS 白名单只需放行一个来源；发布后不得再改 */
    androidScheme: 'https',
    iosScheme: 'https',
    /* 2026-12-19 内测直连 IP：允许 WebView 发起 HTTP 请求（配合 AndroidManifest usesCleartextTraffic="true"）。
     * 仅用于通过 http://8.134.60.240/yjapi 直连阿里云 BFF 的内测包；正式发布必须改回 false 并启用 HTTPS 域名。 */
    cleartext: true
  },
  android: {
    /* 页面源为 https://localhost 时，向 http://8.134.60.240 发请求属混合内容，需放开；仅内测用，正式包改回 false */
    allowMixedContent: true,
    webContentsDebuggingEnabled: isStaging
  },
  plugins: {
    CapacitorHttp: {
      enabled: false
    }
  }
};

export default config;

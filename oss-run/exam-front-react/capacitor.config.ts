/**
 * Capacitor 配置（App / APK 打包形态）
 *
 * 2026-12-12 新增，仅服务于 `npm run build:app` → `npx cap sync android` → gradle 出 APK 这条链路，
 * Web 部署（nginx 同源 /yj）完全不经过这里。
 *
 * 三个关键取舍（详见 output/mobile-apk/构建说明.md）：
 * 1) webDir 指向 dist-app：App 内资源（JS/CSS/字体/图片）全部打进 APK，不依赖外网静态托管；
 * 2) androidScheme=http：页面来源为 http://localhost，与 http 接口同源策略一致，避免 https→http 的混合内容拦截；
 * 3) CapacitorHttp.enabled：浏览器 WebView 的 fetch 由原生层代发，绕开服务端未开 CORS 的限制
 *    （生产 BFF 默认不带 Access-Control-Allow-Origin，跨域 XHR 会被 WebView 拒绝）。
 */
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'cn.edu.jy.exam',
  appName: '桂警智慧考试',
  webDir: 'dist-app',
  android: {
    /* 测试包允许 https 页面内发起 http 请求（生产接口当前是 80 端口明文） */
    allowMixedContent: true,
    /* 测试包打开 WebView 调试，便于用 chrome://inspect 排查白屏/接口问题 */
    webContentsDebuggingEnabled: true
  },
  server: {
    androidScheme: 'http',
    cleartext: true
  },
  plugins: {
    CapacitorHttp: {
      enabled: true
    }
  }
};

export default config;

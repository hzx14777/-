import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 把构建期环境与壳形态写进 index.html 的 <meta name="yj-config">。
 * 用途：scripts/mobile/gate-bundle.mjs 在出包前直接读取它做门禁（环境 / 壳标志 / 离线开关 / 接口地址），
 * 不在压缩后的 JS 里猜字符串。
 * 形如：content="env=production;shell=true;offline=false;base=/;api=https://...;sso=https://...;file=...;event=..."
 */
function yjConfigMeta(env: Record<string, string>): Plugin {
  const flag = (v: string | undefined) => (v === 'true' ? 'true' : 'false');
  const value = [
    `env=${env.VITE_ENV || 'development'}`,
    `shell=${flag(env.VITE_APP_SHELL)}`,
    /* 离线演示包（VITE_OFFLINE_DEMO=true）标记为 offline=true，仅用于离线 APK 构建；生产/Web 构建恒为 false */
    `offline=${flag(env.VITE_OFFLINE_DEMO)}`,
    `ai=${flag(env.VITE_AI_ONLINE)}`,
    `base=${env.VITE_ROUTER_BASE ?? '/yj'}`,
    `api=${env.VITE_API_BASE_URL || ''}`,
    `sso=${env.VITE_SSO_BASE_URL || ''}`,
    `file=${env.VITE_FILE_BASE_URL || ''}`,
    `event=${env.VITE_EVENT_BASE_URL || ''}`
  ].join(';');
  return {
    name: 'yj-config-meta',
    transformIndexHtml(html) {
      return html.replace('</head>', `    <meta name="yj-config" content="${value}" />\n  </head>`);
    }
  };
}

/**
 * 离线引擎虚拟桥接（virtual:offline-bridge）：
 * - 离线构建（VITE_OFFLINE_DEMO=true）：转发到 src/api/offlineDemo.ts 真实离线引擎；
 * - 在线/Web 构建：返回桩实现，offlineDemo.ts 与 offlineDemoData.json 不进入打包依赖图。
 */
function offlineBridgePlugin(enabled: boolean): Plugin {
  const VIRTUAL_ID = 'virtual:offline-bridge';
  const RESOLVED_ID = '\0' + VIRTUAL_ID;
  return {
    name: 'yj-offline-bridge',
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return null;
      if (enabled) {
        return "export { offlineApi, offlineLogin, offlineAdoptOnlineUser, offlineCurrentRole } from '/src/api/offlineDemo.ts';\n";
      }
      return [
        "export async function offlineApi() { throw new Error('当前构建未内置离线数据'); }",
        "export async function offlineLogin() { return { code: 'OFFLINE_DISABLED', message: '当前构建未内置离线数据', data: null }; }",
        "export function offlineAdoptOnlineUser() { return null; }",
        "export function offlineCurrentRole() { return ''; }"
      ].join('\n');
    }
  };
}

/**
 * §4.3 / §14：环境相关地址一律来自环境变量，业务代码不写死服务地址。
 * 开发态代理目标允许通过 `YJ_DEV_PROXY` 覆盖，避免多人协作时改配置文件。
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.YJ_DEV_PROXY || 'http://127.0.0.1:8090';
  /*
   * App 打包形态（P1-01）：mode = app-prod / app-staging，与 Web 的 production / staging 分离：
   * - 产物输出到独立目录 dist-app，不覆盖 Web 的 dist；
   * - 与生产同等压缩、无 sourcemap，避免源码泄漏；
   * - 读取 .env.app-prod / .env.app-staging（basename=/、接口为 https 绝对地址、shell=true）。
   */
  const isApp = mode.startsWith('app');
  const isProdLike = mode === 'production' || isApp;
  /*
   * 离线演示构建（仅离线 APK：VITE_OFFLINE_DEMO=true）才把虚拟桥接模块指向真实离线引擎；
   * 在线/Web 构建保持默认桩（不导入 offlineDemo / offlineDemoData.json），
   * 离线题库、标准答案与本地判分逻辑不会进入在线包体。
   */
  const offlineDemo = env.VITE_OFFLINE_DEMO === 'true';

  return {
    plugins: [react(), yjConfigMeta(env), offlineBridgePlugin(offlineDemo)],
    server: {
      port: 5173,
      proxy: {
        [env.VITE_API_BASE_URL || '/yjapi']: { target, changeOrigin: true },
        [env.VITE_SSO_BASE_URL || '/sso']: { target, changeOrigin: true },
        [env.VITE_FILE_BASE_URL || '/files']: { target, changeOrigin: true }
      }
    },
    build: {
      outDir: isApp ? 'dist-app' : 'dist',
      chunkSizeWarningLimit: 2048,
      /* 跨端兼容：iOS 13~14 WKWebView、旧版鸿蒙 ArkWeb / Android 系统 WebView 不支持过新的 JS 语法，
       * 统一降级到 ES2019（Chrome 70 / Safari 13），覆盖 Android 5+ 与 iOS 13+ */
      target: ['es2019', 'chrome70', 'safari13'],
      /* §14 生产环境不输出调试信息 */
      minify: isProdLike ? 'esbuild' : false,
      sourcemap: !isProdLike
    }
  };
});

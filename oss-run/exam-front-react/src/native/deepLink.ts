/**
 * 深度链接解析（P1-10 App 回跳协议）
 *
 * 系统浏览器完成统一认证后，认证中心 302 到白名单里的自定义 scheme：
 *   cn.edu.jy.exam://sso/callback?code=...&state=...
 * 原生壳（P2-04 / P3-04 / H-04）把该 URL 通过桥事件 `openUrl` 交给 Web，
 * 或冷启动时直接以站内路径打开 WebView；这里统一收敛为站内路由 `/sso/callback?code&state`。
 *
 * 只接受两种形态，且只保留 code / state 两个参数（避免把回跳 URL 上的其它内容带进站内路由）：
 *   1) 自定义 scheme：cn.edu.jy.exam://sso/callback?...（host=sso，path=/callback）
 *   2) 站内回调路径：/sso/callback?...、/yj/sso/callback?...、https://<any-host>/sso/callback?...
 * 其余 URL 返回 null，由调用方忽略。
 */
const APP_SCHEME = 'cn.edu.jy.exam';
const CALLBACK_PATH = '/sso/callback';

export function ssoCallbackPathFromUrl(rawUrl: string): string | null {
  const raw = String(rawUrl || '').trim();
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '') || '/';

  let matched = false;
  if (u.protocol === `${APP_SCHEME}:`) {
    /* 自定义 scheme：cn.edu.jy.exam://sso/callback → hostname=sso, pathname=/callback */
    matched = host === 'sso' && path === '/callback';
  } else if (u.protocol === 'http:' || u.protocol === 'https:') {
    matched = path === CALLBACK_PATH || path === `/yj${CALLBACK_PATH}`;
  }
  if (!matched) return null;

  const code = u.searchParams.get('code') || '';
  const state = u.searchParams.get('state') || '';
  if (!code || !state) return null;
  const qs = new URLSearchParams({ code, state }).toString();
  return `${CALLBACK_PATH}?${qs}`;
}

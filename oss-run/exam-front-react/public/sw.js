/*
 * 警院智慧考试平台 Service Worker（P1-08）
 *
 * 职责边界（刻意保持最小）：
 * - 只缓存静态资源与离线兜底页；绝不缓存接口（/yjapi、/api、/sso、/events、/files 一律直接走网络）；
 * - 页面导航：网络优先，失败时回退到离线兜底页 offline.html；
 * - 带指纹的 /assets/* 与图标 /icons/*：缓存优先 + 后台更新（指纹变了 URL 就变了，不存在脏缓存）；
 * - 其他请求（含非 GET、跨域）不拦截。
 *
 * 修改本文件语义时必须同步递增 VERSION（activate 时清理旧缓存）。
 */
const VERSION = 'yj-sw-v1';
const OFFLINE_URL = '/offline.html';
const API_PREFIXES = ['/yjapi', '/api', '/sso', '/events', '/files'];
const CACHEABLE_PREFIXES = ['/assets/', '/icons/'];

function isApiPath(pathname) {
  return API_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll([OFFLINE_URL]))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js' || isApiPath(url.pathname)) return;

  /* 页面导航：网络优先，断网回退离线兜底页 */
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() =>
        caches
          .match(OFFLINE_URL)
          .then((cached) => cached || new Response('网络不可用，请检查网络后重试。', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }))
      )
    );
    return;
  }

  /* 静态资源：缓存优先 + 后台更新 */
  if (CACHEABLE_PREFIXES.some((p) => url.pathname.startsWith(p))) {
    event.respondWith(
      caches.match(req).then((hit) => {
        const network = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => hit);
        return hit || network;
      })
    );
  }
});

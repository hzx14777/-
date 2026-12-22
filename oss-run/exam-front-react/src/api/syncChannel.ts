/**
 * 三端实时数据同步通道（SSE 接收端）
 *
 * 原则：客户端所有写入仍先发给服务端（由服务端落库/处理），服务端处理完成后通过
 * GET /api/v1/v2/sync/stream（SSE）把变更事件实时广播给对应端；本模块只负责建立长连接、
 * 断线重连（携带 since 补发遗漏事件）与解析事件，不直接读写业务数据。
 *
 * 两条链路：
 * - Web（同源）：config.apiBaseUrl + 当前会话访问令牌（AUTH 失效时 refreshSession 后重试）；
 * - 混合离线包（App）：config.aiBaseUrl + 在线通道 AI 令牌（与 data-sync 在线读写共用一套身份）。
 *
 * 纯离线演示包（VITE_DATA_SYNC 未开启）不建立连接，业务仍走本地离线引擎。
 */
import { aiReady, config } from '../env';
import { getPlatform } from '../native/bridge';
import { aiRefresh, ensureServiceLogin, getAiAccess } from './aiChannel';
import { hybridActorHeaders } from './hybridActor';
import { clientCredentials, clientHeaders, getAccess, refreshSession } from './request';
import { consumeSse } from './sse';

export interface SyncEvent {
  seq: number;
  topic: string;
  at?: string;
  data?: any;
}

export interface SyncChannelHandlers {
  onEvent: (ev: SyncEvent) => void;
  onStatus?: (connected: boolean, detail?: { error?: string }) => void;
}

/** 当前构建是否启用实时同步接收（纯离线包为 false） */
export function syncChannelSupported(): boolean {
  if (config.offlineDemo) return aiReady && config.dataSync;
  return !!config.apiBaseUrl;
}

function streamUrl(since: number): string {
  const base = (config.offlineDemo ? config.aiBaseUrl : config.apiBaseUrl).replace(/\/+$/, '');
  return `${base}/api/v1/v2/sync/stream${since > 0 ? `?since=${since}` : ''}`;
}

async function openSyncFetch(since: number, signal: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' };
  if (config.offlineDemo) {
    const t = getAiAccess();
    if (t) headers.Authorization = `Bearer ${t}`;
    /* 混合包：附带离线登录用户身份，服务端按真实角色/用户路由同步事件（如反馈问题的新消息与回复） */
    Object.assign(headers, hybridActorHeaders());
    if (config.shell) headers['X-Client-Platform'] = getPlatform();
    return fetch(streamUrl(since), {
      method: 'GET',
      headers,
      credentials: config.shell ? 'omit' : 'same-origin',
      cache: 'no-store',
      signal
    });
  }
  const t = getAccess();
  if (t) headers.Authorization = `Bearer ${t}`;
  Object.assign(headers, clientHeaders());
  return fetch(streamUrl(since), {
    method: 'GET',
    headers,
    credentials: clientCredentials(),
    cache: 'no-store',
    signal
  });
}

async function refreshSyncAuth(): Promise<boolean> {
  try {
    if (config.offlineDemo) {
      if (await aiRefresh()) return true;
      /* 旧会话无令牌 / 刷新令牌失效：教师、管理员会话用服务账号补票 */
      return await ensureServiceLogin();
    }
    return await refreshSession();
  } catch {
    return false;
  }
}

/**
 * 启动同步长连接；返回停止函数（组件卸载 / 退出登录时调用）。
 * 首次连接不补发历史事件（lastSeq=0）；连接中断后自动重连并带 since 补发遗漏事件。
 */
export function startSyncChannel(handlers: SyncChannelHandlers): () => void {
  if (!syncChannelSupported()) {
    handlers.onStatus?.(false, { error: 'unsupported' });
    return () => undefined;
  }

  let stopped = false;
  let lastSeq = 0;
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let ac: AbortController | null = null;

  const schedule = (delay: number) => {
    if (stopped) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void run();
    }, delay);
  };

  const run = async (): Promise<void> => {
    if (stopped) return;
    /* 混合包：登录页后台在线登录尚未完成时还没有在线令牌，稍后重试（不阻塞页面） */
    if (config.offlineDemo && !getAiAccess()) {
      const ok = await refreshSyncAuth();
      if (!ok && !getAiAccess()) {
        schedule(2000);
        return;
      }
    }

    const ctrl = new AbortController();
    ac = ctrl;
    try {
      const res = await openSyncFetch(lastSeq, ctrl.signal);
      const ctype = String(res.headers.get('content-type') || '');
      if (!ctype.includes('text/event-stream')) {
        const env = await res.json().catch(() => null);
        if (env && (env.code === 'AUTH_REQUIRED' || env.code === 'AUTH_TOKEN_EXPIRED')) {
          if (await refreshSyncAuth()) {
            schedule(120);
            return;
          }
        }
        throw new Error(String((env && env.message) || `HTTP ${res.status}`));
      }

      failures = 0;
      handlers.onStatus?.(true);
      let helloHandled = false;
      await consumeSse(res, (event: string, data: any) => {
        if (event === 'hello') {
          if (!helloHandled && data && typeof data.seq === 'number') {
            lastSeq = Math.max(lastSeq, data.seq);
            helloHandled = true;
          }
          return;
        }
        if (event === 'sync' && data && typeof data.seq === 'number') {
          if (data.seq > lastSeq) lastSeq = data.seq;
          handlers.onEvent({
            seq: data.seq,
            topic: String(data.topic || ''),
            at: data.at,
            data: data.data
          });
          return;
        }
        if (event === 'replayed' && data && typeof data.seq === 'number') {
          lastSeq = Math.max(lastSeq, data.seq);
        }
      });

      if (!stopped) {
        handlers.onStatus?.(false, { error: 'stream_closed' });
        schedule(800);
      }
    } catch (err: any) {
      if (stopped || ctrl.signal.aborted || err?.name === 'AbortError') return;
      failures += 1;
      handlers.onStatus?.(false, { error: String((err && err.message) || err).slice(0, 160) });
      const delay = Math.min(10000, 800 * Math.pow(2, Math.min(Math.max(failures - 1, 0), 4)));
      schedule(delay);
    }
  };

  void run();

  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    try {
      ac?.abort();
    } catch {
      /* ignore */
    }
  };
}

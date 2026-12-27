/**
 * 统一请求封装（约束规范 §10.1 响应结构、§10.3 错误码、§12 公共请求与错误处理）
 *
 * - 基址取自 §14 环境变量（经 src/env.ts 统一读取），业务代码不写死服务地址
 * - 解析统一信封 { code, message, data, requestId }
 * - AUTH_TOKEN_EXPIRED → 静默续期并重试一次；AUTH_REQUIRED → 回统一登录
 * - 其余错误统一提示并附带 requestId，便于跨平台联调追踪
 *
 * 凭证承载（§7.2.4 前端不直接保存长期凭证）：
 * - 访问令牌短期有效（2h），只放 sessionStorage，关标签页即失效；
 * - 刷新令牌由服务端以 httpOnly Cookie 下发，前端读不到也存不了，续期时浏览器自动带上。
 */
import { message } from 'antd';
import { aiReady, config, appPath } from '../env';
import type { ApiEnvelope, ApiErrorCode } from '../types/api';
import { getPlatform } from '../native/bridge';
import { clearRefreshToken, readRefreshToken, writeRefreshToken } from '../native/tokenStore';
import { offlineApi } from 'virtual:offline-bridge';
import { aiRequest, aiStream, clearAiSession } from './aiChannel';
import { hybridActorHeaders } from './hybridActor';
import { consumeSse } from './sse';

export const APP_CODE = config.appCode;
export const ENV = config.env;

/**
 * 壳形态（P1-04）与 Web 形态的请求差异集中在这里，业务代码无感知：
 * - 请求头：壳形态附带 X-Client-Platform（BFF 据此把刷新令牌放进响应体，见 server.js 的 App 会话通道）；
 * - 凭证模式：壳形态页面 origin 与 API 不同站，fetch 一律 omit Cookie；Web 仍 same-origin 携带 httpOnly 刷新 Cookie；
 * - 刷新令牌：壳形态存原生安全存储（tokenStore），Web 形态不落任何本地存储。
 */
export function clientHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return config.shell ? { ...extra, 'X-Client-Platform': getPlatform() } : extra;
}

export function clientCredentials(): RequestCredentials {
  return config.shell ? 'omit' : 'same-origin';
}

/** 登录 / 换票 / 续期响应统一落会话：访问令牌与会话用户照旧；壳形态额外把响应体里的 refreshToken 写入原生安全存储 */
export async function applySessionPayload(data: any): Promise<void> {
  if (!data) return;
  if (data.accessToken) setAccess(String(data.accessToken));
  if (data.user) setStoredUser(data.user);
  if (config.shell && data.refreshToken) await writeRefreshToken(String(data.refreshToken));
}

const BASE = config.apiBaseUrl;
const ACCESS_KEY = 'yj_access';
const USER_KEY = 'yj_user';

/** 混合模式：AI 写操作确认/取消走在线 AI 通道（携带 AI 自己的令牌） */
const AI_ACTION_RE = /^\/api\/v1\/v2\/teacher\/ai-agent\/actions\/[^/]+\/(confirm|reject)$/;
/** 混合模式：教师端 AI 流式接口（均由服务端代理调用大模型，走在线 AI 通道并携带 AI 自己的令牌） */
const AI_STREAM_PATHS = new Set([
  '/api/v1/v2/teacher/ai-agent/stream',
  '/api/v1/v2/teacher/ai-chat/stream'
]);

/**
 * 混合包在线数据同步范围（VITE_DATA_SYNC=true 时生效）：
 * 学生刷题/错题/考试答卷、教师学情/成员/学员主页/通知、首页大厅、排行榜、成绩记录、
 * 管理员异常分析/确认反馈/发布中心/发布组卷、监考违规记录；
 * 命中后先走在线 BFF（与 AI 通道共用在线令牌），三端之间由服务端实时同步（另见 syncChannel.ts）。
 */
const SYNC_DATA_RES = [
  /^\/api\/v1\/hall(?:\?|$)/,
  /^\/api\/v1\/exams(?:\/|$)/,
  /^\/api\/v1\/attempts(?:\/|$)/,
  /^\/api\/v1\/records(?:\?|$)/,
  /^\/api\/v1\/proctor\//,
  /^\/api\/v1\/answer-monitor\//,
  /^\/api\/v1\/v2\/student\//,
  /^\/api\/v1\/v2\/leaderboard(?:\?|$)/,
  /^\/api\/v1\/v2\/teacher\/(?:overview|anomalies|members|notices)(?:\/|$|\?)/,
  /^\/api\/v1\/v2\/admin\/notices(?:\/|$)/,
  /^\/api\/v1\/v2\/admin\/anomalies(?:\/|$|\?)/,
  /^\/api\/v1\/v2\/admin\/publish-hub(?:\?|$)/,
  /^\/api\/v1\/v2\/admin\/exams\//,
  /^\/api\/v1\/v2\/admin\/banks\//,
  /* 管理员端创建账号（混合包在线时写服务端；离线时回退本地离线引擎） */
  /^\/api\/v1\/v2\/admin\/accounts(?:\/|$|\?)/,
  /^\/api\/v1\/v2\/admin\/account-options(?:\?|$)/,
  /* 反馈问题：学生/教师提交反馈与管理员端『反馈问题』收件箱（混合包优先走在线同步，失败回退本地离线存储） */
  /^\/api\/v1\/v2\/feedback(?:\/|$|\?)/,
  /^\/api\/v1\/v2\/admin\/feedback(?:\/|$|\?)/
];

function isSyncDataPath(path: string): boolean {
  return SYNC_DATA_RES.some((re) => re.test(path));
}

/**
 * 离线演示包（混合 APK）会话持久化键：
 * 离线登录不依赖服务端刷新令牌，仅靠内存 sessionStorage 会在「退后台/杀进程后重新打开」时丢失，
 * 因此离线模式把访问令牌与用户信息同时落到 localStorage，重新进入 App 可直接恢复上次登录账号。
 * 退出登录或会话失效时一并清除（见 clearSession）。
 */
const OFFLINE_ACCESS_KEY = 'yj_offline_access';
const OFFLINE_USER_KEY = 'yj_offline_user';

function offlineRead(key: string): string {
  if (!config.offlineDemo) return '';
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function offlineWrite(key: string, value: string) {
  if (!config.offlineDemo) return;
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 存储空间不足等异常不阻断登录 */
  }
}

function offlineRemove(key: string) {
  if (!config.offlineDemo) return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function getAccess(): string {
  return sessionStorage.getItem(ACCESS_KEY) || offlineRead(OFFLINE_ACCESS_KEY) || '';
}

export function setAccess(access: string) {
  sessionStorage.setItem(ACCESS_KEY, access);
  offlineWrite(OFFLINE_ACCESS_KEY, access);
}

export function getStoredUser<T = unknown>(): T | null {
  try {
    const raw = sessionStorage.getItem(USER_KEY) || offlineRead(OFFLINE_USER_KEY);
    return JSON.parse(raw || 'null');
  } catch {
    return null;
  }
}

export function setStoredUser(u: unknown) {
  const raw = JSON.stringify(u);
  sessionStorage.setItem(USER_KEY, raw);
  offlineWrite(OFFLINE_USER_KEY, raw);
}

export function clearSession() {
  sessionStorage.removeItem(ACCESS_KEY);
  sessionStorage.removeItem(USER_KEY);
  offlineRemove(OFFLINE_ACCESS_KEY);
  offlineRemove(OFFLINE_USER_KEY);
  /* 壳形态：本地会话失效时一并清掉原生安全存储里的刷新令牌（Web 形态为空操作） */
  if (config.shell) void clearRefreshToken();
  /* 混合 AI 通道令牌随会话一并清理（未启用时为删除空键，无副作用） */
  void clearAiSession();
}

export class ApiError extends Error {
  code: string;
  requestId: string;

  constructor(code: string, msg: string, requestId: string) {
    super(msg);
    this.name = 'ApiError';
    this.code = code;
    this.requestId = requestId;
  }
}

let refreshing: Promise<boolean> | null = null;

/**
 * 续期：换新的访问令牌（§7.4 Refresh Token）。
 * - Web 形态：凭 httpOnly Cookie（浏览器自动携带，前端不参与传递）；
 * - 壳形态（P1-04）：页面 origin 与 API 不同站，Cookie 不发送；改为从原生安全存储取 refreshToken 放请求体，
 *   响应体返回轮换后的新 refreshToken 并写回存储（服务端做旧令牌立即失效 + 复用吊销，见 server.js）。
 * 单飞执行，并发请求只触发一次轮换。
 */
export async function refreshSession(): Promise<boolean> {
  /* 离线演示模式：不访问网络，登录态由离线引擎的本地令牌维持 */
  if (config.offlineDemo) return false;
  if (!refreshing) {
    refreshing = (async () => {
      try {
        const shell = config.shell;
        let body = '{}';
        if (shell) {
          const rt = await readRefreshToken();
          if (!rt) return false;
          body = JSON.stringify({ refreshToken: rt });
        }
        const res = await fetch(`${BASE}/api/v1/sso/refresh`, {
          method: 'POST',
          headers: clientHeaders({ 'Content-Type': 'application/json' }),
          credentials: clientCredentials(),
          body
        });
        const j = (await res.json()) as ApiEnvelope<{ accessToken: string; refreshToken?: string }>;
        if (j.code === 'OK' && j.data?.accessToken) {
          setAccess(j.data.accessToken);
          if (shell && j.data.refreshToken) await writeRefreshToken(String(j.data.refreshToken));
          return true;
        }
        /* 刷新凭证已失效（过期 / 被吊销 / 复用被拦）：清掉本地残留，由调用方回登录页重新认证 */
        if (shell) await clearRefreshToken();
        return false;
      } catch {
        return false;
      } finally {
        refreshing = null;
      }
    })();
  }
  return refreshing;
}

/** 回统一登录页，保留当前地址便于登录后返回（§7.2） */
function toLogin() {
  clearSession();
  const redirect = encodeURIComponent(window.location.pathname + window.location.search);
  window.location.href = appPath(`/login?redirect=${redirect}`);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  /** 静默模式：业务错误不弹全局提示，由调用方自行兜底（用于兼容回退探测等场景） */
  silent?: boolean;
  /** 页面卸载 / 切后台时仍尽量送达（如退出刷题页前保存进度快照） */
  keepalive?: boolean;
}

/**
 * 业务请求入口。默认泛型为 any 以兼容历史页面，调用方可显式指定类型（如 api<PageResult<Exam>>）。
 * 响应信封本身的解析与错误处理在下方统一完成。
 */
export async function api<T = any>(path: string, opts: RequestOptions = {}): Promise<T> {
  /* 离线演示模式：全部接口由本地离线引擎（内置题库/答卷/成绩/教师数据）响应，不发起任何网络请求 */
  if (config.offlineDemo) {
    /* 混合模式（离线数据 + 在线 AI）：AI 写操作确认卡片走在线通道，失败直接抛出由卡片展示 */
    if (aiReady && AI_ACTION_RE.test(path)) {
      try {
        return (await aiRequest(path, { method: opts.method || 'POST', body: opts.body })) as T;
      } catch (err: any) {
        console.warn('[ai] 在线 AI 写操作失败', { path, code: err?.code || '', message: err?.message || '' });
        throw new ApiError(err?.code || 'AI_ACTION_FAILED', err?.message || '在线 AI 操作失败，请重试', '-');
      }
    }
    /* 在线数据同步：学生答题/刷题与教师/管理员学情、发布、通知等优先走在线 BFF，失败自动回退本地离线数据 */
    if (aiReady && config.dataSync && isSyncDataPath(path)) {
      try {
        /* 混合包在线令牌来自后台服务账号/本人账号：附带离线登录用户真实身份，
           服务端对指定账号（如 ai_tutor）据此按真实角色放行管理员发布与同步接口 */
        return (await aiRequest(path, {
          method: opts.method || 'GET',
          body: opts.body,
          headers: hybridActorHeaders(),
          keepalive: opts.keepalive
        })) as T;
      } catch (err: any) {
        /* 答卷已交卷/已过截止时间属明确的业务锁定，不能回退离线引擎继续作答，直接抛出由页面锁定 */
        if (/^\/api\/v1\/attempts\//.test(path) && (err?.code === 'DEADLINE_EXCEEDED' || err?.code === 'CONFLICT')) {
          throw new ApiError(String(err.code), err?.message || '答卷已提交或已超过考试截止时间，无法继续作答', '-');
        }
        /*
         * 管理员创建账号（方案 A）：账号统一落服务端，在线失败严禁静默降级到本地离线库，
         * 否则管理员会误以为已开户、实际服务端没有该账号，学员在其它设备 / 网页端仍无法登录。
         * 服务端业务校验失败（重名、密码策略等）原样展示原因；网络 / 鉴权失败给出明确提示。
         */
        const isAdminAccountCreate =
          (opts.method || 'GET').toUpperCase() === 'POST' && /^\/api\/v1\/v2\/admin\/accounts(?:\?|$)/.test(path);
        if (isAdminAccountCreate) {
          const code = String(err?.code || '');
          const biz = ['VALIDATION_ERROR', 'CONFLICT', 'FORBIDDEN', 'NOT_FOUND', 'TOO_MANY_REQUESTS', 'BAD_REQUEST'];
          if (biz.includes(code)) throw new ApiError(code, String(err?.message || '账号创建失败，请稍后重试'), '-');
          throw new ApiError('ACCOUNT_CREATE_UNREACHABLE', '无法连接服务器，账号未创建，请检查网络后重试', '-');
        }
        const raw = String(err?.message || '').trim().slice(0, 160);
        console.warn('[data-sync] 在线数据接口不可用，回退离线本地数据', {
          path,
          method: opts.method || 'GET',
          code: err?.code || '',
          message: raw
        });
        /* 在线失败时继续走下方离线引擎兜底，保证断网仍可演示 */
      }
    }
    try {
      return (await offlineApi(path, opts)) as T;
    } catch (err: any) {
      const msg = err?.message || '操作失败';
      message.error(msg);
      throw new ApiError('OFFLINE_ERR', msg, 'offline');
    }
  }
  const send = async (): Promise<ApiEnvelope<T>> => {
    const headers: Record<string, string> = clientHeaders({ 'Content-Type': 'application/json' });
    if (getAccess()) headers.Authorization = `Bearer ${getAccess()}`;
    const res = await fetch(BASE + path, {
      method: opts.method || 'GET',
      headers,
      credentials: clientCredentials(),
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      keepalive: !!opts.keepalive
    });
    return (await res.json()) as ApiEnvelope<T>;
  };

  let body = await send();

  // §7.4：Token 过期或本地无令牌（规范回调链路下首次进入）→ 凭续期凭证换新后重试一次
  if ((body.code as ApiErrorCode) === 'AUTH_TOKEN_EXPIRED' || (body.code as ApiErrorCode) === 'AUTH_REQUIRED') {
    const done = await refreshSession();
    if (done) body = await send();
  }

  if (body.code === 'OK') {
    /* 壳形态：登录 / SSO 换票响应体里的 refreshToken 在统一出口落原生安全存储，调用方无需感知 */
    if (config.shell && body.data && (body.data as any).refreshToken) {
      await writeRefreshToken(String((body.data as any).refreshToken));
    }
    return body.data;
  }

  if (body.code === 'AUTH_TOKEN_EXPIRED' || body.code === 'AUTH_REQUIRED') {
    clearSession();
    message.warning('登录状态已失效，请重新通过认证中心登录');
    setTimeout(toLogin, 600);
    throw new ApiError(body.code, body.message, body.requestId);
  }

  if (!opts.silent) message.error(`${body.message || '请求失败'}（requestId: ${body.requestId || '-'}）`);
  throw new ApiError(body.code || 'INTERNAL_ERROR', body.message || '请求失败', body.requestId || '-');
}

/**
 * 防作弊事件即时上报（答题页切屏监测专用）。
 * 与普通 api() 的区别：不弹出全局错误提示、支持 keepalive（页面卸载/刷新时仍可送达），失败由调用方写离线队列重试。
 */
export async function postProctorEvents(
  attemptId: string,
  events: unknown[],
  opts: { keepalive?: boolean; answers?: Record<string, any> } = {}
): Promise<any> {
  /* 离开类事件携带答案快照：服务端自动交卷时保留最新已答内容（仅本人、作答中生效） */
  const payload: Record<string, unknown> = { events };
  if (opts.answers && typeof opts.answers === 'object') payload.answers = opts.answers;
  if (config.offlineDemo) {
    /* 混合包（离线数据 + 在线同步）：防作弊事件（切屏 / 小窗）先走在线 BFF，服务端据此判定警告/自动交卷并通知教师与管理员；
       在线不可用时静默降级为本地离线模式，不阻塞作答 */
    if (aiReady && config.dataSync) {
      try {
        return await aiRequest(`/api/v1/attempts/${attemptId}/events`, { method: 'POST', body: payload });
      } catch (err: any) {
        console.warn('[proctor] 在线防作弊事件上报失败，已降级离线', { attemptId, message: String(err?.message || '').slice(0, 120) });
      }
    }
    return { ok: true, offline: true };
  }
  const send = async (): Promise<ApiEnvelope<any>> => {
    const headers: Record<string, string> = clientHeaders({ 'Content-Type': 'application/json' });
    if (getAccess()) headers.Authorization = `Bearer ${getAccess()}`;
    const res = await fetch(`${BASE}/api/v1/attempts/${attemptId}/events`, {
      method: 'POST',
      headers,
      credentials: clientCredentials(),
      body: JSON.stringify(payload),
      keepalive: !!opts.keepalive
    });
    return (await res.json()) as ApiEnvelope<any>;
  };
  let body = await send();
  if ((body.code as ApiErrorCode) === 'AUTH_TOKEN_EXPIRED' || (body.code as ApiErrorCode) === 'AUTH_REQUIRED') {
    const done = await refreshSession();
    if (done) body = await send();
  }
  if (body.code === 'OK') return body.data;
  throw new ApiError(body.code || 'PROCTOR_EVENT_FAILED', body.message || '防作弊事件上报失败', body.requestId || '-');
}

/**
 * 异常作答监测事件上报（答题页埋点采集专用，支持单条/批量打包）。
 * 与普通 api() 的区别：不弹全局提示、支持 keepalive（交卷/页面卸载前仍可送达），失败由调用方写入离线队列重试。
 */
export async function postAnswerMonitorEvents(
  attemptId: string,
  events: unknown[],
  opts: { keepalive?: boolean; batchId?: string; channel?: string } = {}
): Promise<any> {
  if (config.offlineDemo) return { ok: true, offline: true, accepted: events.length };
  const payload: Record<string, unknown> = { events };
  if (opts.batchId) payload.batchId = opts.batchId;
  if (opts.channel) payload.channel = opts.channel;
  const send = async (): Promise<ApiEnvelope<any>> => {
    const headers: Record<string, string> = clientHeaders({ 'Content-Type': 'application/json' });
    if (getAccess()) headers.Authorization = `Bearer ${getAccess()}`;
    const res = await fetch(`${BASE}/api/v1/attempts/${attemptId}/answer-events`, {
      method: 'POST',
      headers,
      credentials: clientCredentials(),
      body: JSON.stringify(payload),
      keepalive: !!opts.keepalive
    });
    return (await res.json()) as ApiEnvelope<any>;
  };
  let body = await send();
  if ((body.code as ApiErrorCode) === 'AUTH_TOKEN_EXPIRED' || (body.code as ApiErrorCode) === 'AUTH_REQUIRED') {
    const done = await refreshSession();
    if (done) body = await send();
  }
  if (body.code === 'OK') return body.data;
  throw new ApiError(body.code || 'ANSWER_MONITOR_EVENT_FAILED', body.message || '异常作答事件上报失败', body.requestId || '-');
}

export type StreamEventHandler = (event: string, data: any) => void;

/**
 * 流式接口（SSE）：POST + JSON body，响应为 text/event-stream。
 * - 复用现有会话：携带 Bearer 访问令牌；AUTH_REQUIRED / AUTH_TOKEN_EXPIRED 时 refreshSession 续期并重试一次
 * - 评分、AI 分析报告只由服务端生成，客户端不再保留离线判分或本地规则降级
 * - 事件块以空行分隔：event: <name> / data: <json>
 */
/**
 * 本地规则生成（离线模式 / 在线 AI 失败降级共用）。
 * reason 为空时沿用原有「离线演示模式」文案；在线降级时传入明确原因并由 meta 事件带给界面提示。
 */
async function runOfflineAi(
  path: string,
  body: unknown,
  onEvent: StreamEventHandler,
  reason = ''
): Promise<void> {
  try {
    let payload: any = body;
    let note = reason;
    /* 在线学员 ID 与离线演示名单不同：降级到本地规则时若该学员不在离线名单，去掉学员筛选按全班回答 */
    if (payload && typeof payload === 'object' && payload.studentId) {
      try {
        const list: any = await offlineApi('/api/v1/v2/teacher/members');
        const items: any[] = Array.isArray(list?.items) ? list.items : [];
        if (items.length && !items.some((m) => m.userId === payload.studentId)) {
          payload = { ...payload, studentId: undefined };
          const extra = '原学员筛选不适用于离线数据，本次按全班回答';
          note = note ? `${note}（${extra}）` : extra;
        }
      } catch {
        /* 名单读取失败则保持原参数 */
      }
    }
    const result: any = (await offlineApi(path, { method: 'POST', body: payload })) || {};
    const reasonText = note || result.fallbackReason || '离线演示模式：本地规则生成';
    if (reason || config.offlineDemo) console.warn('[ai] 使用本地规则生成报告', { path, reason: reasonText });
    onEvent('meta', {
      fallback: true,
      source: 'offline',
      fallbackReason: reasonText
    });
    onEvent('final', result);
  } catch (err: any) {
    console.error('[ai] 本地规则生成失败', { path, message: err?.message || String(err) });
    onEvent('error', { message: err?.message || '离线 AI 助手生成失败' });
    throw new ApiError('OFFLINE_ERR', err?.message || '离线 AI 助手生成失败', 'offline');
  }
}

export async function streamApi(
  path: string,
  body: unknown,
  onEvent: StreamEventHandler,
  signal?: AbortSignal
): Promise<void> {
  /* 离线演示模式：默认由本地规则引擎生成报告；混合包优先尝试在线 AI，失败自动降级 */
  if (config.offlineDemo) {
    if (aiReady && AI_STREAM_PATHS.has(path)) {
      try {
        await aiStream(path, body, onEvent, signal);
        return;
      } catch (err: any) {
        if (err?.name === 'AbortError') throw err;
        const raw = String(err?.message || '').trim().slice(0, 160);
        console.warn('[ai] 在线 AI 调用失败，降级为本地规则（基础模式）', {
          path,
          code: err?.code || '',
          message: raw
        });
        await runOfflineAi(path, body, onEvent, `在线 AI 暂不可用${raw ? `（${raw}）` : ''}，已切换基础模式`);
        return;
      }
    }
    await runOfflineAi(path, body, onEvent);
    return;
  }
  const isEventStream = (r: Response) => String(r.headers.get('content-type') || '').includes('text/event-stream');

  const doFetch = () => {
    const headers: Record<string, string> = clientHeaders({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream'
    });
    if (getAccess()) headers.Authorization = `Bearer ${getAccess()}`;
    return fetch(BASE + path, {
      method: 'POST',
      headers,
      credentials: clientCredentials(),
      body: JSON.stringify(body),
      signal
    });
  };

  const readEnvelope = async (resp: Response): Promise<ApiEnvelope<any> | null> => {
    try {
      return (await resp.json()) as ApiEnvelope<any>;
    } catch {
      return null;
    }
  };

  let res = await doFetch();
  if (!isEventStream(res)) {
    let env = await readEnvelope(res);
    if (env && (env.code === 'AUTH_TOKEN_EXPIRED' || env.code === 'AUTH_REQUIRED')) {
      const done = await refreshSession();
      if (!done) {
        clearSession();
        message.warning('登录状态已失效，请重新通过认证中心登录');
        setTimeout(toLogin, 600);
        throw new ApiError(env.code, env.message || '登录状态已失效', env.requestId || '-');
      }
      res = await doFetch();
      if (!isEventStream(res)) {
        env = await readEnvelope(res);
        if (env && env.code === 'OK') {
          onEvent('final', env.data);
          return;
        }
        const code = env?.code || 'STREAM_ERROR';
        message.error(`${env?.message || 'AI 助手请求失败'}（requestId: ${env?.requestId || '-'}）`);
        throw new ApiError(code, env?.message || 'AI 助手请求失败', env?.requestId || '-');
      }
    } else if (env && env.code === 'OK') {
      // 服务端选择以普通 JSON 返回（如降级/兼容场景）
      onEvent('final', env.data);
      return;
    } else {
      const code = env?.code || `HTTP_${res.status}`;
      message.error(`${env?.message || 'AI 助手请求失败'}（requestId: ${env?.requestId || '-'}）`);
      throw new ApiError(code, env?.message || 'AI 助手请求失败', env?.requestId || '-');
    }
  }
  if (!res.body) throw new ApiError('STREAM_ERROR', '当前浏览器不支持流式响应', '-');
  await consumeSse(res, onEvent);
}

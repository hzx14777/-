/**
 * 混合模式「在线 AI 通道」（离线数据 + 在线 AI）
 *
 * 与主会话完全隔离的一套令牌：
 * - AI 访问令牌只放 sessionStorage（yj_ai_access）；
 * - AI 刷新令牌经原生桥存入安全存储（yj.ai_refresh_token），与主会话 yj.refresh_token 分开；
 * - 离线模式（VITE_OFFLINE_DEMO=true）下默认启用，AI 服务地址取 VITE_AI_BASE_URL（缺省 VITE_API_BASE_URL）；
 *   Web / 本机联调允许同源 /yjapi 或本机 HTTP，App 壳仍只允许 HTTPS 绝对地址。
 *
 * 所有方法只负责在线通道本身：网络 / 鉴权失败记录最近一次失败原因并写控制台日志（不含令牌/口令），
 * 然后抛错，由 request.ts 决定自动回退本地规则，并把原因展示给教师。
 */
import { aiReady, config } from '../env';
import { getPlatform, secureGet, secureRemove, secureSet } from '../native/bridge';
import { consumeSse, type SseEventHandler } from './sse';
import { offlineCurrentRole } from 'virtual:offline-bridge';

const AI_ACCESS_KEY = 'yj_ai_access';
export const AI_REFRESH_TOKEN_KEY = 'yj.ai_refresh_token';
const AUTH_CODES = ['AUTH_REQUIRED', 'AUTH_TOKEN_EXPIRED'];

export class AiChannelError extends Error {
  code: string;
  constructor(code: string, msg: string) {
    super(msg);
    this.name = 'AiChannelError';
    this.code = code;
  }
}

/** 最近一次在线 AI 通道失败原因（仅内存，用于界面失败提示；不包含任何凭据） */
let lastAiError: { code: string; message: string } | null = null;

export function getLastAiError(): { code: string; message: string } | null {
  return lastAiError;
}

function warnAi(code: string, message: string, detail = '') {
  /* 只记录错误码 / 地址 / 简短原因，绝不打印 Authorization、刷新令牌或账号口令 */
  const extra = detail ? ` detail=${String(detail).slice(0, 180)}` : '';
  console.warn(`[ai-channel] ${code} endpoint=${config.aiBaseUrl || '(空)'} message=${message}${extra}`);
}

function setAiError(code: string, message: string, detail = ''): AiChannelError {
  lastAiError = { code, message };
  warnAi(code, message, detail);
  return new AiChannelError(code, message);
}

function clearAiError() {
  lastAiError = null;
}

/** App 壳页面 origin 与 API 不同站，刷新令牌走请求体；Web 同源形态改为自动携带 httpOnly Cookie */
function aiCredentials(): RequestCredentials {
  return config.shell ? 'omit' : 'same-origin';
}

function aiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return config.shell ? { ...extra, 'X-Client-Platform': getPlatform() } : { ...extra };
}

export function getAiAccess(): string {
  try {
    return sessionStorage.getItem(AI_ACCESS_KEY) || '';
  } catch {
    return '';
  }
}

export function setAiAccess(token: string) {
  try {
    if (token) sessionStorage.setItem(AI_ACCESS_KEY, token);
    else sessionStorage.removeItem(AI_ACCESS_KEY);
  } catch {
    /* ignore */
  }
}

async function readAiRefresh(): Promise<string> {
  try {
    return (await secureGet(AI_REFRESH_TOKEN_KEY)) || '';
  } catch {
    return '';
  }
}

async function writeAiRefresh(token: string) {
  if (!token) return;
  try {
    await secureSet(AI_REFRESH_TOKEN_KEY, token);
  } catch {
    /* 安全存储不可用时只保留内存访问令牌（本次会话可用，过期后自动降级） */
  }
}

export async function clearAiSession(): Promise<void> {
  setAiAccess('');
  lastAiError = null;
  try {
    await secureRemove(AI_REFRESH_TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

/** 鉴权失败时优先回传最近一次登录失败的真实原因（如无法连接 / 账号口令不匹配） */
function authFailedError(): AiChannelError {
  if (lastAiError && lastAiError.code !== 'AI_AUTH_FAILED') {
    warnAi('AI_AUTH_FAILED', `鉴权失败，沿用最近一次在线 AI 登录失败原因：${lastAiError.message}`);
    return new AiChannelError(lastAiError.code, lastAiError.message);
  }
  return setAiError('AI_AUTH_FAILED', '在线 AI 登录状态已失效，请重新登录教师账号');
}

/**
 * 后台静默登录在线 AI 账号：只落 AI 自己的令牌，不影响离线会话。
 * 账号不存在 / 密码不一致 / 网络不可达时返回 false（调用方保持离线登录成功，AI 自动降级基础模式）。
 */
export async function aiLogin(account: string, password: string, redirect = '/hall'): Promise<boolean> {
  if (!aiReady) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`${config.aiBaseUrl}/api/v1/auth/password/login`, {
      method: 'POST',
      headers: aiHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      credentials: aiCredentials(),
      body: JSON.stringify({ account, password, redirect }),
      signal: ctrl.signal
    });
    const j: any = await res.json().catch(() => null);
    if (!j || j.code !== 'OK' || !j.data?.accessToken) {
      const code = String(j?.code || `HTTP_${res.status}`);
      const base = j?.message ? `在线 AI 登录失败：${j.message}` : `在线 AI 登录失败（HTTP ${res.status}）`;
      lastAiError = { code, message: base };
      warnAi(code, base, `status=${res.status}`);
      return false;
    }
    setAiAccess(String(j.data.accessToken));
    if (j.data.refreshToken) await writeAiRefresh(String(j.data.refreshToken));
    clearAiError();
    console.info(`[ai-channel] 在线 AI 登录成功 endpoint=${config.aiBaseUrl}`);
    return true;
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    const code = aborted ? 'AI_TIMEOUT' : 'AI_NETWORK_ERROR';
    const msg = aborted
      ? `在线 AI 登录超时（${config.aiBaseUrl}）`
      : `无法连接在线 AI 服务（${config.aiBaseUrl}）`;
    lastAiError = { code, message: msg };
    warnAi(code, msg, err?.message || String(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let aiLoginTask: Promise<boolean> | null = null;

/**
 * 混合包内测服务身份：离线登录的教师/管理员会话使用专用服务账号（teacher 只读权限）换取在线令牌，
 * 不再依赖教师个人口令（个人口令已按安全加固改为独立强口令，离线演示口令无法再登录在线）。
 * 学生会话仍使用本人账号口令，不影响学生数据同步身份。
 */
function serviceIdentity(): { account: string; password: string } | null {
  if (!config.offlineDemo) return null;
  const account = String(config.aiServiceAccount || '').trim();
  const password = String(config.aiServicePassword || '');
  if (!account || !password) return null;
  const role = offlineCurrentRole();
  return role === 'teacher' || role === 'admin' ? { account, password } : null;
}

function runAiLogin(account: string, password: string, redirect = '/hall'): Promise<boolean> {
  if (!aiLoginTask) {
    aiLoginTask = aiLogin(account, password, redirect).finally(() => {
      aiLoginTask = null;
    });
  }
  return aiLoginTask;
}

/**
 * 后台静默登录（不阻塞离线登录页）：
 * 登录页调用后立即跳转；AI 页面若在此之前发请求，会先等待这次登录完成（最多 4s），
 * 断网 / 失败时立即回落到基础模式。
 * 教师/管理员会话在配置了服务账号时自动改用服务账号凭据。
 */
export function startAiLogin(account: string, password: string, redirect = '/hall'): Promise<boolean> {
  if (!aiReady) return Promise.resolve(false);
  const svc = serviceIdentity();
  return runAiLogin(svc ? svc.account : account, svc ? svc.password : password, redirect);
}

/**
 * 服务身份补票：页面刷新/旧会话没有在线令牌、或续期失败时，用服务账号重新静默登录一次。
 * 非服务身份（学生）或未配置服务账号时返回 false，沿用原有回退逻辑。
 */
export async function ensureServiceLogin(redirect = '/hall'): Promise<boolean> {
  if (!aiReady) return false;
  const svc = serviceIdentity();
  if (!svc) return false;
  return runAiLogin(svc.account, svc.password, redirect);
}

async function waitPendingAiLogin(): Promise<void> {
  if (!getAiAccess() && aiLoginTask) {
    try {
      await aiLoginTask;
    } catch {
      /* ignore */
    }
  }
}

let aiRefreshing: Promise<boolean> | null = null;

/** 单飞续期：用原生安全存储里的 AI 刷新令牌换新访问令牌；仅明确鉴权失效时清本地令牌 */
export async function aiRefresh(): Promise<boolean> {
  if (!aiReady) return false;
  if (!aiRefreshing) {
    aiRefreshing = (async () => {
      try {
        const rt = await readAiRefresh();
        if (!rt) return false;
        const res = await fetch(`${config.aiBaseUrl}/api/v1/sso/refresh`, {
          method: 'POST',
          headers: aiHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
          credentials: aiCredentials(),
          body: JSON.stringify({ refreshToken: rt })
        });
        const j: any = await res.json().catch(() => null);
        if (j && j.code === 'OK' && j.data?.accessToken) {
          setAiAccess(String(j.data.accessToken));
          if (j.data.refreshToken) await writeAiRefresh(String(j.data.refreshToken));
          clearAiError();
          return true;
        }
        if (j && (AUTH_CODES.includes(j.code) || j.code === 'AUTH_REFRESH_INVALID')) {
          await clearAiSession();
        }
        return false;
      } catch (err: any) {
        /* 网络异常不清令牌，下次还能继续尝试续期；仅记录诊断日志 */
        warnAi('AI_REFRESH_FAILED', '在线 AI 令牌续期失败，将尝试重新调用', err?.message || String(err));
        return false;
      } finally {
        aiRefreshing = null;
      }
    })();
  }
  return aiRefreshing;
}

interface AiFetchOpts {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  keepalive?: boolean;
}

function aiRawFetch(path: string, opts: AiFetchOpts = {}): Promise<Response> {
  const headers = aiHeaders({ 'Content-Type': 'application/json', ...(opts.headers || {}) });
  const access = getAiAccess();
  if (access) headers.Authorization = `Bearer ${access}`;
  return fetch(`${config.aiBaseUrl}${path}`, {
    method: opts.method || 'GET',
    headers,
    credentials: aiCredentials(),
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
    keepalive: !!opts.keepalive
  });
}

function assertReady() {
  if (!aiReady) throw new AiChannelError('AI_NOT_CONFIGURED', '当前安装包未配置在线 AI 地址');
}

async function readEnvelope(resp: Response): Promise<any | null> {
  try {
    return await resp.json();
  } catch {
    return null;
  }
}

/** 在线 AI 普通 JSON 请求（自动附带 AI 令牌，AUTH 失效时续期重试一次） */
export async function aiRequest<T = any>(path: string, opts: AiFetchOpts = {}): Promise<T> {
  assertReady();
  await waitPendingAiLogin();
  if (!getAiAccess()) await ensureServiceLogin();
  const doFetch = () => aiRawFetch(path, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } });
  let res: Response;
  try {
    res = await doFetch();
  } catch (err: any) {
    throw setAiError('AI_NETWORK_ERROR', `无法连接在线 AI 服务（${config.aiBaseUrl}）`, err?.message || String(err));
  }
  let env = await readEnvelope(res);
  if (env && AUTH_CODES.includes(env.code)) {
    let reloginOk = await aiRefresh();
    if (!reloginOk) reloginOk = await ensureServiceLogin();
    if (!reloginOk) throw authFailedError();
    try {
      res = await doFetch();
    } catch (err: any) {
      throw setAiError('AI_NETWORK_ERROR', `无法连接在线 AI 服务（${config.aiBaseUrl}）`, err?.message || String(err));
    }
    env = await readEnvelope(res);
  }
  if (env && env.code === 'OK') {
    clearAiError();
    return env.data as T;
  }
  if (env && AUTH_CODES.includes(env.code)) throw authFailedError();
  if (env?.code) throw setAiError(String(env.code), String(env.message || '在线 AI 请求失败'));
  throw setAiError(`HTTP_${res.status}`, `在线 AI 服务暂不可用（HTTP ${res.status}）`);
}

/** 在线 AI 学员列表（返回 items 数组；在线 userId 与 AI 工具使用的身份一致） */
export async function aiMembers(): Promise<any[]> {
  const r = await aiRequest<{ items?: any[] }>('/api/v1/v2/teacher/members');
  return Array.isArray(r?.items) ? r.items : [];
}

/**
 * 在线 AI 流式请求（SSE）。
 * - 成功：转发服务端事件，meta 事件补 source: 'online'；
 * - 失败：抛出 AiChannelError（调用方捕获后走本地规则降级）；外部 signal 中止时抛出 AbortError 不降级。
 */
export async function aiStream(
  path: string,
  body: unknown,
  onEvent: SseEventHandler,
  signal?: AbortSignal
): Promise<void> {
  assertReady();
  await waitPendingAiLogin();
  if (!getAiAccess()) await ensureServiceLogin();
  const isSse = (r: Response) => String(r.headers.get('content-type') || '').includes('text/event-stream');
  const doFetch = () =>
    aiRawFetch(path, { method: 'POST', body, headers: { Accept: 'text/event-stream' }, signal });

  const forward = (ev: string, data: any) => {
    if (ev === 'meta' && data && typeof data === 'object') {
      onEvent(ev, { ...data, source: data.source || 'online' });
    } else {
      onEvent(ev, data);
    }
  };

  let res: Response;
  try {
    res = await doFetch();
  } catch (err: any) {
    if (signal?.aborted) throw err;
    throw setAiError('AI_NETWORK_ERROR', `无法连接在线 AI 服务（${config.aiBaseUrl}）`, err?.message || String(err));
  }
  if (!isSse(res)) {
    let env = await readEnvelope(res);
    if (env && AUTH_CODES.includes(env.code)) {
      let reloginOk = await aiRefresh();
      if (!reloginOk) reloginOk = await ensureServiceLogin();
      if (!reloginOk) throw authFailedError();
      try {
        res = await doFetch();
      } catch (err: any) {
        if (signal?.aborted) throw err;
        throw setAiError('AI_NETWORK_ERROR', `无法连接在线 AI 服务（${config.aiBaseUrl}）`, err?.message || String(err));
      }
      if (!isSse(res)) env = await readEnvelope(res);
      else env = null;
    }
    if (res && !isSse(res)) {
      if (env && env.code === 'OK') {
        clearAiError();
        const result = env.data && typeof env.data === 'object' ? { ...env.data, source: 'online' } : env.data;
        if (result && typeof result === 'object' && (result as any).fallback) {
          onEvent('meta', {
            fallback: true,
            source: 'online',
            fallbackReason: (result as any).fallbackReason || '服务端模型未就绪，已使用规则版',
            fallbackReasonText: (result as any).fallbackReasonText || ''
          });
        }
        onEvent('final', result);
        return;
      }
      if (env && AUTH_CODES.includes(env.code)) throw authFailedError();
      if (env?.code) throw setAiError(String(env.code), String(env.message || '在线 AI 请求失败'));
      throw setAiError(`HTTP_${res.status}`, `在线 AI 服务暂不可用（HTTP ${res.status}）`);
    }
  }
  if (!res.body) throw setAiError('STREAM_UNSUPPORTED', '当前环境不支持流式响应');
  try {
    await consumeSse(res, forward);
    clearAiError();
  } catch (err: any) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    throw setAiError('AI_STREAM_ERROR', `在线 AI 流式响应中断：${String(err?.message || err).slice(0, 80)}`);
  }
}

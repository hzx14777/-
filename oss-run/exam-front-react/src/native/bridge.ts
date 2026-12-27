/**
 * 原生薄桥契约 v1（P1-05）
 *
 * 目的：让同一份 H5 在 Android / iOS（Capacitor）与鸿蒙（ArkWeb）壳里调用同一组最小原生能力，
 * 业务代码只 import 这里，不直接触碰 Capacitor 或 window.YjNative。
 *
 * 契约（window.YjNative / Capacitor 插件同名 YjNative）：
 *   info()                     → { platform, versionName, buildCode }
 *   secureGet(key)             → string           （原生安全存储：Keychain / Keystore / 鸿蒙 asset）
 *   secureSet(key, value)      → boolean
 *   secureRemove(key)          → boolean
 *   openExternal(url)          → boolean          （仅 http/https，用系统浏览器打开）
 *   exit()                     → void             （退出应用）
 *   startExamGuard()           → { ok, accessibility }   （答题页开启防小窗守护）
 *   stopExamGuard()            → { ok }                  （离开答题页 / 交卷后关闭）
 *   examGuardStatus()          → { supported, active, accessibility, appMultiWindow }
 *   openAccessibilitySettings() → { ok }                 （跳系统无障碍设置开启「防小窗守护」）
 *   事件（原生 → JS）：
 *     visibility { visible: boolean }   前后台切换（App 切后台计为切屏，见 utils/proctor.ts）
 *     examGuard  { type, source?, packageName?, closed?, detail?, accessibility? }
 *                type: overlay（检测到悬浮小窗，closed 表示是否已自动关闭）| window_blur / window_focus（失焦兜底）|
 *                      multi_window / multi_window_end（本应用分屏/自由小窗/画中画）| guard_state（无障碍开启状态变化）
 *     back       { canGoBack: boolean } 返回键 / 返回手势
 *     openUrl    { url: string }        深度链接回跳（P1-10：系统浏览器授权后回 App，见 native/deepLink.ts）
 *     · Capacitor 端：插件 addListener('visibility' | 'back' | 'openUrl', …)（notifyListeners）
 *     · 鸿蒙端：原生经 runJavaScript 调 window.__YjNativeEmit(event, payload)（openUrl 的 payload 可为字符串或 { url }）
 *
 * 适配顺序：Web（no-op）→ Capacitor 原生（registerPlugin('YjNative')）→ 鸿蒙注入（window.YjNative）。
 * 原生插件在 P2（Android）/ P3（iOS）/ P4（鸿蒙）实现；P1 阶段 Web 构建完全 no-op，壳内其余能力按 UA 兜底平台值。
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { config } from '../env';

export type NativePlatform = 'web' | 'android' | 'ios' | 'harmony';

export interface YjNativeInfo {
  platform: NativePlatform;
  versionName: string;
  buildCode: number;
}

export type VisibilityHandler = (visible: boolean) => void;
/** 返回 true 表示 Web 已消费该次返回键（原生不再执行默认行为） */
export type BackHandler = (info: { canGoBack: boolean }) => boolean | void;
/** 深度链接回跳（P1-10）：参数为原生收到的原始 URL，由调用方解析成站内路由 */
export type OpenUrlHandler = (url: string) => void;

/** 考试防作弊 · 防小窗守护状态 */
export interface ExamGuardStatus {
  supported: boolean;
  active: boolean;
  /** 系统「防小窗守护」无障碍服务是否已开启（开启后可自动关闭小窗） */
  accessibility: boolean;
  /** 本应用当前是否处于分屏 / 自由小窗 / 画中画 */
  appMultiWindow: boolean;
}

/** 原生 → JS 的防小窗事件（Web / 鸿蒙端不会收到） */
export interface ExamGuardEvent {
  type: 'overlay' | 'window_blur' | 'window_focus' | 'multi_window' | 'multi_window_end' | 'guard_state';
  source?: string;
  packageName?: string;
  closed?: boolean;
  detail?: string;
  accessibility?: boolean;
}

export type ExamGuardHandler = (ev: ExamGuardEvent) => void;

/** 鸿蒙 ArkWeb 注入对象（方法可能同步返回或返回 Promise，由适配层统一 Promise 化） */
interface HarmonyYjNative {
  info?: () => unknown;
  secureGet?: (key: string) => unknown;
  secureSet?: (key: string, value: string) => unknown;
  secureRemove?: (key: string) => unknown;
  openExternal?: (url: string) => unknown;
  exit?: () => void;
  /** 保存文件到系统下载目录（可选：鸿蒙壳实现后自动启用，未实现时降级浏览器下载） */
  saveFile?: (payload: { filename: string; mime: string; base64: string }) => unknown;
  /** 调起系统打印（可选） */
  printHtml?: (payload: { html: string; title: string }) => unknown;
  /** 写入系统剪贴板（可选） */
  copyText?: (text: string) => unknown;
}

declare global {
  interface Window {
    YjNative?: HarmonyYjNative;
    /** 原生事件统一入口（鸿蒙 runJavaScript 调用；Capacitor 端不使用） */
    __YjNativeEmit?: (event: string, payload?: unknown) => void;
  }
}

const visibilityHandlers = new Set<VisibilityHandler>();
const backHandlers = new Set<BackHandler>();
const openUrlHandlers = new Set<OpenUrlHandler>();
const examGuardHandlers = new Set<ExamGuardHandler>();
/** 冷启动早到事件缓冲：原生事件先于 React 挂载时暂存最后一次回跳地址 */
let pendingOpenUrl = '';
let nativeInited = false;
let capPlugin: any = null;
let cachedPlatform: NativePlatform | null = null;

function isCapNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function hasHarmonyProxy(): boolean {
  return typeof window !== 'undefined' && !!window.YjNative;
}

function uaPlatform(): NativePlatform {
  if (!config.shell || typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent || '';
  if (/HarmonyOS|OpenHarmony|ArkWeb/i.test(ua)) return 'harmony';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'web';
}

/** 当前运行平台：Web 构建恒为 'web'；壳构建在原生插件未就绪时按 UA 兜底 */
export function getPlatform(): NativePlatform {
  if (!config.shell) return 'web';
  if (cachedPlatform) return cachedPlatform;
  let p: NativePlatform;
  try {
    if (isCapNative()) p = Capacitor.getPlatform() === 'ios' ? 'ios' : 'android';
    else if (hasHarmonyProxy()) p = 'harmony';
    else p = uaPlatform();
  } catch {
    p = uaPlatform();
  }
  cachedPlatform = p;
  return p;
}

function getCapPlugin(): any {
  if (!config.shell || !isCapNative()) return null;
  if (!capPlugin) capPlugin = registerPlugin('YjNative');
  return capPlugin;
}

/** 订阅考试防作弊 · 防小窗守护事件（仅 Android 壳会产生事件；Web 端监听为空操作） */
export function onExamGuard(handler: ExamGuardHandler): () => void {
  examGuardHandlers.add(handler);
  return () => examGuardHandlers.delete(handler);
}

function emitExamGuard(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const ev = payload as ExamGuardEvent;
  if (!ev.type) return;
  examGuardHandlers.forEach((h) => {
    try {
      h(ev);
    } catch {
      /* 单个监听异常不影响其它监听 */
    }
  });
}

/* ---------------- 事件 ---------------- */

export function onVisibility(handler: VisibilityHandler): () => void {
  visibilityHandlers.add(handler);
  return () => visibilityHandlers.delete(handler);
}

export function onBack(handler: BackHandler): () => void {
  backHandlers.add(handler);
  return () => backHandlers.delete(handler);
}

/** P1-10：订阅原生深度链接回跳（冷启动早到的 URL 在注册时补发一次） */
export function onOpenUrl(handler: OpenUrlHandler): () => void {
  openUrlHandlers.add(handler);
  const pending = pendingOpenUrl;
  if (pending) {
    pendingOpenUrl = '';
    try {
      handler(pending);
    } catch {
      /* 监听异常不影响其余订阅 */
    }
  }
  return () => openUrlHandlers.delete(handler);
}

function emitOpenUrl(raw: unknown): void {
  let url = '';
  if (typeof raw === 'string') url = raw;
  else if (raw && typeof raw === 'object') url = String((raw as { url?: unknown }).url || '');
  if (!url) return;
  if (!openUrlHandlers.size) {
    pendingOpenUrl = url;
    return;
  }
  openUrlHandlers.forEach((h) => {
    try {
      h(url);
    } catch {
      /* 单个监听异常不影响其它监听 */
    }
  });
}

function emitVisibility(visible: boolean): void {
  visibilityHandlers.forEach((h) => {
    try {
      h(visible);
    } catch {
      /* 单个监听异常不影响其它监听 */
    }
  });
}

/** 返回键：先问 Web 监听（任一返回 true 即视为已处理），否则默认「有历史回退，否则退出」 */
function handleNativeBack(canGoBack: boolean): void {
  let handled = false;
  backHandlers.forEach((h) => {
    try {
      if (h({ canGoBack }) === true) handled = true;
    } catch {
      /* 忽略监听异常 */
    }
  });
  if (handled) return;
  if (canGoBack) {
    window.history.back();
    return;
  }
  void exitApp();
}

/**
 * 应用启动时调用一次（main.tsx）：安装事件入口，并为 Capacitor 端挂上原生事件监听。
 * 可重复调用（幂等）。Web 构建只安装一个未被使用的全局入口，不发任何调用。
 */
export function initNativeBridge(): void {
  if (nativeInited || typeof window === 'undefined') return;
  nativeInited = true;

  window.__YjNativeEmit = (event: string, payload?: any) => {
    if (event === 'visibility') {
      emitVisibility(payload === true || !!(payload && payload.visible));
    } else if (event === 'back') {
      handleNativeBack(!!(payload && payload.canGoBack));
    } else if (event === 'openUrl') {
      emitOpenUrl(payload);
    } else if (event === 'examGuard') {
      emitExamGuard(payload);
    }
  };

  if (!config.shell) return;
  const plug = getCapPlugin();
  if (!plug) return;
  try {
    Promise.resolve(plug.addListener('visibility', (data: { visible?: boolean }) => emitVisibility(!!data?.visible))).catch(
      () => undefined
    );
    Promise.resolve(plug.addListener('back', (data: { canGoBack?: boolean }) => handleNativeBack(!!data?.canGoBack))).catch(
      () => undefined
    );
    Promise.resolve(plug.addListener('openUrl', (data: unknown) => emitOpenUrl(data))).catch(() => undefined);
    Promise.resolve(plug.addListener('examGuard', (data: unknown) => emitExamGuard(data))).catch(() => undefined);
  } catch {
    /* 原生插件尚未实现时静默降级（P1 阶段 P2/P3/P4 才落原生实现） */
  }
}

/* ---------------- 能力方法（全部容错，不向业务抛异常） ---------------- */

export async function getNativeInfo(): Promise<YjNativeInfo> {
  const fallback: YjNativeInfo = { platform: getPlatform(), versionName: '', buildCode: 0 };
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.info();
      return {
        platform: getPlatform(),
        versionName: String(r?.versionName || ''),
        buildCode: Number(r?.buildCode || 0)
      };
    }
    if (config.shell && window.YjNative?.info) {
      const raw = await Promise.resolve(window.YjNative.info());
      const obj = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<YjNativeInfo> | null;
      return {
        platform: 'harmony',
        versionName: String(obj?.versionName || ''),
        buildCode: Number(obj?.buildCode || 0)
      };
    }
  } catch {
    /* 降级返回平台值 */
  }
  return fallback;
}

export async function secureGet(key: string): Promise<string> {
  if (!config.shell) return '';
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.secureGet({ key });
      return typeof r?.value === 'string' ? r.value : '';
    }
    if (window.YjNative?.secureGet) {
      const v = await Promise.resolve(window.YjNative.secureGet(key));
      return v === undefined || v === null ? '' : String(v);
    }
  } catch {
    /* 读取失败按无凭证处理，由调用方回登录页 */
  }
  return '';
}

export async function secureSet(key: string, value: string): Promise<boolean> {
  if (!config.shell) return false;
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.secureSet({ key, value });
      return r?.ok !== false;
    }
    if (window.YjNative?.secureSet) {
      const r = await Promise.resolve(window.YjNative.secureSet(key, value));
      return r === true || r === 'true' || r === 1 || r === '1';
    }
  } catch {
    /* 写入失败返回 false（不阻断本次登录，但下次需重新登录） */
  }
  return false;
}

export async function secureRemove(key: string): Promise<boolean> {
  if (!config.shell) return false;
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.secureRemove({ key });
      return r?.ok !== false;
    }
    if (window.YjNative?.secureRemove) {
      const r = await Promise.resolve(window.YjNative.secureRemove(key));
      return r === true || r === 'true' || r === 1 || r === '1';
    }
  } catch {
    /* 忽略 */
  }
  return false;
}

/** 用系统浏览器打开外部地址（仅允许 http/https，防自定义 scheme 注入） */
export async function openExternal(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.openExternal({ url });
      return r?.ok !== false;
    }
    if (config.shell && window.YjNative?.openExternal) {
      const r = await Promise.resolve(window.YjNative.openExternal(url));
      return r === true || r === 'true' || r === 1 || r === '1';
    }
  } catch {
    /* 忽略 */
  }
  return false;
}

/* ---------------- 考试防作弊 · 防小窗守护 ---------------- */

const GUARD_OFF: ExamGuardStatus = { supported: false, active: false, accessibility: false, appMultiWindow: false };

function toGuardStatus(raw: any): ExamGuardStatus {
  return {
    supported: raw?.supported !== false,
    active: !!raw?.active,
    accessibility: !!raw?.accessibility,
    appMultiWindow: !!raw?.appMultiWindow
  };
}

/** 查询防小窗守护状态；非 Android 壳恒返回 supported=false（不显示引导） */
export async function getExamGuardStatus(): Promise<ExamGuardStatus> {
  if (!config.shell) return GUARD_OFF;
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.examGuardStatus();
      /* 原生可返回 supported=false（如 iOS：系统不开放悬浮窗/无障碍窗口检测），此时前端不显示守护引导 */
      return toGuardStatus(r);
    }
  } catch {
    /* 原生未实现时按不支持处理 */
  }
  return GUARD_OFF;
}

/** 答题页进入时开启防小窗守护；返回 null 表示当前环境不支持（Web / 旧壳） */
export async function startExamGuard(): Promise<ExamGuardStatus | null> {
  if (!config.shell) return null;
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.startExamGuard();
      const st = toGuardStatus(r);
      return st.supported ? { ...st, active: true } : st;
    }
  } catch {
    /* 忽略：不影响答题 */
  }
  return null;
}

/** 答题页离开 / 交卷后停止防小窗守护 */
export async function stopExamGuard(): Promise<void> {
  if (!config.shell) return;
  try {
    const plug = getCapPlugin();
    if (plug) await plug.stopExamGuard();
  } catch {
    /* 忽略 */
  }
}

/** 跳转系统无障碍设置页开启「防小窗守护」 */
export async function openAccessibilitySettings(): Promise<boolean> {
  if (!config.shell) return false;
  try {
    const plug = getCapPlugin();
    if (plug) {
      const r = await plug.openAccessibilitySettings();
      return r?.ok !== false;
    }
  } catch {
    /* 忽略 */
  }
  return false;
}

/* ---------------- 跨平台文件保存 / 打印 / 剪贴板（Android / iOS / 鸿蒙 / Web 同一套调用） ---------------- */

/** UTF-8 文本 → base64（不依赖 btoa 的 Latin-1 限制；分块处理避免大文本参数栈溢出） */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    const part = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode.apply(null, part as unknown as number[]);
  }
  return btoa(binary);
}

/** 文件名清洗：去掉各平台文件系统不允许的字符 */
function safeFileName(name: string): string {
  const s = String(name || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
  return s || 'download.txt';
}

/** 浏览器下载（Web 端 / 桌面浏览器；异步兼容壳内降级） */
function browserDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * 保存文本文件（CSV / HTML / Word / 纯文本）。
 * - App 壳：走原生 saveFile（Android 存入系统「下载」目录；iOS 弹出系统分享面板，可存到「文件」/ 发给好友；鸿蒙壳实现后同理）；
 * - Web：沿用 a[download]；
 * - 返回 true 表示已交给系统保存（壳内原生失败时返回 false，由调用方提示，不再静默失败）。
 */
export async function saveTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): Promise<boolean> {
  const name = safeFileName(filename);
  if (config.shell) {
    try {
      const plug = getCapPlugin();
      if (plug && typeof plug.saveFile === 'function') {
        const r = await plug.saveFile({ filename: name, mime, base64: utf8ToBase64(content) });
        if (r && r.ok !== false) return true;
      }
    } catch {
      /* 原生未实现或调用失败：继续尝试 Web 兜底 */
    }
    try {
      if (window.YjNative?.saveFile) {
        const r = await Promise.resolve(window.YjNative.saveFile({ filename: name, mime, base64: utf8ToBase64(content) }));
        const obj = (typeof r === 'string' ? JSON.parse(r) : r) as { ok?: boolean } | null;
        if (obj && obj.ok !== false) return true;
      }
    } catch {
      /* 忽略 */
    }
    /* Capacitor 安卓 WebView 不支持 blob a[download]，壳内原生失败直接返回 false，避免「提示成功实际没保存」 */
    return false;
  }
  try {
    browserDownload(name, content, mime);
    return true;
  } catch {
    return false;
  }
}

/** Web 端打印：新窗口打印，弹窗被拦截时降级为隐藏 iframe 打印 */
function browserPrint(html: string): boolean {
  const w = window.open('', '_blank', 'width=900,height=1000');
  if (w) {
    try {
      w.document.open();
      w.document.write(html);
      w.document.close();
      w.focus();
      setTimeout(() => {
        try {
          w.print();
        } catch {
          /* 忽略 */
        }
      }, 400);
      return true;
    } catch {
      /* 新窗口不可写时降级 iframe */
    }
  }
  try {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
    document.body.appendChild(frame);
    const doc = frame.contentDocument || frame.contentWindow?.document;
    if (!doc) {
      frame.remove();
      return false;
    }
    doc.open();
    doc.write(html);
    doc.close();
    setTimeout(() => {
      try {
        frame.contentWindow?.focus();
        frame.contentWindow?.print();
      } catch {
        /* 忽略 */
      }
      setTimeout(() => frame.remove(), 60000);
    }, 300);
    return true;
  } catch {
    return false;
  }
}

/**
 * 打印 HTML 文档。
 * - App 壳：原生打印（Android 系统打印服务可「另存为 PDF」/ 连接打印机；iOS  AirPrint 面板）；
 * - Web：新窗口打印 / iframe 兜底。
 */
export async function printHtml(html: string, title = '文档'): Promise<boolean> {
  if (config.shell) {
    try {
      const plug = getCapPlugin();
      if (plug && typeof plug.printHtml === 'function') {
        const r = await plug.printHtml({ html, title });
        return !!(r && r.ok !== false);
      }
    } catch {
      /* 忽略：返回 false 由调用方提示 */
    }
    try {
      if (window.YjNative?.printHtml) {
        const r = await Promise.resolve(window.YjNative.printHtml({ html, title }));
        const obj = (typeof r === 'string' ? JSON.parse(r) : r) as { ok?: boolean } | null;
        return !!(obj && obj.ok !== false);
      }
    } catch {
      /* 忽略 */
    }
    return false;
  }
  return browserPrint(html);
}

/** 复制文本到系统剪贴板（原生优先；Web / 旧 WebView 依次降级 navigator.clipboard → execCommand） */
export async function copyText(text: string): Promise<boolean> {
  const value = String(text ?? '');
  if (!value) return false;
  if (config.shell) {
    try {
      const plug = getCapPlugin();
      if (plug && typeof plug.copyText === 'function') {
        const r = await plug.copyText({ text: value });
        if (r && r.ok !== false) return true;
      }
    } catch {
      /* 降级 Web 实现 */
    }
    try {
      if (window.YjNative?.copyText) {
        const r = await Promise.resolve(window.YjNative.copyText(value));
        const obj = (typeof r === 'string' ? JSON.parse(r) : r) as { ok?: boolean } | null;
        if (obj && obj.ok !== false) return true;
      }
    } catch {
      /* 忽略 */
    }
  }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 权限 / 焦点问题，继续降级 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export async function exitApp(): Promise<void> {
  try {
    const plug = getCapPlugin();
    if (plug) {
      await plug.exit();
      return;
    }
    if (config.shell && window.YjNative?.exit) await Promise.resolve(window.YjNative.exit());
  } catch {
    /* 原生未实现退出时保持停留，由返回键系统行为兜底 */
  }
}

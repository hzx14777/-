/**
 * 设备判定与布局分流（移动端方案 D：同 URL + 运行时判定 + 组件树分流）
 *
 * 设计要点：
 * 1) 同一个 URL、同一份构建，不重定向、不区分路径 —— 分享链接与 SSO 回调路径保持唯一；
 * 2) 判定只看「设备能力」而非 UA 单一信号：(触控为主 或 移动 UA) 且满足下面任一尺寸才算移动端——
 *    宽 ≤ 820（竖屏手机 / 小平板竖屏），或 宽 ≤ 1024 且 高 ≤ 500（横屏手机，如 844×390、926×428）；
 *    触屏笔记本（1280 宽）、iPad 横屏（1180×820）不会被误伤，仍走桌面布局；
 * 3) 优先级：地址栏强制参数 ?device=mobile|desktop > 用户手动选择（localStorage）> 自动嗅探；
 * 4) index.html 里有一份等价的首帧内联脚本（用于在 React 挂载前把结果写到 <html data-device>），
 *    改这里的阈值必须同步改 index.html，否则首帧与运行时判定会不一致。
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type DeviceMode = 'mobile' | 'desktop';
/** auto = 跟随设备自动判定；mobile/desktop = 用户手动指定并记住 */
export type DevicePref = DeviceMode | 'auto';

export const DEVICE_PREF_KEY = 'yj_device_pref';
/** 竖屏手机 / 小尺寸平板的宽度上限；与 index.html 首帧脚本保持一致 */
export const MOBILE_MAX_WIDTH = 820;
/** 横屏手机的宽度上限与高度上限（横屏时宽度会超过 820，靠「矮」来识别） */
export const MOBILE_MAX_LAND_WIDTH = 1024;
export const MOBILE_MAX_LAND_HEIGHT = 500;

const MOBILE_UA = /Android|iPhone|iPod|Windows Phone|IEMobile|Mobile|MicroMessenger|HarmonyOS/i;

function safeStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** 读取用户手动选择；非法值一律视为 auto */
export function readDevicePref(): DevicePref {
  const s = safeStorage();
  if (!s) return 'auto';
  try {
    const v = s.getItem(DEVICE_PREF_KEY);
    return v === 'mobile' || v === 'desktop' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

/** 地址栏强制覆盖（仅用于验收与排障） */
function readForced(): DeviceMode | null {
  if (typeof window === 'undefined') return null;
  try {
    const v = new URLSearchParams(window.location.search).get('device');
    return v === 'mobile' || v === 'desktop' ? v : null;
  } catch {
    return null;
  }
}

/**
 * 清掉地址栏里的 ?device= 强制参数
 *
 * 强制参数优先级高于用户选择：用户手动切到某一端后如果不清掉，刷新或再次进入
 * 就会被参数拉回原端（「切回手机版又被拉回电脑版」）。这里只改 URL，不触碰路由。
 */
export function clearForcedDeviceParam() {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('device')) return;
    url.searchParams.delete('device');
    const search = url.searchParams.toString();
    window.history.replaceState(window.history.state, '', `${url.pathname}${search ? `?${search}` : ''}${url.hash}`);
  } catch {
    /* 地址不可写时忽略：本次会话内 mode 仍按用户选择生效 */
  }
}

/** 设备嗅探：触控能力为主、UA 兜底、尺寸定边界（含横屏手机） */
export function sniffIsMobile(): boolean {
  if (typeof window === 'undefined') return false;
  const width = window.innerWidth || document.documentElement.clientWidth || 0;
  const height = window.innerHeight || document.documentElement.clientHeight || 0;
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const ua = MOBILE_UA.test(navigator.userAgent || '');
  if (!coarse && !ua) return false;
  /* 竖屏手机 / 小平板竖屏 */
  if (width <= MOBILE_MAX_WIDTH) return true;
  /* 横屏手机：宽度会超过 820，用「矮」来识别，避免把触屏笔记本和 iPad 横屏误判进来 */
  return width <= MOBILE_MAX_LAND_WIDTH && height <= MOBILE_MAX_LAND_HEIGHT;
}

/** 最终判定（供 React 首次渲染直接使用，避免「先桌面后移动」的闪烁） */
export function detectDevice(): DeviceMode {
  const forced = readForced();
  if (forced) return forced;
  const pref = readDevicePref();
  if (pref !== 'auto') return pref;
  return sniffIsMobile() ? 'mobile' : 'desktop';
}

/** 把结果写到 <html>，让 CSS 在第一帧就能按端生效 */
export function applyDeviceToDocument(mode: DeviceMode) {
  if (typeof document === 'undefined') return;
  const el = document.documentElement;
  el.setAttribute('data-device', mode);
  el.classList.toggle('yj-mobile', mode === 'mobile');
  el.classList.toggle('yj-desktop', mode === 'desktop');
}

interface DeviceCtxValue {
  mode: DeviceMode;
  isMobile: boolean;
  /**
   * 当前设备是否属于「手机形态」（只看硬件能力与尺寸，与用户选择无关）。
   * 用途：在电脑版布局里判断要不要给出「切换回手机版」入口——
   * 真正的电脑不需要这个入口，手机切到电脑版后必须能切回来。
   */
  isPhone: boolean;
  pref: DevicePref;
  /** 手动切换布局；传 auto 恢复自动判定 */
  setPref: (p: DevicePref) => void;
}

const Ctx = createContext<DeviceCtxValue>({
  mode: 'desktop',
  isMobile: false,
  isPhone: false,
  pref: 'auto',
  setPref: () => undefined
});

export function DeviceProvider({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<DeviceMode>(() => detectDevice());
  const [pref, setPrefState] = useState<DevicePref>(() => readDevicePref());
  const [isPhone, setIsPhone] = useState<boolean>(() => sniffIsMobile());

  useEffect(() => {
    applyDeviceToDocument(mode);
  }, [mode]);

  /* 视口变化（旋转、分屏、缩窗）时重新判定设备形态；
     只有「自动模式」才跟随改变布局，手动选择后不跟随，避免用户切到电脑版又被拉回移动版。 */
  useEffect(() => {
    const onChange = () => {
      const phone = sniffIsMobile();
      setIsPhone(phone);
      if (pref === 'auto') setMode(phone ? 'mobile' : 'desktop');
    };
    window.addEventListener('resize', onChange);
    window.addEventListener('orientationchange', onChange);
    return () => {
      window.removeEventListener('resize', onChange);
      window.removeEventListener('orientationchange', onChange);
    };
  }, [pref]);

  const setPref = useCallback((p: DevicePref) => {
    const s = safeStorage();
    try {
      if (p === 'auto') s?.removeItem(DEVICE_PREF_KEY);
      else s?.setItem(DEVICE_PREF_KEY, p);
    } catch {
      /* 隐私模式下写入失败不影响本次会话 */
    }
    /* 手动选择优先于地址栏强制参数：先清掉参数，刷新后不会被拉回原端 */
    clearForcedDeviceParam();
    setPrefState(p);
    setMode(p === 'auto' ? (sniffIsMobile() ? 'mobile' : 'desktop') : p);
  }, []);

  const value = useMemo<DeviceCtxValue>(
    () => ({ mode, isMobile: mode === 'mobile', isPhone, pref, setPref }),
    [mode, isPhone, pref, setPref]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDevice(): DeviceCtxValue {
  return useContext(Ctx);
}

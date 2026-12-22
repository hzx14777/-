/**
 * 刷新令牌存储（P1-04）
 *
 * Web 形态：刷新令牌只在 httpOnly Cookie 里，前端不读不写（这里全部是空操作）。
 * App 壳形态：页面 origin 与 API 不同站，跨站 Cookie 不再可用；刷新令牌由服务端在 HTTPS 响应体下发，
 *            经桥存入原生安全存储（iOS Keychain / Android Keystore / 鸿蒙 asset），前端只在续期时取出使用。
 */
import { config } from '../env';
import { secureGet, secureRemove, secureSet } from './bridge';

/** 存储键：与原生实现（P2/P3/P4）约定一致，改名需同步三端 */
export const REFRESH_TOKEN_KEY = 'yj.refresh_token';

export async function readRefreshToken(): Promise<string> {
  if (!config.shell) return '';
  return secureGet(REFRESH_TOKEN_KEY);
}

export async function writeRefreshToken(token: string): Promise<void> {
  if (!config.shell || !token) return;
  await secureSet(REFRESH_TOKEN_KEY, token);
}

export async function clearRefreshToken(): Promise<void> {
  if (!config.shell) return;
  await secureRemove(REFRESH_TOKEN_KEY);
}

/**
 * 页面变体选择器（方案 D 的核心开关）
 *
 * 同一个路由、同一个 URL，按设备能力选择渲染 PC 页面还是移动页面：
 * - 桌面端：原封不动渲染 routes.tsx 里声明的 element，PC 渲染路径零改动；
 * - 移动端：优先渲染 mobile 变体；未提供变体的页面走 DesktopOnly 兜底，
 *   明确告知「需在电脑端完成」，而不是把桌面双栏硬塞进窄屏。
 */
import React from 'react';
import { useDevice } from '../device';
import DesktopOnly from './mobile/DesktopOnly';

export default function Adaptive({ desktop, mobile }: { desktop: React.ReactNode; mobile?: React.ReactNode }) {
  const { isMobile } = useDevice();
  if (!isMobile) return <>{desktop}</>;
  return <>{mobile ?? <DesktopOnly />}</>;
}

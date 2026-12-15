/**
 * 页面变体选择器：学员与教师端仅渲染移动端；管理员端按设备渲染 PC 或移动端（数据完全互通）。
 */
import React from 'react';
import { useDevice } from '../device';
import { useSession } from '../contexts/session';
import DesktopOnly from './mobile/DesktopOnly';

export default function Adaptive({ desktop, mobile }: { desktop: React.ReactNode; mobile?: React.ReactNode }) {
  const { isMobile } = useDevice();
  const { user } = useSession();
  const isAdmin = (user?.roles || []).includes('admin');
  const effectiveMobile = user && !isAdmin ? true : isMobile;
  if (!effectiveMobile) return <>{desktop}</>;
  return <>{mobile ?? <DesktopOnly />}</>;
}

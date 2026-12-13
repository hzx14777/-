/**
 * 视图切换入口（电脑版 ⇄ 手机版）
 *
 * 方案 D 下两端是「同一个 URL、同一套路由、同一份会话」，切换只改布局偏好（device.tsx 的 setPref），
 * 因此这里不需要跳转、不需要重新登录，也不会丢失当前页面与业务数据。
 *
 * 三层入口（都指向同一个 setPref，行为完全一致）：
 * 1) 电脑版顶栏：两段式「电脑版 | 手机版」，当前视图高亮 —— 电脑用户一眼看出当前处于哪种视图，
 *    点「手机版」即进入手机视图预览；
 * 2) 手机切到电脑版后的顶栏：换成紧凑按钮「切换回手机版」，窄屏一行放得下；
 * 3) 账号菜单 / 手机版抽屉 / 「我的 · 显示设置」页：各留一份入口，并标明当前视图。
 */
import type { ReactNode } from 'react';
import { Button, message } from 'antd';
import { DesktopOutlined, MobileOutlined } from '@ant-design/icons';
import { useDevice, type DeviceMode } from '../device';

/** 视图中文名，顶栏、菜单、设置页共用同一个口径 */
export function viewLabel(mode: DeviceMode): string {
  return mode === 'mobile' ? '手机版' : '电脑版';
}

/** 切换动作 + 统一提示语，供顶栏、账号菜单、设置页共用 */
export function useDeviceSwitch() {
  const { setPref, pref, isPhone, mode } = useDevice();

  return {
    /** 设备本身是手机形态（用于决定入口形态，而不是能否切换） */
    isPhone,
    mode,
    pref,
    viewLabel: viewLabel(mode),
    toMobile: () => {
      setPref('mobile');
      message.success('已切换到手机版视图');
    },
    toDesktop: () => {
      setPref('desktop');
      message.success('已切换到电脑版视图');
    },
    /** 恢复自动判定（跟随设备能力与屏幕尺寸） */
    toAuto: () => {
      setPref('auto');
      message.success('已恢复自动判定');
    }
  };
}

/**
 * 顶栏视图切换器
 *
 * - 电脑访问：显示「当前视图 电脑版 | 手机版」两段控件，当前视图高亮，点另一段即切换；
 * - 手机切到电脑版后：换成紧凑按钮「切换回手机版」，避免在 390 宽的顶栏里挤成两行。
 */
export function ViewSwitch() {
  const { mode, isPhone, toMobile, toDesktop } = useDeviceSwitch();

  /* 手机形态且当前是电脑版：窄屏优先保证回退入口一眼可见 */
  if (isPhone && mode === 'desktop') {
    return (
      <Button className="yj-dev-btn" size="small" icon={<MobileOutlined />} onClick={toMobile}>
        切换回手机版
      </Button>
    );
  }

  const options: { mode: DeviceMode; icon: ReactNode; title: string }[] = [
    { mode: 'desktop', icon: <DesktopOutlined />, title: '使用电脑版视图（宽屏侧栏布局）' },
    { mode: 'mobile', icon: <MobileOutlined />, title: '使用手机版视图（窄屏单列布局）' }
  ];

  return (
    <div className="yj-vs" role="group" aria-label="视图切换">
      <span className="yj-vs-cur" aria-hidden="true">
        当前视图
      </span>
      <div className="yj-vs-seg">
        {options.map((o) => {
          const on = mode === o.mode;
          return (
            <button
              key={o.mode}
              type="button"
              className={`yj-vs-opt${on ? ' on' : ''}`}
              aria-pressed={on}
              aria-label={`${o.title}${on ? '（当前）' : ''}`}
              title={o.title}
              onClick={() => {
                if (on) return;
                if (o.mode === 'mobile') toMobile();
                else toDesktop();
              }}
            >
              {o.icon}
              <span className="yj-vs-txt">{viewLabel(o.mode)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

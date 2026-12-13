/**
 * 「全部功能」抽屉的唤起入口（方案 A 用）
 *
 * 外壳 MobileShell 持有 Drawer，但触发它的按钮有两个位置：
 * 1) 非大厅页的顶栏（九点图标）；
 * 2) 大厅首页的 2×2 宫格里的一格。
 *
 * 页面要唤起外壳里的抽屉，最直接的做法是 Context 传一个 open()；
 * 不放进 MobileShell 文件里是为了避免「routes → MobileHall → MobileShell → routes」的循环引用。
 */
import { createContext, useContext } from 'react';

export interface MobileNavApi {
  /** 打开「全部功能」抽屉 */
  open: () => void;
}

export const MobileNavContext = createContext<MobileNavApi>({ open: () => {} });

export function useMobileNav(): MobileNavApi {
  return useContext(MobileNavContext);
}

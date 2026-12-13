/**
 * 移动端外壳（方案 D：同一 URL、同一套路由，仅替换外壳与页面变体）
 *
 * 与 AppShell 职责对齐：
 * - 未登录 → 统一登录（不自建账号密码）
 * - 权限点不足 → 统一 403 页
 * - 答题页沿用全屏外壳，不展示站点导航
 *
 * 导航形态（方案 A · 四宫格）：
 * - 首页不再有「☰ + 面包屑」：顶栏换成「问候 + 身份」，跳转由页面里的 2×2 宫格与底部 Tab 承担；
 * - 非首页保留一行标题，右侧只放一个九点图标（全部功能），不再有汉堡；
 * - 「全部功能」抽屉仍在，内容依旧由 routes.tsx 的 menuItems 生成，权限过滤规则与 PC 完全一致。
 * PC 的 AppShell 一行未改，两端互不影响。
 */
import { useEffect, useState } from 'react';
import { Avatar, Button, Drawer } from 'antd';
import {
  AppstoreOutlined,
  BookOutlined,
  CloseOutlined,
  DashboardOutlined,
  DesktopOutlined,
  LogoutOutlined,
  ReloadOutlined,
  SafetyCertificateFilled,
  TrophyOutlined,
  UserOutlined
} from '@ant-design/icons';
import { Navigate, NavLink, Outlet, useLocation } from 'react-router-dom';
import { useSession } from '../contexts/session';
import { MENU_GROUPS, activeMenuKey, matchRoute, menuItems, routeAllowedFor } from '../routes';
import { dict } from '../constants/dictionary';
import { useDeviceSwitch } from '../components/DeviceSwitch';
import PageLoading from '../components/PageLoading';
import ErrorResult from '../components/ErrorResult';
import { MobileNavContext } from './mobileNav';

/** 底部 Tab：只放最高频的入口，其余走顶部抽屉。
 *  教师端收敛为「查看学生考试情况 + 成绩」，大厅/错题对其隐藏；
 *  成绩中心已有移动端变体，教师可直接在手机上查看考生成绩。 */
const TABS = [
  { key: '/hall', label: '大厅', icon: <DashboardOutlined />, perm: 'exam:read', roles: ['student', 'admin'] as string[] },
  { key: '/wrong', label: '错题', icon: <BookOutlined />, perm: 'wrongbook:manage', roles: ['student', 'admin'] as string[] },
  { key: '/scores', label: '成绩', icon: <TrophyOutlined />, perm: 'stats:read', roles: ['teacher'] as string[] },
  { key: '/me', label: '我的', icon: <UserOutlined /> }
];

export default function MobileShell() {
  const { user, loading, signOut, hasPerm } = useSession();
  const { pref, isPhone, toDesktop, toAuto } = useDeviceSwitch();
  const loc = useLocation();
  const [navOpen, setNavOpen] = useState(false);

  /* 路由切换后收起抽屉，避免残留在页面上 */
  useEffect(() => {
    setNavOpen(false);
  }, [loc.pathname]);

  if (loading && !user) return <PageLoading tip="正在校验登录状态…" minHeight={320} />;
  if (!user) return <Navigate to={`/login?redirect=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;

  const current = matchRoute(loc.pathname);
  if (!routeAllowedFor(current, hasPerm, user.roles || [])) {
    /* 教师端已收敛：访问被移除的页面统一回到考试管理，避免死链；其他角色仍走 403 */
    if ((user.roles || []).includes('teacher')) return <Navigate to="/manage" replace />;
    return <ErrorResult status={403} subTitle="当前角色无权访问该页面" />;
  }

  /* 答题页：外壳完全让位，由页面自身承担考试条与底部切题条。
     这里不加页面内边距、也不渲染底部 Tab，整页锁定视口高度，避免手机地址栏收缩时底栏被顶出屏幕。 */
  if (/^\/answer\//.test(loc.pathname)) {
    return (
      <div className="m-shell m-shell-exam">
        <Outlet />
      </div>
    );
  }

  const selected = activeMenuKey(loc.pathname);
  const items = menuItems(hasPerm, user.roles || []);
  const crumb =
    loc.pathname === '/me'
      ? '我的'
      : current?.menu?.label || items.find((i) => i.key === current?.parent)?.label || '考试大厅';
  const roleLabel = dict('role', user.roles?.[0]).label || '学员';
  const tabs = TABS.filter((t) =>
    (!t.perm || hasPerm(t.perm)) && (!('roles' in t) || (t.roles as string[]).some((r) => user.roles?.includes(r as any)))
  );

  /* 首页（考试大厅）用问候语代替标题：面包屑在手机上只是把标题重复一遍，占掉一整条顶栏 */
  const isHome = loc.pathname === '/hall';
  const hour = new Date().getHours();
  const greet = hour < 6 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  const greetSub = [roleLabel, user.dept || user.studentNo || ''].filter(Boolean).join(' · ');

  return (
    <div className="m-shell">
      <header className={`m-topbar${isHome ? ' m-topbar-home' : ''}`}>
        {isHome ? (
          <>
            <Avatar
              size={36}
              className="m-greet-ava"
              style={{ background: user.avatarColor || '#1657D6', flex: '0 0 auto' }}
              icon={<UserOutlined />}
            />
            <div className="m-greet">
              <b>
                {greet}，{user.realName}
              </b>
              <span>{greetSub}</span>
            </div>
          </>
        ) : (
          <>
            <div className="m-title">{crumb}</div>
            <button
              type="button"
              className="m-icon-btn m-icon-btn-end"
              aria-label="全部功能"
              onClick={() => setNavOpen(true)}
            >
              <AppstoreOutlined />
            </button>
          </>
        )}
        {/* 电脑上预览手机版时：标出当前视图，并给一个直接的返回入口（真机上不显示） */}
        <span className="m-view-tag">手机版视图</span>
        {!isPhone && (
          <button
            type="button"
            className="m-icon-btn m-view-back"
            aria-label="切换到电脑版"
            title="切换到电脑版"
            onClick={toDesktop}
          >
            <DesktopOutlined />
          </button>
        )}
        {!isHome && (
          <button type="button" className="m-me" onClick={() => setNavOpen(true)} aria-label="账号与设置">
            <Avatar size={28} style={{ background: user.avatarColor || '#1657D6' }} icon={<UserOutlined />} />
          </button>
        )}
      </header>

      {/* 全部功能：与 PC 侧栏同一份菜单数据（routes.tsx），权限过滤规则一致 */}
      <Drawer
        open={navOpen}
        onClose={() => setNavOpen(false)}
        placement="left"
        width={272}
        closable={false}
        rootClassName="m-drawer"
        styles={{ body: { padding: 0 } }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px 10px' }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 34,
              height: 34,
              borderRadius: 9,
              color: '#fff',
              background: '#1657D6',
              fontSize: 17
            }}
          >
            <SafetyCertificateFilled />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: '#16202E' }}>警院智慧考试</div>
            <div style={{ fontSize: 10.5, color: '#8A97A8', letterSpacing: 0.4 }}>EXAM PLATFORM</div>
          </div>
          <Button type="text" icon={<CloseOutlined />} aria-label="关闭" onClick={() => setNavOpen(false)} />
        </div>
        <div style={{ padding: '0 16px 10px', fontSize: 12, color: '#6B7A90' }}>
          {user.realName} · {roleLabel}
        </div>

        <nav className="m-nav" aria-label="全部功能">
          {MENU_GROUPS.map((g) => {
            const groupItems = items.filter((i) => i.group === g.key);
            if (!groupItems.length) return null;
            return (
              <div key={g.key}>
                <div className="m-nav-group-title">{g.title}</div>
                {groupItems.map((it) => (
                  <NavLink
                    key={it.key}
                    to={it.key}
                    className={() => `m-nav-item${selected === it.key ? ' on' : ''}`}
                    onClick={() => setNavOpen(false)}
                  >
                    {it.icon}
                    <span>{it.label}</span>
                  </NavLink>
                ))}
              </div>
            );
          })}

          <div className="m-nav-group-title">账号</div>
          <div className="m-nav-status">
            当前视图<b>手机版</b>
            <span>{pref === 'auto' ? '自动判定' : '手动指定'}</span>
          </div>
          <button
            type="button"
            className="m-nav-item"
            style={{ width: '100%', border: 'none', background: 'transparent', cursor: 'pointer' }}
            onClick={() => {
              setNavOpen(false);
              toDesktop();
            }}
          >
            <DesktopOutlined />
            <span>切换到电脑版</span>
          </button>
          {pref !== 'auto' && (
            <button
              type="button"
              className="m-nav-item"
              style={{ width: '100%', border: 'none', background: 'transparent', cursor: 'pointer' }}
              onClick={() => {
                setNavOpen(false);
                toAuto();
              }}
            >
              <ReloadOutlined />
              <span>恢复自动判定</span>
            </button>
          )}
          <button
            type="button"
            className="m-nav-item"
            style={{ width: '100%', border: 'none', background: 'transparent', cursor: 'pointer' }}
            onClick={() => {
              setNavOpen(false);
              signOut();
            }}
          >
            <LogoutOutlined />
            <span>退出登录</span>
          </button>
        </nav>
      </Drawer>
      <main className="m-content">
        {/* 页面里的宫格要唤起外壳的抽屉：只把 Context 铺在内容区，外壳其余部分不参与 */}
        <MobileNavContext.Provider value={{ open: () => setNavOpen(true) }}>
          <Outlet />
        </MobileNavContext.Provider>
      </main>

      <nav className="m-tabbar" aria-label="主导航">
        {tabs.map((t) => (
          <NavLink key={t.key} to={t.key} className={() => `m-tab${selected === t.key ? ' on' : ''}`}>
            {t.icon}
            <span>{t.label}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

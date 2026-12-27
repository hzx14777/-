/**
 * 移动端外壳（极简清爽：无抽屉、无全部功能按钮、无电脑版切换、无蓝紫渐变）
 *
 * - 学员端：题库(/hall) | 错题(/wrong) | 开考 | 榜单(/leaderboard) | 我的(/me)
 * - 管理员端（无考试大厅）：发布(/publish) | 方案题库(/ai-bank) | AI命题(/workbench) | 异常分析(/anomalies) | 我的(/me)
 * - 教师端（零阅卷、全部平级普通按钮）：学情(/teacher-overview) | 通知(/teacher-notices) | 成绩(/scores) | 我的(/me)
 */
import { useEffect, useState } from 'react';
import {
  AlertOutlined,
  BarChartOutlined,
  BookOutlined,
  DatabaseOutlined,
  FileDoneOutlined,
  HomeOutlined,
  LeftOutlined,
  PlusOutlined,
  RobotOutlined,
  TeamOutlined,
  TrophyOutlined,
  UserOutlined
} from '@ant-design/icons';
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useSession } from '../contexts/session';
import { activeMenuKey, matchRoute, menuItems, routeAllowedFor } from '../routes';
import PageLoading from '../components/PageLoading';
import ErrorResult from '../components/ErrorResult';
import { SupportLauncher } from '../components/MobileSupport';
import { endpoints } from '../api';
import { useSyncRefresh } from '../contexts/sync';
import { installSwipeScroll, revealActiveSwipeTabs } from '../utils/swipeScroll';
import { installSwipeTabs } from '../utils/swipeTabs';

export default function MobileShell() {
  const { user, loading, hasPerm } = useSession();
  const loc = useLocation();
  const nav = useNavigate();
  const [unreadNotices, setUnreadNotices] = useState(0);

  const isAdmin = (user?.roles || []).includes('admin');
  const isTeacher = (user?.roles || []).includes('teacher') && !isAdmin;

  /* 教师底栏未读通知小红点：首次 + 路由切换时刷新 */
  const refreshUnread = () => {
    if (!isTeacher) return;
    endpoints
      .v2TeacherNotices()
      .then((r: any) => {
        const cnt = (r?.items || []).filter((x: any) => !x.read).length;
        setUnreadNotices(cnt);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (!user || !isTeacher) return;
    refreshUnread();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, isTeacher, loc.pathname]);

  /* 服务端实时同步：新通知到达 / 通知已读 / 异常复核后，底栏未读红点即时更新，无需刷新页面 */
  /* 可点击切换的标签 / 胶囊条：手指左右滑（或鼠标拖拽）横向滚动，切页 / 异步渲染后把选中项滚到可见位置 */
  useEffect(() => installSwipeScroll(), []);
  useEffect(() => {
    if (!user) return;
    const timers = [80, 360, 1000].map((ms) => window.setTimeout(() => revealActiveSwipeTabs(), ms));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [user, loc.pathname]);

  useSyncRefresh(['notice.*', 'anomaly.*'], () => refreshUnread(), 200);

  /* 同页标签左右滑动切换：左滑下一个标签 / 右滑上一个标签，页面与底栏均保持不变；点击切换逻辑不变 */
  const [contentEl, setContentEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!contentEl) return;
    return installSwipeTabs(contentEl);
  }, [contentEl]);

  if (loading && !user) return <PageLoading tip="正在校验登录状态…" minHeight={320} />;
  if (!user) return <Navigate to={`/login?redirect=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;

  const current = matchRoute(loc.pathname);
  if (!routeAllowedFor(current, hasPerm, user.roles || [])) {
    if (isAdmin) return <Navigate to="/publish" replace />;
    if (isTeacher) return <Navigate to="/teacher-overview" replace />;
    return <ErrorResult status={403} subTitle="当前角色无权访问该页面" />;
  }

  /* 答题页全屏让位 */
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
      : loc.pathname === '/reports'
        ? '历史评分报告'
        : loc.pathname.startsWith('/practice/')
          ? '题库日常刷题'
          : loc.pathname.startsWith('/wrong/practice')
            ? '错题重写练习'
            : loc.pathname.startsWith('/teacher-members/')
              ? '学员个人主页'
              : loc.pathname === '/teacher-notices'
                ? '消息通知'
                : current?.menu?.label || items.find((i) => i.key === current?.parent)?.label || '桂警考试平台';
  const isHome = loc.pathname === '/hall' || loc.pathname === '/publish' || loc.pathname === '/ai-bank';
  const TOP_LEVEL_PATHS = new Set([
    '/hall',
    '/wrong',
    '/leaderboard',
    '/me',
    '/publish',
    '/ai-bank',
    '/workbench',
    '/anomalies',
    '/teacher-overview',
    '/teacher-members',
    '/teacher-ai'
  ]);
  const isTopLevel = TOP_LEVEL_PATHS.has(loc.pathname);
  /* 教师端首页（全班学情）「反馈问题」与学生端、管理员端统一放在右上角 */
  const showFeedbackEntry = isTeacher && loc.pathname === '/teacher-overview';

  const handleBack = () => {
    if (window.history.length > 1) nav(-1);
    else nav(isAdmin ? '/publish' : isTeacher ? '/teacher-overview' : '/hall');
  };

  return (
    <div className="m-shell">
      {!isHome && (
        <header className={`m-topbar kb-topbar${showFeedbackEntry ? ' kb-topbar-action' : ''}`}>
          {!isTopLevel ? (
            <button type="button" className="kb-top-btn" aria-label="返回" onClick={handleBack}>
              <LeftOutlined />
            </button>
          ) : (
            <span style={{ width: 36, flex: '0 0 auto' }} />
          )}
          <div className="m-title">{crumb}</div>
          {showFeedbackEntry ? (
            <div className="kb-topbar-feedback">
              <SupportLauncher />
            </div>
          ) : (
            <span style={{ width: 36, flex: '0 0 auto' }} />
          )}
        </header>
      )}

      <main className={`m-content${isHome ? ' m-content-home' : ''}`} ref={setContentEl}>
        <Outlet />
      </main>

      {/* 三端分流底部导航（无紫蓝渐变，教师端全部为正常平级按钮） */}
      <nav className="m-tabbar kb-tabbar" aria-label="主导航">
        {isAdmin ? (
          <>
            <NavLink to="/publish" className={() => `kb-tab${selected === '/publish' ? ' on' : ''}`}>
              <FileDoneOutlined />
              <span>发布</span>
            </NavLink>
            <NavLink to="/ai-bank" className={() => `kb-tab${selected === '/ai-bank' ? ' on' : ''}`}>
              <DatabaseOutlined />
              <span>方案题库</span>
            </NavLink>
            <NavLink to="/workbench" className={() => `kb-tab${selected === '/workbench' ? ' on' : ''}`}>
              <PlusOutlined />
              <span>发布组卷</span>
            </NavLink>
            <NavLink to="/anomalies" className={() => `kb-tab${selected === '/anomalies' ? ' on' : ''}`}>
              <AlertOutlined />
              <span>异常分析</span>
            </NavLink>
            <NavLink to="/me" className={() => `kb-tab${loc.pathname === '/me' ? ' on' : ''}`}>
              <UserOutlined />
              <span>我的</span>
            </NavLink>
          </>
        ) : isTeacher ? (
          <>
            <NavLink to="/teacher-overview" className={() => `kb-tab${selected === '/teacher-overview' ? ' on' : ''}`}>
              <BarChartOutlined />
              <span>学情</span>
            </NavLink>
            <NavLink to="/teacher-members" className={() => `kb-tab${selected === '/teacher-members' ? ' on' : ''}`}>
              <TeamOutlined />
              <span>学员</span>
            </NavLink>
            <NavLink to="/teacher-ai" className={() => `kb-tab${selected === '/teacher-ai' ? ' on' : ''}`}>
              <RobotOutlined />
              <span>AI 助手</span>
            </NavLink>
            <NavLink to="/me" className={() => `kb-tab${loc.pathname === '/me' ? ' on' : ''}`}>
              <span style={{ position: 'relative', display: 'inline-flex' }}>
                <UserOutlined />
                {unreadNotices > 0 && <span className="kb-tab-dot">{unreadNotices}</span>}
              </span>
              <span>我的</span>
            </NavLink>
          </>
        ) : (
          <>
            <NavLink to="/hall" className={() => `kb-tab${selected === '/hall' ? ' on' : ''}`}>
              <HomeOutlined />
              <span>题库</span>
            </NavLink>
            <NavLink to="/wrong" className={() => `kb-tab${selected === '/wrong' ? ' on' : ''}`}>
              <BookOutlined />
              <span>错题</span>
            </NavLink>
            <NavLink to="/leaderboard" className={() => `kb-tab${selected === '/leaderboard' ? ' on' : ''}`}>
              <TrophyOutlined />
              <span>榜单</span>
            </NavLink>
            <NavLink to="/me" className={() => `kb-tab${loc.pathname === '/me' ? ' on' : ''}`}>
              <UserOutlined />
              <span>我的</span>
            </NavLink>
          </>
        )}
      </nav>
    </div>
  );
}

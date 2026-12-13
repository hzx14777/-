/**
 * 应用路由装配（约束规范 §12 路由守卫、§5.1 统一 404）
 * 路由表在 routes.tsx 中集中声明，此处只做组装，不再逐个手写路由。
 *
 * 移动端方案 D（2026-12-12）：
 * - 外壳按设备二选一（AppShell / MobileShell），URL 与路由完全不变；
 * - 每个路由元素交给 Adaptive 选择桌面页或移动变体，未适配页面在移动端走兜底页；
 * - `/me` 两端都有页面：移动端是「我的」，电脑端是「账号与显示设置」。
 *   早期电脑端访问直接回大厅，会让手机切到电脑版后丢失当前页面，现改为两端各自渲染。
 */
import { Navigate, Route, Routes } from 'react-router-dom';
import { ROUTES } from './routes';
import AppShell from './layouts/AppShell';
import MobileShell from './layouts/MobileShell';
import ErrorResult from './components/ErrorResult';
import Login from './pages/Login';
import SsoCallback from './pages/SsoCallback';
import GoogleCallback from './pages/GoogleCallback';
import Adaptive from './pages/Adaptive';
import Me from './pages/Me';
import MobileProfile from './pages/mobile/MobileProfile';
import { useDevice } from './device';

/** 「我的」：移动端渲染个人页，电脑端渲染账号与显示设置（含切回手机版入口） */
function MeRoute() {
  const { isMobile } = useDevice();
  return isMobile ? <MobileProfile /> : <Me />;
}

export default function App() {
  const { isMobile } = useDevice();
  const shell = isMobile ? <MobileShell /> : <AppShell />;

  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/sso/callback" element={<SsoCallback />} />
      {/* 谷歌登录回调：服务端只带回一次性票据，令牌在本页换取 */}
      <Route path="/sso/google" element={<GoogleCallback />} />
      <Route path="/" element={<Navigate to="/hall" replace />} />
      <Route element={shell}>
        {ROUTES.map((r) => (
          <Route key={r.path} path={r.path} element={<Adaptive desktop={r.element} mobile={r.mobile} />} />
        ))}
        <Route path="/me" element={<MeRoute />} />
        {/* 带参数路由缺参兜底：/exam、/result、/stats、/answer 不带 ID 时引导回大厅，
            而不是落进通配 404（旧书签或被截断的深链常见此形态） */}
        <Route path="/exam" element={<Navigate to="/hall" replace />} />
        <Route path="/result" element={<Navigate to="/hall" replace />} />
        <Route path="/answer" element={<Navigate to="/hall" replace />} />
        <Route path="/stats" element={<Navigate to="/hall" replace />} />
      </Route>
      <Route path="*" element={<ErrorResult status={404} />} />
    </Routes>
  );
}

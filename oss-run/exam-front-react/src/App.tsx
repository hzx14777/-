/**
 * 应用路由装配（端边界：学员端与教师端仅提供移动端；管理员端 PC 端与移动端联通、数据互通）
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
import { useSession } from './contexts/session';

/** 端判定：学员与教师强制移动端；管理员按实际设备在 PC 与移动端之间自动适配 */
function useEffectiveMobile(): boolean {
  const { isMobile } = useDevice();
  const { user } = useSession();
  const isAdmin = (user?.roles || []).includes('admin');
  if (user && !isAdmin) return true;
  return isMobile;
}

function MeRoute() {
  const effectiveMobile = useEffectiveMobile();
  return effectiveMobile ? <MobileProfile /> : <Me />;
}

export default function App() {
  const effectiveMobile = useEffectiveMobile();
  const shell = effectiveMobile ? <MobileShell /> : <AppShell />;

  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/sso/callback" element={<SsoCallback />} />
      <Route path="/sso/google" element={<GoogleCallback />} />
      <Route path="/" element={<Navigate to="/hall" replace />} />
      <Route element={shell}>
        {ROUTES.map((r) => (
          <Route key={r.path} path={r.path} element={<Adaptive desktop={r.element} mobile={r.mobile} />} />
        ))}
        <Route path="/me" element={<MeRoute />} />
        <Route path="/exam" element={<Navigate to="/hall" replace />} />
        <Route path="/result" element={<Navigate to="/hall" replace />} />
        <Route path="/answer" element={<Navigate to="/hall" replace />} />
        <Route path="/stats" element={<Navigate to="/hall" replace />} />
      </Route>
      <Route path="*" element={<ErrorResult status={404} />} />
    </Routes>
  );
}

/**
 * 移动端「我的」
 *
 * 只有移动端会挂载这个路由（PC 端不注册），因此不影响 PC 的菜单与导航。
 * 承载三件事：身份信息、常用入口、端切换与退出。
 */
import { Avatar, Button } from 'antd';
import {
  BookOutlined,
  DashboardOutlined,
  DesktopOutlined,
  LogoutOutlined,
  RightOutlined,
  UserOutlined
} from '@ant-design/icons';
import { NavLink } from 'react-router-dom';
import { useSession } from '../../contexts/session';
import { useDevice } from '../../device';
import { dict } from '../../constants/dictionary';
import { menuItems } from '../../routes';

/** 端偏好中文名，与 device.tsx 的 DevicePref 对应 */
const PREF_LABEL: Record<string, string> = { auto: '自动判定', mobile: '手机版', desktop: '电脑版' };

export default function MobileProfile() {
  const { user, signOut, hasPerm } = useSession();
  const { setPref, pref } = useDevice();

  if (!user) return null;

  const roleLabel = dict('role', user.roles?.[0]).label || '学员';
  const items = menuItems(hasPerm);

  return (
    <>
      <div className="m-card">
        <div className="m-profile">
          <Avatar size={54} style={{ background: user.avatarColor || '#1657D6', flex: '0 0 auto' }} icon={<UserOutlined />} />
          <div className="info">
            <h2>{user.realName}</h2>
            <p>
              {roleLabel}
              {user.studentNo ? ` · ${user.studentNo}` : user.organizationId ? ` · ${user.organizationId}` : ''}
            </p>
            <p>{user.dept || '—'}</p>
          </div>
        </div>
      </div>

      <div className="m-card">
        <div className="m-card-title">常用入口</div>
        <NavLink className="m-list-row" to="/hall">
          <DashboardOutlined />
          <span className="sp">考试大厅</span>
          <RightOutlined />
        </NavLink>
        {hasPerm('wrongbook:manage') && (
          <NavLink className="m-list-row" to="/wrong">
            <BookOutlined />
            <span className="sp">错题本</span>
            <RightOutlined />
          </NavLink>
        )}
      </div>

      {items.filter((i) => !['/hall', '/wrong'].includes(i.key)).length > 0 && (
        <div className="m-card">
          <div className="m-card-title">
            其他功能
            <span className="m-sub">需在电脑端使用</span>
          </div>
          {items
            .filter((i) => !['/hall', '/wrong'].includes(i.key))
            .map((i) => (
              <NavLink key={i.key} className="m-list-row" to={i.key}>
                {i.icon}
                <span className="sp">{i.label}</span>
                <span className="val">电脑端</span>
                <RightOutlined />
              </NavLink>
            ))}
        </div>
      )}

      <div className="m-card">
        <div className="m-card-title">显示设置</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, lineHeight: 1.7, color: 'var(--yj-muted)' }}>
            当前按「{PREF_LABEL[pref] || '自动判定'}」渲染。
            判定依据是设备触控能力与屏幕宽度，同一账号可随时切换，切换后地址与登录状态不变。
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <Button block type="primary" icon={<DesktopOutlined />} onClick={() => setPref('desktop')}>
            使用电脑版
          </Button>
          <Button block onClick={() => setPref('auto')} disabled={pref === 'auto'}>
            恢复自动判定
          </Button>
        </div>
        <div className="m-hint" style={{ marginTop: 8 }}>
          切到电脑版后，顶部导航栏与账号菜单都会出现「切换回手机版」，可反复切换。
        </div>
      </div>

      <Button block size="large" danger icon={<LogoutOutlined />} onClick={() => signOut()}>
        退出登录
      </Button>

      <p className="m-hint" style={{ margin: '14px 2px 0', textAlign: 'center' }}>
        统一身份由认证中心提供 · 本平台不自建账号密码
        <br />
        v1.0 · 智慧警务五平台体系
      </p>
    </>
  );
}

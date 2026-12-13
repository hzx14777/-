/**
 * 桌面端「账号与显示设置」（/me 的电脑版）
 *
 * 为什么存在：/me 原本只有移动端页面，电脑版访问时直接回大厅。
 * 手机切到电脑版后地址仍是 /me，若继续 302 回大厅，用户会「切一下端就丢了当前页面」；
 * 而且电脑版外壳里也需要一个稳定位置放「切换回手机版」。
 * 因此这里用既有组件（PageContainer/Section/Descriptions）补一个轻量页面：
 * 身份信息 + 显示方式切换 + 退出登录，不引入新的接口与认证逻辑。
 */
import { Avatar, Button, Descriptions, Space, Tag, Typography } from 'antd';
import {
  DesktopOutlined,
  LogoutOutlined,
  MobileOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  UserOutlined
} from '@ant-design/icons';
import { useSession } from '../contexts/session';
import { useDeviceSwitch } from '../components/DeviceSwitch';
import PageContainer from '../components/PageContainer';
import Section from '../components/Section';
import { dict } from '../constants/dictionary';

/** 偏好中文名，与 device.tsx 的 DevicePref 对应（去掉「手动指定」长句，避免窄屏换行） */
const PREF_LABEL: Record<string, string> = {
  auto: '自动判定',
  mobile: '手机版（手动）',
  desktop: '电脑版（手动）'
};

export default function Me() {
  const { user, signOut } = useSession();
  const { mode, pref, isPhone, toMobile, toDesktop, toAuto } = useDeviceSwitch();

  if (!user) return null;

  const roleLabel = dict('role', user.roles?.[0]).label || '学员';
  const permCount = (user.permissions || []).length;

  return (
    <PageContainer
      title="账号与显示设置"
      description="查看当前身份与权限，并在手机版 / 电脑版之间切换。切换只改变布局，地址、登录状态与业务数据都不受影响。"
    >
      <Section title="身份信息">
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 14 }}>
          <Avatar size={52} style={{ background: user.avatarColor || '#1657D6' }} icon={<UserOutlined />} />
          <div>
            <div style={{ fontSize: 16, fontWeight: 600, color: '#16202E' }}>{user.realName}</div>
            <div style={{ marginTop: 4 }}>
              <Tag color="blue">{roleLabel}</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {user.account || user.studentNo || user.userId}
              </Typography.Text>
            </div>
          </div>
        </div>
        <Descriptions column={2} size="small">
          <Descriptions.Item label="登录账号">{user.account || '—'}</Descriptions.Item>
          <Descriptions.Item label="学号 / 工号">{user.studentNo || '—'}</Descriptions.Item>
          <Descriptions.Item label="所属部门">{user.dept || '—'}</Descriptions.Item>
          <Descriptions.Item label="组织 / 班级">
            {user.organizationId || '—'}
            {user.classId ? ` · ${user.classId}` : ''}
          </Descriptions.Item>
          <Descriptions.Item label="权限点" span={2}>
            {permCount} 项（{roleLabel}角色，与「菜单可见性 + 服务端鉴权」同一份权限表）
          </Descriptions.Item>
        </Descriptions>
      </Section>

      <Section title="显示方式">
        <Descriptions column={2} size="small" style={{ marginBottom: 14 }}>
          <Descriptions.Item label="当前布局">{mode === 'mobile' ? '手机版' : '电脑版'}</Descriptions.Item>
          <Descriptions.Item label="端偏好">{PREF_LABEL[pref] || pref}</Descriptions.Item>
          <Descriptions.Item label="设备识别" span={2}>
            {isPhone ? '当前设备为手机形态（触控或移动浏览器），可随时切回手机版' : '当前设备为电脑，默认使用电脑版布局'}
          </Descriptions.Item>
        </Descriptions>

        <Space wrap>
          {mode === 'desktop' && (
            <Button type="primary" icon={<MobileOutlined />} onClick={toMobile}>
              {isPhone ? '切换回手机版' : '切换到手机版视图'}
            </Button>
          )}
          {mode === 'mobile' && (
            <Button type="primary" icon={<DesktopOutlined />} onClick={toDesktop}>
              切换到电脑版
            </Button>
          )}
          <Button icon={<ReloadOutlined />} onClick={toAuto} disabled={pref === 'auto'}>
            恢复自动判定
          </Button>
        </Space>

        <div style={{ marginTop: 12, fontSize: 12, lineHeight: 1.8, color: '#6B7A90' }}>
          切换后地址与登录状态保持不变；考试作答数据保存在服务端，换端后重新进入同一答卷即可继续。
          电脑上切到手机版会按 430px 设备框居中展示，同一套页面与操作位置，可直接用鼠标完成手机端联调。
        </div>
      </Section>

      <Section title="会话">
        <Space direction="vertical" size={10}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            <SafetyCertificateOutlined /> 统一身份由认证中心提供，退出后需重新登录。
          </Typography.Text>
          <Button danger icon={<LogoutOutlined />} onClick={() => signOut()}>
            退出登录
          </Button>
        </Space>
      </Section>
    </PageContainer>
  );
}

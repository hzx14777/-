/**
 * 移动端「我的」（支持上传头像、修改个人简介、修改密码；学员端内置历史解析报告入口，教师端内置消息通知插件）
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Avatar, Button, Drawer, Input } from 'antd';
import {
  BellOutlined,
  CameraOutlined,
  EditOutlined,
  FileTextOutlined,
  LockOutlined,
  LogoutOutlined,
  RightOutlined,
  UserOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useSession } from '../../contexts/session';
import { dict } from '../../constants/dictionary';
import { endpoints } from '../../api';

export default function MobileProfile() {
  const { user, signOut } = useSession();
  const { message } = AntApp.useApp();
  const nav = useNavigate();

  const [profile, setProfile] = useState<{ avatarUrl: string; bio: string }>({ avatarUrl: '', bio: '' });
  const [notices, setNotices] = useState<any[]>([]);
  const [bioOpen, setBioOpen] = useState(false);
  const [bioDraft, setBioDraft] = useState('');
  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);

  const isAdmin = (user?.roles || []).includes('admin');
  const isTeacher = (user?.roles || []).includes('teacher') && !isAdmin;
  const isStudent = !isAdmin && !isTeacher;

  useEffect(() => {
    endpoints
      .v2GetProfile()
      .then((r: any) => {
        setProfile({ avatarUrl: r?.avatarUrl || '', bio: r?.bio || '专注警务网络安全与实战考核' });
        setBioDraft(r?.bio || '');
      })
      .catch(() => {});
    if (isTeacher) {
      endpoints.v2TeacherNotices().then((r: any) => setNotices(r.items || [])).catch(() => {});
    }
  }, [isTeacher]);

  if (!user) return null;

  const roleLabel = dict('role', user.roles?.[0]).label || '学员';
  const unread = notices.filter((n) => !n.read);

  const handleAvatarUpload = (ev: React.ChangeEvent<HTMLInputElement>) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) {
      message.warning('头像图片请控制在 2MB 以内');
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = String(reader.result || '');
      await endpoints.v2UpdateProfile({ avatarUrl: dataUrl });
      setProfile((prev) => ({ ...prev, avatarUrl: dataUrl }));
      message.success('头像已更新');
    };
    reader.readAsDataURL(f);
  };

  const saveBio = async () => {
    setSaving(true);
    try {
      const r = await endpoints.v2UpdateProfile({ bio: bioDraft });
      setProfile((prev) => ({ ...prev, bio: r.bio }));
      setBioOpen(false);
      message.success('个人简介已保存');
    } finally {
      setSaving(false);
    }
  };

  const savePwd = async () => {
    if (!oldPassword || !newPassword) {
      message.warning('请填写原密码与新密码');
      return;
    }
    if (newPassword.length < 6) {
      message.warning('新密码长度至少 6 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      message.warning('两次输入的新密码不一致');
      return;
    }
    setSaving(true);
    try {
      await endpoints.v2ChangePassword({ oldPassword, newPassword });
      message.success('密码修改成功，下次登录请使用新密码');
      setPwdOpen(false);
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {/* 个人信息卡（支持点击头像上传） */}
      <section className="m-card" style={{ padding: '20px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <label style={{ position: 'relative', cursor: 'pointer', flex: '0 0 auto' }} title="点击更换头像">
            <input type="file" accept="image/*" onChange={handleAvatarUpload} style={{ display: 'none' }} />
            <Avatar
              size={60}
              src={profile.avatarUrl || undefined}
              style={{ background: '#1677ff', color: '#fff', fontWeight: 700 }}
              icon={<UserOutlined />}
            />
            <span
              style={{
                position: 'absolute',
                right: -2,
                bottom: -2,
                width: 22,
                height: 22,
                borderRadius: '50%',
                background: '#1677ff',
                color: '#fff',
                border: '2px solid #fff',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 11
              }}
            >
              <CameraOutlined />
            </span>
          </label>

          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800, color: '#111827' }}>{user.realName}</h2>
              <span className="kb-tag blue">{roleLabel}</span>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: '#6b788e' }}>
              {user.dept || '桂警智慧考试平台'}
              {user.studentNo ? ` · ${user.studentNo}` : ''}
            </p>
            <p style={{ margin: '6px 0 0', fontSize: 12.5, color: '#4b5563' }}>
              {profile.bio}
            </p>
          </div>
        </div>
      </section>

      {/* 学员端专属：历史解析报告入口 */}
      {isStudent && (
        <section
          className="m-card"
          role="button"
          tabIndex={0}
          onClick={() => nav('/reports')}
          style={{ padding: '15px 16px', cursor: 'pointer' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <FileTextOutlined style={{ color: '#1677ff', fontSize: 18 }} />
              <b style={{ fontSize: 15, color: '#111827' }}>历史解析报告</b>
            </div>
            <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
          </div>
        </section>
      )}

      {/* 教师端专属：消息通知 */}
      {isTeacher && (
        <section
          className="m-card"
          role="button"
          tabIndex={0}
          onClick={() => nav('/teacher-notices')}
          style={{ padding: '15px 16px', cursor: 'pointer', borderColor: unread.length > 0 ? '#fde2c8' : '#eef2f7' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BellOutlined style={{ color: unread.length > 0 ? '#f97316' : '#1677ff', fontSize: 18 }} />
              <b style={{ fontSize: 15, color: '#111827' }}>消息通知</b>
              {unread.length > 0 && <span className="kb-tag red">{unread.length}</span>}
            </div>
            <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
          </div>
          {unread[0] && (
            <div style={{ fontSize: 12.5, color: '#6b788e', marginTop: 8, lineHeight: 1.5 }}>
              {unread[0].title}
            </div>
          )}
        </section>
      )}

      {/* 账号与资料设置 */}
      <div className="m-card" style={{ padding: '4px 16px' }}>
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '13px 0',
            borderBottom: '1px solid #f1f4f9',
            fontSize: 14,
            color: '#111827',
            cursor: 'pointer'
          }}
        >
          <input type="file" accept="image/*" onChange={handleAvatarUpload} style={{ display: 'none' }} />
          <CameraOutlined style={{ color: '#1677ff' }} />
          <span style={{ flex: 1, fontWeight: 600 }}>上传 / 更换头像</span>
          <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
        </label>

        <button
          type="button"
          onClick={() => {
            setBioDraft(profile.bio);
            setBioOpen(true);
          }}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '13px 0',
            border: 'none',
            borderBottom: '1px solid #f1f4f9',
            background: 'transparent',
            fontSize: 14,
            color: '#111827',
            cursor: 'pointer',
            textAlign: 'left'
          }}
        >
          <EditOutlined style={{ color: '#1677ff' }} />
          <span style={{ flex: 1, fontWeight: 600 }}>修改个人简介</span>
          <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
        </button>

        <button
          type="button"
          onClick={() => setPwdOpen(true)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '13px 0',
            border: 'none',
            background: 'transparent',
            fontSize: 14,
            color: '#111827',
            cursor: 'pointer',
            textAlign: 'left'
          }}
        >
          <LockOutlined style={{ color: '#1677ff' }} />
          <span style={{ flex: 1, fontWeight: 600 }}>修改登录密码</span>
          <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
        </button>
      </div>

      <Button
        block
        size="large"
        shape="round"
        danger
        icon={<LogoutOutlined />}
        style={{ marginTop: 14, height: 44, fontWeight: 600 }}
        onClick={() => signOut()}
      >
        退出登录
      </Button>

      {/* 修改简介抽屉 */}
      <Drawer
        open={bioOpen}
        onClose={() => setBioOpen(false)}
        placement="bottom"
        height="auto"
        title="修改个人简介"
        styles={{ body: { padding: '14px 16px 26px' } }}
      >
        <Input.TextArea
          rows={3}
          maxLength={120}
          showCount
          value={bioDraft}
          onChange={(e) => setBioDraft(e.target.value)}
          placeholder="介绍一下自己的专业方向或学习目标"
        />
        <Button type="primary" block shape="round" size="large" loading={saving} style={{ marginTop: 16 }} onClick={saveBio}>
          保存简介
        </Button>
      </Drawer>

      {/* 修改密码抽屉 */}
      <Drawer
        open={pwdOpen}
        onClose={() => setPwdOpen(false)}
        placement="bottom"
        height="auto"
        title="修改登录密码"
        styles={{ body: { padding: '14px 16px 26px' } }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Input.Password size="large" value={oldPassword} onChange={(e) => setOldPassword(e.target.value)} placeholder="请输入原密码" />
          <Input.Password size="large" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="请输入新密码（至少 6 位）" />
          <Input.Password size="large" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="请再次确认新密码" />
          <Button type="primary" block shape="round" size="large" loading={saving} onClick={savePwd}>
            确认修改密码
          </Button>
        </div>
      </Drawer>
    </>
  );
}

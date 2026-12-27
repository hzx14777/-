/**
 * 移动端「我的」（支持上传头像、修改个人简介、修改密码；学员端内置历史评分报告入口，教师端内置消息通知入口）
 *
 * 第 3 批优化：
 * - 修改密码改为带标签表单 + 实时规则清单（长度/大小写/数字/符号四项打勾），达标才可提交；改密成功后自动退出并用新密码登录
 * - 头像先压缩到 256×256 再上传，带上传中状态与失败提示
 * - 退出登录二次确认；资料加载失败给出重试，不再静默
 */
import { useEffect, useRef, useState } from 'react';
import { App as AntApp, Avatar, Button, Drawer, Input, Spin } from 'antd';
import {
  BellOutlined,
  CameraOutlined,
  CheckOutlined,
  EditOutlined,
  FileTextOutlined,
  IdcardOutlined,
  LockOutlined,
  LogoutOutlined,
  RightOutlined,
  TeamOutlined,
  UserAddOutlined,
  UserOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useSession } from '../../contexts/session';
import { dict } from '../../constants/dictionary';
import { endpoints } from '../../api';
import PageError from '../../components/PageError';

const AVATAR_SIZE = 256;
const AVATAR_MAX_MB = 10;

/** 前端等比居中裁剪并压缩为 256×256 JPEG，避免把原图 base64 直接塞进接口 */
function compressAvatar(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('请选择图片文件（JPG / PNG / WebP）'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const side = Math.min(img.width, img.height);
        if (!side) throw new Error('图片尺寸异常，请更换图片');
        const canvas = document.createElement('canvas');
        canvas.width = AVATAR_SIZE;
        canvas.height = AVATAR_SIZE;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('当前浏览器不支持图片压缩');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
        ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
        resolve(canvas.toDataURL('image/jpeg', 0.86));
      } catch (e) {
        reject(e instanceof Error ? e : new Error('图片处理失败'));
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解析失败，请更换图片'));
    };
    img.src = url;
  });
}

export default function MobileProfile() {
  const { user, signOut, reload } = useSession();
  const { message, modal } = AntApp.useApp();
  const nav = useNavigate();
  const fileRef = useRef<HTMLInputElement>(null);

  const [profile, setProfile] = useState<{ avatarUrl: string; bio: string }>({ avatarUrl: '', bio: '' });
  const [profileState, setProfileState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [profileReload, setProfileReload] = useState(0);
  const [notices, setNotices] = useState<any[]>([]);
  const [noticesError, setNoticesError] = useState(false);
  const [noticesReload, setNoticesReload] = useState(0);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [bioOpen, setBioOpen] = useState(false);
  const [bioDraft, setBioDraft] = useState('');
  const [nameOpen, setNameOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);

  const isAdmin = (user?.roles || []).includes('admin');
  const isTeacher = (user?.roles || []).includes('teacher') && !isAdmin;
  const isStudent = !isAdmin && !isTeacher;

  useEffect(() => {
    if (!user) return;
    let alive = true;
    setProfileState('loading');
    endpoints
      .v2GetProfile()
      .then((r: any) => {
        if (!alive) return;
        setProfile({ avatarUrl: r?.avatarUrl || '', bio: r?.bio || '' });
        setProfileState('ok');
      })
      .catch(() => {
        if (alive) setProfileState('error');
      });
    return () => {
      alive = false;
    };
  }, [user, profileReload]);

  useEffect(() => {
    if (!isTeacher || !user) return;
    let alive = true;
    setNoticesError(false);
    endpoints
      .v2TeacherNotices()
      .then((r: any) => {
        if (alive) setNotices(r?.items || []);
      })
      .catch(() => {
        if (alive) setNoticesError(true);
      });
    return () => {
      alive = false;
    };
  }, [isTeacher, user, noticesReload]);

  if (!user) return null;

  const roleLabel = dict('role', user.roles?.[0]).label || '学员';
  const unread = notices.filter((n) => !n.read);
  const myClassNames =
    Array.isArray(user.classNames) && user.classNames.length
      ? user.classNames
      : user.className
        ? [user.className]
        : [];
  const classLine = isTeacher
    ? myClassNames.length
      ? `任教班级：${myClassNames.join('、')}`
      : ''
    : isAdmin
      ? myClassNames.length
        ? `管理班级：${myClassNames.join('、')}`
        : ''
      : myClassNames.length
        ? `所在班级：${myClassNames.join('、')}`
        : '';

  const handleAvatarUpload = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const f = ev.target.files?.[0];
    ev.target.value = '';
    if (!f || avatarBusy) return;
    if (f.size > AVATAR_MAX_MB * 1024 * 1024) {
      message.warning(`头像图片请控制在 ${AVATAR_MAX_MB}MB 以内`);
      return;
    }
    setAvatarBusy(true);
    try {
      const dataUrl = await compressAvatar(f);
      await endpoints.v2UpdateProfile({ avatarUrl: dataUrl });
      setProfile((prev) => ({ ...prev, avatarUrl: dataUrl }));
      message.success('头像已更新');
    } catch (e) {
      message.error(e instanceof Error ? e.message : '头像上传失败，请稍后重试');
    } finally {
      setAvatarBusy(false);
    }
  };

  const saveBio = async () => {
    setSaving(true);
    try {
      const r = await endpoints.v2UpdateProfile({ bio: bioDraft.trim() });
      setProfile((prev) => ({ ...prev, bio: r?.bio ?? bioDraft.trim() }));
      setBioOpen(false);
      message.success('个人简介已保存');
    } catch {
      message.error('个人简介保存失败，请检查网络后重试');
    } finally {
      setSaving(false);
    }
  };

  /* 与后端同口径：2–20 个字符，仅中文 / 字母 / 数字 / 间隔号·，不能为纯数字 */
  const nameTrimmed = nameDraft.trim();
  const nameValid = /^[\u4e00-\u9fa5A-Za-z0-9·]{2,20}$/.test(nameTrimmed) && !/^\d+$/.test(nameTrimmed);
  const nameChanged = nameTrimmed !== String(user.realName || '').trim();

  const saveName = async () => {
    if (!nameValid || !nameChanged || saving) return;
    setSaving(true);
    try {
      await endpoints.v2UpdateProfileName({ realName: nameTrimmed });
      await reload();
      setNameOpen(false);
      message.success('姓名已更新');
    } catch (e: any) {
      message.error(e?.message || '姓名修改失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  };

  /* 与后端 auth.checkPassword 同口径：≥10 位且同时含大写、小写、数字、符号（安全加固 2026-12-15） */
  const pwdRules = [
    { key: 'len', label: '10–128 位长度', ok: newPassword.length >= 10 && newPassword.length <= 128 },
    { key: 'case', label: '同时含大写与小写字母', ok: /[a-z]/.test(newPassword) && /[A-Z]/.test(newPassword) },
    { key: 'num', label: '含数字', ok: /[0-9]/.test(newPassword) },
    { key: 'sym', label: '含符号（如 !@#$%）', ok: /[^A-Za-z0-9]/.test(newPassword) }
  ];
  const rulesAllOk = pwdRules.every((r) => r.ok);
  const sameAsOld = !!newPassword && newPassword === oldPassword;
  const mismatch = !!confirmPassword && newPassword !== confirmPassword;
  const pwdReady =
    !!oldPassword && rulesAllOk && !sameAsOld && !!confirmPassword && !mismatch;

  const resetPwdForm = () => {
    setOldPassword('');
    setNewPassword('');
    setConfirmPassword('');
  };

  const savePwd = async () => {
    if (!pwdReady) return;
    setSaving(true);
    try {
      await endpoints.v2ChangePassword({ oldPassword, newPassword });
      message.success('密码修改成功，请使用新密码重新登录');
      setPwdOpen(false);
      resetPwdForm();
      /* 改密后旧会话立即失效，直接退出到登录页，避免后续请求 401 */
      await signOut();
    } catch (e: any) {
      message.error(e?.message || '密码修改失败，请确认原密码是否正确');
    } finally {
      setSaving(false);
    }
  };

  const confirmSignOut = () => {
    modal.confirm({
      title: '退出登录？',
      content: '退出后需要重新输入账号和密码才能进入考试平台。',
      okText: '退出登录',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => signOut()
    });
  };

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        onChange={handleAvatarUpload}
        style={{ display: 'none' }}
        aria-hidden="true"
        tabIndex={-1}
      />

      {/* 个人信息卡（支持点击头像上传） */}
      <section className="m-card" style={{ padding: '20px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <button
            type="button"
            className="m-pf-avatar-wrap"
            style={{ border: 'none', background: 'transparent', padding: 0, cursor: avatarBusy ? 'progress' : 'pointer' }}
            onClick={() => !avatarBusy && fileRef.current?.click()}
            aria-label={avatarBusy ? '头像上传中' : '更换头像'}
            disabled={avatarBusy}
          >
            <Avatar
              size={60}
              src={profile.avatarUrl || undefined}
              style={{ background: '#1677ff', color: '#fff', fontWeight: 700 }}
              icon={<UserOutlined />}
            />
            {avatarBusy ? (
              <span className="m-pf-avatar-busy">
                <Spin size="small" />
              </span>
            ) : (
              <span className="m-pf-avatar-edit" aria-hidden="true">
                <CameraOutlined />
              </span>
            )}
          </button>

          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800, color: '#111827' }}>{user.realName}</h2>
              <span className="kb-tag blue">{roleLabel}</span>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: '#667386' }}>
              {user.dept || '桂警智慧考试平台'}
              {user.studentNo ? ` · ${user.studentNo}` : ''}
            </p>
            {classLine && (
              <p style={{ margin: '3px 0 0', fontSize: 12.5, color: '#667386' }}>{classLine}</p>
            )}
            {profileState === 'loading' && !profile.bio ? (
              <p style={{ margin: '6px 0 0', fontSize: 12.5, color: '#8a97ad' }}>简介加载中…</p>
            ) : profile.bio ? (
              <p style={{ margin: '6px 0 0', fontSize: 12.5, color: '#4b5563', lineHeight: 1.55 }}>{profile.bio}</p>
            ) : (
              <p style={{ margin: '6px 0 0', fontSize: 12.5, color: '#8a97ad' }}>还没有填写个人简介</p>
            )}
          </div>
        </div>
        {profileState === 'error' && (
          <PageError
            compact
            title="个人资料加载失败"
            description="头像与简介可能不是最新，可重试"
            onRetry={() => setProfileReload((k) => k + 1)}
            style={{ marginTop: 12, marginBottom: 0 }}
          />
        )}
      </section>

      {/* 学员端专属：历史评分报告入口 */}
      {isStudent && (
        <section
          className="m-card"
          role="button"
          tabIndex={0}
          onClick={() => nav('/reports')}
          onKeyDown={(e) => e.key === 'Enter' && nav('/reports')}
          style={{ padding: '15px 16px', cursor: 'pointer' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <FileTextOutlined style={{ color: '#1677ff', fontSize: 18 }} />
              <b style={{ fontSize: 15, color: '#111827' }}>历史评分报告</b>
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
          onKeyDown={(e) => e.key === 'Enter' && nav('/teacher-notices')}
          style={{ padding: '15px 16px', cursor: 'pointer', borderColor: unread.length > 0 ? '#fde2c8' : '#eef2f7' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BellOutlined style={{ color: unread.length > 0 ? '#f97316' : '#1677ff', fontSize: 18 }} />
              <b style={{ fontSize: 15, color: '#111827' }}>消息通知</b>
              {unread.length > 0 && <span className="m-badge warn">{unread.length}</span>}
            </div>
            <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
          </div>
          {noticesError ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setNoticesReload((k) => k + 1);
              }}
              style={{ marginTop: 8, border: 'none', background: 'transparent', padding: 0, fontSize: 12.5, color: '#c2410c', fontWeight: 600, cursor: 'pointer' }}
            >
              通知加载失败，点击重试
            </button>
          ) : (
            unread[0] && (
              <div style={{ fontSize: 12.5, color: '#667386', marginTop: 8, lineHeight: 1.5 }}>{unread[0].title}</div>
            )
          )}
        </section>
      )}

      {/* 管理员端专属：创建学员 / 教师账号（管理员端不另设班级） */}
      {isAdmin && (
        <div className="m-card" style={{ padding: '4px 16px' }}>
          <button type="button" className="m-pf-link-row" onClick={() => nav('/accounts/create')}>
            <UserAddOutlined style={{ color: '#1677ff', fontSize: 17 }} />
            <span className="m-pf-link-main">
              <b>创建学员 / 教师账号</b>
              <em>填写姓名、账号与班级即可开通，当前仅开放 26网安二区</em>
            </span>
            <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
          </button>
          <button
            type="button"
            className="m-pf-link-row"
            style={{ borderBottom: 'none' }}
            onClick={() => nav('/accounts/import')}
          >
            <TeamOutlined style={{ color: '#1677ff', fontSize: 17 }} />
            <span className="m-pf-link-main">
              <b>批量导入账号</b>
              <em>使用 CSV 模板批量创建或更新学员 / 教师账号</em>
            </span>
            <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
          </button>
        </div>
      )}

      {/* 账号与资料设置 */}
      <div className="m-card" style={{ padding: '4px 16px' }}>
        {isStudent && (
          <button
            type="button"
            onClick={() => {
              setNameDraft(user.realName || '');
              setNameOpen(true);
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
            <IdcardOutlined style={{ color: '#1677ff' }} />
            <span style={{ flex: 1, fontWeight: 600 }}>修改姓名</span>
            <span style={{ fontSize: 12.5, color: '#8a97ad', maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {user.realName}
            </span>
            <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
          </button>
        )}

        <button
          type="button"
          onClick={() => !avatarBusy && fileRef.current?.click()}
          disabled={avatarBusy}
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
          <CameraOutlined style={{ color: '#1677ff' }} />
          <span style={{ flex: 1, fontWeight: 600 }}>{avatarBusy ? '头像上传中…' : '上传 / 更换头像'}</span>
          <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
        </button>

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
          onClick={() => {
            resetPwdForm();
            setPwdOpen(true);
          }}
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
        onClick={confirmSignOut}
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
        styles={{ body: { padding: '14px 16px calc(26px + env(safe-area-inset-bottom))' } }}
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

      {/* 修改姓名抽屉（仅学员可见） */}
      <Drawer
        open={nameOpen}
        onClose={() => !saving && setNameOpen(false)}
        placement="bottom"
        height="auto"
        title="修改姓名"
        styles={{ body: { padding: '14px 16px calc(26px + env(safe-area-inset-bottom))' } }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div className="m-pwd-field">
            <label htmlFor="pf-real-name">新姓名</label>
            <Input
              id="pf-real-name"
              size="large"
              maxLength={20}
              showCount
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onPressEnter={() => saveName()}
              placeholder="请输入新的姓名（2–20 个字符）"
            />
          </div>
          <p style={{ margin: 0, fontSize: 12, color: '#667386', lineHeight: 1.6 }}>
            姓名会同步显示在教师端成员列表、排行榜与成绩记录中；仅支持中文、字母、数字与间隔号「·」，2–20 个字符，不能为纯数字。
          </p>
          {!!nameTrimmed && !nameValid && (
            <p className="m-pwd-err" style={{ margin: 0 }}>
              请输入 2–20 个字符的中文、字母或数字（不能为纯数字或含特殊符号）
            </p>
          )}
          <Button
            type="primary"
            block
            shape="round"
            size="large"
            disabled={!nameValid || !nameChanged}
            loading={saving}
            onClick={saveName}
          >
            保存姓名
          </Button>
        </div>
      </Drawer>

      {/* 修改密码抽屉：带标签字段 + 实时规则清单 */}
      <Drawer
        open={pwdOpen}
        onClose={() => !saving && setPwdOpen(false)}
        placement="bottom"
        height="auto"
        title="修改登录密码"
        styles={{ body: { padding: '14px 16px calc(26px + env(safe-area-inset-bottom))' } }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
          <div className="m-pwd-field">
            <label htmlFor="pf-old-pwd">原密码</label>
            <Input.Password
              id="pf-old-pwd"
              size="large"
              autoComplete="current-password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              placeholder="请输入当前使用的密码"
            />
          </div>

          <div className="m-pwd-field">
            <label htmlFor="pf-new-pwd">新密码</label>
            <Input.Password
              id="pf-new-pwd"
              size="large"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="至少 10 位，含大小写字母、数字和符号"
            />
            <ul className="m-pwd-rules" aria-label="新密码规则">
              {pwdRules.map((r) => (
                <li key={r.key} className={r.ok ? 'on' : ''}>
                  <i aria-hidden="true">{r.ok && <CheckOutlined />}</i>
                  <span>{r.label}</span>
                </li>
              ))}
            </ul>
            {sameAsOld && <p className="m-pwd-err">新密码不能与原密码相同</p>}
          </div>

          <div className="m-pwd-field">
            <label htmlFor="pf-confirm-pwd">确认新密码</label>
            <Input.Password
              id="pf-confirm-pwd"
              size="large"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="请再次输入新密码"
            />
            {mismatch && <p className="m-pwd-err">两次输入的新密码不一致</p>}
          </div>

          <p style={{ margin: 0, fontSize: 12, color: '#667386', lineHeight: 1.6 }}>
            修改成功后需要使用新密码重新登录。
          </p>

          <Button
            type="primary"
            block
            shape="round"
            size="large"
            disabled={!pwdReady}
            loading={saving}
            onClick={savePwd}
          >
            确认修改密码
          </Button>
        </div>
      </Drawer>
    </>
  );
}

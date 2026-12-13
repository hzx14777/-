/**
 * 谷歌登录回调页（/yj/sso/google）
 *
 * 服务端在 /sso/google/callback 完成 code 换 token、ID Token 验签与本地会话建立，
 * 只把一个 2 分钟有效、单次使用、绑定浏览器的票据带回前端；本页用它换平台访问令牌，
 * 令牌同样只落 sessionStorage（§7.4 令牌不落 URL、不进 localStorage）。
 */
import { useEffect, useRef, useState } from 'react';
import { Button, Typography } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { setAccess, setStoredUser } from '../api/request';
import { useSession } from '../contexts/session';
import { appPath, stripBase } from '../env';
import { PageLoading } from '../components';

export default function GoogleCallback() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { reload } = useSession();
  const [err, setErr] = useState('');
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const ticket = params.get('ticket') || '';
    if (!ticket) {
      setErr('缺少登录票据，请返回登录页重试');
      return;
    }
    (async () => {
      try {
        /* 不走统一 request 封装：这里的失败要原地提示，而不是被踢回登录页 */
        const res = await fetch('/api/v1/auth/google/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ ticket })
        });
        const j = await res.json();
        if (j.code !== 'OK' || !j.data?.accessToken) throw new Error(j.message || '谷歌登录失败');
        setAccess(j.data.accessToken);
        setStoredUser(j.data.user);
        await reload();
        let back = stripBase(String(j.data.redirect || '/hall')) || '/hall';
        /* 教师端收敛：默认大厅对其不可见，落到考试管理 */
        if ((j.data.user?.roles || []).includes('teacher') && (back === '/hall' || back === '/wrong')) back = '/manage';
        nav(back, { replace: true });
      } catch (e) {
        setErr((e as Error)?.message || '谷歌登录失败');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (err) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
        <Typography.Text type="danger">{err}</Typography.Text>
        <Button type="primary" onClick={() => (window.location.href = appPath('/login'))}>
          返回登录页
        </Button>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <PageLoading tip="正在完成谷歌账号登录…" minHeight={200} />
    </div>
  );
}

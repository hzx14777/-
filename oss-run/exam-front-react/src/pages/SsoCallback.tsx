/**
 * SSO 授权码回调页（§7.2 推荐登录流程第 3-5 步：授权码换令牌 → 建立本地短期会话）
 *
 * 令牌交换与用户信息读取全部由服务端完成，前端只接收短期凭证（§7.4 Access Token 不落 URL）。
 * App 形态（P1-10）：系统浏览器授权后经自定义 scheme 回跳进本页（路由 /sso/callback，basename 为 /），
 * 换票响应体带 refreshToken，由 applySessionPayload 写入原生安全存储，不依赖 Cookie。
 */
import { useEffect, useRef, useState } from 'react';
import { Button, Typography } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { endpoints } from '../api';
import { applySessionPayload } from '../api/request';
import { appPath, stripBase } from '../env';
import { useSession } from '../contexts/session';
import { PageLoading } from '../components';

export default function SsoCallback() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { reload } = useSession();
  const [err, setErr] = useState('');
  /* 同一视图可能连续收到多次回跳（重试 / 重新授权），以 code|state 为键去重；
   * 既防 StrictMode 双执行把一次性授权码消费两次，也允许新参数重新发起换票 */
  const handledKey = useRef('');
  const code = params.get('code') || '';
  const state = params.get('state') || '';

  useEffect(() => {
    if (!code || !state) {
      setErr('回调参数缺失（code / state），请返回登录页重新发起统一认证');
      return;
    }
    const key = `${code}|${state}`;
    if (handledKey.current === key) return;
    handledKey.current = key;
    setErr('');
    (async () => {
      try {
        const r = await endpoints.ssoExchange(code, state);
        /* Web：响应体只有短期访问令牌，刷新令牌由服务端写入 httpOnly Cookie；
         * App 壳（shell）：响应体含 refreshToken，applySessionPayload 会顺带写入原生安全存储 */
        await applySessionPayload(r);
        await reload();
        /* 登录前的地址可能带 basename 前缀（Web 为 /yj，App 为 /），这里统一剥掉，避免 /yj/yj/xxx */
        let back = stripBase(String(r.redirect || '/hall')) || '/hall';
        /* 教师端收敛：默认大厅对其不可见，落到考试管理 */
        if ((r.user?.roles || []).includes('teacher') && (back === '/hall' || back === '/wrong')) back = '/manage';
        nav(back, { replace: true });
      } catch (e: unknown) {
        setErr((e as Error)?.message || '登录失败');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, state]);

  if (err) {
    return (
      <div className="yj-center-page is-column">
        <Typography.Text type="danger">{err}</Typography.Text>
        <Button type="primary" onClick={() => (window.location.href = appPath('/login'))}>
          返回重新登录
        </Button>
      </div>
    );
  }

  return (
    <div className="yj-center-page">
      <PageLoading tip="正在完成统一登录…" minHeight={200} />
    </div>
  );
}

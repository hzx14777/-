/**
 * 登录页（§2.2 / §7.1：不自建账号密码体系，凭据校验由服务端/认证中心完成）
 *
 * 2026-11 视觉改版：参照参考图（GitHub 登录页）的深色居中版式重做——
 * 顶部盾形标识与标题居中，中部为账号口令表单（联调模式走 /auth/password/login），
 * 底部为首次使用提示。
 *
 * 2026-11-06 精简：移除「或者」分隔线与全部第三方/备用登录入口
 * （继续使用密码、继续使用 Google、继续使用 Apple），页面仅保留账号登录表单。
 *
 * 2026-11-07 双通道登录标识：同一输入框支持「用户名」或「邮箱」两种写法，
 * 提示文案、标签、前端校验与错误提示同步调整；提交字段名、接口、会话写入、
 * 回跳处理以及其余全部交互逻辑保持原样不变。
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { message } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { applySessionPayload, clientCredentials, clientHeaders } from '../api/request';
import { endpoints } from '../api';
import { useSession } from '../contexts/session';
import { pageIn } from '../utils/motion';
import { openExternal } from '../native/bridge';
import { config, aiReady, stripBase } from '../env';
import { offlineLogin } from 'virtual:offline-bridge';
import { startAiLogin } from '../api/aiChannel';

/** 邮箱通道识别：含 @ 即按邮箱校验；用户名通道保持原有宽松规则（学号 / 工号 / 管理员账号均可） */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isEmailChannel = (v: string) => v.includes('@');

/** 盾形平台标识（描边风格，对应参考版式顶部居中的白色 Logo） */
function ShieldMark() {
  return (
    <svg width="56" height="64" viewBox="0 0 26 30" aria-hidden="true" fill="none">
      <path
        d="M13 1.5 24 6v8.2c0 7-4.7 12-11 14.3C6.7 26.2 2 21.2 2 14.2V6l11-4.5Z"
        stroke="#e6edf3"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path d="m8.6 14.6 3.1 3.1 6-6.3" stroke="#e6edf3" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function Login() {
  const nav = useNavigate();
  const { reload } = useSession();
  const [params] = useSearchParams();
  /* 入口可能带 basename 前缀（request.ts 用 location.pathname 回填），交还路由前要剥掉 */
  const redirect = stripBase(params.get('redirect') || '/hall') || '/hall';
  const ref = useRef<HTMLDivElement>(null);
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [ssoBusy, setSsoBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    pageIn(ref.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 表单直登：口令校验在服务端（联调模式），前端只接收短期凭证。
   * 长期凭证：Web 形态经 httpOnly Cookie 下发（§7.2.4）；App 壳形态由服务端在响应体返回 refreshToken，
   * 经 applySessionPayload 存入原生安全存储（P1-03 / P1-04）。
   * 这里刻意不走 api() 封装：凭据错误会返回 AUTH_REQUIRED，全局拦截器会把它当成「会话失效」
   * 触发回统一登录的重定向，而登录页需要的是就地显示错误提示，不是刷新页面。
   */
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setErr('');
    const loginId = account.trim();
    if (!loginId) {
      setErr('请输入用户名或邮箱');
      return;
    }
    /* 含 @ 视为邮箱通道：先做格式校验，避免把明显写错的邮箱送到服务端；用户名通道不做格式限制 */
    if (isEmailChannel(loginId) && !EMAIL_RE.test(loginId)) {
      setErr('邮箱格式不正确，请检查后重试');
      return;
    }
    if (!password) {
      setErr('请输入密码');
      return;
    }
    setBusy(true);
    try {
      let j: any;
      if (config.offlineDemo) {
        /* 离线演示模式：账号校验与令牌签发全部在本地完成（内置演示账号，无需联网） */
        j = await offlineLogin(loginId, password, redirect);
      } else {
        /* 登录与后续判分、报告均以服务端为准 */
        const res = await fetch(`${config.apiBaseUrl}/api/v1/auth/password/login`, {
          method: 'POST',
          headers: clientHeaders({ 'Content-Type': 'application/json' }),
          credentials: clientCredentials(),
          body: JSON.stringify({ account: loginId, password, redirect })
        });
        j = await res.json();
      }
      if (j.code !== 'OK') {
        setErr(j.message || '登录失败，请稍后重试');
        setBusy(false);
        return;
      }
      const r = j.data;
      await applySessionPayload(r);
      const roles: string[] = r.user?.roles || [];
      /*
       * 混合模式（离线数据 + 在线 AI / 在线数据同步）：离线登录成功后，后台用同一账号口令静默换一份
       * 在线令牌（只写入 AI 专属存储，不影响离线会话）。学生账号开启 VITE_DATA_SYNC 时同样需要换票，
       * 以便刷题/交卷写入在线 BFF 并让教师端其他设备立即看到。超时/失败静默忽略，自动回退离线数据。
       */
      if (
        config.offlineDemo &&
        aiReady &&
        (config.dataSync || roles.includes('teacher') || roles.includes('admin'))
      ) {
        /* 后台静默换票（不 await，避免无网络时拖慢离线登录）；在线接口请求会自动等待该任务完成 */
        void startAiLogin(loginId, password, String(r.redirect || '/hall'));
      }
      await reload();
      /* 登录前的地址可能带 basename 前缀（Web 为 /yj，App 为 /），统一剥掉，避免 /yj/yj/xxx */
      let target = stripBase(String(r.redirect || '/hall')) || '/hall';
      /* 教师端已收敛为「查看学生考试情况 + 成绩」：默认大厅对其不可见，
         若落点是大厅（默认或无显式深链），改到考试管理；显式深链仍尊重用户去向。 */
      if (roles.includes('admin') && (target === '/hall' || target === '/wrong')) target = '/publish';
      else if (roles.includes('teacher') && (target === '/hall' || target === '/wrong')) target = '/teacher-overview';
      nav(target, { replace: true });
    } catch (ex: unknown) {
      setErr((ex as Error)?.message || '登录失败，请稍后重试');
      setBusy(false);
    }
  };

  /**
   * 统一认证登录（P1-10 App 回跳协议）
   * 壳形态：向 BFF 取 platform=app 的授权地址（redirect_uri 为 YJ_SSO_APP_REDIRECTS 白名单内的自定义 scheme），
   * 用系统浏览器打开（桥 openExternal）——学校认证中心 / 谷歌等 IdP 都需要系统级浏览器，WebView 内不可完成；
   * 授权完成后认证中心 302 到 cn.edu.jy.exam://sso/callback?code&state，原生壳回传 openUrl 事件，
   * 由 App 的 useNativeDeepLink 落到 /sso/callback 完成换票（见 SsoCallback.tsx）。
   * Web 形态不渲染本入口（保持现有账号登录基线，避免 Web UI 回归）。
   */
  const goSso = async () => {
    if (ssoBusy || busy) return;
    setErr('');
    setSsoBusy(true);
    try {
      const r: any = await endpoints.ssoUrl(redirect || '/hall', false, 'app');
      const url = String(r?.authorizeUrl || '');
      if (!/^https?:\/\//i.test(url)) throw new Error('未获取到统一认证地址，请稍后重试');
      const opened = await openExternal(url);
      if (!opened) {
        setErr('无法打开系统浏览器完成统一认证，请检查系统设置后重试，或使用账号密码登录');
      }
    } catch (ex: unknown) {
      setErr((ex as Error)?.message || '统一认证登录失败，请稍后重试');
    } finally {
      setSsoBusy(false);
    }
  };

  return (
    <div className="gh-login" ref={ref}>
      <div className="gh-box">
        <ShieldMark />
        <h1>登录警院智慧考试平台</h1>

        {err && (
          <div className="gh-flash" role="alert">
            {err}
          </div>
        )}

        <form onSubmit={submit}>
          <label htmlFor="gh-acc">用户名或邮箱</label>
          <input
            id="gh-acc"
            name="account"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            placeholder="请输入用户名或邮箱"
            autoFocus
          />
          <div className="gh-pwd-row">
            <label htmlFor="gh-pwd">密码</label>
            <a className="gh-link" onClick={() => message.info('请联系教务管理员（服务热线 8501）重置密码')}>
              忘记密码?
            </a>
          </div>
          <input
            id="gh-pwd"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="请输入登录密码"
          />
          <button type="submit" className="gh-signin" disabled={busy || ssoBusy}>
            {busy ? '正在登录…' : '登 录'}
          </button>
        </form>

        {config.shell && !config.offlineDemo && (
          <>
            <div className="gh-or" aria-hidden="true">
              <span>或</span>
            </div>
            <button type="button" className="gh-sso" onClick={goSso} disabled={ssoBusy || busy}>
              {ssoBusy ? '正在打开系统浏览器…' : '统一认证登录'}
            </button>
            <p className="gh-sso-tip">将打开系统浏览器完成学校统一身份认证，完成后自动返回应用</p>
          </>
        )}

        <p className="gh-foot">
          {config.offlineDemo ? (
            <span>离线演示版 · 学员 2023011 / 教师 T1001 / 管理员 admin（密码 123456）</span>
          ) : (
            <>
              刚接触平台？
              <a className="gh-link" onClick={() => message.info('账号由教务统一发放，首次登录请联系教务管理员')}>
                账号由教务统一发放
              </a>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

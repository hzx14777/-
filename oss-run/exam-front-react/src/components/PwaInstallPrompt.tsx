/**
 * PWA 安装引导（P1-08）
 *
 * - 仅 Web 形态（!config.shell）且未以独立应用打开、且为安全上下文（HTTPS / localhost）时出现；
 * - Chromium：监听 beforeinstallprompt，点「安装」调用系统安装确认；
 * - iOS Safari：无安装事件，展示「分享 → 添加到主屏幕」提示；
 * - 点「暂不」后 30 天内不再提示（localStorage）；任何异常都静默不显示，不影响业务。
 */
import { useEffect, useState } from 'react';
import { config } from '../env';

const DISMISS_KEY = 'yj_pwa_install_dismissed_at';
const DISMISS_TTL = 30 * 24 * 3600 * 1000;
const IOS_TIP_DELAY_MS = 2500;

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const mq = typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches;
  return mq || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

function dismissedRecently(): boolean {
  try {
    const at = Number(localStorage.getItem(DISMISS_KEY) || 0);
    return at > 0 && Date.now() - at < DISMISS_TTL;
  } catch {
    return false;
  }
}

function isIosSafari(): boolean {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
}

export default function PwaInstallPrompt() {
  const [mode, setMode] = useState<'hidden' | 'prompt' | 'ios'>('hidden');
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    /* 壳形态、已安装形态、近期已关闭、非安全上下文：都不提示 */
    if (config.shell || isStandalone() || dismissedRecently()) return;
    if (typeof window === 'undefined' || !window.isSecureContext) return;

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as BeforeInstallPromptEvent);
      setMode('prompt');
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (isIosSafari()) {
      timer = setTimeout(() => setMode((m) => (m === 'hidden' ? 'ios' : m)), IOS_TIP_DELAY_MS);
    }

    const onInstalled = () => setMode('hidden');
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (mode === 'hidden') return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      /* 隐私模式 / 配额满时忽略 */
    }
    setMode('hidden');
  };

  const install = async () => {
    if (!installEvent) return;
    try {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;
      if (choice?.outcome === 'accepted') setMode('hidden');
      else dismiss();
    } catch {
      dismiss();
    }
    setInstallEvent(null);
  };

  return (
    <div className="yj-pwa-tip" role="region" aria-label="安装应用">
      <div className="yj-pwa-tip-icon" aria-hidden="true">
        <svg width="16" height="18" viewBox="0 0 26 30" fill="none">
          <path d="M13 1.5 24 6v8.2c0 7-4.7 12-11 14.3C6.7 26.2 2 21.2 2 14.2V6l11-4.5Z" stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
          <path d="m8.6 14.6 3.1 3.1 6-6.3" stroke="#c89b3c" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>
      <div className="yj-pwa-tip-text">
        <b>安装「警院考试」到桌面</b>
        <span>{mode === 'prompt' ? '像 App 一样一键打开，无需每次输入网址' : '点底部「分享」→「添加到主屏幕」即可安装'}</span>
      </div>
      <div className="yj-pwa-tip-actions">
        {mode === 'prompt' && (
          <button type="button" className="yj-pwa-tip-btn" onClick={install}>
            安装
          </button>
        )}
        <button type="button" className="yj-pwa-tip-btn ghost" onClick={dismiss}>
          暂不
        </button>
      </div>
    </div>
  );
}

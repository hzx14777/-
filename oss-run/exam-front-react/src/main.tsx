import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ConfigProvider, App as AntApp } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import App from './App';
import { config } from './env';
import { SessionProvider } from './contexts/session';
import { SyncProvider } from './contexts/sync';
import { DeviceProvider } from './device';
import { theme } from './constants/theme';
import { initNativeBridge } from './native/bridge';
import './styles.css';
import './mobile.css';
import './mobile-kaoshibao.css';

dayjs.locale('zh-cn');

/* P1-05：安装原生薄桥事件入口（Web 构建为 no-op）。必须在首屏渲染前，避免原生事件早于 JS 就绪而丢失 */
initNativeBridge();

/* P1-08：Service Worker 仅 Web 形态注册（壳形态资源内置、不走 SW；非安全上下文下浏览器不支持，直接跳过） */
if (!config.shell && !import.meta.env.DEV && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  });
}

/* §5.1 统一主题：令牌集中在 constants/theme.ts，平台特色仅通过业务组件表达 */
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN} theme={theme}>
      {/* message.top 让提示条落在页头之下：默认 8px 会压住外壳标题（两端页头都是 56~64px） */}
      <AntApp message={{ top: 64, maxCount: 1 }}>
        <DeviceProvider>
          <SessionProvider>
            <SyncProvider>
              {/* basename 随构建环境切换：Web 部署 /yj，App 打包 /（见 .env.app） */}
              <BrowserRouter basename={config.routerBase || '/'}>
                <App />
              </BrowserRouter>
            </SyncProvider>
          </SessionProvider>
        </DeviceProvider>
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>
);

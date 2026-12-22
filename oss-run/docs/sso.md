# SSO 接入说明（约束规范 §2、§7）

## 2.1 原则

- 本平台**不自建账号密码体系**：已删除原 `/api/v1/auth/login` 密码登录接口，登录唯一入口是统一认证中心（OAuth 2.1 授权码模式）。
- 用户身份（userId / studentNo / realName / roles / permissions / organizationId / classId）全部来自认证中心，本平台不维护密码、不注册用户。

## 7.1 授权流程

```
浏览器 → GET {认证中心}/authorize?response_type=code
         &client_id={YJ_SSO_CLIENT_ID}
         &redirect_uri={本平台}/yj/sso/callback
         &state={随机state}
       → 用户登录并同意授权
       → 302 回 {redirect_uri}?code=xxx&state=xxx
前端 SsoCallback → POST /api/v1/sso/exchange {code, state}
       → BFF 校验 state → POST {认证中心}/token（换 access_token + refresh_token）
       → GET {认证中心}/userinfo（拉取统一用户）
       → 建本地会话：access_token 回响应体，refresh_token 写入 httpOnly Cookie → 审计留痕
```

### 7.1.1 App 壳回跳流程（P1-10）

App 内没有持久浏览器会话，统一认证必须在**系统浏览器**完成（学校认证中心 / 谷歌等 IdP 不接受 WebView）：

```
App 登录页点「统一认证登录」
  → GET /api/v1/sso/url?platform=app&redirect=/hall（壳请求带 X-Client-Platform）
  → BFF 从 YJ_SSO_APP_REDIRECTS 白名单取 redirect_uri（cn.edu.jy.exam://sso/callback），
    state 记录 { redirect, platform:'app', redirectUri }
  → 前端用薄桥 openExternal(authorizeUrl) 打开系统浏览器
  → 用户在系统浏览器完成认证 → 认证中心 302 到 cn.edu.jy.exam://sso/callback?code=...&state=...
  → 原生壳（P2-04 / P3-04 / H-04）唤起 App 并经桥事件 openUrl 把 URL 交给 Web
  → Web 解析为站内路由 /sso/callback?code&state（src/native/deepLink.ts，basename 为 /）
  → SsoCallback 调 POST /api/v1/sso/exchange {code, state}（带 X-Client-Platform）
  → BFF 用 state 里的 redirectUri 换票、按 App 通道在响应体下发 refreshToken + redirect
  → 客户端存原生安全存储并进入 redirect（默认 /hall）
```

白名单校验：`/api/v1/sso/url?platform=app` 传入未登记的 `redirect_uri` 返回 400 `VALIDATION_ERROR`；mock 认证中心的 authorize / consent 同样按 `isAllowedRedirect` 拒绝未登记回调。真机上自定义 scheme 的注册与唤起属原生任务（Android `P2-04`、iOS `P3-04`、鸿蒙 `H-04`）。

## 7.2 环境配置

| 环境变量 | 说明 |
| --- | --- |
| YJ_SSO_MODE | `mock`（内置 Mock 认证中心，联调默认）/ `real`（对接真实认证中心） |
| YJ_SSO_BASE_URL | 认证中心基地址（real 模式必填） |
| YJ_SSO_CLIENT_ID | OAuth client_id |
| YJ_SSO_CLIENT_SECRET | OAuth client_secret（仅存服务端） |
| YJ_SSO_REDIRECT_PATH | 回调路径白名单，默认 `/yj/sso/callback` |
| YJ_SSO_REDIRECT_HOSTS | 额外允许的回调主机（逗号分隔），同源部署无需配置 |
| YJ_SSO_APP_REDIRECTS | App 回跳白名单（逗号分隔，自定义 scheme，逐字符匹配），默认 `cn.edu.jy.exam://sso/callback`；`/api/v1/sso/url?platform=app` 只能从这份白名单取 `redirect_uri` |
| YJ_SESSION_SECRET | 会话签名密钥；未配置时首次启动随机生成并落盘到 `yj-bff/data/.session-secret`（不入库） |
| YJ_CORS_ORIGINS | 允许跨域的 Web 前端源（逗号分隔），下发 `Access-Control-Allow-Credentials: true`；同源部署留空即可 |
| YJ_CORS_APP_ORIGINS | 允许跨域的 App 壳来源（逗号分隔），默认 `https://localhost,resource://rawfile`（Capacitor 两端统一 `https://localhost`，鸿蒙为 ArkWeb 实测来源）；**不**下发 `Allow-Credentials` |
| YJ_APP_ALLOW_INSECURE_HTTP | 置 `1` 时允许 App 通道经明文 HTTP 联调（仅本机调试，生产禁止；默认 App 通道非 HTTPS 直接 400 `INSECURE_TRANSPORT`） |

## 7.3 用户字段映射

认证中心 `/userinfo` 返回 → 本平台 `/api/v1/me`：

| 约束字段 | 本平台字段 | 说明 |
| --- | --- | --- |
| userId | userId | 全局唯一用户 ID（本地主键同值存储） |
| studentNo | studentNo | 学号 |
| realName | realName | 姓名 |
| roles | roles | `student / teacher / admin` 数组 |
| permissions | permissions | 平台按 §8 角色权限点表映射后返回 |
| organizationId | organizationId | 院系/组织 ID |
| classId | classId | 班级 ID |

## 7.4 Token 与会话安全

- `code` 一次性使用（5 分钟有效），`state` 服务端签发校验（防 CSRF）；回调地址必须在白名单内，否则拒绝下发授权码（§7.4）。
- access_token 有效期 2 小时，只存 `sessionStorage`（关闭标签页即失效）；refresh_token 有效期 7 天，只以 `HttpOnly + SameSite=Lax` Cookie 承载，前端 JS 读不到、也不落任何本地存储（§7.2.4）。
- `POST /api/v1/sso/refresh` 轮换 refresh_token（旧令牌立即失效，检测重放），响应体只回新的 access_token，新 refresh_token 经 `Set-Cookie` 下发。
- **App 会话通道（Android / iOS / 鸿蒙壳，v1.2.0 起）**：壳内页面 origin 为 `https://localhost`（鸿蒙为 ArkWeb 来源），与接口域不同站，`SameSite=Lax` Cookie 不会随请求发送，因此改走请求头 `X-Client-Platform: android|ios|harmony` 识别的响应体通道：
  - 仅当 `X-Client-Platform` 为三端之一且链路为 HTTPS 时，登录/换票/刷新在响应体下发 `refreshToken`（`lj_rt_...`）+ `refreshExpiresIn` + `platform`，**不设 Cookie**；App 头但非 HTTPS 返回 400 `INSECURE_TRANSPORT`（联调可临时设 `YJ_APP_ALLOW_INSECURE_HTTP=1`）。
  - 刷新只认请求体 `{ refreshToken }`，不读 Cookie；客户端把 refreshToken 存入原生安全存储（iOS Keychain / Android Keystore / 鸿蒙 asset），页面 JS 侧经薄桥 `YjNative.secureGet/Set/Remove` 访问，Web 形态该通道为空操作。
  - 旧 refreshToken 被再次提交（`revokedReason=rotated`）视为复用：吊销该用户全部有效会话（`reuse_detected`）并写审计。
  - 退出走 `POST /api/v1/sso/logout`（请求体 `{ refreshToken }`），仅吊销当前会话；Web 形态兼容 `/api/v1/auth/logout` 并清除 Cookie。
  - Web 端（缺省头或 `X-Client-Platform: web`）行为与上述 Cookie 通道完全一致，零改动。
- access_token 不写入 URL、不写日志；换票失败只记录状态码与认证中心返回的错误摘要。
- 登出：注销当前会话令牌 → （Web）清除 Cookie → 跳转认证中心 `end_session_url`（Mock 模式回落 `/yj/login`）；App 形态跳转统一退出地址，无则回登录页。

## 7.5 Mock 认证中心

`YJ_SSO_MODE=mock` 时，BFF 内置认证中心页面与协议端点：`/sso/oauth/authorize`（账号 + 口令登录页）、`POST /sso/oauth/consent`（校验口令并下发授权码）、`/sso/oauth/token`（换票）、`/sso/oauth/userinfo`（统一用户信息）。

口令只在认证中心侧校验，平台既不接收也不存储；联调环境初始口令由 `YJ_MOCK_PASSWORD` 指定（默认 `123456`，2026-12-13 起由 `Yj@2026` 变更）。早期版本用「测试账号列表」点选身份，属开发便利手段，已下线——列表把全量用户暴露给了未认证访问者。生产部署时设置 `YJ_SSO_MODE=real` 即切到论坛统一认证中心。

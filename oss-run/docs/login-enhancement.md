# 登录增强：预置凭据免输入登录 + 谷歌账号登录

> 适用版本：V1.7（2026-11-05）
> 涉及文件：`yj-bff/quick-login.js`、`yj-bff/google-auth.js`、`yj-bff/server.js`、
> `yj-bff/scripts/quick-login.js`、`exam-front-react/src/pages/{Login,SsoCallback,GoogleCallback}.tsx`

## 一、概览

登录页新增两条通道，原有「账号 + 口令」手工登录保持不变：

| 通道 | 入口 | 认证位置 | 口令是否经过浏览器 |
| --- | --- | --- | --- |
| 预置凭据（免输入） | 平台登录页「一键登录（auditor）」/ 认证中心页预填表单 | 本服务内置 Mock 认证中心 | 否，口令不出服务端 |
| 谷歌账号 | 平台登录页与认证中心页「使用谷歌账号登录」 | Google OAuth 2.0 | 否，由 Google 校验 |
| 手工口令（原路径） | 「前往统一认证中心登录」 | Mock 认证中心 | 是（表单提交，服务端只存 scrypt 哈希） |

「自动填充账号密码」在 Web 上有一个绕不开的事实：**只要浏览器要显示或提交某个口令，这个口令就已经到了前端**。
因此本实现不做「把口令写进前端配置」的假自动填充，而是把口令留在服务端，前端只拿一次性票据；
页面上的密码框看起来是已填好的掩码（`value` 为空、`placeholder` 为圆点），提交时携带的是票据而不是口令。

## 二、预置凭据（免输入登录）

### 2.1 安全模型

1. **口令零下发**：`config/quick-login.json` 只保存「账号 + 该账号当前口令的 scrypt 摘要」（与 `data/db.json` 中同一份摘要），
   不含明文、不含可逆密文；服务端用定长比较确认「预置凭据 = 该账号当前口令」。
2. **一次性票据**：页面渲染时签发 32 字节随机票据，TTL 120 秒、单次使用、绑定 `IP + User-Agent + OAuth state`。
   换浏览器、换设备、换 state 都无法使用；核销后立即从内存删除，重放返回 `QUICK_TICKET_INVALID`。
3. **失效保险**：账号被停用/锁定、或口令被 `account.js reset-password` 重置后，两边摘要不再相等，
   自动登录**立即失效**并回落到手工口令，需要重新 `bind`。这是有意设计：运维重置口令后旧钩子不应继续可用。
4. **可整体关闭**：`enabled=false` 或环境变量 `YJ_QUICK_LOGIN=0`，关闭后认证中心回到纯手工表单。
5. **可审计**：每次免输入登录写审计「统一认证登录」，明细标注「预置凭据（服务端托管，口令未下发浏览器）」。

### 2.2 数据流

```
浏览器                本服务                                 说明
  │  GET /sso/oauth/authorize?...&quick=1
  ├──────────────────►│ 校验 redirect_uri 白名单
  │                   │ 校验绑定（账号在用 + 摘要一致 + IP 白名单 + 限流）
  │◄──────────────────┤ HTML：账号已预填、密码框仅掩码占位、内嵌一次性票据
  │  POST /sso/oauth/consent {account, quickTicket, redirect_uri, state}
  ├──────────────────►│ 核销票据（单次/未过期/指纹一致/账号一致）→ 复核摘要
  │◄──────────────────┤ 302 /yj/sso/callback?code=…&state=…
  │  POST /api/v1/sso/exchange {code,state}
  ├──────────────────►│ code 换认证中心 token → userinfo → 签发平台令牌
  │◄──────────────────┤ accessToken（2h，仅 sessionStorage）+ httpOnly 刷新 Cookie
```

### 2.3 配置与运维

配置文件：`yj-bff/config/quick-login.json`（首次 `bind` 自动生成，权限 0600，已加入 `.gitignore`）

```json
{
  "enabled": true,
  "account": "auditor",
  "passwordHash": "scrypt$16384$8$1$…",
  "autoLogin": "quick",
  "ipAllowlist": [],
  "note": "演示环境：凭据由服务端托管，口令不下发浏览器",
  "boundAt": "2026-11-05T14:02:21.396Z"
}
```

| 字段 | 含义 |
| --- | --- |
| `enabled` | 总开关；`false` 时认证中心回到手工表单 |
| `account` | 绑定账号（当前为 `auditor` / 项目核查管理员） |
| `passwordHash` | 该账号当前口令的 scrypt 摘要，由 `bind` 从 `db.json` 复制，不使用口令明文 |
| `autoLogin` | `quick`＝仅「一键登录」入口自动提交；`always`＝认证中心页也自动提交；`off`＝只预填、需点一次「登录」 |
| `ipAllowlist` | 非空时只允许这些来源 IP（支持 `10.` 这类前缀）；留空不限 |
| `note` | 页面绿色提示条文案 |

运维命令（在 `oss-run/yj-bff` 下执行，只读 `db.json`，无需停服；改配置后需重启服务生效）：

```bash
node scripts/quick-login.js bind --account auditor   # 绑定/换绑到某账号当前口令
node scripts/quick-login.js show                     # 查看绑定状态（哈希已脱敏）
node scripts/quick-login.js disable                  # 关闭（生产推荐）
node scripts/quick-login.js enable                   # 重新启用
node scripts/quick-login.js unbind                   # 清除绑定
```

环境变量兜底（容器化部署可不落配置文件）：`YJ_QUICK_LOGIN=0|1`、`YJ_QUICK_LOGIN_ACCOUNT`、`YJ_QUICK_LOGIN_HASH`、
`YJ_QUICK_TICKET_TTL_MS`（默认 120000）。

### 2.4 风险边界（必须知悉）

- 开启后，**任何能打开认证中心页面的人都会以绑定账号身份登录**。这是「免输入」的必然代价，
  因此仅用于演示/联调环境；生产环境请 `disable`，或至少配置 `ipAllowlist` 限定内网。
- 平台发布包（`deploy/pack.sh`）不包含 `config/` 目录，所以线上默认关闭，不会出现「上线即后门」。
- 限流：同一 IP 每分钟最多签发 30 张票据，内存中最多 200 张待用票据，超出后不再签发（页面退化为手工表单）。
- `data/.session-secret` 泄露等价于会话可被伪造，与本功能无关但同样需要保护（已 0600 + 忽略入库）。

## 三、谷歌账号登录（OAuth 2.0 + PKCE）

### 3.1 需要准备的配置项

在 Google Cloud Console →「API 和服务」→「凭据」→「创建凭据」→「OAuth 2.0 客户端 ID」，应用类型选 **Web 应用**。

| 配置项 | 环境变量 | `config.json` 字段 | 说明 |
| --- | --- | --- | --- |
| 客户端 ID | `YJ_GOOGLE_CLIENT_ID` | `google.clientId` | Console 生成的 `xxx.apps.googleusercontent.com` |
| 客户端密钥 | `YJ_GOOGLE_CLIENT_SECRET` | `google.clientSecret` | 只放服务端；缺失即视为未开通 |
| 回调地址 | `YJ_GOOGLE_REDIRECT_URI` | `google.redirectUri` | 必须与 Console「已获授权的重定向 URI」逐字符一致，默认 `{scheme}://{host}/sso/google/callback` |
| 授权范围 | `YJ_GOOGLE_SCOPES` | `google.scopes` | 默认 `openid email profile` |
| Workspace 域限制 | `YJ_GOOGLE_HOSTED_DOMAIN` | `google.hostedDomain` | 非空时要求 ID Token 的 `hd` 声明等于该域 |
| 邮箱域名白名单 | `YJ_GOOGLE_ALLOW_DOMAINS` | `google.allowDomains` | 逗号分隔；留空则只认显式绑定表 |
| 自动开户 | `YJ_GOOGLE_AUTO_PROVISION` | `google.autoProvision` | `1` 时域名内首次登录自动建号 |
| 自动开户角色 | `YJ_GOOGLE_DEFAULT_ROLE` | `google.defaultRole` | 默认 `student`，可选 `teacher` |
| 显式绑定表 | — | `google.emailMap` | `{"someone@x.edu.cn":"auditor"}`，优先于域名策略 |
| 端点覆盖 | `YJ_GOOGLE_AUTH_ENDPOINT` / `..._TOKEN_ENDPOINT` / `..._JWKS_URI` | 同名 | 仅在自建/代理 IdP 时使用 |
| 验签开关 | `YJ_GOOGLE_VERIFY_SIGNATURE=0` | `google.verifySignature` | 仅联调自签 IdP 时关闭，**生产禁止** |

Console 里需要登记的**已获授权的重定向 URI**（按部署形态二选一）：

```
http://127.0.0.1/sso/google/callback          # 本机联调
https://exam.example.edu.cn/sso/google/callback   # 生产（必须 https）
```

同时建议在「OAuth 同意屏幕」把发布状态切到「测试」并添加测试账号，或完成验证后对外发布。

### 3.2 回调处理流程

```
浏览器                         本服务 (yj-bff)                        Google
  │ 点击「使用谷歌账号登录」
  │ GET /sso/google/start?redirect=/manage
  ├────────────────────────────►│ 生成 state(24B) + PKCE verifier/challenge
  │                             │ Set-Cookie yj_g_state=<state>; HttpOnly; SameSite=Lax
  │◄────────────────────────────┤ 302 accounts.google.com/o/oauth2/v2/auth
  │  用户完成谷歌授权 ───────────────────────────────────────────────►│
  │◄──────────────────────────────────────────────────────────────────┤ 302 /sso/google/callback?code&state
  │ GET /sso/google/callback?code&state
  ├────────────────────────────►│ ① state 存在且未过期
  │                             │ ② Cookie 中的 state 与 query 一致（防登录 CSRF）
  │                             │ ③ POST oauth2.googleapis.com/token（code + code_verifier + secret）
  │                             │ ④ 取 JWKS 公钥验签 id_token（RS256）
  │                             │ ⑤ 校验 iss / aud / exp / email_verified / hd
  │                             │ ⑥ 身份映射 → 建/找用户 → 签发平台会话（httpOnly 刷新 Cookie）
  │                             │ ⑦ 生成 2 分钟一次性票据
  │◄────────────────────────────┤ 302 /yj/sso/google?ticket=…
  │ POST /api/v1/auth/google/exchange {ticket}
  ├────────────────────────────►│ 票据单次核销 + 浏览器指纹校验
  │◄────────────────────────────┤ accessToken + user + redirect
```

关键点：

- **平台令牌不进 URL**，回调只带一次性票据；票据绑定 `IP + UA`，2 分钟、单次使用。
- **不做「只解 JWT 不验签」**：`verifyIdToken` 走 JWKS 公钥验签（`crypto.verify('RSA-SHA256')`），
  找不到匹配 `kid` 时会强制刷新一次公钥缓存（应对谷歌轮换密钥）。
- **登录 CSRF 防护**：`state` 既存在服务端 Map，又写进 HttpOnly Cookie，回调时两者必须一致。
- **跳转白名单**：登录后的回跳地址只接受站内相对路径（`/` 开头且不以 `//` 开头），否则回落 `/yj/hall`。

### 3.3 账号映射规则

| 优先级 | 条件 | 结果 |
| --- | --- | --- |
| 1 | `googleSub` 已绑定过某平台账号 | 直接使用该账号 |
| 2 | 邮箱命中 `emailMap` | 使用映射到的账号；不存在则按 `defaultRole` 开户 |
| 3 | 邮箱域名在 `allowDomains`（或 `hostedDomain` 匹配）且 `autoProvision=true` | 以邮箱为账号自动开户，角色 `defaultRole` |
| 4 | 其余 | 拒绝，回登录页提示「尚未绑定平台账号」 |

自动开户写入 `source:'google'`、`googleSub`、`googleEmail`，权限点按 `roles.js` 的角色表下发，**不会自动获得 admin**。

### 3.4 错误码与排查

| 页面提示 / 错误码 | 常见原因 |
| --- | --- |
| `redirect_uri_mismatch`（Google 页面） | Console 登记的 URI 与 `YJ_GOOGLE_REDIRECT_URI` 不一致（含 http/https、端口、末尾斜杠） |
| `state_mismatch` / `state_invalid` | 回调页停留过久（>10 分钟）、换了浏览器标签、或 Cookie 被拦截 |
| `TOKEN_EXCHANGE_FAILED` | client_secret 错误、系统时间偏差、服务器访问不了 `oauth2.googleapis.com` |
| `ID_TOKEN_INVALID` | 验签失败（代理改造了响应）、`aud` 与 client_id 不一致、Token 过期 |
| `EMAIL_NOT_VERIFIED` | 谷歌账号邮箱未验证 |
| `DOMAIN_NOT_ALLOWED` | 邮箱域名不在白名单 / Workspace 域不匹配 |
| `NOT_PROVISIONED` | 未开自动开户且没有显式绑定 |
| 按钮显示「未配置」 | 缺 `clientId` 或 `clientSecret`；改完配置需重启服务 |

排查入口：`GET /api/v1/auth/google/config` 返回当前配置摘要（不含 secret）；
服务日志 `run-logs/service.log` 中搜索 `google login failed` / `google identity rejected`。

## 四、验收

```bash
cd oss-run/pw
node yj-login-verify.js      # 登录页两个入口 + 预填/掩码/票据/自动提交，截图在 shots/yj-login
node yj-admin-verify.js      # 回归：手工口令登录与管理员权限仍正常
```

`yj-login-verify.js` 覆盖的断言：

1. 登录页出现「一键登录」与「使用谷歌账号登录」；
2. 未配置谷歌时点击给出配置指引，而不是跳到错误页；
3. 认证中心页账号预填为 `auditor`、密码框 `value` 为空、占位符为圆点；
4. **页面源码不含口令明文**（断言 `Yj@Audit2026` 不出现）；
5. 点一次「登录」即可进入平台，身份为「项目核查管理员 / admin」；
6. `quick=1` 时页面加载即自动提交，并回跳到原始目标页。

谷歌链路的端到端验证可用本地模拟 IdP（`/tmp` 下的临时脚本，不入库）：把
`YJ_GOOGLE_AUTH_ENDPOINT / TOKEN_ENDPOINT / JWKS_URI` 指向自建端点，
`state + PKCE + RS256 验签 + 映射开户 + 票据换令牌 + 重放拦截` 全流程均可离线跑通。

## 五、论坛账号首次登录自动建档（JIT，方案 B）

### 5.1 要解决的问题

平台运行在 `mock` 模式时，账号只来自本地 `data/db.json`，而论坛（统一身份源）注册的新用户
没有同步通道，登录一律返回 `401 账号或密码不正确`。手工逐个开户不可持续。

### 5.2 机制

`jit-provision.js` 实现「本地查不到 → 回源核验 → 自动开户」：

```
登录页 → POST /api/v1/auth/password/login
           ├─ 本地命中且非论坛建档账号 → 原有本地校验（行为不变）
           ├─ 本地未命中 → POST http://127.0.0.1:9100/sso/api/login（同一份凭据）
           │                └─ 200 → 按 uid 建档：id=u_gw{uid}、gatewayUserId=uid、
           │                          authSource=forum、role 取论坛角色（admin 默认降级）
           └─ 已建档论坛用户 → 每次登录回源复核，通过后刷新本地口令哈希
```

三条边界：

1. **不改登录页**：JIT 在服务端完成，前端仍是账号 + 口令表单；
2. **不信任上游字段**：`uid` 只接受 `[A-Za-z0-9_-]{1,64}`，不合规直接拒绝（§4.2 禁脏 ID）；
3. **不泄露账号是否存在**：JIT 失败与密码错误返回同一句提示。

### 5.3 可用性设计

| 场景 | 行为 |
| --- | --- |
| 认证中心超时 / 连不上 | 熔断 60s，期间不再尝试；**已建档论坛用户回退到本地哈希仍可登录** |
| 认证中心返回 429（其自身按 IP 限流） | 熔断 5min；本机所有调用共用 127.0.0.1，必须避免把它的桶打满 |
| 论坛改了口令 | 下次登录回源复核失败 → 本地拒绝，跟随论坛口令 |
| 论坛删号/停用 | 认证中心返回非 active → 拒绝建档 / 登录 |

### 5.4 验证

```bash
node work/test-jit-provision.js      # 19 项单测：角色降级/脏 uid/429 熔断/超时/限频/日志无口令
bash work/jit-e2e-test.sh            # 生产机隔离实例端到端（副本数据，不碰生产库）
```

生产日志关键字：`[JIT] 论坛账号自动建档=开启`（启动）、`[JIT] provision ok account=… uid=…`
（建档成功）、`[JIT] uid conflict …`（uid 已被占用，需人工处理）、`[JIT] circuit open …`（熔断）。

### 5.5 运维须知

- 一键关闭：`YJ_JIT_ENABLED=0` 后重启，无需回滚代码；
- 论坛管理员首次登录会被建为 `student`（防自助注册提权），需要管理员权限时用
  `scripts/account.js` 或管理台单独提升；
- 本机制是**过渡方案**：`YJ_SSO_MODE=real` 后由认证中心回调统一建号，JIT 自动失效
  （real 模式下 `/api/v1/auth/password/login` 本身已关闭）。

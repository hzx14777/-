# 变更记录（约束规范 §15 联调问题与变更记录、§18 规范变更规则）

## V1.7.1 · 2026-11-05 · 阅卷中心无限加载修复

**现象**：批改确认最后一份答卷后，阅卷中心中栏永久显示「正在加载答卷…」转圈；答卷关联数据缺失（考试/考生被手工删改）时，队列接口 500 被前端吞掉，误显「队列为空」。

**根因**：
1. `confirm()` 成功后只 `setD(null)` 而未清 `cur`，队列清空后中栏渲染条件 `!d && (cur ? Loading : Empty)` 恒命中加载态；
2. `gradingDetail` 的 `catch(() => {})` 吞错误，不退出加载态；
3. 后端队列/详情接口对 `examById`/`userById`/快照缺数据直接解引用抛 500。

**修复**（`Grading.tsx` + `server.js`）：
- 前端详情加载改为显式三态（dLoading / d / dErr），finally 保证退出加载态；载荷不完整视为失败；失败显示空状态 + 「重新加载」；
- `confirm()` 后先 `setCur(undefined)` 再刷新队列，队列空时不再残留选中项；
- 后端队列对缺失关联数据降级占位文案（不再 500）；详情对考试/考生缺失返回 `410 DATA_MISSING`；题目快照缺失降级「（题目快照缺失）」占位。

**验收**：`pw/yj-grading-verify.js` prep 5 项 + ui 4 项 + broken 5 项全过；截图 `pw/shots/yj-grading/`。

## V1.7 · 2026-11-05 · 登录增强：免输入登录与谷歌账号登录

**触发依据**：演示账号每次登录都要手输口令，且平台需要提供第三方身份入口。要求在「凭据不以明文或前端可见形式暴露」的前提下做到进入页面即可登录。

### 一、预置凭据（免输入登录）

| 项 | 内容 |
| --- | --- |
| 新增模块 | `yj-bff/quick-login.js`：配置加载、绑定校验（摘要定长比较）、一次性票据签发/核销、IP 白名单与限流 |
| 存储 | `yj-bff/config/quick-login.json`（0600，已加入 `.gitignore`）：只存账号 + 口令 scrypt 摘要，**不存明文/可逆密文** |
| 认证中心页 | `GET /sso/oauth/authorize` 预填账号，密码框 `value` 为空、占位符为圆点，绿色提示条说明「票据 120 秒、单次使用、绑定浏览器」 |
| 提交 | `POST /sso/oauth/consent` 新增 `quickTicket` 分支：票据核销 → 复核摘要 → 下发授权码；口令路径原样保留 |
| 自动提交 | `?quick=1`（平台「一键登录」入口）页面加载即提交；`autoLogin=always` 可让认证中心页也自动提交；`manual=1` 回到纯手工表单 |
| 页面明文清理 | 认证中心页不再打印演示统一口令，改为「由管理员发放」 |
| 运维脚本 | `node scripts/quick-login.js bind/show/enable/disable/unbind`（只读 `db.json`，无需停服） |
| 失效保险 | 账号停用或口令被重置 → 摘要不一致 → 免输入登录自动失效并回落手工口令 |

### 二、谷歌账号登录（OAuth 2.0 + PKCE）

| 项 | 内容 |
| --- | --- |
| 新增模块 | `yj-bff/google-auth.js`：授权 URL（S256 PKCE）、code 换 token、ID Token JWKS 验签、身份映射 |
| 服务端端点 | `GET /sso/google/start`、`GET /sso/google/callback`、`GET /api/v1/auth/google/config`、`POST /api/v1/auth/google/exchange` |
| 前端 | `Login.tsx` 新增「使用谷歌账号登录」+ 未配置时的配置指引弹窗；新增 `pages/GoogleCallback.tsx`（`/yj/sso/google`） |
| 安全 | `state` + HttpOnly Cookie 双校验（登录 CSRF）、RS256 公钥验签、`iss/aud/exp/email_verified/hd` 校验、令牌不落 URL（一次性票据换票） |
| 账号映射 | `googleSub` 绑定 → 邮箱显式映射 → 域名白名单自动开户（角色取 `defaultRole`，不会自动授予 admin）→ 其余拒绝 |
| 未配置表现 | 按钮标注「未配置」，点击展示可复制的配置项清单，不做假跳转 |
| 文档 | `docs/login-enhancement.md`（配置项、回调时序、错误码、验收方法） |

### 三、顺带修复

| 问题 | 处理 |
| --- | --- |
| 登录后跳转出现 `/yj/yj/xxx` | `Login.tsx` 剥掉 redirect 上的 `/yj` 前缀，`SsoCallback`/`GoogleCallback` 跳转前统一归一化 |
| 认证中心页明文展示演示口令 | 移除，改为提示由管理员发放 |

### 四、验收

`pw/yj-login-verify.js`（11 项断言 + 4 张截图）、`pw/yj-admin-verify.js`（回归）全部通过；
谷歌链路另用本地模拟 IdP 完成离线端到端验证（验签、PKCE、映射开户、票据重放拦截均通过）。


## V1.6 · 2026-11-05 · 登录页改版与认证中心改为账号登录

**触发依据**：登录页原为「左侧能力介绍 + 右侧单一按钮」的简化版式，与产品给定的视觉稿差距较大；同时 `YJ_SSO_MODE=mock` 的认证中心页是一张「测试账号列表」，未认证访问者可直接看到全量师生账号并点选任意身份进入，既不像正式认证中心，也是越权入口。

### 一、登录页（/yj/login）

| 项 | 内容 |
| --- | --- |
| 左栏 | 深色品牌区（60.5%）：平台标识、五平台体系徽标、能力徽章、「考试不是终点，而是准入的凭据」主张、三条能力说明、五平台标签（智慧考试高亮）、信息化中心版权 |
| 右栏 | 单列三段式：①统一身份登录说明 ②主/次登录按钮 + 「登录过程不经过本平台」说明 + 「登录后自动返回」分隔 + 当前学期与教学周卡片 ③联调模式提示（appCode / sourcePlatform） |
| 辅助 | 「帮助中心」「查看登录指引」共用登录指引弹窗（三步说明 + 热线）；企业微信扫码未开通时给出明确说明并提供改用统一登录的入口，不做假二维码 |
| 学期周次 | 按自然月推算（9 月—次年 1 月秋季、2—8 月春季），不再写死 |

### 二、认证中心（Mock）

| 项 | 内容 |
| --- | --- |
| 下线 | 测试账号列表页（`GET /sso/oauth/authorize` 点选身份）整体移除，不再向未认证访问者暴露用户清单 |
| 新增 | `/sso/oauth/authorize` 改为认证中心自己的账号 + 口令登录页（品牌区、账号/口令、错误提示、登录态按钮、client_id 标注） |
| 校验 | `POST /sso/oauth/consent` 校验账号（学号/工号/管理员账号）与口令后下发授权码；口令由 `YJ_MOCK_PASSWORD` 配置（默认 `123456`，2026-12-13 起由 `Yj@2026` 变更），仅认证中心侧持有 |
| 兼容 | 授权码一次性、5 分钟过期、redirect_uri 白名单与换票一致性校验保持不变 |

### 三、影响面

- 联调脚本统一改走 `pw/sso-login.js`（按账号 + 口令登录），不再依赖账号链接；
- `docs/sso.md`、`README.md` 同步修改登录流程描述。

## V1.5 · 2026-11-05 · 教师端「成绩中心」

**触发依据**：阅卷中心只解决「把分给定」，考完后教师看不到成绩全貌：谁考了多少、哪道题扣了分、这份成绩有没有同步给实训平台。原有 `/api/v1/records` 只返回本人成绩，`/api/v1/stats/{examId}` 只有聚合没有逐人明细，两者都无法支撑教师按场次查看与推送。

### 一、新增页面

| 项 | 内容 |
| --- | --- |
| 路由 | `/yj/scores`，侧栏「教学管理 → 成绩中心」，权限点 `stats:read` |
| 概览 | 已出分答卷 / 覆盖考生、平均分与中位数、最高最低、双达标通过率、优秀率、已同步实训占比 |
| 筛选 | 考试、姓名/学号/账号关键字、双达标结论、服务端分页 |
| 列表字段 | 考生（姓名+学号）、考试/课程、总分/满分、客观/主观、双达标、等级、交卷时间、实训同步状态、详情 |
| 详情抽屉 | 考生信息、分数摘要、分组得分与阈值、逐题得分（题型/题干/知识点/得分/结果）、行为留痕、准入资格、同步批次 |
| 推送 | 「推送选中」/「推送本场成绩」，二次确认显示链路与对端状态；「同步记录」查看批次、重试次数、失败原因 |

### 二、新增接口

| # | 接口 | 权限 | 说明 |
| --- | --- | --- | --- |
| 1 | `GET /api/v1/teacher/scores` | `stats:read` | 列表 + 汇总一次返回，支持考试/关键字/结论筛选与服务端分页 |
| 2 | `GET /api/v1/teacher/scores/{attemptId}` | `stats:read` | 详情：逐题得分（含题干）、行为、准入、同步状态；未阅卷返回 `BUSINESS_ERROR` |
| 3 | `POST /api/v1/teacher/scores/push` | `score:push` | 推送至网关→实训平台，必须带 `examId` 或 `attemptIds`；带 `pushId` 为重试 |
| 4 | `GET /api/v1/teacher/scores/push-logs` | `score:push` | 推送流水，可按考试过滤 |

### 三、数据来源与一致性

- 成绩唯一事实来源为 `attempts(status='graded')`，**不新建成绩表**；读模型 `yj-bff/scores.js` 实时 join `users/exams/papers/admissions/trainingPushLogs`。
- 成绩字段仍由 `training.buildScoreRecord()` 产出，页面只追加 `userAccount / levelText / push` 展示字段，因此「页面分数」与「推给实训平台的分数」同源。
- 推送入口收敛为 `runTrainingPush()`，教师端与管理端共用：同一报文、同一 `pushId` 幂等、同一流水与审计，避免两处实现漂移。
- 列表不返回题干/答案/解析，详情才带题干（需 `stats:read`），防止列表接口被当成题库导出。

### 四、数据流程（详见 `docs/training-integration.md` §11）

```
交卷(submitted) → 阅卷确认(graded) → 成绩中心列表 → POST /teacher/scores/push
→ runTrainingPush → buildScoreRecord → buildPushPayload → 网关(签名)
→ 实训平台 /api/v1/integration/exam/scores/push → 回执 /integration/training/receipts
→ 流水状态回写 → 页面「实训同步」列显示 已送达/已回执/失败/未投递
```

### 五、文档与用例

| # | 交付物 | 说明 |
| --- | --- | --- |
| 1 | `docs/training-integration.md` §11 | 数据来源、字段映射、10 步链路、6 项一致性约束 |
| 2 | `docs/openapi.yaml` | 4 个教师端路径 + `成绩中心` tag |
| 3 | `pw/yj-scores-verify.js` | 34 项断言：权限、筛选、分页、详情、推送、流水、管理端回归 |
| 4 | `pw/yj-scores-shots.js` | 视觉验收截图（列表/详情/同步记录） |

### 六、已知限制

1. 列表按交卷时间倒序，暂不支持按分数服务端排序（避免与分页组合产生误导，排序已从列头移除）；
2. 推送为整场或勾选，单批上限 200，超出需分批；
3. 成绩中心不提供改分能力，改分仍走阅卷中心（保证成绩只有一个产生入口）。

## V1.4 · 2026-11-05 · 实训平台对接接口（预留）

**触发依据**：实训平台立项需要「该生考试成绩 + 准入资格」两项事实，现有 `GET /api/v1/public/exam-pass` 只回通过与否，缺分数、缺分组维度、缺准入有效期，也没有推送与对账通道；同时需明确哪些数据能出平台、哪些不能出。

### 一、新增接口

| # | 接口 | 调用方 | 说明 |
| --- | --- | --- | --- |
| 1 | `GET /api/v1/integration/training/scores` | 实训平台（服务态） | 批量查询成绩单，游标分页 + `updatedAfter` 增量，`limit` ≤200 |
| 2 | `GET /api/v1/integration/training/scores/{attemptId}` | 实训平台 | 单条成绩单；未阅卷返回 `BUSINESS_ERROR` |
| 3 | `GET /api/v1/integration/training/admissions` | 实训平台 | 准入资格（含有效期、能力点） |
| 4 | `POST /api/v1/integration/training/receipts` | 实训平台 | 推送回执，按 `pushId` 覆盖式留存 |
| 5 | `POST /api/v1/integration/training/practicum-scores` | 实训平台 | 上报实训成绩，只落库不参与考试判定 |
| 6 | `POST /api/v1/admin/integration/training/push` | 管理端 | 触发推送（`dryRun` 预览 / 传 `pushId` 重试），占位投递 |
| 7 | `GET /api/v1/admin/integration/training/push` | 管理端 | 推送流水对账 |

### 二、新增数据集合

`trainingPushLogs`（推送流水，保留 200 批）、`trainingReceipts`（回执，按 pushId 唯一）、`trainingPracticumScores`（实训成绩，保留 2000 条）。字段见 `docs/data-dictionary.md` §9.7。**成绩单不落库**，由 `training.buildScoreRecord()` 实时组装，避免平台成绩与对外成绩两套数据。

### 三、职责边界（本次明确定义）

| 事项 | 归属 |
| --- | --- |
| 成绩产生与修正、准入判定 | 考试平台，唯一事实来源 |
| 是否允许学生进入项目 | 实训平台自行判定，本接口只给结论 |
| 题库、选项、标准答案、解析 | **一律不出平台**；`detail=1` 也只到「哪题、多少分、对错」 |
| 实训成绩 | 实训平台产生，考试平台只落库，不参与考试判定 |
| 全量导出 | 禁止，必须带 `userId`/`studentNo`/`examId`/`courseId`/`updatedAfter`/`cursor` 之一 |

### 四、鉴权与传输

| # | 事项 | 处理 |
| --- | --- | --- |
| 1 | 统一走网关 | 复用 `gatewayAuth()`：平台密钥直连，或网关注入头 + `X-Internal-Sign`；不解析 `Authorization` |
| 2 | 调用方限制 | 新增 `YJ_TRAINING_ALLOWED_CLIENTS`，按 `X-Client-Id` 白名单过滤（平台密钥直连不受限） |
| 3 | 用户态越权 | `X-Auth-Mode=user` 时只能查本人成绩，否则 403 |
| 4 | 管理端推送 | 平台会话 + `outbox:manage` 权限点，不对实训平台开放 |
| 5 | 出站签名 | `hmac-sha256-v1`：`METHOD\nPATH\nX-Request-Id\nX-Timestamp\nsha256(body)`，**占位算法待对端确认** |
| 6 | 幂等 | 推送 `pushId`；成绩 `scoreId`；实训成绩 `sourcePlatform+externalId`；回执 `pushId` 覆盖 |

### 五、占位实现与配置

- `dispatchTrainingPush()`：未启用 / 未配置地址时只写 `skipped` 流水并注明缺哪个配置，配置齐全后即真实 HTTP 投递，无需改代码；
- 4 处 `TODO(实训对接)`：投递策略、成绩版本递增、逐题维度扩展、出站签名算法；
- 新增 `YJ_TRAINING_*` 共 9 个环境变量与 `yj-bff/config.example.json` 样例，见 `docs/environments.md` §2。

### 六、文档与用例

| # | 交付物 | 说明 |
| --- | --- | --- |
| 1 | `docs/training-integration.md` | 职责边界、数据契约、7 个接口、网关签名、配置清单、扩展点、验收清单 |
| 2 | `docs/openapi.yaml` | 新增 7 个路径与 `TrainingScore` schema |
| 3 | `docs/data-dictionary.md` §9.7 | 三个集合字段表 |
| 4 | `docs/environments.md` | 9 个环境变量 |
| 5 | `pw/yj-training-verify.js` | 33 项断言，覆盖鉴权 / 分页 / 字段边界 / 回执 / 推送占位 |

### 七、已知限制

1. 出站为单次投递，无定时补偿队列，失败由人工带同一 `pushId` 重推；
2. `version` 恒为 1，改分场景未实现版本递增；
3. 推送触发仅支持管理端人工，尚未挂到阅卷确认后自动触发。

## V1.3 · 2026-11-05 · 学习平台对接接口（预留）

**触发依据**：准入考试需消费自学平台的学习进度与学习内容，作为章节学习达标与考试解锁的依据；原 `course.completed` 事件只能表达 0/1，无法承载连续进度与内容级明细。

### 一、新增接口

| # | 接口 | 说明 |
| --- | --- | --- |
| 1 | `POST /api/v1/integration/learning/progress` | 学习平台上报学习进度，支持批量（≤200 条）、幂等（`Idempotency-Key`）、逐条跳过原因 |
| 2 | `POST /api/v1/integration/learning/contents` | 同步学习平台课程内容目录（章节 → 内容项映射） |
| 3 | `GET /api/v1/integration/learning/progress` | 服务态回查学生学习进度与已学内容（`userId` / `studentNo`） |
| 4 | `GET /api/v1/me/learning` | 用户态查询（学生看自己；教师/管理员带 `userId` 查他人需 `stats:read`） |

### 二、新增数据集合

`learningCatalog`（内容目录）、`learningContents`（内容痕迹）、`learningProgress`（章节进度汇总）、`learningReports`（上报批次流水，保留 500 批）。字段见 `docs/data-dictionary.md` §9.6。

### 三、鉴权与安全

| # | 事项 | 处理 |
| --- | --- | --- |
| 4 | 业务侧不解析 `Authorization`，需认网关注入身份头 | `gatewayAuth()`：`X-Platform-Key`（直连）或 `X-Auth-Mode`/`X-User-Id`（经网关）；两者皆无 → 403 |
| 5 | 必须校验 `X-Internal-Sign`，防止绕过网关 | 新增 HMAC-SHA256 验签，签名串 `方法
路径
X-User-Id
X-User-Role
X-Auth-Mode
X-Request-Id
X-Token-Exp`；开关 `YJ_GATEWAY_VERIFY_SIGN`，密钥 `YJ_GATEWAY_SIGN_SECRET`；定长比较 |
| 6 | 全链路追踪 | 服务端沿用网关注入的 `X-Request-Id` 作为响应 `requestId` |
| 7 | 网关重试导致重复写入 | `Idempotency-Key` / `batchId` 幂等，命中直接回放首次结果（`duplicate: true`） |

### 四、业务联动

- 章节完成判定分级：显式 `chapterStatus`/`chapterProgress` → 目录内容全部完成 → 无目录时≥2 个内容全部完成；单条内容 100% 不判整章完成，避免"看了一个视频就能报考"。
- 章节完成后回写 `user.completed`（幂等），解锁 `requireChapter` 指向该章节的已发布考试，并在回执 `unlockedExams` 中返回，学习平台可直接提示可报考。
- 内容级进度只增不减，乱序/重复上报不会让进度倒退。
- 时间字段统一东八区 ISO 8601（`learning.js` 内置与 `server.js` 同口径的 `iso()`）。

### 五、文档与用例

| # | 交付物 | 说明 |
| --- | --- | --- |
| 8 | `docs/learning-integration.md` | 对接说明：链路、字段、判定规则、签名算法、联调步骤、错误码、二期预留 |
| 9 | `docs/openapi.yaml` | 补齐 3 个路径（共 50 个），新增 `学习平台对接` 标签 |
| 10 | `docs/data-dictionary.md` | 新增 §9.6 四个集合的字段定义 |
| 11 | `pw/yj-learning-verify.js` | 20 条端到端用例，本机/线上均可跑 |

## V1.2 · 2026-11-05 · 规范符合性复核整改

**触发依据**：按《五平台前端与功能联动约束规范 V1.0》逐条复核，重点为 §7.2/§7.4 认证凭证、§8.2 数据范围、§9.2 时间格式、§10.4 接口文档、§11.3 事件名称、§14 密钥与环境。

### 一、认证与凭证（§7.2.4 / §7.4 / §14）

| # | 问题 | 位置 | 处理 |
| --- | --- | --- | --- |
| 1 | 刷新令牌（7 天）存 `localStorage`，前端持有长期凭证 | `src/api/request.ts` | 改为服务端 `Set-Cookie: yj_rt=...; HttpOnly; SameSite=Lax; Max-Age=604800`；响应体不再返回 refreshToken；前端只把 2h 的 access token 放 `sessionStorage`，新标签页靠 Cookie 静默续期 |
| 2 | 回调地址无白名单，任意 `redirect_uri` 都能拿到授权码 | `server.js` `ssoMock` authorize/consent | 新增 `isAllowedRedirect()`，仅放行 `YJ_SSO_REDIRECT_PATH`（默认 `/yj/sso/callback`）+ 同源或 `YJ_SSO_REDIRECT_HOSTS` 主机；换票时校验 redirect_uri 与授权时一致 |
| 3 | 会话签名密钥硬编码 `yj-exam-platform-2026` | `server.js` 顶部 `SECRET` | 改为 `YJ_SESSION_SECRET` → `data/.session-secret`（首次启动随机生成，0600，已加入 .gitignore） |
| 4 | 退出登录未带 token 时会把**所有人**的会话置为 revoked | `POST /api/v1/auth/logout` | 只注销本次请求携带的令牌，并下发清除 Cookie |
| 5 | CORS 固定 `Access-Control-Allow-Origin: *` | `json()` | 改为按 `YJ_CORS_ORIGINS` 精确回显 Origin + `Allow-Credentials`；同源部署不下发 CORS 头 |
| 6 | 登录跳转参数 `redirect` 未校验，可被拼成外部地址 | `GET /api/v1/sso/url` | 只接受站内相对路径 |

### 二、权限与数据范围（§8.1 / §8.2）

| # | 问题 | 位置 | 处理 |
| --- | --- | --- | --- |
| 7 | `POST /api/v1/attempts/{id}/events` 无归属校验，可写他人答卷 | `server.js` | 增加 `a.userId !== me.id && role==='student' → FORBIDDEN` |
| 8 | `POST /api/v1/attempts/{id}/submit` 无归属校验，可替他人交卷 | `server.js` | 同上 |
| 9 | `GET /api/v1/attempts/{id}/result` 无归属校验，可查他人成绩单 | `server.js` | 同上（教师/管理员保留查询权，用于阅卷与统计） |
| 10 | 审计记录里出现第四种角色编码 `system` | `audit()` + 历史数据 | 拆出 `actorType`（`user`/`system`），`role` 只保留三个可登录角色；前端角色列按 `actorType` 显示「系统」；`constants/dictionary.ts` 的 `ROLE` 字典同步删除 `system` |

### 三、数据与接口（§9.2 / §9.3 / §10.4 / §11.3）

| # | 问题 | 位置 | 处理 |
| --- | --- | --- | --- |
| 11 | `iso()` 用服务器本地时钟 + 硬编码 `+08:00`，云上 UTC 会把时刻标错 | `server.js` | 改为先按 +8h 偏移再取 UTC 字段，任何时区部署输出同一时刻 |
| 12 | 交卷写入 `exam.submitted` 事件，不在 §11.3 清单内 | `submit` 处理器、`meta.eventTypes`、`dictionary.ts` | 交卷只落审计日志；`events` 表按白名单过滤历史遗留；字典与 `meta` 只保留 `exam.passed / exam.failed / course.completed` |
| 13 | `docs/events.md` 记载的 `GET /api/v1/admin/outbox` 未实现 | `server.js` | 补齐接口（权限点 `outbox:manage`，分页） |
| 14 | 分类维护写接口（`POST /catalog/courses|chapters|kps`）为不可达死代码，且违反 §3 | `server.js` | 删除 162 行死代码，保留 `GET /api/v1/catalog` 只读 + 非 GET 统一 `FORBIDDEN` |
| 15 | OpenAPI 缺 20 个已实现操作（AI 命题/题库、文档库、发布管理、课程、错题标记、出站队列） | `docs/openapi.yaml` | 补齐至 47 个路径，含参数、权限点、状态值与错误码；事件枚举去掉 `exam.submitted` |
| 16 | 数据字典与实现不符（题目/准入/出站/入站状态、用户状态、ID 示例） | `docs/data-dictionary.md` | 按实现重写各状态表；说明用户状态由认证中心维护、`actorType` 非角色 |
| 17 | 登录换票后 `setUserPerms()` 用本地角色表覆盖认证中心下发的 permissions（§7.1 不得自行解释角色编码） | `server.js` `setUserPerms` / `sso/exchange` | 认证中心返回的 `roles` / `permissions` 为准，仅在缺失时按 §8.2 角色表兜底 |
| 18 | `/api/v1/meta` 的 `statusDict` 只有 13 项，缺 `approved/used/expired/delivering/...` | `server.js` `meta` | 补齐为 21 项，与 `data-dictionary.md` 一致 |

### 四、工程规范（§4.2）

- `eslint src` 由 2 error 修到 0 error（未使用变量、三元表达式语句化），保持 14 条 `react-hooks` 提示不改语义。

### 五、验证

- `tsc --noEmit` 通过、`eslint src` 0 error、`vite build` 通过；
- 登录闭环：登录 → 新标签页免登录续期 → 退出后 Cookie 清除，浏览器控制台 **0 报错**；
- 越权用例：学生读他人成绩单 / 写他人答卷事件均返回 `FORBIDDEN`；
- 白名单用例：`redirect_uri=http://evil.example.com/steal` 返回 `VALIDATION_ERROR`；
- 三角色 14 个页面巡检控制台 0 报错；`data/db.json` 中 `exam.submitted` 残留 0 条、审计 `role` 仅三类。

### 六、遗留（§15 待评审）

1. 新增 `actorType` 字段与 `offline/archived/revoked/expired` 等状态码，需在架构评审中并入统一数据字典；
2. 多实例部署时 `YJ_SESSION_SECRET` 必须显式配置为同一值（当前会话以内存态存储，仅支持单实例）。

## V1.1 · 2026-11-04 · 按《五平台前端与功能联动约束规范 V1.0》整改

**触发依据**：规范 §2 项目总体原则、§3 五个平台职责边界、§5.1 视觉与交互统一、§9.3 状态字典、§12 公共前端基础能力、§14 环境配置。

### 一、删除的越界功能

| # | 删除项 | 原实现位置 | 依据 | 处理方式 |
| --- | --- | --- | --- | --- |
| 1 | 课程 / 章节 / 知识点维护（新增·重命名·删除） | `DocLib` 页「分类维护」页签、分类树行内操作按钮、分类弹窗 | §3：课程内容维护不属考试平台，属自学平台 | 前端整块移除；`api/index.ts` 删除 9 个写接口；后端 `POST/PATCH/DELETE /api/v1/catalog/**` 统一返回 `FORBIDDEN`；`catalog:manage` 权限点从角色表移除 |
| 2 | 学习积分（学生积分展示与累计） | 考试大厅第 4 张统计卡、准入资格页「学习积分」区块 | §3：积分属论坛平台职责 | 前端两处展示移除；后端 `/me`、`/hall.stats`、`/admissions` 不再返回 `points`；准入发放不再累加积分 |
| 3 | 前端硬编码平台密钥 `platformKey()` | `api/request.ts` 导出函数（未被使用） | §14：生产不得输出敏感信息 | 直接删除，平台间密钥只存在于服务端 |
| 4 | 后端「试卷状态直出英文」与页面内自建状态表 | `Manage`、`DocLib`、`AiBank`、`Publish`、`Admission`、`Audit`、`Result`、`ExamDetail` 各自维护的 `*_LABEL/*_COLOR/REVIEW_META` | §9.3：状态统一英文编码 + 字典映射中文 | 收敛为 `constants/dictionary.ts` 单一字典，页面改用 `StatusTag` |

### 二、前端统一的具体做法

| 维度 | 做法 |
| --- | --- |
| 目录结构 | 新增 `components/ constants/ contexts/ layouts/ types/ utils/`；`motion.ts`、`paper.ts` 迁入 `utils/`，`session.tsx` 迁入 `contexts/`；根目录只保留 `App.tsx`、`routes.tsx`、`main.tsx`、`env.ts`、`styles.css` |
| 路由与菜单 | 新增 `routes.tsx` 作为「路由 + 菜单 + 权限点」单一数据源；`layouts/AppShell.tsx` 统一承载外壳、403 拦截与登录跳转，删除 `App.tsx` 中逐条手写路由 |
| 公共组件 | `PageContainer`（标题/说明/操作区）、`Section`（内容区块）、`PageLoading`（加载）、`PageEmpty`（空态）、`ErrorResult`（403/404/500，含 requestId 展示）、`StatusTag`（字典驱动）、`StatCard`（统计卡）、`DataTable`（分页/空态/尺寸统一） |
| 命名 | 组件 PascalCase、工具 camelCase、字典常量全大写下划线；接口函数动词开头（`setAiBankStatus` / `reviewPublishDoc`）；移除 `fmt`、`formatAns`、`fmtAnswer` 三套同义实现，统一 `formatAnswer` |
| 展示规则 | 时间统一 `formatDateTime`（`YYYY-MM-DD HH:mm`，不再手写 `replace('T',' ').slice(0,16)`）；分数 `formatScore`（整数不带小数）；比率 `formatPercent`；时长 `formatDuration` |
| 交互 | 危险操作（下架考试、删除试卷/考试）统一二次确认；AI 任务轮询统一 60 次上限与卸载清理；错误提示统一带 `requestId`；表格分页统一「共 N 条」 |
| 主题 | 主题令牌收敛到 `constants/theme.ts`（颜色/圆角/字体/表格与卡片默认行为），页面不再零散覆盖公共组件样式 |
| 环境 | 新增 `.env.test`、`.env.staging`，四套环境齐备；新增 `src/env.ts` 作为唯一读取入口；`vite.config.ts` 代理目标改为读环境变量；新增 `build:test` / `build:staging` 脚本 |

### 三、修复的缺陷

1. `Audit.tsx` 用 `useState(() => { load(); })` 触发请求（在渲染期产生副作用），改为 `useEffect`；
2. 审计与事件的表格分页点击后不重新请求，改为按页拉取；
3. `Manage` 试卷状态列直接输出 `published` / `draft` 英文字符串，改为中文标签；
4. 多个页面缺空态（错题本、准入资格、阅卷队列），补齐统一空态与引导操作；
5. 文档 `docs/environments.md` 记录的变量（`VITE_SSO_AUTH_URL`、`VITE_EVENT_WS_URL`、`VITE_API_BASE_URL=/api`）与实际代码不符，已按现状重写。

### 四、影响与验证

- 影响接口：`/api/v1/catalog/**`（写操作 403）、`/api/v1/me`、`/api/v1/hall`、`/api/v1/admissions`（去掉 `points`）；
- 影响权限点：删除 `catalog:manage`（管理员权限中不再包含），其余权限点不变；
- 验证方式：`tsc --noEmit` 通过、`eslint` 0 error、`vite build` 通过；`pw/yj-spec-verify.js` 覆盖 SSO 登录、10 个页面渲染、菜单权限、统一 404、未登录跳转、越界功能下线、状态中文化，18 项全部 PASS，浏览器控制台 0 报错。

### 五、遗留与待评审（§15）

1. 课程目录的正式来源需由自学平台提供公开 API，当前仍读取本平台内置演示数据；
2. 文件上传（§13）尚未接入统一文件服务，`VITE_FILE_BASE_URL` 仅预留；
3. 新增状态码（`answering/submitted/graded/offline/used`）已登记在 `constants/dictionary.ts` 与 `data-dictionary.md`，需在架构评审中确认是否并入统一字典。

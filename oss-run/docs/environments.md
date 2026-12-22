# 环境变量说明（约束规范 §4.3、§4.4、§14）

> 本文件与代码保持一致：前端变量以 `src/env.ts` 为唯一读取入口，后端变量以 `yj-bff/server.js` 顶部 `CONFIG` 为准。
> 任何新增/变更变量都必须同时更新本文件（§15 项目负责人维护清单）。

## 1. 前端（Vite，`exam-front-react/`）

### 1.1 环境文件

| 环境 | 文件 | 用途 |
| --- | --- | --- |
| 开发 | `.env.development` | 本地 `vite dev`，走 dev server 代理 |
| 测试 | `.env.test` | 联调测试环境（`npm run build:test`） |
| 预发布 | `.env.staging` | 与生产同形态，指向预发布网关（`npm run build:staging`） |
| 生产 | `.env.production` | 生产构建（`npm run build`） |
| App 预发布 | `.env.app-staging` | 三端壳联调包（`npm run build:app:staging`，`APP_ENV=staging` 时 Capacitor 开 WebView 调试） |
| App 生产 | `.env.app-prod` | 三端壳正式包（`npm run build:app` → `dist-app/`，Capacitor 关调试） |

### 1.2 统一变量（§14 规定的六项，名称不得改写）

| 变量 | 说明 | 取值示例 |
| --- | --- | --- |
| `VITE_API_BASE_URL` | 接口基地址，生产与适配服务同源 | `/yjapi`（App 形态为 `https://<备案域名>/yjapi`） |
| `VITE_SSO_BASE_URL` | 统一认证中心地址 | `/sso`（App 形态为绝对地址） |
| `VITE_FILE_BASE_URL` | 统一文件服务地址（§13 预留） | `/files`（App 形态为绝对地址） |
| `VITE_EVENT_BASE_URL` | 事件总线地址（§11 预留） | `/events`（App 形态为绝对地址） |
| `VITE_APP_CODE` | 平台标识，同时作为 `X-Platform` 取值 | `exam` |
| `VITE_ENV` | 当前环境标识，用于环境自检与生产禁调试 | `development` / `test` / `staging` / `production` |
| `VITE_APP_SHELL` | 壳形态开关（`src/env.ts` 的 `config.shell`）：`true` 时隐藏 Google 登录与 PWA 安装引导、请求附 `X-Client-Platform`、refreshToken 走响应体 + 原生存储、路由基址 `/` | `true`（仅 `.env.app-*`） |

约定：

1. 业务代码**只允许**通过 `src/env.ts` 读取上述变量；
2. 页面、组件、`api/` 内不得出现写死的域名、端口或 `/yjapi` 字面量；
3. 构建脚本 `build:test` / `build:staging` 已就绪，禁止用 production 配置冒充其他环境；
4. 构建时 `vite.config.ts` 会把 `env/shell/offline/base/api/sso/file/event` 注入 `<meta name="yj-config">`，供 `scripts/mobile/gate-bundle.mjs`（G1 包门禁）校验；**`.env.app-prod` / `.env.app-staging` 当前的 `exam.example.edu.cn` 是占位域名，门禁会直接拦截**，上线前须由 P0-01 替换为备案域名；
5. App 形态统一由 `mode=app-*` 决定（`isApp = mode.startsWith('app')`），产物目录 `dist-app/`，不得与 Web 的 `dist/` 混用；`.env.app` 已删除。

### 1.3 构建期可选变量

| 变量 | 说明 |
| --- | --- |
| `VITE_OFFLINE_DEMO` | 离线演示模式：`true` 时登录、答题、判分、成绩等走本地离线引擎（仅离线数据场景使用） |
| `VITE_AI_ONLINE` | 离线模式下的在线 AI 通道开关：默认开启（显式 `false` 才关闭）；开启后教师端 AI 助手、学员名单优先经 BFF 调用已接入的 DeepSeek，失败自动回退本地规则并在界面提示原因 |
| `VITE_AI_BASE_URL` | 在线 AI 服务基地址（缺省回退 `VITE_API_BASE_URL`）；App 壳必须为 HTTPS 绝对地址，Web/本机联调可用同源 `/yjapi` 或 `http://127.0.0.1` |
| `VITE_DATA_SYNC` | 混合包在线数据同步开关（`true` 时生效）：学生刷题/错题重写/考试开考·保存答案·交卷、教师端学员列表/学员主页/学情总览/榜单优先读写在线 BFF（跨设备即时可见），在线失败自动回退本地离线引擎 |
| `YJ_DEV_PROXY` | 仅开发态生效，覆盖 `vite.config.ts` 中默认的 `http://127.0.0.1:8090` 代理目标 |
| `APP_ENV` | 仅 `capacitor.config.ts` / 移动构建脚本读取：`prod`（默认）或 `staging`；`staging` 时 `webContentsDebuggingEnabled=true`，其余（`https` scheme、`cleartext:false`、`allowMixedContent:false`、`CapacitorHttp.enabled:false`）三端恒定 |

### 1.4 移动端构建与门禁脚本（`exam-front-react/scripts/mobile/`）

| 命令 | 说明 |
| --- | --- |
| `npm run build:app` | `tsc --noEmit && vite build --mode app-prod` → `dist-app/` |
| `npm run build:app:staging` | 同上，`--mode app-staging` |
| `npm run mobile:version` | 把 `package.json#version` + `mobile-build.json#code` 写入 `android/version.properties`、`ios/App/App/Info.plist`（存在时）、`harmony/AppScope/app.json5`（存在时）；`node scripts/mobile/version.mjs --check` 校验一致性（失败 exit 1），`--show` 查看当前值，`--set X.Y.Z [--notes 文本]` 升版 |
| `npm run mobile:web` | G1 包门禁：`node scripts/mobile/gate-bundle.mjs dist-app`，校验 meta / 无 sourcemap / 无占位域名与旧 IP / 无 `http://localhost` 与白名单外 `http://` / 体积预算（dist ≤3.5MB、JS gzip ≤700KB、CSS gzip ≤40KB），通过后写 `output/mobile-release/<version>/web-fingerprint.json`（含各文件 sha256、rootSha256、gitSha）；`--baseline <file>` 做增量体积比对，`--no-write` 只校验 |
| 版本号规则 | 唯一 `versionName` 来源为 `package.json#version`，`versionCode = X*10000 + Y*100 + Z`（minor/patch ≤99），存 `mobile-build.json#code`；首版 `1.2.0` / `10200` |

## 2. 后端（`yj-bff`，`YJ_` 前缀）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YJ_PORT` | `80`（被占用时自动降 `8090`） | 监听端口 |
| `YJ_HOST` | `0.0.0.0` | 监听地址 |
| `YJ_DIST` | `../exam-front-react/dist` | 前端静态产物目录 |
| `YJ_APP_CODE` | `exam` | 平台标识，事件信封 `sourcePlatform` 取值 |
| `YJ_PLATFORM_KEY` | 空 | 平台间入站事件 / 平台密钥直连校验密钥；留空时平台密钥直连通道整体关闭（fail-closed），需要直连联调时配置强随机值 |
| `YJ_SSO_MODE` | `mock` | `mock`＝内置联调认证中心；`real`＝论坛统一认证 |
| `YJ_SSO_BASE_URL` | `http://127.0.0.1:<PORT>/sso` | 认证中心基地址（`real` 模式必填） |
| `YJ_SSO_CLIENT_ID` | `exam-platform-client` | OAuth client_id |
| `YJ_SSO_CLIENT_SECRET` | `exam-platform-secret` | OAuth client_secret（生产必须替换） |
| `YJ_SSO_REDIRECT_PATH` | `/yj/sso/callback` | 回调地址白名单路径（§7.4），不在此路径的回调一律拒绝下发授权码 |
| `YJ_SSO_REDIRECT_HOSTS` | 空 | 额外允许的回调主机（逗号分隔）；同源部署留空 |
| `YJ_SSO_APP_REDIRECTS` | `cn.edu.jy.exam://sso/callback` | App 回跳白名单（逗号分隔，自定义 scheme，逐字符匹配）；`/api/v1/sso/url?platform=app` 的 redirect_uri 只能取自此白名单，exchange 换票原样复用 |
| `YJ_JIT_ENABLED` | 开启（`0` 关闭） | 论坛账号首次登录自动建档（JIT）：本地查不到账号时回源核验并开户 |
| `YJ_JIT_IDENTITY_BASE` | `http://127.0.0.1:9100/sso` | 统一登录服务基址（直连 9100，不经 nginx） |
| `YJ_JIT_PLATFORM` | `forum` | 核验时上报的 `platform` 字段；身份源即论坛 |
| `YJ_JIT_TIMEOUT_MS` | `4000` | 单人核验超时；超时按「身份服务不可用」处理并熔断 60s |
| `YJ_JIT_ALLOW_ADMIN` | `0` | 置 `1` 才按论坛管理员角色建档；默认降级为 `student`，防自助注册提权 |
| `YJ_JIT_MAX_PER_IP` | `6` | 建档限频：单 IP 每窗口次数 |
| `YJ_JIT_MAX_PER_ACCOUNT` | `3` | 建档限频：单账号每窗口次数 |
| `YJ_JIT_MAX_PER_HOUR` | `60` | 全局每小时建档上限（防批量刷号） |
| `YJ_JIT_WINDOW_MS` | `600000` | 限频窗口，默认 10 分钟 |
| `YJ_SESSION_SECRET` | 自动生成并落盘 `data/.session-secret` | 会话签名密钥（§14 不硬编码）；多实例部署必须显式配置同一个值 |
| `YJ_CORS_ORIGINS` | 空 | 允许跨域访问的 Web 前端源（逗号分隔），下发 `Access-Control-Allow-Credentials: true`；同源部署留空，跨域时不能用 `*`（Cookie 凭证要求精确 Origin） |
| `YJ_CORS_APP_ORIGINS` | `https://localhost,resource://rawfile` | 允许跨域访问的 App 壳来源（逗号分隔）：Capacitor 两端页面统一 `https://localhost`，鸿蒙填 ArkWeb 实测来源；**不**下发 `Allow-Credentials`（App 通道不依赖 Cookie） |
| `YJ_APP_ALLOW_INSECURE_HTTP` | `0` | 置 `1` 允许 App 通道（`X-Client-Platform`）经明文 HTTP 联调；生产禁止。默认 App 通道非 HTTPS 返回 400 `INSECURE_TRANSPORT` |
| `YJ_EVENT_BASE_URL` | 空 | 事件总线基地址；为空时出站事件标记 `skipped` 并留痕 |
| `YJ_EVENT_INGEST_PATH` | `/api/v1/events` | 事件投递路径 |
| `YJ_FILE_BASE_URL` | 空 | 统一文件服务地址（§13 预留） |
| `YJ_GATEWAY_PLATFORM_CODE` | `exam` | 本平台在网关中的平台码 |
| `YJ_GATEWAY_VERIFY_SIGN` | `0` | 置 `1` 时强制校验网关注入的 `X-Internal-Sign`（经网关必须开启） |
| `YJ_GATEWAY_SIGN_SECRET` | 空 | 与网关共享的 HMAC 签名密钥，开启验签后必填 |
| `YJ_LEARNING_SOURCE` | `selfstudy` | 学习平台来源标识，写入学习进度 `sourcePlatform` |
| `YJ_TRAINING_ENABLED` | `0` | 置 `1` 启用向实训平台推送成绩；未启用时推送只留痕 `skipped` |
| `YJ_TRAINING_BASE_URL` | 空 | 实训平台网关基地址，推送目标（空=不投递） |
| `YJ_TRAINING_SCORE_PUSH_PATH` | `/api/v1/integration/exam/scores/push` | 实训平台成绩接收路径 |
| `YJ_TRAINING_SIGN_SCHEME` | `hmac-sha256-v1` | 出站签名算法：`hmac-sha256-v1` / `none` |
| `YJ_TRAINING_SIGN_SECRET` | 空 | 出站签名密钥，`signScheme≠none` 时必填，缺失则推送直接 failed |
| `YJ_TRAINING_APP_KEY` | 空 | 出站调用凭证（对方网关用 AppKey 时配置，发送为 `X-Platform-Key`） |
| `YJ_TRAINING_PLATFORM_CODE` | `training` | 对端平台码，写入 `X-Client-Id` |
| `YJ_TRAINING_TIMEOUT_MS` | `8000` | 出站推送超时 |
| `YJ_TRAINING_ALLOWED_CLIENTS` | 空 | 入站 `X-Client-Id` 白名单（逗号分隔）；空=不限制，平台密钥直连不受限 |

数据文件固定为 `yj-bff/data/db.json`（删除后重启按 `seed.js` 重建演示数据）。

### 2.x 教师端 AI 智能体（DeepSeek，可选）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YJ_AI_AGENT_ENABLED` | `1` | 置 `0` 关闭智能体，教师端 AI 助手直接走基础规则版（不发起外部请求） |
| `YJ_DEEPSEEK_API_KEY` | 空 | DeepSeek API Key；也可写入 `YJ_SECRETS_FILE` 的 `deepseek.apiKey`，或服务端本地 `config/deepseek.json`。未配置时自动降级为规则版 |
| `YJ_DEEPSEEK_CONFIG` | `config/deepseek.json` | 服务端本地 DeepSeek 配置文件路径（`{ "apiKey", "baseUrl", "model" }`，已 gitignore，仅服务端读取） |
| `YJ_DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | OpenAI 兼容接口基地址；切私有化（Ollama/vLLM）或代理只改此项 |
| `YJ_DEEPSEEK_MODEL` | `deepseek-chat` | 模型名（可按需切换） |
| `YJ_AI_MAX_STEPS` | `6` | 单次任务最大推理轮次（1-10） |
| `YJ_AI_TIMEOUT_MS` | `45000` | 单次任务总超时（毫秒，5000-120000） |
| `YJ_AI_TOOL_TIMEOUT_MS` | `12000` | 单个工具执行超时（毫秒，1000-60000）；实时天气工具需联网，默认值较学情工具宽松 |
| `YJ_AI_DAILY_LIMIT` | `200` | 每教师每日智能体调用次数上限（进程内计数，按本地自然日重置） |
| `YJ_AI_MAX_OBSERVATION_CHARS` | `2400` | 单次工具结果回填模型的最大字符数（400-8000） |
| `YJ_WEATHER_DEFAULT_CITY` | `南宁` | 通用问答“今天天气怎么样”未指定城市时使用的默认城市 |
| `YJ_WEATHER_GEO_BASE_URL` | `https://geocoding-api.open-meteo.com` | 天气城市地理编码基地址（测试/私有代理可覆盖） |
| `YJ_WEATHER_API_BASE_URL` | `https://api.open-meteo.com` | 天气数据基地址（测试/私有代理可覆盖） |

密钥文件 `YJ_SECRETS_FILE` 可选新增节：`"deepseek": { "apiKey": "sk-...", "baseUrl": "", "model": "" }`。
推荐本机部署直接把 Key 放到 `oss-run/yj-bff/config/deepseek.json`（示例见 `config/deepseek.example.json`，已加入 `.gitignore`），重启 BFF 后生效。
AI 助手现已支持两类任务：学情分析（工具取数）与通用问答（`mode=chat`，如计算、常识、学习咨询）；实时天气通过 `get_weather` 工具调用 Open-Meteo 开放接口获取，不需要额外 Key，若网络不可达会由模型如实告知。通用问答仍会携带班级上下文快照以支持混合提问；如对学员数据发送到第三方模型有合规要求，请先关闭智能体或改造为独立通用问答通道。
运行数据：`<YJ_DATA_DIR>/ai-agent-audit.jsonl`（运行审计，5MB 轮转保留 1 份历史）、`<YJ_DATA_DIR>/ai-agent-actions.json`（写操作待确认动作，5 分钟过期）。

### 2.x2 主观题 AI 评分（自动批改 + 教师确认）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YJ_AI_GRADING_ENABLED` | `1` | 交卷后对 `essay` 主观题自动调用 DeepSeek 评分；置 `0` 关闭，仅保留原有基础初评与教师阅卷 |
| `YJ_AI_GRADING_CONCURRENCY` | `2` | 进程内并发评分的答卷数（1-8） |
| `YJ_AI_GRADING_TIMEOUT_MS` | `60000` | 单道主观题模型请求超时（毫秒） |
| `YJ_AI_GRADE_API_KEY` | 空 | 单题评分接口 `POST /api/v1/ai/grade-essay` 的服务间密钥（请求头 `X-AI-Grade-Key`）；未配时回退 `YJ_PLATFORM_KEY`，两者皆空则仅接受教师/管理员登录态（`grading:manage`） |
| `YJ_AI_GRADE_API_RPM` | `60` | 单题评分接口每调用方每分钟请求上限（进程内固定窗口） |
| `YJ_AI_GRADE_API_CONCURRENCY` | `4` | 单题评分接口进程内并发上限，超出返回 429 `AI_BUSY` |
| `YJ_AI_GRADE_TIMEOUT_MS` | `60000` | 单题评分接口单次模型请求超时（毫秒，5000-600000） |

复用上文 `YJ_DEEPSEEK_*` / `YJ_SECRETS_FILE.deepseek` / `config/deepseek.json` 的 Key 配置，不新增密钥文件。评分请求只包含题目、标准答案、评分要点及权重、满分与学生作答，不携带班级学情快照。

单题同步评分接口（`POST /api/v1/ai/grade-essay`，提交题目/学生答案/评分标准 → 返回分数、评分理由、改进建议与逐要点明细）的请求/响应字段、鉴权、错误码、重试、日志与数据安全要求见 [`docs/ai-grading-api.md`](./ai-grading-api.md)。生产发布脚本 `deploy/pack.sh` 已排除 `config/deepseek.json`，服务端 Key 推荐写入 `YJ_SECRETS_FILE` 的 `deepseek` 节。

流程与状态：
- 交卷（含防作弊自动交卷）后 `aiGrading.status` 依次为 `pending → grading → done`；部分题目失败为 `partial`，全部失败为 `failed`，未配置 Key 为 `failed`（`failureCode=ai_not_configured`），关闭开关为 `disabled`；
- AI 结果只更新内部 `details[].ai`（含 `score / confidence / points / deductionReasons / publicDeductionReasons / comment / suggestions`）与派生分数；**答卷仍为 `submitted`，最终成绩仍由教师确认后生效**，不触发录取/对外事件；
- 教师确认时若 AI 仍在途，`aiGrading.status` 置为 `superseded`，在途结果会被丢弃，不会覆盖教师最终分；
- 结果接口 `GET /api/v1/attempts/:id/result` 返回服务端权威 `report`（双达标结论、得分率、错题数等）与脱敏后的逐题 `details[].ai`；数据范围保持原规则：学生仅可看本人，教师/管理员可查看。学生端成绩单在 `graded` 前以「AI 评分」面板展示逐题得分、扣分原因、评语与改进建议，评分中轮询并在失败时提示转教师人工评分；
- 服务重启时恢复 `pending/grading` 队列；评分期间教师确认或答卷状态离开 `submitted` 时丢弃在途结果；
- 功能上线前已交卷且仍待阅卷的历史答卷没有 `aiGrading` 记录，在首次打开成绩单或阅卷详情时惰性补触发一次（已有状态不重复触发，避免反复消耗模型调用）。

**评分安全基线（2026-12-16 起）**：
- 学生成绩单只接收 `report` 与脱敏 `details[].ai`（`source / score / deductionReasons / comment / suggestions`）；评分要点、权重、命中清单、`needReview`、`confidence` 等内部信息不再下发。授权教师/管理员如需查看内部评分规则，使用阅卷详情接口 `/api/v1/grading/{attemptId}`，学生访问返回 403；
- 答案保存/交卷接口只接受作答内容；请求体携带客户端计算的分数、通过结论、评分报告等字段时直接拒绝（400 `VALIDATION_ERROR`），不改变答卷状态；练习与错题重写的“重选核对”也必须请求服务端 `checkOnly`，客户端不再本地比对标准答案；
- 学员历史评分报告列表改为读取 `/api/v1/records` 中的真实答卷与服务端报告，不再读取演示性的 `/api/v1/v2/student/reports`；
- 客户端离线演示判分（`VITE_OFFLINE_DEMO` / `offlineDemo`）已整体移除，构建 meta 固定 `offline=false`。Android 包必须联网使用服务端评分，旧的离线演示 APK 不得再用于正式评分或验收。

### 2.y 学生端异常作答监测（`answerMonitor` 节 / `YJ_ANSWER_*`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YJ_ANSWER_MONITOR_ENABLED` | `1` | 置 `0` 关闭埋点受理与兜底扫描（不影响页面作答） |
| `YJ_ANSWER_RULE_VERSION` | `v1` | 规则版本号，随记录与规则快照落库 |
| `YJ_ANSWER_SAME_OPTION_STREAK` | `5` | 选择题按试卷顺序连续同选同一选项触发题数（≥2） |
| `YJ_ANSWER_SAME_OPTION_DWELL_MS` | `120000` | 同一选择题保持同一选项触发毫秒数；设 `0` 关闭 |
| `YJ_ANSWER_DWELL_CHECK_MS` | `5000` | 客户端停留检测轮询间隔（毫秒） |
| `YJ_ANSWER_TEXT_DEBOUNCE_MS` | `1500` | 客户端文本答案输入防抖（毫秒） |
| `YJ_ANSWER_FLUSH_INTERVAL_MS` | `15000` | 客户端批量上报周期（毫秒） |
| `YJ_ANSWER_MAX_BATCH_SIZE` | `20` | 客户端单批打包事件数 |
| `YJ_ANSWER_REPEAT_MIN_LENGTH` | `3` | 无意义重复内容最短长度 |
| `YJ_ANSWER_REPEAT_CHAR_RATIO` | `0.8` | 单字符占比阈值（0.3–1） |
| `YJ_ANSWER_REPEAT_PATTERN_MIN_REPEATS` | `3` | 周期重复最少次数 |
| `YJ_ANSWER_REPEAT_PATTERN_MAX_UNIT` | `6` | 周期重复最大单元长度 |
| `YJ_ANSWER_MISMATCH_MIN_LENGTH` | `12` | 答案与题干无主题词重合判定的最短答案长度 |
| `YJ_ANSWER_MISMATCH_MIN_STEM_TERMS` | `2` | 题干/选项最少主题词数（不足则不做重合判定，减少误报） |
| `YJ_ANSWER_MISMATCH_MAX_OVERLAP` | `0` | 允许的最大主题词重合数 |
| `YJ_ANSWER_MISMATCH_CHECK_OTHER` | `1` | 置 `0` 关闭“照抄同卷其他题题干/选项”校验 |
| `YJ_ANSWER_RATE_LIMIT_PER_MINUTE` | `120` | 单答卷每分钟最多上报请求数 |
| `YJ_ANSWER_MAX_EVENTS_PER_REQUEST` | `50` | 单次请求最多事件数 |
| `YJ_ANSWER_MAX_ANOMALIES_PER_ATTEMPT` | `100` | 单答卷最多异常记录数 |
| `YJ_ANSWER_NOTIFY_TEACHER` | `1` | 置 `0` 只落库不推送教师端通知插件 |

也可在 `config.json` 的 `answerMonitor` 节配置同名驼峰字段（`gibberishKeywords` 为数组），优先级高于环境变量。

## 3. 环境切换检查清单

1. `VITE_ENV` 与部署环境一致，生产不得出现 `development`；
2. `YJ_SSO_MODE=real` 且 `YJ_SSO_BASE_URL` / `CLIENT_ID` / `CLIENT_SECRET` 指向论坛认证中心；
3. `YJ_PLATFORM_KEY` 已替换为与平台约定一致的密钥；
4. `VITE_*` 与后端同源路径一致（默认 `/yjapi`），否则前端跨域或 404；
5. 改完前端必须重新 `build`（产物 `exam-front-react/dist`），改完后端需重启服务。
6. 经网关调用时 `YJ_GATEWAY_VERIFY_SIGN=1` 且 `YJ_GATEWAY_SIGN_SECRET` 与网关一致，否则所有入站请求 403；
7. 需要向实训平台推送成绩时，`YJ_TRAINING_ENABLED=1` 且 `YJ_TRAINING_BASE_URL` / `YJ_TRAINING_SIGN_SECRET` 已填；只填部分配置会在推送流水留下 `failed` 原因，不会静默丢数据。
8. 三端壳上线前：`.env.app-prod` 的占位域名已替换为备案域名、`npm run build:app` 后 `npm run mobile:web` 门禁 PASS、`YJ_CORS_APP_ORIGINS` 含 `https://localhost` 与鸿蒙实测来源、App 链路为 HTTPS（未设 `YJ_APP_ALLOW_INSECURE_HTTP=1`）。

> `yj-bff/config.example.json` 是配置样例：复制为 `config.json` 可本机联调，但**其字段会覆盖同名环境变量**，生产请只用环境变量（`yj.env`）。

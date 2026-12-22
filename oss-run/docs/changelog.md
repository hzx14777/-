# 变更记录（约束规范 §15 联调问题与变更记录、§18 规范变更规则）

## V1.19 · 2026-12-22 · 按题库选题新增题型筛选（全部 / 单选 / 多选 / 判断 / 论述）

**需求**：管理员端「按题库题目出题」选题抽屉新增按题型筛选功能：点击「判断」只出现判断题、点击「单选」只出现单选题、点击「多选」只出现多选题，方便勾选组卷。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 前端页面 | `exam-front-react/src/pages/mobile/MobileWorkbench.tsx` | 选题抽屉新增题型筛选：`全部 / 单选 / 多选 / 判断 / 论述` 胶囊（显示各题型题量，0 题禁用），默认「全部」；筛选后列表只渲染对应题型，题号保留题库原始序号（本题库：判断第 1~200 题、单选第 201~300 题、多选第 301~400 题、论述第 401~420 题）；切换筛选收起已展开详情并回到列表顶部；已勾选题目跨筛选保留，底部已选计数与组卷范围不变；打开抽屉 / 切换来源题库重置为「全部」；顶部说明与列表底部文案随筛选同步，筛选题为 0 时展示空态提示 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.paper-pick-filter-bar`（吸顶横排，滚动时固定在抽屉内容顶部）、`.paper-pick-filters`（横向滚动）、`.paper-pick-chip`（胶囊按钮，选中蓝底白字，390px 宽度下 5 个筛选项全部可见） |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.6 / 10606，同步 Android 版本号 |
| 验收脚本 | `pw/verify-question-filter.cjs`（新增）、`pw/verify-question-picker-hybrid.cjs`（补充混合包筛选检查） | 覆盖筛选栏计数、逐题型筛选、题号、吸顶、跨筛选保留勾选、组卷分组 |

### 二、验证结果

- 新增 `pw/verify-question-filter.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 触摸视口）：**21/21 PASS**。覆盖筛选栏 5 个胶囊及题量（全部 420 / 单选 100 / 多选 100 / 判断 200 / 论述 20）、默认全部 420 题、点击「判断」仅显示 200 道判断题且题号为第 1~200 题、点击「单选」仅显示 100 道单选题（第 201~300 题）、点击「多选」仅显示 100 道多选题（第 301 题起）、点击「论述」仅显示 20 道论述题、筛选栏滚动吸顶、筛选后查看详情、切换筛选收起详情且保留已勾选（判断/单选/多选/论述各 1 题）、切回「全部」420 题且原题号位置保持勾选、直接组卷进入题序抽屉并按 单选→多选→判断→论述 分组各 1 题；截图 `output/verify-question-filter/`。
- 回归：`pw/verify-question-picker.cjs` **30/30 PASS**（420 题全量加载、题号连续、详情、圆框勾选、跨题型组卷、题序、试卷库预览发布落库）；`pw/verify-question-picker-hybrid.cjs` **11/11 PASS**（混合包增加筛选栏 5 项、点「判断」仅 200 道判断题、切回「全部」恢复 420 题）。
- 构建与发布：Web `dist/assets/index-CJr-92xZ.js` + `index-DfsPYnSw.css`；混合包 `dist-app/assets/index-JQrynwk_.js`；APK `output/mobile-apk/yj-exam-1.6.6-hybrid-iptest.apk`（3,988,546 bytes，sha256 `b12c3da4…858db6d`）；发布包 `deploy/out/yj-exam-20261222-131511.tar.gz` 已线上安装（备份 `db.json.20261222-131528`、回滚 `code-20261222-1315.tar.gz`），健康检查 OK，线上 JS/CSS md5 与本地一致且包含筛选样式。

## V1.18 · 2026-12-22 · 管理员端生成试卷新增「按题库题目出题」（手选题目组卷）

**需求**：管理员端「生成试卷」页除自动组卷外，支持按来源题库逐题出题：进入题库查看全部题目，按「第 1 题、第 2 题…」顺序排列；点击题目展开详情；每题右侧提供圆形勾选框，勾选后直接组卷并进入题序确认 / 移交试卷库流程。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 前端页面 | `exam-front-react/src/pages/mobile/MobileWorkbench.tsx` | 生成试卷卡片新增「按题库题目出题」入口按钮；新增选题抽屉：调用既有管理员题库预览接口 `GET /api/v1/v2/admin/banks/:bankId/preview` 以 `pageSize=50` 逐页拉取全部题目并持续追加（切换题库/关闭抽屉中断在途请求），按「第 N 题」连续编号；点击题目展开完整题干、选项、参考答案与解析，右侧圆形勾选框独立切换选中（不误触展开），底部实时统计已选 N 题并可清空、单卷上限 100 题；点击「组卷」后按固定题型顺序（单选→多选→判断→论述）生成试卷草稿，沿用当前总分并用与后端一致的 `allocatePaperScoreTable` 规划同题型统一单题分值（目标总分不可行时自动取最近可行总分并提示），随后进入既有题序调整抽屉，移交试卷库 / 预览 / 发布链路不变 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.paper-pick-*` 样式：入口按钮、选题抽屉头部提示、题号徽标（选中变蓝）、右侧圆形勾选框（选中蓝底白勾，扩大触摸热区）、底部已选统计与组卷按钮、加载/空态/重试态 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.5 / 10605，同步 Android 版本号 |

### 二、验证结果

- 新增 `pw/verify-question-picker.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 触摸视口）：**30/30 PASS**。覆盖入口按钮、进入选题抽屉、420 题全部加载并按第 1 题～第 420 题连续编号、每题右侧圆框、点击第 1 题展开详情（参考答案/解析）、勾选不误触展开、跨题型勾选 4 题（单选/多选/判断/论述各 1）后组卷、题序抽屉按 单选→多选→判断→论述 分组并显示 4 题 100 分、移交试卷库、预览 4 题、发布成功、服务端落库、无控制台报错；截图 `output/verify-question-picker/`。
- 新增 `pw/verify-question-picker-hybrid.cjs`（混合包 `dist-app` + 隔离 BFF 代理在线接口）：**8/8 PASS**，确认混合包选题请求经在线题库预览（携带管理员代理身份 `X-YJ-Actor`，200）加载 420 题、查看详情、勾选并组卷进入题序抽屉。
- 构建与发布：Web `dist/assets/index-wDRiRgLX.js` + `index-DWqA_CDu.css`；混合包 `dist-app/assets/index-CMvt4dSx.js`；APK `output/mobile-apk/yj-exam-1.6.5-hybrid-iptest.apk`（3,987,888 bytes，sha256 `20c3b981…f182448`）；发布包 `deploy/out/yj-exam-20261222-130121.tar.gz` 已线上安装（备份 `db.json.20261222-130142`、回滚 `code-20261222-1301.tar.gz`），健康检查 OK，线上静态资源与本地 md5 一致。

## V1.17 · 2026-12-16 · 评分与报告全量收敛到服务端（防客户端篡改加固）

**背景**：考试大厅仍可走客户端离线演示判分，练习/错题重选会本地比对标准答案，成绩单的部分汇总/通过结论由前端重新计算，学生成绩单还下发了 AI 评分要点与置信度，历史报告列表读取的是演示性的 V2 报告。本次把评分、判定、报告汇总与报告下发全部收敛到服务端，客户端只上传作答并展示服务端报告，同时加入学生评分字段防篡改校验。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端新增 | `yj-bff/score-guard.js` | 学生答案上传接口的评分字段黑名单：`score/totalScore/awarded/passed/dualPass/status/correct/report/details/ai/aiGrading/points` 等字段一律拒绝（400 `VALIDATION_ERROR`），不改变答卷状态 |
| 后端改造 | `yj-bff/server.js` | 新增服务端报告生成函数 `buildAttemptReport/publicAiFeedback/attemptReportState`：`result` 返回权威 `report`（state、verdict、verdictTip、fullScore、scorePercent、wrongCount、notPassedGroupCount、passLine、aiReference），逐题返回 `wrong`；学生成绩单的 `details[].ai` 仅保留 `source/score/deductionReasons/comment/suggestions`，移除 `points/needReview/confidence` 等内部规则；阅卷详情接口保留完整内部评分规则并继续仅授权教师/管理员访问；`/api/v1/records` 增加真实答卷报告摘要、排名/用时/错题数/`canViewReport`，供历史评分报告使用；交卷、保存答案、切屏事件、异常作答事件统一拒绝客户端评分字段 |
| 后端 AI | `yj-bff/ai-grader.js` | 新增 `publicDeductionReasons`（只含模型给出的学生可见整体反馈，不拼接逐点评分理由）；提示词增加“不向学生复述评分要点/权重”；内部仍保留 `points` 供教师阅卷。AI 仍由服务端 DeepSeek 客户端调用，客户端不再保留任何本地 AI/规则降级 |
| 后端练习 | `yj-bff/v2-mobile-domain.js` | 题库练习与错题重写提交增加 `checkOnly` 分支：重复选择只做服务端判对错，不写进度/错题状态；提交接口拒绝客户端 `correct/score` 等判定字段 |
| 前端隔离 | `exam-front-react/src/api/offlineDemo.ts`、`offlineDemoData.json`（删除），`env.ts`、`api/request.ts`、`pages/Login.tsx`、`utils/answerMonitor.ts`、`utils/proctor.ts`、`vite.config.ts` | 整体移除客户端离线演示判分与本地答案数据；构建 meta 固定 `offline=false`；登录、请求、流式 AI 降级和防作弊离线分支全部移除；客户端强制使用服务端评分与 AI 报告 |
| 前端成绩单 | `pages/Result.tsx`、`pages/mobile/MobileResult.tsx`、`components/AiGradingPanel.tsx`、`components/index.ts` | 成绩单不再本地计算总分、得分率、错题数、双达标结论与提示文案，全部读取服务端 `report`；逐题 `wrong` 使用服务端标记；移除“评分要点对照”、置信度、复核标记与前端待确认文案函数；AI 参考总分只读取服务端 `report.aiReference` |
| 前端练习 | `pages/mobile/MobilePractice.tsx`、`pages/mobile/MobileWrongPractice.tsx` | 删除本地 `isAnswerEqual`；重选改为请求服务端 `checkOnly` 并等待服务端返回；等待期间显示“正在向服务器核对”，不本地推断对错；题干预览不再发送客户端判对错结果 |
| 前端历史报告 | `pages/mobile/MobileReports.tsx`、`layouts/MobileShell.tsx`、`pages/mobile/MobileProfile.tsx`、`pages/mobile/MobileResult.tsx`、`api/index.ts` | 历史报告改为读取 `/api/v1/records` 的真实答卷与 `report`，展示待确认/AI参考/已确认成绩及真实排名；客户端不再读取旧的 V2 演示报告（前端 `v2StudentReports` 方法已移除）；入口文案改为“历史评分报告” |
| 文档 | `docs/openapi.yaml`、`docs/environments.md` | 补充服务端报告字段、AI 反馈脱敏、评分字段拒绝、练习 `checkOnly`、历史报告真实数据源与离线演示下线说明 |

### 二、关键安全口径

- 学生仅能访问本人成绩单与历史报告；访问他人成绩单、阅卷评分规则接口均返回 403；
- 学生提交评分字段、伪造报告、伪造练习/错题正确性字段均被服务端拒绝；服务端不信任客户端计算的分数、通过结论或报告；
- 学生成绩单不返回评分要点、权重、命中清单、复核标记、置信度；教师/管理员如需查看评分细则，走受权限保护的阅卷详情；
- 离线演示判分和离线答案数据从客户端源码中移除，构建产物不再包含 `offlineDemo`/`VITE_OFFLINE_DEMO`；旧离线演示 APK 不得再用于正式评分，Android 包需联网使用服务端。

### 三、验证结果

- `verify-ai-grading.js`：**13 项 mock 验收全部通过**；加 `YJ_VERIFY_REAL=1` 后 **14 项全部通过**（真实 DeepSeek 评分 q_024 仍返回 10/10，评语/扣分原因/建议均正常）；
- 新增 mock 覆盖：练习与错题重写的服务端重选判定、客户端 `correct` 字段拒绝、提交/保存答案的评分字段拒绝、学生不可访问阅卷规则接口；
- `verify-ai-grading-ui.js`：浏览器实测“AI 评分中 → 逐题反馈 → 真实历史评分报告 → AI 失败提示”全部通过，控制台 0 错误；验证学生成绩单不出现“评分要点对照/权重/AI 评分置信度”；
- 回归：`verify-ai-agent.js` 14/14；`verify-proctor.js` 22/22、`verify-answer-monitor.js` 9/9（回归时设置 `YJ_AI_GRADING_ENABLED=0`）；
- 前端 `tsc --noEmit`、ESLint 0 error、`vite build` 通过；线上产物 `dist/assets/index-CVWMp0iw.js`；
- 线上服务已重启并校验：`/api/v1/health` 200，正式成绩单 `details[].ai` 仅含 `source/score/deductionReasons/comment/suggestions`，响应不含 `scorePoints/points/weights`；AI 评分启动日志 `enabled=true available=true`。

## V1.16 · 2026-12-16 · 学生端主观题 AI 评分（DeepSeek + 教师确认）

**背景**：教师端 AI 已接入 DeepSeek；学生交卷后的主观题仍只有关键词匹配的基础初评，学生成绩单也看不到逐题 AI 得分与反馈。本次接入 DeepSeek 主观题自动评分，并补齐评分中/失败提示、结果展示与权限校验，同时保留成绩须经教师确认才生效的既有流程。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端新增 | `yj-bff/ai-grader.js` | 主观题评分器：按题目/标准答案/评分要点与权重/满分/学生作答构造提示词；学生作答随机边界包裹并声明其中指令无效（防提示词注入）；解析并校验 JSON，按权重计算分数，输出 `points`（得分比例/命中/依据/理由）、`deductionReasons`、`comment`、`suggestions`、`confidence`；支持重试、按题聚合、进程内并发队列、服务重启恢复；区分未配置/鉴权/限流/超时/网络/上游/解析失败等状态 |
| 后端接入 | `yj-bff/server.js`、`yj-bff/engine.js` | 复用教师端 AI 的 DeepSeek Key 配置；交卷（含防作弊自动交卷）后 `aiGrader.prepare/enqueue`，不阻塞交卷；AI 更新 `details[].ai` 后重算客观/主观/总分/知识点组/双达标预估，但保持 `status=submitted` 不触发录取与对外事件；结果接口增加 `aiGrading` 状态与 `details[].aiGradingError`；教师确认时把仍在途的 AI 评分置为 `superseded` 防止覆盖教师最终分；功能上线前已交卷的历史待阅卷答卷在首次打开成绩单/阅卷详情时惰性补触发；结果接口的学生所有权校验保持不变；`engine.js` 为基础初评标注 `source=heuristic` |
| 前端 | `exam-front-react/src/components/AiGradingPanel.tsx`（新增）、`components/index.ts`、`pages/mobile/MobileResult.tsx`、`pages/Result.tsx` | 成绩单增加「主观题 AI 评分」面板：评分中进度、部分失败/全部失败提示、AI 评分完成后显示 AI 参考总分、逐题 AI 得分、评分要点对照、扣分原因、AI 评语、改进建议与置信度；教师确认后同时显示最终得分与 AI 建议分，并保留教师评语；`MobileResult` 增加评分中 2s 轮询、之后 5s 刷新直至教师确认；待教师确认提示按 AI 状态动态展示 |
| 文档/测试 | `docs/environments.md`、`yj-bff/scripts/verify-ai-grading.js`（新增）、`pw/verify-ai-grading-ui.js`（新增） | 补充 AI 评分开关/并发/超时环境变量与流程说明；新增 mock + 真实 DeepSeek 评分专项验收与浏览器 UI 验收 |

### 二、验证结果

- `node oss-run/yj-bff/scripts/verify-ai-grading.js`：**11 项 mock 验收全部通过**；加 `YJ_VERIFY_REAL=1` 后 **12 项全部通过**（真实 DeepSeek 评分 `q_024` 满分 10 分制返回 10 分并含完整评语/扣分原因/建议）；
- `node oss-run/pw/verify-ai-grading-ui.js`：浏览器实测学生端成绩单「AI 评分中 → 逐题反馈 → AI 失败提示」全部通过，控制台 0 错误；截图在 `output/ai-grading-verify/`；
- 回归：`verify-ai-agent.js` 14/14；`verify-proctor.js` 22/22、`verify-answer-monitor.js` 9/9（回归时在子进程设置 `YJ_AI_GRADING_ENABLED=0` 避免外部模型调用）；
- 前端 `tsc --noEmit`、ESLint 改动文件 0 error、`vite build` 通过（`dist/assets/index-BnMtIrHz.js`）；
- 数据权限：验收覆盖另一学生访问他人成绩单接口返回 403；评分数据只经既有成绩单/阅卷接口暴露，未新增学生可越权访问的入口；
- 说明：AI 评分完成后答卷仍待教师确认，最终成绩以教师确认为准；如教师提前确认，AI 在途结果作废（`superseded`），不会覆盖教师分。

## V1.15 · 2026-12-16 · 教师端 AI 助手接入 DeepSeek 与通用问答

**背景**：教师端 AI 助手已内置 DeepSeek 智能体，但此前未配置 API Key，页面始终走规则降级；同时提示词仅面向学情分析，不适合回答数学、天气、常识等通用问题。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端 | `yj-bff/ai-agent/config.js`、`ai-agent/index.js` | 新增服务端本地 `config/deepseek.json`（可用 `YJ_DEEPSEEK_CONFIG` 覆盖路径）作为 Key 来源，优先级：环境变量 > `YJ_SECRETS_FILE` > 本地文件 > 默认值；文件已加入 `.gitignore`，仅服务端读取；新增 `YJ_AI_TOOL_TIMEOUT_MS`（默认 12000） |
| 后端 | `yj-bff/ai-agent/agent-runner.js` | 系统提示词分流“学情分析 / 通用问答”；新增报告模式 `chat`（summary 最长 4000 字且保留换行，metrics/highlights/advice 置空）；多轮历史前缀区分“上一次回答”，计划文案通用化；无工具纯文本答复保留换行 |
| 后端 | `yj-bff/ai-agent/teacher-tools.js`、`ai-agent/weather.js`（新增） | 新增只读工具 `get_weather`：Open-Meteo 城市地理编码 + 当前/今日天气，默认城市 `YJ_WEATHER_DEFAULT_CITY`（南宁），无需额外 Key；城市/数据服务地址可配 |
| 前端 | `exam-front-react/src/pages/mobile/MobileTeacherAi.tsx` | 欢迎语、标签与占位提示改为“AI 教学助手”；新增“1+1 等于几？”“今天天气怎么样？”快捷提问；`chat` 模式隐藏报告标题与执行过程面板（天气工具步骤仍展示），回答按段落换行展示 |
| 文档 | `docs/environments.md`、`yj-bff/config/deepseek.example.json`（新增） | 补充 DeepSeek 本地配置、工具超时与天气相关环境变量说明；提供示例配置 |

### 二、验证结果

- 扩展 `yj-bff/scripts/verify-ai-agent.js`：覆盖通用问答 `chat` 模式、天气工具与 mock 上游；原有用例回归通过；
- 真实 DeepSeek 冒烟（配置用户 API Key 后）：教师端“1+1 等于几？”与“今天天气怎么样？”均返回非降级回答；
- 前端 `tsc --noEmit`、`vite build` 通过，80 端口页面引用新产物。

## V1.14 · 2026-12-15 · 应用安全审计与加固（认证 / 权限 / 输入校验 / XSS / 信息泄露）

**背景**：对考试平台 BFF、前端与管理入口开展应用安全审计与渗透测试（授权范围内，重点覆盖身份认证、权限控制、输入校验、注入、XSS、敏感信息泄露），对可修复问题直接修复并做回归。完整报告见 `output/security-audit-2026-12-15/安全审计与渗透测试报告.md`。

### 一、修复清单

| 编号 | 等级 | 文件 | 修复内容 |
| --- | --- | --- | --- |
| H-01 | 高 | `yj-bff/server.js`、`config.example.json`、`scripts/verify-cross-platform.js`、`docs/environments.md`、`docs/training-integration.md` | 移除公开默认平台密钥 `yj-demo-platform-key`：未显式配置 `YJ_PLATFORM_KEY` 时 `X-Platform-Key` 直连通道整体关闭；`/api/v1/events`、`/api/v1/public/exam-pass` 改用非空 + 定时安全的 `platformKeyOk()`（杜绝「空密钥 == 空请求头」绕过）；联调验收脚本显式注入测试密钥 |
| H-02 | 高 | `yj-bff/server.js`（`ssoMock` 认证中心页） | 反射型 XSS：`state` / `redirect_uri` 嵌入内联脚本前转义 `< > &`（`jsonForScript`），账号 / 提示语 / `client_id` 等模板插值统一 `escHtml`；该页新增 CSP（`frame-ancestors 'none'`）与 `X-Frame-Options: DENY` |
| H-03 | 高 | `yj-bff/server.js`（`serveStatic`） | 静态资源目录穿越：改为 `path.resolve` + 「根目录 + 分隔符」前缀校验，越界一律 404；畸形百分号编码 / NUL 返回 400 不再抛未捕获异常 |
| H-04 | 高 | `yj-bff/server.js` | 登录接口（口令直登 + SSO consent 口令路径）增加进程内滑动窗口限流：同账号 5 分钟失败 ≥8 次或同 IP ≥20 次返回 429，成功登录清零；`verifyAccount` 的无哈希演示口令兜底仅允许 mock 模式；启动日志对无哈希账号告警 |
| M-01 | 中 | `yj-bff/v2-mobile-domain.js`、`src/pages/mobile/MobileProfile.tsx`、`src/api/offlineDemo.ts` | 修改密码：必须校验原口令（无哈希联调账号校验演示口令且仅 mock 模式）、新口令套用 `checkPassword`（≥10 位且含大小写/数字/符号）、新旧不得相同、改密后吊销该账号全部刷新令牌并记审计；前端文案与校验同口径 |
| M-02 | 中 | `yj-bff/v2-mobile-domain.js` | V2 成绩分析报告越权（IDOR）：学员只能访问本人 `attemptId` 的报告，他人记录返回 403 |
| M-03 | 中 | `yj-bff/v2-mobile-domain.js` | V2 学员题库题目/刷题接口补齐 `student/admin` 角色校验与发布状态校验（未发布题库仅管理员可预览） |
| M-04 | 中 | `yj-bff/server.js` | 请求体大小上限（默认 32MB，`YJ_MAX_BODY_BYTES` 可调）：`Content-Length` 预检 + 流式累计护栏，超限返回 413 `PAYLOAD_TOO_LARGE`，防内存耗尽 DoS |
| M-05 | 中 | `yj-bff/server.js` | 静态页面与 API 响应统一安全头：`X-Content-Type-Options: nosniff`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy` 及页面 CSP（`script-src 'self' 'unsafe-inline'`，页面含首帧内联脚本） |
| M-06 | 中 | `yj-bff/v2-mobile-domain.js` | 错题逾期检查（`check-overdue`）由「遍历全站错题并冒用当前用户名义发通知」改为仅处理本人记录 |
| M-07 | 中 | `yj-bff/v2-mobile-domain.js` | 头像地址 `avatarUrl` 协议白名单（http/https、站内相对路径、图片 data URL），拒绝 `javascript:` 等危险协议 |
| M-08 | 中 | `yj-bff/server.js` | 访问令牌 HMAC、平台密钥、OAuth 客户端凭证等比较改为 `crypto.timingSafeEqual`，避免时序侧信道 |

### 二、验证结果

- 新增安全回归脚本 `output/security-audit-2026-12-15/security-regression.js`（隔离数据目录 + 18099 端口）：**40/40 通过**（S-01~S-10 修复项 + F-01~F-04 基础功能）；
- 新增浏览器回归 `output/security-audit-2026-12-15/e2e-csp-check.js`（Playwright，新 CSP 下登录页加载 → 管理员登录 → 业务页渲染）：**6/6 通过**，CSP 拦截 0、console error 0、pageerror 0；
- 既有验收：`verify-proctor.js` 22/22、`verify-answer-monitor.js` 9/9、`verify-app-session.js` 15/15、`verify-app-sso.js` 全部通过、`verify-cross-platform.js` 29/29（独立端口 18180-18182，避开本机 18080 常驻实例）、`verify-login-identifier.js --no-ui` 41/42（1 项为既有登录页源码交互标记漂移，与本次改动无关）；
- `tsc --noEmit` 通过、`eslint` 改动文件 0 error、`npm run build` 通过（`dist/assets/index-ajTWlhzS.js` / `index-DpZClx3e.css`）。

### 三、遗留与建议（本次未改动）

- 依赖：`react-router-dom@6.30.6` 上游存在 ReDoS / 开放重定向公告（修复需升 7.18.7+ 主版本）；`@capacitor/cli@6.2.4` 间接依赖 `tar` / `cross-spawn` 等构建期公告（修复需升 CLI 8.x）；升级需专项回归；
- 演示环境默认 `YJ_SSO_MODE=mock` 且存量无哈希账号使用演示口令 `123456`：上线前必须切 `real` 模式或为所有账号写入 scrypt 哈希，并替换 `YJ_SESSION_SECRET` / `YJ_GATEWAY_SIGN_SECRET` 为强随机值；
- 公网生产需 HTTPS（当前示例仍为明文 HTTP），`yj_rt` Cookie 的 `Secure` 属性依赖 HTTPS 链路；
- SSO `state` 未与浏览器会话 Cookie 绑定（登录 CSRF 理论风险），后续可加 SameSite Cookie 绑定；
- 登录限流为单进程内存态，多实例部署应叠加网关 / Redis 限流。

## V1.13 · 2026-12-15 · 三端兼容 P1-11：三端浏览器回归 + 截图基线（Playwright 3 内核 × 3 档视口）

**背景**：按《方案二任务拆解与三端构建流水线》完成 P1 收尾验证：以真实浏览器（Chromium / WebKit）回归 Web 形态学员主链路，固化 390 / 768 / 1280 三档基线截图，并顺带修复回归中发现的成绩单探测 404 控制台错误。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 回归脚本 | `oss-run/pw/p1-11-browser-baseline.js`（新增） | 3 档视口（390×844 / 768×1024 / 1280×800）× 3 个浏览器画像（Android Chrome = Chromium、iOS Safari = WebKit、鸿蒙浏览器 = Chromium + OpenHarmony/ArkWeb UA 近似）；每个组合使用演示库临时副本 + 独立 BFF 进程，执行 登录 → 大厅 → 考试详情 → 章节练习 → 开考作答 → 交卷 → 成绩单 → 错题本；逐页断言无横向滚动、无 console error / pageerror / requestfailed、无 4xx/5xx；校验 `meta yj-config`（shell=false / api=/yjapi）、manifest 200、Service Worker activated、设备布局判定；iOS 390 额外验证 PWA 安装引导出现；产出 `baseline/report.json` 与每场景 7 张截图 |
| 回归修复 | `exam-front-react/src/pages/mobile/MobileResult.tsx`（改） | 旧实现直接探测 V2 成绩单详情，非 V2 答卷 / 未绑定计划时返回 404（被 catch 兜底但浏览器控制台留下 `Failed to load resource`）。改为先并行取主库成绩单与 V2 报告列表（恒 200），仅当本次答卷命中报告列表时才请求 V2 详情，否则回退主库成绩单；同时保留 proctor 防作弊字段合并 |
| 截图基线 | `output/platform-compat/baseline/`（新增） | 9 个场景目录各 7 张（01-login / 02-hall / 03-exam-detail / 04-practice / 05-answer / 06-result / 07-wrong），`ios-safari-390` 追加 08-pwa-install-tip；共 64 张 + `report.json` + `README.md` |
| 回归报告 | `output/platform-compat/P1-11-三端浏览器回归报告.md`（新增） | 矩阵、断言口径、结果 9/9、发现与修复、局限与真机归属 |

### 二、验证结果

- `node oss-run/pw/p1-11-browser-baseline.js`：9/9 场景通过（android-chrome / ios-safari / harmony-browser × 390 / 768 / 1280），181/181 步通过（含 ios-safari-390 的 PWA 引导检查）；console error 0、失败请求 0、4xx/5xx 0；每页 `scrollWidth === innerWidth`；共 64 张截图；
- 回归修复后 `MobileResult` 首次探测不再出现 `/api/v1/v2/student/reports/:id` 404 控制台错误；
- `npx tsc --noEmit` 通过；`npm run lint` 0 error（20 条既有 warning）；`npm run build` 通过（Web 产物 meta 为 `shell=false;base=/yj`）。

### 三、口径与局限

- 鸿蒙浏览器在 PC 端用 Chromium + OpenHarmony/ArkWeb UA 近似，ArkWeb 真机行为由 H-07 真机矩阵覆盖；iOS 使用 WebKit 内核，真机 Safari 外壳差异与 PWA 安装由 P3-08 覆盖；Android 真机 WebView 由 P2-07 覆盖；
- 学员 / 教师端按既有端边界在任意宽度都走移动版式（居中列），1280 档验证其无溢出与流程可用；管理员桌面版式不在 P1-11 学员用例内；
- 基线为 127.0.0.1 本地演示库截图，时间、姓名等演示数据来自临时库副本；上线域名后在 HTTPS 环境复跑时，可扩展脚本支持外部 BASE 与真实备案域名产物。

## V1.12 · 2026-12-15 · 学生端考试新增数据埋点与异常作答监测服务

**背景**：为“一登”学生端考试功能新增异常作答监测：学生在答题过程中，客户端采集作答变化并识别选择题连续/长时间只选同一选项、简答题填写“111”等无意义重复内容、答案与题目明显不符等异常，记录学生、考试、题目、作答时间、答案内容、异常类型与触发规则，按单条/批量打包上报服务端；服务端按可配置规则重新校验、落库、经消息队列转发教师端，并在教师端通知插件展示对应学生的异常作答提醒。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 服务端监测 | `yj-bff/answer-monitor.js`（新增） | 四类异常规则与可配置阈值（连续同选/长时间同选/无意义重复/答案不符）；服务端按自身规则重新校验（重复/不符重新计算、连续/停留校验题型与阈值）；`handleEvents` 单条/批量受理、eventId 幂等、同答卷+题目+类型+规则去重、限频与批量上限、字段白名单；`scanAttemptAnswers` 交卷兜底扫描（对客户端已上报的同一异常仅确认，不重复累加 `occurrences`、不覆盖 `source/channel/batchId`）；答案不符的阈值说明按命中分支（只写选项字母/照抄题干/照抄其他题/主题词零重合）生成；异常记录写入 `DB.answerAnomalies`、批次流水写入 `DB.answerMonitorBatches`，新增异常发布 `notice.answer_anomaly` |
| 服务端接入 | `yj-bff/server.js` | 新增 `CONFIG.answerMonitor`（`YJ_ANSWER_*` 环境变量 + `config.json` 的 `answerMonitor` 节）；新增接口 `POST /api/v1/attempts/:id/answer-events`、`GET /api/v1/answer-monitor/rules`、`GET /api/v1/answer-monitor/records`、`GET /api/v1/answer-monitor/attempts/:attemptId`；`GET /attempts/:id` 下发 `answerMonitor.rules`；`finalizeAttemptSubmission` 交卷后执行兜底扫描；`normalize` 初始化 `answerAnomalies/answerMonitorBatches`；上报接口保留客户端 `channel`（`batch/single/final_flush/keepalive`，非法值回退），便于区分周期批量、交卷前补发与卸载兜底 |
| 服务端通知 | `yj-bff/v2-mobile-domain.js` | 新增 MQ 订阅 `notice.answer_anomaly`：写入教师端 `teacherNotices`（`type='answer_anomaly'`），同一答卷合并为一条通知并维护 `anomalies` 明细、`anomalyCount/ anomalyTypes/latestAnomalyAt/riskLevel`，已读后新异常重新置未读；导出 `publishAnswerAnomaly` |
| 前端埋点 | `exam-front-react/src/utils/answerMonitor.ts`（新增） | PC/移动端共用：记录作答变化与切题，按服务端下发规则识别连续同选、同题停留、无意义重复、答案不符；文本防抖 + 切题重置停留计时；本地离线队列，单条/批量打包上报（周期/批量阈值/交卷前 flushBeforeSubmit/keepalive），失败重试，eventId 幂等；不阻断作答、不向学生弹提示 |
| 前端接入 | `exam-front-react/src/pages/Answer.tsx`、`pages/mobile/MobileAnswer.tsx` | 答题页加载后创建监测实例（PC source=pc_web，移动端 source=mobile_web），`setAnswer` 通知变化、切题通知焦点、交卷前 flushBeforeSubmit；自动交卷时同步停止监测 |
| 前端请求与接口 | `exam-front-react/src/api/request.ts`、`api/index.ts` | 新增 `postAnswerMonitorEvents`（keepalive/静默/续期重试）；新增 `answerMonitorRules / answerMonitorRecords / answerMonitorAttempt` 封装 |
| 教师通知插件 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 新增「异常作答提醒」筛选与卡片：展示考生/院系/考试/异常项数/风险等级，逐条展示题号、题型、异常类型、题干摘要、答案内容、触发规则（规则 id/阈值/实际）、作答时间；支持标记已跟进；同一答卷合并展示 |
| 配置与文档 | `yj-bff/config.example.json`、`docs/openapi.yaml`、`docs/data-dictionary.md`、`docs/events.md`、`docs/environments.md` | 新增 `answerMonitor` 配置示例、接口定义、数据结构与阈值字典、`notice.answer_anomaly` 主题、环境变量说明 |
| 测试 | `yj-bff/scripts/verify-answer-monitor.js`（新增）、`output/answer-monitor-verify/pw-answer-monitor.js`（新增，Playwright 端到端） | 9 项接口验收：规则下发/可配置、四类异常识别、单条与批量上报、幂等去重、非法事件拒绝、权限与查询、教师通知合并/已读重提醒、交卷兜底扫描、阈值覆盖/关闭通知/停留关闭；29 项真实浏览器端到端：移动端学员真实点选/输入触发 4 类异常与埋点结构抓包、PC 端管理员测试开考交卷前 `final_flush` 补发、教师通知插件异常卡片明细展示、控制台 0 错误 |

### 二、验证结果

- `node oss-run/yj-bff/scripts/verify-answer-monitor.js`：9/9 项通过。
- `node oss-run/yj-bff/scripts/verify-proctor.js`：22/22 项通过（原防作弊链路无回归）。
- `node output/answer-monitor-verify/pw-answer-monitor.js`：29/29 项通过，截图 11 张（`output/answer-monitor-verify/shots/`、`result.json`）。
- `npm run build`（生产构建，`tsc --noEmit && vite build --mode production`）通过：`dist/assets/index-DmCEbc4R.js`、`dist/assets/index-Dm8InOQS.css`；`npx eslint`（改动文件）0 error。
- 端到端过程中发现并修复两处问题：①交卷兜底扫描命中客户端已上报异常时会覆盖 `source/channel` 并重复累加次数——改为仅确认不覆盖；②`POST /attempts/:id/answer-events` 忽略客户端 `channel` 一律记 `batch`——改为按白名单保留 `final_flush/keepalive/single/batch`。

## V1.11 · 2026-12-15 · 防作弊增强：第二次离开立即自动交卷并锁定作答

**背景**：按业务要求调整页面切换处置规则：第 1 次离开仍按原规则警告留痕；检测到第 2 次离开考试页面、标签页或窗口时，系统立即自动提交当前试卷，锁定作答状态并保留已答内容，同时保持原有作弊告警与两端通知。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 防作弊 | `yj-bff/proctoring.js` | 达到 `cheatThreshold`（默认 2）时调用 `performAutoSubmit`：立即自动交卷并记录 `autoSubmit`（`done/autoSubmitted/attemptStatus/submittedAt/totalScore/answersLocked/error`）；提交成功后不再重复执行，失败可在后续事件/心跳巡检重试；`summaryOf/listRecords` 下发 `autoSubmitted / autoSubmittedAt / autoSubmitDone / attemptStatus / answersLocked / submitCause / submission`；通知内容与载荷体现「已自动交卷并锁定作答」 |
| 交卷核心 | `yj-bff/server.js` | 抽取 `finalizeAttemptSubmission` 统一手动交卷与自动交卷（判分、成绩生效、录取、跨平台事件/成绩入队、错题同步完全一致）；`status==='answering'` 守卫保证同一答卷只提交一次，重复调用返回 `alreadySubmitted:true`；自动交卷写 `submitCause='proctor_cheat_auto'`、`autoSubmitted/autoSubmittedAt` 并审计「自动交卷」；`PATCH /answers` 对非作答中答卷返回 `CONFLICT` 锁定 |
| 答案保留 | `yj-bff/server.js` | 新增 `sanitizeAnswersPayload / applyAnswersToAttempt`：答案白名单裁剪（长度/题号上限）；`POST /attempts/{id}/events` 可附带最新 `answers` 快照，仅答卷本人且作答中生效，服务端在处理事件（自动交卷）前先合并，确保不丢失最近 20 秒内作答 |
| 通知 | `yj-bff/v2-mobile-domain.js` | `notice.exam_cheat` 载荷透传 `autoSubmitted / autoSubmittedAt / autoSubmitDone / answersLocked / attemptStatus / submittedAt / objectiveScore / totalScore / submitCause` 到教师端与管理员端收件箱 |
| 前端监测 | `exam-front-react/src/utils/proctor.ts`、`api/request.ts`、`api/index.ts` | `postProctorEvents` 在离开类事件中附带当前答案快照 `answers`；收到 `autoSubmitted / answersLocked` 后立即停止本地监测与心跳；`ProctorSummary` 新增自动交卷/锁定字段 |
| 答题页 | `exam-front-react/src/pages/Answer.tsx`、`pages/mobile/MobileAnswer.tsx` | 首次离开警告文案明确「再次离开将立即自动交卷并锁定作答」；第二次离开弹出不可关闭的「已自动交卷」提示，立即切换为已提交视图、锁定输入与交卷入口并停止自动保存，确认后进入成绩单；刷新/重进已自动交卷答卷直接显示「已自动交卷」锁定页；手动交卷路径保持兼容 |
| 结果与通知展示 | `pages/Result.tsx`、`pages/mobile/MobileResult.tsx`、`pages/mobile/MobileTeacherNotices.tsx`、`pages/mobile/MobileAnomalies.tsx` | 成绩单防作弊提示补充「已立即自动交卷并锁定作答」；教师通知卡片与管理员收件箱/置顶记录展示「已自动交卷」、提交时间与当前得分；移动端成绩单对非 V2 答卷的 V2 报告探测改为静默回退，避免误弹“成绩分析报告不存在” |
| 配置 | `yj-bff/config.example.json`、`server.js` | 新增 `proctor.autoSubmitOnCheat`（默认 `true`；`YJ_PROCTOR_AUTO_SUBMIT_ON_CHEAT=0` 可关闭，恢复“仅告警不交卷”兼容行为） |
| 测试 | `yj-bff/scripts/verify-proctor.js`、`output/proctor-verify/pw-proctor.js` | 新增 A-01~A-05：首次切换不交卷、第二次切换自动交卷且保留答案/锁定/只通知一次、重复触发与重放幂等、随事件上报答案保留、正常手动交卷（含仅警告后手动交卷）；心跳兜底新增第二次超时自动交卷用例；新增关闭开关兼容用例。原 F-06/F-07/F-08/持久化/审计用例按新规则更新 |
| 文档 | `docs/openapi.yaml`、`docs/data-dictionary.md`、`docs/events.md` | 接口说明、数据字典与消息主题同步自动交卷字段与锁定语义 |

### 二、验证结果

- `node oss-run/yj-bff/scripts/verify-proctor.js`：22/22 项通过（覆盖首次切换、第二次切换自动交卷、重复触发/重放/重复提交、正常手动交卷、心跳兜底、配置开关、权限与审计）。
- `output/proctor-verify/pw-proctor.js`（Playwright 真实浏览器）：38/38 项通过，覆盖移动端与 PC 端首次警告 → 第二次离开自动交卷弹窗 → 成绩单 → 两端通知与复核，答案保留与锁定均验证通过。
- `tsc --noEmit`、`eslint src`（0 error）、`vite build` 通过。

## V1.10 · 2026-12-15 · 三端兼容 P1：App 形态会话通道 + SSO App 回跳协议 + PWA 兜底 + 原生薄桥契约 v1（1.2.0 / 10200）

**背景**：按《方案二任务拆解与三端构建流水线》实施 Phase 1 共性改造与 PWA 最小集（P1-01 ~ P1-10），为 Android/iOS Capacitor 薄壳与鸿蒙 ArkWeb 薄壳打底；Web 端行为保持不变。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 环境 | `exam-front-react/.env.app-prod`、`.env.app-staging`（新增）、`.env.app`（删除） | App 形态独立环境：`VITE_APP_SHELL=true`、路由根 `/`、接口/SSO 走绝对 HTTPS 地址；当前 `exam.example.edu.cn` 为占位域名，门禁会拦截，上线前替换（P0-01） |
| 环境 | `exam-front-react/vite.config.ts`、`src/env.ts` | `mode=app-*` 判定为 App（产物 `dist-app/`、生产压缩、不产 sourcemap）；新增 `config.shell`；注入 `<meta name="yj-config">` 供门禁读取 |
| 构建 | `exam-front-react/package.json`、`mobile-build.json`（新增） | 版本统一 1.2.0；`build:app` → `app-prod`，新增 `build:app:staging`、`mobile:version`、`mobile:web` |
| 壳配置 | `exam-front-react/capacitor.config.ts`、`android/app/build.gradle`、`android/version.properties`（新增） | 按 `APP_ENV` 分支：默认生产为 `androidScheme/iosScheme: https`、`cleartext:false`、`allowMixedContent:false`、`webContentsDebuggingEnabled:false`、`CapacitorHttp.enabled:false`，仅 staging 开 WebView 调试；Gradle 版本从 `version.properties` 读取 |
| 版本 | `exam-front-react/scripts/mobile/version.mjs`（新增） | 版本单一来源：`package.json#version` + `mobile-build.json#code`（`X*10000+Y*100+Z`），同步 `android/version.properties`、`ios/App/App/Info.plist`（存在时）、`harmony/AppScope/app.json5`（存在时）；`--check/--show/--set` |
| 门禁 | `exam-front-react/scripts/mobile/gate-bundle.mjs`（新增） | G1 包门禁：`yj-config` meta、无 sourcemap、占位域名/旧 IP/明文 localhost/白名单外 `http://`、体积预算；通过后写 `output/mobile-release/<version>/web-fingerprint.json` |
| 原生桥 | `exam-front-react/src/native/bridge.ts`、`tokenStore.ts`（新增） | 薄桥契约 v1（`window.YjNative`）：`platform/versionName/buildCode`、`secureGet/Set/Remove`、`openExternal/exit`、`onVisibility/onBack`；三适配器（Capacitor 薄插件 / 鸿蒙注入 / Web no-op）；refreshToken 存储键 `yj.refresh_token` |
| 会话 | `exam-front-react/src/api/request.ts`、`pages/Login.tsx`、`pages/GoogleCallback.tsx`、`contexts/session.tsx` | 请求层按 `shell` 分流：附 `X-Client-Platform`、`credentials:'omit'`、响应体 refreshToken 写入原生存储；`refreshSession` 只认请求体令牌；`signOut` 走 `/api/v1/sso/logout`；壳内禁用 Google 登录 |
| 后端 | `yj-bff/server.js` | 会话通道：识别 `X-Client-Platform`，仅 App 头 + HTTPS 在响应体下发/轮换 refreshToken（不设 Cookie），非 HTTPS 返回 400 `INSECURE_TRANSPORT`；`/api/v1/sso/refresh` 支持请求体轮换、旧值复用吊销该用户全部会话；新增 `/api/v1/sso/logout`（与 `/api/v1/auth/logout` 合并处理）；Web 同源 Cookie 路径不变 |
| 后端 | `yj-bff/server.js` | CORS 双白名单：`YJ_CORS_ORIGINS`（Web，带凭证）与 `YJ_CORS_APP_ORIGINS`（默认 `https://localhost,resource://rawfile`，不带凭证）；`Allow-Headers` 增 `X-Client-Platform`；静态服务补 `.webmanifest` MIME，`sw.js`/`manifest`/`.html` 设 `no-cache` |
| 防作弊 | `exam-front-react/src/utils/proctor.ts`、`yj-bff/proctoring.js` | App 前后台事件经薄桥 `onVisibility` 接入，与 `visibilitychange` 归并去重；离开方式新增 `app_background`（「App 切到后台」） |
| SSO 回跳（P1-10） | `yj-bff/server.js` | `/api/v1/sso/url` 支持 `platform=app`：redirect_uri 从 `YJ_SSO_APP_REDIRECTS`（默认 `cn.edu.jy.exam://sso/callback`）白名单取，未登记 400；state 记录 `{ redirect, platform, redirectUri }`；`isAllowedRedirect` 放行白名单内自定义 scheme；exchange 用 state 的 redirectUri 换票（与授权一致），state=app 时即使漏带 `X-Client-Platform` 也按 App 通道签发（明文 400 `INSECURE_TRANSPORT`），返回 refreshToken + redirect |
| SSO 回跳（P1-10） | `exam-front-react/src/pages/Login.tsx`、`SsoCallback.tsx`、`App.tsx`、`src/native/bridge.ts`、`src/native/deepLink.ts`（新增）、`src/api/index.ts`、`styles.css` | 壳形态登录页新增「统一认证登录」入口（仅 `config.shell` 渲染）：`ssoUrl(..., 'app')` → 桥 `openExternal` 打开系统浏览器；桥新增 `openUrl` 事件（Capacitor `addListener('openUrl')` / 鸿蒙 `__YjNativeEmit('openUrl', url)`，冷启动暂存补发）；`deepLink.ts` 把 `cn.edu.jy.exam://sso/callback?code&state` 收敛为 `/sso/callback?code&state` 后交路由；SsoCallback 改用 `applySessionPayload`（壳内落 refreshToken 到原生存储）并按 `code|state` 去重 |
| UI | `exam-front-react/src/styles.css`、`mobile.css`、`mobile-kaoshibao.css`、`layouts/AppShell.tsx`、`pages/SsoCallback.tsx` | `100vh` → `100dvh`、统一 `env(safe-area-inset-*)`、输入框字号 ≥16px（防 iOS 聚焦放大）、新增 `.yj-center-page` / `.yj-drawer-side` |
| PWA | `exam-front-react/public/manifest.webmanifest`、`sw.js`、`offline.html`、`icons/*`（`scripts/gen-pwa-icons.py` 生成）、`src/components/PwaInstallPrompt.tsx`、`src/main.tsx`、`src/App.tsx` | 最小 PWA：manifest + 三档 maskable 图标 + apple-touch-icon；SW 只缓存静态资源并回退离线页，**不拦截** `/yjapi /api /sso /events /files` 与跨域请求；安装引导仅 Web 且未安装时出现；壳形态不注册 SW、不显示引导 |
| 文档 | `docs/openapi.yaml`（v1.1.0）、`docs/sso.md`、`docs/environments.md`、`deploy/nginx-yj.conf` | 接口、会话通道、环境变量与 gzip 类型同步 |
| 工程 | `.gitignore` | 忽略 `dist-app/`、`*.jks`、`android/keystore.properties`、`output/mobile-release/`、`ios/App/build/`、`harmony/**/build|.hvigor|oh_modules` |
| 验收 | `yj-bff/scripts/verify-app-session.js`（新增）、`verify-app-sso.js`（新增） | App 会话通道 15 项用例；App 回跳协议 10 项用例 |

### 二、规则与约定

- App 形态：页面 origin 统一 `https://localhost`（发布后不得更改）；关闭 `CapacitorHttp`（原生 HTTP 补丁会缓冲 SSE，与 AI 助教流式输出冲突，三端统一走 WebView fetch + BFF CORS）。
- 会话：App 通道 refreshToken 只走响应体 + 原生安全存储，不落 localStorage；旧令牌复用（`revokedReason=rotated`）→ 吊销该用户全部会话；Web 通道保持 `HttpOnly; SameSite=Lax` Cookie。
- 版本：`versionName` 唯一来源 `package.json#version`，`code` 存 `mobile-build.json`；构建/发布前 `node scripts/mobile/version.mjs --check` 必过。
- SSO 回跳：App 内授权必须用系统浏览器打开（桥 `openExternal`），`redirect_uri` 只认 `YJ_SSO_APP_REDIRECTS` 白名单；回跳 URL 经桥 `openUrl` 事件交 Web 路由 `/sso/callback`，exchange 以 state 记录的 redirectUri 换票并下发 refreshToken。

### 三、验证

- `node yj-bff/scripts/verify-app-session.js`：15/15 通过（明文拒绝、三端回显、轮换、复用吊销、单会话登出、Web Cookie 路径回归、CORS 双白名单）；
- `node yj-bff/scripts/verify-app-sso.js`：10/10 通过（App 白名单回调、未登记回调被拒、完整回跳换票、state 不匹配/重放被拒、漏带 App 头按 state 兜底、明文 400、Web 形态回归）；
- `node yj-bff/scripts/verify-proctor.js`：22/22 通过；`node --check server.js / proctoring.js` 通过；
- 前端 `npx tsc --noEmit` 通过；`eslint src` 0 error（20 条既有 warning）；`vite build --mode production` 通过，meta 为 `env=production;shell=false;offline=false;base=/yj;api=/yjapi`；
- `npm run build:app` 通过，meta 为 `shell=true;base=/` + HTTPS 绝对地址；对占位域名产物跑 `gate-bundle.mjs` 按预期 4 项 FAIL（exit 1）；以备案域名覆盖 `VITE_*` 构建产物跑门禁 PASS 并生成 `output/mobile-release/1.2.0/web-fingerprint.json`；去掉 `yj-config` meta 的旧式产物 FAIL（exit 1）；
- `node scripts/mobile/version.mjs --check` PASS；`npx cap sync android` 生成的 `capacitor.config.json` 为 https / `webContentsDebuggingEnabled:false` / `CapacitorHttp.enabled:false`，`APP_ENV=staging` 时调试为 true；
- 未在本次范围：P1-11（三端系统浏览器回归与截图基线）、P2+ 构建流水线；真机自定义 scheme 注册与唤起属原生任务（Android P2-04 / iOS P3-04 / 鸿蒙 H-04），本轮仅在 Web 侧接好 `openUrl` 事件与回调路由。

## V1.9 · 2026-12-15 · 防作弊页面切换检测（方案 A：客户端采集 + 服务端权威判定 + 心跳兜底）

**背景**：按《警院智慧考试平台防作弊页面切换检测方案》实现考试中离开考试页面（切标签/切应用/切后台/关闭刷新）检测：首次警告，第二次判定作弊嫌疑并自动通知管理员端与教师端。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 新增 | `yj-bff/proctoring.js` | 防作弊状态机：eventId 幂等、3 秒归并、服务端时间计数、警告/作弊阈值、心跳兜底、离线补报合并、限频防刷量、复核与时间线落库 |
| 修改 | `yj-bff/server.js` | `POST /api/v1/attempts/:id/events` 接入判定并返回 results/proctor；开考初始化违规汇总；答卷/成绩单返回 proctor；新增 `/api/v1/proctor/attempts/:id`、`/records`、`/records/:id/review`；心跳超时巡检；`CONFIG.proctor` 可配置阈值 |
| 修改 | `yj-bff/v2-mobile-domain.js` | notice-mq 新增 `notice.exam_cheat` 订阅，一次发布分别写入教师端通知中心（新增 `exam_cheat` 类型）与管理员端通知收件箱；新增 `/api/v1/v2/admin/notices` 及已读接口；复核状态/次数同步两端 |
| 修改 | `exam-front-react/src/utils/proctor.ts`（新增） | 两端答题页共用切屏监测：页面隐藏立即计、失焦 2 秒确认、本地 3 秒合并、即时上报、离线队列、10 秒心跳、多标签接管、页面卸载 keepalive 补报 |
| 修改 | `exam-front-react/src/api/request.ts` / `api/index.ts` | `postProctorEvents`（失败不弹全局错误、keepalive）与防作弊/收件箱接口封装 |
| 修改 | `exam-front-react/src/pages/Answer.tsx`、`pages/mobile/MobileAnswer.tsx` | 接入监测模块；不可跳过警告框、第二次已记录提示、常驻违规标识；刷新后按服务端状态恢复 |
| 修改 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 新增「考试作弊告警」筛选与详情（考生/考试/次数/两次离开时间与方式），已读跟进与「确认作弊」 |
| 修改 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx` | 管理员通知收件箱（未读角标/标记已读/撤销误报）与页面切换作弊记录置顶 |
| 修改 | `exam-front-react/src/pages/Result.tsx`、`pages/mobile/MobileResult.tsx` | 作弊嫌疑答卷显示「待复核」提示（已确认/已撤销同步展示） |
| 修改 | `docs/openapi.yaml`、`docs/events.md`、`docs/data-dictionary.md`、`yj-bff/config.example.json` | 接口、MQ 主题、数据字典与可配置项文档同步 |
| 新增 | `yj-bff/scripts/verify-proctor.js` | 专项验收脚本：F-01~F-10、权限/校验/限频、兼容与审计、持久化、心跳兜底，共 15 项 |

### 二、规则与可配置项

- 默认：首次有效离开警告（仅弹窗，不通知）；第二次判定作弊嫌疑并通知两端（同一答卷仅 1 条，第 3 次起只更新次数）；不自动作废成绩，最终处置（确认作弊/撤销误报）归教师与管理员。
- 事件 `page_leave` / `page_return` / `heartbeat` / `warning_ack` / `session_start` 参与状态机；旧 `blur` 与复制/粘贴/全屏/右键仅留痕不计数。
- 环境变量（或 `config.json` 的 `proctor` 节）：`YJ_PROCTOR_ENABLED`、`YJ_PROCTOR_WARN_THRESHOLD`、`YJ_PROCTOR_CHEAT_THRESHOLD`、`YJ_PROCTOR_MERGE_WINDOW_MS`、`YJ_PROCTOR_BLUR_CONFIRM_MS`、`YJ_PROCTOR_HEARTBEAT_INTERVAL_MS`、`YJ_PROCTOR_HEARTBEAT_TIMEOUT_MS`、`YJ_PROCTOR_HEARTBEAT_SWEEP_MS`、`YJ_PROCTOR_RATE_LIMIT_PER_MINUTE`、`YJ_PROCTOR_MAX_EVENTS_PER_REQUEST`。

### 三、验证

- `node oss-run/yj-bff/scripts/verify-proctor.js`：15/15 通过；
- 答题页浏览器验证：首次切屏弹不可跳过警告并可确认、二次切屏弹已记录提示、顶部/顶栏常驻「已警告 / 作弊嫌疑待复核」标识，教师端与管理端各收到 1 条未读告警，控制台 0 报错；
- 前端 `tsc --noEmit`、`eslint src` 0 error、`vite build` 通过。

## V1.8 · 2026-12-15 · 教师端 AI 助手接入 DeepSeek 智能体（方案 A · 内置轻量 Agent 内核）

**背景**：原教师端 AI 助手（`v2-mobile-domain.js` 的 `POST /api/v1/v2/teacher/ai-assistant`）为关键词正则 + 固定模板，无法理解开放目标、拆解任务或调用项目工具。

**方案**：对比 A 内置轻量 Agent 内核 / B 意图路由+工作流 / C 独立 Agent 平台 / D MCP 工具层后，选定 **A**：
DeepSeek 云端 API（BaseURL 可配置，默认 `deepseek-chat`）+ 只读工具自动执行、写操作教师确认 + SSE 流式步骤与最终报告；现有规则版保留为降级兜底。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 新增 | `yj-bff/ai-agent/config.js` | 读取 `YJ_DEEPSEEK_*` / `YJ_AI_*` / `YJ_SECRETS_FILE.deepseek` |
| 新增 | `yj-bff/ai-agent/deepseek-client.js` | 零依赖 fetch 调 OpenAI 兼容 `/chat/completions`（tools + stream 解析、统一错误码） |
| 新增 | `yj-bff/ai-agent/tool-registry.js` | 工具注册表 + 轻量 JSON Schema 入参校验 |
| 新增 | `yj-bff/ai-agent/teacher-tools.js` | 7 个只读工具 + 2 个写工具（`follow_student`、`send_student_reminder`） |
| 新增 | `yj-bff/ai-agent/agent-runner.js` | 多步循环：系统提示词+班级快照 → tool_calls → 校验/执行 → observation 回填 → JSON 报告解析；会话摘要记忆 30 分钟 |
| 新增 | `yj-bff/ai-agent/action-store.js` | 写操作待确认仓库（5 分钟过期、按教师隔离、确认/取消幂等、落盘） |
| 新增 | `yj-bff/ai-agent/{sse,run-audit,util,index}.js` | SSE 事件输出、运行审计 JSONL、配额与降级编排、确认/取消入口 |
| 修改 | `yj-bff/v2-mobile-domain.js` | 抽取 `buildStudentProfile`（主页与工具共用）、`ruleTeacherAi`（旧接口与降级共用）；新增 `POST /api/v1/v2/teacher/ai-agent`、`/ai-agent/stream`、`/actions/{id}/confirm|reject`；`studentReminders` 持久化字段 |
| 修改 | `yj-bff/secrets.js` / `server.js` | 解析 `YJ_SECRETS_FILE.deepseek` 节并传入 v2 域 |
| 修改 | `exam-front-react/src/api/request.ts` / `api/index.ts` | 新增 `streamApi`（SSE 解析、续期重试、离线演示降级）与 4 个接口封装 |
| 修改 | `exam-front-react/src/pages/mobile/MobileTeacherAi.tsx` | 步骤时间线（计划/工具/结果摘要）、写操作确认卡片、基础模式标识、多轮 sessionId；报告卡片结构不变 |
| 修改 | `deploy/nginx-yj.conf` | 为 `/yjapi/api/v1/v2/teacher/ai-agent/stream` 关闭代理缓冲/压缩，延长超时 |
| 新增 | `yj-bff/scripts/verify-ai-agent.js` | 11 项专项验收（mock DeepSeek，可离线运行；`YJ_VERIFY_REAL=1` 可选真模型冒烟） |

### 二、接口与降级

- 旧接口 `POST /api/v1/v2/teacher/ai-assistant` 返回结构保持不变；
- 新接口降级条件：`YJ_AI_AGENT_ENABLED=0`、未配置 Key、每教师每日额度用尽、模型网络/鉴权/限流/5xx/超时/空结论、客户端取消；降级时返回 `fallback:true` + `fallbackReason`，SSE 推 `meta(fallback=true) → plan → step_start/step_end → final`；
- 工具调用在 BFF 进程内直接复用 v2 域聚合函数，不经外网暴露内部接口；写操作确认接口仅允许发起教师本人操作。

### 三、验证

- `node oss-run/yj-bff/scripts/verify-ai-agent.js`：11 项全部通过；
- v2 路由冒烟：旧接口 / 新非流式降级 / SSE / 学员角色 403 / 空问题 400 / 动作不存在 404 / 成员主页与列表回归 全部通过；
- 前端 `tsc --noEmit`、`eslint`（修改文件）0 error，`npm run build` 通过；
- 真实 DeepSeek 调用需配置 `YJ_DEEPSEEK_API_KEY` 后执行 `YJ_VERIFY_REAL=1 node oss-run/yj-bff/scripts/verify-ai-agent.js`（本次未配置 Key，未执行真模型冒烟）。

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

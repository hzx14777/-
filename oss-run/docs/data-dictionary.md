# 数据字典（约束规范 §9）

本平台所有接口出参、存储对象均遵循统一数据字典。

## 9.1 基础字段

### 9.1.1 业务对象

业务对象（user / course / chapter / question / paper / exam / record / admission / document / job）均包含：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | string | 业务主键，字母前缀 + 下划线/短横线编号（如 `u_stu1`、`e_py_ch1`、`att_seed_01`），全局唯一、不可变 |
| createdAt | string | 创建时间，ISO 8601 带时区，固定东八区格式 `2026-11-03T10:00:00+08:00` |
| updatedAt | string | 最近更新时间，同上格式 |
| createdBy | string \| null | 创建人 userId |
| updatedBy | string \| null | 最近更新人 userId |
| status | string | 状态码，英文小写下划线，见下方字典（用户对象除外，见 9.3 说明） |

> `user` 是本平台对认证中心身份的本地投影，状态由认证中心维护，故不带 `status`。

### 9.1.2 流水与事件记录

审计、事件、出站/入站队列属于流水记录，按各自信封定义字段，不套用业务对象的 `createdAt/updatedAt/createdBy/updatedBy`：

| 记录 | 字段 |
| --- | --- |
| 审计 audit_log | `id`、`at`（ISO 8601）、`actor`、`role`（仅 student/teacher/admin，系统动作为空）、`actorType`（user/system）、`action`、`target`、`detail` |
| 业务事件 event | `eventId`、`eventType`、`occurredAt`（ISO 8601）、`sourcePlatform`、`operatorId`、`data`（§11.3 信封） |
| 出站 outbox_item | `eventId`、`eventType`、`target`、`status`、`attempts`、`lastAt`、`lastError`、`payloadDigest`、`createdAt` |
| 入站 inbox_item | `eventId`、`eventType`、`occurredAt`、`sourcePlatform`、`operatorId`、`receivedAt`、`status` |

## 9.2 时间规范

- 所有时间字段为 **ISO 8601 带时区**，服务端统一输出 `YYYY-MM-DDTHH:mm:ss+08:00`（东八区）。
- 前端展示使用 `dayjs` / `dayjs().format('YYYY-MM-DD HH:mm')`，不做时区换算（平台仅面向境内使用）。

## 9.3 状态值字典（英文状态码）

### 考试记录 record.status

| 状态 | 含义 |
| --- | --- |
| answering | 答题中（已开始未交卷） |
| submitted | 已交卷，待阅卷确认 |
| graded | 已阅卷确认，成绩已发布 |

### 准入资格 admission.status

| 状态 | 含义 |
| --- | --- |
| active | 资格有效（双达标通过后授予） |
| used | 已用于对应课程考试 |
| revoked | 已撤销（违规或人工收回） |
| expired | 已过期（超出有效期） |

### 试卷 paper.status / 考试 exam.status

| 状态 | 含义 |
| --- | --- |
| draft | 草稿（工作台第三步保存未发布） |
| published | 已发布，学生可见可考 |
| archived | 已归档（考试结束，不再接受作答） |

### 试卷文档 document.reviewStatus（文档库 → 发布审核）

| 状态 | 含义 |
| --- | --- |
| pending | 待审核 |
| approved | 审核通过，可发布为考试 |
| rejected | 已驳回（含 reviewNote 驳回原因） |

### 题目 question.status

| 状态 | 含义 |
| --- | --- |
| published | 已上架，可进入组卷与命题候选池 |
| offline | 已下架（保留历史引用，不再进入组卷池） |
| archived | 已归档（长期不再使用） |

### 用户 user.status

本平台不持有用户状态：账号启停由论坛统一认证中心维护（§2.2 / §7.1），本平台只缓存身份投影（`userId / studentNo / realName / roles / permissions / organizationId / classId`）。登录时若认证中心判定账号禁用，本平台直接拒绝建立会话。

### 命题任务 job.status（对外）

| 状态 | 含义 |
| --- | --- |
| in_progress | 命题中（含排队、抽取正文、生成候选） |
| completed | 已完成（候选已产出，可进入审核） |

> 内部持久化另有 `running / done / reviewed` 三个中间取值，接口出口统一经 `jobStatusOut()` 归并为上面两个值。

### 出站事件 outbox_item.status（§11.4 失败留痕）

| 状态 | 含义 |
| --- | --- |
| pending | 待投递 |
| delivering | 投递中（已发起，等待响应） |
| delivered | 已成功投递至事件总线 |
| skipped | 未配置事件总线，跳过投递（payload 已留痕） |
| failed | 投递失败（含 lastError，可经管理端重试） |

### 入站事件 inbox_item.status

| 状态 | 含义 |
| --- | --- |
| processed | 已消费 |
| duplicate | 重复事件（eventId 已存在，幂等跳过；接口返回 `duplicate: true`，不新增记录） |
| ignored | 不支持的事件类型，留痕不处理 |
| ignored_user_not_found | 事件里的 userId 在本平台不存在，留痕不处理 |

## 9.4 统一枚举来源

- 角色固定为 `student / teacher / admin`（§8），来自 SSO 用户 `roles` 字段，本平台不自建角色。
- 审计记录另带 `actorType`（`user` / `system`）：系统自动动作（如消费 `course.completed` 后解锁章节）不是角色，`role` 留空、`actorType=system`，不参与任何权限判定，也不在角色字典中登记。
- `sourcePlatform` 固定为 `exam`（本平台 appCode）。
- 权限点格式为 `资源:动作`，全量清单见 README「角色与权限点」一节。
- **前端唯一字典实现**：`exam-front-react/src/constants/dictionary.ts`（中文名 + Tag 语义色）。接口只传英文编码，页面一律经该字典或 `StatusTag` 组件展示，不得在页面内新增临时映射表。

## 9.5 已下线字段（2026-11-04 整改）

| 字段 | 原用途 | 下线原因 |
| --- | --- | --- |
| `points` | 学生学习积分（考试通过后累加） | §3 积分属论坛平台职责；`/me`、`/hall.stats`、`/admissions` 已不再返回 |
| 权限点 `catalog:manage` | 课程 / 章节 / 知识点维护 | §3 课程内容维护属自学平台；本平台仅只读引用 `GET /api/v1/catalog` |

## 9.6 学习平台对接集合（2026-11-05 新增）

考试平台消费自学平台推送的学习进度与学习内容，落库为四个集合（详见 `docs/learning-integration.md`）。
均属业务流水，`createdBy/updatedBy` 固定为 `system`（写入方是平台间接口，不是自然人）。

### learningCatalog 学习内容目录

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | string | 主键，`lc_` 前缀 |
| courseId | string | 课程 ID，与本平台课程一对一 |
| title | string | 学习平台侧课程名（可能与本平台课程名不同） |
| sourcePlatform | string | 来源平台，固定 `selfstudy` |
| contents | array | 内容项：`contentId` / `title` / `type` / `chapterId` / `chapterName` / `kpIds` / `durationSec` / `order` / `url` |
| syncedAt（updatedAt） | string | 最近同步时间，ISO 8601 东八区 |

### learningContents 学生学习内容痕迹

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | string | 主键，`lnc_{userId}_{contentId}` |
| userId / studentNo | string | 学生标识，studentNo 为学号快照 |
| courseId / chapterId | string | 归属课程与章节（章节解析失败时为空，仅留痕不聚合） |
| contentId / contentTitle / contentType | string | 内容项标识、标题、类型（video/document/exercise/…） |
| kpIds | array | 关联知识点，用于与考试知识点对照 |
| percent | number | 内容进度 0-100，只增不减（乱序上报不倒退） |
| positionSec / durationSec / studiedSeconds | number | 播放位置、内容总时长、累计学习时长（秒） |
| status | string | `not_started` / `learning` / `completed` |
| startedAt / lastStudiedAt / completedAt | string | ISO 8601 东八区 |
| sourcePlatform / sourceBatchId | string | 来源平台与最近上报批次 |
| reportCount | number | 累计上报次数（用于识别重复推送与异常学习节奏） |

### learningProgress 学生学习进度汇总

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | string | 主键，`lp_{userId}_{chapterId}` |
| userId / studentNo / courseId | string | 学生与课程 |
| chapterId / chapterName | string | 章节 |
| percent | number | 章节进度 0-100。分母优先取内容目录的章节内容数，无目录时取已留痕内容数 |
| status | string | `not_started` / `learning` / `completed`，判定规则见 `docs/learning-integration.md` §5 |
| contentTotal / contentCompleted | number | 章节内容总数 / 已完成数 |
| studiedSeconds | number | 章节累计学习时长 |
| startedAt / lastStudiedAt / completedAt | string | ISO 8601 东八区；`completedAt` 一旦写入不因后续低进度上报清空 |

### learningReports 上报批次流水

| 字段 | 说明 |
| --- | --- |
| reportId | 批次号（有幂等键时与之一致） |
| idempotencyKey | `Idempotency-Key` 或 `batchId`，空表示该批不可幂等 |
| sourcePlatform / authMode | 来源平台、鉴权通道（`platform-key` / `service` / `user`） |
| gatewayUserId / requestId | 网关注入的用户（服务态为空）、全链路追踪 ID |
| itemCount / accepted / skipped | 提交条数、接收条数、跳过条数 |
| chapters / unlockedExams | 涉及的章节数、触发解锁的考试数 |
| result | 首次处理结果快照，幂等重放时原样返回 |
| at | 接收时间，ISO 8601 东八区 |

> 保留最近 500 批，超出部分自动丢弃（不影响已落库的进度与内容）。

### 章节完成联动

`learningProgress.status` 变为 `completed` 时，同时把 `chapterId` 追加进 `user.completed`（幂等），
从而满足考试的 `requireChapter` 前置条件。该动作写一条审计：`同步学习进度`（`actorType=system`）。

## 9.7 实训平台对接集合（2026-11-05 新增）

考试平台与实训平台之间的成绩类数据通道（详见 `docs/training-integration.md`）。
成绩单本身不落库——由 `attempt` + `paper` + `exam` + `admission` 实时组装（`training.buildScoreRecord`），
避免出现"平台成绩"与"对外成绩"两份数据打架；只落三类流水与实训侧数据。

### trainingPushLogs 成绩推送流水

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| pushId | string | 推送批次号，`tp_` 前缀，对端幂等键 |
| trigger | string | 触发方式，当前仅 `manual` |
| operatorId / operatorName | string | 触发推送的管理员 |
| scoreCount | int | 本批成绩条数 |
| attemptIds | string[] | 本批包含的答卷 ID（重试时按此重放） |
| examIds | string[] | 本批涉及的考试 ID |
| digest | string | 报文 sha256，便于与对端核对是否同一份数据 |
| status | string | `pending` / `delivering` / `delivered` / `failed` / `skipped` / `acknowledged` / `rejected` |
| attempts | int | 投递次数（含重试） |
| lastAt / lastError | string | 最近投递时间与失败原因（未配置时写明缺哪个配置项） |
| target / requestId | string | 实际投递地址、本次请求 ID |
| receiptStatus / receiptAt | string | 对端回执状态与时间 |
| createdAt | string | 创建时间，ISO 8601 东八区 |

> 保留最近 200 批。

### trainingReceipts 实训平台回执

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| receiptId | string | `trc_` + pushId，同一批次只保留一条（覆盖式） |
| pushId | string | 对应推送批次 |
| status | string | `accepted` / `partial` / `rejected` |
| scoreCount / acceptedCount | int | 对端收到条数 / 接受条数 |
| rejected | array | `[{ scoreId, reason }]`，最多 500 条 |
| message | string | 对端说明 |
| sourcePlatform / authMode / gatewayUserId / requestId | string | 来源与链路信息 |
| receivedAt | string | 回执时间 |

### trainingPracticumScores 实训成绩

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | string | `tps_` + 来源平台 + externalId，稳定主键 |
| externalId | string | 实训侧记录号，幂等键（与 sourcePlatform 联合唯一） |
| userId / studentNo / realName | string | 对应本平台学生（按 userId / studentNo / account 解析） |
| projectId / projectName / taskId | string | 实训项目与任务 |
| score / fullScore / rate | number | 得分、满分、得分率 |
| level / status | string | 实训侧等级与状态 |
| abilityScope | string[] | 实训覆盖的能力点 |
| gradedAt | string | 实训评分时间 |
| remark | string | 备注 |
| createdAt / updatedAt / createdBy / updatedBy | string | 统一审计字段，写入方为 `system` |

> 保留最近 2000 条。**该集合只供综合画像消费，不参与考试成绩与准入判定。**

### 成绩中心读模型（2026-11-05）

教师端「成绩中心」不新增集合：成绩行由 `attempts` + `papers` + `exams` + `users` + `admissions` 实时组装（`yj-bff/scores.js`），
字段口径与 `training.buildScoreRecord` 一致；页面仅追加 `userAccount` / `levelText` / `push` 三个展示字段，不落库。
列表中的「实训同步」状态来自 `trainingPushLogs` 反查（每条答卷取最近一次推送批次），因此该列只反映投递结果，不参与成绩计算。

## 防作弊 · 页面切换检测（2026-12-15，方案 A）

### proctorRecords 违规汇总（每份答卷一条，落库 db.json）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / attemptId / examId / paperId | string | 记录主键、答卷、考试与试卷 |
| studentId / studentName / studentNo / dept | string | 考生信息（服务端按登录态与库内用户补全，不信任客户端传入） |
| teacherId / teacherName | string | 对应教师/辅导员 |
| status | string | `normal` 正常 / `warned` 已警告 / `cheat_suspect` 作弊嫌疑（只前进不回退） |
| effectiveLeaveCount / cheatTriggered | int / boolean | 有效离开次数；是否已触发作弊嫌疑 |
| firstLeaveAt / lastLeaveAt / warnedAt / warningAckAt / cheatDetectedAt | string | 首次离开、最近离开、警告下发、警告确认、判定作弊时间（ISO 8601 东八区） |
| activeSessionId / lastHeartbeatAt / heartbeatMissing | string / string / boolean | 最近活动会话（多标签接管）、最近心跳、心跳失联标记 |
| timeline | array | 离开时间线：`{ seq, leaveAt, returnedAt, durationMs, method, methodLabel, source, offline, offlineDelayMs, reconciled, decision }` |
| eventResults | object | eventId → 首次判定结果（幂等重放返回首次结果） |
| notification | object | `{ id, topic:'notice.exam_cheat', dedupeKey:'cheat:{attemptId}', status, publishedAt, adminDeliveredAt, teacherDeliveredAt }` |
| autoSubmit | object | 第二次离开触发的自动交卷结果：`{ required, attempted, done, autoSubmitted, alreadySubmitted, attemptStatus, submittedAt, objectiveScore, totalScore, answersLocked, at, triggerMethod, triggerMethodLabel, error }`；`done=true` 后不再重复提交 |
| review | object | `{ status: pending_review / confirmed_cheat / dismissed_false_positive, by, byName, at, note }` |

### attempts 新增交卷来源字段（自动交卷 / 手动交卷）

| 字段 | 说明 |
| --- | --- |
| submitCause | `manual` 手动交卷 / `proctor_cheat_auto` 第二次离开触发的自动交卷 |
| autoSubmitted / autoSubmittedAt | 是否由防作弊系统自动交卷、自动交卷时间（ISO 8601 东八区） |
| status | 交卷后 `submitted`（含简答题待阅卷）或 `graded`（成绩已生效）；非 `answering` 即锁定作答（PATCH 答案返回 CONFLICT） |
| 答案保留 | `answers` 原样保留并参与判分；离开类事件上报时可附带最新 `answers` 快照，服务端先合并（仅试卷内题号）再自动交卷 |

### 原始事件（追加在 attempts[].events）

| 字段 | 说明 |
| --- | --- |
| type | `session_start` / `page_leave` / `page_return` / `heartbeat` / `warning_ack`；兼容保留 `blur` / `fullscreen_exit` / `copy` / `paste` / `contextmenu`（仅留痕） |
| eventId / clientSeq | 幂等键 / 同一答卷内递增序号 |
| occurredAt / receivedAt | 客户端发生时间（参考）/ 服务端接收时间（计数与判定唯一依据） |
| leaveMethod | `tab_hidden` 切换标签页/窗口 / `window_blur` 窗口失焦 / `page_unload` 关闭或刷新 / `mobile_background` 移动端切后台 / `heartbeat_timeout` 心跳超时 |
| source / durationMs / offline / offlineDelayMs | pc_web 或 mobile_web / 离开时长 / 离线补报标记与延迟 |
| decision | `{ action: warned/cheat_suspect/merged/ignored/recorded, counted, merged, reason }` |

### 站内消息主题 notice.exam_cheat（notice-mq）

| 字段 | 说明 |
| --- | --- |
| attemptId / examId / examTitle / studentId / studentName / studentNo / dept | 答卷、考试与考生信息 |
| leaveCount / firstLeaveAt / secondLeaveAt / cheatDetectedAt | 累计次数与关键时间点 |
| triggerMethod / triggerMethodLabel | 触发方式编码与中文标签 |
| riskLevel / source / sourceLabel | 固定 `high` / `system_page_switch` / 系统自动检测（页面切换） |
| autoSubmitted / autoSubmittedAt / autoSubmitDone | 是否已由系统自动交卷、自动交卷时间、自动交卷是否执行成功 |
| answersLocked / attemptStatus / submittedAt / objectiveScore / totalScore | 作答是否已锁定、答卷状态、提交时间与判分结果（供两端通知展示） |
| dedupeKey | `cheat:{attemptId}`，发布与两端收件箱各校验一次，同一答卷仅 1 条通知 |
| 两端收件箱 | 教师端 `teacherNotices`（type=`exam_cheat`）与管理端 `adminNotices`，各自维护 read/readAt 与 reviewStatus/revoked；第二条离开触发自动交卷后两端通知带「已自动交卷」标识 |


## 异常作答监测（2026-12-15，学生端考试埋点）

### answerAnomalies 异常作答明细（逐题逐规则一条，落库 db.json）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / attemptId / examId / examTitle / paperId | string | 记录主键、答卷、考试与试卷 |
| studentId / studentName / studentNo / dept | string | 考生信息（服务端按登录态与库内用户补全，不信任客户端） |
| teacherId / teacherName | string | 对应教师/辅导员 |
| questionId / questionNo / questionType / questionStem | string / int / string / string | 题目 id、题号、题型（single/multiple/judge/blank/essay）、题干摘要（≤200 字） |
| answer / answerPreview | any / string | 作答内容（字符串 ≤1000 字或数组，服务端裁剪）；教师端展示用摘要（≤80 字） |
| answerAt / occurredAt / firstOccurredAt / lastOccurredAt / receivedAt | string | 作答时间（客户端发生时间，ISO 8601 东八区）/ 首次与最近触发时间 / 服务端接收时间 |
| anomalyType | string | `choice_same_option_streak` 选择题连续同选 / `choice_same_option_dwell` 同题长时间保持同一选项 / `repeated_meaningless_answer` 无意义重复内容 / `answer_question_mismatch` 答案与题目明显不符 |
| anomalyLabel | string | 异常类型中文标签 |
| ruleId / ruleVersion / rule | string / string / object | 触发规则 id、规则版本与规则快照：`{ id, version, label, threshold, actual, snapshot }` |
| metrics | object | 判定指标（如 `consecutiveCount/option/questionIds`、`dwellMs`、`matched/length/maxCharRatio/unit`、`matched/stemTermCount/overlapCount`） |
| riskLevel / status | string | `high` / `medium`；记录状态固定 `recorded` |
| source / channel / batchId / sessionId / eventId | string | 来源 `pc_web/mobile_web/server_scan`；上报方式 `batch/single/final_flush/keepalive/server_scan`；批量批次号、监测会话、事件幂等键 |
| verified | boolean | 服务端按自身规则复核通过（客户端上报阈值不足、内容不复现的会被拒绝） |
| occurrences | int | 同答卷+题目+异常类型+规则重复触发累计次数（只更新最新答案/指标，不新增记录） |
| notification | object | `{ id, topic:'notice.answer_anomaly', dedupeKey, status, publishedAt, lastError? }` |
| createdAt / updatedAt | string | 首次创建与最近更新时间 |

### answerMonitorBatches 上报批次流水（最多保留 1000 条）

| 字段 | 说明 |
| --- | --- |
| id / attemptId / examId | 批次号、答卷、考试 |
| count / accepted / created / updated / rejected / duplicates | 本批事件总数、接受数、新增记录数、更新数、拒绝数、幂等重放数 |
| channel / receivedAt | `batch` / `single` / `final_flush` / `keepalive`；服务端接收时间 |

### 站内消息主题 notice.answer_anomaly（notice-mq → 教师端通知插件）

- 载荷：`attemptId/examId/examTitle/paperId`、`studentId/studentName/studentNo/dept`、`anomaly`（单条明细）、`anomalyCountForAttempt`、`riskLevel`、`source/sourceLabel`、`recordKey`、`title/content`、`dedupeKey=answer-anomaly:{attemptId}:{questionId}:{anomalyType}:{ruleId}`。
- 教师端 `teacherNotices` 新增 `type='answer_anomaly'`：同一答卷合并为一条通知，`anomalies` 维护明细列表，`anomalyCount/anomalyTypes/latestAnomalyAt/riskLevel` 同步更新；已读后新异常到达重新置为未读。

### 可配置阈值（`answerMonitor` 节 / `YJ_ANSWER_*`）

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `sameOptionStreakThreshold` | 5 | 客观题按试卷顺序连续同选同一选项达到该题数触发（`YJ_ANSWER_SAME_OPTION_STREAK`） |
| `sameOptionDwellMs` | 120000 | 同一选择题保持同一选项超过该毫秒数触发；设 `0` 关闭（`YJ_ANSWER_SAME_OPTION_DWELL_MS`） |
| `repeatMinLength` / `repeatCharRatio` | 3 / 0.8 | 无意义重复最短长度与单字符占比阈值（纯数字仅全同数字如 111 按单字符重复判定，避免误判 1000） |
| `repeatPatternMinRepeats` / `repeatPatternMaxUnit` | 3 / 6 | 周期重复（如 abcabcabc）最少重复次数与最大周期长度 |
| `gibberishKeywords` | 内置词表 | 无意义内容词表（不知道/不会/略/test/aaa/111 等，可配置） |
| `mismatchMinLength` / `mismatchMinStemTerms` / `mismatchMaxOverlap` | 12 / 2 / 0 | 答案长度达到阈值且与题干/选项主题词重合数不超过上限时判定“明显不符”；另含选项字母写在简答题、照抄题干/其他题选项等高精度规则 |
| `mismatchCheckOtherQuestions` | true | 是否校验“填了同卷其他题目的题干/选项内容” |
| `notifyTeacher` | true | 关闭后仅落库不推送教师端（`YJ_ANSWER_NOTIFY_TEACHER=0`） |
| `rateLimitPerMinute` / `maxEventsPerRequest` / `maxAnomaliesPerAttempt` | 120 / 50 / 100 | 限频、单请求事件上限、单答卷异常记录上限 |

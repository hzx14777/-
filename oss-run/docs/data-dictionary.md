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

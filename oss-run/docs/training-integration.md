# 实训平台对接说明（外部数据接口 · 预留实现）

> 文档编号 JY-EXAM-INT-002　版本 V1.0　编写日期 2026-11-05
> 适用方向：实训平台（training）↔ API 网关 ↔ 考试平台（exam）
> 关联文档：《警院五平台网关接入说明》V1.0、《考试平台统一身份与网关接入说明》V1.0、《学习平台对接说明》JY-EXAM-INT-001
> 代码位置：`yj-bff/training.js`（领域实现）、`yj-bff/server.js`（路由与鉴权）、`yj-bff/config.example.json`（配置占位）

## 1. 这个接口解决什么

实训平台的核心动作是「立项 / 建项目 / 分配任务」，它需要在三个时点问考试平台要事实：

1. **准入判断**：这个学生有没有取得对应考试的准入资格、是否在有效期内；
2. **成绩采集**：这个学生的考试成绩是多少，够不够格进入某项目；
3. **过程对账**：我这边收到的成绩，和考试平台发布的是否一致。

考试平台不能反过来替实训平台做立项判断，也不应该把题库、答案这类资产暴露出去。因此本接口的定位是**单向的数据供数与轻量回传通道**，不是业务编排接口：

- 考试平台**只提供结果**（成绩、准入结论），不提供过程（题目、作答内容、评分细则）；
- 实训平台**只消费结果**，是否立项、如何分级由实训平台自己判定；
- 双方通过网关完成身份与签名校验，业务代码不解析 `Authorization`。

接口按「预留」交付：链路、数据结构、鉴权、幂等、留痕先就位；对端真实地址与签名细节确认后，只需填配置 + 替换一个投递函数，不需要改协议、不需要改表结构。

## 2. 职责边界

| 事项 | 考试平台（exam） | API 网关 | 实训平台（training） |
| --- | --- | --- | --- |
| 调用方身份认证 | 只信任网关注入头 / 平台密钥 | 校验令牌或 AppKey，剥离伪造身份头，注入 `X-User-*`、`X-Request-Id`、`X-Internal-Sign` | 持有 AppKey / 用户令牌 |
| 成绩数据的产生与修正 | **唯一事实来源**，成绩以 `attempt` 已阅卷状态为准 | 不参与 | 只读消费 |
| 准入资格判定 | **唯一判定方**（双达标 + 有效期），对外只给结论 | 不参与 | 依据结论决定是否立项 |
| 是否允许该生进入项目 | 不判断 | 不参与 | **自行判断** |
| 推送重试与幂等 | 生成稳定 `pushId`、`scoreId`，留推送流水 | 可重试（需透传 `pushId`） | 按 `pushId` / `scoreId` 去重 |
| 题库、选项、标准答案、解析 | **一律不对外**（包括 `detail=1`） | 不接触 | 不可获取 |
| 实训成绩 | 只落库（`trainingPracticumScores`），**不参与**考试判定、不改 `attempt` / `admission` | 不参与 | 产生方 |

明确**不做**的四件事（避免后续需求蔓延）：

1. 不提供题目内容、作答明细、标准答案、解析——`details` 只到「哪题、多少分、对错」；
2. 不接受实训平台代改考试成绩，成绩更正只能在考试平台走阅卷/复核流程；
3. 不提供全量无条件下拉（必须带 `userId` / `studentNo` / `examId` / `courseId` / `updatedAfter` / `cursor` 之一），防止一次拖库；
4. 不在本接口内做跨平台事务（例如"成绩达标即自动立项"），跨平台动作走事件总线或由实训平台自行编排。

## 3. 链路与网关传输方式

```
实训平台(training)                  API 网关(APISIX)                      考试平台(exam, yj-bff)
──────────────────                 ────────────────────                  ──────────────────────
① 拉取成绩  ──GET──────────────▶  /gw/training/yjapi/api/v1/integration/training/scores
② 单条回查  ──GET──────────────▶  ……/training/scores/{attemptId}
③ 准入资格  ──GET──────────────▶  ……/training/admissions
④ 回执      ──POST─────────────▶  ……/training/receipts
⑤ 实训成绩  ──POST─────────────▶  ……/training/practicum-scores
                                   · 校验 AppKey / 令牌
                                   · 剥离客户端伪造的 X-User-* / X-Internal-Sign
                                   · 注入 X-User-Id / X-Auth-Mode / X-Client-Id
                                   · 注入 X-Request-Id / X-Internal-Sign
                                                                          · 验签（YJ_GATEWAY_VERIFY_SIGN=1）
                                                                          · 校验 X-Client-Id 白名单
                                                                          · 查库/落库 + 审计 + 留痕

⑥ 推送成绩  考试平台管理端 ──POST──▶ 网关 /gw/exam/... ──▶ 实训平台 /api/v1/integration/exam/scores/push
```

### 3.1 路径规则

- 对外统一前缀 `/yjapi`（网关侧通常映射为 `/gw/training/yjapi/...`）；
- 业务路径固定 `/api/v1/integration/training/*`，版本号在路径中，**不通过 Header 选版本**；
- 同源部署时 `server.js` 会剥掉 `/yjapi` 前缀，直连 `http://host/api/v1/...` 亦可访问（仅限内网联调）。

### 3.2 请求头（入站，实训平台 → 考试平台）

| 头 | 必填 | 说明 |
| --- | --- | --- |
| `X-Platform-Key` | 二选一 | 平台间直连密钥，值等于考试平台 `YJ_PLATFORM_KEY`。仅限内网/联调，不经网关 |
| `X-Auth-Mode` | 二选一 | 经网关调用时由网关注入：`service`（服务态）或 `user`（用户态） |
| `X-User-Id` | 条件 | 用户态必填，网关注入；用户态调用只能查本人成绩 |
| `X-User-Role` | 否 | 网关注入，逗号分隔 |
| `X-Client-Id` | 建议 | 调用方应用标识，用于 `YJ_TRAINING_ALLOWED_CLIENTS` 白名单 |
| `X-Request-Id` | 建议 | 全链路追踪，响应原样回写为 `requestId` |
| `X-Internal-Sign` | 生产必填 | 网关 HMAC 签名，开启 `YJ_GATEWAY_VERIFY_SIGN=1` 后缺失即 403 |
| `Idempotency-Key` | 否 | 回执/上报类接口可选，服务端亦按业务键幂等 |

签名串（与学习平台对接完全一致，网关侧只维护一份实现）：

```
HMAC-SHA256(secret,
  METHOD + "\n" + PATH + "\n" + X-User-Id + "\n" + X-User-Role + "\n" +
  X-Auth-Mode + "\n" + X-Request-Id + "\n" + X-Token-Exp)
```

`PATH` 为网关转发后的完整路径（含 `/yjapi`）；若反向代理已剥离前缀，服务端会再用剥离后的路径比对一次，两种都能通过。

### 3.3 报文与传输约定

| 项 | 约定 |
| --- | --- |
| 传输层 | HTTPS（TLS 1.2+）；内网可 HTTP，但必须限制来源网段 |
| 报文格式 | `application/json; charset=utf-8`，UTF-8 无 BOM |
| 时间格式 | ISO 8601 带时区，固定东八区 `2026-11-05T18:00:00+08:00` |
| 响应信封 | `{ requestId, code, message, data }`，`code=OK` 为成功 |
| 业务错误 | **HTTP 200 + 非 OK 的 code**（如 `VALIDATION_ERROR`、`NOT_FOUND`、`BUSINESS_ERROR`）；仅鉴权失败用 403/401，服务异常用 500 |
| 分页 | 游标分页，`limit` 1–200（默认 50），`nextCursor` 为空表示结束 |
| 幂等 | 推送按 `pushId`；成绩按 `scoreId`（= `sc_` + `attemptId`）；实训成绩按 `sourcePlatform + externalId` |
| 超时 | 入站由网关控制；出站 `YJ_TRAINING_TIMEOUT_MS`，默认 8000ms |
| 重试 | 入站由网关按幂等键重试；出站当前单次，失败由管理端带同一 `pushId` 重推 |

## 4. 数据契约：成绩单 schema v1

成绩单是**唯一对外成绩结构**，由 `training.buildScoreRecord()` 统一组装，路由层不再拼字段。字段只增不改；破坏性变更必须升 `schemaVersion` 并保留旧字段一个大版本周期。

### 4.1 字段表

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | string | 契约版本，当前 `1.0` |
| `scoreId` | string | **幂等主键**，`sc_` + `attemptId`，同一答卷永远同值 |
| `attemptId` | string | 答卷 ID |
| `version` | int | 成绩版本，当前恒 `1`；后续支持改分后按次递增，对端据此决定是否覆盖 |
| `examId` / `examTitle` / `examType` | string | 考试标识 / 名称 / 类型（`chapter_quiz` / `skill_exam` / `admission_exam`） |
| `courseId` / `courseName` | string | 所属课程 |
| `userId` / `studentNo` / `realName` | string | 学生唯一标识（论坛 userId）、学号、姓名 |
| `organizationId` / `classId` | string | 组织与班级，可为空 |
| `fullScore` | number | 试卷满分 |
| `passLine` | number | 及格线（`fullScore × passRate`，一位小数） |
| `passRate` | number | 及格比例（0–1） |
| `totalScore` | number | 总分 |
| `objectiveScore` / `essayScore` | number | 客观题得分 / 主观题得分 |
| `totalPassed` | bool | 总分是否达线 |
| `dualPass` | bool | **双达标**（总分达线且每个分组均达阈值），准入判定以此为准 |
| `level` | enum | `excellent`（≥85）/ `qualified`（双达标）/ `none` |
| `gradeStatus` | enum | 仅返回 `graded`（成绩已生效）；其他状态接口直接报 `BUSINESS_ERROR` |
| `failType` / `failReason` | string | 未通过类型与原因，通过时为空串 |
| `groups[]` | array | 分组维度：`{ id, name, weight, threshold, full, score, rate, passed }` |
| `abilityScope[]` | string[] | 该考试覆盖的能力点（来自 `exam.abilityScope`） |
| `submittedAt` / `gradedAt` / `updatedAt` | string | 交卷 / 成绩生效 / 记录更新时间；增量同步用 `updatedAt` |
| `admission` | object \| null | 本次答卷对应的准入资格：`{ admissionId, status, level, issuedAt, expireAt }` |
| `sourcePlatform` | string | 固定 `exam` |
| `details[]` | array | **仅在 `detail=1` 时返回**：`{ qid, type, group, score, awarded, correct, level }`，**不含题干/选项/答案/解析** |

### 4.2 样例

```json
{
  "schemaVersion": "1.0",
  "scoreId": "sc_att_seed_01",
  "attemptId": "att_seed_01",
  "version": 1,
  "examId": "e_py_ch1",
  "examTitle": "Python 第一章随堂测",
  "examType": "chapter_quiz",
  "courseId": "c_py",
  "courseName": "Python 数据分析基础",
  "userId": "u_stu1",
  "studentNo": "2023011",
  "realName": "张予安",
  "organizationId": "org_dp",
  "classId": "cls_2023_dp",
  "fullScore": 100,
  "passLine": 60,
  "passRate": 0.6,
  "totalScore": 100,
  "objectiveScore": 100,
  "essayScore": 0,
  "totalPassed": true,
  "dualPass": true,
  "level": "excellent",
  "gradeStatus": "graded",
  "failType": "",
  "failReason": "",
  "groups": [{ "id": "g1", "name": "基础语法", "weight": 100, "threshold": 0.6, "full": 100, "score": 100, "rate": 1, "passed": true }],
  "abilityScope": [],
  "submittedAt": "2026-09-22T10:20:00+08:00",
  "gradedAt": "2026-09-22T10:20:00+08:00",
  "updatedAt": "2026-09-22T10:20:00+08:00",
  "admission": null,
  "sourcePlatform": "exam"
}
```

### 4.3 出站推送报文

与「跨平台业务事件」信封（§11.3）刻意区分：成绩是**数据面同步**，不是业务事件，因此用 `dataType` + `pushId`，不复用 `eventId` / `eventType`，避免污染 `REGISTERED_EVENTS` 白名单。

```json
{
  "dataType": "exam.scores",
  "schemaVersion": "1.0",
  "sourcePlatform": "exam",
  "pushId": "tp_xxx",
  "generatedAt": "2026-11-05T18:00:00+08:00",
  "count": 2,
  "scores": [ /* 成绩单 schema v1 数组，最多 200 条 */ ]
}
```

## 5. 接口清单

| # | 方法 | 路径 | 调用方 | 幂等键 | 权限 |
| --- | --- | --- | --- | --- | --- |
| 1 | GET | `/api/v1/integration/training/scores` | 实训平台（服务态） | — | 平台密钥 / 网关 |
| 2 | GET | `/api/v1/integration/training/scores/{attemptId}` | 实训平台 | — | 同上；用户态仅限本人 |
| 3 | GET | `/api/v1/integration/training/admissions` | 实训平台 | — | 同上 |
| 4 | POST | `/api/v1/integration/training/receipts` | 实训平台 | `pushId` | 同上 |
| 5 | POST | `/api/v1/integration/training/practicum-scores` | 实训平台 | `sourcePlatform + externalId` | 同上 |
| 6 | POST | `/api/v1/admin/integration/training/push` | 考试平台管理端 | `pushId` | 登录态 + `outbox:manage` |
| 7 | GET | `/api/v1/admin/integration/training/push` | 考试平台管理端 | — | 登录态 + `outbox:manage` |

### 5.1 批量查询成绩

`GET /api/v1/integration/training/scores`

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `userId` / `studentNo` | 条件 | 二选一，均可接受学号或账号 |
| `examId` / `courseId` | 否 | 按考试/课程过滤 |
| `passed` | 否 | `true` / `false`，按 `dualPass` 过滤 |
| `updatedAfter` | 否 | **增量同步推荐**：只返回该时间之后变动的记录 |
| `submittedFrom` / `submittedTo` | 否 | 交卷时间范围 |
| `cursor` / `limit` | 否 | 游标；`limit` 1–200，默认 50 |
| `detail` | 否 | `1` 时附带逐题得分（仍不含答案），默认 `0` |

`userId`、`studentNo`、`examId`、`courseId`、`updatedAfter`、`cursor` 至少给一个，否则 `VALIDATION_ERROR`。

响应 `data`：

```json
{
  "dataType": "exam.scores",
  "schemaVersion": "1.0",
  "authMode": "service",
  "items": [ /* 成绩单 */ ],
  "nextCursor": "eyJ0IjoiMjAyNi0wOS0yMlQxMDoyMDowMCswODowMCIsImlkIjoiYXR0X3NlZWRfMDEifQ",
  "hasMore": true,
  "total": 14,
  "generatedAt": "2026-11-05T18:00:00+08:00"
}
```

### 5.2 单条成绩

`GET /api/v1/integration/training/scores/{attemptId}?detail=1`

- 答卷未生效（`answering` / `submitted`）→ `BUSINESS_ERROR`，不返回半成品成绩；
- 用户态（`X-Auth-Mode: user`）只能查本人，否则 `FORBIDDEN`。

响应 `data`：`{ dataType, authMode, score: { ...成绩单 } }`

### 5.3 准入资格

`GET /api/v1/integration/training/admissions?userId=u_stu1`

响应 `data`：

```json
{
  "userId": "u_stu1",
  "studentNo": "2023011",
  "realName": "张予安",
  "generatedAt": "2026-11-05T18:00:00+08:00",
  "activeCount": 1,
  "items": [
    {
      "admissionId": "adm_att_seed_02",
      "examId": "e_py_skill",
      "examTitle": "Python 数据分析专项技能卷",
      "attemptId": "att_seed_02",
      "score": 88.5,
      "level": "excellent",
      "status": "active",
      "abilityScope": ["Python 语法", "数据处理"],
      "issuedAt": "2026-10-08T14:05:00+08:00",
      "expireAt": "2027-10-08T06:05:00.000Z",
      "revokedReason": ""
    }
  ]
}
```

`status` 取值：`active` 有效 / `used` 已使用 / `revoked` 已撤销 / `expired` 已过期。实训平台应只认 `active` 且 `expireAt` 未过期。

### 5.4 回执

`POST /api/v1/integration/training/receipts`

```json
{
  "pushId": "tp_xxx",
  "status": "accepted",
  "scoreCount": 2,
  "acceptedCount": 2,
  "rejected": [{ "scoreId": "sc_att_xxx", "reason": "student_not_found" }],
  "message": ""
}
```

- `status` 仅 `accepted` / `partial` / `rejected`；
- 同一 `pushId` 覆盖式留存（`receiptId = trc_<pushId>`），重复调用不会产生多条；
- 回执落后会回写推送流水：`accepted/partial → acknowledged`，`rejected → rejected`。

### 5.5 实训成绩上报

`POST /api/v1/integration/training/practicum-scores`

支持单条对象或 `items[]`（≤500 条）：

```json
{
  "sourcePlatform": "training",
  "items": [
    {
      "externalId": "tr-20261105-001",
      "studentNo": "2023011",
      "projectId": "pj_dp_01",
      "projectName": "数据清洗实训",
      "taskId": "task_03",
      "score": 92,
      "fullScore": 100,
      "level": "excellent",
      "status": "graded",
      "abilityScope": ["数据清洗"],
      "gradedAt": "2026-11-05T10:00:00+08:00",
      "remark": ""
    }
  ]
}
```

响应 `data`：`{ accepted, skipped: [{ index, externalId, reason }], items, sourcePlatform }`
跳过原因：`missing_external_id` / `user_not_found` / `invalid_score`。

落库后**不参与**考试成绩与准入判定，仅作为综合画像数据源。

### 5.6 管理端推送与流水

`POST /api/v1/admin/integration/training/push`（需登录 + `outbox:manage`）

| 字段 | 说明 |
| --- | --- |
| `examId` / `userId` / `studentNo` / `attemptIds[]` | 选择推送范围，缺省为全部已生效成绩 |
| `limit` | 单批上限，默认 50，最大 200 |
| `detail` | 是否附逐题得分 |
| `dryRun` | `true` 只返回报文预览，不投递、不写流水（联调首选） |
| `pushId` | 传入已存在的 `pushId` 即**重试**：按首次记录的 `attemptIds` 重放，`attempts` 累加 |

响应：`{ pushId, status, scoreCount, target, attempts, lastError, receiptStatus, digest }`
`status`：`pending` 待投递 / `delivering` 投递中 / `delivered` 对方 2xx / `failed` 失败 / `skipped` 未配置未启用 / `acknowledged` 已回执 / `rejected` 对方拒收。

`GET /api/v1/admin/integration/training/push?page=1&pageSize=20` 返回推送流水（含 `attemptIds`、`examIds`、`digest`、`lastError`），用于对账与排障。

## 6. 与实训平台对接的协议与鉴权要求

### 6.1 协议栈

| 层 | 要求 |
| --- | --- |
| 传输 | HTTPS，TLS 1.2 及以上；双向 TLS 由网关决定，业务侧不实现 |
| 应用 | HTTP/1.1，JSON；不使用 gRPC / 表单 |
| 身份 | OAuth 2.1 授权码（用户态）由统一认证中心签发；服务态用 AppKey + 网关签名 |
| 时间 | 双方 NTP 同步，签名时间戳偏差建议 ≤5 分钟（防重放） |
| 数据 | 只传业务结果，不传凭证、不传题库资产 |

### 6.2 三级鉴权

1. **网关层**：校验实训平台 AppKey / 用户令牌，剥离伪造的 `X-User-*` 与 `X-Internal-Sign`，重新注入可信值；
2. **应用层**：`gatewayAuth()` 只认 `X-Platform-Key` 或网关注入头；两者皆无 → `403 FORBIDDEN`；
3. **签名层**：`YJ_GATEWAY_VERIFY_SIGN=1` 时，网关请求必须带合法 `X-Internal-Sign`，否则视为绕过网关直接拒绝。

补充约束：

- `YJ_TRAINING_ALLOWED_CLIENTS` 非空时，非 `platform-key` 调用必须命中 `X-Client-Id` 白名单；
- 用户态令牌只能查本人成绩（`attempt.userId === X-User-Id`）；
- 管理端推送走平台会话 + `outbox:manage` 权限点，**不对实训平台开放**；
- 所有入站写操作（回执、实训成绩）写审计：`actor=实训平台`、`actorType=system`，可按 `action` 检索。

### 6.3 出站调用（考试平台 → 实训平台）

配置齐全后由 `dispatchTrainingPush()` 发起：

| 头 | 值 |
| --- | --- |
| `X-Platform` | `exam`（`YJ_APP_CODE`） |
| `X-Client-Id` | `training`（`YJ_TRAINING_PLATFORM_CODE`） |
| `X-Request-Id` | 沿用 `pushId`，便于对账 |
| `X-Timestamp` | 毫秒时间戳 |
| `X-Data-Type` | `exam.scores` |
| `X-Platform-Key` | `YJ_TRAINING_APP_KEY`（未配置则不发送） |
| `X-Internal-Sign` | `hmac-sha256 <hex>`，见下 |

签名串（**占位算法，必须与对方网关确认后固化**）：

```
canonical = METHOD \n PATH \n X-Request-Id \n X-Timestamp \n sha256(body)
sign      = "hmac-sha256 " + HMAC-SHA256(YJ_TRAINING_SIGN_SECRET, canonical)
```

## 7. 配置项清单（预留处需要补什么）

### 7.1 入站（实训平台调考试平台）

| 配置项 | 默认值 | 何时必须补 | 说明 |
| --- | --- | --- | --- |
| `YJ_PLATFORM_KEY` | 空（未配置即关闭直连） | 需要直连联调时 | 平台间直连密钥，配置为强随机值；未配置时 `X-Platform-Key` 直连一律 403 |
| `YJ_GATEWAY_VERIFY_SIGN` | `0` | 经网关时置 `1` | 开启后强制校验 `X-Internal-Sign` |
| `YJ_GATEWAY_SIGN_SECRET` | 空 | 同上 | 与网关共享的 HMAC 密钥 |
| `YJ_TRAINING_ALLOWED_CLIENTS` | 空 | 建议 | 逗号分隔的 `X-Client-Id` 白名单，如 `jy-training`；空=不限制 |

### 7.2 出站（考试平台推实训平台）

| 配置项 | 默认值 | 何时必须补 | 说明 |
| --- | --- | --- | --- |
| `YJ_TRAINING_ENABLED` | `0` | 开始推送前置 `1` | 未开时推送只写流水 `status=skipped` |
| `YJ_TRAINING_BASE_URL` | 空 | 必须 | 对端网关基地址，如 `https://gw.example.edu.cn/gw/exam` |
| `YJ_TRAINING_SCORE_PUSH_PATH` | `/api/v1/integration/exam/scores/push` | 按对端实际路径 | 必须以 `/` 开头 |
| `YJ_TRAINING_SIGN_SCHEME` | `hmac-sha256-v1` | 按对端要求 | `hmac-sha256-v1` 或 `none`（仅 AppKey） |
| `YJ_TRAINING_SIGN_SECRET` | 空 | `signScheme≠none` 必填 | 出站签名密钥，缺失则推送直接 `failed` 并留痕 |
| `YJ_TRAINING_APP_KEY` | 空 | 对方网关用 AppKey 时 | 发送为 `X-Platform-Key` |
| `YJ_TRAINING_PLATFORM_CODE` | `training` | 建议 | 对端平台码，写入 `X-Client-Id` |
| `YJ_TRAINING_TIMEOUT_MS` | `8000` | 按网络情况 | 出站超时 |

本机联调可用 `yj-bff/config.example.json` 复制为 `config.json` 填写；**注意 config.json 会覆盖同名环境变量**，生产建议只用环境变量（`deploy/server-install.sh` 生成的 `yj.env`）。

### 7.3 上线前必须由双方确认、目前仍是占位的内容

| # | 待确认项 | 当前占位 | 影响 |
| --- | --- | --- | --- |
| 1 | 对方网关真实基地址与推送路径 | 空 / 默认路径 | 不填 → 推送 `skipped` |
| 2 | 出站签名算法与密钥 | `hmac-sha256-v1` 自定义串 | 算法不一致 → 对方 401 |
| 3 | 是否需要 AppKey 与签名同时使用 | 两者都支持，按配置 | — |
| 4 | 推送触发方式（人工 / 定时 / 成绩发布自动） | 仅管理端人工触发 | 自动推送需在 `confirmGrading` 后挂钩 |
| 5 | 重试与补偿策略 | 单次投递 + 手工重推 | 需要定时重试则加调度任务 |
| 6 | 学号口径（`studentNo` 是否全平台唯一） | 与 `userId` 双路解析 | 口径不一致会 `user_not_found` |
| 7 | 实训成绩是否需要参与综合评分 | 只落库 | 需要则另立规则，不改本接口 |

## 8. 代码结构与扩展点

```
yj-bff/
├─ training.js               # 领域实现（纯数据变换，不写盘、不写审计）
│   ├─ buildScoreRecord()    # ★ 成绩单唯一出口：字段变更只改这里
│   ├─ queryScores()         # 游标分页 + 过滤 + 增量
│   ├─ listAdmissions()      # 准入资格投影
│   ├─ buildPushPayload()    # 出站报文（dataType/pushId/digest）
│   ├─ signOutbound()        # ★ 出站签名，算法变更只改这里
│   ├─ applyReceipt()        # 回执落库 + 流水状态回写
│   └─ ingestPracticumScores()# 实训成绩 upsert
├─ server.js
│   ├─ CONFIG.training       # ★ 配置占位（env → config.json 覆盖）
│   ├─ trainingClientAllowed()# 来源白名单
│   ├─ dispatchTrainingPush()# ★ 真实投递占位：未配置只留痕，配置后即真实 HTTP
│   └─ 路由 /api/v1/integration/training/*、/api/v1/admin/integration/training/*
└─ config.example.json       # 配置样例（含空值占位）
```

所有扩展点用 `TODO(实训对接)` 标注，共 4 处：

| 位置 | 待补内容 |
| --- | --- |
| `dispatchTrainingPush()` 头注释 | 真实地址、鉴权方式、重试策略 |
| `buildScoreRecord().version` | 支持改分后版本递增 |
| `buildScoreRecord().details` | 若需知识点诊断，只能追加聚合结果，不得追加原始答案 |
| `signOutbound()` | 按对端网关替换签名算法，调用点不变 |

### 接入真实实现的最小改动路径

1. 在 `yj.env`（或 `config.json`）填写 `YJ_TRAINING_ENABLED=1`、`YJ_TRAINING_BASE_URL`、`YJ_TRAINING_SIGN_SECRET` 等；
2. 若签名算法不同，只改 `training.signOutbound()`；
3. 若报文结构不同，只改 `training.buildPushPayload()`，`scores[]` 元素仍由 `buildScoreRecord()` 产出；
4. 若需自动推送，在阅卷确认（`confirmGrading`）成功处调用 `dispatchTrainingPush()`，`pushId` 用 `tp_` + `attemptId` 保证幂等；
5. 重启服务（`stop-platform.bat` → `start-platform.bat`），用 `pw/yj-training-verify.js` 回归。

## 9. 联调验收清单

| # | 检查项 | 期望 |
| --- | --- | --- |
| 1 | 无凭证调 `/scores` | `403 FORBIDDEN` |
| 2 | 错误 `X-Platform-Key` | `403` |
| 3 | 开启验签后缺 `X-Internal-Sign` | `403` 且提示"请求可能绕过网关" |
| 4 | 不带筛选条件查询 | `VALIDATION_ERROR` |
| 5 | `limit=201` | `VALIDATION_ERROR` |
| 6 | 正常查询 | `code=OK`，`schemaVersion=1.0`，无 `snapshot/answers` 字段 |
| 7 | `detail=1` | 有 `details`，且每条无 `answer/analysis/stem` |
| 8 | 第二页游标 | 与首页无重复记录 |
| 9 | 未阅卷答卷单条查询 | `BUSINESS_ERROR` |
| 10 | 用户态查他人成绩 | `403` |
| 11 | 回执重复提交 | 同一 `receiptId`，不新增 |
| 12 | 实训成绩重复 `externalId` | 覆盖不新增 |
| 13 | 管理端 `dryRun` | 返回报文预览，不写流水 |
| 14 | 未配置对端时推送 | `status=skipped`，`lastError` 指明缺哪个配置 |
| 15 | 同 `pushId` 重推 | `attempts` 累加，`pushId` 不变 |

自动化：`node pw/yj-training-verify.js`（默认 33 项断言，覆盖上表）。

## 10. 已知限制

1. 出站重试为单次，暂无定时补偿队列；对端需按 `pushId` 幂等，否则人工重推可能重复入库；
2. `version` 恒为 1，改分场景尚未实现版本递增，对端若做增量合并需以 `updatedAt` 兜底；
3. `expireAt` 历史数据中存在 UTC（`Z`）格式，前端/对端解析请统一按 ISO 8601 处理，不假设时区；
4. 单实例内存态 + 全文件写盘，不支持多实例并行（与平台整体约束一致）。

## 11. 成绩中心（教师端）与端到端数据流转

> 本节把「教师在页面上看到的成绩」与「实训平台收到的成绩」串成一条可核对的链路。
> 页面代码：`exam-front-react/src/pages/Scores.tsx`；读模型：`yj-bff/scores.js`；契约组装：`yj-bff/training.js`。

### 11.1 数据来源（唯一事实来源，不新建成绩表）

| 展示内容 | 来源 | 说明 |
| --- | --- | --- |
| 考生信息（姓名 / 学号 / 账号 / 班级 / 组织） | `users` | 认证中心身份的本地投影，成绩单里只做只读引用 |
| 考试与课程（名称 / 类型 / 能力点） | `exams` + `courses` | 只取展示字段，不复制题库内容 |
| 分数（总分 / 客观 / 主观 / 满分 / 及格线） | `attempts` + `papers` | `passLine = 满分 × passRate`，与阅卷口径一致 |
| 双达标与等级 | `attempts.dualPass` / `attempts.level` | 阅卷确认时算好并落库，成绩中心不重算，避免两套判定 |
| 分组得分 | `attempts.groups` | 每个知识点组的得分、阈值、是否通过 |
| 逐题得分（仅详情） | `attempts.details` + `attempts.snapshot` | 教师内部视图，含题干；对外接口不输出 |
| 准入资格 | `admissions` | 状态与有效期，决策仍由实训平台做 |
| 同步状态 | `trainingPushLogs` | 反查每条答卷最近一次推送/回执结果 |

成绩中心**只读**这些集合，不写回成绩；改分只能在阅卷中心完成（保证成绩只有一个产生入口）。

### 11.2 教师端接口

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/v1/teacher/scores` | `stats:read` | 列表 + 汇总（同一次返回），支持 `examId` / `keyword` / `passed` / `from` / `to` / `page` / `pageSize` |
| GET | `/api/v1/teacher/scores/{attemptId}` | `stats:read` | 详情：逐题得分、行为留痕、准入、同步状态 |
| POST | `/api/v1/teacher/scores/push` | `score:push` | 推送成绩（必须带 `examId` 或 `attemptIds`；带 `pushId` 为重试） |
| GET | `/api/v1/teacher/scores/push-logs` | `score:push` | 推送流水，可按 `examId` 过滤 |

列表响应：

```json
{
  "items": [
    {
      "scoreId": "sc_att_mw1ntrka2c90",
      "attemptId": "att_mw1ntrka2c90",
      "examId": "e_mw1ic1rgae9c",
      "examTitle": "综合试卷 2026/11/4",
      "courseName": "Python 数据分析基础",
      "realName": "陈立群",
      "studentNo": "T1001",
      "userAccount": "T1001",
      "totalScore": 5, "fullScore": 50, "passLine": 30,
      "objectiveScore": 0, "essayScore": 5,
      "dualPass": false, "level": "none", "levelText": "未达标",
      "groups": [{ "id": "g1", "name": "综合", "score": 5, "full": 50, "rate": 0.1, "passed": false }],
      "submittedAt": "2026-11-04T13:13:00+08:00",
      "push": { "pushId": "tp_mw3f4rj742fe", "status": "skipped", "lastError": "未启用实训推送（YJ_TRAINING_ENABLED≠1）" }
    }
  ],
  "summary": { "attempts": 14, "students": 4, "avg": 62, "median": 81.6, "max": 100, "min": 0, "passRate": 0.5, "excellentRate": 0.43, "pushedTotal": 0, "push": { "delivered": 0, "acknowledged": 0, "failed": 0, "skipped": 3, "none": 11 } },
  "page": 1, "pageSize": 20, "total": 14,
  "schemaVersion": "1.0", "generatedAt": "2026-11-05T18:50:00+08:00"
}
```

> 列表**不返回题干与逐题明细**：避免列表接口被当成题库导出通道；需要核对扣分时打开详情（受 `stats:read` 约束）。

### 11.3 字段映射：页面 ↔ 内部 ↔ 网关报文

同一份成绩在三个环节使用同一套字段名，页面只是额外附加了展示字段：

| 页面列 | 内部来源 | 成绩单字段（推给网关/实训平台） |
| --- | --- | --- |
| 考生姓名 | `users.name` | `realName` |
| 学号 | `users.studentNo` | `studentNo` |
| 考试 / 课程 | `exams.title` / `courses.name` | `examTitle` / `courseName` |
| 总分 | `attempts.totalScore` | `totalScore` |
| 满分 | `papers.totalScore` | `fullScore` |
| 客观 / 主观 | `attempts.objectiveScore` / `essayScore` | `objectiveScore` / `essayScore` |
| 及格线 | `fullScore × passRate` | `passLine` |
| 双达标 | `attempts.dualPass` | `dualPass` |
| 等级 | `attempts.level` | `level` |
| 交卷时间 | `attempts.submittedAt` | `submittedAt` |
| 分组得分 | `attempts.groups` | `groups[]` |
| 准入资格 | `admissions` | `admission` |
| 逐题得分 | `attempts.details` + `snapshot` | **不推送**（内部视图，含题干） |
| 同步状态 | `trainingPushLogs` | **不推送**（平台内部运维字段） |

### 11.4 完整链路（10 步，含每一步的数据格式）

```
① 学生交卷        POST /api/v1/attempts/{id}/submit   { answers }
                  → attempt.status = submitted，写入 snapshot（题目快照）与 events（行为留痕）

② 教师阅卷确认    POST /api/v1/grading/{id}/confirm    { items:[{qid,score,comment}] }
                  → gradeAttempt() 落 details / groups / totalScore / dualPass / level
                  → attempt.status = graded（成绩生效的唯一边界），必要时授予 admission

③ 打开成绩中心    GET /api/v1/teacher/scores?examId=&keyword=&passed=&page=
                  → scores.js 实时 join users/exams/papers/admissions/trainingPushLogs
                  → 返回 { items[TeacherScoreRow], summary, page, total }

④ 选择推送范围    页面勾选 attemptIds，或按 examId 推整场（单批 ≤200）

⑤ 提交推送        POST /api/v1/teacher/scores/push    { examId?, attemptIds?, dryRun?, pushId? }
                  → runTrainingPush()：取 graded 答卷 → training.buildScoreRecord()
                  → training.buildPushPayload() 生成 { dataType, schemaVersion, pushId, count, scores[] }

⑥ 出站到网关      POST {YJ_TRAINING_BASE_URL}{YJ_TRAINING_SCORE_PUSH_PATH}
                  Header：X-Platform / X-Client-Id / X-Request-Id(=pushId) / X-Timestamp
                          X-Data-Type: exam.scores / X-Internal-Sign: hmac-sha256 <hex>
                  Body：与第⑤步 payload 完全一致（同一对象，不二次拼装）

⑦ 网关验签转发    /gw/exam/... → 实训平台 /api/v1/integration/exam/scores/push
                  → 2xx：流水 status=delivered；非 2xx/超时：status=failed + lastError

⑧ 实训平台入库    按 scoreId 幂等（sc_+attemptId），同一份成绩重复推送覆盖不新增

⑨ 实训平台回执    POST /api/v1/integration/training/receipts
                  { pushId, status: accepted|partial|rejected, scoreCount, acceptedCount, rejected[] }
                  → training.applyReceipt() 回写流水：acknowledged / rejected

⑩ 页面展示状态    GET /api/v1/teacher/scores 或 /push-logs
                  → 「实训同步」列显示 未同步 / 待投递 / 已送达 / 已回执 / 推送失败 / 未投递
```

### 11.5 一致性保障（为什么不会出现“两套成绩”）

| 风险 | 约束 |
| --- | --- |
| 页面算法与推送算法各写一份，分数对不上 | 成绩字段只由 `training.buildScoreRecord()` 产出，`scores.js` 只追加展示字段，不重算 |
| 教师端与管理端推送报文不一致 | 两者都调用 `runTrainingPush()`，报文、幂等键、流水字段、审计动作共用一份实现 |
| 重复推送导致实训平台重复入库 | `pushId`（批次）+ `scoreId`（单条）双幂等；重试沿用首次 `pushId` 与 `attemptIds` |
| 列表接口泄露题库 | 列表不返回题干/答案/解析；详情才带题干，且需 `stats:read` |
| 教师误推全平台成绩 | 教师端必须指定 `examId` 或勾选 `attemptIds`；全量推送只对管理端 `outbox:manage` 开放 |
| 对端未配置时静默丢数据 | 流水落 `skipped` 并在页面与日志中写明缺哪个配置，不伪装成成功 |

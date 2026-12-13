# 学习平台对接说明（预留接口）

> 文档编号 JY-EXAM-INT-001　版本 V1.0　编写日期 2026-11-05
> 适用平台：自学平台（selfstudy）→ API 网关 → 考试平台（exam）
> 关联文档：《警院五平台网关接入说明》V1.0、《考试平台统一身份与网关接入说明》V1.0、《跨平台业务事件清单》

## 1. 为什么需要这个接口

考试平台的考试解锁依赖「章节学习完成」这一事实（FR-EX-002：`exam.requireChapter`）。目前该事实只有两个来源：

1. 考试平台自己的演示数据（`user.completed`）；
2. 学习平台经事件总线推送的 `course.completed` 事件（一次只能表达"某章节已完成"）。

缺口在于：**学习进度是连续量，事件只能表达 0/1**。学员学到了 60% 还是 100%、看了哪几个视频、每个视频看到第几分钟，考试平台无从得知，也就无法支撑"过程性评价""学情分析""准入前学习达标判定"。

本接口把学习平台的**学习进度**与**学习内容**以结构化数据方式接入考试平台，作为后续以下能力的底座：

- 准入考试报名前置条件：按学习进度百分比判定，而非只能等"完成"事件；
- 学情看板：章节掌握度、学习时长、内容完成情况；
- 内容级追踪：学生学过哪些课件/视频/实验，与考试知识点对照。

接口按"预留"设计：数据通道与落库结构先就位，判定阈值、展示页面可在联调确认后按需细化，不需要再改协议。

## 2. 链路与职责边界

```
学习平台(selfstudy)                 API 网关(APISIX)                       考试平台(exam, yj-bff)
────────────────────                ────────────────────                   ──────────────────────
定时/实时任务  ──POST─────────────▶ /gw/selfstudy/...                       /yjapi/api/v1/integration/learning/*
                                    · 令牌校验 / AppKey 签名                · 校验 X-Internal-Sign
                                    · 剥离客户端伪造的 X-User-*              · 解析 userId / studentNo
                                    · 注入 X-User-Id / X-Auth-Mode          · 落库 + 回写章节完成
                                    · 注入 X-Request-Id / X-Internal-Sign   · 返回解锁回执
```

边界约定（与网关说明 §3.7 一致）：

| 事项 | 承担者 |
| --- | --- |
| 调用方身份（是谁在调） | 网关：L1 用户态校验令牌，L2 服务态校验 AppKey |
| 数据归属与字段合法性 | 考试平台：用户/课程/章节能否匹配，进度是否可信 |
| 学习进度的事实来源 | 学习平台，考试平台只消费不回改 |
| 章节完成 → 解锁考试 | 考试平台（网关不参与业务判定） |

## 3. 数据模型（考试平台侧）

新增四个集合，随 `data/db.json` 持久化，`normalize()` 时自动补齐：

| 集合 | 粒度 | 作用 |
| --- | --- | --- |
| `learningCatalog` | 课程 | 学习平台内容目录：章节 → 内容项（标题、类型、时长、知识点） |
| `learningContents` | 学生 × 内容项 | 学习内容痕迹：进度、播放位置、累计时长、状态 |
| `learningProgress` | 学生 × 章节 | 进度汇总：章节百分比、完成态、内容完成数 |
| `learningReports` | 上报批次 | 上报流水与幂等键，保留最近 500 批 |

关键字段：

```jsonc
// learningProgress 一条
{
  "id": "lp_u_stu3_ch_dp_2",
  "userId": "u_stu3", "studentNo": "2023013",
  "courseId": "c_dp", "chapterId": "ch_dp_2", "chapterName": "数据采集与清洗",
  "percent": 100, "status": "completed",        // not_started / learning / completed
  "studiedSeconds": 2850, "contentTotal": 2, "contentCompleted": 2,
  "startedAt": "2026-11-05T09:12:00+08:00",
  "lastStudiedAt": "2026-11-05T10:31:20+08:00",
  "completedAt": "2026-11-05T10:31:20+08:00",
  "sourcePlatform": "selfstudy", "sourceBatchId": "sb-20261105-001",
  "createdAt": "…", "updatedAt": "…", "createdBy": "system", "updatedBy": "system"
}
```

时间格式统一 ISO 8601 + 东八区（数据字典 §9.2）。

## 4. 接口清单

| 方法 | 路径 | 调用方 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/v1/integration/learning/progress` | 学习平台（服务态） | 上报学习进度（支持批量、幂等） |
| POST | `/api/v1/integration/learning/contents` | 学习平台（服务态） | 同步课程内容目录 |
| GET | `/api/v1/integration/learning/progress` | 学习平台 / 实训工坊（服务态） | 回查学生学习进度与内容 |
| GET | `/api/v1/me/learning` | 学生端 / 教师端 | 查看自己（或指定学生）的学习进度 |

统一响应信封：`{ code, message, data, requestId }`；HTTP 头回写 `X-Request-Id`，与网关日志可串。

### 4.1 上报学习进度

`POST /api/v1/integration/learning/progress`

请求头：

| 头 | 必需 | 说明 |
| --- | --- | --- |
| `Content-Type` | 是 | `application/json` |
| `X-Platform-Key` | 直连时必需 | 平台间调用密钥，仅存服务端 |
| `X-Auth-Mode` | 经网关时必需 | `service`（后台任务）/ `user`（用户态） |
| `X-User-Id` / `X-User-Role` | 用户态必需 | 网关注入，业务侧不自行解析令牌 |
| `X-Request-Id` | 经网关时必需 | 网关生成，服务端原样回写 |
| `X-Internal-Sign` | 生产必需 | 网关注入的内部签名，验签失败返回 403 |
| `Idempotency-Key` | 建议 | 幂等键，建议取学习平台批次号 |

请求体（`items` 最多 200 条；单条上报时可直接传对象，不带 `items`）：

```json
{
  "sourcePlatform": "selfstudy",
  "batchId": "sb-20261105-001",
  "items": [
    {
      "userId": "u_stu3",
      "studentNo": "2023013",
      "courseId": "c_dp",
      "courseCode": "DP201",
      "chapterId": "ch_dp_2",
      "chapterName": "数据采集与清洗",
      "contentId": "ct_dp_21",
      "contentTitle": "数据采集与清洗 · 视频",
      "contentType": "video",
      "kpIds": ["kp_dp_21"],
      "progress": 100,
      "positionSec": 1180,
      "durationSec": 1200,
      "studiedSeconds": 1150,
      "status": "completed",
      "lastStudiedAt": "2026-11-05T10:31:20+08:00",
      "completedAt": "2026-11-05T10:31:20+08:00"
    }
  ]
}
```

字段容错（学习平台不需要为对接改造现有模型）：

- 学生标识：`userId` 或 `studentNo`，学号会自动映射到本地用户；
- 课程标识：`courseId` / `courseCode` / `courseName`；
- 章节标识：`chapterId` 或 `chapterName`，只在该课程下匹配；
- 进度：`progress` / `percent` / `progressPercent` / `rate`，支持 0-100 与 0-1 两种口径；
- 状态：中英文常见写法均可识别（`completed` / `finished` / `done` / `已完成` 之外的值请按枚举传）。

响应：

```json
{
  "code": "OK",
  "data": {
    "reportId": "sb-20261105-001",
    "accepted": 1,
    "skipped": [],
    "chapters": [
      { "userId": "u_stu3", "courseId": "c_dp", "chapterId": "ch_dp_2",
        "percent": 100, "status": "completed", "contentCompleted": 2, "contentTotal": 2 }
    ],
    "unlockedExams": [
      { "examId": "e_dp_admission", "title": "智慧警务数据研判工坊 · 项目准入卷", "courseId": "c_dp" }
    ],
    "summaries": [
      { "userId": "u_stu3", "courseId": "c_dp", "coursePercent": 25.0,
        "chaptersTotal": 4, "chaptersCompleted": 1, "studiedSeconds": 2850 }
    ]
  }
}
```

`skipped[].reason`：`user_not_found` / `course_not_found` / `missing_progress` / `invalid_item`。
单条失败不影响同批其他条目，返回体逐条说明原因——学习平台据此修正后重推，不必整批重来。

### 4.2 同步学习内容目录

`POST /api/v1/integration/learning/contents`

```json
{
  "courseId": "c_dp",
  "title": "数据警务技术（自学平台）",
  "sourcePlatform": "selfstudy",
  "contents": [
    { "contentId": "ct_dp_21", "title": "数据采集与清洗 · 视频", "type": "video",
      "chapterId": "ch_dp_2", "durationSec": 1200, "kpIds": ["kp_dp_21"], "order": 1 },
    { "contentId": "ct_dp_22", "title": "数据采集与清洗 · 实验", "type": "exercise",
      "chapterId": "ch_dp_2", "durationSec": 1800, "order": 2 }
  ]
}
```

按 `courseId` 整表 upsert（同 `contentId` 覆盖，不在本次清单中的旧内容保留）。响应 `{ synced, items, skipped }`。

**为什么需要它**：有了目录，考试平台才能算出"这一章一共 3 讲，学生学完了 2 讲"，而不是把学生上报过的任意一条内容当作全部。

### 4.3 查询学习进度（服务态）

`GET /api/v1/integration/learning/progress?studentNo=2023013&courseId=c_dp&detail=1&catalog=1`

返回：

```json
{
  "userId": "u_stu3", "studentNo": "2023013", "realName": "…",
  "generatedAt": "2026-11-05T10:40:00+08:00",
  "courses": [
    {
      "courseId": "c_dp", "courseCode": "DP201", "courseName": "数据警务技术",
      "coursePercent": 25.0, "chaptersTotal": 4, "chaptersCompleted": 1,
      "chaptersStarted": 1, "studiedSeconds": 2850,
      "lastStudiedAt": "2026-11-05T10:31:20+08:00",
      "chapters": [ { "chapterId": "ch_dp_2", "percent": 100, "status": "completed", "…": "…" } ],
      "contents": [ { "contentId": "ct_dp_21", "contentTitle": "…", "percent": 100, "positionSec": 1180 } ],
      "catalog":  { "title": "数据警务技术（自学平台）", "contents": [ "…内容项定义…" ] }
    }
  ]
}
```

`coursePercent` 以课程全部章节为分母（未开始的章节记 0），避免"只学一章就 100%"的误读。

### 4.4 学生端查询

`GET /api/v1/me/learning`（`Authorization: Bearer <accessToken>`）

权限点 `course:read`；教师/管理员带 `?userId=` 查他人需 `stats:read`。返回结构同 4.3。

## 5. 章节完成与考试解锁判定

这是本接口唯一的"写业务后果"动作，规则必须明确：

| 优先级 | 条件 | 结论 |
| --- | --- | --- |
| 1 | 上报带 `chapterStatus=completed` 或 `chapterProgress >= 100` | 章节完成 |
| 2 | 该章节在内容目录中全部内容均为 `completed` | 章节完成 |
| 3 | 无目录时，已留痕内容 ≥ 2 且全部完成 | 章节完成 |
| — | 仅一条内容 100%、且无目录、无显式章节信号 | **不判完成**（`learning`） |

第 3/4 条是刻意保守的：误解锁会让学员没学完就报考，代价远高于"多推一次显式信号"。学习平台若只上报内容级进度，请二选一：

- 同步内容目录（4.2），让考试平台能算出章节分母；
- 或在上报时带 `chapterProgress` / `chapterStatus`。

判定成立后：

1. `users.completed` 追加章节 ID（幂等，重复不会重复追加）；
2. `learningProgress.status` 置为 `completed`，写 `completedAt`；
3. 生效一次审计：`同步学习进度`，记录批次、接收条数、解锁考试数；
4. 回执 `unlockedExams` 列出本次被解锁的已发布考试——**学习平台可直接据此提示"可以报考了"**，不需要再查一次。

注意：已完成的章节不会因后续低进度上报而撤销（不做"反向解锁"），撤销准入须走人工流程。

## 6. 鉴权与签名

### 6.1 两种身份通道

| 通道 | 判定依据 | 使用场景 |
| --- | --- | --- |
| 平台密钥 | `X-Platform-Key` 与服务端 `platformKey` 一致 | 内网直连、联调压测 |
| 网关注入 | 存在 `X-Auth-Mode` 或 `X-User-Id` | 生产唯一入口，用户态/服务态均走这里 |

两者都不满足 → `403 FORBIDDEN`。

### 6.2 内部签名（生产开启）

服务端开关：`YJ_GATEWAY_VERIFY_SIGN=1`，共享密钥：`YJ_GATEWAY_SIGN_SECRET`。

签名串（`\n` 连接，UTF-8）：

```
METHOD\n
PATH\n
X-User-Id\n
X-User-Role\n
X-Auth-Mode\n
X-Request-Id\n
X-Token-Exp
```

`X-Internal-Sign = hex(HMAC-SHA256(secret, 签名串))`。

- `PATH` 取网关转发后的完整路径（含 `/yjapi` 前缀，如 `/yjapi/api/v1/integration/learning/progress`）；反代若已剥离前缀，服务端也接受剥离后的路径，便于同源部署；
- 服务态没有 `X-User-Id`，该段留空；
- 校验用定长比较，任一字段被篡改即 403，提示"X-Internal-Sign 校验失败"；
- 平台密钥直连不做签名校验（密钥本身即凭证）。

网关侧实现要点（APISIX `serverless-pre-function`）：

```lua
local core, ngx = require("apisix.core"), ngx
return function(conf, ctx)
    local h = ngx.req.get_headers()
    local path = ctx.var.uri                     -- 已含 /yjapi 前缀
    local raw = table.concat({
        ngx.req.get_method(), path,
        h["x-user-id"] or "", h["x-user-role"] or "",
        h["x-auth-mode"] or "", h["x-request-id"] or "",
        h["x-token-exp"] or ""
    }, "\n")
    local sign = ngx.hmac_sha1(conf.secret, raw) -- 生产按 HMAC-SHA256 实现，二者保持一致
    ngx.req.set_header("X-Internal-Sign", sign)
end
```

> 注：APISIX 的 `ngx.hmac_sha1` 是 SHA1；若用 SHA1，需把服务端算法同步改为 sha1。**两端算法必须一致**，建议统一 SHA256（Lua 侧用 `resty.openssl.hmac` 或 `resty.string` + `ngx.sha256_bin` 组合实现）。

### 6.3 幂等

- 键：`Idempotency-Key` 头 → 请求体 `batchId` → `reportId`，取第一个非空值；
- 命中已存在批次：直接回放首次结果，`data.duplicate = true`，不产生任何写入；
- 未带幂等键：每次生成新 `reportId`，网关重试会导致重复计数（内容级进度取最大值，不会倒退，但 `reportCount` 与学习时长会重复累加）——**生产必须带幂等键**。

## 7. 联调与验收

### 7.1 联调步骤

1. 网关注册上游与路由：`/gw/selfstudy/*` → 本平台 `/yjapi/*`（如已注册 `/gw/exam/*`，学习平台反向调用时用同一套模板）；
2. 学习平台申请 AppKey（S1 内部核心，90 天轮换）；
3. 先调 `POST /contents` 同步一门课程的内容目录，确认 `synced` 与预期一致；
4. 再调 `POST /progress` 推一批进度，确认 `accepted` 且 `skipped` 为空；
5. 用 `GET /progress` 回查，核对 `coursePercent` 与章节明细；
6. 造一次"章节完成"场景，确认 `unlockedExams` 返回对应考试，并在考试平台学生端看到考试已解锁；
7. 打开 `YJ_GATEWAY_VERIFY_SIGN=1`，复跑一遍，确认签名通道正常、无签名请求 403。

### 7.2 自动验收

```bash
# 本机
node oss-run/pw/yj-learning-verify.js
# 线上
BASE=http://8.134.60.240 PLATFORM_KEY=<线上密钥> node oss-run/pw/yj-learning-verify.js
```

覆盖 20 条用例：无凭证拒绝、内容目录同步、单内容 50%、两内容 100%、幂等重放、服务态/用户态上报、解锁回执、查询三件套、参数与批量上限、未登录 401、meta 暴露清单。

签名模式另有 7 条用例（缺签名 / 错签名 / 两种路径签名 / 篡改身份头 / 平台密钥直连 / 错误密钥），见附录 A。

### 7.3 上线配置

```bash
# yj.env 或 systemd Environment
YJ_GATEWAY_VERIFY_SIGN=1
YJ_GATEWAY_SIGN_SECRET=<与网关一致，openssl rand -hex 32>
YJ_GATEWAY_PLATFORM_CODE=exam
YJ_LEARNING_SOURCE=selfstudy
```

改完重启服务（`systemctl restart yj-exam`），`GET /api/v1/meta` 的 `integration.learning` 会回显生效的接口清单与阈值，可据此确认版本。

## 8. 错误码

| code | HTTP | 触发条件 |
| --- | --- | --- |
| `FORBIDDEN` | 403 | 无平台密钥/网关注入头；`X-Internal-Sign` 缺失或不匹配；未配置签名密钥 |
| `VALIDATION_ERROR` | 200 | 单批 > 200 条；内容目录无有效课程；查询缺 `userId`/`studentNo` |
| `NOT_FOUND` | 404 | 查询的用户或课程不存在 |
| `AUTH_REQUIRED` / `AUTH_TOKEN_EXPIRED` | 401 | `/api/v1/me/learning` 未登录或会话过期 |
| `INTERNAL_ERROR` | 500 | 服务内部异常，日志含 requestId |

## 9. 二期预留

当前接口已为下列能力留好字段，后续无需变更协议：

| 能力 | 已有字段 | 待补 |
| --- | --- | --- |
| 学情看板（教师端） | `percent` / `studiedSeconds` / `lastStudiedAt` | 聚合接口与前端页面 |
| 学习达标准入门槛 | `coursePercent` / `chaptersCompleted` | 考试侧 `requireLearningPercent` 阈值配置 |
| 内容级防作弊 | `positionSec` / `durationSec` / `reportCount` | 异常学习行为判定规则 |
| 跨平台学情事件 | `unlockedExams` 回执 | `learning.progress_updated` 事件出站 |

## 附录 A 签名模式自测

```bash
# 以签名模式在 8099 端口起一个临时实例（不影响生产）
cd oss-run/yj-bff
YJ_PORT=8099 YJ_GATEWAY_VERIFY_SIGN=1 YJ_GATEWAY_SIGN_SECRET=testsecret node server.js
# 另开终端
node ../pw/yj-learning-sign-verify.js
```

验证点：缺签名 403、错签名 403、正确签名放行（含 /yjapi 与已剥离前缀两种路径）、篡改 `X-User-Id` 后签名失效、平台密钥直连放行、错误平台密钥 403。

# 考试平台跨子系统对接接口设计说明

**文档编号**：JYWC-INT-EXAM-002　|　**版本**：V1.0　|　**密级**：内部　|　**平台编码**：exam

**设计依据**：《考试平台接入说明——统一身份认证（OAuth 2.0）与 API 网关鉴权》V1.0（JYWC-INT-EXAM-001，下称《接入说明》）、《警院 WeChat 五平台统一开发与功能联动约束规范》V2.0、《警院 WeChat 论坛平台 OAuth 2.0 认证与 API 网关鉴权需求文档》V1.0。

**适用读者**：网关开发负责人、论坛（身份中心）负责人、自学平台 / 实训平台 / 成果展示平台对接负责人、考试平台开发与测试验收人员。

本文回答一个问题：**考试平台按网关规范，为四个子系统设计并预留了哪些对接接口，每个接口的请求路径、参数、返回结构和错误码是什么，后续新平台如何以统一方式快速接入。** 全部接口已以预留形式落地在考试平台 BFF（oss-run/yj-bff）中，与《接入说明》第 6 章表 6-2 的契约一一对应，Mock 环境下全链路已自测通过。

## 1　总则

### 1.1　对接范围与平台编码

| 子系统 | 平台编码 | 依赖方向 | 对接内容 |
|--------|---------|---------|---------|
| 论坛（统一身份中心） | forum | 考试平台 → 论坛（出站） | OAuth 2.0 授权码登录：authorize / token / userinfo / logout |
| 自学平台 | learning | 考试平台 → 自学平台（出站）；自学平台 → 考试平台（事件入站） | 准入回源 GET /completion；course.completed 事件 |
| 实训平台（实训工坊） | training | 实训平台 → 考试平台（入站查询 / 发放）；考试平台 → 实训平台（成绩推送，既有链路） | /admissions/* 查询、/internal/admissions 发放、成绩单（legacy 保留） |
| 成果展示平台（成长档案） | archive | 成果展示平台 → 考试平台（入站）；考试平台 → 事件通道（出站事件） | /internal/exams/{examId}/passed、exam.passed / exam.failed 事件 |

> 注：training 与 archive 的平台编码沿用仓库既有取值与共享契约登记口径，正式接入前以三方书面确认为准（《接入说明》13 章 Q3 同源问题）。

### 1.2　统一调用约定（五条纪律，全部接口适用）

1. **统一响应体**：`{ "code": "OK", "message": "success", "data": {...}, "requestId": "..." }`；列表一律 `{ "items": [], "page": 1, "pageSize": 20, "total": 0 }`。字段命名 camelCase，时间 RFC 3339 带时区，可空字段显式 null，不得用空串代替。
2. **错误码成对**：字符串业务码与 HTTP 状态码成对出现（见 §2.4），禁止 200 + FORBIDDEN 组合；数字码只进网关访问日志与审计。
3. **鉴权分层**：浏览器侧只持会话 Cookie（L1，令牌不出服务端）；服务间调用走网关 L2 签名（AppKey + HMAC-SHA256）；业务代码只认网关注入的可信头并校验 X-Internal-Sign，不解析 Authorization。
4. **写接口幂等**：所有写操作必须携带 Idempotency-Key，服务端按 key 24 小时去重；同 key 处理中返回 409 CONFLICT。
5. **路径与版本**：对外路径统一挂 `/api/v1/exam` 前缀，网关只做前缀归属与转发、不重写路径；破坏性变更新增 /v2 并保留迁移期，新增可选字段属兼容变更。

## 2　统一技术规范

### 2.1　路由与白名单（遵循《接入说明》§5.2/§5.4）

网关对外只暴露两个前缀：`/api/v1/exam/*`（业务与契约接口）与 `/oauth/*`（身份中心转发）。白名单为**精确路径**，不得使用前缀通配：

| 网关对外路径 | 鉴权 | 说明 |
|------------|------|------|
| /api/v1/exam/auth/login | 无（白名单，限流 10 次/分/IP） | 发起授权 302 |
| /api/v1/exam/auth/oauth/callback | 无（靠 state 防伪） | 服务端换码 |
| /api/v1/exam/auth/logged-out | 无（白名单） | 登出回跳页 |
| /api/v1/exam/health | 无（白名单，仅 GET） | 探活 |
| /api/v1/exam/auth/userinfo、/auth/logout | L1 会话 | 身份恢复与退出 |
| /api/v1/exam/admissions/* | L1 / L2 | 准入查询（本人或服务态） |
| /api/v1/exam/internal/* | L2 签名 | 服务间接口，不对浏览器开放 |

**可信头体系**（网关注入 7 头，外部同名头被剥离）：X-User-Id（= 论坛 sub 原值）、X-User-Role、X-Client-Id、X-Token-Exp、X-Request-Id、X-Auth-Mode（user/service）、X-Internal-Sign（HMAC-SHA256，BFF 校验，防绕过网关直连）。

### 2.2　L2 服务间签名（遵循《接入说明》§8.5）

| 项 | 规范 |
|----|------|
| 凭证 | AppKey + AppSecret（考试平台服务身份 svc-exam），与网关自省凭证、论坛 client_secret 三者不复用 |
| 签名头 | X-App-Key、X-Timestamp（秒）、X-Nonce、X-Sign-Alg=HMAC-SHA256、X-Signature |
| 签名串 | `METHOD \n path \n canonicalQuery \n sha256hex(body)`，四段按序以 \n 分隔；canonicalQuery 按 key 字典序拼 `k=v&…`（URL 编码），无参数为空串 |
| 时间窗 | ±300 秒，机器强制 NTP |
| 超时 | 连接 1 秒、总超时 2 秒；**不重试**（由用户侧重试一次） |
| 路径 | 只走网关 /api/v1/learning/*，不直连对方内网地址 |

### 2.3　统一响应体示例

```json
// 成功
{ "code": "OK", "message": "success", "data": { "eligible": true }, "requestId": "8c1f..." }
// 列表
{ "code": "OK", "message": "success",
  "data": { "items": [], "page": 1, "pageSize": 20, "total": 0 }, "requestId": "..." }
// 失败（HTTP 403 与 code 成对）
{ "code": "FORBIDDEN", "message": "用户态调用只能查询本人准入资格", "data": null, "requestId": "..." }
```

### 2.4　统一错误码表（全平台接口共用）

| code | HTTP | 典型场景 | 调用方处置 |
|------|------|---------|-----------|
| OK | 200 | 成功 | 正常渲染 |
| VALIDATION_ERROR | 400 | 参数缺失、pageSize 超限、幂等键缺失 | 定位字段提示，不重试 |
| AUTH_REQUIRED | 401 | 无会话、缺少调用凭证 | 跳 /auth/login 或补凭证 |
| AUTH_TOKEN_EXPIRED | 401 | 令牌过期或吊销 | 静默重授权一次，失败进登录页 |
| FORBIDDEN | 403 | 权限点不足、查他人数据、绕过网关、用户态访问 /internal | 统一 403 处置，不重试 |
| NOT_FOUND | 404 | 用户 / 考试 / 资源不存在 | 提示或按业务兜底 |
| CONFLICT | 409 | 重复交卷、重复发放、幂等键处理中 | 提示刷新后重试 |
| BUSINESS_ERROR | 409 | 业务规则拒绝（未达准入、状态不允许） | 展示具体原因 |
| SERVICE_UNAVAILABLE | 503 | 身份中心不可用、回源强依赖失败 | 退避重试 + 降级提示 |
| INTERNAL_ERROR | 500 | 未预期异常 | 带 requestId 反馈 |

> 40300 为网关保留码（路由未配鉴权策略），业务侧不得占用。

## 3　与论坛（统一身份中心）的对接

### 3.1　登录链路（本平台预留的入站接口）

统一采用 OAuth 2.0 授权码 + PKCE S256，登录链路核心改造为**服务端换码**（结论一/二：code 不经浏览器 JS、令牌不下发浏览器）。落地为 5 个路由：

| # | 方法 | 路径 | 鉴权 | 说明 |
|---|------|------|------|------|
| 1 | GET | /api/v1/exam/auth/login?redirect= | 白名单 | 生成 state（32 字节随机，绑回跳，10 分钟过期）+ PKCE verifier，302 到认证中心 authorize |
| 2 | GET | /api/v1/exam/auth/oauth/callback?code=&state= | 白名单（state 防伪） | BFF 服务端换码（超时 3 秒、禁止重试）→ 拉 userinfo → 建会话 → HttpOnly Cookie → 302 回业务页 |
| 3 | GET | /api/v1/exam/auth/userinfo | L1 | 返回 userId / roles / permissions（§4.5 六字段口径），本地会话或网关可信头均可调用 |
| 4 | POST | /api/v1/exam/auth/logout | L1 | 清本地会话 → 返回论坛 /protocol/logout 地址（post_logout_redirect_uri 指向 logged-out） |
| 5 | GET | /api/v1/exam/auth/logged-out | 白名单 | 登出回跳提示页 |

**GET /auth/login** 参数与返回：

- 请求参数：`redirect`（可选，登录后回跳的站内相对路径，默认 /yj/hall；站外路径一律拒绝）
- 返回：HTTP 302，Location 为认证中心授权地址：`/oauth/authorize?response_type=code&client_id=jy-exam-web&redirect_uri=https://exam.jingyuan.edu.cn/api/v1/exam/auth/oauth/callback&scope=openid%20profile&state=...&code_challenge=...&code_challenge_method=S256`
- 客户端注册参数：client_id=jy-exam-web（机密客户端）、redirect_uri 精确匹配、scope=openid profile、禁用 Implicit 与 Password。

**GET /auth/oauth/callback** 参数与返回：

- 请求参数：`code`（一次性授权码，300 秒有效）、`state`（登录时颁发，校验失败即中止并记安全事件）、`error`（认证中心回传错误时透传）
- 成功返回：HTTP 302 → 业务页；Set-Cookie 下发 HttpOnly 刷新 Cookie（过渡期，G01 落地后替换为 __Host-jyexam_sid）
- 失败返回：HTTP 302 → `/yj/login?err=state|exchange|exchange_timeout|userinfo|sso_error`
- 换码请求由 BFF 服务端直发认证中心 /oauth/token（带 client_secret 与 code_verifier，超时 3 秒不重试）；userinfo 返回 userId 为空时**不得降级放行**。

**GET /auth/userinfo** 返回结构：

```json
{ "code": "OK", "data": {
    "userId": "usr_01J8ZQ7M2K", "studentNo": "2023011", "realName": "张予安",
    "roles": ["student"], "permissions": ["exam:read", "exam:submit", "..."],
    "organizationId": "org_dp", "classId": "cls_2023_dp",
    "authMode": "user|local", "localBound": true
  }, "requestId": "..." }
```

错误码：未认证 401 AUTH_REQUIRED；服务态调用 403 FORBIDDEN。

**POST /auth/logout** 返回结构：`{ "endSessionUrl": "https://auth.../protocol/logout?post_logout_redirect_uri=...", "loggedOut": true }`。

### 3.2　出站调用认证中心的端点

| 端点 | 用途 | 超时与重试 |
|------|------|-----------|
| GET /oauth/authorize | 发起授权（浏览器 302 链路） | — |
| POST /oauth/token | 换令牌（服务端） | 3 秒，禁止重试（code 一次性） |
| GET /oauth/userinfo | 拉用户六字段 | 3 秒 |
| GET /oauth/introspect | 令牌自省（吊销判断，800ms 缓存 60s） | 800 毫秒 |
| GET /protocol/logout | 统一登出 | 3 秒 |

身份校验口径（§4.5）：userId 非空且等于 sub 原值；roles 至少含 student/teacher/admin 之一，未知角色按最小权限并记 unknown_role；只落 userId、realName、studentNo、roles、organizationId、classId 六字段，不落手机号等敏感副本。

## 4　与自学平台的对接

### 4.1　依赖关系（只有四个方向，不得长出第五条）

| 方向 | 内容 | 载体 | 发起方 | 失败影响 |
|------|------|------|--------|---------|
| 自学平台 → 考试平台 | 课程完成状态 | GET /api/v1/learning/completion/{userId}/{courseId} | 考试平台（回源） | 无法判定准入，返回"待定" |
| 自学平台 → 考试平台 | course.completed 事件 | 事件通道 | 自学平台 | 准入预判延迟，不影响正确性 |
| 考试平台 → 自学平台 | exam.passed / exam.failed 事件 | 事件通道 | 考试平台 | 结业判定延迟（二期能力） |
| 考试平台 → 实训平台 | 准入资格 | GET /api/v1/exam/admissions/* | 实训平台 | 工坊无法开项目 |

### 4.2　出站回源接口（L2 签名调用）

**GET /api/v1/learning/completion/{userId}/{courseId}**（自学平台实现，本平台为调用方）：

- 请求：路径参数 userId=论坛 sub 原值、courseId=自学平台课程形态原值（如 course_9，本平台只存不改）；头 X-App-Code: exam + L2 签名五头 + X-Request-Id
- 返回结构（自学平台契约）：

```json
{ "code": "OK", "data": {
    "userId": "usr_01J8ZQ7M2K", "courseId": "course_9",
    "completed": true, "progress": 100,
    "completedAt": "2026-11-04T20:15:00+08:00",
    "recordId": "rec_01J9AB...", "ruleVersion": "v1"
  }, "requestId": "..." }
```

- 本平台调用策略：连接 1s / 总超时 2s、不重试；本地缓存 60 秒（key=userId:courseId）；未配置网关入口（YJ_GATEWAY_PUBLIC_BASE）时不发请求、按 pending 降级。

**准入判定五步**（回源优先、事件兜底，顺序不得颠倒）：

1. 本地事件投影（course.completed 落库）命中 → 放行（快路径）；
2. 投影未命中 → 回源 /completion，超时 2 秒；
3. completed=true → 放行并刷新投影；
4. completed=false → 拒绝，reason=prerequisite_missing；
5. 超时或 5xx → **返回 pending，不是 prerequisite_missing**，提示"资格校验中，请稍后重试"。

该五步已实现为 `interop.completion()` 统一客户端（返回 status: completed/missing/pending/unconfigured），并附带管理端排障接口 GET /api/v1/admin/interop/completion/{userId}/{courseId}（权限点 outbox:manage）供验收 E14 使用；业务接线点为准入卷开考（/exams/{id}/start），随阶段四（G12）完成。

### 4.3　入站事件：course.completed（本平台消费）

- 事件入口：POST /api/v1/events（X-Platform-Key 校验，eventId 幂等去重）
- 封套字段：eventId（evt_ + ULID，全局唯一）、eventType、eventVersion=1.0、occurredAt（RFC 3339 UTC）、sourcePlatform=**learning**（兼容期同时接受 selfstudy，下一版本只认 learning，其余来源按 unknown 隔离）、data:{ userId, courseId, completedAt, ruleVersion }
- 处理效果：写入准入投影表 prerequisites（userId、courseId、completedAt、ruleVersion、eventId），同一 userId+courseId 以 completedAt 较晚者为准；投影只做快路径加速，**绝不作为拒绝依据**
- 本平台返回：`{ "duplicate": false, "eventId": "...", "status": "processed|processed_stale_out_of_order|ignored_unknown_source|ignored_invalid_payload|ignored_unknown_type" }`

## 5　与实训平台（实训工坊）的对接

### 5.1　依赖关系

实训平台是本平台**准入资格（admission）**的主要消费方：学员通过项目准入卷（或工坊显式下单）获得资格后，工坊据此放行项目任务。同时本平台把已发布成绩推送至实训平台（既有 training.js 链路，本设计保留不动）。

### 5.2　入站接口一：准入资格列表

**GET /api/v1/exam/admissions/{userId}**

- 鉴权：L1 / L2。用户态只能查本人（数据归属四重校验第 3 重）；admin 角色或服务态（X-Auth-Mode=service）/ 平台密钥可查任意
- 路径参数：userId（论坛 sub 原值）
- 返回结构：

```json
{ "code": "OK", "data": {
    "userId": "u_stu1", "studentNo": "2023011", "realName": "张予安",
    "total": 2, "activeCount": 1,
    "items": [ { "admissionId": "adm_...", "courseId": "c_py", "examId": "e_py_skill",
      "recordId": "att_...", "score": 88.5, "level": "excellent",
      "grantSource": "exam_pass|workshop", "status": "active", "expired": false,
      "grantedAt": "2026-10-08T14:05:00+08:00", "expireAt": "2027-10-08T06:05:00.000Z",
      "ruleVersion": "v1" } ]
  }, "requestId": "..." }
```

- 错误码：401 AUTH_REQUIRED（无凭证）；403 FORBIDDEN（查他人）；404 NOT_FOUND（用户不存在）

### 5.3　入站接口二：单课程准入状态

**GET /api/v1/exam/admissions/{userId}/{courseId}**

- 返回结构（与《接入说明》§6.4 示例逐字段对齐，prerequisite 为兼容新增字段）：

```json
{ "code": "OK", "data": {
    "userId": "u_stu3", "courseId": "c_ns",
    "eligible": true, "reason": "passed|workshop_grant|expired_or_revoked|no_admission_record",
    "admissionId": "adm_...", "examId": "e_...", "recordId": "att_...", "score": 88,
    "grantedAt": "...", "expireAt": "...", "ruleVersion": "v1",
    "prerequisite": { "status": "completed|missing|pending|unverified", "via": "projection|remote|cache|none" }
  }, "requestId": "..." }
```

- 说明：/admissions 只读、无副作用；资格发放是考试通过后的内部动作或工坊显式下单，不得由下游查询触发。

### 5.4　入站接口三：发放准入资格（服务间，L2）

**POST /api/v1/exam/internal/admissions**

- 鉴权：L2——网关服务态（X-Auth-Mode=service）或平台密钥直连；**用户态调用一律 403**；X-Client-Id 需在服务间白名单（YJ_INTERNAL_ALLOWED_CLIENTS）内
- 请求头：Idempotency-Key（必填，缺失 400 VALIDATION_ERROR）
- 请求体：`{ "userId": "u_stu3", "courseId": "c_ns", "examId": "（可选）", "grantReason": "workshop enrollment", "validDays": 180 }`
- 幂等：key 绑 userId+method+path，24 小时去重；命中已完成 → 原样返回 + idempotentReplay=true；处理中 → 409 CONFLICT；唯一约束（同 userId+courseId 仅一条有效工坊准入）与幂等键双保险，重复发放 409 CONFLICT
- 返回结构：admission 对象（admissionId、grantSource=workshop、grantedAt、expireAt、ruleVersion=v1、idempotencyKey）
- 错误码：400 VALIDATION_ERROR（缺幂等键/缺字段）；403 FORBIDDEN（用户态/白名单外）；404 NOT_FOUND（用户不存在）；409 CONFLICT（重复发放/处理中）

### 5.5　既有对接保留（legacy）

/api/v1/integration/training/scores、/scores/{attemptId}、/admissions、/receipts、/practicum-scores 及管理端推送接口全部保留，供既有联调链路继续使用；正式网关链路以上线后按《接入说明》§6.1 迁移策略（新前缀上线 → 调用方切换 → 下版本删除旧前缀）逐步收敛。

## 6　与成果展示平台（成长档案）的对接

### 6.1　依赖关系

成果展示平台消费两类数据：**同步拉取**某考试的通过名单（成绩汇总），**异步消费** exam.passed / exam.failed 事件（实时更新档案）。

### 6.2　入站接口：某考试通过名单（服务间，L2）

**GET /api/v1/exam/internal/exams/{examId}/passed?page=1&pageSize=20**

- 鉴权：同 §5.4（L2；用户态 403）
- 路径参数：examId；查询参数：page（从 1 起）、pageSize（默认 20，上限 100，超限 400 VALIDATION_ERROR）
- 返回结构：

```json
{ "code": "OK", "data": {
    "examId": "e_py_skill", "examTitle": "Python 数据分析专项技能卷",
    "items": [ { "userId": "u_stu2", "userName": "李明轩", "recordId": "att_...",
      "score": 91, "level": "excellent", "passedAt": "2026-10-09T15:30:00+08:00", "ruleVersion": "v1" } ],
    "page": 1, "pageSize": 20, "total": 1
  }, "requestId": "..." }
```

- 判定口径：status=graded 且双达标（totalPassed=true）的答卷；分数整数、百分比 0–100
- 错误码：403 FORBIDDEN（用户态）；404 NOT_FOUND（考试不存在或已下架）

### 6.3　出站事件：exam.passed / exam.failed（本平台生产）

事件由阅卷确认 / 成绩发布时在本地事务内写发件箱后投递（at-least-once，下游按 eventId 幂等）。封套（§9.2 全字段）：

```json
{
  "eventId": "evt_01J9AC7K3M8Q2V6R4T0X9B5N1D",
  "eventType": "exam.passed",
  "eventVersion": "1.0",
  "occurredAt": "2026-11-05T01:12:33Z",
  "sourcePlatform": "exam",
  "sourceEntityId": "att_seed_02",
  "actorId": "usr_01J8ZQ7M2K",
  "correlationId": "flow_01J9AC00QF",
  "requestId": "8c20d1e4-5a7b-4c63-9f21-0a5b6c7d8e9f",
  "data": { "attemptId": "att_...", "examId": "e_...", "examType": "admission_exam",
            "userId": "...", "totalScore": 88, "dualPass": true, "admissionId": "adm_..." }
}
```

- 触发条件：exam.passed = 阅卷确认且双达标（分数 ≥ 及格线且各维度达标、违规计数 ≤ 3）；exam.failed = 不达标
- 投递纪律：失败进入重试序列（1s/5s/30s/2min/10min/1h，6 次后死信并告警）；4xx 契约错误不重试；投递必须带 X-App-Code: exam 与原始 requestId
- 事件目录管控：只生产 exam.passed / exam.failed，不新增 exam.started 等高频事件进跨平台通道

## 7　事件契约总表

| 事件 | 生产方 | 消费方 | 封套版本 | 幂等键 |
|------|--------|--------|---------|--------|
| course.completed | 自学平台 | 考试平台（写准入投影） | 1.0 | eventId |
| exam.passed | 考试平台 | 自学平台（二期）、实训平台（准入）、成果展示平台（汇总） | 1.0 | eventId |
| exam.failed | 考试平台 | 成果展示平台（汇总）、自学平台（补学，可选） | 1.0 | eventId |

## 8　扩展性设计与新平台接入 SOP

### 8.1　扩展机制：平台注册表 + 统一客户端

全部对接能力收敛在一个模块（oss-run/yj-bff/interop.js），三层结构：

1. **PLATFORMS 注册表**：每个平台一个条目（编码、名称、依赖方向、鉴权方式、超时、客户端白名单）。新增平台 = 注册表加一行，其余代码零改动。
2. **统一出站客户端 callPlatform(platformCode, method, path, opts)**：所有跨平台出站调用走同一入口——自动补 X-App-Code / X-Request-Id、自动 L2 签名（未配置 L2 凭证时回退平台密钥仅供联调）、强制走网关公网入口（未配置即拒绝发出）、固定超时不重试、调用流水入环供排障。
3. **统一入站路由 handleInterop**：/api/v1/exam/* 契约路由共享同一套 L1/L2 鉴权助手（resolveIdentity / requireService）与响应封装，新接口只需声明路径、权限与数据归属，鉴权与错误码自动对齐规范。

### 8.2　新平台接入 SOP（三步）

1. **登记**：在 PLATFORMS 注册表加条目，配置环境变量（网关公网入口、AppKey/AppSecret、白名单客户端），密钥全部走环境变量不进代码；
2. **出站**：调用统一走 `callPlatform('新编码', method, path, {...})`，超时/签名/日志由客户端层承担；入站接口在 handleInterop 加路由分支，鉴权复用 requireService；
3. **契约交付**：接口、事件、权限点口径变更与本文件同一次提交更新并递增版本号（OpenAPI 覆盖表 6-2 全部接口，跨平台实体 $ref 引用共享契约，禁止复制分叉）。

### 8.3　兼容策略

- 路径前缀 /yjapi/api/v1/* 保留一个版本，删除前通知受影响平台并在网关侧同步下线旧路由；
- 事件来源枚举兼容期双取值（learning/selfstudy）一个版本后收敛；
- 新增可选响应字段（如 prerequisite）属兼容变更；删字段、改类型、改枚举必须新增 /v2。

## 9　实现落位与联调

### 9.1　代码落位对照表

| 内容 | 位置 | 状态 |
|------|------|------|
| 平台注册表 / L2 签名 / 统一出站客户端 / 契约路由 | oss-run/yj-bff/interop.js（新增） | 已预留，Mock 环境自测通过 |
| 服务端换码回调 / 登录 / userinfo / logout / health 路由挂载 | server.js（interop 分发块） | 已预留 |
| 回调白名单双路径（规范回调 + 历史 SPA 回调并行） | server.js isAllowedRedirect | 已预留 |
| 事件封套升级（eventVersion/sourceEntityId/actorId/correlationId/requestId） | server.js emitBusiness → interop.buildEventEnvelope | 已预留 |
| course.completed 课程级投影 prerequisites | server.js POST /api/v1/events | 已实现（含幂等与来源隔离） |
| 前端无令牌时凭 HttpOnly Cookie 自动恢复会话 | exam-front-react/src/api/request.ts | 已实现（AUTH_REQUIRED → refreshSession 重试一次） |
| 管理端对接状态 / 回源排障 | GET /api/v1/admin/interop/status、/completion/{userId}/{courseId} | 已实现（权限点 outbox:manage） |

### 9.2　新增配置项（附录 A 口径，全部走环境变量）

| 变量 | 用途 | 默认 |
|------|------|------|
| YJ_GATEWAY_PUBLIC_BASE | 网关公网入口（出站必经） | 空=不发出站请求 |
| YJ_LEARNING_APP_KEY / YJ_LEARNING_APP_SECRET | 回源自学平台的 L2 凭证 | svc-exam / 空 |
| YJ_LEARNING_TIMEOUT_MS / YJ_LEARNING_CACHE_TTL_MS | 回源超时 / 缓存 TTL | 2000 / 60000 |
| YJ_INTERNAL_ALLOWED_CLIENTS | /internal/* 服务间调用方白名单 | 空=不限 |
| YJ_SSO_PKCE / YJ_SSO_SCOPE | PKCE 开关 / 授权范围 | 开 / openid profile |

### 9.3　联调命令集（节选，全部经网关域名执行）

```bash
# 未登录访问业务接口（应 401 AUTH_REQUIRED）
curl -s -i https://api.jingyuan.edu.cn/api/v1/exam/auth/userinfo
# 服务态查询准入（应 200，eligible=true）
curl -s -H 'X-Auth-Mode: service' -H 'X-App-Code: workshop' \
  https://api.jingyuan.edu.cn/api/v1/exam/admissions/usr_.../course_9
# 工坊发放准入（同 key 重放应返回 idempotentReplay=true，答卷/资格仅一条）
KEY=$(uuidgen)
for i in 1 2; do curl -s -X POST https://api.jingyuan.edu.cn/api/v1/exam/internal/admissions \
  -H "Idempotency-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"userId":"usr_...","courseId":"course_9"}'; done
# 发送课程完成事件（应 processed；重发同 eventId 应 duplicate=true）
curl -s -X POST https://api.jingyuan.edu.cn/api/v1/events -H "X-Platform-Key: ..." \
  -d '{"eventId":"evt_...","eventType":"course.completed","eventVersion":"1.0",
       "sourcePlatform":"learning","data":{"userId":"usr_...","courseId":"course_9"}}'
```

### 9.4　验收对照（对应《接入说明》第 12 章用例）

| 用例 | 本设计落点 |
|------|-----------|
| E2 三类角色登录 | §3.1 规范登录链路（Mock 已通过） |
| E7/E8 越权 | §2.4 统一 403；admissions 数据归属校验（自测通过） |
| E9/E10 契约一致 / pageSize 上限 | §1.2 统一响应体；paginate 上限 100 |
| E13 幂等 | §5.4 Idempotency-Key + 唯一约束（自测通过） |
| E14/E15 准入回源 / 降级 | §4.2 五步判定；投影快路径已验证，回源随阶段四接入真实自学平台 |
| E16/E17 事件不丢 / 死信 | 既有发件箱 + 封套升级 |

## 10　风险与待确认事项

| 编号 | 事项 | 处置 |
|------|------|------|
| R1 | 服务端会话层（__Host-jyexam_sid、CSRF、绑定表）属阶段一 G01，当前为过渡态（HttpOnly 刷新 Cookie） | 按实施计划阶段一完成替换，本文件接口路径与返回结构不变 |
| R2 | userId 形态：演示数据 u1001 型，真实环境必须以身份中心 sub 原值为准（Q3） | 联调首日三方比对 userinfo 逐字符一致 |
| R3 | 自学平台 /completion 未上线（Q8） | 先用契约桩联调；本平台客户端超时返回 pending 不误拒 |
| R4 | training / archive 平台编码以共享契约登记为准 | 阶段零书面确认 |
| R5 | 事件 recordId 形态待从 att_* 迁移到 record_ 前缀口径 | 与数据字典升级同步，兼容期内原样透传 |

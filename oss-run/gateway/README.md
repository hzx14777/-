# 三平台统一 API 网关 · 路由 / 鉴权 / 限流规则

> 适用范围：自学平台（learning）、考试平台（exam）、实训平台（training）三个目标平台。
> 单一配置源：`oss-run/gateway/routes.json`。本地 `dev-gateway.js` 与生产 APISIX 都由它生成，
> **禁止**在任一平台代码里另写一套前缀判断或限流阈值。

## 一、文件清单

| 文件 | 作用 | 运行环境 |
| --- | --- | --- |
| `routes.json` | 路由、鉴权档位、限流、超时、体积、熔断阈值 | 唯一事实源 |
| `dev-gateway.js` | 按 routes.json 复刻网关规则的可运行实现 | 本机联调 / 验收 |
| `token.js` | L1 用户态令牌（HS256 简化版，生产由身份中心签 JWT） | 联调 |
| `gen-apisix.js` | 由 routes.json 生成 APISIX standalone YAML 与 Admin API 报文 | 生产 |
| `out/apisix.standalone.yaml` | APISIX standalone 模式配置（含 `#END`） | 生产 |
| `out/apisix.routes.json` | Admin API 幂等下发报文 | 生产 |
| `apply-apisix.js` | `--check / --apply / --delete` 操作线上路由 | 生产网关机 |
| `check-access.js` | 接入自检：路由结构、密钥一致性、开关、连通性 | 上线前 / 排障 |
| `gw.env.example` | 网关环境变量模板 | 部署 |
| `exam.env.example` | 考试平台接入环境变量模板 | 部署 |

## 二、路由规则

匹配顺序：`priority` 降序 → 前缀长度降序 → 配置顺序。**未命中任何路由一律 403 / 40300**，不落到任何上游。

| 路由 ID | 匹配 | 上游 | 鉴权 | 限流 | 超时 | 体积上限 |
| --- | --- | --- | --- | --- | --- | --- |
| `exam-public` | 8 个精确路径（健康检查、登录、回调、网关回显） | exam | none | 60/60s per IP，burst 20 | 5s | 1 MB |
| `learning-public` | `/peers`、`/peers/exam/handshake` | learning | L2 | 60/60s per AppKey | 3s | 64 KB |
| `exam-integration-training` | `/api/v1/integration/training/*` | exam | L2 | 100/s per AppKey | 10s | 2 MB |
| `exam-internal` | `/api/v1/exam/internal/*` | exam | L2 | 200/s per AppKey | 10s | 2 MB |
| `exam-reports` | `/api/v1/exam/reports/*` | exam | L1 | 2/s per user | 120s | 8 MB |
| `exam-api` | `/api/v1/exam/*` | exam | L1 | 20/s per user | 10s | 2 MB |
| `learning-internal` | `/api/v1/learning/internal/*` | learning | L2 | 150/s per AppKey | 3s | 256 KB |
| `learning-api` | `/api/v1/learning/*` | learning | L1 | 20/s per user | 8s | 2 MB |
| `training-internal` | `/api/v1/training/internal/*` | training | L2 | 100/s per AppKey | 8s | 4 MB |
| `training-api` | `/api/v1/training/*` | training | L1 | 20/s per user | 8s | 2 MB |
| `deny-unregistered` | `/api/*` | — | — | — | — | 403 / 40300 |

设计要点：

1. **内部接口与用户接口分路由**：`/internal/*` 只允许服务态（L2），不经过用户令牌；用户态路由只允许 L1，防止拿用户令牌调服务间接口。
2. **精确路径优先**：登录/健康检查不会被 `exam-api` 的 L1 规则拦住；否则登录会死循环。
3. **报表单独限流**：120s 长超时 + 2 QPS/用户，避免大导出拖垮普通接口。
4. **不重写路径**：网关原样透传，三个平台的路由定义与直连时完全一致，减少「网关前缀 vs 应用前缀」二义性。
5. 生产 APISIX 用 `jy-identity` 注入可信头、`jy-l2-sign` / `jy-l1-token` 做鉴权、`limit-count` 做限流；插件名必须与网关机已安装插件一致。

## 三、鉴权规则

### 3.1 三档鉴权

| 档位 | 适用 | 凭证 | 失败码 |
| --- | --- | --- | --- |
| `none` | 健康检查、登录、OAuth 回调 | 无（仅按 IP 限流） | — |
| `l1` | 用户态业务接口 | `Authorization: Bearer <token>` | 40101 缺令牌 / 40102 格式非法 / 40103 过期 / 40104 签名无效 |
| `l2` | 平台间服务态接口 | `X-App-Key` + `X-Timestamp` + `X-Nonce` + `X-Sign-Alg` + `X-Signature` | 40105 签名失败 / 40106 时间窗 / 40107 nonce 重放 / 40108 未知 AppKey |

### 3.2 L2 签名（与 `yj-bff/gateway-adapter.js` 同一实现）

七行规范化串：

```
appKey \n timestamp \n nonce \n METHOD \n path \n canonicalQuery \n sha256hex(rawBody)
```

- `path` 不含 query；`canonicalQuery` 按 `(key, value)` 升序、`quote_plus` 语义编码（空格为 `+`，`!'()*` 百分号编码）。
- `rawBody` 必须是实际发送的字节；JSON 重新序列化（多一个空格）即 40105。
- 时间窗 ±300s，服务器必须开 NTP。
- nonce 600s 内不可重复（Redis / 本地 Map），重放返回 40107。
- 签名输出小写十六进制，`X-Sign-Alg` 固定 `HMAC-SHA256`。

### 3.3 可信头注入（防伪造）

入站先删除客户端可能伪造的 8 个头：`X-User-Id`、`X-User-Role`、`X-Client-Id`、`X-Token-Exp`、`X-Request-Id`、`X-Auth-Mode`、`X-Timestamp`、`X-Internal-Sign`，同时删除 `X-Platform-Key`（平台密钥直连通道不得穿过网关，否则等于绕过鉴权）。

随后按身份重新注入 7 头，并计算：

```
X-Internal-Sign = hex(HMAC-SHA256(平台内部密钥, 七值按固定顺序以 \n 连接))
```

平台侧（考试平台 `verifyGatewayRequest`、两个联调实体 `verifyGateway`）必须校验该签名与 ±300s 时间窗。**伪造头测试**：带假 `X-Internal-Sign: deadbeef` + `X-User-Id: admin` 的合法 L2 请求仍应 200，证明网关先剥离后重注入。

三把密钥互不复用：

| 密钥 | 用途 | 归属 |
| --- | --- | --- |
| `GW_SIGN_SECRET_{PLATFORM}` | 网关注入 `X-Internal-Sign` | 每平台独立 |
| `GW_APP_SECRET_{PLATFORM}` | L2 出站签名 AppSecret | 每平台独立 |
| `PEER_SECRET` | 对端层四行签名（`X-Peer-Sign`） | 考试 ↔ 自学 / 实训 |

### 3.4 路由级调用方授权（allowConsumers）

鉴权解决「你是谁」，授权解决「你能调什么」。`routes.json` 中每条 L2 路由用 `allowConsumers` 声明白名单：

| 路由 | 允许的 AppKey | 业务含义 |
| --- | --- | --- |
| `learning-public` / `learning-internal` | `jy-exam-svc` | 只有考试平台能回源学习进度、补拉事件 |
| `exam-internal` | `jy-learning-svc`、`jy-training-svc` | 自学推完成事件；实训申领资格、查通过名单 |
| `exam-integration-training` | `jy-training-svc` | 只有实训能查成绩单、提交回执、上报实训成绩 |
| `training-internal` | `jy-exam-svc` | 只有考试能推送成绩 |

越权返回 `403 / 40302`，且不转发到上游（不消耗上游连接）。缺省 `allowConsumers` 表示不限制，新路由必须显式声明。

生产落地方式：

1. 默认写入 APISIX route `labels.allow_consumers`，由 `jy-l2-sign` 插件读取校验（需与网关管理员确认插件版本支持该标签）；
2. `GW_SCOPE_ENFORCE=1` 生成配置时额外挂 `consumer-restriction` 插件（要求 APISIX consumers 已按 AppKey 命名登记）；
3. 平台侧再按 `X-Client-Id` 做一次白名单（考试平台 `YJ_INTERNAL_ALLOWED_CLIENTS`），形成网关 + 应用双层。

## 四、限流规则

令牌桶语义：

- 速率 = `count / windowSec`，容量 = `count + burst`；
- key = `route.id + '|' + (appKey | userId | ip)`，不同用户/应用互不挤占；
- 超限返回 `429`，体为 `{"code":42901,"message":"触发网关限流","requestId":"req_..."}`，并带 `Retry-After` 与 `X-RateLimit-Remaining`；
- 生产 APISIX 用 `limit-count`（`policy: local`，单机精确）；多副本部署需改 `redis` 策略，否则总量会翻倍。

| 场景 | 建议值 | 理由 |
| --- | --- | --- |
| 登录 | 60/60s per IP | 防撞库，正常用户远低于此 |
| 服务态内部调用 | 100~200/s per AppKey | 批量推送/对账峰值 |
| 用户查询 | 20/s per user | 页面级并发 |
| 报表导出 | 2/s per user | 长事务，防拖垮 |

## 五、错误码

网关自身产生的错误使用**数字码**，与 HTTP 状态成对；上游业务错误原样透传（字符串码）。

| 数字码 | HTTP | 业务码 | 含义 | 处置 |
| --- | --- | --- | --- | --- |
| 40001 | 400 | VALIDATION_ERROR | 参数校验失败 | 修正请求 |
| 40101 | 401 | AUTH_REQUIRED | 缺少访问令牌 | 重新登录 |
| 40102/40103/40104 | 401 | AUTH_REQUIRED / AUTH_TOKEN_EXPIRED | 令牌格式/过期/签名无效 | 重新登录 |
| 40105 | 401 | AUTH_REQUIRED | 服务间签名失败或缺失 | 核对 rawBody / AppSecret |
| 40106 | 401 | AUTH_REQUIRED | 时间戳超窗 | 校准 NTP |
| 40107 | 401 | AUTH_REQUIRED | nonce 重放 | 每次请求生成新 nonce |
| 40108 | 401 | AUTH_REQUIRED | 未知 AppKey | 检查 consumers 配置 |
| 40300 | 403 | FORBIDDEN | 路由未登记 | 在 routes.json 登记并下发 |
| 40302 | 403 | FORBIDDEN | 调用方不在该路由 allowConsumers 白名单 | 用本平台 AppKey，或调整 routes.json 授权 |
| 40301 | 403 | FORBIDDEN | 熔断打开 | 等待 `openMs` 后重试 |
| 41300 | 413 | PAYLOAD_TOO_LARGE | 请求体超限 | 分批或走文件通道 |
| 42901 | 429 | RATE_LIMITED | 触发限流 | 按 `Retry-After` 退避 |
| 50200 | 502/504 | SERVICE_UNAVAILABLE | 上游错误/超时 | 平台侧重试 |
| 50301 | 503 | SERVICE_UNAVAILABLE | 上游熔断 | 降级或稍后重试 |

错误体统一：`{"code":<数字>,"message":"...","requestId":"req_..."}`；`requestId` 同时写入响应头 `X-Request-Id`，平台日志按此对账。

## 六、熔断与超时

- 同一上游连续 5 次失败（5xx / 连接失败 / 超时）→ 打开 15s，期间请求直接 503 / 50301；
- 15s 后放行探测请求，成功则复位，失败则重新打开；
- 单请求超时按路由配置，超时返回 504 / 50200；
- 客户端超时建议：服务态 2s（与接入说明一致），批量推送 8~10s。

## 七、接入自检

```bash
# 本机（结构 + 连通性）
node gateway/check-access.js --probe --gw-base http://127.0.0.1:18088

# 生产（配置依赖逐条比对，退出码 1 = 未就绪）
node gateway/check-access.js --prod --probe \
  --gw-env /etc/jingyuan-gateway/gw.env \
  --exam-env /opt/yj-exam/yj.env \
  --learn-env /etc/jingyuan-learning/learning.env \
  --train-env /etc/jingyuan-training/training.env
```

检查项：路由 ID/匹配/上游/默认拒绝、L2 路由的 `allowConsumers`、白名单 AppKey 是否登记、生成配置是否过期、6 把网关密钥是否齐备且互不复用、网关与三平台的 10 组密钥是否逐对一致、7 个模式开关、应用层白名单、网关健康、未登记拒绝、直连拒绝、两平台 `/admin/access`。

---

## 八、本地运行

```bash
# 只起网关（三个上游需另行启动）
node oss-run/gateway/dev-gateway.js

# 一键起三平台 + 网关
node oss-run/scripts/run-three-platform.js

# 三平台 + 网关端到端验收（36 项）
node oss-run/scripts/verify-three-platform.js
```

## 九、生产部署（APISIX）

```bash
# 1) 生成配置（在仓库内执行）
node oss-run/gateway/gen-apisix.js

# 2) 传到网关机 / 校验现有路由
scp oss-run/gateway/out/apisix.routes.json root@8.138.246.181:/opt/jingyuan-gateway/
ssh root@8.138.246.181
GW_ADMIN_KEY=*** node /opt/jingyuan-gateway/apply-apisix.js --check

# 3) 幂等下发（PUT，不删其它路由）
GW_ADMIN_KEY=*** node /opt/jingyuan-gateway/apply-apisix.js --apply

# 4) 若使用 standalone 模式，替换 apisix.yaml 后 reload
apisix reload
```

上线检查：

1. `/etc/jingyuan-gateway/secrets.json`（600）含三个 AppSecret 与三个平台内部签名密钥；
2. `curl http://8.138.246.181/__gw/health` 或任一平台健康检查返回 200；
3. 用线上地址跑 `verify-three-platform.js`（改 `V3_*` 端口/`GW_UPSTREAM_*` 指向线上）；
4. Admin 9180 只监听回环，安全组只放行 80/443。

## 十、安全红线

- `GW_ENV=prod` 时缺少任何密钥直接拒绝启动，禁止回落到 dev 默认值；
- 密钥只经 `secrets.json`（600）或 systemd EnvironmentFile 注入，禁止写进仓库、镜像、聊天工具；
- 网关不得暴露 Admin API；`/__gw/*` 端点生产应禁用或限制内网；
- 变更路由只改 `routes.json` 并重新生成/下发，禁止在 APISIX 控制台手工改后不回写。

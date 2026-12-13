# 警院智慧考试平台（exam）· 统一 API 网关接入说明

> 依据：《警院WeChat五平台_统一API网关部署报告》（2026-11-05）、`verify_gateway.py`（31 条验收）、
> 《考试平台_统一身份与网关接入说明 V1.0》§5.5 / §6.5 / §8.5。
> 网关：`http://8.138.246.181`（Apache APISIX 3.13.0）；考试平台 BFF：`8.134.60.240`。

---

## 〇、内部密钥管理（v1 · 2026-11-06）

六要素落地：**生成 / 存储 / 分发 / 轮换 / 访问控制 / 审计**，实现在 `yj-bff/secrets.js` + `rotate-key.js`。

| 要素 | 方案 |
| --- | --- |
| 生成 | `crypto.randomBytes(32)` → 64 位 hex（256-bit）；`rotate-key.js --rotate` 一键生成 |
| 存储 | 生产：`/opt/yj-exam/secrets.json`（**600**，属主 = 运行用户），BFF 经 `YJ_SECRETS_FILE` 加载；本机联调可用环境变量（会有迁移 WARN） |
| 分发 | 仅 scp / 运维手工拷贝；**严禁微信等聊天工具明文流转**（历史密钥经截图分发，建议首轮换周期更换） |
| 轮换 | `current + previous` 双密钥重叠，零中断：先换网关侧 → 再重启 BFF；重叠期建议 ≥24h，确认稳定后 `--clear-previous`。建议每 90 天例行轮换，密钥疑似泄露立即轮换 |
| 访问控制 | POSIX 强校验：密钥文件组/其他权限位非 0 直接**拒绝加载**（严格模式缺密钥则拒绝启动）；Windows 降级为 WARN |
| 审计 | 启动日志 `[SEC]` 行输出各密钥 sha256 指纹前 12 位 + 来源 + 权限状态；`/gateway/status` 同步暴露指纹；全链路无明文 |

BFF 密钥文件格式（`rotate-key.js --init` 自动生成，含 session 密钥）：

```json
{
  "gateway_sign": { "current": { "secret": "<64hex>", "since": "..." }, "previous": null },
  "l2_app": { "key": "jy-exam-svc", "secret": "<64hex>" },
  "session": "<64hex>"
}
```

常用命令：

```bash
node rotate-key.js --file /opt/yj-exam/secrets.json --status          # 查看指纹
node rotate-key.js --file /opt/yj-exam/secrets.json --rotate --yes    # 轮换（旧密钥入重叠期）
node rotate-key.js --file /opt/yj-exam/secrets.json --clear-previous --yes  # 结束重叠期
```

取值优先级：`YJ_SECRETS_FILE` → 环境变量（`YJ_GATEWAY_SIGN_SECRET` / `YJ_GATEWAY_APP_SECRET`）；会话密钥优先级 env `YJ_SESSION_SECRET` → 密钥文件 `session` → `data/.session-secret` 自动生成。

### 0.1 轮换零中断原理

网关侧与考试平台侧无法原子同步同一把密钥，因此验签端接受 `current` 与 `previous` 两把：轮换窗口内无论网关用新钥还是旧钥签名，BFF 都放行；网关切换完成且稳定后再终止旧钥。`verify-exam-gateway.js` 已覆盖该边界（新钥通过 / 旧钥重叠期通过 / 清除后旧钥拒绝 / 未知密钥拒绝）。

---

## 一、协议规范梳理（代码实现的依据）

### 1.1 路由基线（部署报告 §4，网关不重写路径）

| 路由 ID | 前缀 | 当前上游 | 鉴权 | 超时 / 体积 |
| --- | --- | --- | --- | --- |
| exam-internal | `/api/v1/exam/internal/*` | `127.0.0.1:8090`（桩） | L2 + 200 QPS/AppKey | M(10s) / 2 MB |
| exam-reports | `/api/v1/exam/reports/*` | 同上 | L1 + 2 QPS/用户 | XL(120s) / 8 MB |
| exam-api | `/api/v1/exam/*` | 同上 | L1 + 20 QPS/用户 + 熔断 | M(10s) / 2 MB |
| deny-api-unregistered | `/api/*` | 本机拒绝 | 403 / 40300 | — |

路径**原样透传**（不使用 `proxy-rewrite`），因此 BFF 里 `/api/v1/exam/*` 的路由可以直接接住。

### 1.2 入站：七个可信头 + `X-Internal-Sign`

网关插件 `jy-identity`（priority 1030）先剥离 8 个入站头，再注入 7 个可信头与签名：

```
X-User-Id / X-User-Role / X-Client-Id / X-Token-Exp /
X-Request-Id / X-Auth-Mode / X-Timestamp
X-Internal-Sign = hex(HMAC-SHA256(internalSignSecret, 上述 7 值按此顺序以 \n 连接))
```

* 字段缺失以**空串占位**，顺序固定；密钥是 exam 平台独立的 32 字节随机值，**与 L2 AppSecret 不复用**。
* 实测桩回显 `identity` 的七个字段（`user_id/user_role/client_id/token_exp/request_id/auth_mode/timestamp`）与该顺序一致。
* 业务侧必须校验签名 + `X-Timestamp` ±300 s；失败视为绕过网关直连（403 / `FORBIDDEN` / 审计码 40303）。
* `X-Auth-Mode`：`anonymous` / `user` / `service`；`X-User-Role` 只放统一角色，业务侧不二次翻译。
* 白名单为**精确路径**：`/api/v1/exam/health`、`/auth/login`、`/auth/oauth/callback`、`/auth/logout`，不得写成 `/auth/*`。

### 1.3 出站：L2 服务间签名（`jy-l2-sign`，priority 1013）

五个头：`X-App-Key` / `X-Timestamp` / `X-Nonce` / `X-Sign-Alg=HMAC-SHA256` / `X-Signature`。

规范化串（`verify_gateway.py::l2_headers` 的**七行**定义，本项目旧实现是四行，已修正）：

```
appKey \n timestamp \n nonce \n METHOD \n path \n canonicalQuery \n sha256hex(rawBody)
```

* `canonicalQuery` = `parse_qsl(keep_blank_values=True)` → 按 `(k, v)` 升序 → `urlencode(quote_plus)`；空值保留、空格变 `+`、`!'()*` 需百分号编码。
* `rawBody` 是**实际发送的原始字节**，GET 为空串；签名后绝不能重新 `JSON.stringify`。
* 时间窗 ±300 s；nonce 每次新生成、网关 Redis `SET NX EX 600` 去重；连接 1 s / 总 2 s、不重试。
* AppKey 为网关预置的 `jy-exam-svc`（旧值 `svc-exam` 已废弃）。

### 1.4 错误码双层

网关数字码**只进日志/审计**，业务对外只返回字符串码，且 HTTP 状态必须成对（禁止 `200 + FORBIDDEN`）：

`40101/40102 → AUTH_REQUIRED(401)`、`40103/40104 → AUTH_TOKEN_EXPIRED(401)`、
`40105/40106/40107/40108 → AUTH_REQUIRED(401)`、`40300/40301/40302/40303 → FORBIDDEN(403)`、
`41300 → PAYLOAD_TOO_LARGE(413)`、`42901 → RATE_LIMITED(429)`、
`50200/50301 → SERVICE_UNAVAILABLE(502/503)`。
`40300` 是网关保留码，业务侧不得占用。准入回源遇 5xx 必须返回 `pending`，不得误判为未学完。

---

## 二、代码改动

| 文件 | 改动 |
| --- | --- |
| `yj-bff/gateway-adapter.js` | **新增**。网关协议唯一事实源：七头解析与 `X-Internal-Sign` 验签、±300 s 时间窗、来源网段、L2 七行签名与 `quote_plus` 规范化、21 个数字码映射、桩兼容回显、配置自检。 |
| `yj-bff/server.js` | 引入适配层；`CONFIG.gateway` 扩展为 13 项（公网入口 / 严格模式 / 两把密钥 / 时间窗 / 可信网段 / L2 凭证 / 超时）；旧的 `signGatewayHeaders` + `gatewayAuth` 重写为委托；新增全局网关中间件 `verifyGateway()`，在契约路由分发前拦截所有 `/api/v1/exam/*`；`httpJson` 增加 `rawBodyOverride` 与总超时兜底；config.json 空串不再覆盖环境变量；新增 `YJ_DATA_DIR` 隔离数据目录；启动打印接入状态与醒目告警。 |
| `yj-bff/interop.js` | L2 签名、canonical query、错误码全部委托适配层；`callPlatform` 改为 `prepareL2 → 原样发送 rawBody → mapGatewayResponse`，补 `Idempotency-Key` 透传、无凭证拒绝外发、5xx 降级；平台注册表补 `workshop` / `plaza` 标准编码；新增 `/api/v1/exam/ping`、`/gateway/echo`、`/gateway/status` 三个联调端点（回显体与桩逐字段兼容）。 |
| `yj-bff/config.example.json` | `gateway` 段补齐全部配置项与密钥下发说明。 |

> 兼容边界：`/internal/*` 的平台密钥直连通道、既有事件链路、`training.js` 的 `hmac-sha256-v1` 出站签名均保持不变；
> 非 `/api/v1/exam/*` 路径不受网关中间件影响。

---

## 三、接入流程（四步）

> **前置**：考试平台 BFF 已部署在 `8.134.60.240`（nginx:80 → `127.0.0.1:8090`），
> 部署方式见 `oss-run/deploy/`。改完 BFF 代码后需重新发版并重启 `yj-exam`。

**① 取密钥（网关服务器 8.138.246.181，root）**

密钥文件 `/etc/jingyuan-gateway/secrets.json`（600）。需要其中两项：
`exam` 平台的内部签名密钥、`app_keys["jy-exam-svc"]["secret"]`。两把不同，禁止复用。

**② 配置考试平台 BFF（8.134.60.240）**

```bash
# 把网关 secrets.json 复制到本机后导入，生成 /opt/yj-exam/yj.env（权限 600）
node oss-run/gw-integration/import-gateway-secrets.js \
  --file ./secrets.json --env-out /opt/yj-exam/yj.env \
  --public-base http://8.138.246.181 --write

sudo systemctl restart yj-exam
sudo journalctl -u yj-exam -n 20 | grep '\[GW\]'   # 应见 strict=true / 两把密钥已配置
```

也可直接按 `gw.env.example` 手写环境变量。可选加固：`nginx-exam-upstream.conf`
（限制 `/api/v1/exam/` 只允许网关来源；启用后直连演示会失效，按 README 内注释取舍）。

**③ 切换网关 exam 上游（在网关服务器执行）**

```bash
python3 switch-exam-upstream.py --list                              # 看现状
python3 switch-exam-upstream.py --target 8.134.60.240:80 --dry-run  # 预演
python3 switch-exam-upstream.py --target 8.134.60.240:80            # 正式（自动备份）
python3 switch-exam-upstream.py --revert                            # 回滚到桩
```

脚本通过 Admin API（`127.0.0.1:9180`）对 `exam-internal / exam-reports / exam-api`
做幂等 GET→PUT，不改 `routes.py` 文本；原路由备份在 `/root/gw-deploy/configs/backup/`。
切换前务必确认两机安全组互通，且 BFF 已完成第 ② 步，否则 C5 会因验签失败挂掉。

**④ 复验**

```bash
cd oss-run/gw-integration
python3 verify_gateway.py                                  # 原版 31 条（需先填 configs/secrets.json）
node verify-exam-gateway.js --all --secrets ./configs/secrets.json
```

---

## 四、交付文件

| 文件 | 用途 |
| --- | --- |
| `gateway-adapter.js`（在 `yj-bff/`） | 协议实现 |
| `verify-exam-gateway.js` | 57 条验收：离线算法 / 本地 BFF / 出站 mock / 公网联调 |
| `verify_gateway.py` | 网关方原版 31 条端到端验收（原样保留） |
| `import-gateway-secrets.js` | 从网关 secrets.json 生成 `yj.env` / `config.json`，不打印密钥明文 |
| `switch-exam-upstream.py` | 切换 / 回滚 exam 上游，带备份与回读校验 |
| `gw.env.example` | systemd EnvironmentFile 模板 |
| `nginx-exam-upstream.conf` | 考试平台侧可选来源加固 |
| `configs/secrets.json.example` | 密钥文件结构模板 |
| `网关部署报告.md` | 依据文档副本 |

---

## 五、验收结果（本机实测，2026-11-06）

```
node verify-exam-gateway.js --all
→ 57/57 通过（1 条跳过：需要真实 AppSecret 的 L2 正向用例）
```

| 组 | 覆盖 | 结果 |
| --- | --- | --- |
| A 离线算法 | 5 组边界用例（重复键 / 空值 / 中文 / `!'()*` / `+` 与 `%20`）与 Python 参考**逐字节一致** | 6/6 |
| B 入站协议 | 七字段顺序、正确签名、篡改身份、缺签名、时间超窗、来源网段、密钥缺失、伪造头不传递、错误码成对 | 16/16 |
| C 本地真实 BFF | 严格模式下注入七头 → `sign_valid=true`，篡改/缺签名/超窗均 403，`X-Request-Id` 回传，状态端点不泄露密钥 | 10/10 |
| E 出站 mock 网关 | L2 验签通过、五头 + `X-App-Code`/`X-Request-Id`、query 排序、rawBody 一致、nonce 唯一、50200 映射、未配置零外发、回源 5xx → pending | 10/10 |
| D 公网联调 | 首页/站名、L1 缺令牌 40101、登录取令牌、exam 七头注入与上游验签、防伪剥离、无效令牌 40104、默认拒绝 40300、2 MB→413、管理面 403、L2 负向 40105/40106/40108、60 QPS 限流 | 17/17 |

**判断接入成功的三个硬指标**：

1. `journalctl -u yj-exam | grep '\[GW\]'` 显示 `strict=true` 且两把密钥「已配置」，无 WARNING。
2. `GET /api/v1/exam/gateway/status` 返回 `strict:true / signSecretConfigured:true / l2AppSecretConfigured:true`，响应里不含密钥明文。
3. 带网关有效令牌访问 `/api/v1/exam/ping` 返回 `platform=exam`、`sign_valid=true`、
   `identity.auth_mode=user`、`identity.user_id` 非空；`python3 verify_gateway.py` 31/31 全绿。

---

## 六、当前边界与遗留（需外部配合）

1. **真实密钥尚未下发**：本机没有网关服务器 `/etc/jingyuan-gateway/secrets.json` 的读取权限，
   因此无法启用生产验签，也无法执行 L2 正向用例（D15/D16）。完成第 ① ② 步后这两条会自动通过。
2. **网关 exam 上游仍是桩服务**：`switch-exam-upstream.py` 需要在网关服务器上执行，
   本机无该服务器凭据，未擅自改动线上路由。当前在线验收的 D4/D5 命中桩，
   D11~D14 已证明 L2 请求格式被真实网关正确解析（40105/40106/40108 分码准确）。
3. 部署报告遗留 #2（无 HTTPS/域名）、#3（标准 OAuth 端点缺失）、#6（scope/角色校验简化）
   属网关与身份中心侧，不在本次 BFF 改造范围。
4. 本机默认 `YJ_GATEWAY_VERIFY_SIGN=0`（宽松模式）以保证演示可用；
   **测试/生产必须显式置 1**，启动日志会打印醒目告警。

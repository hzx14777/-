# 警院统一登录平台（jingyuan-sso）

五个业务系统（论坛 / 自学 / 考试 / 实训 / 广场）统一登录：一个门户、一个身份、一套票据。
身份唯一来源是**警院论坛账号**，返回的 `uid` 就是论坛原有 `uid`——不生成任何平台侧标识、不保存口令。

- 监听：`127.0.0.1:9100`（外部只能经统一 API 网关 `/sso/*`）
- 运行用户：`jysso`（nologin），systemd `jingyuan-sso`
- 数据：`/opt/jingyuan-sso/sso.db`（会话 / 票据 / 审计哈希链）
- 配置：`/etc/jingyuan-sso/config.json`（0600）

---

## 一、目录

```
sso-platform/
├── sso_service.py         平台主服务（门户/会话/票据/审计/限流）
├── identity_adapter.py    与统一账号服务 jingyuan-identity 的适配层
├── sso_client.py          平台侧接入 SDK（登录/核销/自省 + CLI）
├── gw_sso_route.py        网关路由注册（幂等，--status/--remove）
├── deploy_sso.py          一键部署/回滚（本机执行，paramiko 推送）
├── verify_sso.py          端到端验收（37 项，按 R1–R12 组织）
├── etc/config.example.json  配置模板（密钥 __INJECT__ 占位）
├── etc/jingyuan-sso.service systemd 单元
├── docs/                  方案、架构、接口、接入四份文档
└── test/                  本机联调桩（identity_stub.py + config.test.json）
```

---

## 二、部署

### 2.1 本机一键（推荐）

```bash
cd oss-run/sso-platform
export YJ_HOST=8.138.246.181 YJ_USER=root YJ_PASS='<root口令>'
python deploy_sso.py --check     # 只体检，不改服务器
python deploy_sso.py             # 部署（幂等，可重复执行）
```

部署脚本会依次：体检 → 备份到 `/opt/backups/sso-<时间戳>/` → 建 `jysso` 用户与目录 →
上传服务文件 → 从 `/etc/jingyuan-gateway/secrets.json` 生成 `config.json`（0600）→
安装并启动 systemd 单元 → 注册 `/sso/*` 路由 → 回环与公网自检。

### 2.2 服务器手工

```bash
# 1) 文件
install -d -o jysso -g jysso /opt/jingyuan-sso /opt/jingyuan-sso/logs /etc/jingyuan-sso
cp sso_service.py identity_adapter.py sso_client.py verify_sso.py gw_sso_route.py /opt/jingyuan-sso/
chown -R jysso:jysso /opt/jingyuan-sso

# 2) 配置（按 etc/config.example.json 填密钥，务必 0600）
install -m 600 -o jysso -g jysso config.json /etc/jingyuan-sso/config.json

# 3) 单元
cp etc/jingyuan-sso.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now jingyuan-sso

# 4) 路由
python3 /opt/jingyuan-sso/gw_sso_route.py
```

---

## 三、日常运维

```bash
systemctl status jingyuan-sso
journalctl -u jingyuan-sso -f              # 结构化日志（含拒绝原因）
curl -s http://127.0.0.1:9100/sso/healthz  # UP + 审计链状态
python3 /opt/jingyuan-sso/gw_sso_route.py --status
```

验收（在服务器本机或任一台能访问网关的机器）：

```bash
SSO_PASS='<演示口令>' python3 verify_sso.py --base http://8.138.246.181/sso --expect-uid 1
```

管理员视图（先以 role=admin 的账号登录，再带 Cookie 访问）：

```
GET /sso/api/audit?limit=100   # 审计明细 + 链校验
GET /sso/api/stats             # 活跃会话/票据/审计统计
```

### 备份

```bash
# sso.db 建议每日备份（会话可丢，审计不建议丢）
mkdir -p /opt/backups/sso-db && cp -a /opt/jingyuan-sso/sso.db /opt/backups/sso-db/sso-$(date +%F).db
```

可加 `/etc/cron.d/sso-backup`：`10 2 * * * root cp -a /opt/jingyuan-sso/sso.db /opt/backups/sso-db/sso-$(date +\%F).db`

---

## 四、回滚

```bash
export YJ_PASS='<root口令>'
python deploy_sso.py --rollback          # 停服 + 摘路由，数据保留
# 或服务器本机：
python3 /opt/jingyuan-sso/gw_sso_route.py --remove
systemctl disable --now jingyuan-sso
```

回滚**不删** `/opt/jingyuan-sso`（`sso.db` 内含会话与审计），不改论坛、不改 identity、不动既有 20 条路由。

---

## 五、配置说明（`/etc/jingyuan-sso/config.json`）

| 键 | 说明 |
|---|---|
| `listen_host` / `listen_port` | 固定 `127.0.0.1` / `9100` |
| `public_base` | 对外地址，含 `/sso` 前缀，用于拼跳转链接 |
| `session_ttl` | 会话有效期（秒），滑动续期，默认 28800 |
| `ticket_ttl` | 票据有效期（秒），默认 60 |
| `cookie_name` / `cookie_secure` | 默认 `jy_sso_sid` / `false`（上 HTTPS 后改 `true`） |
| `identity.base` | 统一账号服务地址，默认 `http://127.0.0.1:9099` |
| `identity.app_key` / `app_secret` | 调 identity 用的 AppKey（默认复用 `jy-exam-svc`） |
| `identity.internal_secret` | 论坛内部签名密钥，用于七头内部签名兜底 |
| `identity.strategy` | 留空=自动（official-module → official-cli → direct-l2 → direct-internal），成功后固化 |
| `l2.app_keys` | 各平台 AppSecret，用于校验 `/svc/*` 的 L2 签名 |
| `allowed_app_keys` | 允许调用 `/svc/*` 的 AppKey 白名单 |
| `platforms` | 五平台：`name`/`desc`/`entry`/`callback`/`enabled` |
| `login_max_fail` / `login_fail_window` | 登录失败限流阈值与窗口 |

改配置后 `systemctl restart jingyuan-sso` 生效；改 `platforms.callback` 无需改代码。

---

## 六、本机联调（不碰服务器）

```bash
python test/identity_stub.py &                                  # 9099 身份桩
JY_SSO_CONFIG=test/config.test.json python sso_service.py &     # 9101 登录平台
SSO_EXPECT_UID=1 python verify_sso.py                           # 37 项验收
```

桩账号：`admin/12345678`（uid 1）、`zhangtongxue/99999999`（uid 4）、`litongxue/88888888`（uid 5）。

---

## 七、排错速查

| 现象 | 先看什么 |
|---|---|
| 502 `identity_unreachable` | `systemctl status jingyuan-identity jingyuan-wechat`；`journalctl -u jingyuan-sso` 里 identity 策略日志 |
| 403 `l2_signature_mismatch` | 签名 path 是否用公网路径、body 是否原样发送、时间是否同步 |
| 429 | 同 IP 失败次数超阈值，等窗口过期或查 `sso_login_fail` |
| 门户 404 | 路由没注册：`gw_sso_route.py --status` |
| 审计链 broken | `/api/audit` 返回 `chain_ok=false` 与断点 id，按 id 段排查（不要直接改库） |
| 服务起不来 | `journalctl -u jingyuan-sso -n 50`；多为 config.json 权限或 JSON 语法 |

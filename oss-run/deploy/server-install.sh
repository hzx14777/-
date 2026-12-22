#!/usr/bin/env bash
# ============================================================
#  服务器执行（root）：安装运行时 + 部署 + systemd 守护 + 自检
#  用法:
#    bash server-install.sh /tmp/yj-exam-xxx.tar.gz
#  可选环境变量:
#    YJ_PORT=8090            服务监听端口（默认 8090）
#    NODE_VERSION=v20.19.1   需要自动安装的 Node 版本
#  幂等: 重复执行 = 升级发布，会自动备份现有 db.json 并保留
# ============================================================
set -euo pipefail

PKG="${1:-}"
APP=/opt/yj-exam
RUN_USER=yj
PORT="${YJ_PORT:-8090}"
NODE_VERSION="${NODE_VERSION:-v20.19.1}"
NODE_MIN_MAJOR=18

log()  { printf '\033[36m[%s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '\033[33m[WARN]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[ERR]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "请用 root 执行"
[ -n "$PKG" ] || die "用法: bash server-install.sh <包路径>"
[ -f "$PKG" ] || die "找不到安装包: $PKG"

# ---------------- 1. Node 运行时 ----------------
node_major() {
  if command -v node >/dev/null 2>&1; then
    node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
  else
    echo 0
  fi
}

install_node() {
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) arch=x64 ;;
  esac
  name="node-${NODE_VERSION}-linux-${arch}"
  for base in \
    "https://mirrors.aliyun.com/nodejs-release/${NODE_VERSION}" \
    "https://mirrors.huaweicloud.com/nodejs/${NODE_VERSION}" \
    "https://nodejs.org/dist/${NODE_VERSION}" ; do
    log "尝试下载 ${base}/${name}.tar.xz"
    if curl -fL --connect-timeout 8 --max-time 300 "${base}/${name}.tar.xz" -o /tmp/node.tar.xz; then
      break
    fi
    rm -f /tmp/node.tar.xz
  done
  [ -s /tmp/node.tar.xz ] || die "Node 下载失败，请手动安装 Node ${NODE_MIN_MAJOR}+ 后重跑"

  tar -xJf /tmp/node.tar.xz -C /usr/local
  ln -sfn "/usr/local/${name}" /usr/local/node
  ln -sf /usr/local/node/bin/node /usr/local/bin/node
  ln -sf /usr/local/node/bin/npm  /usr/local/bin/npm
  ln -sf /usr/local/node/bin/npx  /usr/local/bin/npx
  rm -f /tmp/node.tar.xz
  hash -r
}

if [ "$(node_major)" -lt "$NODE_MIN_MAJOR" ]; then
  log "未检测到 Node ${NODE_MIN_MAJOR}+，安装官方二进制 ${NODE_VERSION}"
  install_node
fi
NODE_BIN="$(command -v node)"
log "Node: $($NODE_BIN -v)  ($NODE_BIN)"

# ---------------- 2. 运行用户 ----------------
if ! id "$RUN_USER" >/dev/null 2>&1; then
  log "创建系统用户 $RUN_USER"
  useradd -r -s /sbin/nologin -M "$RUN_USER"
fi

# ---------------- 3. 解包与数据保护 ----------------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
tar xzf "$PKG" -C "$TMP"
[ -f "$TMP/yj-exam/yj-bff/server.js" ] || die "包结构异常：缺少 yj-exam/yj-bff/server.js"

mkdir -p "$APP/backup" "$APP/run-logs"

if [ -f "$APP/yj-bff/data/db.json" ]; then
  B="$APP/backup/db.json.$(date +%Y%m%d-%H%M%S)"
  cp "$APP/yj-bff/data/db.json" "$B"
  log "已备份线上数据 -> $B"
  cp "$B" "$TMP/yj-exam/yj-bff/data/db.json"
  log "本次发布沿用线上数据（不被安装包覆盖）"
fi

# 保留线上运行期文件：这些都不在发布包里，但删掉会引发事故
#   data/*            会话密钥 .session-secret（删了全员掉线）、db.json 自备份、其他运行期状态
#   config/           预置凭据 quick-login.json 等（含口令哈希，属敏感配置）
#   config.json       单文件配置（历史形态）
# 原则：发布包只带代码，线上数据与配置一律"线上优先"
if [ -d "$APP/yj-bff/data" ]; then
  mkdir -p "$TMP/yj-exam/yj-bff/data"
  for f in "$APP"/yj-bff/data/* "$APP"/yj-bff/data/.[!.]*; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    [ "$b" = "db.json" ] && continue          # db.json 已在上面按"线上优先"单独处理
    cp -a "$f" "$TMP/yj-exam/yj-bff/data/$b"
  done
  log "保留线上 data/ 运行期文件（会话密钥等）"
fi

if [ -d "$APP/yj-bff/config" ]; then
  # 注意：发布包现在会带一个空的 config/ 目录（只带目录结构，不带 quick-login.json）。
  # 若沿用 `cp -a src dst`，dst 已存在时会把 src 放进 dst 里，变成 config/config/，线上配置随之失效。
  # 因此统一改用「先建目录、再拷内容」的写法。
  mkdir -p "$TMP/yj-exam/yj-bff/config"
  for f in "$APP"/yj-bff/config/* "$APP"/yj-bff/config/.[!.]*; do
    [ -e "$f" ] || continue
    cp -a "$f" "$TMP/yj-exam/yj-bff/config/$(basename "$f")"
  done
  log "保留线上 config/ 目录（预置凭据等敏感配置）"
fi

if [ -f "$APP/yj-bff/config.json" ] && [ ! -f "$TMP/yj-exam/yj-bff/config.json" ]; then
  cp "$APP/yj-bff/config.json" "$TMP/yj-exam/yj-bff/config.json"
  log "保留既有 config.json"
fi

# ---------------- 3.5 发版前代码回滚快照 ----------------
# 保留「升级前那一版」的完整目录（含当时的 db.json / config / .session-secret），
# 出问题时可一条 tar 命令整体覆盖回去；只保留最近 5 份，避免占满磁盘。
if [ -f "$APP/yj-bff/server.js" ]; then
  mkdir -p "$APP/rollback"
  SNAP="$APP/rollback/code-$(date +%Y%m%d-%H%M).tar.gz"
  if tar czf "$SNAP" -C "$APP" yj-bff exam-front-react 2>/dev/null && [ -s "$SNAP" ]; then
    log "已生成代码回滚快照 -> $SNAP ($(du -h "$SNAP" | cut -f1))"
    ls -1t "$APP"/rollback/code-*.tar.gz 2>/dev/null | tail -n +6 | xargs -r rm -f
  else
    warn "回滚快照生成失败（不阻断发布，请人工确认磁盘空间）"
  fi
fi

log "替换代码目录"
rm -rf "$APP/yj-bff" "$APP/exam-front-react"
cp -r "$TMP/yj-exam/yj-bff" "$APP/yj-bff"
cp -r "$TMP/yj-exam/exam-front-react" "$APP/exam-front-react"

# ---------------- 4. 环境文件 ----------------
if [ -f "$APP/yj.env" ]; then
  log "保留既有 $APP/yj.env"
else
  cat > "$APP/yj.env" <<EOF
# 警院智慧考试平台 · 运行时配置（systemd EnvironmentFile）
YJ_PORT=$PORT
YJ_HOST=0.0.0.0
# 接入真实统一认证时改为 real 并填写下列三项
#YJ_SSO_MODE=real
#YJ_SSO_BASE_URL=https://sso.example.edu.cn
#YJ_SSO_CLIENT_ID=
#YJ_SSO_CLIENT_SECRET=
# 账号口令加固（2026-12-19）：首次部署/升级前执行 node scripts/harden-credentials.js 为所有账号写入独立 scrypt 口令哈希
# 无哈希历史账号的演示口令回退默认关闭；仅非生产联调可显式开启（须同时配置强随机 YJ_MOCK_PASSWORD）
#YJ_ALLOW_LEGACY_DEMO_LOGIN=1
#YJ_MOCK_PASSWORD=
# 内置 mock 认证中心默认仅用于联调；生产建议切 real，若确需保留请显式确认
#YJ_ALLOW_MOCK_IDP=1
# 五平台网关公网入口：跨子系统出站调用一律经网关转发。
# 未配置时 interop 拒绝外发并返回 GATEWAY_UNCONFIGURED（演示环境安全默认）
#YJ_GATEWAY_PUBLIC_BASE=http://gateway.example.edu.cn
# 网关入站 L2 验签（密钥与网关侧一致；真实联调时置 1）
#YJ_GATEWAY_PLATFORM_CODE=exam
#YJ_GATEWAY_VERIFY_SIGN=1
#YJ_GATEWAY_SIGN_SECRET=
# 出站 L2 签名凭证（callPlatform 用；缺省走平台密钥回退）
#YJ_LEARNING_APP_KEY=svc-exam
#YJ_LEARNING_APP_SECRET=
#YJ_LEARNING_TIMEOUT_MS=2000
#YJ_LEARNING_CACHE_TTL_MS=60000
# 服务间 internal 路由允许的客户端 AppKey 白名单（逗号分隔）
#YJ_INTERNAL_ALLOWED_CLIENTS=
# 会话签名密钥：未设则使用代码内置默认值，公网部署强烈建议设随机值
#YJ_SESSION_SECRET=
# 实训平台对接（预留）：填齐 enabled/baseUrl/signSecret 后重启即开始投递成绩
#YJ_TRAINING_ENABLED=1
#YJ_TRAINING_BASE_URL=
#YJ_TRAINING_SCORE_PUSH_PATH=/api/v1/integration/exam/scores/push
#YJ_TRAINING_SIGN_SCHEME=hmac-sha256-v1
#YJ_TRAINING_SIGN_SECRET=
#YJ_TRAINING_APP_KEY=
#YJ_TRAINING_ALLOWED_CLIENTS=
# 统一登录对外基址：跨机/经网关部署必填，否则 authorizeUrl 按请求 Host 推导，可能指到内网或对端域名
#YJ_SSO_PUBLIC_BASE=http://8.134.60.240
# ===== 三平台对接（自学 → 考试 → 实训，契约 three-platform/1.0）=====
# 学习进度闸门：为 1 时详情页/开考实时回源自学平台，未达标不放行；为 0 则完全不介入
#YJ_THREE_ENABLED=1
#YJ_THREE_SIGN_MODE=auto
#YJ_THREE_LEARNING_BASE=http://learning.example.edu.cn
#YJ_THREE_LEARNING_SECRET=
#YJ_THREE_LOCAL_THRESHOLD=80
#YJ_THREE_COURSE_MAP=c_py:2,c_dp:3
# 学员「前往自学平台」跳转地址（详情页学习进度区），留空则不显示
#YJ_LEARNING_HOME_URL=http://learning.example.edu.cn
EOF
  log "生成 $APP/yj.env"
fi
chmod 600 "$APP/yj.env"
chown -R "$RUN_USER:$RUN_USER" "$APP"
chmod 755 "$APP" "$APP/yj-bff" "$APP/yj-bff/data"

# ---------------- 4.5 登录可用性：预置凭据（断点 1） ----------------
# 现场症状：认证中心授权入口 404 + quick/google 全关，接口全 200 却没有任何可点的登录路径。
# 新版已内置绝对地址的 /sso/oauth/authorize；这里再保证「至少有一种免输入登录方式」，
# 否则公网部署一旦账号口令失传就等于全员锁死。
#   YJ_QUICK_LOGIN_BIND=<账号>  首次部署时把该账号当前口令哈希绑成预置凭据（幂等：已存在则跳过）
QUICK_CFG="$APP/yj-bff/config/quick-login.json"
if [ ! -f "$QUICK_CFG" ]; then
  if [ -n "${YJ_QUICK_LOGIN_BIND:-}" ] && [ -f "$APP/yj-bff/scripts/quick-login.js" ]; then
    log "绑定预置凭据账号 ${YJ_QUICK_LOGIN_BIND}"
    mkdir -p "$APP/yj-bff/config"
    if command -v runuser >/dev/null 2>&1; then
      ( cd "$APP/yj-bff" && runuser -u "$RUN_USER" -- env HOME=/tmp "$NODE_BIN" scripts/quick-login.js bind --account "${YJ_QUICK_LOGIN_BIND}" ) \
        || warn "预置凭据绑定失败，可稍后在 $APP/yj-bff 手工执行：node scripts/quick-login.js bind --account ${YJ_QUICK_LOGIN_BIND}"
    else
      ( cd "$APP/yj-bff" && "$NODE_BIN" scripts/quick-login.js bind --account "${YJ_QUICK_LOGIN_BIND}" ) \
        || warn "预置凭据绑定失败，可稍后手工执行 scripts/quick-login.js bind"
    fi
    [ -f "$QUICK_CFG" ] && chown "$RUN_USER:$RUN_USER" "$QUICK_CFG" && chmod 600 "$QUICK_CFG"
  else
    warn "未绑定预置凭据：登录只能走认证中心手工口令。若线上账号口令未知，执行："
    warn "  cd $APP/yj-bff && node scripts/quick-login.js bind --account <账号>"
    warn "  或重跑安装：YJ_QUICK_LOGIN_BIND=<账号> bash /tmp/server-install.sh <包>"
  fi
fi

# ---------------- 5. systemd ----------------
CAP=""
if [ "$PORT" -lt 1024 ]; then
  CAP="AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
"
fi

cat > /etc/systemd/system/yj-exam.service <<EOF
[Unit]
Description=YJ Exam Platform (yj-bff + static front)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$APP/yj-bff
EnvironmentFile=$APP/yj.env
ExecStart=$NODE_BIN $APP/yj-bff/server.js
Restart=always
RestartSec=3
LimitNOFILE=65535
${CAP}SyslogIdentifier=yj-exam

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable yj-exam >/dev/null 2>&1
systemctl restart yj-exam
log "systemd 服务 yj-exam 已启动并设为开机自启"

# ---------------- 6. 自检 ----------------
probe() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/v1/health" >/dev/null 2>&1
  else
    "$NODE_BIN" -e "require('http').get('http://127.0.0.1:${PORT}/api/v1/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))" >/dev/null 2>&1
  fi
}

ok=0
for _ in $(seq 1 30); do
  if probe; then ok=1; break; fi
  sleep 1
done

echo
if [ "$ok" = "1" ]; then
  log "健康检查通过 ✅"
  curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/v1/health" 2>/dev/null || true
  echo
  log "监听情况:"
  ss -lntp | grep -E ":${PORT}\b" || true
  log "页面入口: $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/yj/login") -> /yj/login"
  log "网关契约健康检查: $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/api/v1/exam/health") -> /api/v1/exam/health"
else
  warn "健康检查失败，最近日志："
  journalctl -u yj-exam -n 40 --no-pager || true
  echo "---- run-logs/service.log ----"
  tail -n 30 "$APP/run-logs/service.log" 2>/dev/null || true
  die "部署未通过自检"
fi

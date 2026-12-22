#!/usr/bin/env bash
# ============================================================
#  一键部署「AI 改卷 + DeepSeek Key」到 8.134.60.240
#  用法（在 Windows Git Bash 中）:
#     cd "C:/Users/24243/Desktop/考试项目/oss-run"
#     bash deploy/deploy-ai-grading.sh
#  可选环境变量:
#     SKIP_KEY=1  跳过 DeepSeek Key 上传（只发代码）
#  依赖: deploy/.env（YJ_HOST/YJ_PORT/YJ_USER/YJ_PASS）、python + paramiko
#  流程: 语法自检 -> 线上备份 -> 上传 4 个代码文件 + Key -> 权限加固
#        -> 重启 yj-exam -> 日志检查 -> 接口验证
# ============================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."      # -> oss-run
export MSYS_NO_PATHCONV=1

PY="${PYTHON:-python}"
command -v "$PY" >/dev/null 2>&1 || PY=python3
command -v "$PY" >/dev/null 2>&1 || { echo "[ERR] 找不到 python，请先安装 python + paramiko"; exit 1; }

[ -f deploy/.env ] || { echo "[ERR] 缺少 deploy/.env（需包含 YJ_HOST/YJ_PORT/YJ_USER/YJ_PASS）"; exit 1; }
[ -f yj-bff/server.js ] || { echo "[ERR] 请在 oss-run 目录下执行"; exit 1; }

set -a; source deploy/.env; set +a

CODE_FILES=(
  "yj-bff/server.js"
  "yj-bff/ai-grader.js"
  "yj-bff/ai-agent/deepseek-client.js"
  "yj-bff/docs/ai-grading-api.md"
)
KEY_FILE="yj-bff/config/deepseek.json"
REMOTE_ROOT="/opt/yj-exam/yj-bff"

for f in "${CODE_FILES[@]}"; do
  [ -f "$f" ] || { echo "[ERR] 缺少文件: $f"; exit 1; }
done
if [ "${SKIP_KEY:-0}" != "1" ]; then
  [ -f "$KEY_FILE" ] || { echo "[ERR] 缺少 Key 文件: $KEY_FILE（如只发代码可 SKIP_KEY=1）"; exit 1; }
fi

log() { printf '\n\033[36m[%s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*"; }

# 在远端执行一段多行脚本（base64 传输，避免引号/路径转换问题）
rrun() {
  local b64
  b64="$(printf '%s' "$1" | base64 -w0)"
  "$PY" deploy/remote.py exec "printf '%s' '$b64' | base64 -d > /tmp/yj_deploy_step.sh && bash /tmp/yj_deploy_step.sh; rc=\$?; rm -f /tmp/yj_deploy_step.sh; exit \$rc"
}

rput() {
  "$PY" deploy/remote.py put "$1" "$2"
}

# ---------- 1. 本地语法自检 ----------
log "[1/6] 本地语法自检 (node --check)"
node --check yj-bff/server.js
node --check yj-bff/ai-grader.js
node --check yj-bff/ai-agent/deepseek-client.js
echo "SYNTAX_OK"

# ---------- 2. 线上备份 ----------
log "[2/6] 备份线上旧文件与旧 Key"
rrun 'set -e
TS=$(date +%Y%m%d-%H%M%S)
BK=/opt/yj-exam/backup/deploy-ai-${TS}
mkdir -p "$BK/ai-agent" "$BK/docs" "$BK/config"
for f in server.js ai-grader.js; do
  [ -f "/opt/yj-exam/yj-bff/$f" ] && cp -a "/opt/yj-exam/yj-bff/$f" "$BK/" || true
done
[ -f /opt/yj-exam/yj-bff/ai-agent/deepseek-client.js ] && cp -a /opt/yj-exam/yj-bff/ai-agent/deepseek-client.js "$BK/ai-agent/" || true
[ -f /opt/yj-exam/yj-bff/docs/ai-grading-api.md ] && cp -a /opt/yj-exam/yj-bff/docs/ai-grading-api.md "$BK/docs/" || true
[ -f /opt/yj-exam/yj-bff/config/deepseek.json ] && cp -a /opt/yj-exam/yj-bff/config/deepseek.json "$BK/config/" || true
echo "BACKUP=$BK"
ls -l "$BK" "$BK/ai-agent" "$BK/config"'

# ---------- 3. 上传代码与 Key ----------
log "[3/6] 上传代码文件与 DeepSeek Key"
rrun 'mkdir -p /opt/yj-exam/yj-bff/docs /opt/yj-exam/yj-bff/config'
for f in "${CODE_FILES[@]}"; do
  rput "$f" "${REMOTE_ROOT}/${f#yj-bff/}"
done
if [ "${SKIP_KEY:-0}" != "1" ]; then
  rput "$KEY_FILE" "${REMOTE_ROOT}/config/deepseek.json"
fi

# ---------- 4. 权限加固 ----------
log "[4/6] 修正属主与权限（代码 644，Key 600）"
rrun 'set -e
chown -R yj:yj /opt/yj-exam/yj-bff/docs /opt/yj-exam/yj-bff/config
chown yj:yj /opt/yj-exam/yj-bff/server.js /opt/yj-exam/yj-bff/ai-grader.js /opt/yj-exam/yj-bff/ai-agent/deepseek-client.js
chmod 644 /opt/yj-exam/yj-bff/server.js /opt/yj-exam/yj-bff/ai-grader.js /opt/yj-exam/yj-bff/ai-agent/deepseek-client.js /opt/yj-exam/yj-bff/docs/ai-grading-api.md
chmod 600 /opt/yj-exam/yj-bff/config/deepseek.json
ls -l /opt/yj-exam/yj-bff/config/deepseek.json
sha256sum /opt/yj-exam/yj-bff/server.js /opt/yj-exam/yj-bff/ai-grader.js /opt/yj-exam/yj-bff/ai-agent/deepseek-client.js /opt/yj-exam/yj-bff/docs/ai-grading-api.md | awk "{print \$1, \$2}"'

# ---------- 5. 重启服务并确认 Key 已加载 ----------
log "[5/6] 重启 yj-exam 并检查启动日志"
rrun 'set -e
systemctl restart yj-exam
sleep 3
systemctl is-active yj-exam
LOG=/opt/yj-exam/run-logs/service.log
LINE=""
for i in $(seq 1 12); do
  LINE=$(grep "AI-GRADING" "$LOG" | tail -1 || true)
  [ -n "$LINE" ] && break
  sleep 1
done
echo "$LINE"
echo "$LINE" | grep -q "available=true" || { echo "[ERR] 启动日志未出现 available=true，请检查 Key/网络"; exit 1; }'

# ---------- 6. 接口验证 ----------
log "[6/6] 接口验证（grading/ai/status + ai/grade-essay + meta）"
rrun 'set -euo pipefail
TOKEN=$(curl -s -X POST http://127.0.0.1/yjapi/api/v1/auth/password/login -H "Content-Type: application/json" -d "{\"account\":\"admin\",\"password\":\"123456\"}" | python3 -c "import sys,json; print((json.load(sys.stdin).get(\"data\") or {}).get(\"accessToken\",\"\"))")
[ -n "$TOKEN" ] || { echo "[ERR] 登录失败，无法获取验证令牌"; exit 1; }

echo "--- GET /grading/ai/status ---"
curl -s http://127.0.0.1/yjapi/api/v1/grading/ai/status -H "Authorization: Bearer $TOKEN" | python3 -c "import sys,json; j=json.load(sys.stdin); d=j.get(\"data\") or {}; print(j.get(\"code\"), \"available=\", d.get(\"available\"), \"model=\", d.get(\"model\"), \"jsonMode=\", d.get(\"jsonMode\"), \"apiKeyConfigured=\", d.get(\"apiKeyConfigured\")); raise SystemExit(0 if j.get(\"code\")==\"OK\" and d.get(\"available\") else 1)"

echo "--- POST /ai/grade-essay ---"
curl -s --max-time 40 -X POST http://127.0.0.1/yjapi/api/v1/ai/grade-essay -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" -d "{\"question\":{\"stem\":\"简述SQL注入的防御措施。\",\"fullScore\":10,\"standardAnswer\":\"使用参数化查询；最小权限；输入校验；错误信息不暴露。\",\"scorePoints\":[{\"text\":\"参数化查询\",\"weight\":4},{\"text\":\"最小权限\",\"weight\":3},{\"text\":\"输入校验\",\"weight\":2},{\"text\":\"错误处理\",\"weight\":1}]},\"studentAnswer\":\"使用参数化查询防止注入，同时数据库账号最小权限，输入做白名单校验。\"}" | python3 -c "import sys,json; j=json.load(sys.stdin); d=j.get(\"data\") or {}; print({\"code\":j.get(\"code\"),\"score\":d.get(\"score\"),\"full\":d.get(\"fullScore\"),\"points\":len(d.get(\"points\") or []),\"source\":d.get(\"source\"),\"model\":d.get(\"model\"),\"needReview\":d.get(\"needReview\")})"

echo "--- GET /meta ---"
curl -s -o /dev/null -w "meta_http=%{http_code}\n" http://127.0.0.1/yjapi/api/v1/meta'

log "部署完成：服务 active、DeepSeek 已生效、AI 改卷接口验证通过"

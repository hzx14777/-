#!/usr/bin/env bash
# ============================================================
#  本机执行：构建前端 + 打包发布物
#  用法:
#    bash pack.sh                  # 构建并带上当前 data/db.json
#    WITH_DATA=0 bash pack.sh      # 不带数据（服务器首次启动生成种子数据）
#    SKIP_BUILD=1 bash pack.sh     # 复用现有 dist，不重新构建
#  产物: deploy/out/yj-exam-<时间戳>.tar.gz
# ============================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # -> oss-run
OUT="${ROOT}/deploy/out"
STAMP="$(date +%Y%m%d-%H%M%S)"
PKG="${OUT}/yj-exam-${STAMP}.tar.gz"

die() { printf '\033[31m[ERR]\033[0m %s\n' "$*" >&2; exit 1; }
log() { printf '\033[36m[%s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*"; }

[ -f "${ROOT}/yj-bff/server.js" ] || die "找不到 yj-bff/server.js，确认脚本在 oss-run/deploy 下"

# ---------- 1. 前端构建 ----------
if [ "${SKIP_BUILD:-0}" != "1" ]; then
  command -v npm >/dev/null 2>&1 || die "npm 不在 PATH（或设 SKIP_BUILD=1 复用现有 dist）"
  log "[1/4] 构建前端 (tsc --noEmit && vite build)"
  ( cd "${ROOT}/exam-front-react" && npm run build )
else
  log "[1/4] 跳过构建，复用现有 dist"
fi

[ -f "${ROOT}/exam-front-react/dist/index.html" ] || die "dist/index.html 不存在，构建失败"

# ---------- 2. 组装 ----------
log "[2/4] 组装发布目录"
STAGE="$(mktemp -d)"
PKGROOT="${STAGE}/yj-exam"
mkdir -p "${PKGROOT}/yj-bff/data" "${PKGROOT}/exam-front-react"

# 后端所有顶层模块一并打包（不再逐个列举：新增 learning/training/scores 等模块时
# 漏写一行就会导致线上 MODULE_NOT_FOUND，服务起不来）
for f in "${ROOT}"/yj-bff/*.js; do
  cp "$f" "${PKGROOT}/yj-bff/"
done
log "      后端模块: $(cd "${PKGROOT}/yj-bff" && ls *.js | tr '\n' ' ')"
# 后端子目录模块（运行时 require 的二级目录）：ai-agent（教师端 AI 智能体）、middleware（MQ/Redis 缓存）。
# 只带代码，不带 data/（运行期数据）、docs/。
for sub in ai-agent middleware; do
  if [ -d "${ROOT}/yj-bff/${sub}" ]; then
    cp -r "${ROOT}/yj-bff/${sub}" "${PKGROOT}/yj-bff/"
    log "      子目录模块: ${sub}/ ($(cd "${PKGROOT}/yj-bff/${sub}" && ls *.js | tr '\n' ' '))"
  fi
done
# 运维脚本一并打包：scripts/quick-login.js 是「生产没有可用登录方式」时的兜底手段
# （在目标机 bind 预置凭据），缺了它就只能把口令哈希手工塞进 config/，反而更危险。
if [ -d "${ROOT}/yj-bff/scripts" ]; then
  mkdir -p "${PKGROOT}/yj-bff/scripts"
  cp "${ROOT}"/yj-bff/scripts/*.js "${PKGROOT}/yj-bff/scripts/" 2>/dev/null || true
  log "      运维脚本: $(cd "${PKGROOT}/yj-bff/scripts" && ls *.js | tr '\n' ' ')"
fi
cp -r "${ROOT}/exam-front-react/dist" "${PKGROOT}/exam-front-react/"

if [ -f "${ROOT}/yj-bff/config.json" ]; then
  cp "${ROOT}/yj-bff/config.json" "${PKGROOT}/yj-bff/"
  log "      包含 config.json"
fi

# 配置目录（M2）：server-install.sh 会「保留线上 config/」，但线上若从未有过该目录就永远补不上，
# 预置凭据因此整体失效（meta 里 quick.enabled=false 即此因）。这里只带目录与非敏感文件：
# quick-login.json 含口令哈希，属敏感配置，不进发布包，由运维在目标机按需生成。
if [ -d "${ROOT}/yj-bff/config" ]; then
  mkdir -p "${PKGROOT}/yj-bff/config"
  # 敏感配置不进发布包：quick-login.json 含口令哈希；deepseek.json 含 API Key（服务端用 secrets.json / yj.env 配置）
  find "${ROOT}/yj-bff/config" -maxdepth 1 -type f ! -name 'quick-login.json' ! -name 'deepseek.json' -exec cp {} "${PKGROOT}/yj-bff/config/" \; 2>/dev/null || true
  log "      包含 config/ 目录（已排除 quick-login.json、deepseek.json 等敏感配置）"
fi

# ---------- 2.5 依赖闭合校验：防漏包 ----------
log "[2.5] 校验后端模块依赖闭合"
missing=0
for f in "${PKGROOT}"/yj-bff/*.js; do
  while read -r dep; do
    [ -n "$dep" ] || continue
    if [ ! -f "${PKGROOT}/yj-bff/${dep}.js" ] && [ ! -f "${PKGROOT}/yj-bff/${dep}/index.js" ]; then
      echo "      缺少依赖: $(basename "$f") -> ./${dep}"
      missing=1
    fi
  done < <(grep -ohE "require\(['\"]\./[A-Za-z0-9_./-]+['\"]\)" "$f" 2>/dev/null \
           | sed -E "s/.*\.\/([A-Za-z0-9_./-]+).*/\1/" | sort -u)
done
[ "$missing" = "0" ] || die "后端模块依赖不闭合，已中止打包"
log "      依赖闭合 ✅"

# ---------- 3. 数据 ----------
if [ "${WITH_DATA:-1}" = "1" ] && [ -f "${ROOT}/yj-bff/data/db.json" ]; then
  cp "${ROOT}/yj-bff/data/db.json" "${PKGROOT}/yj-bff/data/db.json"
  log "[3/4] 携带现有数据 db.json ($(du -h "${ROOT}/yj-bff/data/db.json" | cut -f1))"
else
  log "[3/4] 不带数据：服务器首次启动由 seed.js 生成种子数据"
fi

# ---------- 4. 打包 ----------
mkdir -p "${OUT}"
log "[4/4] 打包 -> ${PKG}"
tar czf "${PKG}" -C "${STAGE}" yj-exam
rm -rf "${STAGE}" 2>/dev/null || true

log "完成: $(ls -lh "${PKG}" | awk '{print $5}')"
echo "${PKG}"

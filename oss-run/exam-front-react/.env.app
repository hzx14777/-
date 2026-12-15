# ===== 警院智慧考试平台 · 环境变量（App / APK 打包形态） =====
# 2026-12-12 新增：供 npm run build:app 使用（vite --mode app）。
# 与 Web 部署的唯一差别：产物被打进 App 本地包，页面来源是 http://localhost，
# 因此 1) 路由 basename 不能带 /yj；2) 接口必须是绝对地址（不能再走同源 /yjapi 反代）。
#
# 接口地址指向当前生产机（Node BFF + nginx 同源托管，端口 80）。
# 若后续换域名/上 HTTPS，只改这一处并重新打包，业务代码不动（§14）。
VITE_APP_CODE=exam
VITE_ENV=production
VITE_OFFLINE_DEMO=true
VITE_ROUTER_BASE=/
VITE_API_BASE_URL=http://localhost/yjapi
VITE_SSO_BASE_URL=http://localhost/sso
VITE_FILE_BASE_URL=http://localhost/files
VITE_EVENT_BASE_URL=http://localhost/events

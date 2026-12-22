# 警院智慧考试平台 · 项目工作目录

本目录已按「运行中项目（http://127.0.0.1/yj/login）」的最新源码整理，仅保留正式项目与 APK 打包所需内容。

## 目录结构

```
考试项目/
├─ oss-run/                               # 平台唯一正式项目（本机 80 端口即由 oss-run/yj-bff 托管）
│  ├─ exam-front-react/                   # 前端 + Capacitor Android 工程（APK 打包入口）
│  │  ├─ index.html / src/                # 页面入口与 React + TS 源码
│  │  ├─ package.json / package-lock.json / node_modules/
│  │  ├─ vite.config.ts / tsconfig.json / capacitor.config.ts / .env.*
│  │  ├─ public/                          # 图标、PWA manifest、离线页
│  │  ├─ dist/                            # Web 生产产物（即 127.0.0.1/yj/login 当前页面）
│  │  ├─ dist-app/                        # App 离线包 Web 产物（capacitor webDir）
│  │  ├─ android/                         # Android 原生工程（含签名配置 keystore.properties、yj-exam-test.jks）
│  │  ├─ scripts/                         # 版本号、图标、Bundle 门禁脚本
│  │  └─ output/mobile-apk/               # 最新 APK 1.4.0 与构建说明
│  ├─ yj-bff/                             # 后端 BFF（server.js、ai-grader.js、data/ 运行数据、config/）
│  ├─ deploy/                             # 服务器部署脚本与 nginx 配置
│  ├─ docs/                               # 项目文档（reference/ 下为归档的需求、调研、接入文档）
│  └─ …                                   # 其余平台模块（gateway、sso-platform、unified-identity 等）
├─ .git/  .gitignore                      # 版本库
└─ .workbuddy/                            # 工作区元数据
```

## 重新构建 / 打包 APK

发布目录固定为 `oss-run/exam-front-react`，步骤如下（Windows 本机验证环境：Node 22、JDK 17、Android SDK 34、Gradle 8.2.1）：

```bash
cd oss-run/exam-front-react
export TMP="<盘符>:/.../.workbuddy/tmp-build/temp" TEMP="$TMP"   # 规避系统 Temp 被清理导致的 esbuild 拒绝访问

# 1) Web 页面（与 127.0.0.1/yj/login 同源）
npm run build                                  # → dist/

# 2) 离线演示 App Web 产物（1.4.0 形态）
VITE_OFFLINE_DEMO=true npx vite build --mode app-prod   # → dist-app/
npx cap copy android                           # 同步到 android/app/src/main/assets/public

# 3) Android Release APK
cd android
export JAVA_HOME="C:/yk-runtime/jdk-17.0.20.1+1" ANDROID_HOME="C:/Android/sdk" ANDROID_SDK_ROOT="C:/Android/sdk"
"C:/Android/gradle/gradle-8.2.1/bin/gradle" assembleRelease --offline --no-daemon
# 产物：android/app/build/outputs/apk/release/app-release.apk
```

## 当前一致性状态（2026-12-17 20:56 核对）

- `src/` 重新构建的 Web 产物与 `dist/` 及线上 `http://127.0.0.1/yj/login` 返回的资源逐一哈希一致：`assets/index-ByQh9sxd.js`、`assets/index-B7kUdbyh.css`。
- 依据最新源码重新生成的 `dist-app/`（JS `index-_eV9JQCz.js`）已 `cap copy android`，`android/app/src/main/assets/public/` 与之一致。
- `output/mobile-apk/yj-exam-1.4.0-offline.apk` 已用上述资源重新打包（SHA-256 `4e368c55ca45602375892f705f79c3fc5228768812e4501d18038da1c4b31e48`），APK 内 `assets/public` 与 `dist-app` 逐字节一致。
- 版本号：`1.4.0 / 10400`（`node scripts/mobile/version.mjs --check` 通过）。

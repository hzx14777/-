# 警院智慧考试平台 · Android 测试 APK 构建与测试说明

> 2026-12-12 首发 / 2026-12-13 11:57 重建 / 12:23 全量重建（阅卷权限收口）/ 14:16 整合重建（准入资格移除 + 教师端收敛）/ 17:14 重建（移动端 8 个页面全量可用 + 账户导入，含 PC 端弱口令修复）/ **2026-12-13 18:37 重建（移动端四宫格导航 + 学员端考试准入取消）** | 基于 `考试平台2/oss-run/exam-front-react`
> 产物：`output/mobile-apk/yj-exam-1.1.4-test.apk`

---

## 一、构建结论

| 项 | 值 |
|---|---|
| APK 路径 | `oss-run/exam-front-react/output/mobile-apk/yj-exam-1.1.4-test.apk` |
| 绝对路径 | `C:\Users\24243\Desktop\考试平台2\oss-run\exam-front-react\output\mobile-apk\yj-exam-1.1.4-test.apk` |
| 大小 | 3,702,886 字节（3.53 MB） |
| SHA-256 | `455f9382d782ac6e76e7ceaddcc46f008ffee8075c0721d4b88f8e5d835d2628`（MD5 `a5b1df55f9c664e1baefdaf39223c7e4`） |
| 包名 | `cn.edu.jy.exam` |
| 应用名 | 警院考试 |
| 版本 | versionName `1.1.4` / versionCode `5`（可覆盖安装 1.1.0 / 1.1.1 / 1.1.2 / 1.1.3） |
| minSdk / targetSdk | 22（Android 5.1）/ 34（Android 14） |
| 签名 | v1 + v2 校验通过，测试自签名证书（与 1.1.2 同一张，见 §五·3） |
| 权限 | `android.permission.INTERNET`（另有 Capacitor 自动注入的 `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`） |
| 证书 SHA-256 | `625b54f48d91bc156f0d175707147fa73219e70f7d9da24fe70689edf6ab18a2` |

**形态**：Capacitor 6.2.4 原生壳 + **前端资源整包内置**（JS/CSS/字体全部打进 APK，不依赖外网静态托管）+ 接口走远程生产 BFF。安装后离线也能打开登录页，联网即可登录考试。

### 1.1.4 相对 1.1.3 的变化（本轮重打包的原因）

| 改动 | 影响范围 | 说明 |
|---|---|---|
| 移动端大厅改「四宫格」导航 | 大厅首屏 | 顶栏问候头（去掉 ☰ 与面包屑）→ 公告 → 搜索 → 2×2 入口（待完成/错题本/最近成绩/全部功能）→ 进行中 → 吸顶筛选 → 卡片；导航下沉到底部标签栏 |
| 学员端考试准入取消 | 大厅 + 详情 + 开考 | 不再受「学习进度 80% / 前置章节」限制，未解锁卡与「学习进度」卡对学员不再出现；**开考时间窗仍校验**（未到开考/已过截止照旧拦） |
| 详情页文案修正 | 详情页 | 防作弊等级 `low/medium/high` → 低/中/高（原先直接显示英文 `medium`）；「课程」改整行，长课名不再被折成「…到交 / 互」；管理员视图不再显示已失效的「前置闸门…未达标不开考」 |
| 大厅细节修正 | 大厅 | 公告两行且时间不折行、未解锁原因单行+「详情」展开、搜索时宫格统计保持全量口径 |

> 后端同步改动在 `yj-bff/server.js`（`STUDENT_LEARNING_GATE`，可用环境变量 `YJ_STUDENT_LEARNING_GATE=1` 恢复旧闸门），已于 2026-12-13 18:01 发布到生产 `8.134.60.240`；**APK 内只含前端**，后端行为以服务器为准。

---

## 二、构建链路（可复现）

### 2.1 环境（本机已装好）

| 组件 | 版本 / 位置 |
|---|---|
| JDK | Temurin 17.0.20.1（`C:\yk-runtime\jdk-17.0.20.1+1`） |
| Android SDK | `C:\Android\sdk`（platform-tools、platforms;android-34、build-tools;34.0.0） |
| Gradle | 8.2.1（`C:\Android\gradle\gradle-8.2.1`，直接调用，绕过 wrapper） |
| AGP | 8.2.1（Capacitor 模板内置） |
| Node | 22.23.4 |

### 2.2 命令序列

```bash
cd oss-run/exam-front-react

# 1) 前端（App 形态）：路由 basename=/、接口绝对地址、独立产物目录 dist-app
npm run build:app

# 2) 把 dist-app 同步进原生工程（android/app/src/main/assets/public）
npx cap copy android

# 3) 出包
cd android
export JAVA_HOME=/c/yk-runtime/jdk-17.0.20.1+1
export ANDROID_HOME=/c/Android/sdk
export PATH="/c/Android/gradle/gradle-8.2.1/bin:$PATH"
gradle assembleRelease --no-daemon
# 产物：android/app/build/outputs/apk/release/app-release.apk
```

`npm run build:app` 读 `.env.app`，与 Web 部署的最大差别只有两行：`VITE_ROUTER_BASE=/`、`VITE_API_BASE_URL=http://8.134.60.240/yjapi`。

### 2.3 本次遇到并已修复的 4 个阻塞

| # | 阻塞 | 处理 |
|---|---|---|
| 1 | Gradle wrapper 下载 `gradle-8.2.1-all.zip` 在 90% 处超时（wrapper `networkTimeout=10000`，且 `services.gradle.org` 在本机极慢） | 从腾讯镜像下载 `gradle-8.2.1-bin.zip`（11 秒），解压到 `C:\Android\gradle`，直接用本地 gradle 二进制构建 |
| 2 | AGP 报 `Your project path contains non-ASCII characters`（项目在 `考试平台2` 目录下） | `android/gradle.properties` 增加 `android.overridePathCheck=true`；实测 javac/aapt2 能处理 UTF-8 路径。换机器如遇 aapt2 报错，请把仓库放到纯 ASCII 路径 |
| 3 | `res/values/colors.xml` **缺失**（Capacitor 模板未生成），而 `styles.xml` 引用 `@color/colorPrimary`，编译必失败 | 补齐 `colors.xml`，取值与 Web 主题一致（主蓝 #1657D6 / 深蓝 #0A1729 / 强调金 #C89B3C） |
| 4 | 自适应图标背景为白色，而前景是白色盾牌 → Android 8+ 图标"消失" | `ic_launcher_background` 改为 `#0A1729`，并重新生成全套图标 |

---

## 三、为 APK 形态做的改动（与 Web 部署完全兼容）

| 文件 | 改动 | 目的 |
|---|---|---|
| `src/env.ts` | 新增 `config.routerBase`、`appPath()`、`stripBase()` | 路由基址随构建切换（Web `/yj`，App `/`），跳转路径不再硬编码 |
| `src/main.tsx` | `basename={config.routerBase \|\| '/'}` | 同上 |
| `src/api/request.ts`、`contexts/session.tsx`、`pages/Login.tsx`、`pages/SsoCallback.tsx`、`pages/GoogleCallback.tsx` | 硬编码的 `/yj/login`、`/^\/yj(?=\/\|$)/` 全部改为 `appPath()` / `stripBase()` | 否则 App 内登录跳转会落到不存在的 `/yj/...` |
| `.env.app`（新增） | App 形态环境变量 | 接口绝对地址 + basename |
| `vite.config.ts` | 新增 `mode=app`：`outDir=dist-app`、按生产压缩、不出 sourcemap | 不覆盖 Web 的 `dist`，不泄漏源码 |
| `package.json` | 新增 `build:app` | 一条命令出 App 产物 |
| `capacitor.config.ts`（新增） | `webDir=dist-app`、`androidScheme=http`、`CapacitorHttp.enabled=true`、允许混合内容/调试 | 见 §四 的三点取舍 |
| `android/`（新增，Capacitor 生成） | `AndroidManifest` 加 `usesCleartextTraffic="true"`；`build.gradle` 版本号 1.1.2（versionCode 3）+ 签名配置；`keystore.properties`（不入库） | 能装、能覆盖升级 |
| `scripts/gen-android-icons.py`（新增） | 生成图标/启动图（盾牌 + 金色对勾） | 替换 Capacitor 默认 Logo |
| `scripts/apk-smoke-server.cjs`（新增） | 模拟 Capacitor 本地服务做产物冒烟 | 无真机也能验证包内资源能跑 |

**Web 部署不受影响**：`npm run build` 仍输出 `dist`、basename 仍为 `/yj`、接口仍走同源反代。

---

## 四、三个技术取舍（以及为什么）

1. **资源整包内置，而不是把 APK 做成"远程网页壳"**
   包内只有 3 个前端文件（index.html + 1 JS + 1 CSS）共约 1.6 MB，首屏不依赖网络；发版换 APK 即可，缓存行为确定（WebView 不会拿到旧 chunk）。

2. **`androidScheme=http`（页面来源 `http://localhost`）**
   生产接口当前是 `http://8.134.60.240`（80 端口明文）。若用默认的 `https://localhost`，就是"HTTPS 页面请求 HTTP 接口"，会被 WebView 当混合内容拦掉；统一成 http 源 + 清单 `usesCleartextTraffic=true` 后无此问题。

3. **`CapacitorHttp.enabled=true`：用原生层代发请求，绕开 CORS**
   生产 BFF 默认不下发 `Access-Control-Allow-Origin`（实测预检 204 但无该头）。浏览器里跨域必失败；Capacitor 的原生 HTTP 补丁把 `fetch`/`XHR` 转给 Android 原生层执行，不受同源策略约束。
   已验证：APK 内 `assets/native-bridge.js` 含 `CapacitorHttpAndroidInterface.isEnabled` 与 `CapacitorHttp fetch` 补丁分支；包内 `capacitor.config.json` 中 `CapacitorHttp.enabled=true`。
   **若真机上登录报网络错误**，说明该补丁在你的设备/WebView 上未生效，退路是给 BFF 开一行 CORS：
   ```bash
   YJ_CORS_ORIGINS=http://localhost   # 重启 yj-bff 生效（server.js 支持该变量）
   ```

---

## 五、需要你确认的配置项（会影响安装或测试结论）

1. **接口指向哪台服务器**
   现包固定指向 `http://8.134.60.240/yjapi`（生产机，80 端口明文）。若要用测试机/局域网机、或已上域名+HTTPS，改 `.env.app` 的 4 个地址后重跑 §2.2 即可，业务代码不用动。
   *风险*：公网 IP 直连 + 明文传输，成绩/证件类数据在校外网络不安全；正式使用建议上域名 + HTTPS（换 HTTPS 后 `androidScheme` 可改回 `https`）。

2. **账号口令、阅卷权限与线上部署状态（2026-12-13 12:20 已发布并验证；2026-12-13 14:16 本地整合重建，教师端收敛与准入移除尚未发布到生产）**
   生产 `8.134.60.240` 已换上新后端：`MOCK_PASSWORD` 默认 `123456`、账号锁定策略下线、`admin` 存 scrypt 哈希；
   **阅卷中心收归管理员**（权限点 `grading:manage`，仅 admin 持有），教师端菜单/路由/接口均已收回，成绩推送改用 `score:push` 不受影响。
   外网实测：`admin / 123456` 200、学员 `2023011 / 123456` 200、教师 `T1001 / 123456` 200；`admin / Yj@2026` 已失效（401）；
   连续错误口令不再锁定，随后正确口令仍可登录；教师 `GET /grading/queue` → 403，管理员 → 200。
   注意：`T9001 / Tch#Exam2026` **只存在于本地测试库**，生产没有该账号；生产回滚备份见 `/opt/yj-exam/backup/20261213-121953/`。
   另外：**管理员测试开考**只在生产部署的版本里生效，学员端流程建议用学员账号验证。
   **2026-12-13 18:37 状态**：本 APK 内嵌代码 = 线上 `8.134.60.240` 当前版本的前端（四宫格导航 + 学员端准入取消 + 大厅细节修正），线上生产包 CSS 指纹与本包一致（`index-iMJvpio0`）。**APK 与线上网页端功能一致**。
   注意：学员端「准入取消」依赖后端 `STUDENT_LEARNING_GATE` 开关，生产已于 18:01 发布；若把本 APK 指向一台未更新的旧后端，详情页仍会出现学习进度卡与未解锁拦截。

3. **签名证书**
   当前是自签名测试证书（`android/app/yj-exam-test.jks`，口令 `yjexam2026`，别名 `yj-exam`，有效期 30 年）。可用于内测分发；**后续升级包必须用同一证书**，否则只能卸载重装。正式分发请换学校/单位正式证书，并妥善保管。

4. **支持的 Android 版本**
   清单 minSdk=22（Android 5.1），但前端产物是现代 ES 语法，**实测建议 Android 8.0 及以上、系统 WebView 90+**。Android 5.x/6.x 的老 WebView 内核可能白屏——建议机房与外发测试统一按 Android 8+ 说明。

5. **登录会话时长**
   访问令牌 2 小时；续期依赖 httpOnly 刷新 Cookie，而 App 内是跨站请求，Cookie 的 SameSite 行为**未在真机验证**。可预期：连续使用 2 小时后可能需要重新登录一次。若验收要求"考完 2 小时不中断"，需要真机验证后再决定是否改为 App 内走 `Authorization` 长令牌。

6. **防作弊与切屏**
   App 内 `visibilitychange`/退到后台的触发与浏览器不同，切屏留痕逻辑**未在真机验证**；严格闭卷仍建议只在机房环境开考（规则配置项，本次未改）。

7. **移动端开放范围（1.1.3 起，1.1.4 沿用）**
   管理员：考试大厅、AI 命题工作台、AI 题库、文档库、考试发布、阅卷中心、考试管理、成绩中心、分析看板、账户导入 —— 均有专属移动页，功能与电脑版对齐；
   **只剩「审计与事件」仍走 `DesktopOnly` 兜底页**（多栏核对表格，窄屏无法保证准确率）。教师端菜单为「考试管理 + 成绩中心」，学生端为「大厅 / 错题 / 我的」。

---

## 六、安装与测试

### 6.1 手机安装
1. 把 APK 传到手机（微信/QQ 传文件、数据线拷贝、或 `adb push`）；
2. 点击安装，首次会提示"未知来源应用"——允许"文件管理/浏览器"安装未知应用；
3. 打开"警院考试"，首屏为登录页，输入生产账号登录。

### 6.2 ADB 安装与看日志
```bash
adb install -r yj-exam-1.1.2-test.apk
adb shell monkey -p cn.edu.jy.exam -c android.intent.category.LAUNCHER 1
adb logcat -s Capacitor:V CapacitorConsole:V chromium:V   # 看 JS 报错与网络失败
```
包内已开 `webContentsDebuggingEnabled`，可用 Chrome 打开 `chrome://inspect` 直接调试 WebView。

### 6.3 常见安装失败
| 提示 | 原因与处理 |
|---|---|
| 解析包时出现问题 | 传输损坏（比对 SHA-256）或系统低于 Android 5.1 |
| 应用未安装 | 手机上已有同包名不同签名的旧包 → 先卸载再装 |
| 打开后白屏 | WebView 内核过旧（Android 5/6）→ 升级 Android System WebView；或看 logcat 的 JS 报错 |
| 登录一直失败/网络异常 | 手机能否访问 `http://8.134.60.240`（换 4G/WiFi 试）；仍失败按 §四·3 给 BFF 开 CORS |

---

## 七、本次验证记录（1.1.4，可复核）

**已通过**
- `npm run build:app`：`tsc --noEmit` 0 error，vite 构建成功，产物 3 个文件（`index-VpvIV0bd.js` / `index-iMJvpio0.css` / `index.html`）。
- `npx cap copy android`：同步至 `android/app/src/main/assets/public`，与 `dist-app` 逐文件 MD5 一致。
- `gradle assembleRelease --no-daemon`：BUILD SUCCESSFUL（28s，111 tasks，增量构建；全量 clean 构建 1m37s）。
- APK 签名：`apksigner verify` → v1 true / v2 true / 1 个签名者；证书 SHA-256 `625b54f4…`，**与 1.1.3 同一张**，可直接覆盖安装。
- APK 清单（`aapt2 dump badging`）：`cn.edu.jy.exam`、versionCode `5`、versionName `1.1.4`、minSdk 22、targetSdk 34、应用名「警院考试」。
- 包内资源（从 APK 中解出后比对，非 `dist-app` 目录）：

  | 文件 | MD5 | 与 dist-app |
  |---|---|---|
  | `assets/public/index.html` | `67163b37d7c027b69ce5d82c49b867b4` | 一致 |
  | `assets/public/assets/index-VpvIV0bd.js` | `72fd84f9c03082cf0e411a524cc55ee3` | 一致 |
  | `assets/public/assets/index-iMJvpio0.css` | `892b18cb3a53cc1380e3d42d9952557a` | 一致 |

- 产物冒烟（**APK 包内**资源 + 真实生产接口，Pixel 7 UA / 390×844 / 触屏）：**37/37 PASS**，0 JS 报错、0 资源 4xx
  - 未登录访问 `/` → `/login?redirect=%2Fhall`（**无 `/yj` 前缀**），`<html data-device="mobile">`；
  - 学员 `2023011 / 123456` 真实登录 → `/hall`，问候头「晚上好，张予安」，**无 ☰ 汉堡**；
  - 大厅四宫格 = 待完成考试 / 错题本 / 最近成绩 / 全部功能（恰 4 个），底部标签栏 = 大厅 / 错题 / 我的；
  - 筛选条 `全部 16 待完成 11 已完成 5 未解锁 0`，**锁卡 0 个**（准入已取消）；滚动后筛选条吸顶，`top=58px`；
  - 搜索「Python」→ 标题变「搜索结果」、主视觉卡收起、宫格统计保持全量（11 场待完成不变）；
  - 详情页 `/exam/e_lc1_final`：无「学习进度」卡、无「前置闸门」规则、无未解锁块，「开始考试」可点；防作弊等级显示「中」；
  - 管理员 7 个业务页全部走移动壳、无兜底页：账户导入、文档库、命题工作台、AI 题库、考试发布、考试管理、阅卷中心；
  - 桌面视口 1440：`data-device="desktop"`，`/doclib`、`/hall` 均未误渲染移动版；管理员桌面详情仍保留「学习进度（自学平台）」名单视图，但**不再出现「前置闸门…未达标不开考」**（闸门已关，阈值见卡片内「解锁阈值 80%」），防作弊等级显示「中」；
  - 截图见 `output/mobile-apk/verify-1.1.4/`（14 张），脚本 `output/mobile-apk/verify/smoke-1.1.4.cjs`。

**未验证（受环境限制，需真机或模拟器）**
- APK 在真实 Android 设备上的安装、启动、登录、答题与交卷全流程；
- CapacitorHttp 在真机 WebView 上的实际生效情况（静态证据充分，但未经运行验证；浏览器冒烟是放宽同源检查后跑的）；
- 刷新 Cookie 的跨站行为、切屏留痕在 App 内的触发。

**1.1.3 的验证记录（历史，可复核）**：`index-Dhsu1JTB.js` / `index---nTh1Ru.css`，冒烟 17/17 PASS，截图 `verify-1.1.3/`，脚本 `verify/smoke-1.1.3.cjs`。

---


## 八、附：产物与源码位置

```
oss-run/exam-front-react/
├── .env.app                               # App 形态环境变量（改服务器地址只改这里）
├── capacitor.config.ts                    # 壳配置
├── dist-app/                              # App 前端产物（已 gitignore）
├── android/                               # 原生工程（可整体交给 Android Studio 打开）
│   ├── keystore.properties                # 签名配置（已 gitignore）
│   └── app/
│       ├── yj-exam-test.jks               # 测试证书（已 gitignore，务必另行备份）
│       └── build/outputs/apk/release/app-release.apk
├── scripts/gen-android-icons.py           # 图标/启动图生成
├── scripts/apk-smoke-server.cjs           # 本地模拟 Capacitor 服务
└── output/mobile-apk/
    ├── yj-exam-1.1.4-test.apk             # ★ 交付物（2026-12-13 18:37，四宫格导航 + 准入取消）
    ├── verify/smoke-1.1.4.cjs             # 本次冒烟脚本（包内资源 + 生产接口）
    ├── verify/smoke-1.1.3.cjs             # 上一版冒烟脚本（留档）
    ├── verify-1.1.4/                      # 本次冒烟截图（14 张）
    ├── verify-1.1.3/                      # 上一版截图
    ├── archive/yj-exam-1.1.3-test.apk     # 1.1.3（17:14，移动端 8 页 + 账户导入）
    ├── archive/yj-exam-1.1.2-test-20261213-1416.apk        # 1.1.2 定版（14:16 整合重建）
    ├── archive/yj-exam-1.1.2-test-before-consolidate.apk   # 整合重建前
    ├── archive/yj-exam-1.1.2-test-before-teacher-slim.apk  # 教师端收敛前
    ├── archive/yj-exam-1.1.2-test-before-admission-removal.apk # 准入资格删除前
    ├── archive/yj-exam-1.1.1-test.apk     # 更早版本
    ├── archive/yj-exam-1.1.0-test.apk     # 初版，仅供对照
    ├── apk-boot-login.png                 # 1.1.2 时期的包内首屏截图
    └── APK构建与测试说明.md                # 本文
```

`android/` 目录可直接用 Android Studio 打开（`File → Open` → 选 `oss-run/exam-front-react/android`），也可继续按 §2.2 的命令行方式构建。

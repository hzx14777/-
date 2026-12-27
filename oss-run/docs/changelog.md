# 变更记录（约束规范 §15 联调问题与变更记录、§18 规范变更规则）

## V1.37 · 2026-12-26 · 教师端消息通知 UI 精简 + 重复消息合并（1.6.22 / 10622）

**需求**：简化教师端「消息通知」页面，把重复收到的同类提醒（如错题逾期）合并到一条消息里展示。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 服务端去重收敛 | `yj-bff/v2-mobile-domain.js` | 新增 `teacherNoticeKey` / `wrongOverdueCoursesOf` / `consolidateTeacherNotices`：同一学员的错题逾期提醒合并为一条（`courses` 记录所有涉及题库），作弊/异常作答按 `attemptId` 归并；`load()` 启动时一次性收敛历史重复通知并累计 `mergedCount`；`notice.wrong_overdue` 订阅命中同类时更新最近时间、涉及题库与计数、恢复未读提醒，不再新增重复卡片。底栏/「我的」未读红点随之按合并后条数显示。 |
| 前端精简与防御合并 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 去掉冗余头部说明与「通知中心」重复标题，改为「N 条未读 + 全部已读」单行操作条；筛选缩短为 5 个并支持左右滑；卡片默认收起，去掉「未读」胶囊与冗余来源行，重复消息以 `×N` 徽标合并展示，展开后注明「同类提醒已合并 N 条」与「涉及题库」；标记跟进覆盖该组全部原始记录；保留作弊确认与异常作答明细。 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 用 `.nt-*` 精简样式替换 `.notice-collapse-*`，紧凑卡片、蓝色未读左边线、弱化已读文字、统一详情面板。 |
| 验收脚本 | `oss-run/pw/verify-notices-simple.cjs` | 注入 27 条含重复的历史通知，验证服务端收敛到 5 条、错题逾期合并计数 ×21、页面卡片/未读与接口一致、展开/筛选/左右滑/标记跟进/全部已读与零控制台错误（13/13 通过）。 |

### 二、验证与上线

- `verify-notices-simple.cjs` 13/13 通过；`verify-swipe-tabs.cjs` 回归 84/84 通过。
- 版本 `1.6.22 / 10622`；Web `dist`（`index-D4Gj4YyC.js` + `index-CIxuxNLT.css`）与混合包 `dist-app`（`index-Bs89pyCR.js`）已构建并同步 Android assets。
- APK `output/mobile-apk/yj-exam-1.6.22-hybrid-iptest.apk`（4,012,010 bytes，sha256 `acd4d5e8345fe703622f15a2c88d17b2a879ff87ba01b7101cc2a364bce4039e`）已上传 `http://<SERVER_IP>/download/yj-exam-1.6.22-hybrid-iptest.apk`（200）。
- 线上发布包 `deploy/out/yj-exam-20261226-192513.tar.gz` 安装完成，健康检查通过，线上 dist md5 与本地一致；历史通知 60 条自动收敛为 13 条，未读 26 → 3（错题逾期合并为 1 条 ×25，涉及 6 个题库）；备份 `backup/db.json.20261226-192527`、回滚快照 `rollback/code-20261226-1925.tar.gz`。

## V1.36 · 2026-12-26 · 左右滑屏改为「同页标签切换」，三端页面与底栏保持不变（1.6.21 / 10621）

**需求**：将 V1.35 的底栏一级页面左右滑切页，改为只切换当前页面内的标签组——教师端学情页仅切换红框内「历次考试 / 各周题库 / 异常监测」，整个学情页（全班学情总览、底栏、路由）不变；学生端、管理员端同样按同页标签切换处理。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 同页标签手势（新增） | `exam-front-react/src/utils/swipeTabs.ts` | `installSwipeTabs(root)` 替代 `swipeNav.ts`：左滑切下一个标签、右滑切上一个标签，首末不越界不循环；沿用单指 / 8px 轴向锁 / 48–72px 最小位移 / ≤900ms / 350ms 吞幽灵点击等防误触判定；优先命中 `[data-swipe-tabs]`，回退首个可见且单选高亮的 `.zm-seg/.zm-tabs/.m-chips/.anom-status-chips/.paper-lib-tabs/.paper-pick-filters/.m-dl-tabs`；起点在目标标签条内则直接切标签，其它横滚容器（学生首页周考轮播等）仍保留原生横滑。 |
| 底栏接入 | `exam-front-react/src/layouts/MobileShell.tsx` | 移除 `SWIPE_TABS` 与 `installSwipeNav`，`<main ref={setContentEl}>` 挂载 `installSwipeTabs`；路由、底栏与点击切换逻辑不变。 |
| 兼容修复 | `exam-front-react/src/utils/swipeScroll.ts` | 点击捕获放行 `!e.isTrusted` 的程序点击，避免滑动后抑制误触逻辑吞掉手势触发的标签 `.click()`。 |
| 三端主标签标记 | `MobileTeacherOverview` / `MobileTeacherMembers` / `MobileHall` / `MobileWrongBook` / `MobilePublish` / `MobileAiBank` / `MobileWorkbench` / `MobileAnomalies` | 主标签组添加 `data-swipe-tabs` 与 `role="tablist"`；其余二级页单选标签条由选择器自动覆盖。 |
| 验收脚本 | `oss-run/pw/verify-swipe-tabs.cjs` | 隔离 BFF + CDP 真实触控，覆盖三端同页标签左右滑、首末边界、直接标签条起手、防误触（轻触/30px/斜向/慢拖/纵向滚动）、底栏点击、学生首页周考轮播保留与无控制台错误。 |

### 二、验证与上线

- 触控验收：`verify-swipe-tabs.cjs` **84/84 PASS**（390×844，截图 `output/verify-swipe-tabs/`）；`node scripts/mobile/version.mjs --check` PASS。
- 产物：版本 1.6.21 / 10621；Web `dist/assets/index-DF1X5LfO.js`（md5 `7bec5bd1a9df185ea7ef469228250b4f`）+ `index-ACtHKgBu.css`（md5 `3d601a19fbd15eb6299613cbdf984a7b`）；混合包 `dist-app/assets/index-ClrS5Hgg.js`（含 `ai_tutor`），已 `cap copy android`；APK `output/mobile-apk/yj-exam-1.6.21-hybrid-iptest.apk`（4,011,829 bytes，sha256 `a9bb674461b6577fd4cc4f775b45aace073b8b7c5e6b2a0c9381003fc410d90f`，versionName 1.6.21 / versionCode 10621，包内含 `data-swipe-tabs`）；发布包 `deploy/out/yj-exam-20261226-111413.tar.gz`。
- 部署：已上传执行 `server-install.sh`；备份 `backup/db.json.20261226-111504`、回滚 `rollback/code-20261226-1115.tar.gz`；线上 dist 两资源 md5 与本地一致，`/yj/login` 200、`/api/v1/health` 200、`yj-exam` active；APK 已放 `/opt/yj-exam/downloads/`，公网 `http://<SERVER_IP>/download/yj-exam-1.6.21-hybrid-iptest.apk` 200 且 sha256 与本地一致。

## V1.35 · 2026-12-25 · 三端底栏一级页面支持手指左右滑动切换（随 1.6.20 / 10620 合并发布）

**需求**：移动端增加触控左右滑动切换：手指在屏幕上向左滑切换到导航栏下一页、向右滑切回上一页，并同步更新底栏选中态；保留原有点击切换与页面结构/内容，仅在明确横向滑动时触发（避免轻触、误滑、影响页面原有滚动），到达首末页不越界。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 滑切手势工具（新增） | `exam-front-react/src/utils/swipeNav.ts` | `installSwipeNav(root, onSwipe)`：在 `.m-content` 上监听触摸事件，不 `preventDefault`、不拦截原生纵向滚动；单指、首次明显移动锁定方向（横向位移 ≥ 纵向 1.35 倍）、终点位移 ≥ 内容宽 15%（限制 48–72px）且 ≥ 纵向 1.6 倍、时长 ≤ 900ms 才触发；一次手势仅触发一次；触发后 350ms 内吞掉一次幽灵点击。起点落在输入框 / 横向滚动容器（`overflow-x:auto/scroll` 且可滚动）/ `touch-action:none` / 拖拽排序区域（`[data-sort-id]`、`.paper-q-item` 等）/ `[data-swipe-nav="off"]` 时忽略，保留原有横滑与拖拽交互。 |
| 底栏接入 | `exam-front-react/src/layouts/MobileShell.tsx` | 新增 `SWIPE_TABS`（管理员 `/publish→/ai-bank→/workbench→/anomalies→/me`；教师 `/teacher-overview→/teacher-members→/teacher-ai→/me`；学生 `/hall→/wrong→/leaderboard→/me`，与底栏渲染顺序一致）；`<main className="m-content" ref={setContentEl}>` 挂载手势，仅当前路径精确命中底栏一级页面时安装监听（详情页 / 答题页 / 二级页不触发）；左右滑调用 `nav(target)`，首末页目标越界时直接忽略；底栏高亮由既有 `activeMenuKey(loc.pathname)` 驱动自动同步。页面 DOM 结构、样式、点击切换逻辑均未改动。 |
| 验收脚本 | `oss-run/pw/verify-swipe-nav.cjs`（同 `.workbuddy/tmp/verify-swipe-nav.cjs`） | 三端触屏滑切全流程 + 首末页边界 + 轻触 / 30px 小溜 / 斜向（dx=80,dy=60）/ 慢拖 1.2s 不触发 + 竖向滑动可正常滚动不切页 + 横向滚动容器（`.zm-tabs` / `.vac-hero-track`）上起手不切页仍横滑 + 二级页（`/teacher-notices`）不触发 + 底栏点击仍生效 + 无控制台报错。 |

### 二、验证与上线

- 滑动切换专项：`verify-swipe-nav.cjs` **40/40 PASS**（390×844 触屏模拟，CDP 派发真实触摸事件；管理员 5 页前进后退与首末页边界、教师 4 页、学生 4 页；截图 `output/verify-swipe-nav/01~22*.png`）。
- 合并构建回归：并发会话的新版异常卡片页 `verify-anom-cards.cjs` **12/12 PASS**（本版同包发布）；`verify-notice-toggle` 26/26、`verify-anomaly-collapse` 41/41、`verify-title-dedupe` 5/5、`verify-focus-ring` 13/13 在滑切改动落地时通过（新版异常分析页替换原收件箱后，交互相应改由 `verify-anom-cards` 覆盖）。
- 产物：版本 1.6.20 / 10620（`node scripts/mobile/version.mjs --check` PASS）；Web `dist/assets/index-ExeeUyab.js` + `index-ACtHKgBu.css`；混合包 `dist-app/assets/index-CyvUHpHA.js`（含 `ai_tutor`）；APK `output/mobile-apk/yj-exam-1.6.20-hybrid-iptest.apk`（4,011,351 bytes，sha256 `18ee4f3c6b9053d590d795ea7503c89b3853a3b14d0bc99b8af50c3ef7869c1f`，versionName 1.6.20 / versionCode 10620，包内含 `data-swipe-nav` 与新版异常卡片页，旧「通知收件箱」已移除）；发布包 `deploy/out/yj-exam-20261225-235417.tar.gz`。
- 部署：已上传并执行 `server-install.sh`；备份 `backup/db.json.20261225-235434`、回滚 `rollback/code-20261225-2354.tar.gz`；线上 `dist/index.html`、`index-ExeeUyab.js`、`index-ACtHKgBu.css` md5 与本地一致（`b44e6aa1…` / `329496e9…` / `3d601a19…`）；APK 已放 `/opt/yj-exam/downloads/` 且公网下载 200（4,011,351 bytes，sha256 一致）；`/yj/login` 200、`/yjapi/api/v1/health` 200、`systemctl is-active yj-exam` = active。

## V1.34 · 2026-12-25 · 管理员端「AI 异常分析」通知收件箱整合异常分布并按事件去重（随 1.6.19 / 10619 合并发布）

**需求**：管理员端「AI 异常分析」页太长：通知收件箱里收到的考试异常通知重复内容多，下方又单独摆「页面切换作弊记录 / 异常类型分布 / 状态筛选 / 异常卡片列表」，同一事件出现两遍。保留「通知收件箱」大框架，把通知箱功能与异常分布分类整合到一起，点进去可按异常分布类型选择查看。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 统一收件箱页面 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx` | 重写列表：只保留「考场行为监测」大盘 + 唯一的「通知收件箱」大框（内含「异常分布」筛选 + 统一通知列表）+ 证据/流程线抽屉；删除独立的页面切换作弊记录卡片、异常类型分布卡片、状态筛选 chips 与底部异常卡片列表。列表按事件去重：异常记录与其历史「考试异常」通知按学员 + 场次（examId 或标题/正文含场次名）合并，同一异常多条重复通知优先采用未读一条；页面切换作弊告警通知与页面切换违规记录按 attemptId 合并为「作弊告警」一条；其余通知（如错题逾期）归入「其他通知」。每条只展示一次（类型标签 + 可选状态标签 + 时间 + 简洁标题），默认折叠摘要行，点击展开且手风琴（同时只展开一条）；异常展开显示 AI 摘要 + 命中规则明细 + 「查看证据与处置」（打开原抽屉）+ 标记已读；作弊告警展开显示合并后的考试/离开次数/首次离开/时间线/复核 + 确认作弊/撤销误报 + 标记已读。 |
| 异常分布筛选 | 同上 | 收件箱内「异常分布」chips：全部 + 各异常规则类型（全选同一选项 / 主观题敷衍乱写 / 极速交卷(<2分) / 高频切屏(≥3次)）+ 作弊告警 + 其他通知，计数由统一列表实时统计（命中多项规则的异常分别计入对应类型），点选即筛选；选定单个考核场次时通知同样只保留该场次。 |
| 后端异常已读 | `yj-bff/v2-mobile-domain.js` | `buildAnomalyView` 返回 `read`（显式落库返回布尔值，历史未落库返回 null 由前端按通知已读/处置状态推断）与 `readAt`；新增 `POST /api/v1/v2/admin/anomalies/:id/read`（支持 `read:false` 恢复未读）与 `POST /api/v1/v2/admin/anomalies/read-all`（全部标已读并落库、发 `notice.read` 同步）；确认/忽略异常时自动记已读；已读接口在 `HYBRID_ADMIN_DELEGATE_RE` 放行范围内。 |
| 离线引擎 | `exam-front-react/src/api/offlineDemo.ts` | 同步实现异常 `read` 字段与 `/admin/anomalies/:id/read`、`/admin/anomalies/read-all`；`/admin/notices`、`/admin/notices/read-all`、`/admin/notices/:id/read` 改为读写管理员自己的 `st.adminNotices`（不再复用教师端 `teacherNotices`，消除历史异常预警/错题逾期的串入与重复）；确认异常时自动已读。 |
| 前端 API 与工具 | `exam-front-react/src/api/index.ts`、`src/utils/format.ts` | 新增 `v2ReadAdminAnomaly`、`v2ReadAllAdminAnomalies`；`cleanNoticeTitle()` 追加去除冒号类型前缀（如「考试异常预警：」「系统通知：」）。 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.notice-dist / .notice-dist-head / .notice-dist-chips / .notice-chip(.on)`、`.notice-inbox-time`、`.notice-inbox-flags`、`.notice-inbox-error`、`.notice-inbox-empty` 等；`.notice-dist-chips` 后续随 V1.33 统一为单行横滑。 |
| 验收脚本 | `.workbuddy/tmp/verify-anomaly-collapse.cjs`、`oss-run/pw/verify-notice-toggle.cjs`、`.workbuddy/tmp/verify-title-dedupe.cjs`、`.workbuddy/tmp/verify-offline-inbox.cjs` | 脚本按新交互重写/更新，并构造历史重复「考试异常预警」通知验证合并去重。 |

### 二、验证与上线

- `.workbuddy/tmp/verify-anomaly-collapse.cjs`：**41/41 PASS**（单一大框、无独立旧区块、去重后 7 条 = 3 作弊告警 + 3 异常 + 1 错题逾期、分布 chips 计数与筛选、历史重复异常通知合并与已读沿用、手风琴展开、证据抽屉、单条已读↔未读、全部已读与恢复、考核场次筛选联动；截图 `output/verify-anomaly-collapse/01~09-*.png`）。
- `oss-run/pw/verify-notice-toggle.cjs`：**26/26 PASS**（教师端原有用例 + 管理员端统一收件箱初始 5 条未读 / 6 条通知、异常与作弊告警单条已读↔未读、全部已读与恢复）。
- `.workbuddy/tmp/verify-title-dedupe.cjs`：**5/5 PASS**；`.workbuddy/tmp/verify-focus-ring.cjs`：**13/13 PASS**；`.workbuddy/tmp/verify-offline-inbox.cjs`：**7/7 PASS**（混合包离线引擎：3 条异常、初始 2 条未读、分布筛选、已读切换与刷新后持久化）。
- `tsc --noEmit` 与 eslint（改动文件）通过；`node --check yj-bff/v2-mobile-domain.js` 通过；线上 `POST /api/v1/v2/admin/anomalies/read-all`、`/anomalies/:id/read` 未登录返回 401（路由已生效）。
- 发布（与 V1.33 同批合并为 1.6.19 / 10619）：Web `index-B1XbSU7S.js`（md5 `0e10f181…`）+ `index-C3c3I-tk.css`；混合包 `index-kE7OZvIf.js`；APK `output/mobile-apk/yj-exam-1.6.19-hybrid-iptest.apk`（4,009,899 bytes，sha256 `1d466212…b4116`）；发布包 `deploy/out/yj-exam-20261225-230521.tar.gz` 已上线，线上 `v2-mobile-domain.js`（md5 `dce81b45…`）与 dist 资源 md5 均与本地一致，`/yj/login` 200，公网 APK 200 且 sha256 一致；回滚快照 `rollback/code-20261225-2305.tar.gz`。

## V1.33 · 2026-12-25 · 三端可点击切换的标签 / 筛选条统一支持手指左右滑横向滚动（1.6.19 / 10619）

**需求**：管理员端「题库发放 / 绑定周考」「全部方向 / Web 安全 / 应用开发…」这类可点击切换的顶部标签与筛选胶囊条，管理员端、教师端、学生端所有此类页面都要支持手指左右滑滚动。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 全局滑动样式 | `exam-front-react/src/mobile-kaoshibao.css` | 末尾统一为 `.zm-tabs`、`.m-chips`、`.m-dl-cat-chips`、`.notice-dist-chips`、`.paper-lib-tabs`、`.paper-pick-filters`、`.support-chips` 启用单行不换行、`overflow-x:auto`、惯性滚动、`overscroll-behavior-x:contain`、隐藏滚动条；子项 `flex:0 0 auto; white-space:nowrap` 不被压缩 |
| 全局手势增强 | `exam-front-react/src/utils/swipeScroll.ts`（新增）、`src/layouts/MobileShell.tsx` | 触摸横滑后抑制一次误触点击（避免滑标签却误切标签）；鼠标拖拽也可横向滚动；点击标签 / 路由切换 / 异步渲染后自动把当前选中项滚到可见居中位置 |
| 方案题库顶栏修复 | `exam-front-react/src/pages/mobile/MobileAiBank.tsx` | 顶栏改用 `.zm-top-row`，标签条约束为可收缩区域，修复「应用开发」被「上传方案」按钮压住/截断的问题 |

### 二、验证与上线

- Playwright（390×844 触屏模拟，dist-app 离线登录）：`/ai-bank` 标签条 `overflow-x:auto; flex-wrap:nowrap`，4 个方向完整可滑（scrollWidth 321 > clientWidth 262），CDP 触摸左滑后 `scrollLeft` 0→59，标签条与「上传方案」按钮无重叠；点击末尾「电子取证」正常切换且可见；`/publish` 为两标签横排；学生端 `/hall` 课程标签同为横向可滑滚动；截图 `output/verify-1.6.19/`。
- 产物/部署：1.6.19 / 10619；Web `index-B1XbSU7S.js`（md5 0e10f181…）+ `index-C3c3I-tk.css`（md5 625bcb33…）；混合包 `index-kE7OZvIf.js` + 同 CSS，含 `aiServiceAccount:"ai_tutor"`；APK `output/mobile-apk/yj-exam-1.6.19-hybrid-iptest.apk`（4,009,899 bytes，sha256 1d466212…4116）；发布包 `deploy/out/yj-exam-20261225-230521.tar.gz` 已上线，`/yj/login` 200、线上 dist md5 与本地一致，APK 已上传并公网下载 200。

## V1.32 · 2026-12-25 · 班级成员姓名横向展示 + 混合包重新接入在线 AI（1.6.18 / 10618）

**问题**：1) 教师端「班级成员」窄屏下姓名被逐字竖排；2) AI 助手提示「在线 AI 暂不可用（在线 AI 登录状态已失效）」，降级本地规则。

**根因**：1) 姓名 `b` 处于可收缩 flex 行内且未禁止换行；2) 1.6.17 APK 误用 `--mode app-prod` + `VITE_OFFLINE_DEMO=true` 构建，未加载 `.env.app-hybrid` 的 `VITE_AI_SERVICE_ACCOUNT/PASSWORD`，编译后 `aiServiceAccount:""`，离线登录的教师口令无法登录在线服务，AI 通道鉴权失败。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 班级成员姓名 | `exam-front-react/src/pages/mobile/MobileTeacherMembers.tsx` | 姓名 + 学号包进 `white-space: nowrap; flex: 0 0 auto` 的横向组，风险标签放不下时整体换行，姓名不再竖排 |
| 离线学情标题 | `exam-front-react/src/api/offlineDemo.ts` | 本地规则报告标题「25网二班」改为「26级网安二区」 |
| 混合包构建 | 按 `.env.app-hybrid` 执行 `npm run build:app:hybrid` | 产物 `dist-app` 重新包含 `aiServiceAccount:"ai_tutor"` 与数据同步配置 |

### 二、验证与上线

- 构建产物 Playwright（390×844，离线登录 T1001 → 在线接口）：7 名学员姓名均 `45×24 nowrap` 单行横向；AI 助手显示「DeepSeek 在线」，实际调用 `/teacher/ai-agent/stream` 返回在线学情分析，未出现降级提示；截图 `output/verify-1.6.18/`。
- 产物/部署：1.6.18 / 10618；Web `index-CuzoSG6t.js`（md5 94769cc0…）+ `index-ydl4JVYp.css`；混合包 `index-CQkks0b3.js`；APK `output/mobile-apk/yj-exam-1.6.18-hybrid-iptest.apk`（4,006,329 bytes，sha256 26d15412…09fc）；发布包 `deploy/out/yj-exam-20261225-223512.tar.gz` 已上线（备份 `backup/db.json.20261225-223534`、回滚 `rollback/code-20261225-2235.tar.gz`），`/yj/login` 200，APK 已上传 `/opt/yj-exam/downloads/`，公网下载 200 且 sha256 一致。

## V1.31 · 2026-12-24 · 创建账号班级目录仅保留「26级网安二区」并将测试学员统一归班（1.6.17 / 10617）

**需求**：管理员端创建账号页的「所在班级」删减为只有一个「26级网安二区」；「最近创建的账号」中此前用于测试的学员账号，班级统一改为「26级网安二区」。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端班级目录 | `yj-bff/v2-mobile-domain.js` | `CLASS_CATALOG` 删除「数据警务学院 · 2023 级」「网络安全学院 · 2023 级」，仅保留 `cls_2026_wa2`「26级网安二区」；`classCatalogOf()` 改为只统计目录内班级，不再从历史账号的旧 `classId` 反向扩充出旧班级选项；创建学员 / 教师的班级校验自然拒绝已下线旧班级；内置演示数据 `studentsMeta` 与示例 dept 同步改为 26级网安二区 |
| 离线引擎（混合包 / APK） | `exam-front-react/src/api/offlineDemo.ts`、`offlineDemoData.json` | `OFFLINE_CLASSES` 仅保留 26级网安二区；默认学员与 `CLASS_ROSTER` 班级改为 26级网安二区；排行榜 / 异常示例 dept 同步 |
| 页面文案 | `exam-front-react/src/pages/mobile/MobileAccountCreate.tsx`、`MobileProfile.tsx` | 创建页说明与提示改为「当前仅开放 26级网安二区」；「我的」页创建账号入口说明同步去掉「教师可挂多个班级」 |
| 种子与本地数据 | `yj-bff/seed.js`、`yj-bff/data/db.json`、`yj-bff/data/v2-domain.json` | 种子与本地学员账号（张予安 / 李明轩 / 王思远等）统一为 `cls_2026_wa2` / 26级网安二区 / `org_ns`，`studentsMeta` 补 `classId/className` |
| 线上数据迁移 | `/opt/yj-exam/yj-bff/data/db.json`、`v2-domain.json` | 9 个学员账号（张予安、李明轩、王思远、赵佳琪、liang、oyu、admin02、黄振轩、冯俞凯）的 `classId/dept/organizationId` 统一为 `cls_2026_wa2` / 26级网安二区 / `org_ns`；7 条 `studentsMeta` 同步；教师 / 管理员账号保持未分配班级不变 |
| 验收脚本 | `yj-bff/scripts/verify-admin-accounts.js`、`pw/verify-account-ui.cjs` | 断言改为班级目录仅 1 个班级、旧班级创建被拒、教师唯一任教班级；UI 增加「所在班级仅保留唯一选项」检查 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.17 / 10617 |

### 二、验证与发布

- `node yj-bff/scripts/verify-admin-accounts.js`：**10/10 PASS**（唯一班级目录、旧班级被拒、学员默认/显式归班、教师唯一任教班级、教师成员列表全部 `cls_2026_wa2`）。
- `node pw/verify-account-ui.cjs`（Web `dist`）：**32/32 PASS**——班级选项仅 1 个「26级网安二区」、学员/教师创建成功回执与 `/api/v1/me` 班级正确；截图 `output/verify-account-ui/` 已刷新。
- 线上接口校验：`GET /api/v1/v2/admin/account-options` 返回 `classes=[{id:'cls_2026_wa2',name:'26级网安二区',studentCount:9,teacherCount:0}]`，`defaultClassId=cls_2026_wa2`；`GET /api/v1/v2/admin/accounts` 中 9 个学员均为「26级网安二区」，3 个教师保持「未分配班级」。
- 产物：Web `dist/assets/index-BSxz24-a.js` + `index-ydl4JVYp.css`；混合包 `dist-app/assets/index-OhjKcDB8.js` + 同 CSS；APK `output/mobile-apk/yj-exam-1.6.17-hybrid-iptest.apk`（4,005,653 bytes，sha256 `8c34e67f5057f8bff2294f8db6bf4c93bf2e80c3cba173ad14c4bc06b66ef865`，包内 `assets/public` 与 `dist-app` 一致）。
- 部署：发布包 `deploy/out/yj-exam-20261224-224051.tar.gz`（WITH_DATA=0）已线上安装，服务 active、健康检查 OK，`/yj/login` 200 并引用 `index-BSxz24-a.js`；数据迁移前备份 `backup/db.json.20261224-224122`、`backup/class-migrate-20261224-224132.tar.gz`，代码回滚快照 `rollback/code-20261224-2241.tar.gz`；APK 已上传 `/opt/yj-exam/downloads/`，`http://<SERVER_IP>/download/yj-exam-1.6.17-hybrid-iptest.apk` 返回 200（4,005,653 bytes，sha256 与本地一致）。

## V1.30 · 2026-12-24 · 全局消除移动端点击/聚焦蓝色方框与系统点击高亮（1.6.16 / 10616）

**问题**：移动端（App 与手机网页）点击部分按钮、卡片入口、列表行后出现蓝色焦点方框，与之前底部导航栏的问题同类。
**根因**：底部导航栏此前只做了局部屏蔽；页面中仍有通用交互元素受浏览器/WebView 默认 `:focus` 焦点环、页面自定义 `:focus-visible` 蓝色描边（2px）、antd Button 的 `:focus-visible` 4px 蓝色描边，以及 Android 默认点击高亮影响。

### 改动
- `exam-front-react/src/mobile-kaoshibao.css`：在 `html.yj-mobile` 作用域下全局设置 `-webkit-tap-highlight-color: transparent`，并对所有元素的 `:focus` / `:focus-visible` 统一 `outline: none !important`（含 antd 按钮、标签页、分段器、开关、链接、`[role=button]`、`[tabindex]` 等），仅在移动端生效，不影响 PC 端键盘焦点样式。

### 验证与发布
- 新增验收脚本 `.workbuddy/tmp/verify-focus-ring.cjs`：三端 13 个页面共 407 个可点击元素检查，13/13 通过（元素聚焦后 outline 为 none、点击高亮透明；底部导航、创建账号页按钮/分段器真实点击后无焦点方框）。
- 回归：通知折叠 24/24、异常记录折叠 7/7、账号页 31/31、混合包账号登录 19/19。
- 版本 1.6.16 / 10616；Web `index-CgsRVhny.js` + `index-ydl4JVYp.css`（线上 md5 一致）；APK `output/mobile-apk/yj-exam-1.6.16-hybrid-iptest.apk`（4,006,294 字节，sha256 `3d3dbce4…6f885c25`）已上传并可公网下载。

## V1.29 · 2026-12-24 · 修复管理员新建账号在 App 登录页无法登录（1.6.15 / 10615）

**问题**：混合内测包中管理员「创建学员 / 教师账号」成功并显示初始密码，但退出后无法在 App 登录页登录。
**根因**：混合包（`VITE_OFFLINE_DEMO=true` + `VITE_DATA_SYNC=true`）创建账号走在线 BFF 写入服务端 `users`，而登录页只调用本地 `offlineLogin()` 查内置 3 个演示账号 + 手机 `localStorage` 的自定义账号；在线创建不回写本地库，故报「账号不存在」。另发现 `HYBRID_ADMIN_DELEGATE_RE` 漏放 `account-options`（班级选项 403 后回退离线目录）、在线创建失败会静默降级本地创建、前后端密码简单词规则不一致。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 在线账号优先登录 | `exam-front-react/src/pages/Login.tsx` | 混合包 `offlineDemo` 下先调在线 `/api/v1/auth/password/login`（5s 超时），成功后取 `/api/v1/me` 完整资料并缓存为本地离线身份；仅服务端拒绝或网络不可达时回退 `offlineLogin()`（内置演示账号仍可用）；错误提示区分在线拒绝 / 本机离线账号密码错误 / 断网无缓存 |
| 离线身份缓存 | `exam-front-react/src/api/offlineDemo.ts` | 新增 `offlineAdoptOnlineUser(account, password, profile)`：写入 `customUsers` + `passwords`，按服务端角色 / 权限 / 班级生成离线兼容用户，令牌 `offline_<id>`；`offlinePwdValid` 同步简单词规则；虚拟桥接 `vite.config.ts` / `vite-env.d.ts` 导出新函数 |
| 禁止创建静默降级 | `exam-front-react/src/api/request.ts` | `POST /api/v1/v2/admin/accounts` 在线失败直接抛出：业务校验错误原样展示，网络/鉴权失败提示「无法连接服务器，账号未创建」；不再回退本地离线创建造成假成功 |
| 密码策略对齐 | `exam-front-react/src/pages/mobile/MobileAccountCreate.tsx`、`yj-bff/v2-mobile-domain.js` | 前端校验与提示补充「不能以 yj2026 / password / admin / 123456 等简单词开头」；后端按 `checkPassword` 返回具体原因 |
| 班级选项放行 | `yj-bff/v2-mobile-domain.js` | `HYBRID_ADMIN_DELEGATE_RE` 增加 `account-options`，混合包管理员可取服务端班级目录，不再 403 回退离线目录 |
| 验收脚本 | `.workbuddy/tmp/accept-account-login.cjs`（新增） | 19 项：管理员创建学员/教师 → 退出 → 新账号登录成功且身份正确、在线错误密码提示、重复账号报错不落本地、弱密码前端拦截、断网回退内置/已缓存账号；截图 `output/verify-account-login/01~04-*.png` |

### 二、验收与发布

- 静态检查：`tsc --noEmit`、ESLint 通过；BFF `scripts/verify-admin-accounts.js` ALL PASS。
- UI 回归：新增验收 19/19；原有 `verify-notice-toggle.cjs` 24/24、`verify-anomaly-collapse.cjs` 7/7、`verify-account-ui.cjs` 31/31。
- 产物：Web `dist/assets/index-DE6QmIdO.js` + `index-XWFFIwPG.css`；混合包 `dist-app/assets/index-CPh6SiSi.js`；APK `output/mobile-apk/yj-exam-1.6.15-hybrid-iptest.apk`（4,006,131 bytes，sha256 `2089220c7382953e5e4f0cb51aac9e6f834cf1c59d283246fdbacac90158b6b7`）。
- 部署：发布包 `deploy/out/yj-exam-20261224-221618.tar.gz` 已上线（线上 dist md5 与本地一致，`/yj/login` 200，公网 APK 200，APK sha256 一致）；备份 `backup/db.json.20261224-221636`，回滚 `rollback/code-20261224-2216.tar.gz`。

## V1.28 · 2026-12-24 · 通知列表去掉重复的红色类型说明（1.6.14 / 10614）

**需求**：其他页面上与折叠改造前相同的重复红色说明一并清理；通知卡片已用红/橙标签标明类型与状态，标题里又重复同一段「【作弊告警·已自动交卷】」等前缀，需要去掉。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 标题去重工具 | `exam-front-react/src/utils/format.ts` | 新增 `cleanNoticeTitle()`：去掉通知标题开头的 `【作弊告警】` / `【作弊告警·已自动交卷】` / `【异常作答提醒】` / `【考试异常预警】` 类型前缀，保留「学员（学号）+ 事件正文」；无前缀标题原样返回 |
| 管理员端通知收件箱 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx` | 标题与 `aria-label` 改用 `cleanNoticeTitle(n.title)`，红色「作弊告警」标签 + 橙色状态标签只保留一份类型说明 |
| 教师端通知中心 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 标题与 `aria-label` 同样改用 `cleanNoticeTitle(n.title)`，与红色「考试作弊告警」等标签不再重复；个人页未读预览（无标签）仍保留原始标题 |
| 验收脚本 | `.workbuddy/tmp/verify-title-dedupe.cjs`（新增） | 5 项：管理员/教师端通知标题不含 `【` 前缀、保留学员与事件正文、红色类型标签仍在；截图 `output/verify-anomaly-collapse/03~04-*-title-cleaned.png` |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.14 / 10614 |

### 二、验证结果

- `npx tsc --noEmit`、`eslint`（改动 3 文件）均通过。
- `verify-title-dedupe.cjs`：**5/5 PASS**；`verify-notice-toggle.cjs`：**24/24 PASS**；`verify-anomaly-collapse.cjs`：**7/7 PASS**。
- 产物/部署：Web `dist/assets/index-C3HB7ICF.js`（md5 `f7c1eb4e…4a2d`）+ `index-XWFFIwPG.css`；混合包 `dist-app/assets/index-DSb1wPLk.js`；APK `output/mobile-apk/yj-exam-1.6.14-hybrid-iptest.apk`（4,004,650 bytes，sha256 `17b3e493…fd40`）；发布包 `deploy/out/yj-exam-20261224-211720.tar.gz` 已上线（`/yj/login` 200、线上 dist md5 与本地一致、公网 APK 200）。

## V1.27 · 2026-12-24 · 页面切换作弊记录折叠展示（1.6.13 / 10613）

**需求**：管理员端「AI 异常分析」页不要一屏平铺冗长的页面切换作弊记录详情；统一为与通知收件箱一致的整洁摘要行 + 下三角，点击后再看完整证据与处置按钮。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 页面切换作弊记录折叠 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx` | 每条记录默认仅显示一行摘要（「自动判定 · 页面切换 N 次」标签 + 状态标签 + 学员姓名（学号）+ 下三角），新增 `expandedRecords` 状态与 `toggleRecordExpand`；点击摘要行 / 键盘 Enter·Space 展开 `.notice-collapse-body`，展示考试与累计离开次数、首次离开与判定时间、自动交卷与得分、时间线、复核记录，以及「确认作弊 / 撤销误报」按钮（仅在未确认且未撤销时出现）；下三角旋转 180°，再次点击收起；卡片右上角改为「共 N 条 · 点击展开」提示，去掉重复的红色规则徽标 |
| 复用既有折叠样式 | `exam-front-react/src/mobile-kaoshibao.css` | 复用 `.notice-inbox-item / .notice-inbox-head / .notice-inbox-sum / .notice-inbox-caret / .notice-collapse-body / .notice-inbox-body / .notice-inbox-content / .notice-inbox-actions`，与通知收件箱视觉完全统一 |
| 验收脚本 | `.workbuddy/tmp/verify-anomaly-collapse.cjs` | 新增 7 项校验：默认折叠摘要、无下三角缺失、点击展开仅一条、详情信息完整、再次点击收起、无控制台报错；`pw/verify-notice-toggle.cjs` 24 项回归通过 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.13 / 10613 |

### 二、验证结果

- `npx tsc --noEmit` 通过；`eslint src/pages/mobile/MobileAnomalies.tsx` 0 error / 0 warning。
- `.workbuddy/tmp/verify-anomaly-collapse.cjs`：**7/7 PASS**（3 条记录默认折叠、摘要不暴露时间线与按钮、点击展开显示完整详情、下三角翻转、再次点击收起）；截图 `output/verify-anomaly-collapse/01-collapsed.png`、`02-expanded.png`。
- `pw/verify-notice-toggle.cjs`：**24/24 PASS**（通知收件箱折叠/已读回归未受影响）。

## V1.26 · 2026-12-24 · 学员默认班级改为「26级网安二区」（1.6.12 / 10612）

**需求**：学员的班级默认改为 26级网安二区。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端班级目录与默认值 | `yj-bff/v2-mobile-domain.js` | `CLASS_CATALOG` 新增首个班级 `cls_2026_wa2`「26级网安二区」并定义 `DEFAULT_STUDENT_CLASS_ID = 'cls_2026_wa2'`；`GET /api/v1/v2/admin/account-options` 的 `defaultClassId` 固定取 26级网安二区（目录缺失时才回退管理员所在班级 / 目录首个）；`POST /api/v1/v2/admin/accounts` 创建学员未传 `classId` 时同样默认落到 26级网安二区；原有「数据警务学院 · 2023 级」「网络安全学院 · 2023 级」班级保留，供已有账号与手工选择使用 |
| 离线引擎（混合包 / APK） | `exam-front-react/src/api/offlineDemo.ts` | `OFFLINE_CLASSES` 首位新增「26级网安二区」，离线账号选项与创建学员默认班级同步改为该班 |
| 创建账号页文案 | `exam-front-react/src/pages/mobile/MobileAccountCreate.tsx` | 默认班级标记由「默认与管理员一致」改为「默认班级」；页面说明改为「学员默认分到 26级网安二区」，底栏显示「学员默认班级：26级网安二区」 |
| 验收脚本 | `yj-bff/scripts/verify-admin-accounts.js`、`pw/verify-account-ui.cjs` | 默认班级断言改为 `cls_2026_wa2` / 26级网安二区；教师多班级用例改用「26级网安二区 + 网络安全学院 · 2023 级」 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.12 / 10612 |

### 二、验证结果

- `yj-bff/scripts/verify-admin-accounts.js`：**10/10 PASS**（本地与线上隔离环境均通过；默认班级为 26级网安二区；学员未传班级落到 `cls_2026_wa2` 且 `/api/v1/me` 返回「26级网安二区」；原 2023 班级可选可挂、教师班级隔离不变）。
- `pw/verify-account-ui.cjs`（Web `dist`）：**31/31 PASS**——创建页默认选中「26级网安二区 · 默认班级」，创建的学员登录后 `classId=cls_2026_wa2 / className=26级网安二区`，其余通知折叠、底部导航去焦点回归全部通过；截图 `output/verify-account-ui/` 已刷新。
- `tsc --noEmit` 通过；改动文件 eslint 0 error / 0 warning。
- 产物（随 1.6.12 / 10612 构建）：Web `dist/assets/index-Byed1vDw.js`（md5 `c76bb405…eee2`）+ `index-XWFFIwPG.css`；混合包 `dist-app/assets/index-CKPHLBwy.js` + 同 CSS；APK `output/mobile-apk/yj-exam-1.6.12-hybrid-iptest.apk`（4,004,364 bytes，sha256 `cff73eb5ddc3f762612f1911fd2840850aeb5967dfe0a293aa6d8284e006c94c`，包内 `assets/public` 与 `dist-app` 逐字节一致）。
- 部署：发布包 `deploy/out/yj-exam-20261224-131225.tar.gz`（1,273,720 bytes，WITH_DATA=0）已线上安装，服务 active、健康检查 OK；线上 `v2-mobile-domain.js`（md5 `d0e48574…9cee`）、`index.html`（md5 `7e09c054…4f9d`）、`index-Byed1vDw.js`（md5 `c76bb405…eee2`）与本地一致，`/yj/login` 200 并引用新 JS；APK 已复制到 `/opt/yj-exam/downloads/`，`http://<SERVER_IP>/download/yj-exam-1.6.12-hybrid-iptest.apk` 返回 200（4,004,364 bytes，sha256 与本地一致）。

## V1.25 · 2026-12-24 · 通知收件箱折叠展开 / 三端底部导航去焦点蓝框 / 管理员端创建学员·教师账号（1.6.11 / 10611）

**需求**：① 优化管理员端「考试监测 / AI 异常分析」页面 UI，更整洁、只突出重点——通知收件箱把详细内容隐藏，点击下三角展开全部内容；② 优化各端底部蓝色导航点击后出现蓝色方框（焦点框 / 点击高亮）的问题；③ 管理员端新增创建学员、教师账号功能：依次填写姓名 → 账号 → 所在班级，默认创建学员账号且与管理员自己的班级一致，管理员端不另设/新建班级，教师端可挂多个班级。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 管理员端通知收件箱 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx`、`src/mobile-kaoshibao.css` | 通知收件箱改为默认折叠：每条仅显示类型标签（作弊告警 / 系统通知）+ 状态标签（已确认作弊 / 已撤销（误报）/ 已自动交卷 · 待复核 / 待复核）+ 两行截断标题 + 下三角（`.notice-inbox-head` 带 `role=button`、`aria-expanded`，支持点击与键盘展开）；展开后显示全部通知内容、考试标题 · 状态与操作按钮（撤销误报 / 标记已读），下三角旋转 180°；标题栏保留未读数徽标与「全部已读」 |
| 三端底部导航去焦点框 | `exam-front-react/src/mobile-kaoshibao.css` | `.m-tabbar` 及其链接/按钮 `-webkit-tap-highlight-color: transparent`、`.kb-tab / .m-tab` 在 `:focus / :active / :focus-visible` 下统一 `outline: none`、`box-shadow: none`、`border: none`，消除点击后残留的蓝色方框（管理员 / 学员 / 教师三端共用同一外壳） |
| 后端 · 班级与账号接口 | `yj-bff/v2-mobile-domain.js` | 新增 `CLASS_CATALOG`（数据警务学院 · 2023 级 `cls_2023_dp` / 网络安全学院 · 2023 级 `cls_2023_ns`）、`classCatalogOf(DB)`（内置目录 + 从 `DB.users` 统计学员/教师人数）、`classIdsOfUser / classInfoOf`（教师多班级取 `classIds` 数组）、`studentClassIdOf / studentClassNameOf`；`teacherClassScope(me)` 限定教师端只看到所挂班级（管理员与未挂班教师不缩小范围），`buildClassData(s, classIds)` 按班级过滤学生统计并把 `students` 补 `classId/className`；新增 `GET /api/v1/v2/admin/account-options`（可选班级、管理员默认班级、角色与密码策略）、`GET /api/v1/v2/admin/accounts`（最近创建的学员/教师账号，不回传 `passwordHash`）、`POST /api/v1/v2/admin/accounts`（校验姓名、账号格式与重复、弱密码；学员未传班级默认与管理员一致；学员同步写入 `studentsMeta`；教师写入 `classIds`；返回一次性初始密码并写审计与同步事件）；混合包在线委派白名单放行 `accounts` 路由 |
| 后端 · 会话与教师范围 | `yj-bff/server.js`、`yj-bff/v2-mobile-domain.js` | `/api/v1/me` 新增 `classId / classIds / className / classNames`；教师端 `GET /teacher/overview`、`/teacher/members` 按 `teacherClassScope` 过滤并返回 `classScope`（挂班教师不走全局缓存） |
| 前端 · 创建账号页 | `exam-front-react/src/pages/mobile/MobileAccountCreate.tsx`（新增）、`src/routes.tsx`、`src/pages/mobile/MobileProfile.tsx`、`src/pages/mobile/MobileTeacherOverview.tsx`、`src/api/index.ts`、`src/types/api.ts`、`src/api/request.ts`、`src/mobile-kaoshibao.css` | 管理员「我的」页新增「创建学员 / 教师账号」入口（仅管理员可见，另有「批量导入账号」入口）；创建页表单顺序为 **姓名 → 账号 → 所在班级**：身份分段（学员账号 / 教师账号），班级从现有列表选择（学员单选、教师可多选挂多个班级，不提供新建班级），学员默认选中与管理员一致的班级并标注「默认与管理员一致」；密码选填（留空自动生成 14 位强密码）；提交成功展示回执卡（姓名、账号、身份、所在班级、初始密码仅显示一次）并可复制 / 继续创建，下方列出最近创建的账号；新增接口 `v2AdminAccountOptions / v2AdminAccounts / v2CreateAdminAccount`；`SessionUser` 增加班级字段；个人页/教师首页展示所在或任教班级 |
| 离线引擎（混合包 / APK） | `exam-front-react/src/api/offlineDemo.ts` | 离线引擎实现账号选项 / 账号列表 / 创建账号（同一套校验规则、生成初始密码并写入本地账号库，新账号可离线登录），离线会话返回班级字段，教师按所挂班级限制范围 |
| 验收脚本 | `yj-bff/scripts/verify-admin-accounts.js`（新增）、`pw/verify-account-ui.cjs`（新增）、`pw/verify-notice-toggle.cjs`（适配折叠 UI） | 后端接口 10 项、账号 UI 31 项、通知回归 24 项 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.11 / 10611 |

### 二、验证结果

- `yj-bff/scripts/verify-admin-accounts.js`（隔离数据目录 + 临时端口）：**10/10 PASS**——账号选项与默认班级、创建学员默认与管理员同班且初始密码可登录、创建教师可挂多个班级、重复账号/账号格式/弱密码/必填校验、教师单班仅看本班与多班看并集、新账号 `/api/v1/me` 返回班级、审计落库；**线上隔离环境复跑同样 10/10 PASS**（临时校验账号改为管理员新建，避免线上已轮换的种子口令影响用例）。
- `pw/verify-account-ui.cjs`（隔离 BFF + Web `dist`，Playwright 390×844）：**31/31 PASS**——管理员「我的」页入口可见、表单顺序为姓名 → 账号 → 所在班级、学员班级默认「数据警务学院 · 2023 级 · 默认与管理员一致」且无新建班级入口、教师可勾选多个班级、创建成功回执展示一次性初始密码、新学员/新教师可用初始密码登录；三端底部导航点击后无焦点框（`outline-style: none`）；通知收件箱默认折叠仅显示标签与截断标题，点击下三角展开全部内容与操作按钮；截图 `output/verify-account-ui/01~07`。
- `pw/verify-notice-toggle.cjs`（回归）：**24/24 PASS**（管理员端按新折叠 UI 逐条展开后校验、教师端既有 `.notice-collapse` 行为保持）。
- `tsc --noEmit` 通过；`node --check yj-bff/v2-mobile-domain.js yj-bff/server.js` 通过；改动文件 `eslint` 0 error / 0 warning（全量 `eslint src` 仅余 `MobileWorkbench.tsx` / `paperScorePlan.ts` 既有历史错误）。
- 产物（随 1.6.11 / 10611 构建）：Web `dist/assets/index-aoqpfPGW.js`（md5 `6981b6c4…1ff4c`）+ `index-XWFFIwPG.css`（md5 `f1a7a444…731e`）；混合包 `dist-app/assets/index-46aAyd0b.js` + 同 CSS；APK `output/mobile-apk/yj-exam-1.6.11-hybrid-iptest.apk`（4,004,311 bytes，sha256 `3d228e346ff505228d940935934c64569056b5a77c5a95cfa772cc43052e3601`，versionName 1.6.11 / versionCode 10611，包内 `assets/public` 与 `dist-app` 逐字节一致）。
- 部署：发布包 `deploy/out/yj-exam-20261224-123033.tar.gz`（1,273,207 bytes，WITH_DATA=0）；线上（<SERVER_IP>）已更新为 1.6.11——备份 `backup/db.json.20261224-123059`、回滚快照 `rollback/code-20261224-1230.tar.gz`，服务 active、健康检查 OK，`/yj/login` 引用 `index-aoqpfPGW.js` + `index-XWFFIwPG.css`；线上 `server.js`（md5 `29489cd5…3172`）、`v2-mobile-domain.js`（md5 `29b99308…74f0`）、`index.html`（md5 `5b8292b9…1d7a`）、JS/CSS 与本地一致；APK 已复制到 `/opt/yj-exam/downloads/`，`http://<SERVER_IP>/download/yj-exam-1.6.11-hybrid-iptest.apk` 返回 200（4,004,311 bytes，sha256 与本地一致）。

## V1.23 · 2026-12-23 · 学员端刷题退出保留进度与做题痕迹，「继续刷题」恢复至退出前题目

**需求**：学生端刷题时若已做了几道题后退出，需保留刷题进度与做题痕迹；再次点击「继续刷题」时直接进入退出前所在的那道题，前面做过的题目带着自己的作答痕迹（选中项红/绿判定、解析）与答题卡记录。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端刷题会话 | `yj-bff/v2-mobile-domain.js` | `practiceProgress[uid][bankId]` 新增 `session`（`lastQuestionId` / `lastIndex` / `answers` / `results` / `clientAt`）：首次作答写入首次判定与最新选择，重选（`checkOnly`）只更新最新选择与最新判定、不重复记成绩与错题；`POST /practice` 支持 `index`、`clientAt` 并回写位置；`GET /questions` 新增 `progress`（退出位置 + 当前题单内的作答答案与首次判定/参考答案/解析，未作答题不下发答案）；新增 `PUT /session` 保存退出位置与未提交草稿、`DELETE /session` 供「再刷一轮」清空本轮痕迹（保留累计练习进度）；升级前只有 `practicedIds/correctIds` 的历史进度按错题本 `myLastAnswer` 回填一次做题痕迹并把续刷位置定位到第一道未练题；`clientAt` 防乱序，较早动作的补发请求不覆盖较新位置与选择 |
| 前端刷题页 | `exam-front-react/src/pages/mobile/MobilePractice.tsx` | 加载题目时按接口 `progress` 还原当前题号、最新作答、首次判定与最新判定（选项红/绿高亮、结果条、解析、答题卡已做统计）；顶部显示「已恢复上次刷题进度：已做 N 题并保留做题痕迹，从第 X 题继续」；切题 / 改答案防抖保存会话（写请求串行排队，作答上报携带当前题号），页面隐藏、`pagehide` 与返回卸载时 `keepalive` 兜底保存 |
| 首页入口 | `exam-front-react/src/pages/mobile/MobileHall.tsx` | 「继续刷题」直接进入并恢复上次进度；「再刷一轮」先清空上一轮会话痕迹再进入，从第 1 题重新开始 |
| 前端接口 / 请求层 | `exam-front-react/src/api/index.ts`、`src/api/request.ts`、`src/api/aiChannel.ts` | 新增 `v2PracticeSaveSession`、`v2PracticeResetSession`；`v2PracticeSubmit` 支持 `index/clientAt`；请求封装与混合包在线通道支持 `keepalive` |
| 离线演示 | `exam-front-react/src/api/offlineDemo.ts` | 离线引擎同步实现刷题会话（历史进度回填、作答/重选写会话、`PUT/DELETE /session`、题目接口返回 `progress`），断网 / 离线 APK 同样可恢复 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.10 / 10610 |
| 验收脚本 | `yj-bff/scripts/verify-practice-resume.js`（新增）、`pw/verify-practice-resume.cjs`（新增）、`pw/verify-practice-resume-offline.cjs`（新增） | 后端接口 19 项、Web 浏览器 21 项、离线混合包 13 项 |

### 二、验证结果

- `yj-bff/scripts/verify-practice-resume.js`：**19/19 PASS**（历史进度回填与续刷定位、首次作答保留历史痕迹、重选不改首次判定/不重复计数、会话保存与草稿恢复、`clientAt` 防乱序、再刷一轮清空且不回填、累计进度保留、评分字段与角色权限校验）。
- `pw/verify-practice-resume.cjs`（隔离 BFF + Web `dist`，Playwright 390×844）：**21/21 PASS**。还原截图现场（第02周已练 3 题）→ 首页「已练 3/420 题 / 继续刷题」→ 点击直接到第 4 题并提示恢复 3 题 → 上一题回看第 1/2/3 题分别保留红色错误选择与绿色正确选择、判定条与参考答案解析 → 答题卡「已做 3/50 题」且 1/2 红、3 绿、4 灰 → 作答第 4 题后切到第 5 题退出 → 首页变「已练 4/420 题」→ 继续刷题直接回第 5 题、回看第 4 题保留 F 标红与解析 → 第 5 题答对后刷新仍停在第 5 题且绿色痕迹保留 → 未作答连点到第 7 题退出后再进停在第 7 题、答题卡「已做 5/50 题」；全程无控制台报错；截图 `output/verify-practice-resume/`。
- `pw/verify-practice-resume-offline.cjs`（断网加载混合包 `dist-app`，离线引擎 + localStorage）：**13/13 PASS**（历史 3 题恢复、答对绿/答错红、答题卡统计、退出再进回第 5 题、第 4 题痕迹保留、本地会话落盘）；截图 `output/verify-practice-resume-offline/`。
- 产物：Web `dist/assets/index-CgFl_YdF.js` + `index-DnOJfYpF.css`；混合包 `dist-app/assets/index-gb3eZwVj.js` + `index-DnOJfYpF.css`；APK `output/mobile-apk/yj-exam-1.6.10-hybrid-iptest.apk`（3,997,929 bytes，sha256 `d55ac07f…e8d880`，包内 `assets/public` 与 `dist-app` 逐字节一致）。
- 部署：发布包 `deploy/out/yj-exam-20261223-170354.tar.gz`（WITH_DATA=0）；线上（<SERVER_IP>）已更新为 1.6.10（`/yj/login` 引用 `index-CgFl_YdF.js` + `index-DnOJfYpF.css`，JS/CSS 与 `v2-mobile-domain.js` md5 与本地一致，备份 `backup/db.json.20261223-170427`、回滚快照 `rollback/code-20261223-1704.tar.gz`，服务 active、健康检查 OK）；APK 已上传 `/opt/yj-exam/downloads/`，下载地址 `http://<SERVER_IP>/download/yj-exam-1.6.10-hybrid-iptest.apk`（200，3,997,929 bytes，sha256 与本地一致）。

## V1.24 · 2026-12-23 · 管理员发布试卷设置考试时间（开始 / 截止）并同步学生端（随 1.6.10 构建发布）

**需求**：管理员端页面点击发布试卷时，可以设置考试的时间（起始时间与截止时间）；基于该需求修改，并同步到学生端，学生端的考试开始、考试结束、截止与管理员端保持同步。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端 · 试卷库发布/调时 | `yj-bff/v2-mobile-domain.js` | 新增 `parseExamSchedule(rawStart, rawEnd)`：缺省起始为当前时间、截止为 +48 小时，格式错误返回 400 `VALIDATION_ERROR`（「起始时间格式不正确，请重新选择」/「截止时间格式不正确，请重新选择」/「截止时间必须晚于起始时间」），统一归一化为 ISO 8601（UTC）；`POST .../library/:id/publish` 发布前校验并写入 `entry.startAt/endAt` 与关联考试 `examMeta`，`exam.published` 事件携带 `startAt/endAt`；新增 `PATCH .../library/:id/schedule` 仅已发布试卷可调（未发布 `BUSINESS_ERROR`、缺字段 400「请设置考试开始时间和截止时间」），同步更新 `entry`、`s.boundExams`、`DB.exams`，并按新截止重算进行中答卷 `deadlineAt = min(startedAt + duration, endAt)`，广播 `exam.status`（`status:'published'`, `startAt/endAt`, `scheduleUpdated:true`），审计文案记录调整前后时间与受影响答卷数；`GET .../library` 对旧条目缺时间时从 `boundExams` 回填；`GET /api/v1/v2/student/banks` 章节新增 `examStartAt`（已有 `examEndAt`） |
| 后端 · 主服务时间口径 | `yj-bff/server.js` | 新增 `windowStartMs/windowEndMs` 按毫秒时间戳比较（避免 `+08:00` 与 `Z` 混用字典序误判）、`examPhaseOf(exam, nowMs)` 输出 `upcoming / ongoing / ended`；`unlockState` 锁定文案改为「尚未到考试开始时间」「考试已结束」；`examCard` 增加 `phase`；`/api/v1/hall` 增加 `serverNow` 供客户端校准时钟；开考接口继续按服务端时钟拦截未开始/已结束后开考 |
| 前端 · 管理员端发布/调时 | `exam-front-react/src/pages/mobile/MobileWorkbench.tsx`、`src/mobile-kaoshibao.css`、`src/api/index.ts` | 点击「发布试卷」不再弹二次确认，改为底部抽屉设置「考试开始时间 / 考试截止时间」（`datetime-local`，分钟精度，提交 `toISOString()`）；提供截止快捷设置（2 小时 / 1 天 / 2 天 / 7 天，以所选开始时间 +N 小时）；抽屉内校验必填与「截止时间必须晚于开始时间」并阻止提交；已发布试卷卡片显示「考试时间：开始 ~ 截止」与「修改时间 / 设置时间」按钮，复用同一抽屉（`PATCH .../schedule`）；脚注说明「答卷截止时间取『开考 + 时长』与『考试截止时间』中较早者」；新增接口 `v2AdjustLibraryPaperTime` |
| 前端 · 学生端同步 | `exam-front-react/src/pages/mobile/MobileHall.tsx`、`MobileExamDetail.tsx`、`src/pages/Hall.tsx`、`src/pages/ExamDetail.tsx` | 大厅主卡按服务端 `serverNow` 校准本地时钟每 10 秒计算阶段：显示「未开始 / 考试进行中（进行中并已有答卷时显示『继续考试 →』）/ 已结束 / 待考 n/N」并展示「开始 / 截止」时间；考试详情「开放时间」拆为「开始时间」「截止时间」两格，按服务端 `unlocked/lockReason` 展示「尚未到考试开始时间 / 考试已结束」并置灰按钮；`useSyncRefresh(['exam.published','exam.status'])` 收到管理员发布/调时后自动刷新，到开始/截止边界自动刷新一次；PC 端大厅与详情同步展示开始/截止时间 |
| 离线引擎（混合包 / APK） | `exam-front-react/src/api/offlineDemo.ts` | 新增 `offlineScheduleOf` / `offlineExamPhase`：大厅与详情返回 `phase/unlocked/lockReason/serverNow`，未开始/已结束拒绝开考；试卷库列表/预览/入库/发布支持 `startAt/endAt`，新增离线 `PATCH .../library/:id/schedule` 同步更新本地 `boundExams` 与进行中答卷截止；学生题库章节带 `examStartAt/examEndAt` |
| 验收脚本 | `yj-bff/scripts/verify-exam-schedule.js`（新增）、`pw/verify-exam-schedule-ui.cjs`（新增） | 后端接口 8 项、管理员端/学生端浏览器 29 项 |

### 二、验证结果

- `yj-bff/scripts/verify-exam-schedule.js`：**8/8 PASS**（隔离数据目录 + 临时端口）——发布参数校验（格式错误/截止不晚于开始/等于均 400 且保持待发布）、发布带时间后试卷库/学生大厅/详情/学生题库周考同步且未开始禁考、调整至开放窗口后各端同步并可开考（答卷截止 = min(开考+20 分钟, 截止)）、缩短截止后进行中与新开考答卷截止均同步新截止、截止调到过去后阶段 `ended`/锁定/未开考拒绝/进行中答卷自动交卷且保存返回 409 `DEADLINE_EXCEEDED`、延长截止不突破考试时长上限、调整接口全量参数校验、旧数据缺少时间从关联考试回填。**线上隔离环境复跑同样全部通过**。
- `pw/verify-exam-schedule-ui.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 管理员与学生双端）：**29/29 PASS**。管理员：试卷库卡片「发布试卷」→ 抽屉含开始/截止输入、快捷截止与口径说明 → 截止早于/等于开始提示错误且不发布 → 快捷「1 天」= 开始 +24 小时 → 发布成功卡片显示「考试时间：… ~ …」与「修改时间」；学生端：大厅主卡显示与管理员一致的开始/截止时间与「未开始」→ 详情分别显示开始时间/截止时间、开考按钮置灰提示「尚未到考试开始时间」；管理员「修改时间」抽屉预填当前设置 → 调整到开放窗口保存 → 学生**不刷新页面**自动同步新时间、按钮自动解锁为「开始考试」、大厅主卡同步；管理员把截止调到过去 → 学生大厅显示「已结束」并同步最终时间、详情按钮置灰提示「考试已结束」；两端无控制台报错。截图 `output/verify-exam-schedule/`。
- `tsc --noEmit` 通过；`eslint src` 仅既有历史错误（`PaperScoreType`/`aiEvalStatus`/`aiEvalNote`/`paperScorePlan.ts` 未使用变量，与本次改动无关）。
- 产物（随 1.6.10 / 10610 构建）：Web `dist/assets/index-D2h0seDL.js`（md5 `a78bcba1…7fbc`）+ `index-DnOJfYpF.css`；混合包 `dist-app/assets/index-5emaemdy.js` + 同 CSS；APK `output/mobile-apk/yj-exam-1.6.10-hybrid-iptest.apk`（3,997,854 bytes，sha256 `a1b0b433b9c9701e6cfa2812211f3a2215bc8c4bc641dc670a01970076f4541f`，versionCode 10610 / versionName 1.6.10，包内 `assets/public` 与 `dist-app` 逐字节一致）。
- 部署：发布包 `deploy/out/yj-exam-20261223-165945.tar.gz`（1,259,914 bytes，WITH_DATA=0）已线上安装（备份 `backup/db.json.20261223-170017`，回滚快照 `rollback/code-20261223-1700.tar.gz`，健康检查 OK）；线上 `server.js`（md5 `00bebd8f…b0e9`）、`v2-mobile-domain.js`（md5 `afb4f8ec…c25c`）、`index.html`（`f9a48a3f…980d`）、JS/CSS 均与本地一致；`/yj/login` 200 且引用新资源；APK 已复制到 `/opt/yj-exam/downloads/`，`http://<SERVER_IP>/download/yj-exam-1.6.10-hybrid-iptest.apk` 返回 200（3,997,854 bytes，sha256 与本地一致）。

## V1.22 · 2026-12-22 · 截止时间强制生效、试卷库撤回/归档/删除、上传解析防串周

**需求**：学生超时后不得继续答题；试卷库补齐撤回、归档、删除；上传题库包解析不得串周，并可生成、发布试卷到学生端。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 截止时间 | `yj-bff/server.js`、`src/pages/Answer.tsx`、`src/pages/mobile/MobileAnswer.tsx`、`src/api/request.ts`、`src/api/offlineDemo.ts`、`src/types/api.ts` | 有效截止取 `min(答卷 deadlineAt, 场次 endAt)`；超时写答案返回 `409 DEADLINE_EXCEEDED` 并自动交卷；超时交卷忽略请求体答案仅按已存答案判分；后台巡检定时交卷；前端倒计时归零锁定并自动交卷一次 |
| 试卷库 | `yj-bff/v2-mobile-domain.js`、`src/pages/mobile/MobileWorkbench.tsx`、`src/api/index.ts`、`src/api/offlineDemo.ts`、`src/mobile-kaoshibao.css` | 新增撤回 / 归档 / 撤回归档 / 删除接口与按钮（二次确认）；「正常试卷 / 已归档」切换；有答卷禁止撤回和删除、只能归档；归档已发布试卷同步从学生端大厅下架；删除为软删除并从列表与详情隐藏 |
| 上传解析 | `yj-bff/zip-plan-parser.js`、`yj-bff/v2-mobile-domain.js` | 纯 JS 解析 ZIP（store/deflate、UTF-8/GBK 文件名、忽略 `__MACOSX`）；支持 `第N周` / `第一周` / `Week01` / 扁平与子目录 / 多周单文件分节；题目按 `Wxx-` 题号前缀复核归周、周内去重并固定题型顺序；清理题干残留分隔符与答案粗体；损坏包返回 400 友好提示 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.9 / 10609 |
| 验收脚本 | `yj-bff/scripts/verify-deadline.js`、`yj-bff/scripts/verify-plan-upload.js` | 截止时间 4/4 PASS；上传解析 10 项 + 全链路 8 项 18/18 PASS |

### 二、影响与验证

- `verify-deadline.js` 4/4 PASS（场次截止截断拒写、迟到答案忽略、巡检自动交卷、正常交卷不受影响）。
- `verify-plan-upload.js` 18/18 PASS（多周多格式解析、错放题归回原周、重复题去重、多周单文件分节、损坏包 400；上传 13 周包→13 套题库→草稿→发布→学生大厅→开考交卷→试卷库发布）。
- 真实 5460 题（13 周×420）往返解析无串周，题干/选项/答案/解析 0 差异。
- 后端改动随发布包上线并重启 `yj-exam`，线上 `/yj/` 与 `/yjapi/` 生效。
- 混合包 `dist-app/assets/index-BT1f3MfD.js` + `index-XB-aR71S.css`；APK `output/mobile-apk/yj-exam-1.6.9-hybrid-iptest.apk`（3,992,715 bytes，sha256 `dd25be99…df8b67`，versionCode 10609 / versionName 1.6.9，包内资源与 dist-app 一致）；APK 已上传至线上 `/opt/yj-exam/downloads/`，下载地址 `http://<SERVER_IP>/download/yj-exam-1.6.9-hybrid-iptest.apk`（nginx 新增 `/download/` 静态别名，不随发布包覆盖）。

## V1.21 · 2026-12-22 · 教师端消息通知卡片默认收起，点击下三角展开详情

**需求**：教师端「消息通知」页需要更整洁：每条通知默认只展示红框内的「题型标签 + 标题 + 下三角箭头」，隐藏正文、考生 / 考试明细、时间与操作按钮；点击下三角（或标题行）展开完整详情，再次点击收起。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 教师端页面 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 新增 `expandedIds` 与 `toggleExpand`，卡片默认全部收起、支持多张独立展开 / 收起；卡片头部改为 `role="button"` + `tabIndex=0` + `aria-expanded` / `aria-label`（支持点击、回车、空格），头部为「标签 + 未读 + 下三角」元信息行与完整标题；收起时不渲染正文、管理员反馈、作弊 / 异常作答明细、学员来源、时间与「确认作弊 / 标记已跟进」按钮，展开后完整显示；展开状态下点「标记已跟进 ↔ 已跟进」不收起卡片 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.notice-collapse`、`.kb-exam-top.notice-collapse-head`（元信息行 + 标题纵向排布）、`.notice-collapse-meta`、`.notice-caret`（右对齐，展开旋转 180° 并变主题色）、`.notice-collapse-body` 淡入动画；收起态保留完整标题不截断 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.8 / 10608 |
| 验收脚本 | `pw/verify-notice-collapse.cjs`（新增） | 覆盖初始收起、箭头旋转、单张 / 多张展开收起、展开后标记跟进切换、全部已读、筛选切换与无控制台报错 |

### 二、验证结果

- `pw/verify-notice-collapse.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 触摸视口）：**19/19 PASS**。覆盖 6 张卡片默认全部收起（无正文 / 元信息 / 时间 / 跟进按钮）、每张都有下三角箭头、收起卡片仅保留标签行与标题（最长标题卡片高 115px）、点击首张展开并出现正文与「标记已跟进」且箭头旋转 `aria-expanded=true`、其余卡片保持收起、第二张可独立展开、再次点击首张收起不影响第二张、展开卡片内「标记已跟进 ↔ 已跟进」切换后保持展开、作弊告警展开显示考生 / 考试 / 触发方式、再次点击标题行可收起、「全部已读」后全部已跟进且已展开卡片保持展开、切换「错题重写逾期」筛选正常；截图 `output/verify-notice-collapse/`。
- 产物：Web `dist/assets/index-BTlocZhD.js` + `index-SgTMJg8w.css`；混合包 `dist-app/assets/index-BPiminMY.js` + `index-SgTMJg8w.css`；APK `output/mobile-apk/yj-exam-1.6.8-hybrid-iptest.apk`（3,989,606 bytes，sha256 `cc1db65e…e09fae`，包内资源与 dist-app 一致）；发布包 `deploy/out/yj-exam-20261222-184655.tar.gz`。线上（<SERVER_IP>）已更新为 `index-BTlocZhD.js` + `index-SgTMJg8w.css`，公网 CSS md5 与本地一致。

## V1.20 · 2026-12-22 · 消息通知：已跟进可再次点击恢复未读 + 新增「全部已读」

**需求**：教师端「消息通知」/ 管理员端「通知收件箱」中，点击「标记已跟进 / 标记已读」后还可再次点击已跟进状态，恢复为未读并回到原来的「标记已跟进」按钮；同时新增「全部已读」按钮，一键把所有未读通知标为已跟进 / 已读。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端接口 | `yj-bff/v2-mobile-domain.js` | ① `POST /api/v1/v2/teacher/notices/:id/read` 与 `POST /api/v1/v2/admin/notices/:id/read` 支持 body `{ read: false }` 取消已读（`read=false`、`readAt=null`），默认/`read:true` 仍为标记已读，切换后广播 `notice.read` 同步事件（含 `read` 状态）；② 新增 `POST /api/v1/v2/teacher/notices/read-all` 与 `POST /api/v1/v2/admin/notices/read-all`：把所有未读通知置为已读（保留已有 `readAt`），返回 `{ updated, unreadCount }`，教师端同步清 `teacher:overview` 缓存并广播 `notice.read`（`all:true`）|
| 前端接口 | `exam-front-react/src/api/index.ts` | `v2ReadTeacherNotice(id, read=true)`、`v2ReadAdminNotice(id, read=true)` 传入 `{ read }`；新增 `v2ReadAllTeacherNotices()`、`v2ReadAllAdminNotices()` |
| 教师端页面 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 「标记已跟进」改为可切换：未读时为蓝色「标记已跟进」按钮，已跟进时为绿色可点击「已跟进」按钮（`aria-pressed`），再次点击恢复未读；通知中心头部新增「全部已读」按钮（一键标为已跟进，全部已跟进时置灰，处理中禁用）；未读角标全部已读后显示「全部已跟进」 |
| 管理员端页面 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx` | 通知收件箱「标记已读」同样改为可切换（未读蓝色「标记已读」↔ 已读绿色可点击「已读」）；收件箱头部新增「全部已读」按钮，一次把全部未读标为已读 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.kb-pill-btn.done`（已跟进/已读绿色胶囊按钮）、`.kb-pill-btn:disabled`、`.notice-head-ops`（头部操作行）、`.notice-read-all`（全部已读按钮） |
| 离线演示 | `exam-front-react/src/api/offlineDemo.ts` | 离线模式同步支持 `read:false` 取消已读与教师端/管理员端 `read-all` 全部已读 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.7 / 10607 |
| 验收脚本 | `pw/verify-notice-toggle.cjs`（新增） | 教师端 + 管理员端标记切换、全部已读、服务端状态校验 |

### 二、验证结果

- 新增 `pw/verify-notice-toggle.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 触摸视口）：**24/24 PASS**。覆盖教师端初始 5 未读/6 条与已跟进卡片可点击按钮、点「标记已跟进」→「已跟进」且服务端 `read=true`、再次点击「已跟进」→「标记已跟进」且服务端 `read=false`、「全部已读」一次标完 6 条（服务端 `unreadCount=0`）且按钮置灰、全部已读后单独点「已跟进」恢复 1 条未读再「全部已读」清零；管理员端收件箱初始 3 条未读、单条「标记已读」↔「已读」切换、服务端 `unreadCount` 3→2→3、「全部已读」3 条全部已读并置灰、恢复单条未读后再全部已读；两端均无控制台报错。截图 `output/verify-notice-toggle/`。
- 构建与发布：Web `dist/assets/index-CMrWvzIM.js` + `index-V_dzO8UR.css`；混合包 `dist-app/assets/index-CXtsWJjH.js`；APK `output/mobile-apk/yj-exam-1.6.7-hybrid-iptest.apk`（3,989,233 bytes，sha256 `51f49743…537172`）；发布包 `deploy/out/yj-exam-20261222-170159.tar.gz` 已线上安装（备份 `db.json.20261222-170214`、回滚 `code-20261222-1702.tar.gz`），健康检查 OK，线上 JS/CSS md5 与本地一致且包含 `read-all` 新接口与样式。

## V1.19 · 2026-12-22 · 按题库选题新增题型筛选（全部 / 单选 / 多选 / 判断 / 论述）

**需求**：管理员端「按题库题目出题」选题抽屉新增按题型筛选功能：点击「判断」只出现判断题、点击「单选」只出现单选题、点击「多选」只出现多选题，方便勾选组卷。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 前端页面 | `exam-front-react/src/pages/mobile/MobileWorkbench.tsx` | 选题抽屉新增题型筛选：`全部 / 单选 / 多选 / 判断 / 论述` 胶囊（显示各题型题量，0 题禁用），默认「全部」；筛选后列表只渲染对应题型，题号保留题库原始序号（本题库：判断第 1~200 题、单选第 201~300 题、多选第 301~400 题、论述第 401~420 题）；切换筛选收起已展开详情并回到列表顶部；已勾选题目跨筛选保留，底部已选计数与组卷范围不变；打开抽屉 / 切换来源题库重置为「全部」；顶部说明与列表底部文案随筛选同步，筛选题为 0 时展示空态提示 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.paper-pick-filter-bar`（吸顶横排，滚动时固定在抽屉内容顶部）、`.paper-pick-filters`（横向滚动）、`.paper-pick-chip`（胶囊按钮，选中蓝底白字，390px 宽度下 5 个筛选项全部可见） |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.6 / 10606，同步 Android 版本号 |
| 验收脚本 | `pw/verify-question-filter.cjs`（新增）、`pw/verify-question-picker-hybrid.cjs`（补充混合包筛选检查） | 覆盖筛选栏计数、逐题型筛选、题号、吸顶、跨筛选保留勾选、组卷分组 |

### 二、验证结果

- 新增 `pw/verify-question-filter.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 触摸视口）：**21/21 PASS**。覆盖筛选栏 5 个胶囊及题量（全部 420 / 单选 100 / 多选 100 / 判断 200 / 论述 20）、默认全部 420 题、点击「判断」仅显示 200 道判断题且题号为第 1~200 题、点击「单选」仅显示 100 道单选题（第 201~300 题）、点击「多选」仅显示 100 道多选题（第 301 题起）、点击「论述」仅显示 20 道论述题、筛选栏滚动吸顶、筛选后查看详情、切换筛选收起详情且保留已勾选（判断/单选/多选/论述各 1 题）、切回「全部」420 题且原题号位置保持勾选、直接组卷进入题序抽屉并按 单选→多选→判断→论述 分组各 1 题；截图 `output/verify-question-filter/`。
- 回归：`pw/verify-question-picker.cjs` **30/30 PASS**（420 题全量加载、题号连续、详情、圆框勾选、跨题型组卷、题序、试卷库预览发布落库）；`pw/verify-question-picker-hybrid.cjs` **11/11 PASS**（混合包增加筛选栏 5 项、点「判断」仅 200 道判断题、切回「全部」恢复 420 题）。
- 构建与发布：Web `dist/assets/index-CJr-92xZ.js` + `index-DfsPYnSw.css`；混合包 `dist-app/assets/index-JQrynwk_.js`；APK `output/mobile-apk/yj-exam-1.6.6-hybrid-iptest.apk`（3,988,546 bytes，sha256 `b12c3da4…858db6d`）；发布包 `deploy/out/yj-exam-20261222-131511.tar.gz` 已线上安装（备份 `db.json.20261222-131528`、回滚 `code-20261222-1315.tar.gz`），健康检查 OK，线上 JS/CSS md5 与本地一致且包含筛选样式。

## V1.18 · 2026-12-22 · 管理员端生成试卷新增「按题库题目出题」（手选题目组卷）

**需求**：管理员端「生成试卷」页除自动组卷外，支持按来源题库逐题出题：进入题库查看全部题目，按「第 1 题、第 2 题…」顺序排列；点击题目展开详情；每题右侧提供圆形勾选框，勾选后直接组卷并进入题序确认 / 移交试卷库流程。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 前端页面 | `exam-front-react/src/pages/mobile/MobileWorkbench.tsx` | 生成试卷卡片新增「按题库题目出题」入口按钮；新增选题抽屉：调用既有管理员题库预览接口 `GET /api/v1/v2/admin/banks/:bankId/preview` 以 `pageSize=50` 逐页拉取全部题目并持续追加（切换题库/关闭抽屉中断在途请求），按「第 N 题」连续编号；点击题目展开完整题干、选项、参考答案与解析，右侧圆形勾选框独立切换选中（不误触展开），底部实时统计已选 N 题并可清空、单卷上限 100 题；点击「组卷」后按固定题型顺序（单选→多选→判断→论述）生成试卷草稿，沿用当前总分并用与后端一致的 `allocatePaperScoreTable` 规划同题型统一单题分值（目标总分不可行时自动取最近可行总分并提示），随后进入既有题序调整抽屉，移交试卷库 / 预览 / 发布链路不变 |
| 样式 | `exam-front-react/src/mobile-kaoshibao.css` | 新增 `.paper-pick-*` 样式：入口按钮、选题抽屉头部提示、题号徽标（选中变蓝）、右侧圆形勾选框（选中蓝底白勾，扩大触摸热区）、底部已选统计与组卷按钮、加载/空态/重试态 |
| 版本 | `exam-front-react/package.json`、`mobile-build.json`、`android/version.properties` | 版本升至 1.6.5 / 10605，同步 Android 版本号 |

### 二、验证结果

- 新增 `pw/verify-question-picker.cjs`（隔离 BFF + Web `dist`，Playwright 390×844 触摸视口）：**30/30 PASS**。覆盖入口按钮、进入选题抽屉、420 题全部加载并按第 1 题～第 420 题连续编号、每题右侧圆框、点击第 1 题展开详情（参考答案/解析）、勾选不误触展开、跨题型勾选 4 题（单选/多选/判断/论述各 1）后组卷、题序抽屉按 单选→多选→判断→论述 分组并显示 4 题 100 分、移交试卷库、预览 4 题、发布成功、服务端落库、无控制台报错；截图 `output/verify-question-picker/`。
- 新增 `pw/verify-question-picker-hybrid.cjs`（混合包 `dist-app` + 隔离 BFF 代理在线接口）：**8/8 PASS**，确认混合包选题请求经在线题库预览（携带管理员代理身份 `X-YJ-Actor`，200）加载 420 题、查看详情、勾选并组卷进入题序抽屉。
- 构建与发布：Web `dist/assets/index-wDRiRgLX.js` + `index-DWqA_CDu.css`；混合包 `dist-app/assets/index-CMvt4dSx.js`；APK `output/mobile-apk/yj-exam-1.6.5-hybrid-iptest.apk`（3,987,888 bytes，sha256 `20c3b981…f182448`）；发布包 `deploy/out/yj-exam-20261222-130121.tar.gz` 已线上安装（备份 `db.json.20261222-130142`、回滚 `code-20261222-1301.tar.gz`），健康检查 OK，线上静态资源与本地 md5 一致。

## V1.17 · 2026-12-16 · 评分与报告全量收敛到服务端（防客户端篡改加固）

**背景**：考试大厅仍可走客户端离线演示判分，练习/错题重选会本地比对标准答案，成绩单的部分汇总/通过结论由前端重新计算，学生成绩单还下发了 AI 评分要点与置信度，历史报告列表读取的是演示性的 V2 报告。本次把评分、判定、报告汇总与报告下发全部收敛到服务端，客户端只上传作答并展示服务端报告，同时加入学生评分字段防篡改校验。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端新增 | `yj-bff/score-guard.js` | 学生答案上传接口的评分字段黑名单：`score/totalScore/awarded/passed/dualPass/status/correct/report/details/ai/aiGrading/points` 等字段一律拒绝（400 `VALIDATION_ERROR`），不改变答卷状态 |
| 后端改造 | `yj-bff/server.js` | 新增服务端报告生成函数 `buildAttemptReport/publicAiFeedback/attemptReportState`：`result` 返回权威 `report`（state、verdict、verdictTip、fullScore、scorePercent、wrongCount、notPassedGroupCount、passLine、aiReference），逐题返回 `wrong`；学生成绩单的 `details[].ai` 仅保留 `source/score/deductionReasons/comment/suggestions`，移除 `points/needReview/confidence` 等内部规则；阅卷详情接口保留完整内部评分规则并继续仅授权教师/管理员访问；`/api/v1/records` 增加真实答卷报告摘要、排名/用时/错题数/`canViewReport`，供历史评分报告使用；交卷、保存答案、切屏事件、异常作答事件统一拒绝客户端评分字段 |
| 后端 AI | `yj-bff/ai-grader.js` | 新增 `publicDeductionReasons`（只含模型给出的学生可见整体反馈，不拼接逐点评分理由）；提示词增加“不向学生复述评分要点/权重”；内部仍保留 `points` 供教师阅卷。AI 仍由服务端 DeepSeek 客户端调用，客户端不再保留任何本地 AI/规则降级 |
| 后端练习 | `yj-bff/v2-mobile-domain.js` | 题库练习与错题重写提交增加 `checkOnly` 分支：重复选择只做服务端判对错，不写进度/错题状态；提交接口拒绝客户端 `correct/score` 等判定字段 |
| 前端隔离 | `exam-front-react/src/api/offlineDemo.ts`、`offlineDemoData.json`（删除），`env.ts`、`api/request.ts`、`pages/Login.tsx`、`utils/answerMonitor.ts`、`utils/proctor.ts`、`vite.config.ts` | 整体移除客户端离线演示判分与本地答案数据；构建 meta 固定 `offline=false`；登录、请求、流式 AI 降级和防作弊离线分支全部移除；客户端强制使用服务端评分与 AI 报告 |
| 前端成绩单 | `pages/Result.tsx`、`pages/mobile/MobileResult.tsx`、`components/AiGradingPanel.tsx`、`components/index.ts` | 成绩单不再本地计算总分、得分率、错题数、双达标结论与提示文案，全部读取服务端 `report`；逐题 `wrong` 使用服务端标记；移除“评分要点对照”、置信度、复核标记与前端待确认文案函数；AI 参考总分只读取服务端 `report.aiReference` |
| 前端练习 | `pages/mobile/MobilePractice.tsx`、`pages/mobile/MobileWrongPractice.tsx` | 删除本地 `isAnswerEqual`；重选改为请求服务端 `checkOnly` 并等待服务端返回；等待期间显示“正在向服务器核对”，不本地推断对错；题干预览不再发送客户端判对错结果 |
| 前端历史报告 | `pages/mobile/MobileReports.tsx`、`layouts/MobileShell.tsx`、`pages/mobile/MobileProfile.tsx`、`pages/mobile/MobileResult.tsx`、`api/index.ts` | 历史报告改为读取 `/api/v1/records` 的真实答卷与 `report`，展示待确认/AI参考/已确认成绩及真实排名；客户端不再读取旧的 V2 演示报告（前端 `v2StudentReports` 方法已移除）；入口文案改为“历史评分报告” |
| 文档 | `docs/openapi.yaml`、`docs/environments.md` | 补充服务端报告字段、AI 反馈脱敏、评分字段拒绝、练习 `checkOnly`、历史报告真实数据源与离线演示下线说明 |

### 二、关键安全口径

- 学生仅能访问本人成绩单与历史报告；访问他人成绩单、阅卷评分规则接口均返回 403；
- 学生提交评分字段、伪造报告、伪造练习/错题正确性字段均被服务端拒绝；服务端不信任客户端计算的分数、通过结论或报告；
- 学生成绩单不返回评分要点、权重、命中清单、复核标记、置信度；教师/管理员如需查看评分细则，走受权限保护的阅卷详情；
- 离线演示判分和离线答案数据从客户端源码中移除，构建产物不再包含 `offlineDemo`/`VITE_OFFLINE_DEMO`；旧离线演示 APK 不得再用于正式评分，Android 包需联网使用服务端。

### 三、验证结果

- `verify-ai-grading.js`：**13 项 mock 验收全部通过**；加 `YJ_VERIFY_REAL=1` 后 **14 项全部通过**（真实 DeepSeek 评分 q_024 仍返回 10/10，评语/扣分原因/建议均正常）；
- 新增 mock 覆盖：练习与错题重写的服务端重选判定、客户端 `correct` 字段拒绝、提交/保存答案的评分字段拒绝、学生不可访问阅卷规则接口；
- `verify-ai-grading-ui.js`：浏览器实测“AI 评分中 → 逐题反馈 → 真实历史评分报告 → AI 失败提示”全部通过，控制台 0 错误；验证学生成绩单不出现“评分要点对照/权重/AI 评分置信度”；
- 回归：`verify-ai-agent.js` 14/14；`verify-proctor.js` 22/22、`verify-answer-monitor.js` 9/9（回归时设置 `YJ_AI_GRADING_ENABLED=0`）；
- 前端 `tsc --noEmit`、ESLint 0 error、`vite build` 通过；线上产物 `dist/assets/index-CVWMp0iw.js`；
- 线上服务已重启并校验：`/api/v1/health` 200，正式成绩单 `details[].ai` 仅含 `source/score/deductionReasons/comment/suggestions`，响应不含 `scorePoints/points/weights`；AI 评分启动日志 `enabled=true available=true`。

## V1.16 · 2026-12-16 · 学生端主观题 AI 评分（DeepSeek + 教师确认）

**背景**：教师端 AI 已接入 DeepSeek；学生交卷后的主观题仍只有关键词匹配的基础初评，学生成绩单也看不到逐题 AI 得分与反馈。本次接入 DeepSeek 主观题自动评分，并补齐评分中/失败提示、结果展示与权限校验，同时保留成绩须经教师确认才生效的既有流程。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端新增 | `yj-bff/ai-grader.js` | 主观题评分器：按题目/标准答案/评分要点与权重/满分/学生作答构造提示词；学生作答随机边界包裹并声明其中指令无效（防提示词注入）；解析并校验 JSON，按权重计算分数，输出 `points`（得分比例/命中/依据/理由）、`deductionReasons`、`comment`、`suggestions`、`confidence`；支持重试、按题聚合、进程内并发队列、服务重启恢复；区分未配置/鉴权/限流/超时/网络/上游/解析失败等状态 |
| 后端接入 | `yj-bff/server.js`、`yj-bff/engine.js` | 复用教师端 AI 的 DeepSeek Key 配置；交卷（含防作弊自动交卷）后 `aiGrader.prepare/enqueue`，不阻塞交卷；AI 更新 `details[].ai` 后重算客观/主观/总分/知识点组/双达标预估，但保持 `status=submitted` 不触发录取与对外事件；结果接口增加 `aiGrading` 状态与 `details[].aiGradingError`；教师确认时把仍在途的 AI 评分置为 `superseded` 防止覆盖教师最终分；功能上线前已交卷的历史待阅卷答卷在首次打开成绩单/阅卷详情时惰性补触发；结果接口的学生所有权校验保持不变；`engine.js` 为基础初评标注 `source=heuristic` |
| 前端 | `exam-front-react/src/components/AiGradingPanel.tsx`（新增）、`components/index.ts`、`pages/mobile/MobileResult.tsx`、`pages/Result.tsx` | 成绩单增加「主观题 AI 评分」面板：评分中进度、部分失败/全部失败提示、AI 评分完成后显示 AI 参考总分、逐题 AI 得分、评分要点对照、扣分原因、AI 评语、改进建议与置信度；教师确认后同时显示最终得分与 AI 建议分，并保留教师评语；`MobileResult` 增加评分中 2s 轮询、之后 5s 刷新直至教师确认；待教师确认提示按 AI 状态动态展示 |
| 文档/测试 | `docs/environments.md`、`yj-bff/scripts/verify-ai-grading.js`（新增）、`pw/verify-ai-grading-ui.js`（新增） | 补充 AI 评分开关/并发/超时环境变量与流程说明；新增 mock + 真实 DeepSeek 评分专项验收与浏览器 UI 验收 |

### 二、验证结果

- `node oss-run/yj-bff/scripts/verify-ai-grading.js`：**11 项 mock 验收全部通过**；加 `YJ_VERIFY_REAL=1` 后 **12 项全部通过**（真实 DeepSeek 评分 `q_024` 满分 10 分制返回 10 分并含完整评语/扣分原因/建议）；
- `node oss-run/pw/verify-ai-grading-ui.js`：浏览器实测学生端成绩单「AI 评分中 → 逐题反馈 → AI 失败提示」全部通过，控制台 0 错误；截图在 `output/ai-grading-verify/`；
- 回归：`verify-ai-agent.js` 14/14；`verify-proctor.js` 22/22、`verify-answer-monitor.js` 9/9（回归时在子进程设置 `YJ_AI_GRADING_ENABLED=0` 避免外部模型调用）；
- 前端 `tsc --noEmit`、ESLint 改动文件 0 error、`vite build` 通过（`dist/assets/index-BnMtIrHz.js`）；
- 数据权限：验收覆盖另一学生访问他人成绩单接口返回 403；评分数据只经既有成绩单/阅卷接口暴露，未新增学生可越权访问的入口；
- 说明：AI 评分完成后答卷仍待教师确认，最终成绩以教师确认为准；如教师提前确认，AI 在途结果作废（`superseded`），不会覆盖教师分。

## V1.15 · 2026-12-16 · 教师端 AI 助手接入 DeepSeek 与通用问答

**背景**：教师端 AI 助手已内置 DeepSeek 智能体，但此前未配置 API Key，页面始终走规则降级；同时提示词仅面向学情分析，不适合回答数学、天气、常识等通用问题。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 后端 | `yj-bff/ai-agent/config.js`、`ai-agent/index.js` | 新增服务端本地 `config/deepseek.json`（可用 `YJ_DEEPSEEK_CONFIG` 覆盖路径）作为 Key 来源，优先级：环境变量 > `YJ_SECRETS_FILE` > 本地文件 > 默认值；文件已加入 `.gitignore`，仅服务端读取；新增 `YJ_AI_TOOL_TIMEOUT_MS`（默认 12000） |
| 后端 | `yj-bff/ai-agent/agent-runner.js` | 系统提示词分流“学情分析 / 通用问答”；新增报告模式 `chat`（summary 最长 4000 字且保留换行，metrics/highlights/advice 置空）；多轮历史前缀区分“上一次回答”，计划文案通用化；无工具纯文本答复保留换行 |
| 后端 | `yj-bff/ai-agent/teacher-tools.js`、`ai-agent/weather.js`（新增） | 新增只读工具 `get_weather`：Open-Meteo 城市地理编码 + 当前/今日天气，默认城市 `YJ_WEATHER_DEFAULT_CITY`（南宁），无需额外 Key；城市/数据服务地址可配 |
| 前端 | `exam-front-react/src/pages/mobile/MobileTeacherAi.tsx` | 欢迎语、标签与占位提示改为“AI 教学助手”；新增“1+1 等于几？”“今天天气怎么样？”快捷提问；`chat` 模式隐藏报告标题与执行过程面板（天气工具步骤仍展示），回答按段落换行展示 |
| 文档 | `docs/environments.md`、`yj-bff/config/deepseek.example.json`（新增） | 补充 DeepSeek 本地配置、工具超时与天气相关环境变量说明；提供示例配置 |

### 二、验证结果

- 扩展 `yj-bff/scripts/verify-ai-agent.js`：覆盖通用问答 `chat` 模式、天气工具与 mock 上游；原有用例回归通过；
- 真实 DeepSeek 冒烟（配置用户 API Key 后）：教师端“1+1 等于几？”与“今天天气怎么样？”均返回非降级回答；
- 前端 `tsc --noEmit`、`vite build` 通过，80 端口页面引用新产物。

## V1.14 · 2026-12-15 · 应用安全审计与加固（认证 / 权限 / 输入校验 / XSS / 信息泄露）

**背景**：对考试平台 BFF、前端与管理入口开展应用安全审计与渗透测试（授权范围内，重点覆盖身份认证、权限控制、输入校验、注入、XSS、敏感信息泄露），对可修复问题直接修复并做回归。完整报告见 `output/security-audit-2026-12-15/安全审计与渗透测试报告.md`。

### 一、修复清单

| 编号 | 等级 | 文件 | 修复内容 |
| --- | --- | --- | --- |
| H-01 | 高 | `yj-bff/server.js`、`config.example.json`、`scripts/verify-cross-platform.js`、`docs/environments.md`、`docs/training-integration.md` | 移除公开默认平台密钥 `yj-demo-platform-key`：未显式配置 `YJ_PLATFORM_KEY` 时 `X-Platform-Key` 直连通道整体关闭；`/api/v1/events`、`/api/v1/public/exam-pass` 改用非空 + 定时安全的 `platformKeyOk()`（杜绝「空密钥 == 空请求头」绕过）；联调验收脚本显式注入测试密钥 |
| H-02 | 高 | `yj-bff/server.js`（`ssoMock` 认证中心页） | 反射型 XSS：`state` / `redirect_uri` 嵌入内联脚本前转义 `< > &`（`jsonForScript`），账号 / 提示语 / `client_id` 等模板插值统一 `escHtml`；该页新增 CSP（`frame-ancestors 'none'`）与 `X-Frame-Options: DENY` |
| H-03 | 高 | `yj-bff/server.js`（`serveStatic`） | 静态资源目录穿越：改为 `path.resolve` + 「根目录 + 分隔符」前缀校验，越界一律 404；畸形百分号编码 / NUL 返回 400 不再抛未捕获异常 |
| H-04 | 高 | `yj-bff/server.js` | 登录接口（口令直登 + SSO consent 口令路径）增加进程内滑动窗口限流：同账号 5 分钟失败 ≥8 次或同 IP ≥20 次返回 429，成功登录清零；`verifyAccount` 的无哈希演示口令兜底仅允许 mock 模式；启动日志对无哈希账号告警 |
| M-01 | 中 | `yj-bff/v2-mobile-domain.js`、`src/pages/mobile/MobileProfile.tsx`、`src/api/offlineDemo.ts` | 修改密码：必须校验原口令（无哈希联调账号校验演示口令且仅 mock 模式）、新口令套用 `checkPassword`（≥10 位且含大小写/数字/符号）、新旧不得相同、改密后吊销该账号全部刷新令牌并记审计；前端文案与校验同口径 |
| M-02 | 中 | `yj-bff/v2-mobile-domain.js` | V2 成绩分析报告越权（IDOR）：学员只能访问本人 `attemptId` 的报告，他人记录返回 403 |
| M-03 | 中 | `yj-bff/v2-mobile-domain.js` | V2 学员题库题目/刷题接口补齐 `student/admin` 角色校验与发布状态校验（未发布题库仅管理员可预览） |
| M-04 | 中 | `yj-bff/server.js` | 请求体大小上限（默认 32MB，`YJ_MAX_BODY_BYTES` 可调）：`Content-Length` 预检 + 流式累计护栏，超限返回 413 `PAYLOAD_TOO_LARGE`，防内存耗尽 DoS |
| M-05 | 中 | `yj-bff/server.js` | 静态页面与 API 响应统一安全头：`X-Content-Type-Options: nosniff`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy` 及页面 CSP（`script-src 'self' 'unsafe-inline'`，页面含首帧内联脚本） |
| M-06 | 中 | `yj-bff/v2-mobile-domain.js` | 错题逾期检查（`check-overdue`）由「遍历全站错题并冒用当前用户名义发通知」改为仅处理本人记录 |
| M-07 | 中 | `yj-bff/v2-mobile-domain.js` | 头像地址 `avatarUrl` 协议白名单（http/https、站内相对路径、图片 data URL），拒绝 `javascript:` 等危险协议 |
| M-08 | 中 | `yj-bff/server.js` | 访问令牌 HMAC、平台密钥、OAuth 客户端凭证等比较改为 `crypto.timingSafeEqual`，避免时序侧信道 |

### 二、验证结果

- 新增安全回归脚本 `output/security-audit-2026-12-15/security-regression.js`（隔离数据目录 + 18099 端口）：**40/40 通过**（S-01~S-10 修复项 + F-01~F-04 基础功能）；
- 新增浏览器回归 `output/security-audit-2026-12-15/e2e-csp-check.js`（Playwright，新 CSP 下登录页加载 → 管理员登录 → 业务页渲染）：**6/6 通过**，CSP 拦截 0、console error 0、pageerror 0；
- 既有验收：`verify-proctor.js` 22/22、`verify-answer-monitor.js` 9/9、`verify-app-session.js` 15/15、`verify-app-sso.js` 全部通过、`verify-cross-platform.js` 29/29（独立端口 18180-18182，避开本机 18080 常驻实例）、`verify-login-identifier.js --no-ui` 41/42（1 项为既有登录页源码交互标记漂移，与本次改动无关）；
- `tsc --noEmit` 通过、`eslint` 改动文件 0 error、`npm run build` 通过（`dist/assets/index-ajTWlhzS.js` / `index-DpZClx3e.css`）。

### 三、遗留与建议（本次未改动）

- 依赖：`react-router-dom@6.30.6` 上游存在 ReDoS / 开放重定向公告（修复需升 7.18.7+ 主版本）；`@capacitor/cli@6.2.4` 间接依赖 `tar` / `cross-spawn` 等构建期公告（修复需升 CLI 8.x）；升级需专项回归；
- 演示环境默认 `YJ_SSO_MODE=mock` 且存量无哈希账号使用演示口令 `123456`：上线前必须切 `real` 模式或为所有账号写入 scrypt 哈希，并替换 `YJ_SESSION_SECRET` / `YJ_GATEWAY_SIGN_SECRET` 为强随机值；
- 公网生产需 HTTPS（当前示例仍为明文 HTTP），`yj_rt` Cookie 的 `Secure` 属性依赖 HTTPS 链路；
- SSO `state` 未与浏览器会话 Cookie 绑定（登录 CSRF 理论风险），后续可加 SameSite Cookie 绑定；
- 登录限流为单进程内存态，多实例部署应叠加网关 / Redis 限流。

## V1.13 · 2026-12-15 · 三端兼容 P1-11：三端浏览器回归 + 截图基线（Playwright 3 内核 × 3 档视口）

**背景**：按《方案二任务拆解与三端构建流水线》完成 P1 收尾验证：以真实浏览器（Chromium / WebKit）回归 Web 形态学员主链路，固化 390 / 768 / 1280 三档基线截图，并顺带修复回归中发现的成绩单探测 404 控制台错误。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 回归脚本 | `oss-run/pw/p1-11-browser-baseline.js`（新增） | 3 档视口（390×844 / 768×1024 / 1280×800）× 3 个浏览器画像（Android Chrome = Chromium、iOS Safari = WebKit、鸿蒙浏览器 = Chromium + OpenHarmony/ArkWeb UA 近似）；每个组合使用演示库临时副本 + 独立 BFF 进程，执行 登录 → 大厅 → 考试详情 → 章节练习 → 开考作答 → 交卷 → 成绩单 → 错题本；逐页断言无横向滚动、无 console error / pageerror / requestfailed、无 4xx/5xx；校验 `meta yj-config`（shell=false / api=/yjapi）、manifest 200、Service Worker activated、设备布局判定；iOS 390 额外验证 PWA 安装引导出现；产出 `baseline/report.json` 与每场景 7 张截图 |
| 回归修复 | `exam-front-react/src/pages/mobile/MobileResult.tsx`（改） | 旧实现直接探测 V2 成绩单详情，非 V2 答卷 / 未绑定计划时返回 404（被 catch 兜底但浏览器控制台留下 `Failed to load resource`）。改为先并行取主库成绩单与 V2 报告列表（恒 200），仅当本次答卷命中报告列表时才请求 V2 详情，否则回退主库成绩单；同时保留 proctor 防作弊字段合并 |
| 截图基线 | `output/platform-compat/baseline/`（新增） | 9 个场景目录各 7 张（01-login / 02-hall / 03-exam-detail / 04-practice / 05-answer / 06-result / 07-wrong），`ios-safari-390` 追加 08-pwa-install-tip；共 64 张 + `report.json` + `README.md` |
| 回归报告 | `output/platform-compat/P1-11-三端浏览器回归报告.md`（新增） | 矩阵、断言口径、结果 9/9、发现与修复、局限与真机归属 |

### 二、验证结果

- `node oss-run/pw/p1-11-browser-baseline.js`：9/9 场景通过（android-chrome / ios-safari / harmony-browser × 390 / 768 / 1280），181/181 步通过（含 ios-safari-390 的 PWA 引导检查）；console error 0、失败请求 0、4xx/5xx 0；每页 `scrollWidth === innerWidth`；共 64 张截图；
- 回归修复后 `MobileResult` 首次探测不再出现 `/api/v1/v2/student/reports/:id` 404 控制台错误；
- `npx tsc --noEmit` 通过；`npm run lint` 0 error（20 条既有 warning）；`npm run build` 通过（Web 产物 meta 为 `shell=false;base=/yj`）。

### 三、口径与局限

- 鸿蒙浏览器在 PC 端用 Chromium + OpenHarmony/ArkWeb UA 近似，ArkWeb 真机行为由 H-07 真机矩阵覆盖；iOS 使用 WebKit 内核，真机 Safari 外壳差异与 PWA 安装由 P3-08 覆盖；Android 真机 WebView 由 P2-07 覆盖；
- 学员 / 教师端按既有端边界在任意宽度都走移动版式（居中列），1280 档验证其无溢出与流程可用；管理员桌面版式不在 P1-11 学员用例内；
- 基线为 127.0.0.1 本地演示库截图，时间、姓名等演示数据来自临时库副本；上线域名后在 HTTPS 环境复跑时，可扩展脚本支持外部 BASE 与真实备案域名产物。

## V1.12 · 2026-12-15 · 学生端考试新增数据埋点与异常作答监测服务

**背景**：为“一登”学生端考试功能新增异常作答监测：学生在答题过程中，客户端采集作答变化并识别选择题连续/长时间只选同一选项、简答题填写“111”等无意义重复内容、答案与题目明显不符等异常，记录学生、考试、题目、作答时间、答案内容、异常类型与触发规则，按单条/批量打包上报服务端；服务端按可配置规则重新校验、落库、经消息队列转发教师端，并在教师端通知插件展示对应学生的异常作答提醒。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 服务端监测 | `yj-bff/answer-monitor.js`（新增） | 四类异常规则与可配置阈值（连续同选/长时间同选/无意义重复/答案不符）；服务端按自身规则重新校验（重复/不符重新计算、连续/停留校验题型与阈值）；`handleEvents` 单条/批量受理、eventId 幂等、同答卷+题目+类型+规则去重、限频与批量上限、字段白名单；`scanAttemptAnswers` 交卷兜底扫描（对客户端已上报的同一异常仅确认，不重复累加 `occurrences`、不覆盖 `source/channel/batchId`）；答案不符的阈值说明按命中分支（只写选项字母/照抄题干/照抄其他题/主题词零重合）生成；异常记录写入 `DB.answerAnomalies`、批次流水写入 `DB.answerMonitorBatches`，新增异常发布 `notice.answer_anomaly` |
| 服务端接入 | `yj-bff/server.js` | 新增 `CONFIG.answerMonitor`（`YJ_ANSWER_*` 环境变量 + `config.json` 的 `answerMonitor` 节）；新增接口 `POST /api/v1/attempts/:id/answer-events`、`GET /api/v1/answer-monitor/rules`、`GET /api/v1/answer-monitor/records`、`GET /api/v1/answer-monitor/attempts/:attemptId`；`GET /attempts/:id` 下发 `answerMonitor.rules`；`finalizeAttemptSubmission` 交卷后执行兜底扫描；`normalize` 初始化 `answerAnomalies/answerMonitorBatches`；上报接口保留客户端 `channel`（`batch/single/final_flush/keepalive`，非法值回退），便于区分周期批量、交卷前补发与卸载兜底 |
| 服务端通知 | `yj-bff/v2-mobile-domain.js` | 新增 MQ 订阅 `notice.answer_anomaly`：写入教师端 `teacherNotices`（`type='answer_anomaly'`），同一答卷合并为一条通知并维护 `anomalies` 明细、`anomalyCount/ anomalyTypes/latestAnomalyAt/riskLevel`，已读后新异常重新置未读；导出 `publishAnswerAnomaly` |
| 前端埋点 | `exam-front-react/src/utils/answerMonitor.ts`（新增） | PC/移动端共用：记录作答变化与切题，按服务端下发规则识别连续同选、同题停留、无意义重复、答案不符；文本防抖 + 切题重置停留计时；本地离线队列，单条/批量打包上报（周期/批量阈值/交卷前 flushBeforeSubmit/keepalive），失败重试，eventId 幂等；不阻断作答、不向学生弹提示 |
| 前端接入 | `exam-front-react/src/pages/Answer.tsx`、`pages/mobile/MobileAnswer.tsx` | 答题页加载后创建监测实例（PC source=pc_web，移动端 source=mobile_web），`setAnswer` 通知变化、切题通知焦点、交卷前 flushBeforeSubmit；自动交卷时同步停止监测 |
| 前端请求与接口 | `exam-front-react/src/api/request.ts`、`api/index.ts` | 新增 `postAnswerMonitorEvents`（keepalive/静默/续期重试）；新增 `answerMonitorRules / answerMonitorRecords / answerMonitorAttempt` 封装 |
| 教师通知插件 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 新增「异常作答提醒」筛选与卡片：展示考生/院系/考试/异常项数/风险等级，逐条展示题号、题型、异常类型、题干摘要、答案内容、触发规则（规则 id/阈值/实际）、作答时间；支持标记已跟进；同一答卷合并展示 |
| 配置与文档 | `yj-bff/config.example.json`、`docs/openapi.yaml`、`docs/data-dictionary.md`、`docs/events.md`、`docs/environments.md` | 新增 `answerMonitor` 配置示例、接口定义、数据结构与阈值字典、`notice.answer_anomaly` 主题、环境变量说明 |
| 测试 | `yj-bff/scripts/verify-answer-monitor.js`（新增）、`output/answer-monitor-verify/pw-answer-monitor.js`（新增，Playwright 端到端） | 9 项接口验收：规则下发/可配置、四类异常识别、单条与批量上报、幂等去重、非法事件拒绝、权限与查询、教师通知合并/已读重提醒、交卷兜底扫描、阈值覆盖/关闭通知/停留关闭；29 项真实浏览器端到端：移动端学员真实点选/输入触发 4 类异常与埋点结构抓包、PC 端管理员测试开考交卷前 `final_flush` 补发、教师通知插件异常卡片明细展示、控制台 0 错误 |

### 二、验证结果

- `node oss-run/yj-bff/scripts/verify-answer-monitor.js`：9/9 项通过。
- `node oss-run/yj-bff/scripts/verify-proctor.js`：22/22 项通过（原防作弊链路无回归）。
- `node output/answer-monitor-verify/pw-answer-monitor.js`：29/29 项通过，截图 11 张（`output/answer-monitor-verify/shots/`、`result.json`）。
- `npm run build`（生产构建，`tsc --noEmit && vite build --mode production`）通过：`dist/assets/index-DmCEbc4R.js`、`dist/assets/index-Dm8InOQS.css`；`npx eslint`（改动文件）0 error。
- 端到端过程中发现并修复两处问题：①交卷兜底扫描命中客户端已上报异常时会覆盖 `source/channel` 并重复累加次数——改为仅确认不覆盖；②`POST /attempts/:id/answer-events` 忽略客户端 `channel` 一律记 `batch`——改为按白名单保留 `final_flush/keepalive/single/batch`。

## V1.11 · 2026-12-15 · 防作弊增强：第二次离开立即自动交卷并锁定作答

**背景**：按业务要求调整页面切换处置规则：第 1 次离开仍按原规则警告留痕；检测到第 2 次离开考试页面、标签页或窗口时，系统立即自动提交当前试卷，锁定作答状态并保留已答内容，同时保持原有作弊告警与两端通知。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 防作弊 | `yj-bff/proctoring.js` | 达到 `cheatThreshold`（默认 2）时调用 `performAutoSubmit`：立即自动交卷并记录 `autoSubmit`（`done/autoSubmitted/attemptStatus/submittedAt/totalScore/answersLocked/error`）；提交成功后不再重复执行，失败可在后续事件/心跳巡检重试；`summaryOf/listRecords` 下发 `autoSubmitted / autoSubmittedAt / autoSubmitDone / attemptStatus / answersLocked / submitCause / submission`；通知内容与载荷体现「已自动交卷并锁定作答」 |
| 交卷核心 | `yj-bff/server.js` | 抽取 `finalizeAttemptSubmission` 统一手动交卷与自动交卷（判分、成绩生效、录取、跨平台事件/成绩入队、错题同步完全一致）；`status==='answering'` 守卫保证同一答卷只提交一次，重复调用返回 `alreadySubmitted:true`；自动交卷写 `submitCause='proctor_cheat_auto'`、`autoSubmitted/autoSubmittedAt` 并审计「自动交卷」；`PATCH /answers` 对非作答中答卷返回 `CONFLICT` 锁定 |
| 答案保留 | `yj-bff/server.js` | 新增 `sanitizeAnswersPayload / applyAnswersToAttempt`：答案白名单裁剪（长度/题号上限）；`POST /attempts/{id}/events` 可附带最新 `answers` 快照，仅答卷本人且作答中生效，服务端在处理事件（自动交卷）前先合并，确保不丢失最近 20 秒内作答 |
| 通知 | `yj-bff/v2-mobile-domain.js` | `notice.exam_cheat` 载荷透传 `autoSubmitted / autoSubmittedAt / autoSubmitDone / answersLocked / attemptStatus / submittedAt / objectiveScore / totalScore / submitCause` 到教师端与管理员端收件箱 |
| 前端监测 | `exam-front-react/src/utils/proctor.ts`、`api/request.ts`、`api/index.ts` | `postProctorEvents` 在离开类事件中附带当前答案快照 `answers`；收到 `autoSubmitted / answersLocked` 后立即停止本地监测与心跳；`ProctorSummary` 新增自动交卷/锁定字段 |
| 答题页 | `exam-front-react/src/pages/Answer.tsx`、`pages/mobile/MobileAnswer.tsx` | 首次离开警告文案明确「再次离开将立即自动交卷并锁定作答」；第二次离开弹出不可关闭的「已自动交卷」提示，立即切换为已提交视图、锁定输入与交卷入口并停止自动保存，确认后进入成绩单；刷新/重进已自动交卷答卷直接显示「已自动交卷」锁定页；手动交卷路径保持兼容 |
| 结果与通知展示 | `pages/Result.tsx`、`pages/mobile/MobileResult.tsx`、`pages/mobile/MobileTeacherNotices.tsx`、`pages/mobile/MobileAnomalies.tsx` | 成绩单防作弊提示补充「已立即自动交卷并锁定作答」；教师通知卡片与管理员收件箱/置顶记录展示「已自动交卷」、提交时间与当前得分；移动端成绩单对非 V2 答卷的 V2 报告探测改为静默回退，避免误弹“成绩分析报告不存在” |
| 配置 | `yj-bff/config.example.json`、`server.js` | 新增 `proctor.autoSubmitOnCheat`（默认 `true`；`YJ_PROCTOR_AUTO_SUBMIT_ON_CHEAT=0` 可关闭，恢复“仅告警不交卷”兼容行为） |
| 测试 | `yj-bff/scripts/verify-proctor.js`、`output/proctor-verify/pw-proctor.js` | 新增 A-01~A-05：首次切换不交卷、第二次切换自动交卷且保留答案/锁定/只通知一次、重复触发与重放幂等、随事件上报答案保留、正常手动交卷（含仅警告后手动交卷）；心跳兜底新增第二次超时自动交卷用例；新增关闭开关兼容用例。原 F-06/F-07/F-08/持久化/审计用例按新规则更新 |
| 文档 | `docs/openapi.yaml`、`docs/data-dictionary.md`、`docs/events.md` | 接口说明、数据字典与消息主题同步自动交卷字段与锁定语义 |

### 二、验证结果

- `node oss-run/yj-bff/scripts/verify-proctor.js`：22/22 项通过（覆盖首次切换、第二次切换自动交卷、重复触发/重放/重复提交、正常手动交卷、心跳兜底、配置开关、权限与审计）。
- `output/proctor-verify/pw-proctor.js`（Playwright 真实浏览器）：38/38 项通过，覆盖移动端与 PC 端首次警告 → 第二次离开自动交卷弹窗 → 成绩单 → 两端通知与复核，答案保留与锁定均验证通过。
- `tsc --noEmit`、`eslint src`（0 error）、`vite build` 通过。

## V1.10 · 2026-12-15 · 三端兼容 P1：App 形态会话通道 + SSO App 回跳协议 + PWA 兜底 + 原生薄桥契约 v1（1.2.0 / 10200）

**背景**：按《方案二任务拆解与三端构建流水线》实施 Phase 1 共性改造与 PWA 最小集（P1-01 ~ P1-10），为 Android/iOS Capacitor 薄壳与鸿蒙 ArkWeb 薄壳打底；Web 端行为保持不变。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 环境 | `exam-front-react/.env.app-prod`、`.env.app-staging`（新增）、`.env.app`（删除） | App 形态独立环境：`VITE_APP_SHELL=true`、路由根 `/`、接口/SSO 走绝对 HTTPS 地址；当前 `exam.example.edu.cn` 为占位域名，门禁会拦截，上线前替换（P0-01） |
| 环境 | `exam-front-react/vite.config.ts`、`src/env.ts` | `mode=app-*` 判定为 App（产物 `dist-app/`、生产压缩、不产 sourcemap）；新增 `config.shell`；注入 `<meta name="yj-config">` 供门禁读取 |
| 构建 | `exam-front-react/package.json`、`mobile-build.json`（新增） | 版本统一 1.2.0；`build:app` → `app-prod`，新增 `build:app:staging`、`mobile:version`、`mobile:web` |
| 壳配置 | `exam-front-react/capacitor.config.ts`、`android/app/build.gradle`、`android/version.properties`（新增） | 按 `APP_ENV` 分支：默认生产为 `androidScheme/iosScheme: https`、`cleartext:false`、`allowMixedContent:false`、`webContentsDebuggingEnabled:false`、`CapacitorHttp.enabled:false`，仅 staging 开 WebView 调试；Gradle 版本从 `version.properties` 读取 |
| 版本 | `exam-front-react/scripts/mobile/version.mjs`（新增） | 版本单一来源：`package.json#version` + `mobile-build.json#code`（`X*10000+Y*100+Z`），同步 `android/version.properties`、`ios/App/App/Info.plist`（存在时）、`harmony/AppScope/app.json5`（存在时）；`--check/--show/--set` |
| 门禁 | `exam-front-react/scripts/mobile/gate-bundle.mjs`（新增） | G1 包门禁：`yj-config` meta、无 sourcemap、占位域名/旧 IP/明文 localhost/白名单外 `http://`、体积预算；通过后写 `output/mobile-release/<version>/web-fingerprint.json` |
| 原生桥 | `exam-front-react/src/native/bridge.ts`、`tokenStore.ts`（新增） | 薄桥契约 v1（`window.YjNative`）：`platform/versionName/buildCode`、`secureGet/Set/Remove`、`openExternal/exit`、`onVisibility/onBack`；三适配器（Capacitor 薄插件 / 鸿蒙注入 / Web no-op）；refreshToken 存储键 `yj.refresh_token` |
| 会话 | `exam-front-react/src/api/request.ts`、`pages/Login.tsx`、`pages/GoogleCallback.tsx`、`contexts/session.tsx` | 请求层按 `shell` 分流：附 `X-Client-Platform`、`credentials:'omit'`、响应体 refreshToken 写入原生存储；`refreshSession` 只认请求体令牌；`signOut` 走 `/api/v1/sso/logout`；壳内禁用 Google 登录 |
| 后端 | `yj-bff/server.js` | 会话通道：识别 `X-Client-Platform`，仅 App 头 + HTTPS 在响应体下发/轮换 refreshToken（不设 Cookie），非 HTTPS 返回 400 `INSECURE_TRANSPORT`；`/api/v1/sso/refresh` 支持请求体轮换、旧值复用吊销该用户全部会话；新增 `/api/v1/sso/logout`（与 `/api/v1/auth/logout` 合并处理）；Web 同源 Cookie 路径不变 |
| 后端 | `yj-bff/server.js` | CORS 双白名单：`YJ_CORS_ORIGINS`（Web，带凭证）与 `YJ_CORS_APP_ORIGINS`（默认 `https://localhost,resource://rawfile`，不带凭证）；`Allow-Headers` 增 `X-Client-Platform`；静态服务补 `.webmanifest` MIME，`sw.js`/`manifest`/`.html` 设 `no-cache` |
| 防作弊 | `exam-front-react/src/utils/proctor.ts`、`yj-bff/proctoring.js` | App 前后台事件经薄桥 `onVisibility` 接入，与 `visibilitychange` 归并去重；离开方式新增 `app_background`（「App 切到后台」） |
| SSO 回跳（P1-10） | `yj-bff/server.js` | `/api/v1/sso/url` 支持 `platform=app`：redirect_uri 从 `YJ_SSO_APP_REDIRECTS`（默认 `cn.edu.jy.exam://sso/callback`）白名单取，未登记 400；state 记录 `{ redirect, platform, redirectUri }`；`isAllowedRedirect` 放行白名单内自定义 scheme；exchange 用 state 的 redirectUri 换票（与授权一致），state=app 时即使漏带 `X-Client-Platform` 也按 App 通道签发（明文 400 `INSECURE_TRANSPORT`），返回 refreshToken + redirect |
| SSO 回跳（P1-10） | `exam-front-react/src/pages/Login.tsx`、`SsoCallback.tsx`、`App.tsx`、`src/native/bridge.ts`、`src/native/deepLink.ts`（新增）、`src/api/index.ts`、`styles.css` | 壳形态登录页新增「统一认证登录」入口（仅 `config.shell` 渲染）：`ssoUrl(..., 'app')` → 桥 `openExternal` 打开系统浏览器；桥新增 `openUrl` 事件（Capacitor `addListener('openUrl')` / 鸿蒙 `__YjNativeEmit('openUrl', url)`，冷启动暂存补发）；`deepLink.ts` 把 `cn.edu.jy.exam://sso/callback?code&state` 收敛为 `/sso/callback?code&state` 后交路由；SsoCallback 改用 `applySessionPayload`（壳内落 refreshToken 到原生存储）并按 `code|state` 去重 |
| UI | `exam-front-react/src/styles.css`、`mobile.css`、`mobile-kaoshibao.css`、`layouts/AppShell.tsx`、`pages/SsoCallback.tsx` | `100vh` → `100dvh`、统一 `env(safe-area-inset-*)`、输入框字号 ≥16px（防 iOS 聚焦放大）、新增 `.yj-center-page` / `.yj-drawer-side` |
| PWA | `exam-front-react/public/manifest.webmanifest`、`sw.js`、`offline.html`、`icons/*`（`scripts/gen-pwa-icons.py` 生成）、`src/components/PwaInstallPrompt.tsx`、`src/main.tsx`、`src/App.tsx` | 最小 PWA：manifest + 三档 maskable 图标 + apple-touch-icon；SW 只缓存静态资源并回退离线页，**不拦截** `/yjapi /api /sso /events /files` 与跨域请求；安装引导仅 Web 且未安装时出现；壳形态不注册 SW、不显示引导 |
| 文档 | `docs/openapi.yaml`（v1.1.0）、`docs/sso.md`、`docs/environments.md`、`deploy/nginx-yj.conf` | 接口、会话通道、环境变量与 gzip 类型同步 |
| 工程 | `.gitignore` | 忽略 `dist-app/`、`*.jks`、`android/keystore.properties`、`output/mobile-release/`、`ios/App/build/`、`harmony/**/build|.hvigor|oh_modules` |
| 验收 | `yj-bff/scripts/verify-app-session.js`（新增）、`verify-app-sso.js`（新增） | App 会话通道 15 项用例；App 回跳协议 10 项用例 |

### 二、规则与约定

- App 形态：页面 origin 统一 `https://localhost`（发布后不得更改）；关闭 `CapacitorHttp`（原生 HTTP 补丁会缓冲 SSE，与 AI 助教流式输出冲突，三端统一走 WebView fetch + BFF CORS）。
- 会话：App 通道 refreshToken 只走响应体 + 原生安全存储，不落 localStorage；旧令牌复用（`revokedReason=rotated`）→ 吊销该用户全部会话；Web 通道保持 `HttpOnly; SameSite=Lax` Cookie。
- 版本：`versionName` 唯一来源 `package.json#version`，`code` 存 `mobile-build.json`；构建/发布前 `node scripts/mobile/version.mjs --check` 必过。
- SSO 回跳：App 内授权必须用系统浏览器打开（桥 `openExternal`），`redirect_uri` 只认 `YJ_SSO_APP_REDIRECTS` 白名单；回跳 URL 经桥 `openUrl` 事件交 Web 路由 `/sso/callback`，exchange 以 state 记录的 redirectUri 换票并下发 refreshToken。

### 三、验证

- `node yj-bff/scripts/verify-app-session.js`：15/15 通过（明文拒绝、三端回显、轮换、复用吊销、单会话登出、Web Cookie 路径回归、CORS 双白名单）；
- `node yj-bff/scripts/verify-app-sso.js`：10/10 通过（App 白名单回调、未登记回调被拒、完整回跳换票、state 不匹配/重放被拒、漏带 App 头按 state 兜底、明文 400、Web 形态回归）；
- `node yj-bff/scripts/verify-proctor.js`：22/22 通过；`node --check server.js / proctoring.js` 通过；
- 前端 `npx tsc --noEmit` 通过；`eslint src` 0 error（20 条既有 warning）；`vite build --mode production` 通过，meta 为 `env=production;shell=false;offline=false;base=/yj;api=/yjapi`；
- `npm run build:app` 通过，meta 为 `shell=true;base=/` + HTTPS 绝对地址；对占位域名产物跑 `gate-bundle.mjs` 按预期 4 项 FAIL（exit 1）；以备案域名覆盖 `VITE_*` 构建产物跑门禁 PASS 并生成 `output/mobile-release/1.2.0/web-fingerprint.json`；去掉 `yj-config` meta 的旧式产物 FAIL（exit 1）；
- `node scripts/mobile/version.mjs --check` PASS；`npx cap sync android` 生成的 `capacitor.config.json` 为 https / `webContentsDebuggingEnabled:false` / `CapacitorHttp.enabled:false`，`APP_ENV=staging` 时调试为 true；
- 未在本次范围：P1-11（三端系统浏览器回归与截图基线）、P2+ 构建流水线；真机自定义 scheme 注册与唤起属原生任务（Android P2-04 / iOS P3-04 / 鸿蒙 H-04），本轮仅在 Web 侧接好 `openUrl` 事件与回调路由。

## V1.9 · 2026-12-15 · 防作弊页面切换检测（方案 A：客户端采集 + 服务端权威判定 + 心跳兜底）

**背景**：按《警院智慧考试平台防作弊页面切换检测方案》实现考试中离开考试页面（切标签/切应用/切后台/关闭刷新）检测：首次警告，第二次判定作弊嫌疑并自动通知管理员端与教师端。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 新增 | `yj-bff/proctoring.js` | 防作弊状态机：eventId 幂等、3 秒归并、服务端时间计数、警告/作弊阈值、心跳兜底、离线补报合并、限频防刷量、复核与时间线落库 |
| 修改 | `yj-bff/server.js` | `POST /api/v1/attempts/:id/events` 接入判定并返回 results/proctor；开考初始化违规汇总；答卷/成绩单返回 proctor；新增 `/api/v1/proctor/attempts/:id`、`/records`、`/records/:id/review`；心跳超时巡检；`CONFIG.proctor` 可配置阈值 |
| 修改 | `yj-bff/v2-mobile-domain.js` | notice-mq 新增 `notice.exam_cheat` 订阅，一次发布分别写入教师端通知中心（新增 `exam_cheat` 类型）与管理员端通知收件箱；新增 `/api/v1/v2/admin/notices` 及已读接口；复核状态/次数同步两端 |
| 修改 | `exam-front-react/src/utils/proctor.ts`（新增） | 两端答题页共用切屏监测：页面隐藏立即计、失焦 2 秒确认、本地 3 秒合并、即时上报、离线队列、10 秒心跳、多标签接管、页面卸载 keepalive 补报 |
| 修改 | `exam-front-react/src/api/request.ts` / `api/index.ts` | `postProctorEvents`（失败不弹全局错误、keepalive）与防作弊/收件箱接口封装 |
| 修改 | `exam-front-react/src/pages/Answer.tsx`、`pages/mobile/MobileAnswer.tsx` | 接入监测模块；不可跳过警告框、第二次已记录提示、常驻违规标识；刷新后按服务端状态恢复 |
| 修改 | `exam-front-react/src/pages/mobile/MobileTeacherNotices.tsx` | 新增「考试作弊告警」筛选与详情（考生/考试/次数/两次离开时间与方式），已读跟进与「确认作弊」 |
| 修改 | `exam-front-react/src/pages/mobile/MobileAnomalies.tsx` | 管理员通知收件箱（未读角标/标记已读/撤销误报）与页面切换作弊记录置顶 |
| 修改 | `exam-front-react/src/pages/Result.tsx`、`pages/mobile/MobileResult.tsx` | 作弊嫌疑答卷显示「待复核」提示（已确认/已撤销同步展示） |
| 修改 | `docs/openapi.yaml`、`docs/events.md`、`docs/data-dictionary.md`、`yj-bff/config.example.json` | 接口、MQ 主题、数据字典与可配置项文档同步 |
| 新增 | `yj-bff/scripts/verify-proctor.js` | 专项验收脚本：F-01~F-10、权限/校验/限频、兼容与审计、持久化、心跳兜底，共 15 项 |

### 二、规则与可配置项

- 默认：首次有效离开警告（仅弹窗，不通知）；第二次判定作弊嫌疑并通知两端（同一答卷仅 1 条，第 3 次起只更新次数）；不自动作废成绩，最终处置（确认作弊/撤销误报）归教师与管理员。
- 事件 `page_leave` / `page_return` / `heartbeat` / `warning_ack` / `session_start` 参与状态机；旧 `blur` 与复制/粘贴/全屏/右键仅留痕不计数。
- 环境变量（或 `config.json` 的 `proctor` 节）：`YJ_PROCTOR_ENABLED`、`YJ_PROCTOR_WARN_THRESHOLD`、`YJ_PROCTOR_CHEAT_THRESHOLD`、`YJ_PROCTOR_MERGE_WINDOW_MS`、`YJ_PROCTOR_BLUR_CONFIRM_MS`、`YJ_PROCTOR_HEARTBEAT_INTERVAL_MS`、`YJ_PROCTOR_HEARTBEAT_TIMEOUT_MS`、`YJ_PROCTOR_HEARTBEAT_SWEEP_MS`、`YJ_PROCTOR_RATE_LIMIT_PER_MINUTE`、`YJ_PROCTOR_MAX_EVENTS_PER_REQUEST`。

### 三、验证

- `node oss-run/yj-bff/scripts/verify-proctor.js`：15/15 通过；
- 答题页浏览器验证：首次切屏弹不可跳过警告并可确认、二次切屏弹已记录提示、顶部/顶栏常驻「已警告 / 作弊嫌疑待复核」标识，教师端与管理端各收到 1 条未读告警，控制台 0 报错；
- 前端 `tsc --noEmit`、`eslint src` 0 error、`vite build` 通过。

## V1.8 · 2026-12-15 · 教师端 AI 助手接入 DeepSeek 智能体（方案 A · 内置轻量 Agent 内核）

**背景**：原教师端 AI 助手（`v2-mobile-domain.js` 的 `POST /api/v1/v2/teacher/ai-assistant`）为关键词正则 + 固定模板，无法理解开放目标、拆解任务或调用项目工具。

**方案**：对比 A 内置轻量 Agent 内核 / B 意图路由+工作流 / C 独立 Agent 平台 / D MCP 工具层后，选定 **A**：
DeepSeek 云端 API（BaseURL 可配置，默认 `deepseek-chat`）+ 只读工具自动执行、写操作教师确认 + SSE 流式步骤与最终报告；现有规则版保留为降级兜底。

### 一、改动清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 新增 | `yj-bff/ai-agent/config.js` | 读取 `YJ_DEEPSEEK_*` / `YJ_AI_*` / `YJ_SECRETS_FILE.deepseek` |
| 新增 | `yj-bff/ai-agent/deepseek-client.js` | 零依赖 fetch 调 OpenAI 兼容 `/chat/completions`（tools + stream 解析、统一错误码） |
| 新增 | `yj-bff/ai-agent/tool-registry.js` | 工具注册表 + 轻量 JSON Schema 入参校验 |
| 新增 | `yj-bff/ai-agent/teacher-tools.js` | 7 个只读工具 + 2 个写工具（`follow_student`、`send_student_reminder`） |
| 新增 | `yj-bff/ai-agent/agent-runner.js` | 多步循环：系统提示词+班级快照 → tool_calls → 校验/执行 → observation 回填 → JSON 报告解析；会话摘要记忆 30 分钟 |
| 新增 | `yj-bff/ai-agent/action-store.js` | 写操作待确认仓库（5 分钟过期、按教师隔离、确认/取消幂等、落盘） |
| 新增 | `yj-bff/ai-agent/{sse,run-audit,util,index}.js` | SSE 事件输出、运行审计 JSONL、配额与降级编排、确认/取消入口 |
| 修改 | `yj-bff/v2-mobile-domain.js` | 抽取 `buildStudentProfile`（主页与工具共用）、`ruleTeacherAi`（旧接口与降级共用）；新增 `POST /api/v1/v2/teacher/ai-agent`、`/ai-agent/stream`、`/actions/{id}/confirm|reject`；`studentReminders` 持久化字段 |
| 修改 | `yj-bff/secrets.js` / `server.js` | 解析 `YJ_SECRETS_FILE.deepseek` 节并传入 v2 域 |
| 修改 | `exam-front-react/src/api/request.ts` / `api/index.ts` | 新增 `streamApi`（SSE 解析、续期重试、离线演示降级）与 4 个接口封装 |
| 修改 | `exam-front-react/src/pages/mobile/MobileTeacherAi.tsx` | 步骤时间线（计划/工具/结果摘要）、写操作确认卡片、基础模式标识、多轮 sessionId；报告卡片结构不变 |
| 修改 | `deploy/nginx-yj.conf` | 为 `/yjapi/api/v1/v2/teacher/ai-agent/stream` 关闭代理缓冲/压缩，延长超时 |
| 新增 | `yj-bff/scripts/verify-ai-agent.js` | 11 项专项验收（mock DeepSeek，可离线运行；`YJ_VERIFY_REAL=1` 可选真模型冒烟） |

### 二、接口与降级

- 旧接口 `POST /api/v1/v2/teacher/ai-assistant` 返回结构保持不变；
- 新接口降级条件：`YJ_AI_AGENT_ENABLED=0`、未配置 Key、每教师每日额度用尽、模型网络/鉴权/限流/5xx/超时/空结论、客户端取消；降级时返回 `fallback:true` + `fallbackReason`，SSE 推 `meta(fallback=true) → plan → step_start/step_end → final`；
- 工具调用在 BFF 进程内直接复用 v2 域聚合函数，不经外网暴露内部接口；写操作确认接口仅允许发起教师本人操作。

### 三、验证

- `node oss-run/yj-bff/scripts/verify-ai-agent.js`：11 项全部通过；
- v2 路由冒烟：旧接口 / 新非流式降级 / SSE / 学员角色 403 / 空问题 400 / 动作不存在 404 / 成员主页与列表回归 全部通过；
- 前端 `tsc --noEmit`、`eslint`（修改文件）0 error，`npm run build` 通过；
- 真实 DeepSeek 调用需配置 `YJ_DEEPSEEK_API_KEY` 后执行 `YJ_VERIFY_REAL=1 node oss-run/yj-bff/scripts/verify-ai-agent.js`（本次未配置 Key，未执行真模型冒烟）。

## V1.7.1 · 2026-11-05 · 阅卷中心无限加载修复

**现象**：批改确认最后一份答卷后，阅卷中心中栏永久显示「正在加载答卷…」转圈；答卷关联数据缺失（考试/考生被手工删改）时，队列接口 500 被前端吞掉，误显「队列为空」。

**根因**：
1. `confirm()` 成功后只 `setD(null)` 而未清 `cur`，队列清空后中栏渲染条件 `!d && (cur ? Loading : Empty)` 恒命中加载态；
2. `gradingDetail` 的 `catch(() => {})` 吞错误，不退出加载态；
3. 后端队列/详情接口对 `examById`/`userById`/快照缺数据直接解引用抛 500。

**修复**（`Grading.tsx` + `server.js`）：
- 前端详情加载改为显式三态（dLoading / d / dErr），finally 保证退出加载态；载荷不完整视为失败；失败显示空状态 + 「重新加载」；
- `confirm()` 后先 `setCur(undefined)` 再刷新队列，队列空时不再残留选中项；
- 后端队列对缺失关联数据降级占位文案（不再 500）；详情对考试/考生缺失返回 `410 DATA_MISSING`；题目快照缺失降级「（题目快照缺失）」占位。

**验收**：`pw/yj-grading-verify.js` prep 5 项 + ui 4 项 + broken 5 项全过；截图 `pw/shots/yj-grading/`。

## V1.7 · 2026-11-05 · 登录增强：免输入登录与谷歌账号登录

**触发依据**：演示账号每次登录都要手输口令，且平台需要提供第三方身份入口。要求在「凭据不以明文或前端可见形式暴露」的前提下做到进入页面即可登录。

### 一、预置凭据（免输入登录）

| 项 | 内容 |
| --- | --- |
| 新增模块 | `yj-bff/quick-login.js`：配置加载、绑定校验（摘要定长比较）、一次性票据签发/核销、IP 白名单与限流 |
| 存储 | `yj-bff/config/quick-login.json`（0600，已加入 `.gitignore`）：只存账号 + 口令 scrypt 摘要，**不存明文/可逆密文** |
| 认证中心页 | `GET /sso/oauth/authorize` 预填账号，密码框 `value` 为空、占位符为圆点，绿色提示条说明「票据 120 秒、单次使用、绑定浏览器」 |
| 提交 | `POST /sso/oauth/consent` 新增 `quickTicket` 分支：票据核销 → 复核摘要 → 下发授权码；口令路径原样保留 |
| 自动提交 | `?quick=1`（平台「一键登录」入口）页面加载即提交；`autoLogin=always` 可让认证中心页也自动提交；`manual=1` 回到纯手工表单 |
| 页面明文清理 | 认证中心页不再打印演示统一口令，改为「由管理员发放」 |
| 运维脚本 | `node scripts/quick-login.js bind/show/enable/disable/unbind`（只读 `db.json`，无需停服） |
| 失效保险 | 账号停用或口令被重置 → 摘要不一致 → 免输入登录自动失效并回落手工口令 |

### 二、谷歌账号登录（OAuth 2.0 + PKCE）

| 项 | 内容 |
| --- | --- |
| 新增模块 | `yj-bff/google-auth.js`：授权 URL（S256 PKCE）、code 换 token、ID Token JWKS 验签、身份映射 |
| 服务端端点 | `GET /sso/google/start`、`GET /sso/google/callback`、`GET /api/v1/auth/google/config`、`POST /api/v1/auth/google/exchange` |
| 前端 | `Login.tsx` 新增「使用谷歌账号登录」+ 未配置时的配置指引弹窗；新增 `pages/GoogleCallback.tsx`（`/yj/sso/google`） |
| 安全 | `state` + HttpOnly Cookie 双校验（登录 CSRF）、RS256 公钥验签、`iss/aud/exp/email_verified/hd` 校验、令牌不落 URL（一次性票据换票） |
| 账号映射 | `googleSub` 绑定 → 邮箱显式映射 → 域名白名单自动开户（角色取 `defaultRole`，不会自动授予 admin）→ 其余拒绝 |
| 未配置表现 | 按钮标注「未配置」，点击展示可复制的配置项清单，不做假跳转 |
| 文档 | `docs/login-enhancement.md`（配置项、回调时序、错误码、验收方法） |

### 三、顺带修复

| 问题 | 处理 |
| --- | --- |
| 登录后跳转出现 `/yj/yj/xxx` | `Login.tsx` 剥掉 redirect 上的 `/yj` 前缀，`SsoCallback`/`GoogleCallback` 跳转前统一归一化 |
| 认证中心页明文展示演示口令 | 移除，改为提示由管理员发放 |

### 四、验收

`pw/yj-login-verify.js`（11 项断言 + 4 张截图）、`pw/yj-admin-verify.js`（回归）全部通过；
谷歌链路另用本地模拟 IdP 完成离线端到端验证（验签、PKCE、映射开户、票据重放拦截均通过）。


## V1.6 · 2026-11-05 · 登录页改版与认证中心改为账号登录

**触发依据**：登录页原为「左侧能力介绍 + 右侧单一按钮」的简化版式，与产品给定的视觉稿差距较大；同时 `YJ_SSO_MODE=mock` 的认证中心页是一张「测试账号列表」，未认证访问者可直接看到全量师生账号并点选任意身份进入，既不像正式认证中心，也是越权入口。

### 一、登录页（/yj/login）

| 项 | 内容 |
| --- | --- |
| 左栏 | 深色品牌区（60.5%）：平台标识、五平台体系徽标、能力徽章、「考试不是终点，而是准入的凭据」主张、三条能力说明、五平台标签（智慧考试高亮）、信息化中心版权 |
| 右栏 | 单列三段式：①统一身份登录说明 ②主/次登录按钮 + 「登录过程不经过本平台」说明 + 「登录后自动返回」分隔 + 当前学期与教学周卡片 ③联调模式提示（appCode / sourcePlatform） |
| 辅助 | 「帮助中心」「查看登录指引」共用登录指引弹窗（三步说明 + 热线）；企业微信扫码未开通时给出明确说明并提供改用统一登录的入口，不做假二维码 |
| 学期周次 | 按自然月推算（9 月—次年 1 月秋季、2—8 月春季），不再写死 |

### 二、认证中心（Mock）

| 项 | 内容 |
| --- | --- |
| 下线 | 测试账号列表页（`GET /sso/oauth/authorize` 点选身份）整体移除，不再向未认证访问者暴露用户清单 |
| 新增 | `/sso/oauth/authorize` 改为认证中心自己的账号 + 口令登录页（品牌区、账号/口令、错误提示、登录态按钮、client_id 标注） |
| 校验 | `POST /sso/oauth/consent` 校验账号（学号/工号/管理员账号）与口令后下发授权码；口令由 `YJ_MOCK_PASSWORD` 配置（默认 `123456`，2026-12-13 起由 `Yj@2026` 变更），仅认证中心侧持有 |
| 兼容 | 授权码一次性、5 分钟过期、redirect_uri 白名单与换票一致性校验保持不变 |

### 三、影响面

- 联调脚本统一改走 `pw/sso-login.js`（按账号 + 口令登录），不再依赖账号链接；
- `docs/sso.md`、`README.md` 同步修改登录流程描述。

## V1.5 · 2026-11-05 · 教师端「成绩中心」

**触发依据**：阅卷中心只解决「把分给定」，考完后教师看不到成绩全貌：谁考了多少、哪道题扣了分、这份成绩有没有同步给实训平台。原有 `/api/v1/records` 只返回本人成绩，`/api/v1/stats/{examId}` 只有聚合没有逐人明细，两者都无法支撑教师按场次查看与推送。

### 一、新增页面

| 项 | 内容 |
| --- | --- |
| 路由 | `/yj/scores`，侧栏「教学管理 → 成绩中心」，权限点 `stats:read` |
| 概览 | 已出分答卷 / 覆盖考生、平均分与中位数、最高最低、双达标通过率、优秀率、已同步实训占比 |
| 筛选 | 考试、姓名/学号/账号关键字、双达标结论、服务端分页 |
| 列表字段 | 考生（姓名+学号）、考试/课程、总分/满分、客观/主观、双达标、等级、交卷时间、实训同步状态、详情 |
| 详情抽屉 | 考生信息、分数摘要、分组得分与阈值、逐题得分（题型/题干/知识点/得分/结果）、行为留痕、准入资格、同步批次 |
| 推送 | 「推送选中」/「推送本场成绩」，二次确认显示链路与对端状态；「同步记录」查看批次、重试次数、失败原因 |

### 二、新增接口

| # | 接口 | 权限 | 说明 |
| --- | --- | --- | --- |
| 1 | `GET /api/v1/teacher/scores` | `stats:read` | 列表 + 汇总一次返回，支持考试/关键字/结论筛选与服务端分页 |
| 2 | `GET /api/v1/teacher/scores/{attemptId}` | `stats:read` | 详情：逐题得分（含题干）、行为、准入、同步状态；未阅卷返回 `BUSINESS_ERROR` |
| 3 | `POST /api/v1/teacher/scores/push` | `score:push` | 推送至网关→实训平台，必须带 `examId` 或 `attemptIds`；带 `pushId` 为重试 |
| 4 | `GET /api/v1/teacher/scores/push-logs` | `score:push` | 推送流水，可按考试过滤 |

### 三、数据来源与一致性

- 成绩唯一事实来源为 `attempts(status='graded')`，**不新建成绩表**；读模型 `yj-bff/scores.js` 实时 join `users/exams/papers/admissions/trainingPushLogs`。
- 成绩字段仍由 `training.buildScoreRecord()` 产出，页面只追加 `userAccount / levelText / push` 展示字段，因此「页面分数」与「推给实训平台的分数」同源。
- 推送入口收敛为 `runTrainingPush()`，教师端与管理端共用：同一报文、同一 `pushId` 幂等、同一流水与审计，避免两处实现漂移。
- 列表不返回题干/答案/解析，详情才带题干（需 `stats:read`），防止列表接口被当成题库导出。

### 四、数据流程（详见 `docs/training-integration.md` §11）

```
交卷(submitted) → 阅卷确认(graded) → 成绩中心列表 → POST /teacher/scores/push
→ runTrainingPush → buildScoreRecord → buildPushPayload → 网关(签名)
→ 实训平台 /api/v1/integration/exam/scores/push → 回执 /integration/training/receipts
→ 流水状态回写 → 页面「实训同步」列显示 已送达/已回执/失败/未投递
```

### 五、文档与用例

| # | 交付物 | 说明 |
| --- | --- | --- |
| 1 | `docs/training-integration.md` §11 | 数据来源、字段映射、10 步链路、6 项一致性约束 |
| 2 | `docs/openapi.yaml` | 4 个教师端路径 + `成绩中心` tag |
| 3 | `pw/yj-scores-verify.js` | 34 项断言：权限、筛选、分页、详情、推送、流水、管理端回归 |
| 4 | `pw/yj-scores-shots.js` | 视觉验收截图（列表/详情/同步记录） |

### 六、已知限制

1. 列表按交卷时间倒序，暂不支持按分数服务端排序（避免与分页组合产生误导，排序已从列头移除）；
2. 推送为整场或勾选，单批上限 200，超出需分批；
3. 成绩中心不提供改分能力，改分仍走阅卷中心（保证成绩只有一个产生入口）。

## V1.4 · 2026-11-05 · 实训平台对接接口（预留）

**触发依据**：实训平台立项需要「该生考试成绩 + 准入资格」两项事实，现有 `GET /api/v1/public/exam-pass` 只回通过与否，缺分数、缺分组维度、缺准入有效期，也没有推送与对账通道；同时需明确哪些数据能出平台、哪些不能出。

### 一、新增接口

| # | 接口 | 调用方 | 说明 |
| --- | --- | --- | --- |
| 1 | `GET /api/v1/integration/training/scores` | 实训平台（服务态） | 批量查询成绩单，游标分页 + `updatedAfter` 增量，`limit` ≤200 |
| 2 | `GET /api/v1/integration/training/scores/{attemptId}` | 实训平台 | 单条成绩单；未阅卷返回 `BUSINESS_ERROR` |
| 3 | `GET /api/v1/integration/training/admissions` | 实训平台 | 准入资格（含有效期、能力点） |
| 4 | `POST /api/v1/integration/training/receipts` | 实训平台 | 推送回执，按 `pushId` 覆盖式留存 |
| 5 | `POST /api/v1/integration/training/practicum-scores` | 实训平台 | 上报实训成绩，只落库不参与考试判定 |
| 6 | `POST /api/v1/admin/integration/training/push` | 管理端 | 触发推送（`dryRun` 预览 / 传 `pushId` 重试），占位投递 |
| 7 | `GET /api/v1/admin/integration/training/push` | 管理端 | 推送流水对账 |

### 二、新增数据集合

`trainingPushLogs`（推送流水，保留 200 批）、`trainingReceipts`（回执，按 pushId 唯一）、`trainingPracticumScores`（实训成绩，保留 2000 条）。字段见 `docs/data-dictionary.md` §9.7。**成绩单不落库**，由 `training.buildScoreRecord()` 实时组装，避免平台成绩与对外成绩两套数据。

### 三、职责边界（本次明确定义）

| 事项 | 归属 |
| --- | --- |
| 成绩产生与修正、准入判定 | 考试平台，唯一事实来源 |
| 是否允许学生进入项目 | 实训平台自行判定，本接口只给结论 |
| 题库、选项、标准答案、解析 | **一律不出平台**；`detail=1` 也只到「哪题、多少分、对错」 |
| 实训成绩 | 实训平台产生，考试平台只落库，不参与考试判定 |
| 全量导出 | 禁止，必须带 `userId`/`studentNo`/`examId`/`courseId`/`updatedAfter`/`cursor` 之一 |

### 四、鉴权与传输

| # | 事项 | 处理 |
| --- | --- | --- |
| 1 | 统一走网关 | 复用 `gatewayAuth()`：平台密钥直连，或网关注入头 + `X-Internal-Sign`；不解析 `Authorization` |
| 2 | 调用方限制 | 新增 `YJ_TRAINING_ALLOWED_CLIENTS`，按 `X-Client-Id` 白名单过滤（平台密钥直连不受限） |
| 3 | 用户态越权 | `X-Auth-Mode=user` 时只能查本人成绩，否则 403 |
| 4 | 管理端推送 | 平台会话 + `outbox:manage` 权限点，不对实训平台开放 |
| 5 | 出站签名 | `hmac-sha256-v1`：`METHOD\nPATH\nX-Request-Id\nX-Timestamp\nsha256(body)`，**占位算法待对端确认** |
| 6 | 幂等 | 推送 `pushId`；成绩 `scoreId`；实训成绩 `sourcePlatform+externalId`；回执 `pushId` 覆盖 |

### 五、占位实现与配置

- `dispatchTrainingPush()`：未启用 / 未配置地址时只写 `skipped` 流水并注明缺哪个配置，配置齐全后即真实 HTTP 投递，无需改代码；
- 4 处 `TODO(实训对接)`：投递策略、成绩版本递增、逐题维度扩展、出站签名算法；
- 新增 `YJ_TRAINING_*` 共 9 个环境变量与 `yj-bff/config.example.json` 样例，见 `docs/environments.md` §2。

### 六、文档与用例

| # | 交付物 | 说明 |
| --- | --- | --- |
| 1 | `docs/training-integration.md` | 职责边界、数据契约、7 个接口、网关签名、配置清单、扩展点、验收清单 |
| 2 | `docs/openapi.yaml` | 新增 7 个路径与 `TrainingScore` schema |
| 3 | `docs/data-dictionary.md` §9.7 | 三个集合字段表 |
| 4 | `docs/environments.md` | 9 个环境变量 |
| 5 | `pw/yj-training-verify.js` | 33 项断言，覆盖鉴权 / 分页 / 字段边界 / 回执 / 推送占位 |

### 七、已知限制

1. 出站为单次投递，无定时补偿队列，失败由人工带同一 `pushId` 重推；
2. `version` 恒为 1，改分场景未实现版本递增；
3. 推送触发仅支持管理端人工，尚未挂到阅卷确认后自动触发。

## V1.3 · 2026-11-05 · 学习平台对接接口（预留）

**触发依据**：准入考试需消费自学平台的学习进度与学习内容，作为章节学习达标与考试解锁的依据；原 `course.completed` 事件只能表达 0/1，无法承载连续进度与内容级明细。

### 一、新增接口

| # | 接口 | 说明 |
| --- | --- | --- |
| 1 | `POST /api/v1/integration/learning/progress` | 学习平台上报学习进度，支持批量（≤200 条）、幂等（`Idempotency-Key`）、逐条跳过原因 |
| 2 | `POST /api/v1/integration/learning/contents` | 同步学习平台课程内容目录（章节 → 内容项映射） |
| 3 | `GET /api/v1/integration/learning/progress` | 服务态回查学生学习进度与已学内容（`userId` / `studentNo`） |
| 4 | `GET /api/v1/me/learning` | 用户态查询（学生看自己；教师/管理员带 `userId` 查他人需 `stats:read`） |

### 二、新增数据集合

`learningCatalog`（内容目录）、`learningContents`（内容痕迹）、`learningProgress`（章节进度汇总）、`learningReports`（上报批次流水，保留 500 批）。字段见 `docs/data-dictionary.md` §9.6。

### 三、鉴权与安全

| # | 事项 | 处理 |
| --- | --- | --- |
| 4 | 业务侧不解析 `Authorization`，需认网关注入身份头 | `gatewayAuth()`：`X-Platform-Key`（直连）或 `X-Auth-Mode`/`X-User-Id`（经网关）；两者皆无 → 403 |
| 5 | 必须校验 `X-Internal-Sign`，防止绕过网关 | 新增 HMAC-SHA256 验签，签名串 `方法
路径
X-User-Id
X-User-Role
X-Auth-Mode
X-Request-Id
X-Token-Exp`；开关 `YJ_GATEWAY_VERIFY_SIGN`，密钥 `YJ_GATEWAY_SIGN_SECRET`；定长比较 |
| 6 | 全链路追踪 | 服务端沿用网关注入的 `X-Request-Id` 作为响应 `requestId` |
| 7 | 网关重试导致重复写入 | `Idempotency-Key` / `batchId` 幂等，命中直接回放首次结果（`duplicate: true`） |

### 四、业务联动

- 章节完成判定分级：显式 `chapterStatus`/`chapterProgress` → 目录内容全部完成 → 无目录时≥2 个内容全部完成；单条内容 100% 不判整章完成，避免"看了一个视频就能报考"。
- 章节完成后回写 `user.completed`（幂等），解锁 `requireChapter` 指向该章节的已发布考试，并在回执 `unlockedExams` 中返回，学习平台可直接提示可报考。
- 内容级进度只增不减，乱序/重复上报不会让进度倒退。
- 时间字段统一东八区 ISO 8601（`learning.js` 内置与 `server.js` 同口径的 `iso()`）。

### 五、文档与用例

| # | 交付物 | 说明 |
| --- | --- | --- |
| 8 | `docs/learning-integration.md` | 对接说明：链路、字段、判定规则、签名算法、联调步骤、错误码、二期预留 |
| 9 | `docs/openapi.yaml` | 补齐 3 个路径（共 50 个），新增 `学习平台对接` 标签 |
| 10 | `docs/data-dictionary.md` | 新增 §9.6 四个集合的字段定义 |
| 11 | `pw/yj-learning-verify.js` | 20 条端到端用例，本机/线上均可跑 |

## V1.2 · 2026-11-05 · 规范符合性复核整改

**触发依据**：按《五平台前端与功能联动约束规范 V1.0》逐条复核，重点为 §7.2/§7.4 认证凭证、§8.2 数据范围、§9.2 时间格式、§10.4 接口文档、§11.3 事件名称、§14 密钥与环境。

### 一、认证与凭证（§7.2.4 / §7.4 / §14）

| # | 问题 | 位置 | 处理 |
| --- | --- | --- | --- |
| 1 | 刷新令牌（7 天）存 `localStorage`，前端持有长期凭证 | `src/api/request.ts` | 改为服务端 `Set-Cookie: yj_rt=...; HttpOnly; SameSite=Lax; Max-Age=604800`；响应体不再返回 refreshToken；前端只把 2h 的 access token 放 `sessionStorage`，新标签页靠 Cookie 静默续期 |
| 2 | 回调地址无白名单，任意 `redirect_uri` 都能拿到授权码 | `server.js` `ssoMock` authorize/consent | 新增 `isAllowedRedirect()`，仅放行 `YJ_SSO_REDIRECT_PATH`（默认 `/yj/sso/callback`）+ 同源或 `YJ_SSO_REDIRECT_HOSTS` 主机；换票时校验 redirect_uri 与授权时一致 |
| 3 | 会话签名密钥硬编码 `yj-exam-platform-2026` | `server.js` 顶部 `SECRET` | 改为 `YJ_SESSION_SECRET` → `data/.session-secret`（首次启动随机生成，0600，已加入 .gitignore） |
| 4 | 退出登录未带 token 时会把**所有人**的会话置为 revoked | `POST /api/v1/auth/logout` | 只注销本次请求携带的令牌，并下发清除 Cookie |
| 5 | CORS 固定 `Access-Control-Allow-Origin: *` | `json()` | 改为按 `YJ_CORS_ORIGINS` 精确回显 Origin + `Allow-Credentials`；同源部署不下发 CORS 头 |
| 6 | 登录跳转参数 `redirect` 未校验，可被拼成外部地址 | `GET /api/v1/sso/url` | 只接受站内相对路径 |

### 二、权限与数据范围（§8.1 / §8.2）

| # | 问题 | 位置 | 处理 |
| --- | --- | --- | --- |
| 7 | `POST /api/v1/attempts/{id}/events` 无归属校验，可写他人答卷 | `server.js` | 增加 `a.userId !== me.id && role==='student' → FORBIDDEN` |
| 8 | `POST /api/v1/attempts/{id}/submit` 无归属校验，可替他人交卷 | `server.js` | 同上 |
| 9 | `GET /api/v1/attempts/{id}/result` 无归属校验，可查他人成绩单 | `server.js` | 同上（教师/管理员保留查询权，用于阅卷与统计） |
| 10 | 审计记录里出现第四种角色编码 `system` | `audit()` + 历史数据 | 拆出 `actorType`（`user`/`system`），`role` 只保留三个可登录角色；前端角色列按 `actorType` 显示「系统」；`constants/dictionary.ts` 的 `ROLE` 字典同步删除 `system` |

### 三、数据与接口（§9.2 / §9.3 / §10.4 / §11.3）

| # | 问题 | 位置 | 处理 |
| --- | --- | --- | --- |
| 11 | `iso()` 用服务器本地时钟 + 硬编码 `+08:00`，云上 UTC 会把时刻标错 | `server.js` | 改为先按 +8h 偏移再取 UTC 字段，任何时区部署输出同一时刻 |
| 12 | 交卷写入 `exam.submitted` 事件，不在 §11.3 清单内 | `submit` 处理器、`meta.eventTypes`、`dictionary.ts` | 交卷只落审计日志；`events` 表按白名单过滤历史遗留；字典与 `meta` 只保留 `exam.passed / exam.failed / course.completed` |
| 13 | `docs/events.md` 记载的 `GET /api/v1/admin/outbox` 未实现 | `server.js` | 补齐接口（权限点 `outbox:manage`，分页） |
| 14 | 分类维护写接口（`POST /catalog/courses|chapters|kps`）为不可达死代码，且违反 §3 | `server.js` | 删除 162 行死代码，保留 `GET /api/v1/catalog` 只读 + 非 GET 统一 `FORBIDDEN` |
| 15 | OpenAPI 缺 20 个已实现操作（AI 命题/题库、文档库、发布管理、课程、错题标记、出站队列） | `docs/openapi.yaml` | 补齐至 47 个路径，含参数、权限点、状态值与错误码；事件枚举去掉 `exam.submitted` |
| 16 | 数据字典与实现不符（题目/准入/出站/入站状态、用户状态、ID 示例） | `docs/data-dictionary.md` | 按实现重写各状态表；说明用户状态由认证中心维护、`actorType` 非角色 |
| 17 | 登录换票后 `setUserPerms()` 用本地角色表覆盖认证中心下发的 permissions（§7.1 不得自行解释角色编码） | `server.js` `setUserPerms` / `sso/exchange` | 认证中心返回的 `roles` / `permissions` 为准，仅在缺失时按 §8.2 角色表兜底 |
| 18 | `/api/v1/meta` 的 `statusDict` 只有 13 项，缺 `approved/used/expired/delivering/...` | `server.js` `meta` | 补齐为 21 项，与 `data-dictionary.md` 一致 |

### 四、工程规范（§4.2）

- `eslint src` 由 2 error 修到 0 error（未使用变量、三元表达式语句化），保持 14 条 `react-hooks` 提示不改语义。

### 五、验证

- `tsc --noEmit` 通过、`eslint src` 0 error、`vite build` 通过；
- 登录闭环：登录 → 新标签页免登录续期 → 退出后 Cookie 清除，浏览器控制台 **0 报错**；
- 越权用例：学生读他人成绩单 / 写他人答卷事件均返回 `FORBIDDEN`；
- 白名单用例：`redirect_uri=http://evil.example.com/steal` 返回 `VALIDATION_ERROR`；
- 三角色 14 个页面巡检控制台 0 报错；`data/db.json` 中 `exam.submitted` 残留 0 条、审计 `role` 仅三类。

### 六、遗留（§15 待评审）

1. 新增 `actorType` 字段与 `offline/archived/revoked/expired` 等状态码，需在架构评审中并入统一数据字典；
2. 多实例部署时 `YJ_SESSION_SECRET` 必须显式配置为同一值（当前会话以内存态存储，仅支持单实例）。

## V1.1 · 2026-11-04 · 按《五平台前端与功能联动约束规范 V1.0》整改

**触发依据**：规范 §2 项目总体原则、§3 五个平台职责边界、§5.1 视觉与交互统一、§9.3 状态字典、§12 公共前端基础能力、§14 环境配置。

### 一、删除的越界功能

| # | 删除项 | 原实现位置 | 依据 | 处理方式 |
| --- | --- | --- | --- | --- |
| 1 | 课程 / 章节 / 知识点维护（新增·重命名·删除） | `DocLib` 页「分类维护」页签、分类树行内操作按钮、分类弹窗 | §3：课程内容维护不属考试平台，属自学平台 | 前端整块移除；`api/index.ts` 删除 9 个写接口；后端 `POST/PATCH/DELETE /api/v1/catalog/**` 统一返回 `FORBIDDEN`；`catalog:manage` 权限点从角色表移除 |
| 2 | 学习积分（学生积分展示与累计） | 考试大厅第 4 张统计卡、准入资格页「学习积分」区块 | §3：积分属论坛平台职责 | 前端两处展示移除；后端 `/me`、`/hall.stats`、`/admissions` 不再返回 `points`；准入发放不再累加积分 |
| 3 | 前端硬编码平台密钥 `platformKey()` | `api/request.ts` 导出函数（未被使用） | §14：生产不得输出敏感信息 | 直接删除，平台间密钥只存在于服务端 |
| 4 | 后端「试卷状态直出英文」与页面内自建状态表 | `Manage`、`DocLib`、`AiBank`、`Publish`、`Admission`、`Audit`、`Result`、`ExamDetail` 各自维护的 `*_LABEL/*_COLOR/REVIEW_META` | §9.3：状态统一英文编码 + 字典映射中文 | 收敛为 `constants/dictionary.ts` 单一字典，页面改用 `StatusTag` |

### 二、前端统一的具体做法

| 维度 | 做法 |
| --- | --- |
| 目录结构 | 新增 `components/ constants/ contexts/ layouts/ types/ utils/`；`motion.ts`、`paper.ts` 迁入 `utils/`，`session.tsx` 迁入 `contexts/`；根目录只保留 `App.tsx`、`routes.tsx`、`main.tsx`、`env.ts`、`styles.css` |
| 路由与菜单 | 新增 `routes.tsx` 作为「路由 + 菜单 + 权限点」单一数据源；`layouts/AppShell.tsx` 统一承载外壳、403 拦截与登录跳转，删除 `App.tsx` 中逐条手写路由 |
| 公共组件 | `PageContainer`（标题/说明/操作区）、`Section`（内容区块）、`PageLoading`（加载）、`PageEmpty`（空态）、`ErrorResult`（403/404/500，含 requestId 展示）、`StatusTag`（字典驱动）、`StatCard`（统计卡）、`DataTable`（分页/空态/尺寸统一） |
| 命名 | 组件 PascalCase、工具 camelCase、字典常量全大写下划线；接口函数动词开头（`setAiBankStatus` / `reviewPublishDoc`）；移除 `fmt`、`formatAns`、`fmtAnswer` 三套同义实现，统一 `formatAnswer` |
| 展示规则 | 时间统一 `formatDateTime`（`YYYY-MM-DD HH:mm`，不再手写 `replace('T',' ').slice(0,16)`）；分数 `formatScore`（整数不带小数）；比率 `formatPercent`；时长 `formatDuration` |
| 交互 | 危险操作（下架考试、删除试卷/考试）统一二次确认；AI 任务轮询统一 60 次上限与卸载清理；错误提示统一带 `requestId`；表格分页统一「共 N 条」 |
| 主题 | 主题令牌收敛到 `constants/theme.ts`（颜色/圆角/字体/表格与卡片默认行为），页面不再零散覆盖公共组件样式 |
| 环境 | 新增 `.env.test`、`.env.staging`，四套环境齐备；新增 `src/env.ts` 作为唯一读取入口；`vite.config.ts` 代理目标改为读环境变量；新增 `build:test` / `build:staging` 脚本 |

### 三、修复的缺陷

1. `Audit.tsx` 用 `useState(() => { load(); })` 触发请求（在渲染期产生副作用），改为 `useEffect`；
2. 审计与事件的表格分页点击后不重新请求，改为按页拉取；
3. `Manage` 试卷状态列直接输出 `published` / `draft` 英文字符串，改为中文标签；
4. 多个页面缺空态（错题本、准入资格、阅卷队列），补齐统一空态与引导操作；
5. 文档 `docs/environments.md` 记录的变量（`VITE_SSO_AUTH_URL`、`VITE_EVENT_WS_URL`、`VITE_API_BASE_URL=/api`）与实际代码不符，已按现状重写。

### 四、影响与验证

- 影响接口：`/api/v1/catalog/**`（写操作 403）、`/api/v1/me`、`/api/v1/hall`、`/api/v1/admissions`（去掉 `points`）；
- 影响权限点：删除 `catalog:manage`（管理员权限中不再包含），其余权限点不变；
- 验证方式：`tsc --noEmit` 通过、`eslint` 0 error、`vite build` 通过；`pw/yj-spec-verify.js` 覆盖 SSO 登录、10 个页面渲染、菜单权限、统一 404、未登录跳转、越界功能下线、状态中文化，18 项全部 PASS，浏览器控制台 0 报错。

### 五、遗留与待评审（§15）

1. 课程目录的正式来源需由自学平台提供公开 API，当前仍读取本平台内置演示数据；
2. 文件上传（§13）尚未接入统一文件服务，`VITE_FILE_BASE_URL` 仅预留；
3. 新增状态码（`answering/submitted/graded/offline/used`）已登记在 `constants/dictionary.ts` 与 `data-dictionary.md`，需在架构评审中确认是否并入统一字典。

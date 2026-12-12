# 教师端服务平台 · 子话题交付说明

- 子话题分支：`topic/teacher-service`
- 工作树路径：`C:/Users/24243/Desktop/考试项目-wt/teacher-service`
- 基线：`main` @ `be70bf3`
- 约束：教师端页面内容/结构/功能不变；管理员端零影响；平台内不含阅卷中心

## 一、Agent 分工与协同顺序

| # | Agent | 职责 | 产出 | 边界 |
|---|---|---|---|---|
| 0 | 编排（主） | 界定影响面、开子话题工作树、串接三棒、终审 | worktree + 判定基线 | 不改业务代码 |
| 1 | 侦察 `scout` | 只读盘点阅卷中心全部前端触点，区分"必删/必留/风险入口" | 精确到行号的删除清单、保留清单 | 禁写文件、禁 git、禁起服务 |
| 2 | 实施 `implementer` | 按清单精确删除 4 处 | 代码改动 + tsc/build/eslint 通过 | 只动清单内文件，不动文案、不 commit |
| 3 | 验证 `verifier` | 双环境（基线 5210 / 改造 5211）逐页对照 | 差异表 + 截图 + 报错统计 | 只读，不修改源码 |

顺序为串行：侦察结论是实施的输入，实施产物是验证的输入。三者不并行，避免"边删边改边验"的脏读。

## 二、改动清单（4 文件，-283 行）

| 文件 | 改动 |
|---|---|
| `src/pages/Grading.tsx` | 整文件删除（244 行） |
| `src/routes.tsx` | 删 `/grading` 路由与「阅卷中心」菜单项、删 `import Grading`、删已无用的 `CheckSquareOutlined` |
| `src/api/index.ts` | 删 `gradingQueue` / `gradingDetail` / `gradingConfirm` 三个前端封装 |
| `src/styles.css` | 删「阅卷工作台」整段 32 行（`.yj-grade-*`、`.yj-queue-item`、`.yj-ai-strip`、`.yj-score-panel` 及 3 条 media query） |

后端 `/api/v1/grading/*` 与 `exam:grade` 权限点保留，未改。

## 三、验证结果

| 项 | 基线 | 改造后 | 结论 |
|---|---|---|---|
| 侧栏菜单项数 | 10 | 9 | 仅少「阅卷中心」 |
| `/yj/grading` | 正常页 | 404「页面不存在或已被移除」 | 通过 |
| `/publish` 表头/按钮/统计/页签 | 8/5/4/2 | 8/5/4/2 | 集合完全一致 |
| `/manage` 同项 | 6/1/4/2 | 6/1/4/2 | 集合完全一致 |
| `/audit` 同项 | 6/6/6/2 | 6/6/6/2 | 集合完全一致 |
| 教师端 9 页渲染 | — | 全部正常，0 pageerror | 通过 |
| `tsc --noEmit` | — | exit 0 | 通过 |

## 四、刻意保留的"阅卷"痕迹（非阅卷中心）

- `Publish.tsx` 的 `pendingGrading` 待阅卷统计 —— 管理员端数据展示
- `Audit.tsx` 动作字典「阅卷确认」与描述文案 —— 管理员端
- `Answer.tsx` 草稿纸提示「不参与阅卷」、`ExamDetail.tsx` 的 `after_grading` 解析可见策略 —— 业务枚举与文案

## 五、遗留

- `topic/teacher-service` 尚未提交（仓库未配置 `user.name` / `user.email`）
- 线上 `8.134.60.240` 仍是旧构建，需打包上传才生效

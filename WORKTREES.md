# 多子话题并行开发 · Git Worktree 结构

本仓库用 **git worktree + 每话题一分支** 的方式做并行开发：主工作树只做集成，每个子话题在自己的目录里独立改、独立跑，互不干扰（不会因为切分支把别人改到一半的文件带跑）。

## 目录布局

```
Desktop/
├── 考试项目/                  ← 主工作树（本仓库），常驻 main
│   ├── .git/                 ← 唯一真正的 git 目录，所有工作树共享
│   ├── oss-run/
│   └── scripts/wt.sh         ← worktree 管理脚本
└── 考试项目-wt/               ← 工作树根（仓库之外，不参与版本管理）
    ├── README.md
    ├── exam-results-export/  ← 子话题 A：分支 topic/exam-results-export
    └── sso-timeout/          ← 子话题 B：分支 topic/sso-timeout
```

工作树根刻意放在仓库**同级目录**而不是仓库内：

- `tsc --noEmit` / `vite build` / `eslint src` 常以 `**` 扫描，嵌套在仓库里的工作树会被重复扫描，报一堆幽灵错误；
- 工作树里都是完整副本，放在仓库内会让 `git status`、编辑器搜索、备份脚本全部变慢变吵。

可用 `YJ_WT_ROOT` 改到别处（例如放到别的盘）：

```bash
export YJ_WT_ROOT=/d/worktrees/exam
```

## 常用命令

```bash
scripts/wt.sh new <slug>                 # 建 topic/<slug> 分支 + 工作树（基于 main）
scripts/wt.sh new <slug> --with-deps     # 同上，并自动 npm ci 装前端依赖
scripts/wt.sh new <slug> --from <branch> # 基于某个未合入的分支续做（有依赖关系时用）
scripts/wt.sh list                       # 看所有工作树、分支、各自未提交改动数
scripts/wt.sh path <slug>                # 打印工作树路径，便于 cd
scripts/wt.sh rm <slug>                  # 合并后回收：删工作树 + 删分支
scripts/wt.sh rm <slug> --force          # 丢弃未合并改动（谨慎）
```

`<slug>` 规则：2–41 位小写字母/数字/连字符，例如 `exam-results-export`、`fix-login-captcha`。分支名固定为 `topic/<slug>`。

## 一个子话题的完整生命周期

```bash
scripts/wt.sh new exam-results-export --with-deps
cd "../考试项目-wt/exam-results-export"

# ……改代码、跑测试……

git add -A && git commit -m "feat(scores): 成绩导出 Excel"
git push -u origin topic/exam-results-export        # 可选：先上远端备份

# 回主工作树集成
cd "../../考试项目"
git merge --no-ff topic/exam-results-export
scripts/wt.sh rm exam-results-export
```

## 约定

1. **一个分支只能在一个工作树里检出** —— 这是 git 的硬限制，所以不要在两个目录里切到同一个分支。
2. **主工作树只做集成和发版**，日常改动都在子话题工作树里做；主工作树保持干净，合并冲突才好处理。
3. **分支从 `main` 起**；若某话题依赖另一个未合入的话题，用 `--from topic/xxx` 明确表达依赖，别在同一个工作树里混做两件事。
4. **合回前先 `git fetch && git rebase origin/main`**，把冲突解决在自己的分支里。
5. **每个工作树是独立检出**：
   - `node_modules/`、`dist/`、`oss-run/runtime/` 都是 gitignore 的，新工作树里没有，需要各自 `npm ci`（`--with-deps` 可代劳）；
   - 主工作树里**未提交/未跟踪**的文件（例如 `oss-run/pw/*.js` 巡检脚本、`output/e2e-shots/`）不会出现在新工作树中。需要共享的内容先提交，或手动拷贝。
6. **不要把工作树目录提交进仓库**，也不要给工作树根建软链指回主仓库。
7. 回收用 `rm` 而不是手动删目录 —— 手删会留下 `.git/worktrees/` 里的孤儿记录（可用 `git worktree prune` 清理）。

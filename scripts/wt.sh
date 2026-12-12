#!/usr/bin/env bash
#
# 多子话题并行开发 · git worktree 管理脚本
#
# 约定：
#   - 每个子话题 = 一个分支 topic/<slug> + 一个独立工作树 <工作树根>/<slug>
#   - 工作树根默认在仓库同级：<仓库目录名>-wt（可用 YJ_WT_ROOT 覆盖）
#   - 工作树放仓库之外，避免被 tsc / vite / eslint 的 ** 扫描到，也避免污染 git status
#
# 用法：
#   scripts/wt.sh new <slug> [--from <base>] [--with-deps]   新建子话题分支 + 工作树
#   scripts/wt.sh list                                       列出所有工作树及其分支/改动数
#   scripts/wt.sh path <slug>                                打印某子话题工作树路径
#   scripts/wt.sh rm   <slug> [--force]                      移除工作树并删除分支
#   scripts/wt.sh root                                       打印工作树根目录
#
# 环境变量：
#   YJ_WT_ROOT        工作树根目录（默认：仓库同级的 <仓库名>-wt）
#   YJ_MAIN_BRANCH    主分支（默认 main）
#   YJ_BRANCH_PREFIX  分支前缀（默认 topic）
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAIN_BRANCH="${YJ_MAIN_BRANCH:-main}"
PREFIX="${YJ_BRANCH_PREFIX:-topic}"
WT_ROOT="${YJ_WT_ROOT:-$(dirname "$REPO_ROOT")/$(basename "$REPO_ROOT")-wt}"
FRONT_DIR="oss-run/exam-front-react"

die() { echo "错误：$*" >&2; exit 1; }
info() { echo "  $*"; }

usage() { sed -n '3,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

check_repo() {
  git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || die "$REPO_ROOT 不是 git 仓库"
}

valid_slug() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]] \
    || die "子话题名需为 2-41 位小写字母/数字/连字符，例如 exam-results-export（收到：$1）"
}

cmd_root() { echo "$WT_ROOT"; }

cmd_list() {
  check_repo
  echo "仓库：$REPO_ROOT"
  echo "主分支：$MAIN_BRANCH"
  echo "工作树根：$WT_ROOT"
  echo
  printf '%s\n' "状态 | 分支 | 未提交 | 路径"
  printf '%s\n' "--------------------------------------------------------------"
  local path="" branch="" cur="" first=1
  while IFS= read -r line; do
    case "$line" in
      "worktree "*) path="${line#worktree }" ;;
      "branch "*)   branch="${line#branch refs/heads/}" ;;
      "")
        [ -n "$path" ] || continue
        if [ "$first" = "1" ]; then cur="主工作树"; first=0; else cur="子话题"; fi
        local dirty
        dirty="$(git -C "$path" status --porcelain 2>/dev/null | grep -c . || true)"
        printf '%s | %s | %s 项 | %s\n' "$cur" "${branch:-detached}" "${dirty:-0}" "$path"
        path=""; branch=""
        ;;
    esac
  done < <(git -C "$REPO_ROOT" worktree list --porcelain; echo)
}

cmd_new() {
  check_repo
  local slug="" base="$MAIN_BRANCH" deps=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --from)      shift; base="${1:-}"; [ -n "$base" ] || die "--from 需要分支名" ;;
      --with-deps) deps=1 ;;
      *)           slug="$1" ;;
    esac
    shift
  done
  [ -n "$slug" ] || die "缺少子话题名，例：scripts/wt.sh new exam-results-export"
  valid_slug "$slug"

  local branch="$PREFIX/$slug" wt_path="$WT_ROOT/$slug"
  git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null \
    && die "分支 $branch 已存在；换个名字，或先执行 scripts/wt.sh rm $slug"
  [ -e "$wt_path" ] && die "目录已存在：$wt_path"
  if ! git -C "$REPO_ROOT" rev-parse --verify --quiet "$base" >/dev/null; then
    if git -C "$REPO_ROOT" rev-parse --verify --quiet "origin/$base" >/dev/null; then
      base="origin/$base"
    else
      die "基准分支不存在：$base"
    fi
  fi

  mkdir -p "$WT_ROOT"
  git -C "$REPO_ROOT" worktree add -b "$branch" "$wt_path" "$base" >/dev/null
  info "已创建分支 $branch（基于 $base）"
  info "已创建工作树 $wt_path"

  if [ "$deps" = "1" ]; then
    if [ -f "$wt_path/$FRONT_DIR/package-lock.json" ]; then
      info "安装前端依赖（npm ci）…"
      ( cd "$wt_path/$FRONT_DIR" && npm ci --no-audit --no-fund >/dev/null 2>&1 ) \
        && info "依赖安装完成" || info "依赖安装失败，请进入目录手动执行 npm ci"
    else
      info "未找到 $FRONT_DIR/package-lock.json，跳过依赖安装"
    fi
  else
    local lock="$wt_path/$FRONT_DIR/package-lock.json"
    [ -f "$lock" ] && info "提示：工作树是干净检出，需要时执行 (cd \"$wt_path/$FRONT_DIR\" && npm ci)"
  fi

  echo
  echo "进入子话题工作树："
  echo "  cd \"$wt_path\""
  echo "完成后合回："
  echo "  git -C \"$wt_path\" add -A && git -C \"$wt_path\" commit -m \"<说明>\""
  echo "  git -C \"$REPO_ROOT\" merge --no-ff $branch"
  echo "  scripts/wt.sh rm $slug"
}

cmd_path() {
  [ -n "${1:-}" ] || die "缺少子话题名"
  local p="$WT_ROOT/$1"
  [ -d "$p" ] || die "工作树不存在：$p"
  echo "$p"
}

cmd_rm() {
  check_repo
  local slug="" force=0
  for a in "$@"; do
    case "$a" in
      --force) force=1 ;;
      *)       slug="$a" ;;
    esac
  done
  [ -n "$slug" ] || die "缺少子话题名"
  local branch="$PREFIX/$slug" wt_path="$WT_ROOT/$slug"

  if [ -d "$wt_path" ]; then
    if [ "$force" = "1" ]; then
      git -C "$REPO_ROOT" worktree remove --force "$wt_path" >/dev/null
    else
      git -C "$REPO_ROOT" worktree remove "$wt_path" >/dev/null 2>&1 \
        || die "工作树有未提交改动或未跟踪文件；确认可弃用后加 --force"
    fi
    info "已移除工作树 $wt_path"
  else
    info "工作树不存在，跳过：$wt_path"
  fi

  git -C "$REPO_ROOT" worktree prune
  if git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then
    if [ "$force" = "1" ]; then
      git -C "$REPO_ROOT" branch -D "$branch" >/dev/null
    else
      git -C "$REPO_ROOT" branch -d "$branch" >/dev/null 2>&1 \
        || die "分支 $branch 尚未合入 $MAIN_BRANCH；确认可弃用后执行 scripts/wt.sh rm $slug --force"
    fi
    info "已删除分支 $branch"
  fi
  info "剩余工作树："
  git -C "$REPO_ROOT" worktree list --porcelain \
    | sed -n 's/^worktree //p' \
    | sed 's/^/    /'
}

main() {
  local sub="${1:-help}"; shift || true
  case "$sub" in
    new)  cmd_new "$@" ;;
    list|ls) cmd_list "$@" ;;
    rm|remove) cmd_rm "$@" ;;
    path) cmd_path "$@" ;;
    root) cmd_root ;;
    help|-h|--help) usage ;;
    *) usage; exit 1 ;;
  esac
}

main "$@"

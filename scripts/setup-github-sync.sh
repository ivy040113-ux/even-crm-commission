#!/bin/sh
set -eu

cd "$(git rev-parse --show-toplevel)"
target=https://github.com/ivy040113-ux/even-crm-commission.git
current_hooks=$(git config --get core.hooksPath || true)
if [ -n "$current_hooks" ] && [ "$current_hooks" != ".githooks" ]; then
  printf '%s\n' "此工作区已有自定义 Git hooks，请先把 .githooks/post-commit 接入现有配置。" >&2
  exit 1
fi

if current_remote=$(git remote get-url --push --all github 2>/dev/null); then
  if [ "$current_remote" != "$target" ]; then
    printf '%s\n' "现有 github 远程地址与项目仓库不一致，请核对 git remote -v。" >&2
    exit 1
  fi
else
  git remote add github "$target"
fi

if command -v gh >/dev/null 2>&1; then
  git config --local credential.https://github.com.helper '!gh auth git-credential'
fi
git config --local core.hooksPath .githooks
printf '%s\n' "已配置。本地 main 或 sites 分支创建提交后，会自动推送到 GitHub 的 sites 分支。"

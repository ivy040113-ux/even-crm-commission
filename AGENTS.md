# GitHub 源码同步

此 checkout 的 Sites 版源码同步到 `ivy040113-ux/even-crm-commission` 的 `sites` 分支。代码改动通过验证后提交，并检查 GitHub 是否收到该提交。

如果当前 checkout 尚未启用 `.githooks`，在提交前运行 `sh scripts/setup-github-sync.sh`。提交后 hook 会推送本地 `main` 或 `sites`。同步遇到登录或分支冲突时，保留已有提交和远程历史。

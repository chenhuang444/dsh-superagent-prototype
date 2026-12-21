## 1. 配置与解析

- [x] 1.1 `src/deployment.ts`：新增 `GitlabServerConfigSchema`、`GitlabExtraRepoConfigSchema`、`servers`、`extraRepos` 与 `Deployment.gitlabAccounts`；服务器主项目的可选 `description`/`prepare`/`cleanup`；`gitlabOf`/`gitlabForRepo`/`gitlabAccountsOf`/`accountOfRepo` helpers。
- [x] 1.2 `resolveGitlab`：主服务器解析顺序与错误保持不变；新增服务器 id/host/connection/全局仓库 id 校验；逐台解析服务器与 `extraRepos`；合并 connections/repos/gitlabAccounts；新增 setup 错误码与中英文文案。
- [x] 1.3 `setupChangedActive`/`setupFields`：`servers`、`extraRepos` 参与 setup 变更与重启判断；`tests/deployment.spec.ts` 覆盖。

## 2. 命令、工具、Source 与链接

- [x] 2.1 `Commands` 经 `gitlabForRepo` 取绑定仓库账号的 glab/host；`tests/commands.spec.ts` 双服务器路由测试。
- [x] 2.2 GitLab Source：轮询、身份、环境变量、facts、URL 搜索按仓库服务器；`tests/gitlab-source.spec.ts` 覆盖双服务器轮询、身份、find 与 env。
- [x] 2.3 `gitlab_*` 工具、Channel、MR review/end notice、`orchestrator_read` 按仓库账号与地址；对应 `tests/gitlab-*.spec.ts` 覆盖。
- [x] 2.4 `Runtime.links` 按仓库提供 GitLab 地址；`ChannelLinks.gitlab.repos`；`http.setupView` 连接 identity 与 Deployment 面板服务器地址。

## 3. worker 环境

- [x] 3.1 多 GitLab 账号的 `glab` 分派 shim、每服务器 git credential/insteadOf、逐台 verify、personal pre-push guard；多服务器 blocked/`gh` 通用提示。
- [x] 3.2 `tests/environment.spec.ts` 覆盖按 origin/参数选择 glab、双 host git 配置与 verify。

## 4. 面板、文案、提示词与文档

- [x] 4.1 GitLab Source 新增“其他 GitLab 服务器”“其他服务器的仓库”卡片；主服务器字段标签明确化；`RowsField` 显示 facts；`tests/panel-source.spec.tsx` 覆盖编辑与保存。
- [x] 4.2 新 setup 错误码与中英文 locales；既有 GitLab 错误补充 host；`tests/locales.spec.ts` 通过。
- [x] 4.3 GitLab 提示词（cli/work）、README、SETUP、docs/001/006/007/008、CHANGELOG 更新。
- [x] 4.4 OpenSpec change 文档（proposal/design/spec/tasks/verification）。

## 5. 验证

- [x] 5.1 `pnpm typecheck`。
- [x] 5.2 `pnpm test` 全量（91 files / 1705 tests；最终运行结果见 verification.md）。
- [x] 5.3 `pnpm build`。
- [x] 5.4 `openspec validate add-multi-gitlab-servers --strict`。
- [x] 5.5 `git diff --check`。
- [x] 5.6 真实两台 GitLab 实例 setup/认证/轮询游标/worker glab/worker git fetch/prepare 冒烟（2026-12-21）；见 verification.md。
- [ ] 5.7 真实 Issue/评论 → Trigger → 评估 → worker → MR → 反应的端到端触发验证——未执行；见 verification.md。

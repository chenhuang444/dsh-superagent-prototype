## Why

公司有历史原因留下的两台 GitLab 服务，域名不同，部分仓库仍在老服务器上。现有 GitLab Source 只接受一台服务器的一个地址、一个 glab 账号和一个项目目录：`repos` 里的 companion 只能与主项目同属一台 GitLab（`docs/006`、`add-forge-connections` 明确把“两台 GitLab”列为 v1 非目标），因此无法在一个 superagent 部署里同时接收、评估和交付两台服务器上的仓库，也无法让一个需求跨两台服务器组成需求组。

## What Changes

- **配置模型**：GitLab Source 保留主服务器现有一组字段（`url`、`project`、`cli`、`identity`、`workerCli`、`trigger`、`repos`），新增 `servers`（其他 GitLab 服务器：`id`、`url`、`project`、`description`、`cli`、`identity`、`workerCli`、`trigger`、`prepare`、`cleanup`）和 `extraRepos`（其他服务器上的其他仓库：`id`、`connection`、`project`、`description`、`prepare`、`cleanup`）。服务器 `id` 同时是连接 id 和该服务器主项目的仓库 id。
- **解析与仓库目录**：`resolveGitlab` 先解析主服务器，再按 `servers` 顺序逐台解析各服务器及其 `extraRepos`；每台服务器有独立的 `GitlabAccount`、连接、glab、身份、触发词、项目权限和 token 检查。`Deployment.gitlabAccounts` 保存其他服务器账号；`connections` 包含每个 GitLab 服务器。仓库 id 在整个部署内唯一；跨服务器允许相同项目路径；服务器地址必须互不相同。新增服务端 id、主机重复、未知 `connection` 等 setup 错误及中英文文案。
- **按仓库的服务器路由**：`gitlabForRepo`/`gitlabAccountsOf` 按仓库的 `connection` 选择账号；`Commands` 用该账号的 glab、host 和项目 id；`gitlab_*` 工具、MR 读取/认领、end notice（`<repo>!<iid>` 与正确服务器链接）、acknowledgement 完成、`orchestrator_read` 资源、worker 的 `gitlab` 变量、`source_repo` 与候选选择都跟随仓库所属服务器。GitLab Source 统一轮询全部服务器，各仓库继续使用独立游标、Thread、Trigger id 和 KV 键。
- **worker 环境**：一个 `glab` shim 按命令参数里的 host/仓库 URL、当前仓库 `origin`、最后主服务器选择对应服务器的 glab 并设置 `GITLAB_HOST`；git 配置包含每台服务器的 credential helper 与 URL 重写；`verify` 逐台检查。personal 模式下任一服务器为 personal 即安装 pre-push guard。`gh` 失败提示与 blocked hint 在多服务器时不再只提主账号。
- **策略与面板**：所有 GitLab 服务器共享 GitLab Source 的 allowed、bots、admission table、`observe*` 与轮询设置（本版不做按服务器拆分策略）；每台服务器的身份、触发词、glab 和项目独立。GitLab 卡片新增“其他 GitLab 服务器”“其他服务器的仓库”卡片编辑，并在服务器列表下列出其他服务器账号与警告；Deployment 面板为每个连接显示服务器地址。
- **兼容与回归**：没有 `servers`/`extraRepos` 的现有 GitLab 部署行为、键、提示词、环境变量和单服务器路径不变；GitHub/Gerrit 不变；GitLab + Gerrit 混合部署继续支持，并可与额外 GitLab 服务器共存。文档、提示词、CHANGELOG 与测试同步更新。

## Capabilities

### New Capabilities
- `multi-gitlab-servers`：一个 GitLab Source 连接多台 GitLab 服务器的配置、解析、仓库目录、按仓库路由、worker 环境、共享策略与兼容边界。

### Modified Capabilities
<!-- 仓库未归档既有能力；本 change 修改 add-forge-connections / add-gitlab-forge 所描述的 GitLab Source 边界，并保留其单服务器行为。 -->

## Impact

- 代码：`src/deployment.ts`、`src/sources/gitlab*.ts`、`src/app/tools/gitlab.ts`、`src/app/tools/executor.ts`、`src/forge/gitlab*.ts`、`src/forge/types.ts`、`src/infra/commands.ts`、`src/infra/environment.ts`、`src/app/runtime.ts`、`src/app/http.ts`、`src/client/deployment.tsx`、`src/client/settings-kit.tsx`、`src/client/locales.ts`、`src/setup.ts`。
- 数据：`Deployment` 新增可选 `gitlabAccounts`；`GitlabAccount` 结构不变；不改 SQLite schema、不改既有 KV 键。`settings.sources.gitlab.config` 新增可选 `servers`、`extraRepos`（默认空数组），旧设置直接兼容。
- 测试：新增/扩展 `tests/gitlab-setup.spec.ts`、`tests/gitlab-source.spec.ts`、`tests/gitlab-tools.spec.ts`、`tests/gitlab-channel.spec.ts`、`tests/gitlab-mr.spec.ts`、`tests/gitlab-read.spec.ts`、`tests/commands.spec.ts`、`tests/environment.spec.ts`、`tests/deployment.spec.ts`、`tests/panel-source.spec.tsx`、`tests/panel-deployment.spec.tsx`；全量回归保持通过。
- 文档：`docs/001`、`docs/006`、`docs/007`、`docs/008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`prompts/forge/gitlab/{cli,work}.md`。
- 外部依赖：无新增依赖。

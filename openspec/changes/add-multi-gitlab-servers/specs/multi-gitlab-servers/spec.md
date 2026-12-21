## ADDED Requirements

### Requirement: 多 GitLab 服务器配置

GitLab Source SHALL 接受可选 `servers` 与 `extraRepos` 配置：`servers` 每项包含 `id`、`url`、`project`、`cli`、`identity`、`workerCli` 与 `trigger`，及可选 `description`、`prepare`、`cleanup`（作用于该服务器的主项目）；`extraRepos` 每项包含 `id`、`connection`、`project` 及可选 `description`、`prepare`、`cleanup`。`servers` 与 `extraRepos` 默认均为空数组；未配置时 GitLab Source 的行为、键与提示词与旧版一致。

- 服务器 `id` SHALL 匹配小写 id 规则，在部署内唯一，且不得为 `main`、`ci`、`issues`、`merge_requests`、`commits` 或 `gitlab`；它同时作为该服务器的连接 id 与主项目仓库 id。
- 服务器条目的 `description`、`prepare`、`cleanup` SHALL 出现在该服务器主项目对应的仓库记录中，空值不覆盖全局命令；`extraRepos.connection` SHALL 指向一个已配置的 `servers[].id`；`extraRepos[].id` 与全部服务器 id、主服务器 `repos[].id`、`main` 在部署内唯一。
- 各服务器 `url` 的 host（含端口）SHALL 互不相同，且与主服务器不同。
- 同一服务器内部，主项目与 `extraRepos`、以及彼此之间项目 canonical path 不得重复；不同服务器之间允许相同项目路径。

#### Scenario: 两台 GitLab 服务器

- **WHEN** GitLab Source 配置主服务器 `https://gitlab.example.com`（`acme/widgets`）及 `servers: [{ id: legacy, url: https://gitlab.legacy.example.com, project: legacy/app, cli: glab-legacy }]`，并配置 `extraRepos: [{ id: legacy-web, connection: legacy, project: legacy/web }]`
- **THEN** setup 依次解析主服务器与 `legacy` 服务器及其仓库；`connections` 含 `gitlab` 与 `legacy`；`repos` 依次含 `main`、主服务器 companions、`legacy`、`legacy-web`；`gitlabAccounts.legacy` 保存 legacy 账号

#### Scenario: 未配置额外服务器

- **WHEN** 旧 GitLab 配置没有 `servers` 与 `extraRepos`
- **THEN** 解析结果、仓库目录、连接、提示词、环境变量与测试快照与旧版一致

#### Scenario: 非法服务器/仓库引用

- **WHEN** 两个服务器使用相同地址、服务器 id 为保留值或重复、`extraRepos.connection` 未配置、仓库 id 冲突
- **THEN** setup 在 GitLab 卡片报告对应 `gitlabServer*` / `gitlabRepo*` 错误并停止，不开始轮询

### Requirement: 按仓库的 GitLab 服务器路由

部署 SHALL 以仓库的 `connection` 选择其 GitLab 账号：`Commands`、Source 轮询与身份判断、`gitlab_*` 工具、MR 读取/认领/结束通知、Channel 回复与反应、`orchestrator_read` 资源、执行环境变量与链接都 SHALL 使用该仓库所属服务器的账号、glab、host、项目 id 与 web 地址。

- `Deployment.gitlab` SHALL 仍为主服务器账号；`gitlabForRepo(deployment, repo)` 对主服务器仓库返回主账号，对额外服务器仓库返回 `gitlabAccounts[repo.connection]`。
- 仓库 Thread/Trigger/KV 键 SHALL 继续以仓库 id 为前缀；额外服务器主项目以 server id 为仓库 id（如 `gitlab:legacy:mr:12`、`legacy!12`、`gitlab/legacy/…`）。
- 工作环境变量 `DSH_SUPERAGENT_GITLAB_URL`、`ACCOUNT`、`PROJECT`、`PROJECT_ID`、`IDENTITY`、`TRIGGER`、`COMMIT_EMAIL` SHALL 来自 Ticket 仓库所属服务器与仓库。
- 完整 GitLab 页面 URL 的搜索 SHALL 同时匹配项目路径与服务器 host；项目路径相同但 host 不匹配时不解析。

#### Scenario: legacy 仓库的回复与 MR

- **WHEN** Ticket 的仓库为 `legacy`（`legacy/app`），worker 调用 `gitlab_reply` 或 `gitlab_mr_create`
- **THEN** 宿主用 `legacy` 的 glab 与 `--hostname gitlab.legacy.example.com` 访问项目 `101`；返回的链接使用 `https://gitlab.legacy.example.com/legacy/app/...`；`accountOfRepo` 返回 legacy 账号

#### Scenario: 结束通知与聊天链接

- **WHEN** `legacy` 仓库的 MR `!9` 合并，Ticket 有 Feishu 渠道
- **THEN** end notice 文本为 `[legacy!9](https://gitlab.legacy.example.com/legacy/app/-/merge_requests/9) 已合并。`；无仓库的聊天地址仍链接主服务器

#### Scenario: 双服务器轮询与身份

- **WHEN** 主服务器与 legacy 服务器均有新 Issue；legacy Issue 的正文只 @ 主服务器账号或只 @ legacy 账号
- **THEN** Source 用各服务器自己的 glab/项目 id 轮询；只有 @ legacy 账号的 Issue 触发 Trigger；legacy 仓库的游标、Thread 与标签使用 `legacy` 前缀

### Requirement: worker 环境覆盖所有 GitLab 服务器

worker 环境 SHALL 为每台已配置服务器提供 `glab` 调用、git 凭据与校验：多台服务器共用一个 `glab` shim，该 shim SHALL 按命令参数中的 host/仓库 URL、当前仓库 `origin`、最后主服务器选择账号；git 配置 SHALL 为每台服务器写 credential helper 与 URL 重写；verify SHALL 逐台检查；任一服务器为 personal 时安装一份 pre-push guard。

- 单服务器时 `glab` shim 的输出、`GITLAB_HOST` 设置与旧版一致。
- 多服务器时 blocked command 提示与 `gh` 失败提示 SHALL NOT 只点名主服务器账号。
- personal 模式下每台服务器 SHALL 使用自己的 worker glab（`workerCli`）。

#### Scenario: legacy 仓库自动选择 legacy glab

- **WHEN** worker 在 `legacy` 仓库的 checkout 中运行 `glab api user`，或参数中带 `--hostname gitlab.legacy.example.com` / `--repo https://gitlab.legacy.example.com/legacy/app`
- **THEN** shim 使用 legacy 的 glab、`GLAB_CONFIG_DIR` 与 `GITLAB_HOST=gitlab.legacy.example.com`

#### Scenario: 主仓库与无仓库上下文

- **WHEN** worker 在主服务器仓库中运行 `glab`，或无仓库上下文且参数未指定 host/URL
- **THEN** shim 使用主服务器 glab

### Requirement: 共享策略与兼容边界

GitLab Source 的 allowed、bots、admission table、`observe*` 与轮询/失败设置 SHALL 由该 Source 的所有服务器共享；每台服务器的身份、触发词、glab、worker glab 与项目独立。GitLab 与 Gerrit 的混合部署 SHALL 继续支持，并可与额外 GitLab 服务器共存。

- 多台服务器之间允许同用户名共用 allowed 条目；不提供按服务器的策略拆分。
- 额外服务器不得改变 GitHub 基线、单服务器 GitLab 行为，或 GitLab + Gerrit 既有测试。
- GitLab 卡片 SHALL 提供 Other GitLab servers 与 Repositories on other servers 编辑；Deployment 面板 SHALL 为每个连接显示服务器地址。

#### Scenario: GitLab 主 + Gerrit 副 + 额外 GitLab 服务器

- **WHEN** 部署同时配置 Gerrit 连接与 GitLab `servers`
- **THEN** `forges` 为 `['gitlab', 'gerrit']`，`connections` 包含所有 GitLab 服务器与 Gerrit；`repos` 唯一性由合并检查保证

#### Scenario: 策略共享

- **WHEN** 主服务器与 legacy 服务器的用户都在 allowed 列表中
- **THEN** 两台服务器的 Trigger 都按同一 GitLab allowed 列表与 admission table 判断；`observeComments` 等开关对两台服务器同时生效

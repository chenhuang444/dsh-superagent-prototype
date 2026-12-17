## Purpose

规定多仓库部署里主仓库之外的 companion 仓库如何配置、启动时如何校验，运行时如何使用解析后的仓库目录，以及仓库级准备/清理命令与多仓库执行环境变量的行为；单仓库与 GitHub 部署保持现状。

## ADDED Requirements

### Requirement: Companion 仓库配置

GitLab Source 的设置 SHALL 接受 companion 仓库列表 `repos`，每项为 `{ id, project, description?, prepare?, cleanup? }`。主仓库仍由 `project` 声明。

- `id` SHALL 匹配 `^[a-z][a-z0-9-]{0,31}$`，最多 10 个 companion；不得重复；`main`、`ci`、`issues`、`merge_requests`、`commits` 为保留 id，不得用作 companion id（后三者也是主仓库只读资源的路径首段，用于消除 `gitlab/<repoId>/...` 与 `gitlab/issues/...` 的歧义）。
- `project` SHALL 使用与主项目相同的 `group/name` 规则（可含子组）；与主项目及彼此按规范化路径比较不得重复。
- `description` 可选，最多 500 字，用于评估与主 Session 选择仓库（关键词写在 description 中，不单独设 keywords 字段）。
- `prepare`、`cleanup` 可选；空字符串或省略时回退全局命令（见「仓库级准备与清理命令」）。
- 修改 `repos` 属于 setup 字段：保存成功后重启 dsh-superagent，与修改 `project` 相同。
- GitLab Source 设置卡 SHALL 提供 companion 仓库列表的编辑入口：每个 companion 以一张带标题的卡片编辑，`id`、`project`、`description`、`prepare`、`cleanup` 各有可见的中英文标签与简短说明；说明与命令使用占满卡片宽度的多行输入以显示长内容，已保存的 `id` 只读；未配置的 GitHub 部署不出现该字段。

#### Scenario: 保存合法的 companion 列表

- **WHEN** 在 GitLab Source 设置中配置 `repos: [{ id: 'web', project: 'acme/web', description: '前端 web 应用' }, { id: 'proto', project: 'acme/proto', prepare: 'git -C /srv/proto worktree add …' }]` 并保存
- **THEN** 保存成功、dsh-superagent 重启，并在启动时逐个校验 companion 仓库；面板保留该列表

#### Scenario: 非法或保留 id

- **WHEN** companion 的 `id` 为 `Web`、`web_app`、`main`、`ci`、`issues`、`merge_requests` 或 `commits`，或长度超过 32 字符
- **THEN** 配置被拒绝，并指出 `id` 的规则或保留 id；不开始轮询

#### Scenario: 重复项目或超过上限

- **WHEN** 某 companion 的 `project` 与主项目相同、两个 companion 指向规范化后相同的项目路径，或 companion 数量超过 10 个
- **THEN** 配置或启动校验失败，并指出冲突的仓库或数量上限

#### Scenario: 空 prepare 或 cleanup

- **WHEN** 某 companion 配置了 `prepare: ''` 或省略 `prepare`
- **THEN** 该仓库的准备命令回退全局命令（见「仓库级准备与清理命令」）

### Requirement: 启动时解析 companion 仓库

启动校验 SHALL 先解析主项目，再逐个探测每个 companion 仓库。每个 companion 的规范化项目路径、数字项目 id、默认分支与当前账号在项目上的角色 SHALL 来自 GitLab；账号角色 SHALL 至少为 Developer。

- 全部成功时，运行时仓库目录（`Deployment.repos`）SHALL 为 `[main, ...companions]`，companion 按声明顺序；`main` 的仓库 id 为 `main`，其 project、projectId、defaultBranch、web 与主账号一致；每个 companion SHALL 提供 `id`、`forge`（当前为 `gitlab`）、`source`（当前为 `gitlab`）、规范化 `project`、数字 `projectId`、`defaultBranch`、`web`（服务器地址）、`description`、`prepare`、`cleanup`。全部仓库同属一个 GitLab 服务器与账号；`Deployment.repository` 仍是主仓库。
- 任一 companion 不可读、未返回项目信息、无 Developer 及以上权限、或与主项目或其他 companion 规范化路径重复时，setup SHALL 失败并停在 setup 问题，不开始轮询；错误 SHALL 指明该仓库的 id 与 project 及原因（不可读、未返回、无推送权限或重复）。
- 未配置 companion 的 GitLab 部署：仓库目录只有 `main`；现有 setup 行为与错误保持不变。
- GitHub 部署：仓库目录只有 `{ id: 'main', forge: 'github', source: 'github', project: <repository>, web: 'https://github.com' }`，没有 companion 配置。

#### Scenario: 全部 companion 可读且有 Developer 权限

- **WHEN** 主项目为 `acme/app`，`repos` 声明 `web`（`acme/web`）与 `proto`（`acme/proto`），账号在两个项目上均为 Developer 或更高
- **THEN** 启动成功；`Deployment.repos` 依次为 `main`（`acme/app`）、`web`（GitLab 返回的规范化路径与数字 id）、`proto`；`web` 与 `proto` 的 `defaultBranch` 来自 GitLab

#### Scenario: 某 companion 不可读

- **WHEN** companion `proto` 指向不存在或当前账号无权读取的项目
- **THEN** setup 报错并指出 `proto` 与 `acme/proto` 不可读；所有仓库都不轮询

#### Scenario: 某 companion 权限不足

- **WHEN** 账号在 companion `web` 上只有 Reporter 权限
- **THEN** setup 报错并指出 `web` 没有推送权限（低于 Developer）；不轮询

#### Scenario: 规范化路径重复

- **WHEN** 主项目为 `acme/app`，companion 声明 `id: 'app', project: 'ACME/App'`，规范化后与主项目相同
- **THEN** 校验失败并指出重复；不轮询

#### Scenario: 未配置 companion 或使用 GitHub

- **WHEN** 一个 GitLab 部署没有填写 `repos`，或部署使用 GitHub
- **THEN** 仓库目录只有 `main`；GitLab 部署保留现有 setup 行为，GitHub 部署的 `main` 为固定的 GitHub 仓库描述

### Requirement: 仓库级准备与清理命令

companion 配置了非空 `prepare` 时，该仓库的 Ticket SHALL 使用它作为准备命令；否则 SHALL 使用全局 `executor.prepare`。companion 配置了非空 `cleanup` 时，其 Ticket 的目录清理 SHALL 使用它；否则使用全局 `executor.cleanup`。空字符串与省略均回退全局命令。每个 Ticket 各自运行一次准备与一次清理；没有 Ticket 的孤儿目录清理使用全局 `cleanup`。

准备/清理命令 SHALL 收到该 Ticket 的完整执行环境变量，包括多仓库变量（`DSH_SUPERAGENT_REPO_ID`、`DSH_SUPERAGENT_REPO_ROLE`、`DSH_SUPERAGENT_REPO_PROJECT`）与组内变量（`DSH_SUPERAGENT_GROUP_*`），从而可按 `$DSH_SUPERAGENT_REPO_ID` 分支。单 `main` 仓库 Ticket 与 GitHub 部署仍使用全局命令，变量集合不变。

#### Scenario: companion 覆盖 prepare

- **WHEN** `web` 的 `prepare` 非空，`proto` 未配置 `prepare`，组内同时有 `web` 与 `proto` 的 Ticket
- **THEN** `web` Ticket 的准备命令运行 `web` 的 `prepare`；`proto` Ticket 与主仓库 Ticket 运行全局 `prepare`

#### Scenario: companion 覆盖 cleanup

- **WHEN** 清理一个属于 `web` 仓库的已结束 Ticket 目录，且 `web` 配置了非空 `cleanup`
- **THEN** 清理运行 `web` 的 `cleanup`；清理其他仓库 Ticket 或孤儿目录时运行全局 `cleanup`

#### Scenario: 准备命令按仓库分支

- **WHEN** 全局 prepare 命令读取 `$DSH_SUPERAGENT_REPO_ID` 分支
- **THEN** 组内 companion Ticket 的准备命令看到该 Ticket 的仓库 id，组内主 Ticket 看到 `main`，两者可使用不同本地克隆路径

#### Scenario: 单仓库保持全局命令

- **WHEN** 部署只有 `main`，一个 GitHub 或 GitLab Ticket 开始与结束
- **THEN** 准备与清理仍运行全局 `executor.prepare` 与 `executor.cleanup`，环境变量与现状逐字一致

### Requirement: 多仓库执行环境变量

满足以下任一条件的 Ticket 为多仓库 Ticket：其 `repoId` 不是 `main`，或它属于一个需求组。多仓库 Ticket 的执行环境 SHALL 增加 `DSH_SUPERAGENT_REPO_ID`（仓库 id）、`DSH_SUPERAGENT_REPO_ROLE`（`change` 或 `context`）、`DSH_SUPERAGENT_REPO_PROJECT`（仓库的规范化项目路径）。属于需求组的 Ticket 还 SHALL 增加 `DSH_SUPERAGENT_GROUP_ID`、`DSH_SUPERAGENT_GROUP_NAME`、`DSH_SUPERAGENT_GROUP_DIR`。

既有 `DSH_SUPERAGENT_DIR`、`DSH_SUPERAGENT_NAME`、`DSH_SUPERAGENT_TICKET`、`DSH_SUPERAGENT_BLOCKED_COMMANDS` 保持不变；仅 `main` 仓库且不属于组的 Ticket 的变量名与取值 SHALL 逐字不变（GitHub 回归快照不变）。主 Ticket 的 `DSH_SUPERAGENT_NAME` 等于组名；companion Ticket 的 `DSH_SUPERAGENT_NAME` 仍是自己的短名。

GitLab Source 的 `DSH_SUPERAGENT_GITLAB_PROJECT` 与 `DSH_SUPERAGENT_GITLAB_PROJECT_ID` SHALL 取 Ticket 所属仓库；没有 Ticket 时取主仓库。其余 GitLab 变量（`DSH_SUPERAGENT_GITLAB_URL`、`_ACCOUNT`、`_IDENTITY`、`_TRIGGER`、`_COMMIT_EMAIL`、`_ISSUE_IID`、`_MR_IID`、`_MR_HEAD`）保持不变。

面板的变量声明 SHALL 仅当部署配置了 companion 仓库时列出新变量及中英文说明；GitHub 部署与只配置主仓库的部署保持原有变量清单。

#### Scenario: 仅 main 仓库的 GitHub Ticket

- **WHEN** GitHub 部署的一个 Issue 或 PR 发起 Ticket
- **THEN** 其执行环境与现有快照逐字一致，不含 `DSH_SUPERAGENT_REPO_*` 或 `DSH_SUPERAGENT_GROUP_*`

#### Scenario: 仅 main 仓库的 GitLab Ticket

- **WHEN** 一个未配置 companion 的 GitLab 部署发起 Ticket
- **THEN** 执行环境不含 `DSH_SUPERAGENT_REPO_*` 与 `DSH_SUPERAGENT_GROUP_*`；`DSH_SUPERAGENT_GITLAB_PROJECT` 与 `_PROJECT_ID` 为主项目

#### Scenario: 组内 companion Ticket

- **WHEN** 组内 `web`（`change`）Ticket 启动
- **THEN** 环境含 `DSH_SUPERAGENT_REPO_ID=web`、`DSH_SUPERAGENT_REPO_ROLE=change`、`DSH_SUPERAGENT_REPO_PROJECT=acme/web`、`DSH_SUPERAGENT_GROUP_ID`、`DSH_SUPERAGENT_GROUP_NAME`、`DSH_SUPERAGENT_GROUP_DIR`；`DSH_SUPERAGENT_GITLAB_PROJECT=acme/web`，`DSH_SUPERAGENT_GITLAB_PROJECT_ID` 为 `web` 的数字项目 id；`DSH_SUPERAGENT_NAME` 为该 Ticket 自己的短名

#### Scenario: 组内主 Ticket 属于 main

- **WHEN** 组的主 Ticket 是主仓库 `main` 的 `change`（或 `context`）Ticket
- **THEN** 环境含 `DSH_SUPERAGENT_REPO_ID=main`、对应 `DSH_SUPERAGENT_REPO_ROLE`、`DSH_SUPERAGENT_REPO_PROJECT` 为主项目路径，以及三个 `DSH_SUPERAGENT_GROUP_*`；`DSH_SUPERAGENT_NAME` 等于组名

#### Scenario: 不属于组的 companion 单 Ticket

- **WHEN** 飞书请求只点名 companion `web`，创建单个 `web` Ticket（不建组）
- **THEN** 环境含 `DSH_SUPERAGENT_REPO_ID=web`、`DSH_SUPERAGENT_REPO_ROLE=change`、`DSH_SUPERAGENT_REPO_PROJECT=acme/web`，不含 `DSH_SUPERAGENT_GROUP_*`；`DSH_SUPERAGENT_GITLAB_PROJECT=acme/web`、`_PROJECT_ID` 为 `web` 的数字项目 id

#### Scenario: 面板变量声明

- **WHEN** 部署配置了 companion 仓库，打开 Execution 设置或变量说明
- **THEN** 列出 `DSH_SUPERAGENT_REPO_ID`、`_REPO_ROLE`、`_REPO_PROJECT`、`_GROUP_ID`、`_GROUP_NAME`、`_GROUP_DIR` 及中英文说明；未配置 companion 的部署不列出这些变量

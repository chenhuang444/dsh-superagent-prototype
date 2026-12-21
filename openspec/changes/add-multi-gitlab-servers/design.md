# Design — 多 GitLab 服务器

## Context

基线 `8d51c86`（`0.2.2-rc.3`）的 GitLab Source 是“单台服务器 + 多个项目”的模型：`GitlabAccountsSchema` 只有一组 `url`/`project`/`cli`/`identity`/`workerCli`/`trigger`/`repos`，`resolveGitlab` 只产生一个 `GitlabAccount`、一个 `gitlab` 连接和以 `main` 为首的仓库目录；`Commands`、`gitlab_*` 工具、Channel、MR review、worker 环境与链接都从 `deployment.gitlab` 读取唯一账号与地址。`add-forge-connections` 的 v1 把“同一 forge 的两个连接/账号（两台 GitLab）”列为非目标。

用户需要在一个部署里同时接入两台域名不同的 GitLab：主服务器承载多数项目，老服务器仍有历史仓库。目标不是把老 GitLab 当作 Gerrit 那样的第二 forge（它仍是 GitLab，共享 GitLab 提示词、工具、skill 和策略），而是让同一个 GitLab Source 拥有多台服务器的连接。

## Goals / Non-Goals

**Goals**

- GitLab Source 可配置多台 GitLab 服务器，每台有独立地址、主项目、glab、身份（dedicated/personal）、worker glab、触发词，以及该服务器上的其他仓库。
- 仓库目录、Thread/Trigger/KV、评测、worker 提示词/工具/环境、review 绑定与结束通知、卡片的链接都按仓库所属服务器工作；跨服务器需求组自然成立。
- 单服务器 GitLab、GitHub、Gerrit、GitLab + Gerrit 现有行为不变；`servers`/`extraRepos` 为空时逐字保持旧路径。
- 面板可编辑并校验服务器与仓库；错误信息能指出是哪台服务器。

**Non-Goals**

- 不做两台 GitLab 各自独立的 allowed list、admission table、bot list、`observe*` 或轮询设置：本版这些仍由 GitLab Source 共享（一台部署一份 GitLab 策略）。
- 不做同一台 GitLab 服务器的两个账号/两个 glab 连接；服务器地址必须互不相同。
- 不做 GitHub/Gerrit 的多连接，不改变“GitLab 主 + Gerrit 副”的支持范围（额外 GitLab 服务器可与 Gerrit 共存）。
- 不做按服务器拆分的团队提示词/模型设置；不改变 worker 无 GitLab 凭据或 Gerrit 无凭据的边界。
- 不自动迁移已有 `repos`；新增字段默认空。

## Decisions

### D1. 配置：主服务器字段 + `servers` + `extraRepos`

`GitlabAccountsSchema` 新增：

```ts
servers: GitlabServerConfigSchema[]   // id, url, project, description?, cli, identity, workerCli, trigger, prepare?, cleanup?
extraRepos: GitlabExtraRepoConfigSchema[] // id, connection, project, description?, prepare?, cleanup?
```

- 主服务器继续使用 `url`/`project`/`cli`/`identity`/`workerCli`/`trigger` 与 `repos`；`servers` 不嵌套 `repos`，其他服务器的仓库统一放在 `extraRepos` 并用 `connection` 指向服务器 `id`；服务器条目上的可选 `description`/`prepare`/`cleanup` 作用于该服务器的主项目（主服务器的 `main` 仍无 per-repo 覆盖，沿用全局命令）。`RowsField` 不支持嵌套 rows，这样复用现有卡片 UI；主服务器的 `repos` 保持不变，避免破坏已有面板和测试。
- 服务器 `id` 同时是连接 id 和该服务器主项目的仓库 id；`id` 保留 `main`、`ci`、`issues`、`merge_requests`、`commits`、`gitlab`。`extraRepos` 的 `id` 在整个部署内唯一，且不得与任何服务器 id 或其他仓库 id 冲突。
- 选择固定字段而不是把 GitLab 改造成“多 Source 实例”：Source id 继续是 `gitlab`，`source`/Thread/Trigger/policy 语义不变，`gitlab_*` 工具、GitLab 提示词、skill 与规则 `sources: ['gitlab']` 对两台服务器同时生效；避免一次巨大的 SourceRegistry/策略多实例改造，并保留跨服务器需求组。

### D2. 部署与解析：`resolveGitlab` 逐台解析

- `Deployment.gitlab` 仍为主服务器账号；新增 `Deployment.gitlabAccounts?: Record<connectionId, GitlabAccount>`。`connections` 含主连接（id `gitlab`）与每台额外服务器；`forges` 仍为 `['gitlab']`（按 forge kind 去重），所以 `activeForges`、`ForgeEnvironment` 与 `forgeOf` 不需要变成多实例。
- 新增 helpers：`gitlabOf(deployment, connection = 'gitlab')`、`gitlabForRepo(deployment, repo?)`、`gitlabAccountsOf(deployment)`、`accountOfRepo(deployment, repo)`。`accountOf(deployment, 'gitlab')` 保持返回主账号，避免改变旧调用方。
- `resolveGitlab` 顺序：先按现有逻辑解析主服务器（保持错误码、错误顺序与调用顺序），随后校验服务器 id、`extraRepos.connection`、全局仓库 id、服务器地址重复；再逐台解析服务器：字段必填、地址格式、host、`glab`、账号、身份、项目权限、companion 项目、token/worker 检查，最后合并 `connections`、`repos`（主服务器 `[main, ...repos]`，再按服务器顺序 `[serverId, ...extraRepos(connection=serverId)]`）、`gitlabAccounts` 与 `forges: ['gitlab']`。
- 服务器地址必须互不相同（含主服务器）：worker 只有一个 `glab` shim，host 是分派依据；同一 host 不同端口可以区分，但同一 host:port 不允许。
- 跨服务器相同项目路径允许（不同服务器是不同项目）；同一服务器内仍按 canonical path 去重。主服务器与各服务器的项目重复检查各自独立。
- 新增 `SetupError`：`gitlabServerReservedId`、`gitlabServerDuplicateId`、`gitlabServerDuplicateHost`、`gitlabServerUrlUnset`、`gitlabServerProjectUnset`、`gitlabServerCliUnset`、`gitlabServerCliMissing`、`gitlabRepoUnknownConnection`；既有项目/仓库/账号错误补充 host（以及 `server` 值）以指明服务器，并在中英文 prompt/文案中同步。

### D3. 按仓库的服务器路由

- 仓库的 `connection` 是唯一判据：`gitlabForRepo(deployment, repo)` 取对应 `GitlabAccount`。`Commands` 的 `glab`、`gitlab`、`gitlabPages` 都由绑定仓库的账号给出 glab 与 `--hostname`，项目路径仍由该仓库的 `projectId` 组成。
- Source：`gitlabKind.environment.values` 依 Ticket 仓库给出 `DSH_SUPERAGENT_GITLAB_URL/ACCOUNT/PROJECT/PROJECT_ID/IDENTITY/TRIGGER/COMMIT_EMAIL`；`pollRound` 的每个调用经 `withRepo` 走对应服务器；`intakeNotes`、身份判断（`byAgent`/`addressOn`）、`pollProjectCi` 的 URL 都使用该仓库账号；Thread/Trigger id 与 KV 继续以仓库 id 为前缀（服务器主项目使用 server id），不新增维度。
- 工具与 channel：`gitlab_*` 工具、`gitlab_mr_*`、`gitlab_reply/resolve/...`、`sendGitlab` 都用 Ticket/地址仓库的账号；`gitlab_reply` 返回的链接、`mrEndNotices` 的链接与名称、`gitlabLink` 指向该仓库的服务器地址。`ChannelLinks.gitlab` 增加按仓库 id 的地址表，由 `Runtime.links()` 从 `resolved.repos` 构造。
- review：`readMr` 经 `Commands.withRepo` 已路由；`agentMr`/`claimMr`/`guardPersonalMr`/`mrEndNotices` 改用仓库账号；Thread 形状不变，`mr_number` 与 `<repo>!<iid>` 语义不变（额外服务器的主项目仓库 id 为 server id）。
- 搜索：`gitlabKind.find` 匹配完整 URL 的 host 与 project（同项目路径跨服务器不再误配），`!n`/`#n` 仍指主仓库。

### D4. worker 环境

- `ForgeEnvironmentInput` 增加 `gitlabAccounts`；`writeEnvironment`/`verifyEnvironment` 仍按 forge 组合一个 GitLab 环境。
- 单服务器：`glab` shim 与原来完全一致（`GITLAB_HOST=<host>` + 账号 glab）。
- 多服务器：一个 `glab` shim 先扫描参数里是否出现已配置的 host（按长度降序避免后缀误配，覆盖 `--hostname`、`--repo`、仓库 URL），否则读取当前仓库 `origin`（`git remote get-url origin`），否则默认主服务器；选出账号后设置 `GITLAB_HOST` 并 exec 对应账号的 glab。personal 模式使用该账号的 workerClI。
- `gitConfig` 为每台服务器写 `[credential "<url>"]`、`[url "<url>/"]` 的 insteadOf；`verify` 逐台检查 credential helper；`hooks` 在任一服务器为 personal 时安装一份 pre-push guard。
- blocked hint 与 `gh` 失败 shim：单服务器保持原消息；多服务器改为不点名单一账号的通用提示。

### D5. 策略、面板、提示词与兼容

- 策略/observe/轮询共享：allowed 用户名可同时列两台服务器的人；同用户名在不同服务器视为同一 allowed 主体（已在文档中披露）。触发词、身份、glab 与项目按服务器独立。
- GitLab 卡片的“主服务器”字段标签明确化，新增“其他 GitLab 服务器”（cards：服务器 id、地址、主项目、glab、身份、执行器 glab、触发词）与“其他服务器的仓库”（cards：仓库 id、所属服务器、项目、说明、准备/清理命令）。`RowsField` 支持显示 `facts`，`facts.servers` 列出其他服务器账号、身份与警告。
- `http.setupView.connections` 为每个 GitLab 连接取对应账号的 identity；Deployment 面板为每个连接显示服务器地址。
- 提示词：GitLab `cli.md` 说明 `glab` 会按 ticket 仓库/参数选择服务器，其他已配置服务器可显式 `--hostname` 或 `--repo`；`work.md` 改为“该服务器上的 GitLab 账号”；其余文本保持。
- 兼容：`servers`/`extraRepos` 默认 `[]`；单服务器测试、GitHub 快照、GitLab+Gerrit 混合测试不变。文档更新 `docs/006`（新增 Additional GitLab servers、支持组合表、worker env、setup 错误与升级）。新增 OpenSpec 能力 `multi-gitlab-servers`。

## Risks / Trade-offs

- **共享策略**：两台服务器的 allowed/bots/admission/observe 共用一份；同名用户跨服务器不可区分。对本需求（不同服务器、多数为同一批人）可接受；若需独立策略，后续将 policy key 扩展到 connection，属于下一版。
- **静态 blocked/`gh` 提示**：多服务器下无法像单服务器那样点名具体账号，因此使用通用提示；实际 `glab` 调用仍按 host 正确分派。
- **`glab` 分派依赖仓库 origin / 参数**：worker 若在尚未 clone 的目录或非仓库目录运行不带 host/URL 的 `glab`，会回退主服务器；prepare 示例与文档要求按 ticket 的 `$DSH_SUPERAGENT_GITLAB_URL/$DSH_SUPERAGENT_GITLAB_PROJECT` 克隆，工单 prompt 的 glab 说明也给出显式 `--hostname/--repo`。
- **服务器 id 不可变**：与 companion 仓库 id 一致，保存后不可改；`extraRepos.connection` 依赖它，文档提醒先规划 id。
- **真实环境未验证**：自动化以假 probe/假 glab 覆盖解析、命令、Source、工具、环境与面板；需要在真实两台 GitLab（含 personal 模式）上做一次联调（见 verification.md）。

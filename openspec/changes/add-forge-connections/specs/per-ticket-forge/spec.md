## Purpose

规定混合部署（主 forge + 可选 Gerrit 连接）中运行时如何按仓库选择 forge：每个 Ticket 的提示词、技能、写工具、评审参数、评审绑定、只读资源、评估读取与结束通知跟随其仓库的 forge；主 Session 使用主 forge 的提示词、全部启用 forge 的技能与生成的多 forge 说明；单 forge 部署保持现状。

## ADDED Requirements

### Requirement: 按仓库确定 Ticket 的 forge

每个 Ticket 的 forge SHALL 由其仓库决定：`repoForTicket(deployment, ticket).forge`（`ticket.execution.repoId` 缺省为 `main`），而不是部署主 forge。所有按 forge 选择的行为（提示词、技能、工具、评审参数与绑定、结束通知、评估读取）SHALL 使用这一结果；`Setup.forgeFor(repo)` 或等价的 `forgeOf(repo.forge)` 用于取得该 forge 对象。旧记录缺少仓库或仓库 forge 不在活动连接中时，按 `repoOf` 的规则报错，不得静默改用另一 forge 写入。

#### Scenario: 混合部署中的 GitLab 与 Gerrit Ticket

- **WHEN** GitLab 主 + Gerrit 副部署中分别有 `web`（GitLab）Ticket 与 `proto`（Gerrit）Ticket
- **THEN** 前者按其仓库 forge 选择 GitLab；后者选择 Gerrit；两者不因主 forge 是 GitLab 而混用

#### Scenario: 飞书请求选择 Gerrit 仓库

- **WHEN** 飞书发起的 Ticket 的仓库为 Gerrit 仓库 `gerrit` 或 `proto`
- **THEN** 该 Ticket 的 forge 为 Gerrit；与来源是否 Gerrit 无关

#### Scenario: 旧 Ticket 缺少 repoId

- **WHEN** 读取旧 Ticket，`execution.repoId` 缺失
- **THEN** 按 `main` 仓库确定其 forge，行为与单 forge 时一致

### Requirement: Worker 的提示词、技能与写工具按 Ticket forge

- Worker 的运行时提示词 SHALL 由 Ticket 仓库的 forge 生成：角色/共享/工作/回复/订阅/交接/环境等内置运行时部分取该 forge 的文本（`prompts/forge/<forge>/…`，缺省回退共享文本）；`runtime/group` 动态组段的角色措辞跟随 forge（Gerrit 的 change Ticket 用 `gerrit_upload`、不 push；GitLab/GitHub 仍 push 分支并开/绑评审）。
- 团队可编辑的 `communication`/`scope`/`delivery` 段：当存储文本等于任一 forge 的内置默认（团队未编辑）时，SHALL 采用 Session 所在 forge 的默认文本；团队编辑后的文本 SHALL 按编辑内容用于所有 Session。`defaultPrompts` 取相应 forge 的团队默认；`prompts/forge/<forge>/team/*.md` 因而同时用于单一该 forge 部署与混合部署中该 forge 的 worker。
- 内置 part 覆盖（override）：当 Session 的 forge 是主 forge，或 override 的 `base` 等于该 forge 内置文本的 `base` 时，override SHALL 生效；否则使用该 forge 的内置文本；forge 中性部分（如 `runtime/environment`）的覆盖对所有 forge 生效。
- Worker SHALL 只注册其 Ticket forge 的内置 skill（GitLab 为 `dsh-superagent-gitlab`，Gerrit 为 `dsh-superagent-gerrit`）以及配置了 Feishu 时的 `dsh-superagent-feishu` 与团队 skill；不注册另一 forge 的内置 skill。
- Worker 的写工具 SHALL 只包含其 Ticket forge 的工具：GitLab Ticket 有 `gitlab_*` 系列，Gerrit Ticket 有 `gerrit_*` 系列；两者不同时暴露；GitHub Ticket（GitHub 单 forge 部署）保持现状。
- `orchestrator_report` 的评审参数名与说明 SHALL 取 Ticket forge 的 `review.param`：GitLab 为 `mr_number`，Gerrit 为 `change_number`，GitHub 为 `pr_number`；工具 schema SHALL 只含该参数名，传入其他 forge 的参数名按工具参数错误拒绝；评审读取、认领与 Thread 绑定 SHALL 使用 Ticket 仓库的 forge 与对应 Source 上下文；`context` 与 `answer` 的评审拒绝规则沿用。
- `orchestrator_thread_follow`/`orchestrator_thread_unrelated` 的 Thread 示例 SHALL 使用 Ticket forge 的 `threadExample`；Thread id 校验仍由所有已安装 Source 提供。
- 单 forge 部署的 worker 提示词、skill 与工具 schema SHALL 与现状一致（GitHub 快照不变）。

#### Scenario: Gerrit Ticket 的工具与提示词

- **WHEN** 检查混合部署中一个 Gerrit 仓库 `change` Ticket 的 worker Session
- **THEN** 其提示词为 Gerrit 版运行时文本（含 `gerrit_upload`、`gerrit_reply`、`gerrit/changes`、`$DSH_SUPERAGENT_GERRIT_MIRROR` 等，无 GitHub/GitLab 工作流用词）；技能含 `dsh-superagent-gerrit`、不含 `dsh-superagent-gitlab`；工具含 `gerrit_*`、不含 `gitlab_*`；`orchestrator_report` schema 的评审参数为 `change_number`

#### Scenario: GitLab Ticket 的工具与提示词

- **WHEN** 检查同一混合部署中一个 GitLab 仓库 `change` Ticket 的 worker Session
- **THEN** 其提示词为 GitLab 版；技能含 `dsh-superagent-gitlab`、不含 `dsh-superagent-gerrit`；工具含 `gitlab_*`、不含 `gerrit_*`；`orchestrator_report` schema 的评审参数为 `mr_number`

#### Scenario: 用错评审参数名

- **WHEN** Gerrit Ticket 的 worker 调用 `orchestrator_report` 时传入 `mr_number`，或 GitLab Ticket 传入 `change_number`
- **THEN** 工具因参数不合法拒绝调用，不记录报告、不认领评审

#### Scenario: 未编辑的团队段跟随 Ticket forge

- **WHEN** 混合部署的团队没有编辑 `delivery`/`scope`/`communication` 段（存储文本仍是主 forge 的默认），检查 Gerrit Ticket 的 worker 提示词
- **THEN** 这三个团队段采用 Gerrit 的内置默认文本；团队编辑过的段则按编辑后的文本用于 GitLab 与 Gerrit 两个 worker

#### Scenario: 组内 GitLab 与 Gerrit worker

- **WHEN** 一个需求组同时含 GitLab Ticket 与 Gerrit Ticket
- **THEN** 两个 worker 各自使用所属仓库 forge 的提示词、技能、工具与评审参数；组段的角色措辞按各自 forge（Gerrit 提示用 `gerrit_upload` 且不 push，GitLab 提示 push 分支并开/绑评审）；peer 消息一致

### Requirement: 主 Session 的多 forge 提示词与技能

- 主 Session SHALL 使用主 forge 的角色提示词（`orchestrator`/`shared`/`dispatch`/`replies`/`admission`/`handoff`/团队默认）并注册所有启用 forge 的内置 skill（以及配置了 Feishu 时的 Feishu skill 与团队 skill）。
- 当 `activeForges` 多于一个时，主 Session 的系统提示词 SHALL 在 `runtime/orchestrator` 之后、团队段之前附加一段运行时生成的“多代码托管说明”（生成段 `runtime/forges`）；该说明不是 prompt 配置的一部分，不可被 `overrides` 修改，也不出现在单 forge 部署中。说明 SHALL 至少包含：
  - 启用的代码托管（主 forge 在前），说明固定段按主 forge 书写；
  - 每个仓库在 `repositories` 中带自己的 `forge`，按仓库路由与读取；
  - Ticket 的 worker 提示词、Source skill、工具与评审键跟随其仓库的 forge，列出启用的 skill（`dsh-superagent-<forge>`）与各 forge 的评审键（`pr_number`/`mr_number`/`change_number`）。
  - Gerrit 的上传、无投票/Submit、源 change 只评论、组 topic 为组名等流程细节由 Gerrit skill 与 Gerrit prompt 承担；跨 forge 合入顺序与组结果规则由组/prompt 说明。
- 内置 prompt 部分与 skill 覆盖：单 forge 部署中该 forge 的 `skill/<forge>` 是可覆盖的内置部分（单一 Gerrit 即 `skill/gerrit`）；非活动 forge 的 skill 不是本部署的 part，不注册、不显示，旧覆盖保留。混合部署中主 Session SHALL 从各 forge 的内置文本注册全部启用 forge 的 skill，但内置 part 的校验、保存与显示仍以主 forge 为准：只有主 forge 的 `skill/<primary>` 可被覆盖，非主 forge 的 `skill/<forge>` 覆盖不被接受或显示（v1 已知限制，见 `docs/007`）；团队 skill 与 Feishu 照常。`prompts` 资源列出的 skills SHALL 为全部启用 forge 的 skill（及 Feishu/团队 skill）；`prompts/defaults`、`prompts/preview` 的默认文本以主 forge 展示，并体现启用 forge 的 skill；多 forge 说明为运行时生成，不能通过 override 修改。
- 单 forge 部署：主 Session 的提示词、skill 与快照 SHALL 与现状一致；单一 Gerrit 部署使用 Gerrit 提示词与 `dsh-superagent-gerrit`，不注册 GitLab/GitHub skill。

#### Scenario: 混合部署的主 Session

- **WHEN** 检查 GitLab 主 + Gerrit 副部署的主 Session 系统提示词与技能
- **THEN** 提示词以 GitLab 版主 forge 角色文本为主体，并含生成的 `runtime/forges` 说明（列出 GitLab 与 Gerrit、主 forge 为 GitLab、`repositories` 的 `forge`、worker/skill/工具与评审键跟随仓库、`GitHub pr_number`/`GitLab mr_number`/`Gerrit change_number` 及 `dsh-superagent-gitlab`/`dsh-superagent-gerrit`）；注册的技能含 `dsh-superagent-gitlab` 与 `dsh-superagent-gerrit`

#### Scenario: 单 forge 部署没有多 forge 说明

- **WHEN** 部署为 GitHub、仅 GitLab 或仅 Gerrit
- **THEN** 主 Session 提示词中不出现多 forge 说明；只注册该 forge 的 skill（与 Feishu/团队 skill）；GitHub 快照不变

#### Scenario: 覆盖 `skill/gerrit`

- **WHEN** 单一 Gerrit 部署（Gerrit 为主 forge）的团队保存了对 `skill/gerrit` 的覆盖
- **THEN** `dsh-superagent-gerrit` skill 的内容采用覆盖文本；主 Session 与 Gerrit worker 都读到该覆盖；非活动 forge 的旧覆盖不生效、不显示

#### Scenario: 混合部署的非主 forge skill 覆盖

- **WHEN** GitLab 主 + Gerrit 副部署的团队尝试保存 `skill/gerrit` 覆盖（或在旧配置中已有该覆盖）
- **THEN** `skill/gerrit` 不是该部署的内置 part：覆盖不被接受或不显示；`dsh-superagent-gerrit` 仍按 Gerrit 内置文本注册给主 Session 与 Gerrit worker；主 forge 的 `skill/gitlab` 与团队 skill 可正常覆盖

#### Scenario: 单一 Gerrit 部署的主 Session

- **WHEN** 部署为 `forge: gerrit`
- **THEN** 主 Session 使用 Gerrit 版主提示词与 Gerrit skill；不含 GitHub/GitLab skill，也不出现多 forge 说明

### Requirement: 只读资源、评估与路由按仓库 forge

- `orchestrator_read`：主 Session 的可读资源语法 SHALL 列出所有启用 forge 的原始记录前缀（例如混合部署同时列出 `gitlab/…` 与 `gerrit/…`）；worker 的资源语法列出其 Ticket forge 的原始记录（以及 Feishu/通用资源）；读取（`readResource`）SHALL 按前缀分派到对应 forge 的 `resource.read`，并允许读取任何启用 forge 的原始记录；`next_resource` 保留前缀；非活动 forge 或未知前缀被拒绝；读取不扩大写权限。
- `sourceRepoOf(trigger)` SHALL 识别 Gerrit 触发：取触发 meta 的 `repoId` 或 Channel 地址的 `repo`，缺省 `main`；GitHub 触发为 `main`；GitLab 触发现有规则；Feishu/Meego 返回 `undefined`。Gerrit 触发是 repo-bound 的：`resolveRepos` 把来源仓库放在第一，沿用多仓库规则（来源仓库未列出则前置为 `context`，已列出但不在第一则移到第一并保留声明的 role）；允许声明跨 forge 的仓库列表并创建跨 forge 组。
- 候选与 `orchestrator_eval` 的 `repositories` 与 `source_repo` 按 `forge-connections` 的仓库目录规则提供；多仓库部署中 `repositories[].forge` 区分 GitLab/Gerrit，`primary` 仅 `main` 为真；单仓库部署不加这些字段。
- `orchestrator_eval_read` 与评估的仓库读取 SHALL 按所选仓库的 forge 调用 `readPath`（`forgeOf(repo.forge)`）：默认仓库为来源仓库（Gerrit 触发为 Gerrit 仓库，GitLab 触发为对应仓库）或 `main`；传入的 `repo` 须存在于部署仓库目录且其 forge 支持文件/目录读取；Gerrit 文件/目录读取使用 Gerrit REST 与 gitiles，GitLab 使用 `glab`，GitHub 使用 GitHub API。
- 评估、路由与候选的 payload 对单 forge 部署 SHALL 保持现状（不新增字段）。

#### Scenario: 混合部署的候选与来源仓库

- **WHEN** 一条评论在 Gerrit 仓库 `proto` 的 change 上发起候选
- **THEN** 候选 `repositories` 列出部署的全部仓库及各自 `forge`；`source_repo` 为 `proto`；主 Session 把 `proto` 视为来源仓库并在 accept 未列出时前置为 `context` 或移到第一

#### Scenario: 评估读取 Gerrit 仓库文件

- **WHEN** 评估或 `orchestrator_eval_read` 读取 Gerrit 仓库 `gerrit` 的 `README.md`
- **THEN** 通过 Gerrit REST/gitiles 读取该仓库默认分支内容，不调用 GitLab/GitHub；读取 GitLab 仓库时仍走 GitLab

#### Scenario: 混合部署的只读资源

- **WHEN** 混合部署的主 Session 调用 `orchestrator_read`，可读资源列表包含 `gitlab/…` 与 `gerrit/…`；一个 Gerrit Ticket 的 worker 的资源列表含 `gerrit/…`（可另按路径读取 `gitlab/…` 等启用 forge 的原始记录）
- **THEN** 主 Session 可读取两个前缀；worker 的默认语法列出其 Ticket forge 的原始记录，按路径读取其他启用 forge 也按前缀分派；`next_resource` 保留对应前缀；非活动/未知前缀被拒绝；`gerrit/…` 的具体资源与分页由 Gerrit forge 定义

#### Scenario: 跨 forge 组

- **WHEN** 飞书请求声明 `repos: [{ repo_id: 'gerrit', role: 'change' }, { repo_id: 'web', role: 'change' }]`
- **THEN** 创建一个跨 forge 组，主 Ticket 为 `gerrit`（第一项）；两个 Ticket 各自按仓库 forge 运行；组规则、peer 消息与结束条件不因 forge 不同而改变

### Requirement: 跨 forge 仓库的准备与清理

主 forge 的仓库 SHALL 沿用现有准备/清理规则：非空的仓库级 `prepare`/`cleanup` 优先，否则回退全局 `executor.prepare`/`executor.cleanup`。非主 forge 的仓库（混合部署中的 Gerrit 仓库）SHALL 只使用该仓库自己的 `prepare`/`cleanup`，不回退主 forge 的全局命令；全局命令视为为主 forge 仓库编写。

Gerrit 仓库的工单在运行其 `prepare` 命令之前，SHALL 先由宿主准备该 Ticket 的工作区（`prepareBase`：从宿主本地镜像克隆/更新工作区、检出 Ticket 分支并设置提交身份），因为 worker 没有 Gerrit 凭据；`prepare` 命令（若配置）在宿主准备之后运行。没有配置 `prepare` 的 Gerrit 仓库仍会由宿主从镜像建好工作区；没有配置 `cleanup` 的 Gerrit 仓库不运行主 forge 的全局 cleanup。Gerrit 准备失败 SHALL 只使该 Ticket 的 prepare 失败（`PrepareFailed`），不阻塞其他 Ticket。

#### Scenario: 混合部署的 Gerrit 仓库没有 prepare

- **WHEN** 混合部署中 Gerrit 仓库 `gerrit` 未配置 `prepare`，主 forge 的全局 `executor.prepare` 非空，一个 Gerrit Ticket 启动
- **THEN** 不运行全局 `executor.prepare`；宿主从本地镜像建立该 Ticket 的工作区并检出 Ticket 分支，随后 worker 在已准备工作区中工作；GitLab Ticket 仍按原规则运行为主 forge 写的全局 prepare

#### Scenario: Gerrit 仓库自己的 prepare 与 cleanup

- **WHEN** Gerrit companion `proto` 配置了非空 `prepare` 与 `cleanup`
- **THEN** `proto` Ticket 先由宿主从镜像准备工作区，再运行 `proto` 的 `prepare`；清理时运行 `proto` 的 `cleanup`，不回退全局

#### Scenario: 宿主准备失败

- **WHEN** Gerrit 镜像拉取失败或默认分支不在镜像中
- **THEN** 该 Ticket 的 prepare 失败并报告原因（不启动 worker）；其他仓库的 Ticket 不受影响；重试或人的消息再次触发 prepare

### Requirement: 评审编号、卡片、结束通知与组结束按仓库 forge

- `src/forge/review.ts` SHALL 识别 Gerrit Thread 形状 `gerrit:<n>` 与 `gerrit:<repo>:<n>`，映射为 `change_number`；GitHub 的 `pr_number` 与 GitLab 的 `mr_number` 映射不变。模型可见的 `ticketCard`、`orchestrator_read` 的 `ticket/<id>`、面板与 API 视图 SHALL 按 `reviewOf` 输出对应的评审编号（Gerrit Ticket 为 `change_number`）。
- 单个 Ticket 结束时的评审通知 SHALL 由该 Ticket 仓库的 forge 生成（按 `repoForTicket` 取 `forge.review.endNotices`）：GitHub PR、GitLab MR、Gerrit change 各自按自己的规则与命名发往非本 forge 渠道；Gerrit 渠道不接收其 change 的结束通知；GitLab companion 仍为 `<repo>!<iid>`。Gerrit change 的显示名统一为 `!<n>`（主仓库）与 `<repo>!<n>`（非主仓库：混合部署的 `gerrit` 副连接主仓库或 companion），非主仓库 MUST 带仓库 id 前缀以区分同组内的 change；结束通知、工具拒绝文案、渠道链接、prompt/skill 与文档使用同一记法（`find` 的输入仍接受 `12345`/`#12345`，属搜索语法而非显示名）。
- 需求组结束时，各成员 Ticket 的结束通知仍 SHALL 按渠道合并为一条（现有 `group-terminal` 规则）：跨 forge 组可在同一渠道同时包含 GitLab MR 与 Gerrit change 的名称与链接；`group_ended` relay、组结束判定、`orchestrator_reply purpose=result` 的组结束限制与一次结果不变，结果发往主 Ticket 的来源会话。
- 单 forge 部署的评审编号、卡片、单 Ticket 通知与组通知 SHALL 与现状一致。

#### Scenario: Gerrit Ticket 的卡片与报告

- **WHEN** 一个绑定 change 12 的 Gerrit Ticket 出现在卡片或 `orchestrator_read ticket/<id>` 中
- **THEN** 卡片含 `change_number: 12`；其 worker 以 `orchestrator_report change_number=12` 绑定/更新该 change；显示名为 `!12`（非主仓库带 `<repo>!12`）

#### Scenario: 混合组中两个 Ticket 先后结束

- **WHEN** 一个组含 GitLab MR `!12` 与 Gerrit change `!7`，MR 先合并（GitLab Ticket 结束），随后人 Submit change（Gerrit Ticket 结束），来源为飞书话题
- **THEN** 组在最后一个 Ticket 结束后才结束；飞书话题收到一条合并通知，列出两个评审单（GitLab `!12` 与 Gerrit `!7` 或带仓库前缀，如 `gerrit!7`，及各自链接）；主 Session 收到一次 `group_ended` 并发出一次结果；Gerrit change 自身页面上没有额外结束通知

#### Scenario: Gerrit 渠道不收到 change 结束通知

- **WHEN** 一个从 Gerrit change 发起的 Ticket 的 change 被 Submit
- **THEN** 该 Ticket 以 merged 结束；若它还有飞书等非 Gerrit 渠道，这些渠道收到一条合并通知；Gerrit change 上没有额外通知；单 Ticket 的 `ticket_ended` 流程不变

#### Scenario: 单 forge 通知不变

- **WHEN** 运行 GitHub 与仅 GitLab 的既有结束通知测试
- **THEN** 通知文本、命名（`[PR #…]`/`[MR !…]`/`web!…`）、去重与触发条件与改动前一致

### Requirement: 跨 forge 组的合入顺序与限制

- v1 SHALL NOT 自动协调跨 forge（或跨仓库）的合入/提交顺序：组只保证所有 Ticket 结束后才结束，一个 Ticket 结束会以 peer ending event 唤醒存活同伴；同 Gerrit 实例的多个 change 共享 topic 时可使用实例的 `submitWholeTopic` 由 Gerrit 处理整组提交，跨 forge 顺序由人决定。Prompt、skill 与文档 SHALL 说明这一点，并要求 worker 在基础库/共享库 change 被提交或发布后再继续依赖它的工作。
- 跨 forge 组 SHALL 允许 GitLab 与 Gerrit Ticket 各自使用本仓库 forge 的 `change`/`context` 角色、评审与工具；`context` 与 `answer` 的只读边界按各自 forge 的规则执行。

#### Scenario: 基础库 change 等待提交

- **WHEN** 组内 Gerrit 基础库 Ticket 已 ready 并等待人 Submit，而 GitLab 消费方 Ticket 仍在工作
- **THEN** 基础库 Ticket 保持等待（不自行 Submit）；消费方不因组未结束而结束；人 Submit 后 Gerrit Ticket 结束并以 peer 事件唤醒 GitLab Ticket；消费方继续并开自己的 MR

#### Scenario: 跨 forge 顺序由人决定

- **WHEN** 组内 GitLab MR 与 Gerrit change 都 ready
- **THEN** 宿主不自动合并或提交任一评审单；文档与提示词说明由人决定合入顺序；`submitWholeTopic` 仅作为同一 Gerrit 实例的运营选项说明，不跨 forge 生效

### Requirement: 单 forge 兼容与未支持组合

- 单 forge 部署的按 Ticket forge 行为 SHALL 与现状一致：GitHub 部署全部使用 GitHub；GitLab 单 forge 部署全部使用 GitLab；单一 Gerrit 部署全部使用 Gerrit（Gerrit 提示词、skill、工具、`change_number` 与资源）。
- 混合部署只在活动 forge 多于一个时启用多 forge 行为（多 forge 说明、skill 并集、工具按仓库选择、结束通知按仓库 forge）；只有主 forge 的部署不生成多 forge 说明、不增加 Gerrit skill/资源/变量。
- 不支持：同一 forge 多连接/多账号；同一 Source kind 多实例；Gerrit 主 + GitLab 副；GitHub 主 + Gerrit 副不在 v1 支持/验收范围；跨 forge 原子合入或自动顺序；按 forge 分别保存的团队段编辑文本（未编辑的团队默认跟随 Session 的 forge，编辑后的文本对所有 Session 共享）；混合部署中使用主 forge 的写工具操作另一 forge 的仓库。

#### Scenario: 仅 GitLab 部署

- **WHEN** 运行仅 GitLab（含 companion、personal 身份）的既有 prompt/tool/review/notice 测试
- **THEN** 除 GitLab personal 的 `[superagent]` 前缀与署名外，行为、工具、资源与通知不变；无多 forge 说明

#### Scenario: 单一 Gerrit 部署

- **WHEN** 部署为 `forge: gerrit`
- **THEN** 所有 Ticket 使用 Gerrit 提示词、skill、工具、`change_number` 与 `gerrit/…` 资源；无 GitLab 工具、GitLab 资源或 GitLab 变量

#### Scenario: GitHub 基线

- **WHEN** 运行 `tests/github-baseline.spec.ts` 与 GitHub 既有测试
- **THEN** prompt、skill、工具 schema、资源与执行环境快照不变并通过

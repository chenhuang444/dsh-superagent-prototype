## Purpose

规定一个部署如何同时拥有一个主代码托管（forge）与一个可选的 Gerrit 连接：连接与账号模型、支持范围、仓库目录合并与 id 规则、组合解析与 setup 检查、worker 环境组合、跨连接执行环境变量、宿主命令与 KV，以及单 forge 兼容、旧记录读取、状态接口与回滚边界。

## ADDED Requirements

### Requirement: 部署连接模型与支持范围

`Machine.forge` SHALL 是部署的主 forge，取值 `github`、`gitlab` 或 `gerrit`，未设置时为 `github`。部署的启用连接 SHALL 通过 `Deployment.forges`（主 forge 在前）、`Deployment.connections`（`ForgeConnection[]`）与各 forge 的详情字段表达：

- `ForgeConnection` 为 `{ id, forge, source, account, web }`：`id` 在 v1 等于 `forge`（`github`、`gitlab`、`gerrit`），`forge` 是代码托管种类，`source` 是轮询它的 Source 实例 id（v1 等于 `forge`），`account` 是该 forge 的 `ForgeAccount`，`web` 是服务器地址。
- v1 每个 forge 至多有一个连接与一个账号；每个 Source kind 至多有一个实例。
- `Deployment.account` 与 `Deployment.repository` SHALL 继续表示主 forge 的账号与主仓库；有连接时 `Deployment.github`、`Deployment.gitlab`、`Deployment.gerrit` 分别存在，`Deployment.gerrit` 在存在 Gerrit 连接时存在（无论它是主 forge 还是副连接）。
- 辅助函数 SHALL 存在：`activeForges(deployment)` 按主连接在前返回启用的 forge；`connectionsOf(deployment)` 返回连接（主连接在前）；`accountOf(deployment, forge)` 返回该 forge 的账号；`connectionOf(deployment, forge)` 返回该 forge 的连接或 `undefined`；`gerritOf(deployment)` 返回 Gerrit 账号并在无 Gerrit 连接时抛错。
- 旧记录（没有 `forges`/`connections`/`gerrit` 或 `RepoAccount.connection`）SHALL 由辅助函数按已有账号字段推导，不写回存储；新解析的部署 SHALL 写入 `forges`、`connections` 与各仓库的 `connection`。
- v1 支持并承诺的组合：GitHub 单 forge；GitLab 单 forge（含 companion）；Gerrit 单 forge（含 companion）；GitLab 主 + Gerrit 副。混合连接解析对非 Gerrit 主 forge 通用：GitHub 主 + 已配置 Gerrit 会走同一解析路径（见「组合解析与活动连接」），但不在 v1 的文档、验收与测试承诺内。Gerrit 主 + GitLab 副 SHALL NOT 被组合：`forge: gerrit` 时 GitLab 不参与解析，其 Source 只报告 `notForge`。同一 forge 的两个连接/账号（两台 GitLab、两台 Gerrit 或同服务器两个账号）与同一 Source kind 的多个实例不在 v1 能力内。

#### Scenario: 未设置 forge 的 GitHub 部署

- **WHEN** 现有 GitHub 部署升级后 `forge` 未设置且没有 Gerrit 配置
- **THEN** 系统按 `github` 运行，`forges` 为 `['github']`，`connections` 只有 `github`，`repos` 只有 `main`；旧设置、Thread、工单与 KV 无需迁移

#### Scenario: GitLab 主 + Gerrit 副的启用连接

- **WHEN** `forge` 为 `gitlab`，GitLab 与 Gerrit Source 均启用并配置完成
- **THEN** `activeForges` 为 `['gitlab', 'gerrit']`；`connectionsOf` 依次返回 `gitlab` 与 `gerrit`；`accountOf(deployment, 'gitlab')` 是 GitLab 账号，`accountOf(deployment, 'gerrit')` 是 Gerrit 账号；`Deployment.account` 与 `repository` 仍是 GitLab 主账号与主项目

#### Scenario: 单一 Gerrit 部署

- **WHEN** `forge` 为 `gerrit` 且 Gerrit Source 启用并配置完成
- **THEN** `activeForges` 为 `['gerrit']`；`Deployment.account` 是 Gerrit 账号；`Deployment.repository` 是 Gerrit 主项目；`Deployment.gerrit` 存在；GitLab/GitHub 不参与解析

#### Scenario: Gerrit 主 + 配置了 GitLab

- **WHEN** `forge` 为 `gerrit`，GitLab Source 仍启用并填写了项目
- **THEN** GitLab 不被解析为连接、不进入仓库目录、不参与 worker 环境；GitLab Source 只报告 `notForge` 健康状态

#### Scenario: 旧记录缺少连接字段

- **WHEN** 读取一个只有 `account`、`github` 或 `gitlab` 字段的旧 `Deployment` 记录或测试夹具
- **THEN** `activeForges`、`connectionsOf`、`accountOf`、`connectionOf` 与 `gerritOf` 按已有账号字段推导出相同结果，记录本身不被改写

### Requirement: 仓库目录合并与 id 规则

`Deployment.repos` SHALL 按以下顺序包含所有启用连接的仓库：主连接的仓库在前（主仓库 `main` 与它的 companion，GitHub 只有 `main`），副连接（混合部署的 Gerrit）的仓库在后（Gerrit 主仓库 id 为 `gerrit`，随后是 Gerrit companion）。单一 Gerrit 部署的 Gerrit 主仓库 id SHALL 为 `main`，其后是 Gerrit companion。

- 每个解析出的仓库 SHALL 提供 `id`、`forge`、`source`、`connection`、`project`、`web`，以及按 forge 提供的 `projectId`（GitLab）、`defaultBranch`、`description`、`prepare`、`cleanup`；`connection` 等于所属连接的 id。仓库 id 在整个部署内 SHALL 唯一。
- Gerrit companion 的 id SHALL 匹配 `^[a-z][a-z0-9-]{0,31}$`、最多 `LIMITS.repos` 个，保留 `main`、`gerrit`、`changes`（`changes` 是 `gerrit/changes/<n>` 资源首段），同 Source 内不得重复 id 或项目，不得与主项目重复；GitLab companion 的既有保留 id（`main`、`ci`、`issues`、`merge_requests`、`commits`）与规则不变。
- 配置了 Gerrit 连接时，任何 companion 的 id 都不得与另一连接的仓库 id 冲突（例如 GitLab companion 使用 `gerrit` 会与混合部署的 Gerrit 主仓库 id 冲突）；合并时发现重复 id SHALL 失败并指出该 id。
- 候选与评估的 `repositories[]` 保持既有形状（`id`、`forge`、`project`、`description?`、`primary`、`default_branch?`）；其中 `primary` SHALL 只在仓库 id 为 `main` 时为 `true`（混合部署中 Gerrit 副连接的主仓库 `gerrit` 为 `false`）。`source_repo` 对有来源仓库的 Trigger 给出仓库 id；Gerrit 触发为其 Gerrit 仓库 id。
- 单 forge 部署的仓库目录、id 与顺序 SHALL 与现状一致。

#### Scenario: 混合部署的仓库目录

- **WHEN** GitLab 主连接有 `main`（`acme/app`）与 companion `web`（`acme/web`），Gerrit 副连接主项目为 `widgets` 且 companion 为 `proto`（`infra/proto`）
- **THEN** `Deployment.repos` 依次为 `main`（forge `gitlab`、connection `gitlab`）、`web`（`gitlab`、`gitlab`）、`gerrit`（`widgets`、forge `gerrit`、connection `gerrit`）、`proto`（`infra/proto`、`gerrit`、`gerrit`）；候选 `repositories` 中只有 `main` 的 `primary` 为 `true`

#### Scenario: 跨连接重复仓库 id

- **WHEN** GitLab companion 的 id 为 `web`，Gerrit companion 的 id 也为 `web`
- **THEN** 组合解析失败，错误指出仓库 id `web` 重复；不开始轮询

#### Scenario: Gerrit companion 使用保留 id

- **WHEN** Gerrit companion 的 id 为 `main`、`gerrit` 或 `changes`
- **THEN** setup 失败（`gerritRepoReservedId`）并列出保留 id；不解析该连接

#### Scenario: 旧 GitLab 部署的 companion 名为 gerrit

- **WHEN** 一个仅 GitLab 的部署已配置 companion id `gerrit`，之后启用了 Gerrit 连接
- **THEN** 合并时因仓库 id `gerrit` 与 Gerrit 副连接主仓库冲突而失败，并指出冲突 id；未启用 Gerrit 时该 GitLab 部署保持可用

#### Scenario: 单 forge 仓库目录不变

- **WHEN** 部署为 GitHub、无 Gerrit 的 GitLab 或单一 Gerrit
- **THEN** 仓库目录分别只有 `main`、`[main, ...GitLab companions]`、`[main, ...Gerrit companions]`，仓库 id 与顺序与各自现状一致

### Requirement: 组合解析与活动连接

`resolveForge(machine, settings, probe, path)` SHALL 继续只解析 `machine.forge` 对应的 Source，不解析其他连接，现有调用与测试语义不变。新增的组合解析 `resolveDeployment(machine, settings, probe, path)` SHALL：

- 先解析主 forge；当主 forge 不是 `gerrit`、Gerrit Source 启用且已配置（`url`、`project`、`credential`、`ca` 任一非空，或 `repos` 列表非空）时，再以副连接方式解析 Gerrit 连接（`Forge.resolve` 的第 5 参数 `primary` 为 `false`；Gerrit 主仓库 id 变为 `gerrit`）；
- 合并主连接与 Gerrit 连接的 `repos`、`connections` 与 `forges`，主连接在前；校验合并后仓库 id 唯一；保留主连接的 `account`、`repository`、`github`/`gitlab` 与 `forges` 主序，追加 `gerrit`；
- 活动 Gerrit 连接解析失败时抛出 place 为 `gerrit` 的 `SetupError`，整个 setup 停在等待状态，不开始轮询；要只运行主 forge，须禁用 Gerrit Source；
- 当 Gerrit Source 未启用、或启用但尚未配置任何字段时，不解析也不产生 Gerrit setup 问题，部署按单 forge 运行；
- Gerrit 连接是否活动只看 Gerrit Source 配置的启用状态与已命名配置；**仅把 `dsh-superagent-gerrit` 插件设为 `disabled: true` 不会让活动连接消失**（此时仓库目录与 worker 环境仍按混合组合，但 Gerrit Source 不再轮询/回复）。停用或回滚 Gerrit 连接须禁用 Gerrit Source 或清空其已命名配置；若活动连接存在而 Gerrit Source 插件未注册，`runtime` 健康项应指出需要启用该插件（至少文档/集成说明）。
- `Forge.resolve` 的第 5 参数 `primary?: boolean` 默认为 `true`；GitHub/GitLab 忽略该参数，Gerrit 在 `primary=false` 时把主项目解析为 `gerrit` 仓库，在 `primary=true` 时为 `main`。

`resolveSourceAccounts(machine, settings, source, probe, path)` SHALL 供 setup 的按块检查使用：`source:gerrit` 且主 forge 不是 gerrit 时解析 Gerrit 副连接；`source` 为主 forge（或主 forge 为 gerrit 时的 `source:gerrit`）时解析主 forge；其他 Source 不解析出属于该块的账号。

#### Scenario: Gerrit 未启用或未配置的 GitLab 部署

- **WHEN** `forge` 为 `gitlab`，Gerrit Source 被禁用（即使保存过配置），或启用但所有字段为空
- **THEN** 部署只解析 GitLab，`forges` 为 `['gitlab']`，没有 `gerrit` 连接或 Gerrit 仓库；setup 成功，无 Gerrit setup 问题

#### Scenario: 启用并配置 Gerrit 的 GitLab 部署

- **WHEN** `forge` 为 `gitlab`，GitLab 配置有效，Gerrit Source 启用并配置了 URL、项目、凭据与 companion
- **THEN** 组合解析先解析 GitLab 主连接，再以 `primary=false` 解析 Gerrit；`forges` 为 `['gitlab', 'gerrit']`；`repos` 为 GitLab 仓库后接 Gerrit 主仓库 `gerrit` 与 companion；`Deployment.gerrit` 存在；setup 成功

#### Scenario: 活动 Gerrit 连接解析失败

- **WHEN** `forge` 为 `gitlab`，Gerrit Source 启用并配置了无效凭据（如 HTTP 401）
- **THEN** setup 失败并停在等待状态，问题属于 Gerrit Source（`gerritAuthFailed` 等）；部署不开始轮询，主 Session 不启动；修正或禁用 Gerrit Source 后重新检查/重启

#### Scenario: `resolveForge` 仍只解析主 forge

- **WHEN** 对混合部署调用 `resolveForge(machine, settings, probe, path)`
- **THEN** 只返回主 forge 的解析结果（不含 Gerrit 连接），既有测试与调用方语义不变

#### Scenario: 单一 Gerrit 部署

- **WHEN** `forge` 为 `gerrit` 且 Gerrit Source 启用并配置
- **THEN** 主解析使用 `primary=true`，Gerrit 主仓库 id 为 `main`；不尝试额外 Gerrit 连接，也不解析 GitLab

#### Scenario: 主 forge 为 GitHub 且配置了 Gerrit

- **WHEN** `forge` 为 `github`，Gerrit Source 启用并已配置
- **THEN** 组合解析按通用规则把 Gerrit 作为副连接组合（`forges` 为 `['github', 'gerrit']`）；该组合不在 v1 的支持、文档与验收范围内

### Requirement: setup 变更检测与账号检查

非 Gerrit 主 forge 的部署中，Gerrit Source 的 setup 相关状态 SHALL 在以下情况参与 `changed` 判断：Gerrit Source 存在任一已命名配置（`url`、`project`、`credential`、`ca` 任一非空或 `repos` 非空）时，其 setup 字段（`GerritAccountsSchema` 的字段，含轮询参数）与启用状态；主 forge 的 setup 字段（`setupFields(forge)` 的全部字段）与 Feishu/Meego 字段始终参与。空配置的 Gerrit Source 的启用/禁用 SHALL NOT 触发 setup。

- 保存会改变 setup 读取的字段时，系统 SHALL 先调用 `checkAccounts` 校验被编辑的 Source 块，再保存；校验通过后保存并（若会改变 setup）重启 dsh-superagent，校验失败则不保存。
- `checkAccounts(block, settings)` SHALL 只解析被编辑的 Source：`source:gerrit` 解析 Gerrit（主或副连接）、主 forge 的 Source 解析主 forge、Feishu/Meego 按各自解析；被编辑块的 `SetupError` 阻止保存，其他 Source 的 setup 错误 SHALL NOT 阻止保存。
- 保存 Gerrit Source 的已命名字段（即使当前禁用）SHALL 触发 Gerrit 账号检查与重启；启用/禁用已有命名字段的 Gerrit Source SHALL 触发检查与重启；在面板保存启用但缺少必填字段的 Gerrit 配置时，检查会以 `gerritUrlUnset` 等错误拒绝保存。
- 与 setup 无关的 Source 字段（如 GitLab 主 forge 下的 GitHub Source、无 Gerrit 配置时的空 Gerrit）SHALL 不触发 setup 检查或重启，与现状一致。
- `Setup.forge` SHALL 仍是主 forge；`Setup.forges` SHALL 返回活动 forge（等待 setup 时为 `[主 forge]`）；按仓库取 forge 的辅助（`Setup.forgeFor(repo)` 或等价实现）SHALL 返回该仓库 forge 的 `Forge`。

#### Scenario: 在 GitLab 部署中配置并启用 Gerrit

- **WHEN** 在 GitLab 部署的 Gerrit Source 卡片填写并保存有效配置并启用
- **THEN** 保存先检查 Gerrit 账号与项目；通过后重启；重启后组合解析得到 GitLab 主 + Gerrit 副连接，worker 环境与仓库目录包含 Gerrit

#### Scenario: 保存无效的 Gerrit 配置

- **WHEN** Gerrit Source 启用但缺少凭据文件，读取文件失败或账号密码错误，保存该配置
- **THEN** 保存被拒绝，面板在 Gerrit Source 下显示对应 `gerrit*` setup 问题；已保存的设置不变

#### Scenario: 禁用状态下保存 Gerrit 字段

- **WHEN** GitLab 部署中 Gerrit Source 处于禁用状态，但填写了有效（或无效）的 URL、项目、凭据等字段并保存
- **THEN** 系统仍检查 Gerrit 账号：无效则拒绝保存，有效则保存并重启；因 Gerrit 未启用，重启后它不成为活动连接

#### Scenario: 空 Gerrit 配置的启停

- **WHEN** Gerrit Source 的所有字段为空（无 `repos`），只启用或禁用该 Source 并保存
- **THEN** 不触发 setup 检查或重启，部署运行状态不变

#### Scenario: 编辑 GitLab 主 Source

- **WHEN** 在混合部署中修改 GitLab Source 的主项目或 companion 并保存
- **THEN** 只解析被编辑的 GitLab Source；Gerrit 的 setup 错误不会阻止保存（但保存后重启时的组合解析仍会暴露活动 Gerrit 的错误）

#### Scenario: 编辑无关的 GitHub Source

- **WHEN** GitLab 主 + Gerrit 副部署中修改 GitHub Source 的字段并保存
- **THEN** 不触发 setup 检查或重启，GitHub Source 保持 `notForge`

#### Scenario: Setup 的主 forge 与按仓库取 forge

- **WHEN** setup 完成一个混合部署
- **THEN** `Setup.forge` 是 GitLab forge；`Setup.forges` 为 `['gitlab', 'gerrit']`；对 Gerrit 仓库 `Setup.forgeFor(repo)` 返回 Gerrit forge，对 GitLab 仓库返回 GitLab forge

### Requirement: worker 环境组合

`writeEnvironment` 与 `verifyEnvironment` SHALL 组合所有活动 forge 的 `ForgeEnvironment`（主连接在前）：

- shims：按主→副顺序收集各 forge 的 shim，重名保留先出现的那个；随后按现有规则写 `lark-cli` 与可选的 `meegle`；活动 forge 提供的命令（及 `git`/`lark-cli`）不能被 `blockedCommands` 屏蔽；未受保护的其他被屏蔽命令写成失败 shim。
- git 配置：公共段（`user.useConfigOnly`、清空 credential helper、`[filter "lfs"]`）后拼接各 forge 的 `gitConfig` 行；hooks 拼接各 forge 的 `hooks`，有 hook 时写 `core.hooksPath`，既有 guardrail 语义不变。
- verify：逐个执行各活动 forge 的 `verify`，任一失败按其 `SetupError` 使 setup 失败。
- worker 环境始终 SHALL NOT 包含 Gerrit 凭据（netrc 内容、密码或凭据文件路径）与 `gerrit` 命令。

Gerrit forge 的环境贡献 SHALL 为：空 `commands`、无 git 凭据行、无 URL 重写、无 hooks、无操作 `verify`；仅在部署没有 GitHub 连接时提供 `gh` 失败 shim、没有 GitLab 连接时提供 `glab` 失败 shim，提示本部署使用 Gerrit、应使用宿主 `gerrit_*` 工具与 `orchestrator_read`。

因此：

- Gerrit 单 forge：worker 有 `gh` 与 `glab` 两个失败 shim、`git`/`lark-cli` 与可选 `meegle`；git 配置无任何凭据助手；无 `gerrit` 命令。
- 混合 GitLab + Gerrit：GitLab 提供 `glab`（personal 时为 worker glab）、`gh` 失败 shim、GitLab 服务器凭据行与（GitLab personal 时的）pre-push hooks；Gerrit 不重复 `gh`/`glab`、不加 git 凭据、不加 hooks。
- 单 forge GitHub/GitLab 的 shims、git 配置、hooks、verify 与阻塞命令行为 SHALL 与现状一致（GitHub 执行环境快照不变）。

#### Scenario: Gerrit 单 forge 的 worker 环境

- **WHEN** 部署为 `forge: gerrit`，完成 setup
- **THEN** `worker-bin` 有 `gh` 与 `glab` 的失败 shim、`git`、`lark-cli`；没有名为 `gerrit` 的 shim；`worker-gitconfig` 没有任何 Gerrit 凭据行或 URL 重写；环境变量与 prompt 中无 Gerrit 密码或 netrc 内容

#### Scenario: 混合部署的 shim 与凭据

- **WHEN** 部署为 GitLab 主 + Gerrit 副，GitLab 为 dedicated 或 personal
- **THEN** worker 只有一个 `glab` shim 和一个 `gh` 失败 shim；git 配置只含 GitLab 服务器的凭据行（personal 时 hooks 只含 GitLab 的 pre-push 一次）；没有 Gerrit 凭据行、没有 Gerrit hooks、没有 `gerrit` 命令

#### Scenario: 任一 forge 的 verify 失败

- **WHEN** 混合部署中 GitLab 的凭据配置校验失败（如 git 版本过旧）
- **THEN** setup 失败并报告该 forge 的错误；Gerrit 连接的 verify 不引入额外的凭据要求

#### Scenario: 单 forge 引擎环境不变

- **WHEN** 对 GitHub 部署或未配置 Gerrit 的 GitLab 部署运行既有环境测试与快照
- **THEN** 生成的 shims、git 配置、hooks 与执行环境变量与改动前一致

### Requirement: 跨连接执行环境变量

`environmentOf`（`src/app/execution-environment.ts`）SHALL 对属于 `FORGE_KINDS` 的 Source 统一过滤其变量：

- 有 Ticket 时，以 Ticket 的仓库（`ticket.repoId ?? main`，或传入的 `repo`）所属 forge 判定：属于该 forge 则输出该 Ticket 仓库的值，否则该 Source 的所有变量为空字符串。
- 无 Ticket 时（部署级/主 Session 环境），只保留主 forge 的变量值；其他活动 forge 的变量为空字符串（例如 GitLab 主 + Gerrit 副的部署级环境中只有 GitLab 变量有值，Gerrit 变量为空）；单一 Gerrit 部署中 Gerrit 即主 forge，其变量正常输出。
- 各 Source 的 `values` 也应礼貌地只对自己仓库/Ticket 输出值（Gerrit 对非 Gerrit 仓库返回空值），但通用过滤由 `environmentOf` 兜底，避免混合部署串项。
- 通用变量（`DSH_SUPERAGENT_DIR/NAME/TICKET/BLOCKED_COMMANDS`、多仓库 `DSH_SUPERAGENT_REPO_*`、组 `DSH_SUPERAGENT_GROUP_*`）规则不变；混合部署中的多仓库与组变量仍按 Ticket 仓库/组输出；`ticket.name`/`groupName` 传入 Source `values` 以计算 topic 等。
- 任何 Source 的环境值 SHALL NOT 包含密码、netrc 内容或凭据文件路径。

#### Scenario: 混合部署中的 GitLab Ticket

- **WHEN** 混合部署的 Ticket 在 GitLab 仓库 `web` 中
- **THEN** `DSH_SUPERAGENT_GITLAB_*` 取 `web` 的项目/项目 id 等值；所有 `DSH_SUPERAGENT_GERRIT_*` 为空字符串；`DSH_SUPERAGENT_REPO_ID=web`、`_REPO_PROJECT=acme/web`

#### Scenario: 混合部署中的 Gerrit Ticket

- **WHEN** 混合部署的 Ticket 在 Gerrit 仓库 `gerrit`（副连接主项目）或 companion `proto` 中
- **THEN** `DSH_SUPERAGENT_GERRIT_*` 取该仓库的项目、来源 change、topic 等值；所有 `DSH_SUPERAGENT_GITLAB_*` 为空字符串；`DSH_SUPERAGENT_REPO_ID`/`_REPO_PROJECT` 取该 Gerrit 仓库

#### Scenario: 无 Ticket 的部署级环境

- **WHEN** 主 Session 或部署级环境为一个 GitLab 主 + Gerrit 副的部署计算变量
- **THEN** 只有主 forge（GitLab）的变量有值（取 GitLab 主项目与账号值）；Gerrit 变量为空字符串；单 Gerrit 部署的主 Session 环境则有 Gerrit 变量值；不出现任何连接的秘密

#### Scenario: 单 forge 变量不变

- **WHEN** 部署为 GitHub 单 forge、GitLab 单 forge（含 companion）或单一 Gerrit
- **THEN** 变量名与取值与各自现状一致；未启用 Gerrit 时不存在非空 Gerrit 变量

### Requirement: 宿主命令与 KV

- `Commands` SHALL 增加 `gerrit<T>(schema, method, path, body?)`：以 `gerritOf(deployment)` 的账号、经 `gerritRequest` 发送 `/a/<path>` 请求，解析并校验 JSON；`path` 相对 `/a/`，拒绝绝对路径、URL 与 `..`；失败抛带 HTTP 状态为 `code` 的 `CliError`；无 Gerrit 连接时抛错。`withRepo(repoId)` 与 `withSignal(signal)` 的绑定 SHALL 被保留；Gerrit 调用用 `this.repo.project` 定位项目与 change。GitHub 的 `api`/`pages` 与 GitLab 的 `gitlab`/`gitlabPages` 方法名与行为 SHALL 不变。
- `KV.gerrit` SHALL 增加：`cursor(repoId)`（前缀 `gerrit-cursor:`）、`upload(ticketId, repoId)`（前缀 `gerrit-upload:`，值类型 `GerritUploadRecord`）、`written(change, messageId)`（前缀 `gerrit-written:`，可选）；`GerritUploadRecord` 为 `{ ticketId, repoId, project, change, changeId, patchset?, at, url }`。这些键的格式与值类型由 Gerrit Source 与工具共享；不触碰 `github-`/`gitlab-` 键，不改变 SQLite schema 或 `SCHEMA_VERSION`。

#### Scenario: 按仓库限定 Gerrit 调用

- **WHEN** 代码调用 `commands.withRepo('proto').gerrit(schema, 'GET', 'changes/<encoded project>~12?o=MESSAGES')`
- **THEN** 请求发往部署的 Gerrit 服务器，使用 Gerrit 账号的 BasicAuth 与 `/a/` 前缀；`this.repo` 为 `proto` 仓库，项目路径由调用方按 `this.repo.project` 构造

#### Scenario: 拒绝越界路径

- **WHEN** 以绝对路径、带 scheme 的 URL 或含 `..` 的路径调用 `Commands.gerrit`
- **THEN** 调用在发出请求前被拒绝并报错

#### Scenario: 没有 Gerrit 连接

- **WHEN** 对没有 Gerrit 连接的部署（GitHub 或仅 GitLab）调用 `Commands.gerrit`
- **THEN** 调用抛错，不发送请求

#### Scenario: Gerrit KV 键与旧库

- **WHEN** 写入 `KV.gerrit.cursor('gerrit')`、`KV.gerrit.upload(ticketId, 'gerrit')` 与 `KV.gerrit.written(12, 'm1')`
- **THEN** 键分别为 `gerrit-cursor:gerrit`、`gerrit-upload:<ticketId>:gerrit` 与 `gerrit-written:12:m1`；打开旧数据库不需要迁移，既有 GitHub/GitLab 键值不变

### Requirement: 状态接口与面板显示连接

`/orchestrator/api/state` 的 `setup.accounts` SHALL 在保留 `repository`、`agent`、`forge`（主连接）与 `feishu` 的同时增加 `connections` 列表：每个连接含 `id`、`forge`、`login`、`repository`、`web`，GitLab 连接带 `identity`，Gerrit 连接带 `identity`。部署设置面板 SHALL 显示全部活动连接（主连接标注为主连接）、其账号、仓库与身份；旧的只含 `forge`/`repository`/`agent` 的响应仍应可显示。面板与 setup 问题的中英文文案 SHALL 覆盖 Gerrit 实体、连接、身份与新的错误码。

#### Scenario: 混合部署的状态接口

- **WHEN** GitLab 主 + Gerrit 副部署完成 setup 后请求 `/orchestrator/api/state`
- **THEN** `setup.accounts.forge.kind` 为 `gitlab`；`setup.accounts.connections` 依次含 `gitlab`（login、repository、web、identity）与 `gerrit`（login、repository、web、identity）；`setup.accounts.repository` 仍为 GitLab 主项目

#### Scenario: 面板显示连接与身份

- **WHEN** 打开部署设置页或插件配置页
- **THEN** 账号区列出每个活动连接的代码托管、仓库、账号与身份，主连接带“主连接”标注；单 forge 部署的显示与现状一致

#### Scenario: 旧响应回退

- **WHEN** 宿主返回的 `setup.accounts` 没有 `connections`
- **THEN** 面板回退到原来的 `forge`/`repository`/`agent` 行显示，不报错

### Requirement: 兼容、迁移与回滚

- GitHub 部署：`forges`、连接、仓库目录、提示词、skill、工具 schema、只读资源、执行环境与评审/结束通知 SHALL 与现状逐字/逐项一致；`tests/github-baseline.spec.ts` 快照不变。
- 单 forge GitLab 部署：仓库、Thread/KV/资源/命令键、环境、提示词与 dedicated 行为不变；GitLab `personal` 的 `[superagent]` 前缀与署名按 `add-gerrit-forge` 更新，隐藏标记继续用于识别智能体消息。
- 旧 `Deployment` 记录、旧夹具和第三方调用方：新字段可选，辅助函数提供推导；旧 Ticket 缺 `execution.repoId` 时按 `main`；旧仓库缺 `connection` 时按 `forge`/`source` 推导；不写回旧记录。
- 迁移：不新增表、不改 `SCHEMA_VERSION`；新增 `KV.gerrit` 族；已有部署无需操作即可升级。
- 回滚：禁用 Gerrit Source 或删除其配置并保存会触发重启，活动 Gerrit 连接消失、worker 环境回到仅主 forge；或把 `forge` 改回先前值。GitHub/GitLab 的 Thread、KV 与工单保留；Gerrit 的 Thread/KV 保留，重新启用后可继续读取。

#### Scenario: GitHub 回归基线

- **WHEN** 运行 `tests/github-baseline.spec.ts` 与 GitHub 相关既有测试
- **THEN** 内置 prompt、skill、工具 schema 与执行环境快照逐字不变并通过

#### Scenario: 仅 GitLab 的部署升级

- **WHEN** 一个 GitLab 部署升级后没有配置 Gerrit，也未启用 Gerrit Source
- **THEN** 其 `forges` 为 `['gitlab']`，仓库的 `connection` 为 `gitlab`；提示词、工具、资源、键与行为除 GitLab personal 文案外与改动前一致

#### Scenario: 禁用 Gerrit Source 回滚到单 forge

- **WHEN** 在混合部署中禁用 Gerrit Source（或清空其已命名配置）并保存
- **THEN** 重跑 setup 后活动连接只剩 GitLab；worker 环境与仓库目录不再含 Gerrit 组合；GitLab 的仓库、Thread、KV 与工单不受影响；已存在的 Gerrit Thread/KV 保留。仅把 `dsh-superagent-gerrit` 插件设为禁用不算停用连接（连接仍活动但没有 Source 轮询），回滚须按上述方式处理

#### Scenario: 旧数据读取

- **WHEN** 用新代码打开旧数据库并读取旧 Deployment、旧 Ticket 与旧仓库目录
- **THEN** 无需迁移即可运行；旧记录不被改写；`SCHEMA_VERSION` 保持原值

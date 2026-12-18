## Context

本 change 的动机见 `proposal.md`。现状基线（`13885a9`，含 `add-multi-repo-ticket-groups`）：

- `Machine.forge` 只取一个值（`github` 或 `gitlab`），`Deployment.account`、`repository`、`gitlab`/`github` 描述唯一账号；`Deployment.repos` 里的全部仓库同属这一个 forge 与账号。
- `writeEnvironment`/`verifyEnvironment` 只取部署的单一 forge 环境；`Commands.gerrit` 不存在；`KV` 只有 `github`/`gitlab` 族。
- `runtime`、`cards`、`executorTools`、`resources`、`assessment`、`sessions`/`prompts` 都通过 `setup.forge`、`forgeOf(machine.forge)` 或 `textsForge()` 取唯一 forge；`reviewOf` 只识别 `github:<n>` 与 `gitlab:<row>?:mr:<n>`；`sourceRepoOf` 只识别 GitHub/GitLab；`orchestrator_read` 只列出部署 forge 的原始记录前缀。
- 旧 `add-forge-abstraction-gerrit` 假定一个部署只有一个 forge，且 Gerrit 由 worker 的 `gerrit` 命令推送、凭据在 worker 手中；该假设由本 change 与 `add-gerrit-forge` 取代。
- 已验证的现有约定：GitHub 的 prompt/tool/env 快照由 `tests/github-baseline.spec.ts` 守住；GitLab 单 forge 的 `personal` 身份用隐藏标记与署名区分智能体与本人；多仓库组的结束、通知合并与一次结果与 forge 无关。

`add-gerrit-forge` 在本 change 的连接模型上实现 Gerrit 的账号、Source、只读资源、宿主代写与提示词。本 change 不依赖 Gerrit 的具体实现细节，只定义连接与选择规则；两者共用 `Deployment.forges/connections/gerrit`、`RepoAccount.connection` 与 `KV.gerrit` 的约定。

## Goals / Non-Goals

**Goals：**

- 一个部署可有一个主 forge 与一个可选的 Gerrit 连接；v1 支持 GitHub 单 forge、GitLab 单 forge、Gerrit 单 forge 与 GitLab 主 + Gerrit 副，且每个 forge 至多一个连接与账号。
- 仓库目录把多个连接的仓库合成一个唯一的 id 空间：主连接仓库在前（主仓库 `main` 与 companion），副连接仓库在后（混合部署的 Gerrit 主仓库 id 为 `gerrit`，单一 Gerrit 部署仍为 `main`）；`RepoAccount.connection` 标出仓库所属连接。
- 组合解析与 setup 明确哪些 Source 字段参与检查与重启；活动连接解析失败明确停在 setup 问题；`checkAccounts` 只解析被编辑的 Source。
- worker 环境组合所有启用 forge 的 shim、git 配置、hooks 与 verify，且 Gerrit 连接不向 worker 提供任何 Gerrit 凭据或 `gerrit` 命令；混合部署不重复 `glab`/`gh`。
- 运行时按 Ticket 仓库的 forge 选择提示词、技能、工具、评审参数、只读资源、评估读取与结束通知；主 Session 使用主 forge 提示词、全部启用 forge 的技能与生成的多 forge 说明。
- GitHub 与 GitLab 单 forge 部署的既有行为、键、快照与配置不需要迁移；旧 `Deployment` 记录与测试夹具继续可读。

**Non-Goals：**

- 不实现 Gerrit 的账号/凭据校验、Source、资源、工具、提示词与 Gerrit panel 字段（见 `add-gerrit-forge`）。
- 不做同一 forge 的两个连接或两个账号（两台 GitLab、两台 Gerrit，或同一台服务器两个账号）；`connection.id` 在 v1 即 forge kind。
- 不做同一 Source kind 的多个实例（`Source` id 在 v1 仍为 `github`/`gitlab`/`gerrit`）。
- 不支持 Gerrit 主 + GitLab 副：`forge: gerrit` 时 GitLab Source 不参与解析，只报 `notForge`。
- 不把 GitHub 主 + Gerrit 副列为 v1 的支持/验收组合：连接解析对非 Gerrit 主 forge 通用（GitHub 主 + 已启用的 Gerrit 也会被组合），但 v1 的测试、文档与兼容承诺只覆盖 GitLab 主 + Gerrit 副与单一 Gerrit。
- 不做 GitHub companion 仓库；不做组中途追加仓库工具；不做跨 forge 原子合入或自动合入顺序（人工决定；同一 Gerrit 实例的同 topic 可用 `submitWholeTopic`）。
- 不把 GitLab `personal` 的 worker 令牌模式复制到 Gerrit：Gerrit worker 无凭据，写入由宿主代发（`add-gerrit-forge`）。
- 不为混合部署把团队可编辑的 `communication`/`scope`/`delivery` 段拆成按 forge 的独立配置（见 D5 与风险）。

## Decisions

### D1. 连接模型：主 forge + 可选 Gerrit 连接，一 forge 一连接

`src/deployment.ts`：

```ts
export interface ForgeConnection { id: string; forge: ForgeKind; source: string; account: ForgeAccount; web: string }
export interface Deployment extends Machine {
  account: ForgeAccount              // 主 forge 账号
  repository: string                 // 主仓库，等于 account.repository
  repos: RepoAccount[]               // 主连接仓库在前，副连接仓库在后
  connections?: ForgeConnection[]    // 启用的连接，主连接在前
  forges?: ForgeKind[]               // 启用的 forge，主 forge 在前
  github?: GithubAccount
  gitlab?: GitlabAccount
  gerrit?: GerritAccount             // 有 Gerrit 连接时存在（单 Gerrit 主 forge 或混合副连接）
  feishu?: FeishuBot
  meego?: MeegoCli
}
export interface RepoAccount {
  id: string; forge: ForgeKind; source: string; connection?: string
  project: string; projectId?: number; defaultBranch?: string; web: string
  description?: string; prepare?: string; cleanup?: string
}
```

- `ForgeConnection.id` 在 v1 等于 `forge`（`'github' | 'gitlab' | 'gerrit'`），因此一个部署每个 forge 至多一个连接/账号。`source` 是该连接的 Source 实例 id，v1 也等于 forge。`account` 是该 forge 的 `ForgeAccount`；`web` 是该 forge 的服务器地址（Gerrit 为 `url`，GitHub 为 `https://github.com`，GitLab 为 `url`）。
- 辅助函数（`src/deployment.ts`）：
  - `activeForges(deployment)`：启用 forge，主连接在前；旧记录没有 `forges` 时由 `account.kind` 与已解析的 `github`/`gitlab`/`gerrit` 字段推导（主 forge 在前，其余按 github/gitlab/gerrit 补齐）。
  - `connectionsOf(deployment)`：有 `connections` 时返回之；否则由 `activeForges` 与 `accountOf` 推导。
  - `accountOf(deployment, forge)`：取该 forge 的 `ForgeAccount`；缺失时抛错。
  - `connectionOf(deployment, forge)`：取该 forge 的连接或 `undefined`。
  - `gerritOf(deployment)`：无 Gerrit 连接时抛错；GitHub/GitLab 的 `githubOf`/`gitlabOf` 保持“不是该 forge 时抛错”的语义。
- 主仓库与主账号：`Deployment.account` 与 `Deployment.repository` 仍是主 forge 的主仓库/账号；`primaryRepo`/`repoOf`/`repoForTicket` 继续按 `repos`（缺省回退 `main`）工作；`RepoAccount.connection` 在新解析的部署里总被写入。旧 `RepoAccount` 缺少 `connection` 时按 `forge`/`source` 推导。
- 支持范围与行为（与当前 `src/forge/index.ts` 的 `resolveDeployment`/`resolveExtraGerrit` 一致）：
  - `forge: github`（默认）且 Gerrit Source 未配置/未启用：`forges=['github']`，仓库仅 `main`；与现状一致。
  - `forge: gitlab`：GitLab 主连接（`main` + companion）；若 Gerrit Source 启用且已配置（`gerritConfigured`：`url`/`project`/`credential`/`ca` 任一非空或 `repos` 非空），追加 Gerrit 连接（主项目 id `gerrit` + Gerrit companion）。
  - `forge: gerrit`：Gerrit 是主连接（主项目 id `main` + Gerrit companion）；`forges=['gerrit']`；GitLab/GitHub Source 不参与解析。
  - `forge: github` 且 Gerrit Source 启用且已配置：`resolveDeployment` 不按主 forge 特判（`resolveExtraGerrit` 只判断主 forge 不是 gerrit），会组合 Gerrit 连接；这不是 v1 的验收/文档组合，见 Non-Goals 与风险。
  - Gerrit 主 + GitLab 副：不支持；`forge: gerrit` 下 GitLab Source 只报 `notForge`，其配置不参与 setup。
- 为何 `Deployment.account` 不改成“主连接对象”而保留 `ForgeAccount`：现有调用方（主 Session、status API、发送回复、`sourceLinks` 等）大量读 `account`/`repository`；保留主 forge 语义可让单 forge 与旧记录零改动，混合部署按仓库取 `accountOf`/`repo.forge`。

**备选：** 把 `Deployment` 完全重构成 `connections: ForgeConnection[]` + 每仓库 `connection`，不再有 `account`/`github`/`gitlab`。这会让所有旧调用点、测试与旧记录都需要迁移；v1 只增加可选字段与辅助函数，旧字段继续作为主连接派生。

### D2. 仓库目录与 id：合并、保留与唯一性

- `Deployment.repos` 顺序：
  1. 主连接：主仓库 `main`，随后其 companion（GitLab 的 `repos` 声明顺序；GitHub 无 companion；单一 Gerrit 的 Gerrit companion）。
  2. 副连接（仅混合）：Gerrit 主仓库 id `gerrit`，随后 Gerrit companion（`repos` 声明顺序）。
- 仓库 id 在整个部署内唯一：`resolveDeployment` 在合并后检查，重复即 `gerritRepoDuplicateId`（现有 GitLab setup 已检查 GitLab 内部重复；跨连接重复由合并检查兜底）。
- Gerrit companion id 规则（由 `add-gerrit-forge` 的 `resolveGerrit` 校验）：`^[a-z][a-z0-9-]{0,31}$`，最多 `LIMITS.repos` 个，保留 `main`、`gerrit`、`changes`（`changes` 是 `gerrit/changes/<n>` 资源首段；`main`/`gerrit` 是主仓库 id），同 Source 内不得重复 id/project，不得与主项目重复。与 GitLab 的既有保留 id（`main`、`ci`、`issues`、`merge_requests`、`commits`）并存；配置 Gerrit 连接后，GitLab companion 的 `gerrit` 也会与副连接主仓库冲突而被合并检查拒绝（旧部署若已有名为 `gerrit` 的 companion，加 Gerrit 前须改 id；companion id 保存后只读，需手工改配置文件）。
- 候选与评估的 `repositories` 中 `primary` 仍只表示主仓库 `main`（`repo.id === 'main'`）；混合部署中 Gerrit 副连接的主仓库是 `gerrit`，其 `primary` 为 `false`。候选 `repositories[].forge` 给出仓库的 forge（现有字段），`source_repo` 给出 repo-bound 来源仓库（Gerrit 触发为 Gerrit 仓库 id）。
- 单 forge 的目录、id 与顺序不变：GitHub 只有 `main`；GitLab 为 `[main, ...companions]`；单一 Gerrit 为 `[main, ...companions]`。

### D3. 解析与 setup：`resolveForge` 只做主 forge，`resolveDeployment` 组合

- `resolveForge(machine, settings, probe, path)`（`src/forge/index.ts`）保持只解析 `machine.forge` 对应的 Source，现有调用/测试不变。
- 新增 `resolveDeployment(machine, settings, probe, path)`（`src/forge/index.ts`）：
  1. `primary = resolveForge(...)`。
  2. 当 `machine.forge !== 'gerrit'` 且 Gerrit Source 启用并已配置（`url`/`project`/`credential`/`ca` 任一非空或 `repos` 非空）时，以 `gerritForge.resolve(machine, settings.sources.gerrit?.config, probe, path, false)` 解析额外 Gerrit 连接；失败抛 `SetupError`（place `gerrit`），整个 setup 停在等待状态。
  3. 合并 `repos`（主连接在前，Gerrit 在后）、`connections`（按 `id` 去重，主连接优先）、`forges`（主 forge 在前）；检查合并后仓库 id 唯一；返回合并后的 `Deployment`（保留主连接的 `account`/`repository`/`gitlab`/`github`，追加 `gerrit`）。
- `Forge.resolve` 增加可选第五参数 `primary?: boolean`（默认 `true`）：Gerrit forge 在 `primary=false` 时把主项目解析为仓库 id `gerrit` 而不是 `main`（用于混合副连接），并做跨连接保留/唯一检查所需的校验；其他 forge 忽略该参数。
- `resolveSourceAccounts(machine, settings, source, probe, path)`：`checkAccounts` 用它与 `source:gerrit` 等 Source 块对应：
  - `source:gerrit` 且主 forge 不是 gerrit：按副连接解析 Gerrit（`primary=false`）；
  - `source:<主 forge>` 或 `source:gerrit` 且主 forge 是 gerrit：解析主 forge；
  - 其他 Source（Feishu/Meego 由各自分支处理）：解析主 forge（其 `SetupError` 的 place 与编辑块不同，`checkAccounts` 会忽略）。
- setup 变更检测（`src/app/setup.ts`）：`Setup.changed(before, after)` 用 `setupChangedActive(before, after, machine)`，比较：
  - 主 forge 的 setup 字段（`setupFields(machine.forge)` = `ACCOUNT_FIELDS`，含 Feishu/Meego；Gerrit 作为主 forge 时包含 `GerritAccountsSchema` 的全部字段，包括 `pollSeconds`/`failuresBeforeError`）；
  - 当主 forge 非 gerrit 且 Gerrit Source 有任一已命名配置（`url`/`project`/`credential`/`ca` 非空或 `repos` 非空）时，加入 Gerrit 的全部 setup 字段与 Gerrit Source 的启用状态（`enabled`）。
  - 由此：保存 Gerrit 的已命名字段（即使当前未启用）或切换其启停会触发 Gerrit 账号检查与重启；空配置的 Gerrit Source 无论启停都不影响 setup；不相关的 Source（例如 GitLab 主下的 GitHub Source）字段保存不触发 setup。活动连接只在“启用且已配置”时解析。
  - 启用但尚未配置（全空）的 Gerrit Source 不参与解析，也不产生 setup 问题；若通过面板把启用且缺必填字段的配置一起保存，`checkAccounts('source:gerrit')` 会报 `gerritUrlUnset` 等错误并拒绝保存。
  - `views/settings.ts` 的 `restarts` 在活动 Gerrit 连接存在时也列出 Gerrit setup 字段，使面板提示保存 Gerrit 会重启。
- `Setup`：`resolve` 使用组合 `resolveDeployment`；`Setup.forge` 保持主 forge；`Setup.forges` 返回活动 forge（等待 setup 时为 `[主 forge]`）；`checkAccounts` 对编辑块解析被编辑的 Source（`resolveSourceAccounts`），只让属于该块的 `SetupError` 阻止保存；按仓库取 forge 的辅助包括 `ticketForge`/`forgeOfRepo`（`src/app/repos.ts`）、`Runtime.forgeFor` 与（契约中的）`Setup.forgeFor(repo)`（如实现放在别处，等价即可）。注意 `Forge.setupFields` 元数据对 Gerrit 只列 7 个账号/仓库字段（与 GitLab 对称），而 `deployment.ts` 的 `ACCOUNT_FIELDS.gerrit` = `Object.keys(GerritAccountsSchema.shape)` 含 `pollSeconds`/`failuresBeforeError`，`setupChanged` 以 `ACCOUNT_FIELDS` 为准；因此 Gerrit 轮询参数变更也会触发检查/重启（与 GitLab 的轮询参数不触发重启不同，文档需说明保存 Gerrit 轮询参数会重启）。
- 活动 Gerrit 连接要求其 Source 插件可用（启用 `dsh-superagent-gerrit` 并配置 Gerrit Source 才能在面板编辑；插件被禁用时存储中的 Gerrit 配置仍可被解析为活动连接，但没有 Source 轮询/回复）。连接是否活动只看 Gerrit Source 配置的 `enabled` 与已命名配置，**仅禁用插件不会让活动连接消失**；回滚/停用须禁用 Gerrit Source（或清空配置）。若出现“活动连接存在而 Gerrit Source 未注册”的状态，`runtime` 健康项按主 forge 的同一原则报告需要启用 `dsh-superagent-gerrit`（实现可选；至少 setup 与文档明确该要求）。

**备选：** 让 `resolveForge` 直接接受连接列表、由所有调用方处理多 forge。现有测试与 setup 流程都围绕“解析主 forge”；保留 `resolveForge` 并新增组合入口，迁移面最小。

### D4. worker 环境组合：并集、去重与 Gerrit 的“零凭据”

- `writeEnvironment`/`verifyEnvironment`（`src/infra/environment.ts`）以 `activeForges(deployment)` 取全部启用 forge 的 `ForgeEnvironment`（主连接在前），也接受显式传入的一个或多个环境（保持测试/兼容）：
  - shim：按主→副顺序收集，重名保留先出现的那个；随后 `lark-cli` 与 `meegle` 按现有规则写入；未被活动命令覆盖的 `blockedCommands` 写成失败 shim。
  - git 配置：先写公共段（`user.useConfigOnly`、清空 credential helper、`[filter "lfs"]`），再拼接各 forge 的 `gitConfig`；hooks 拼接所有 forge 的 `hooks`，有任何 hook 时写 `core.hooksPath`（既有 guardrail 语义不变）。
  - `commands`：活动 forge 的 `commands` 并集加 `git`/`lark-cli`；阻塞命令不能屏蔽活动 forge 提供的命令。
  - `verify`：逐个调用各 forge 的 `verify`；任一失败按该 forge 的 `SetupError` 使 setup 失败。
- Gerrit forge 的环境（`src/forge/gerrit-environment.ts`）：`commands: []`，无 git 凭据行、无 URL 重写、无 hooks，`verify` 不做事；`shims` 只在部署没有 GitHub 连接（`input.github` 缺失）时提供 `gh` 失败 shim、没有 GitLab 连接（`input.gitlab` 缺失）时提供 `glab` 失败 shim，失败提示指向宿主的 `gerrit_*` 工具与 `orchestrator_read`；`blockedHint` 同样指向这些工具。组合逻辑在 `forgeEnvironments`/`writeEnvironment`/`verifyEnvironment`。因此：
  - Gerrit 单 forge：worker 得到 `gh` 与 `glab` 两个失败 shim；git 配置没有任何 Gerrit 凭据；没有 `gerrit` 命令。
  - 混合 GitLab + Gerrit：GitLab 环境先提供 `glab`、`gh` 失败 shim、GitLab 凭据行与（personal 时的）pre-push hooks；Gerrit 不再重复 `gh`/`glab`、不加 git 凭据、不加 hooks。
  - 混合 GitHub + Gerrit（未承诺）：GitHub 提供 `gh`，Gerrit 提供 `glab` 失败 shim。
- 这些环境是部署级而非 Ticket 级：同一个 shim 目录与 git 配置服务所有 worker；Ticket 级差异只来自执行环境变量（`execution-environment.ts`）。
- Gerrit 连接不向 worker 提供任何 Gerrit 凭据：环境变量、git 配置、shim、prompt 都不含 netrc 内容或密码；`DSH_SUPERAGENT_GERRIT_*` 只暴露地址、项目、账号名、身份、提交邮箱、change 号与镜像路径等非秘密值（见 `add-gerrit-forge`）。
- 跨连接环境变量过滤：`environmentOf`（`src/app/execution-environment.ts`）对所有属于 `FORGE_KINDS` 的 Source 统一过滤：有 Ticket 时，仅当 Ticket 仓库的 forge 等于该 Source kind 才输出其非空值（其他 forge 的变量为空字符串）；无 Ticket 的部署级环境只保留主 forge 的变量值（其他 forge 的变量为空）。各 Source 的 `values` 也会对不属于自己的 Ticket 返回空值（Gerrit 已如此），但主 forge 之外的值由通用层兜底清空。这样 GitLab ticket 的 Gerrit 变量为空、Gerrit ticket 的 GitLab 变量为空，无 Ticket 环境也只有主 forge 的值；准备命令不会误用另一 forge 的项目。
- 既有单 forge 环境逐字不变：GitHub 部署不写任何 Gerrit shim/配置；GitLab 部署只有 GitLab 环境与 `gh` 失败 shim。Gerrit-only 的 `gh`/`glab` 失败 shim 与 git 配置是新增行为。

### D5. 运行时按 Ticket 选择 forge

- 仓库与 Ticket 的 forge：`ticketForge(deployment, ticket, fallback)` / `forgeOfRepo`（`src/app/repos.ts`）按 `ticketRepoId(ticket)` 从 `Deployment.repos` 取 `repo.forge`（缺省 `main`，旧记录回退主 forge）；`repoForTicket(...).forge` 是唯一判据。`Runtime.forgeFor(kind)`（主 forge 用 `setup.forge`，其余 `forgeOf(kind)`）、`Prompts.forgeOf(ticket)`（供 Sessions 选 worker 的 forge）与（契约中的）`Setup.forgeFor(repo)` 提供同一映射。Ticket 仓库不属于任何活动连接时按主 forge 回退/由 `repoOf` 报错，不静默跨 forge 写入。
- **Worker 提示词与技能**：
  - `Prompts.compose(config, role, env, forge)` 对 worker 传入 Ticket 仓库的 forge：`runtime/*` 的角色/工作/回复/订阅/交接/共享/环境段取该 forge 的 `forgeTexts(forge)` / `builtInParts(forge)`（`prompts/forge/<forge>/…`，缺省回退共享文本）；`runtime/group` 角色措辞跟随 forge（`groupSection(store, ticket, forge)`：Gerrit 的 change Ticket 用 `gerrit_upload`、不 push；GitLab/GitHub 仍 push 分支并开/绑评审）。
  - 团队段（`communication`/`scope`/`delivery`）的**未编辑默认文本**跟随 Session 的 forge：`teamSection(config, name, forge)` 发现存储文本等于任一 forge 的内置默认时采用当前 forge 的默认，否则按团队编辑后的文本原样使用（编辑后的文本对所有 Session 共享）。`defaultPrompts(forge)` 取该 forge 的团队默认。
  - worker 只注册其 Ticket forge 的内置 skill（`Prompts.skills(config, ticketForge, false)` = Feishu（若配置）+ 该 forge 的 skill + 团队 skill）；主 Session 注册全部启用 forge 的 skill（`skills(config, primary, true)`）。
  - 内置 part 与 override 键：`PART_KEYS` 增加 `skill/gerrit`，`BUILT_IN_SKILLS` 增加 `gerrit`；`partsOf(forge)` 只为该 forge 生成 `skill/${forge}`，`otherForgeSkills` 按 `FORGE_KINDS` 删除非当前 forge 的 skill；对单 forge 部署仍只有该 forge 的 skill part（可覆盖）。混合部署中 `Prompts.skills(..., all=true)` 为主 Session 从各 forge 的内置文本注册全部启用 forge 的 skill，但**内置 part/override 的校验、保存与显示仍以主 forge 的 `builtInParts()` 为准**：因此只有主 forge 的 `skill/<primary>` 是可覆盖的内置 part，非主 forge（如 GitLab 主下的 `skill/gerrit`）不注册覆盖项、面板不显示、`overrides` 校验不接受；团队 skill 与 Feishu 照常。这是 v1 的已知限制（docs/007 已记录），避免为非主 forge 重做 prompt part 模型；若团队需要改 Gerrit skill 文本，可在后续版本扩展或改用 Gerrit 为主 forge 的部署。
  - override 的归属（`builtIn`）：团队覆盖在“当前 Session 的 forge 是主 forge”或“覆盖的 `base` 等于该 forge 内置文本的 `base`”时生效；因此 forge 专属文段的覆盖只替换它编辑自的那个 forge 的文本，forge 中性的覆盖（如 `runtime/environment`）对所有 forge 生效。
- **Worker 工具与评审**：
  - `executorTools(host, ticket)` 用 `kind = ticketForge(deployment, ticket, host.forge.kind)` 取该 Ticket 的 forge 与 Source 上下文（`forgeFor`/`forgeContextFor`，单 forge 主机回退 `forge`/`forgeContext`）：GitLab ticket 注入 `gitlab_*`，Gerrit ticket 注入 `gerrit_*`；两者不同时出现在一个 worker；`gerritTools` 传入所在组的组名以设置共享 topic。
  - `orchestrator_report` 的评审参数名与说明取该 forge 的 `review.param`（GitLab `mr_number`、Gerrit `change_number`、GitHub `pr_number`），schema 只含该参数；传入另一 forge 的参数名被严格 schema 拒绝。
  - `orchestrator_report` 的评审读取与认领用 Ticket 仓库的 forge 与对应 Source 上下文（`review.read(repo)` / `review.claim`），后者绑定该 forge 的 Thread；`context`/`answer` 的拒绝规则沿用。
  - `orchestrator_thread_follow`/`thread_unrelated` 的示例用 Ticket forge 的 `threadExample`；Thread 校验仍由所有已安装 Source 提供。
- **只读资源**：`resourcesOf`/`resourceGrammar` 接受单个 forge 或活动 forge 列表；主 Session 的 `orchestrator_read` 列出所有启用 forge 的原始记录前缀（如混合部署同时列出 `gitlab/…` 与 `gerrit/…`）；worker 的资源语法列出其 Ticket forge 的原始记录（及 Feishu）；`readResource` 的 `servedForges` 允许读取所有启用 forge 的前缀并按前缀分派到 `forgeOf(kind).resource.read`；`next_resource` 保留前缀；非活动 forge 或未知前缀被拒绝。worker 的**写**权限仍只限自己的 Ticket forge 与仓库；读资源不扩大写权限。服务端点名的资源（`ticket/…`、`trigger/…` 等）保持原样，Gerrit 的 `gerrit/changes/…` 等由 `add-gerrit-forge` 定义。
- **评估与路由**：`sourceRepoOf` 识别 Gerrit 触发（`meta.repoId`/Channel `repo`，缺省 `main`）；`resolveRepos` 对 Gerrit repo-bound 来源沿用“来源仓库第一”的规则，允许跨 forge 组；`repositoriesPayload` 在多仓库部署中继续给出全部仓库及 `forge`，`primary` 仅 `main` 为真，`source_repo` 为来源仓库 id（Gerrit 为 Gerrit 仓库 id）；`MasterAssessor`/`orchestrator_eval_read` 的仓库读取用 `forgeOf(repo.forge).readPath`，默认仓库为来源仓库或 `main`；Feishu/Meego 请求默认 `main`（即主 forge 主仓库）。
- **卡片与评审编号**：`src/forge/review.ts` 增加 `REVIEW_KEYS` 与 Gerrit 的 Thread 形状：`gerrit:<n>` 与 `gerrit:<repo>:<n>` → `change_number`；GitHub/GitLab 映射不变。`ticketCard`/`ticketDetails`/面板视图按 `reviewOf` 输出 `change_number`/`mr_number`/`pr_number`；Gerrit 的 `change_number` 解析与拒绝由 `add-gerrit-forge` 定义。
- **结束通知与组**：`runtime` 对单个结束的 Ticket 用 `forgeForTicket(ticket)`（Ticket 仓库 forge）的 `review.endNotices`；组结束时各 Ticket 的通知仍按渠道合并为一条（沿用现有 `group-terminal` 逻辑），因此跨 forge 组可以同时包含 GitLab MR 与 Gerrit change 的通知；Gerrit 渠道自身不收到其 change 的结束通知（由 Gerrit forge 决定）。组结束、peer 事件、`group_ended` relay、一次结果与组重开不依赖 forge。
- **按 Ticket 的准备/清理**：主 forge 的仓库沿用现有规则（仓库自己的 `prepare`/`cleanup` 优先，否则回退全局）；其他 forge 的仓库（混合部署中的 Gerrit 仓库）**只运行该仓库自己的 `prepare`/`cleanup`**，不回退主 forge 的全局命令（全局命令是为“只跑主 forge”写的）。Gerrit 工单在执行 prepare 前先由宿主从本地镜像准备工作区（`prepareBase` → `prepareGerritWorkspace`）；`runtime.prepareCommand`/`cleanupCommand` 按 `otherForge(ticket)` 区分。
- **主 Session 多 forge**：
  - 主 Session 的固定提示词取主 forge 的文本（`orchestrator`/`shared`/`dispatch`/`replies`/`admission`/`handoff`/团队默认），并注册所有启用 forge 的内置 skill（及 Feishu/团队 skill）。
  - 当 `activeForges` 多于一个时，`Prompts.compose` 以生成段 `runtime/forges`（`multiForgeNote(forges)`）把“多代码托管说明”插在 `runtime/orchestrator` 之后、团队段之前；它不是 prompt 配置/override 的一部分，单 forge 部署不生成，也不进入 `builtInParts` 快照。内容（与当前实现一致）：列出启用的代码托管（主 forge 在前）、说明上述固定段按主 forge 书写、每个仓库在 `repositories` 中带自己的 `forge`、Ticket 的 worker 提示词/skill/工具与评审键跟随其仓库的 forge、列出各 forge 的 skill（`dsh-superagent-<forge>`）与评审键（`GitHub pr_number`、`GitLab mr_number`、`Gerrit change_number`）、跨 forge 请求按仓库路由与读取。Gerrit 的上传/无投票/源 change 只评论/组 topic 等细节由 Gerrit skill 与 Gerrit prompt 承担。
  - `prompts/preview` 的主 Session 文本包含该说明；worker 预览按主 forge 生成；`prompts` 资源列出的 skills 使用 `skills(config, primary, true)` 即全部启用 forge 的 skill。
- **评审参数错误与拒绝**：worker 用错参数名时由工具 schema 拒绝；`orchestrator_report` 的认领失败时整次报告不生效（既有事务语义）；结束通知只在对应 forge 的 `endNotices` 有内容时发送。

**备选：** 按部署而不是按 Ticket 选 forge（即混合部署所有 Ticket 用主 forge 的提示词/工具）。这会要求 Gerrit ticket 使用 GitLab 工具与 `mr_number`，与 Gerrit 的宿主代写模型冲突，故不采用。

### D6. 多 forge 提示词与团队配置

- prompt 配置仍是部署级一份（`communication`/`scope`/`delivery`、团队 skill、内置 part 覆盖）。混合部署中：
  - 主 Session：主 forge 的固定文本 + 生成的 `runtime/forges` 说明 + 全部启用 forge 的 skill；
  - worker：Ticket forge 的运行时内置文本与未编辑团队默认 + 该 forge 的 skill + 团队编辑过的文本/团队 skill。
- 团队段默认按 forge 取：`teamSection` 把“与任一 forge 内置默认相同”的存储文本视为未编辑（跟随 Session 的 forge），编辑过的文本对所有 Session 共享。因此 `prompts/forge/gerrit/team/*.md` 同时用于单一 Gerrit 与混合部署中的 Gerrit worker；`defaultPrompts()` 按传入 forge（默认主 forge）取默认。
- override 归属：`builtIn(config, part, forge)` 按“Session 的 forge 是主 forge 或 override.base 等于该 forge 内置文本”生效，避免 GitLab 主部署的团队覆盖误替换未编辑的 Gerrit 文本；forge 中性部分的覆盖对所有 forge 生效。`prompts/defaults` 与 `prompts/preview` 以主 forge 展示；`prompts` 资源的 skills 为全部启用 forge 的 skill。
- 内置 part 的存在性、校验与保存仍按主 forge 的 `builtInParts()`（`builtInPart`/`validate`/`defaultChanged`/`save`）判定；因此混合部署中非主 forge 的 `skill/<forge>` 不是可覆盖 part（见上）。该限制已记录在 `docs/007-architecture.md`，不作为 v1 阻塞项；单 forge Gerrit（Gerrit 为主）可正常覆盖 `skill/gerrit`，混合部署可覆盖主 forge 的 `skill/gitlab` 与团队 skill。
- `tests/github-baseline.spec.ts` 不因新 skill/part 改变；`tests/gerrit-prompts.spec.ts`（`add-gerrit-forge`）检查 Gerrit 文本与 skill；`tests/gitlab-prompts.spec.ts` 继续检查 GitLab 文本。

### D7. 兼容、迁移与回滚

- 旧 `Deployment` 记录、测试夹具与第三方调用：`forges`、`connections`、`gerrit`、`RepoAccount.connection` 均为可选；`activeForges`/`connectionsOf`/`accountOf`/`connectionOf`/`gerritOf` 对旧记录按已有账号字段推导，`primaryRepo`/`repoOf`/`repoForTicket` 不变。新解析的部署总是写全 `forges`、`connections` 和仓库 `connection`。
- 单 forge 行为：
  - GitHub：`forges=['github']`、`connections=[github]`、仓库仅 `main`；提示词、skill、工具 schema、资源、执行环境、通知与快照不变。`Setup.forge`、`textsForge` 与 `resolveForge` 的单 forge 路径保持。
  - GitLab：`forges=['gitlab']`（无 Gerrit 配置时），仓库/键/环境/提示词不变；新增的 Gerrit 环境组件（`gh`/`glab`、Gerrit shim）在无 Gerrit 连接时不参与组合；GitLab `personal` 的 `[superagent]` 前缀与署名变更见 `add-gerrit-forge`（不影响 dedicated 与 GitHub 基线）。
  - 单一 Gerrit：`forge: gerrit`，`forges=['gerrit']`，主仓库 `main`，使用 Gerrit 提示词、skill、工具与 `change_number`。
- 与旧 `add-forge-abstraction-gerrit` 的关系：本 change 取代其“一个部署只有一个 forge、不预留多连接”的假设；其“单 forge 的 `forge` 选择、Source 必须启用、状态接口显示 forge”等仍成立，但扩展为 `connections` 列表（`setup.accounts.connections` 增加 id/forge/login/repository/web，以及 GitLab/Gerrit 的 identity；`accounts.forge` 仍为主动连接）。
- 数据：不新增 SQLite 表、不改 `SCHEMA_VERSION`；仅新增 `KV.gerrit` 族（`gerrit-cursor:`、`gerrit-upload:`、`gerrit-written:`）与 `GerritUploadRecord`，不触碰 GitHub/GitLab 键。
- 回滚：去掉 Gerrit 配置/禁用 Gerrit Source 并保存（触发重启；活动连接消失，worker 环境回到仅主 forge），或把 `forge` 改回 `github`/`gitlab`；已有 GitLab/GitHub Thread、KV、工单不受影响。Gerrit 的 Thread 与 KV 保留，重新启用后可继续读取。
- 内部 BREAKING（对第三方插件/测试夹具）：`Deployment` 的 `account`/`repository` 仍为主连接，但 `github`/`gitlab`/`gerrit` 语义变为“该 forge 有连接时存在”；`Forge.resolve` 增加可选参数；`ForgeEnvironment` 按活动 forge 组合；`writeEnvironment`/`verifyEnvironment` 接受多个环境；`executorTools`/`Prompts`/`Sessions`/`resources` 的 forge 选择改为按 Ticket；`reviewOf` 增加 `change_number`；Source 的环境值需按 Ticket 仓库 forge 过滤。现有 `tests/deployment.spec.ts` 等因 `Deployment` 新字段与 `forges`/`connections` 断言更新（允许）。

## 风险与取舍

- **[GitHub 主 + Gerrit 副不在支持范围却被机制组合]** → 解析保持通用（`resolveDeployment` 不按 GitLab 特判），避免为不支持组合发明拒绝逻辑；文档与验收只承诺 GitLab 主 + Gerrit 副。若后续要求严格拒绝，可加明确的 setup 错误/校验。
- **[混合部署一处 Gerrit 配置错误会阻塞整个 setup]** → 与 companion 仓库现有行为一致：活动连接解析失败停在 setup 并指明 Gerrit Source；要只跑 GitLab，禁用 Gerrit Source 即可。避免主 forge 正常而 Gerrit 静默不工作。
- **[团队段默认与覆盖的 forge 归属]** → `teamSection` 以“存储文本等于任一 forge 默认”识别未编辑文本并跟随 Session 的 forge；团队编辑后的文本共享给所有 Session。若团队把某 forge 的默认文本手工复制成编辑文本，它会被当作编辑后的共享文本；若 GitLab 主部署的主提示词覆盖了 `skill/gitlab` 等 forge 专属文本，不会自动应用到 Gerrit。文档说明这些规则；`prompts/forge/gerrit/team/*.md` 用于单一 Gerrit 与混合部署的 Gerrit worker。
- **[主 Session 提示词是主 forge 文本，可能把 Gerrit 仓库当 GitLab 描述]** → 生成的 `runtime/forges` 说明列出启用的代码托管、每个仓库的 `forge`、各 forge 的 skill 与评审键，并要求按仓库路由/读取；Gerrit 的上传/无投票/源 change 只评论/组 topic 等细节由 Gerrit skill 与 Gerrit prompt 承担；候选带 `repositories[].forge` 与 `source_repo`；prompt 测试检查单 forge 文本。混合主 Session 的提示词质量需在验收中人工通读。
- **[Gerrit change 的显示名记法已统一]** → 现行实现把结束通知、Thread 标题、工具拒绝文案与渠道链接统一为 `!<n>`（主仓库）与 `<repo>!<n>`（非主仓库，如 `web!12`/`gerrit!12`）；`find` 仍接受 `#12345`/`12345` 作为搜索输入（与展示名不同，不算不一致）。文档与 prompt/skill 需使用 `!<n>`/`<repo>!<n>`，混合组通知可区分仓库。
- **[`.git`/hooks 与凭据边界]** → 混合部署的 worker 仍有 GitLab 凭据（`glab`/worker glab 或 GitLab personal 的 worker 令牌）与 GitLab 的预推送 guardrail；Gerrit 无凭据、无 CLI。宿主与 worker 同一 OS 用户，GitLab 凭据对 worker 可见是既有边界；Gerrit 的“无凭据”是减少暴露面，不是进程隔离（详见 `add-gerrit-forge` 的安全边界）。
- **[`glab`/`gh` 失败 shim 冲突或缺失]** → shim 按活动 forge 顺序并集、重名先到先得；Gerrit-only 明确提供两者失败 shim；混合部署 GitLab 的 `gh` 提示先于 Gerrit 的提示，语义一致（指向 GitLab 工具）。测试应断言只有一个 `gh`/`glab` 且内容正确。
- **[Gerrit companion id `gerrit` 与 GitLab 旧 companion 冲突]** → 合并时按重复 id 拒绝；已有 `gerrit` companion 的部署在接入 Gerrit 前须先改 id（配置/数据库里的已保存 id 只读，文档给出改法）；这是 v1 唯一需要人工调整的迁移点。
- **[Source 环境变量在混合部署中串项]** → `environmentOf` 对 `FORGE_KINDS` 统一过滤：有 Ticket 时只输出其仓库 forge 的变量，无 Ticket 时只输出主 forge 变量；Gerrit Source 自身也对非 Gerrit Ticket 返回空值。测试覆盖 GitLab/Gerrit Ticket、无 Ticket 与 Feishu 跨 forge 场景。
- **[只读资源并集暴露另一 forge 的原始记录]** → 主 Session 的语法与 `readResource` 的 `servedForges` 允许读取所有启用 forge 的原始记录，worker 的语法只列自己的 forge，但 `readResource` 仍接受其他活动 forge 前缀（只读、受 `orchestrator_read` 权限与分页限制），不扩大写权限；Gerrit/GitLab 的原始记录仍按各自 Source 的可见性（Gerrit 只读已配置项目的 change）。worker 仍只写自己的 forge/仓库。
- **[旧 prompt 配置中的 `skill/gerrit` 覆盖或 `otherForgeSkills` 行为]** → 单 forge（含单一 Gerrit）下该 forge 的 skill 是可覆盖 part；混合部署中主 Session 注册全部启用 forge 的 skill，但只有主 forge 的 `skill/<primary>` 是可覆盖/校验的 part，非主 forge 的 `skill/gerrit` 覆盖不被接受或显示（docs/007 已记录）；非活动 forge 的旧覆盖保留但不生效。现有 GitLab/GitHub 保存的覆盖不变。
- **[其他 forge 的 prepare/cleanup 不回退全局]** → 混合部署中 Gerrit 仓库若未配置自己的 `prepare`/`cleanup`，不会运行为主 forge 写的全局命令；宿主会先 `prepareBase` 从镜像建立 Gerrit 工作区，Gerrit 仓库需要额外步骤时须配置自己的 prepare，清理同理。文档示例需给出 Gerrit 仓库的 prepare/cleanup 写法，避免误以为会回退全局。
- **[旧测试/夹具大量更新]** → 以配置/环境/snapshot 测试守住单 forge 行为；`Deployment` 新字段可选，旧夹具无需全改；`tests/github-baseline.spec.ts` 不变作为硬约束。
- **[`Setup.changed` 在 Gerrit 未启用时也检查其已填写字段]** → 允许提前填写并校验 Gerrit 配置，但字段有误会拒绝保存（即使 Gerrit 未启用）；文档说明可先禁用且留空、或一次性填好后启用；如体验不佳，后续可只对启用中的 Gerrit 做校验。
- **[`resolveDeployment` 合并仅做仓库 id 唯一性检查]** → 项目路径跨 forge 可重复（GitLab 与 Gerrit 可有同名 project），仓库以 id 定位；Gerrit/GitLab 各连接内部仍检查项目重复。若运营需要跨连接项目唯一，由文档约定。

## Migration Plan

1. 先落地本 change 的连接模型、组合解析、环境组合与按 Ticket 的 forge 选择；GitHub/GitLab 单 forge 部署无需操作，行为与快照不变。
2. 落地 `add-gerrit-forge` 后，按 `docs/006-deployment.md` 的混合部署步骤启用：GitLab 保持主 forge；启用 `dsh-superagent-gerrit` 并配置 Gerrit Source（服务账号或本人账号、netrc、CA、项目与 companion）；保存后 setup 校验并重启；worker 环境自动组合。
3. 单一 Gerrit 部署：把 `forge` 设为 `gerrit`，禁用 GitLab Source（或留其 `notForge`），配置 Gerrit Source；主仓库使用 `main`。
4. 回滚：通过设置禁用 Gerrit Source（或清空其已命名配置）并保存，重启后活动连接消失、恢复单 forge 运行；GitLab/GitHub 数据保留，已产生的 Gerrit Thread/KV 留待重新启用。**仅把 `dsh-superagent-gerrit` 插件设为 `disabled: true` 不会让活动连接消失**（`resolveDeployment` 只看 Source 配置的启用与已配置状态），此时环境/仓库仍按混合组合，但 Gerrit Source 不再轮询与回复；因此回滚/停用须禁用 Gerrit Source，文档需写明。

## Open Questions

- GitHub 主 + Gerrit 副是否需要在后续版本明确拒绝或正式支持（当前按通用解析组合，但不承诺）。
- 混合部署中非主 forge 的 `skill/<forge>` 覆盖是否在后续版本支持（当前按主 forge 的 part 模型，docs/007 记录非主 forge skill 覆盖不被接受）。
- 活动 Gerrit 连接存在但 `dsh-superagent-gerrit` 插件未注册时，健康项的具体文案与是否阻塞 `ready`（当前至少由 setup/文档要求启用；实现可选报告 `runtime` 健康错误）。

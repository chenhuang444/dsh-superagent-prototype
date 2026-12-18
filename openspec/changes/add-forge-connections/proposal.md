## Why

现在一个部署只接一个代码托管（`Machine.forge`）：`Deployment.repos` 里的全部仓库同属这一个 forge 与账号，`Forge` 的读取、评审绑定与结束通知、worker 的提示词/skill/工具/环境、主 Session 的资源与说明都按部署而不是按仓库生成。真实使用中，历史项目留在 GitLab，新代码迁到 Gerrit：一个需求可能同时涉及 GitLab 的 MR 与 Gerrit 的 change，同一部署必须能同时连接两者，同时保持 GitHub 与 GitLab 单 forge 部署逐字不变。

本 change 先落地“主代码托管 + 可选 Gerrit 连接”的连接层、组合解析与按 Ticket 的 forge 选择，使运行时、setup 与提示词可以同时服务多个 forge；Gerrit 的账号、触发、只读资源、宿主代写与提示词由 `add-gerrit-forge` 在同一连接模型上实现。

## What Changes

- **连接模型**：`Machine.forge` 仍是主 forge（`github`、`gitlab`、`gerrit`，默认 `github`）；`Deployment` 增加可选的 `forges`（启用的连接，主连接在前）、`connections`（`{ id, forge, source, account, web }`）与 `gerrit`（`GerritAccount`）；`RepoAccount` 增加可选的 `connection`。v1 每个 forge 至多一个连接/账号，`connection.id` 即 forge kind。新增 `activeForges`、`connectionsOf`、`accountOf`、`connectionOf`、`gerritOf`，旧记录缺少新字段时按已有账号字段推导。支持范围：GitHub 单 forge、GitLab 单 forge、Gerrit 单 forge、GitLab 主 + Gerrit 副；混合连接解析对非 Gerrit 主 forge 通用（GitHub 主 + Gerrit 副走同一路径，但不在 v1 的测试、文档与验收承诺内）；Gerrit 主 + GitLab 副不支持。
- **仓库目录**：`Deployment.repos` 合并所有启用连接的仓库：主连接的仓库在前（`main` 与它的 companion），副连接的仓库在后（混合部署中 Gerrit 的主仓库 id 为 `gerrit`，其后是 Gerrit companion）；单一 Gerrit 部署的 Gerrit 主仓库仍为 `main`。仓库 id 在整个部署内唯一；Gerrit companion id 不得为 `main`、`gerrit`、`changes`；`RepoAccount.connection` 记录仓库所属连接。评估/候选与资源路径继续按仓库 id 与 `forge` 工作。
- **组合解析与 setup**：`resolveForge` 保持只解析主 forge；新增 `resolveDeployment`（`src/forge/index.ts`）先解析主 forge，再在非 Gerrit 主 forge 下按“Gerrit Source 已启用且已配置”解析额外 Gerrit 连接，合并仓库目录、连接与 `forges`；`Forge.resolve` 增加可选参数 `primary?: boolean`（默认 `true`）。setup 的变更检测包含主 forge、已配置的 Gerrit 连接与 Feishu/Meego 的 setup 字段；`checkAccounts` 只解析被编辑的 Source；`Setup.forge` 仍是主 forge，新增按仓库取 forge 的 `Setup.forgeFor(repo)`；活动 Gerrit 连接解析失败会停在 setup 问题。
- **worker 环境组合**：`writeEnvironment` 与 `verifyEnvironment` 组合所有启用 forge 的环境：shim 取并集（重名保留先出现的）、git 配置行拼接、hooks 拼接、逐个 verify。Gerrit 不提供 git 凭据助手、不提供 hooks、不提供 worker 的 `gerrit` 命令；Gerrit 单 forge 部署由 Gerrit 提供 `gh` 与 `glab` 的失败 shim；混合部署中 GitLab 已提供 `glab` 与 `gh` 失败 shim，Gerrit 不重复；worker 始终没有 Gerrit 凭据。GitLab 与 Gerrit Source 的环境变量值只对属于该 forge 的 Ticket 输出非空值。
- **宿主命令与 KV**：`Commands` 增加 `gerrit<T>(schema, method, path, body?)`，经 `gerritRequest` 走 `/a/` 与部署的 Gerrit 凭据，并用 `withRepo` 绑定仓库项目；GitHub/GitLab 方法不变。`KV.gerrit` 增加 `cursor`、`upload` 与 `written` 族（`gerrit-cursor:`、`gerrit-upload:`、`gerrit-written:`）与 `GerritUploadRecord`；不改 SQLite schema 与既有键。
- **按 Ticket 选择 forge**：worker 的运行时提示词、内置 skill、写工具（`gitlab_*`/`gerrit_*`）、`orchestrator_report` 的评审参数（`mr_number`/`change_number`）、评审读取与认领、只读资源与评审结束通知都跟随 Ticket 仓库的 forge，而不是部署主 forge；`sourceRepoOf` 识别 Gerrit 触发；`reviewOf` 识别 `gerrit:<n>` 与 `gerrit:<repo>:<n>` 并给出 `change_number`；`assessment.readPath` 按 `repo.forge` 执行；`orchestrator_read` 的原始记录前缀为所有启用 forge 的并集；`orchestrator_report` 与结束通知按各 Ticket 的 forge 处理；跨 forge 需求组继续由组层统一结束。
- **主 Session 多 forge**：主 Session 使用主 forge 的角色提示词与所有启用 forge 的内置 skill，并在启用多于一个 forge 时附加运行时生成的多 forge 说明（列出各 forge 的仓库、评审参数与流程要点）；单 forge 部署不生成该说明。
- **兼容与回归**：GitHub 部署与 GitLab 单 forge 部署的既有行为、键、环境变量与 prompt 快照保持不变（GitLab `personal` 的 `[superagent]` 前缀与署名由 `add-gerrit-forge` 定义）；旧 `Deployment` 记录与测试夹具缺少新字段时由 helper 推导；回滚只需去掉 Gerrit 配置或回退代码，不改数据库。

**边界（本次不做）**：Gerrit 的账号解析、触发、只读资源、宿主代写工具、提示词与面板字段由 `add-gerrit-forge` 定义；不做同一 forge 的两个连接/账号（两台 GitLab 或两台 Gerrit）；不做同一 Source kind 的多个实例；不做 Gerrit 主 + GitLab 副；不把 GitHub 主 + Gerrit 副列为 v1 支持组合；不做 GitHub companion 仓库；不做同一需求组跨 forge 的原子合入或自动合入顺序（人工决定，同实例 Gerrit 可用 `submitWholeTopic`）；不做组中途追加仓库；不复用 GitLab `personal` 的 worker 令牌模式到 Gerrit（Gerrit worker 没有凭据，写入由宿主代发）。

## Capabilities

### New Capabilities
- `forge-connections`：主 forge 与可选 Gerrit 连接的模型与支持范围、仓库目录合并与 id 规则、组合解析与 setup 变更/校验、worker 环境组合、宿主命令与 KV，以及单 forge 兼容边界。
- `per-ticket-forge`：运行时按 Ticket 仓库的 forge 选择提示词、技能、工具、评审参数、只读资源、评估读取与结束通知；主 Session 的多 forge 提示词与技能；混合部署中的候选与评审编号。

### Modified Capabilities
<!-- openspec/specs 为空：仓库此前没有已归档的能力；GitLab 与多仓库行为由尚未归档的 changes 定义，本 change 的跨连接行为作为新能力声明。 -->

## Impact

- 代码：`src/deployment.ts`、`src/forge/types.ts`、`src/forge/index.ts`、`src/forge/github.ts`、`src/forge/gitlab.ts`（若需）、`src/setup.ts`、`src/app/setup.ts`、`src/infra/commands.ts`、`src/infra/environment.ts`、`src/kv.ts`、`src/app/http.ts`、`src/sources/gitlab.ts`、`src/app/prompts.ts`、`src/app/context.ts`、`src/app/sessions.ts`、`src/app/runtime.ts`、`src/app/resources.ts`、`src/app/assessment.ts`、`src/app/repos.ts`、`src/app/cards.ts`、`src/app/tools/executor.ts`、`src/app/tools/tool.ts`、`src/app/executor` 及 `src/client/*`（连接显示与文案）；Gerrit 相关模块见 `add-gerrit-forge`。
- 数据：`Deployment`/`RepoAccount` 增加可选字段；新增 `KV.gerrit` 族；`SCHEMA_VERSION` 不变；GitHub/GitLab 的 Thread、KV、资源与命令键不变。
- 测试：新增连接解析、setup 变更与环境组合、按 Ticket forge 的 prompt/tool/review/resource/notice、混合部署端到端测试；`tests/github-baseline.spec.ts` 快照保持不变；`tests/gitlab-*.spec.ts` 只允许因 GitLab `personal` 文案与新 fixtures 字段更新。
- 文档：`docs/003`、`docs/006`、`docs/007`、`docs/008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`examples/profile.cordis.patch.yml` 记录多 forge 连接、支持组合与配置；详细清单见 `verification.md`。
- 外部依赖：无新增 npm 依赖；Gerrit 传输与代写由 `add-gerrit-forge` 引入（`node:https`、宿主 git）。

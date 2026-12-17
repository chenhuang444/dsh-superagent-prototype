## Why

现在一次 accept 只创建一个 Ticket、一个执行目录、一个仓库；部署只解析一个仓库或项目（`Deployment.repository`、`Deployment.gitlab.projectId`、Thread 键 `gitlab:mr:<iid>` 都默认唯一仓库）。真实需求却常横跨多个仓库：协议库、服务端和前端，或共享组件与业务仓库，只能靠人拆成多个工单再自行对齐接口、版本与联调。Gerrit 的多 change 协作（同一 topic 下的多个 change）也要求按仓库组织工作、按组结束与汇合汇报。

本 change 把“一个需求 = 多个仓库的工单”做成领域层能力：一个需求组（Group）包含 N 个 Ticket，每个 Ticket 仍只对应一个仓库、一个 worker Session、一个执行目录与一个评审单；只有声明了多个仓库时才建组，单仓库请求保持现有路径完全不变。同时把 GitLab 从单项目扩到多项目，并为后续 Gerrit 接入落地一组预留点。

## What Changes

- **需求组**：一次 accept 声明多个仓库时，原子创建 Group 与每仓库一个 Ticket。主 Ticket 拥有来源 Thread、发 ack、承载最终结果；其余 Ticket 只把来源 Thread 当 context 订阅；组内可声明 `change`（要改并开评审单）与 `context`（只读参考）角色。仅一个仓库时仍是普通单 Ticket，不建组。
- **仓库选择规则**：对 repo-bound 来源（GitLab 的 MR/Issue/CI 等能确定仓库的触发），来源仓库必在仓库列表中且排第一成为主 Ticket（显式未列时以 `context` 前置；已列但不在第一时移到第一并保留声明的 role）；对飞书、飞书项目等非 repo-bound 来源不自动插入任何仓库，声明顺序第一即为主 Ticket。显式声明与缺省规则见 `specs/ticket-groups`、`specs/gitlab-multi-project`。
- **组内通信与共享目录**：新增 `orchestrator_group_message` 工具，worker 可向同组存活 Ticket 发持久化 peer 消息并唤醒对方；每个 Ticket 结束会作为 peer 事件唤醒仍存活的同伴；组共享目录 `DSH_SUPERAGENT_GROUP_DIR` 承载契约、端口与状态文件。
- **组级生命周期**：所有 Ticket 结束组才结束；组内 Ticket 不再逐条发 IM 终止通知与逐条 `ticket_ended`；组结束时主 Session 收到一条唤醒它的 `group_ended` relay（含组、各仓库与 Ticket 卡片），渠道侧在有 MR 合并/关闭时只发一条合并后的终止通知；`orchestrator_reply purpose=result` 对组内 Ticket 仅在组结束后允许，且以组去重，去向为主 Ticket 的来源会话。
- **仓库目录**：GitLab Source 配置新增 companion 仓库列表 `repos`；启动时逐个校验 id、项目路径、重复与账号权限（≥ Developer），解析为运行时仓库目录（`Deployment.repos` / `RepoAccount`）；每个仓库可覆盖 prepare/cleanup；多仓库/组内 Ticket 增加 `DSH_SUPERAGENT_REPO_*` 与 `DSH_SUPERAGENT_GROUP_*` 环境变量。
- **GitLab 多项目**：Thread id/key、Trigger id/meta、KV 游标、Commands、评审单绑定与 CI、只读资源、`gitlab_*` 工具、`orchestrator_eval_read` 的仓库读取都按 Ticket 所属仓库工作；主仓库键与现有行为保持不变。companion 的 Thread 键为 `gitlab:<repoId>:mr:<iid>` 等，主仓库仍为 `gitlab:mr:<iid>`。
- **评估与路由声明仓库**：多仓库部署时候选卡与 `orchestrator_eval` 增加 `repositories`（仅 repo-bound 来源带 `source_repo`）；`orchestrator_route` 与 `orchestrator_eval_decide` 的 accept 可带 `repos`；`orchestrator_eval_read` 可按可选 `repo` 读取仓库文件。
- **面板与卡片**：Ticket 列表行与详情显示仓库/角色标签和“需求组”区段（peer 列表与跳转），标识符区显示 repo/group id；模型可见的 Ticket 卡片按条件增加 `repo_id`/`repo_role`/`group_id`（`primary` 只出现在组卡片与面板详情中）。
- **Gerrit 预留**：不实现 Gerrit forge/Source；落地 `RepoAccount.forge/source`、按仓库实例化的 Forge 接口、组名作为未来 topic（`DSH_SUPERAGENT_GROUP_NAME`）、每仓库 prepare/cleanup、组生命周期与合入唤醒。修订 `add-forge-abstraction-gerrit` 的“单 forge”Non-Goal：多 forge 仍不是本次能力，但多仓库/多连接相关预留点已由本 change 定义。
- **内部 BREAKING**：`Forge` 的 review/read 接口改为按仓库实例化（`ForgeReview.read/claim`、`Forge.readPath`、`Forge.resource.read` 接收仓库），第三方 forge 插件需适配；`Deployment` 增加 `repos`/`RepoAccount`；`AssessmentOutcome`、`Decision`、`Ticket`/`Execution`、`Repositories` 增加组与仓库字段；旧数据缺省按 `main`/`change` 读取，不改 `SCHEMA_VERSION`（仍为 11），新 `group_record` 表在开库时自动建立。

**边界（本次不做）**：Gerrit forge/Source 与多 forge 的 worker 环境/提示词/skill 组合；同一 Source kind 多实例（多台 GitLab/Gerrit）；GitHub companion 仓库；组中途追加仓库工具；跨 forge 原子合入；组级独立面板页面；GitLab 搜索对 companion 短形式 `web!12`/`web#12` 的识别（`!n`/`#n` 只解析主仓库；Issue/MR URL 按仓库目录的项目路径匹配，未知项目不解析）。单仓库（仅 `main`）Ticket 的 id、环境变量、卡片、prompt 快照与结束通知逐字不变；GitHub 部署不提供 companion 配置。`context` 角色的“只读”由宿主拒绝写工具、评审绑定与报告评审参数保证，并要求 worker 不 push；宿主与 worker 同一 OS 用户，进程层不能阻止其直接执行 git 命令，这一点与现有安全边界一致。

## Capabilities

### New Capabilities
- `repo-catalog`: companion 仓库配置、启动校验、解析后的仓库目录，以及仓库级 prepare/cleanup 与多仓库执行环境变量。
- `ticket-groups`: 多仓库需求组的创建与仓库选择、主/companion Ticket 与来源 Thread 归属、`change`/`context` 角色、peer 消息、组共享目录，以及组结束、通知与一次最终结果的规则。
- `gitlab-multi-project`: GitLab 作为多项目来源与评审渠道的行为：按仓库的 Thread/Trigger/KV、轮询、评审单绑定与 CI、只读资源、`gitlab_*` 工具作用域，以及评估/路由的仓库目录。

### Modified Capabilities
<!-- openspec/specs 为空：仓库此前没有已归档的能力；GitLab 已由 add-gitlab-forge 引入但尚未归档，本 change 的 GitLab 行为作为新能力声明。 -->

## Impact

- 代码：`src/core`（model、ports、part、engine、tickets、evals、assignments、replies、memory、errors、reasons）、`src/limits.ts`、`src/deployment.ts`、`src/setup.ts`、`src/infra/commands.ts`、`src/forge/*`、`src/sources/gitlab*.ts`、`src/executor/dsh.ts`、`src/app/*`（assessment、links、tools、runtime、sessions、prompts、execution-environment、cards、resources、notices、views、http/api、settings-history、workspaces）、`src/client/*`。
- 数据：新增 `group_record` 表；`SCHEMA_VERSION` 不变（11）；主仓库 GitLab Thread/KV 键不变，companion 使用 `gitlab:<repoId>:...` 与 `gitlab-repo-*` 键。
- 测试：新增组、仓库目录、多项目 GitLab、面板的测试；扩展 `gitlab-*`、`runtime`、`tools`、`cards`、`assessment`、`model-surface`、`panel-*`；`tests/github-baseline.spec.ts` 快照保持不变。
- 内容与文档：新增 `prompts/forge/gitlab/admission.md`，更新 GitLab 的 `dispatch`/`orchestrator`/`replies` 与 worker 组段；更新 `docs/001`–`007`、`CHANGELOG.md` 与 `skills/dsh-superagent-gitlab`（组与多仓库用法）。新增的模块与测试同步登记在 `docs/007-architecture.md`（`tests/docs.spec.ts` 守门）。
- 外部依赖：沿用现有 `glab` 与 GitLab REST API v4；不引入新的 npm 依赖；不实现 Gerrit。

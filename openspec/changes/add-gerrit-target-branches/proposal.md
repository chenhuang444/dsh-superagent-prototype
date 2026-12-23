## Why

Gerrit 的宿主代写上传目前只把 change 推到仓库默认分支：`gerrit_upload` 固定使用 `repo.defaultBranch`，`prepareGerritWorkspace` 也从默认分支检出新工单分支。真实团队常在特性分支（如 `feat/i18n`）上工作，或一次请求的一组 change 都要落在同一目标分支；同时多个工单/agent 可能同时向该分支提交 change。缺少仓库目标分支配置与单工单覆盖，使这类工作只能改默认分支，或绕开宿主的 prepare/上传/环境/读取。

另外，`findChangeByChangeId` 用 `revisions[].commit` 读取当前补丁集的提交 SHA，而查询只带 `o=CURRENT_REVISION`、不带 `o=CURRENT_COMMIT`，真实 Gerrit 可能不返回该字段，导致 `gerrit_upload` 推送成功后回读校验与绑定失败（记录到的 61288/61229 失败）。该问题必须在目标分支上传时一并修复，否则推到任意分支后的验证与绑定仍不可靠。

本 change 增加 Gerrit 目标分支配置与按工单覆盖，让 prepare、上传、worker 环境、候选仓库与仓库读取都使用解析后的目标分支；上传时刷新持久镜像的目标 ref，并向基于旧目标 tip 的 worker 返回 `target_moved: true`，由 worker 变基后以同一 Change-Id 重新上传；同时修复回读提交 SHA 的读取。

## What Changes

- **目标分支配置与解析**：`GerritAccountsSchema` 增加主项目可选 `targetBranch`；`GerritRepoConfigSchema` 为每个 companion 仓库增加可选 `targetBranch`；解析后的仓库把配置写入 `RepoAccount.targetBranch`。非空值须为合法 git 分支名（`GERRIT_BRANCH_NAME`），空表示未配置。优先级：工单 `execution.targetBranch`（来自受理的显式 `target_branch`）> 仓库 `targetBranch` > 仓库 `defaultBranch`；都为空或未配置时使用默认分支。
- **prepare 基于目标分支**：`prepareGerritWorkspace` 从镜像把工单分支建立在目标分支的 `origin/<target>` 上，并把上游设为 `origin/<target>`；目标分支无法解析、不在镜像或名称不可用时 prepare 以清晰错误失败。非空目录仍保持不动，镜像 `HEAD` 仍指向默认分支。
- **上传指向目标分支**：`gerrit_upload` 仍无参数；宿主按上述优先级解析目标分支，从 Gerrit 现取该分支，校验工单分支在其上恰好有一个非 merge 提交（允许提交基于较旧的目标 tip），推送 `refs/for/<target>%topic=<topic>`，回读校验并绑定。多个工单/agent 可同时向同一目标分支上传，由 Gerrit 的提交顺序与项目的 `REBASE_IF_NECESSARY` 处理无冲突变基；宿主不串行化上传，也不提交或合并 change。
- **回读修复**：`findChangeByChangeId` 保持 `?q=…&o=CURRENT_REVISION&n=10`，从 `current_revision` 读取当前补丁集提交 SHA（回退 `revisions[current_revision].commit`），从 `revisions` 读取补丁集编号，不再依赖 `o=CURRENT_COMMIT`；推送后的校验、上传记录与绑定恢复正常。
- **并发上传、镜像刷新与变基提示**：`gerrit_upload` 现取目标分支后刷新持久镜像的 `refs/heads/<target>`（其他 ref 仍只在 prepare 时更新），使 worker 能 `git fetch origin <target>` 并变基；目标已前进时，结果带可选 `target_moved: true`，worker 据此把提交变基到刷新后的目标，并以同一 Change-Id 再次调用 `gerrit_upload`（新 patchset）。
- **按工单目标分支**：`orchestrator_eval_decide` 与 `orchestrator_route` 的 accept 接受可选 `target_branch`。主 Session 仅在请求者明确指定目标分支（如“提交到 feat/i18n”“基于 feat/i18n”）时填写，否则省略；同一 accept 的每个仓库工单都记录该值（GitLab 仓库不使用）。`Execution.targetBranch` 保存它；worker 环境新增 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`（解析后的目标分支；非 Gerrit 工单为空）。
- **仓库读取与候选上下文**：Gerrit 仓库的文件/目录读取使用配置的 `targetBranch`，否则默认分支；`orchestrator_eval` 的 `repositories[]` 仅在仓库配置了 `targetBranch` 时包含 `target_branch`。
- **面板**：Gerrit Source 卡片为主项目与每个 companion 仓库增加可选“目标分支（可选）/ Target branch (optional)”字段；保存该字段走 setup 并重启 dsh-superagent。
- **文档与提示词**：更新 `docs/003`、`docs/004`、`docs/006`、`docs/007`、`CHANGELOG.md`、`SETUP.md`（适用处）、openspec 规格与验证，以及 Gerrit prompts/skill 的目标分支、并发上传与变基说明。

**边界（本次不做）**：不把 `target_branch` 用作 GitLab 合并请求的目标分支；不由宿主自动变基、解决冲突或提交/合并；不在 setup 时验证目标分支存在（prepare 与上传时检查）；不做 force push、push options、`.gitreview` 或 worker 直接推送；不改一工单一 change、Change-Id 归属、无投票/Submit 的宿主边界；不改默认分支的 `HEAD` 解析规则。

## Capabilities

### New Capabilities
- `gerrit-target-branches`：Gerrit 目标分支的配置与解析、按工单覆盖、prepare/上传/镜像刷新/变基提示、回读修复、环境变量、仓库读取与候选上下文，以及面板与文档要求。

### Modified Capabilities
<!-- openspec/specs 为空：Gerrit、连接模型与多仓库能力均由尚未归档的 changes 定义；本 change 在既有 Gerrit change 之上新增目标分支能力，并修正上传回读。 -->

## Impact

- 代码：`src/deployment.ts`、`src/forge/gerrit.ts`、`src/forge/gerrit-git.ts`、`src/forge/gerrit-upload.ts`、`src/sources/gerrit.ts`、`src/sources/gerrit-read.ts`、`src/sources/kind.ts`、`src/app/execution-environment.ts`、`src/app/repos.ts`、`src/app/assessment.ts`、`src/app/tools/main.ts`、`src/app/tools/gerrit.ts`、`src/app/prompts.ts`、`src/core/model.ts`、`src/core/ports.ts`、`src/executor/dsh.ts`、`src/policy.ts`；Gerrit prompts 与 skill。
- 数据：`Execution` 增加可选 `targetBranch`，`RepoAccount` 增加可选 `targetBranch`；`KV`、SQLite schema 与版本不变；旧配置没有 `targetBranch` 时按默认分支工作，无需迁移。
- 测试：覆盖目标分支解析与优先级、prepare 上游与失败、上传推送 refspec 与 `target_moved`、镜像刷新、回读（`current_revision` 无 `revisions[].commit`）、accept `target_branch` 与执行环境、仓库读取与候选 payload、面板字段；GitHub/GitLab 既有回归保持不变。
- 文档：`docs/003`、`docs/004`、`docs/006`、`docs/007`、`CHANGELOG.md`、`SETUP.md`、本 change 的 `tasks.md` 与 `verification.md`。
- 外部依赖：无新增 npm 依赖；仍用 `node:https` 与宿主 git。

## Context

本 change 的动机见 `proposal.md`。既有基线为 `add-gerrit-forge` 与 `add-forge-connections` 之后的 Gerrit 宿主代写实现（`src/forge/gerrit-*.ts`、`src/sources/gerrit*.ts`、`src/app/tools/gerrit.ts`）：

- `prepareGerritWorkspace` 从镜像 `repo.defaultBranch` 检出新工单分支；`gerrit_upload` 固定使用 `repo.defaultBranch` 作为目标分支。
- `findChangeByChangeId` 用 `revisions[current_revision].commit` 读取当前补丁集提交 SHA，但查询只带 `o=CURRENT_REVISION`；真实 Gerrit 在未带 `o=CURRENT_COMMIT` 时可能不返回 `revisions[].commit`，导致上传推送成功后的回读校验与绑定失败（61288/61229）。
- Gerrit 仓库读取（`readPath`）固定读默认分支；候选 `repositories[]` 只带 `default_branch`；受理没有目标分支字段；worker 环境没有目标分支变量。
- Gerrit 镜像在 `prepareGerritWorkspace` 时整体 fetch，之后不刷新；worker 的本地副本 `origin` 指向该镜像。
- 既有约束：所有 Gerrit 网络写入由宿主完成，worker 无 Gerrit 凭据、不直接 push；一工单在同一仓库最多一个 change；宿主不投票、不 Submit、不 abandon、不 merge；镜像只含分支、不含 LFS/submodule。

## Goals / Non-Goals

**Goals：**

- 主项目与每个 companion 仓库可配置可选的 `targetBranch`；单工单可通过受理的 `target_branch` 覆盖；解析顺序为工单 > 仓库配置 > 默认分支。
- prepare 从目标分支建立工单分支并跟踪 `origin/<target>`；目标分支无法解析或不在镜像时以清晰错误失败。
- `gerrit_upload` 校验、推送、回读与绑定都针对目标分支，推送 `refs/for/<target>%topic=<topic>`；多个工单/agent 可同时向同一分支上传 change。
- 修复回读：提交 SHA 取 `current_revision`，补丁集编号取 `revisions`，检查与绑定在真实 Gerrit 上可靠。
- 上传时刷新镜像目标 ref，并向基于旧目标 tip 的工单返回 `target_moved: true`；worker 可 fetch、rebase 并以同一 Change-Id 重新上传。
- 目标分支对 worker 环境、Gerrit 仓库读取与候选仓库上下文可见；面板可配置，保存重启 setup。
- 文档、提示词、skill、测试与验证覆盖上述行为；现有无 `targetBranch` 配置保持默认分支行为。

**Non-Goals：**

- 不把 `target_branch` 用作 GitLab 合并请求的目标分支，也不改变 GitLab/ GitHub 的既有工作流与快照。
- 不由宿主自动变基、自动解决合并冲突、自动重试上传、force push 或提交/合并 change；冲突与落后由 worker 按提示词处理。
- 不在 setup 时验证目标分支存在或读取目标分支内容（`HEAD` 与默认分支解析不变）；存在性在 prepare 与上传时检查。
- 不做 push options、`.gitreview`、SSH、worker 直接 push 或凭据下放。
- 不改变一工单一 change、Change-Id 归属、topic、投票/Submit 边界、LFS/submodule 与非目标分支镜像快照语义。

## Decisions

### D1. 目标分支配置、校验与解析优先级

`src/deployment.ts`：

```ts
export const GERRIT_BRANCH_NAME = /^(?![-./])(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9._/-]+(?<![-./])$/
export const GerritRepoConfigSchema = z.object({
  id, project, description?,
  targetBranch: z.string().trim().max(200).refine(v => v === '' || GERRIT_BRANCH_NAME.test(v), 'a branch name such as feat/i18n').optional(),
  prepare?, cleanup?,
})
export const GerritAccountsSchema = z.object({
  url, project, credential, ca, identity, trigger,
  targetBranch: z.string().trim().max(200).refine(/* 同上 */).default(''),
  repos: z.array(GerritRepoConfigSchema).max(LIMITS.repos).default([]),
})
export interface RepoAccount { …; targetBranch?: string }
```

- 主项目配置来自 `GerritAccountsSchema.targetBranch`；companion 配置来自 `GerritRepoConfigSchema.targetBranch`。`resolveGerrit` 只在非空时写入 `RepoAccount.targetBranch`（`gerritRepo()`）；空的 `targetBranch` 不写入，读取时回落到 `defaultBranch`。
- 由于 `targetBranch` 是 `GerritAccountsSchema` 的字段，`setupFields('gerrit')`（由 schema keys 派生）把保存 `targetBranch` 视为 setup 字段：保存时先跑 Gerrit 账号检查，成功则重启 dsh-superagent；与现有 `url`/`project`/`credential`/`repos` 行为一致。
- 解析函数在 `src/forge/gerrit-git.ts`：
  - `gerritTargetBranch(repo, explicit?)`：`explicit?.trim() || repo.targetBranch?.trim() || repo.defaultBranch?.trim() || undefined`。
  - `assertGerritTargetBranch(branch, project)`：拒绝缺失、空白/不安全 ref 字符、以 `/` 开头或结尾、`//`、`..`、`.lock` 等不可用分支名，并给出项目名。
- 优先级：`ticket.execution.targetBranch`（受理显式 `target_branch`）> `repo.targetBranch`（配置）> `repo.defaultBranch`（默认分支）。prepare、`gerrit_upload` 与 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` 都调用同一解析函数，所以三处不会分歧。
- 空配置（未设置或空字符串）即默认分支：`RepoAccount.targetBranch` 缺省时旧配置与测试夹具无需迁移。

### D2. prepare 以目标分支为基线

`prepareGerritWorkspace`（`src/forge/gerrit-git.ts`）：

1. 解析并校验目标分支；缺失或名称不可用时立即抛错，该 Ticket 的 prepare 失败（`PrepareFailed`），不启动 worker。
2. 以 `+refs/heads/*:refs/heads/*` 更新 bare 镜像；镜像 `HEAD` 仍指向 `repo.defaultBranch ?? targetBranch`，与默认分支解析保持一致。
3. 校验 `refs/heads/<target>` 存在于镜像；缺失时报出 `The target branch <branch> of <project> is not in the Gerrit mirror`（目标就是默认分支时用 `default branch`），prepare 失败。
4. 工单目录缺失或为空时 clone 镜像；从 `origin/<target>` 创建/重置工单分支（`git checkout -B <workBranch> origin/<target>`），并执行 `git branch --set-upstream-to origin/<target> <workBranch>`，使 worker 的 `git status`/上游跟踪指向目标分支；本地提交身份仍设为 Gerrit 账号与提交邮箱。
5. 目录非空时保持原样（重试保留 worker 提交）；镜像仍按现有规则更新。

限制不变：镜像只 fetch 分支，不拉取 tags/change refs、LFS 或 submodule；目标分支缺失只在 prepare/上传时发现，setup 不额外验证。

### D3. 上传针对解析后的目标分支

`uploadGerritChange` / `pushAndFindChange`（`src/forge/gerrit-upload.ts`）：

- `gerrit_upload` 仍无参数；工具调用宿主 `uploadGerritChange`，并传入持久镜像路径（`gerritMirrorPath`）。
- 目标分支由 `gerritTargetBranch(repo, ticket.execution?.targetBranch)` 解析、`assertGerritTargetBranch` 校验。
- 现取：临时 bare 仓库从 Gerrit fetch `+refs/heads/<target>:refs/heads/target`；校验作用于 `refs/heads/target`。
- `validateCommit` 保持既有形状：工单工作区干净、分支属于工单、作者与提交者邮箱属于 Gerrit 账号、提交为单个非 merge 提交、`target..commit` 恰有一个提交；提交的父提交只需可达目标分支，因此基于较旧目标 tip 的提交仍被接受（由 `target_moved` 提示重新变基）。
- 推送唯一的 refspec：`refs/heads/work:refs/for/<target>%topic=<topic>`（topic 仍为组名或工单短名）；不传其他 push option。
- 回读、校验、记录 `KV.gerrit.upload` 与绑定流程不变；错误信息中的分支名使用目标分支。
- 并发：多个工单/agent 可同时向同一目标分支上传各自的 change；宿主不按目标分支加锁或串行化，也不负责提交顺序。目标分支前进后，新提交基于旧 tip 仍可推送为 change；无冲突时由 Gerrit 项目的 `REBASE_IF_NECESSARY` 在提交时变基，冲突由人/worker 处理。宿主不自动提交、变基或合并。

### D4. 回读修复：`current_revision` 是提交 SHA

问题：Gerrit 查询 `changes/?q=project:<project> change:<Change-Id>&o=CURRENT_REVISION&n=10` 返回 `current_revision`（当前补丁集的提交 SHA）与 `revisions`（各补丁集信息）。`RevisionInfo.commit` 属于 `o=CURRENT_COMMIT` 的可选信息，未请求时可能缺失；原实现从 `revisions[current_revision].commit` 取 SHA，于是 `FoundChange.commit` 为空，上传后的校验（`found.commit !== commit`）失败或无法确认，进而阻断绑定。

修复（`findChangeByChangeId`）：

```ts
const revision = change.current_revision ? change.revisions?.[change.current_revision] : undefined
const patchset = revision?._number ?? change.current_revision_number ?? undefined
const commit = change.current_revision?.trim() || revision?.commit?.trim()
```

- 查询参数保持 `?q=…&o=CURRENT_REVISION&n=10`，不新增 `o=CURRENT_COMMIT`；提交 SHA 直接取 `current_revision`，`revisions` 仅提供补丁集编号；`revisions[].commit` 只作回退。
- `pushAndFindChange` 在推送后仍以该结果验证 change 编号、状态 `NEW`、当前提交 SHA 与 patchset，再写入上传记录；`gerrit_upload` 随后 `claimChange` 绑定。测试夹具将模拟“只有 `current_revision`、`revisions[]` 未带 `commit`”的真实响应。

### D5. 镜像刷新、`target_moved` 与 worker 变基

- 上传现取目标分支后，宿主在临时 bare 中解析 `refs/heads/target` 的 tip，并调用 `refreshGerritMirrorBranch({ mirror, branch: targetBranch, source: bare })`，把持久镜像的 `refs/heads/<target>` 更新为该 tip；该刷新在提交校验与推送之前执行，即使随后校验/推送失败，worker 仍能拿到刷新后的目标。镜像的其他 ref 保持 prepare 时的快照；镜像仍只在 prepare 时整体 fetch。
- `validateCommit` 返回提交的父提交；`pushAndFindChange` 记录 `targetMoved = details.parent !== targetTip`。无论新上传还是 `reused`（提交已在 change 当前补丁集上），只要提交基线落后于现取目标，`PushResult`/`UploadChangeOutput` 都带可选 `target_moved: true`。
- `gerrit_upload` 返回 `{ change_number, url, patchset, reused, target_moved? }`。worker 的 `origin` 指向持久镜像，因此收到 `target_moved: true` 后可 `git fetch origin <target>` 并 rebase 到 `origin/<target>`（保留 Change-Id），再次调用 `gerrit_upload` 上传同一 change 的新 patchset，再报告 ready。
- 提示词、skill 与工具描述均说明：目标分支由宿主决定，worker 不自行选择/切换；多个 change 可指向同一分支，提交前可先 fetch/rebase；收到 `target_moved: true` 必须 rebase 并重传后再报告 ready；若需求与该目标分支冲突，报告 blocked。
- 限制：宿主不会因 `target_moved` 拒绝推送或自动重试；worker 忽略提示时 change 仍可存在，但可能基于旧目标 tip，合入时需要人工/Gerrit 变基或再次上传。`target_moved` 由父提交比较得出，不预测目标分支后续变化。

### D6. 按工单目标分支与受理字段

- `AssessmentSchema`（`src/app/assessment.ts`）增加可选 `target_branch`（非空、≤200 字符，描述说明仅 Gerrit、仅在请求者明确命名时填写、适用于该 accept 的所有仓库）。
- `orchestrator_eval_decide` 经 `assessmentOutcome`（`src/policy.ts`）把 `target_branch` 带入 `AssessmentOutcome` 的 `targetBranch`（也进入 `observe` 模式的 `would_accept.proposal`）；`orchestrator_route` 的 accept 项新增 `target_branch`（`src/app/tools/main.ts`），以 `targetBranch` 传给 `Engine.decide`；`Engine`/`RepoTarget` 等路径保持通用，`ticketExecution`（`src/executor/dsh.ts`）把 `outcome.targetBranch` 写入每个新工单的 `Execution.targetBranch`。
- 一个 accept 跨多个仓库时，每个仓库的工单都记录同一 `targetBranch`；GitLab 仓库不使用它（其 MR 目标分支仍由 GitLab 工具/仓库决定），只有 Gerrit 仓库的 prepare、上传、环境与读取使用。
- 主 Session 的指导（Gerrit `admission.md`、`dispatch.md`，多 forge 的 `runtime/forges` 说明与工具描述）要求：仅当请求者明确命名目标分支（如“提交到 feat/i18n”“基于 feat/i18n”）时填写；否则省略，让仓库配置或默认分支生效；不得根据上下文或偏好替请求者挑分支；`target_branch` 适用于该 accept 的每个仓库。
- `resolveRepos` 与 `tickets` 的组创建路径无需改变仓库选择；`targetBranch` 只是同一次 accept 的附加执行属性，不参与仓库排序或角色判断。
- 非 Gerrit 工单不暴露目标分支变量；`target_branch` 在非 Gerrit 仓库没有效果，文档不宣称 GitLab 支持。

### D7. 环境变量、候选上下文与 Gerrit 仓库读取

- `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`（`src/sources/gerrit.ts` 的 `environment.variables` 与 `values`）：值为解析后的目标分支（工单 `execution.targetBranch` > 仓库 `targetBranch` > 默认分支）；非 Gerrit 工单与无 Gerrit 连接的部署级环境为空。实现上 `environmentOf`/`ticketEnvironment`（`src/app/execution-environment.ts`、`src/sources/kind.ts`）向 Source 环境传递工单的 `targetBranch`，Gerrit Source 用 `gerritTargetBranch(repo, ticket?.targetBranch)` 生成值；`blank` 映射包含该键，保证跨 forge 工单不会泄露 Gerrit 值。
- 候选上下文（`orchestrator_eval` 的 `repositories[]`，`src/app/repos.ts` 的 `repositoriesPayload`）：列表项在原有 `id`/`forge`/`project`/`description?`/`primary`/`default_branch?` 之外，仅当仓库配置了 `RepoAccount.targetBranch` 时增加 `target_branch`；未配置时不出现该键，与既有 GitLab/GitHub 载荷保持一致。`source_repo` 行为不变。
- Gerrit 仓库读取（`src/sources/gerrit-read.ts` 的 `readPath`）：文件内容与 Gitiles 目录列表使用 `repo.targetBranch || repo.defaultBranch || 'master'`；`orchestrator_eval_read` 与 worker/主 Session 读取目标分支上的内容。`readChange`/change 评论/资源不受分支影响。
- 部署级环境（无 Ticket）只有主 forge 的值：Gerrit 为主 forge 时 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` 取主仓库解析值；GitLab 主 + Gerrit 副时部署级 Gerrit 值仍为空（既有过滤规则）。

### D8. 面板、文档与验证

- **面板**：Gerrit Source 卡片在 `project` 后增加主项目 `targetBranch` 文本字段（可选，标签“目标分支（可选）/ Target branch (optional)”）；每个 companion 卡片增加同名可选字段。字段参与 schema 校验（`GERRIT_BRANCH`）与保存时的 setup 检查/重启；提示说明留空用默认分支、多个工单可同分支、受理 `target_branch` 可覆盖。`buildDeployment` 的 `targetBranch` 通过 `resolveGerrit` 进入 `RepoAccount`；面板只显示已保存的配置。
- **文档**：`docs/003`（prepare、`gerrit_upload`、镜像、执行变量）、`docs/004`（Gerrit 提示词的目标分支/变基/`target_branch` 指导）、`docs/006`（卡片字段、setup/execution、并发上传与限制、镜像快照说明、错误表）、`docs/007`（配置解析、forge/上传/环境/读取、模块与测试表）、`CHANGELOG.md`、`SETUP.md` 适用处；openspec `proposal.md`、`design.md`、spec、`tasks.md`、`verification.md`。
- **验证**：见 `verification.md`。覆盖目标分支配置与解析优先级、prepare 目标与上游、上传 refspec/目标分支/`target_moved`/镜像刷新、回读无 `revisions[].commit`、accept `target_branch` 与执行环境、读取/候选载荷、面板字段与提示词。lead 的 `pnpm check`（91 files / 1710 tests）与真实部署的配置保存、worker 环境及只读 Gerrit 字段探针见 `verification.md`；真实 Gerrit 上 worker 的 `gerrit_upload` 推送/回读/绑定、并发提交、`REBASE_IF_NECESSARY` 与 `target_moved` 变基重传仍是未验证边界，需后续部署冒烟。

## Risks / Trade-offs

- **未在 setup 验证目标分支存在**：与 `HEAD` 默认分支解析相比，配置的目标分支在 prepare 才暴露；好处是 setup 不依赖目标分支可读且不阻断项目检查，代价是拼写错误在工单准备时才失败。错误信息会命名项目与分支，文档给出修复指引。
- **目标分支前进与旧基线**：`gerrit_upload` 允许旧基线并返回 `target_moved`，但不自动 rebase/重试；依赖 worker 提示词与 Gerrit `REBASE_IF_NECESSARY`。若 worker 忽略 `target_moved` 而直接 ready，change 可能仍可无冲突提交，或在有冲突时需人工处理；不改变宿主不合并/不 Submit 的边界。
- **镜像部分刷新**：只刷新目标 ref，其他 ref 仍旧；worker 读 `DSH_SUPERAGENT_GERRIT_MIRROR` 的其他分支可能过期，但目标分支在每次上传后可用，文档继续称镜像为“prepare 时快照 + 上传刷新目标 ref”。
- **`target_branch` 仅 Gerrit 生效**：字段在通用 accept schema 中，但 GitLab/GitHub 工单不使用；提示词限定“For a Gerrit accept”，避免主 Session 误用于 GitLab MR 目标。
- **回读回退**：`current_revision` 缺失时仍回退 `revisions[].commit`；若两者都缺失，上传会在校验 change 提交时给出明确错误。查询未加 `o=CURRENT_COMMIT`，保持与真实实例的轻量查询一致。
- **并发上传**：同一仓库同一目标分支的多个 worker 同时上传不会互相阻塞；镜像刷新用进程内锁串行化，临时 bare 互不影响；Gerrit 提交顺序与冲突处理仍由人的提交/Gerrit 配置决定。

## Migration / Compatibility

- 旧设置与旧测试夹具没有 `targetBranch` 时：`RepoAccount.targetBranch` 缺省，`gerritTargetBranch` 返回 `defaultBranch`，prepare/上传/读取/环境与既有行为一致（旧默认分支即目标分支）；无需数据库迁移、schema 变更或 KV 迁移。
- 新字段只是在受理、`Execution`、`RepoAccount` 上增加可选值；GitHub/GitLab 的 prompt、工具、环境变量与候选载荷保持不变（候选 `repositories[]` 仅 Gerrit 配置了 `targetBranch` 时多出键）。
- Gerrit 已有 change 的绑定/记录格式、topic 规则、Change-Id 规则与工具返回字段保持兼容；`gerrit_upload` 返回值仅新增可选 `target_moved`。
- 回滚：忽略配置的 `targetBranch` 与受理的 `target_branch` 即可回到默认分支行为（代码回退后旧字段被忽略）；已有 change 不受影响。

> 状态（2026-12-23 回填；同日更新 lead 集成与部署结果）：配置/解析、prepare、上传与回读修复、镜像刷新与 `target_moved`、受理 `target_branch` 与环境变量、仓库读取与候选载荷、面板字段、提示词/skill、文档与测试已由 lead、prompt-writer 与 docs-writer 在同一工作树落地；lead 于 20:24–20:25 运行 `pnpm check` 通过（`tsc --noEmit`、全量 91 files / 1710 tests、`pnpm build`）。真实部署完成 Gerrit Source 目标分支保存/重启、两个 blocked Gerrit 工单环境变量核对与只读 Gerrit 字段探针（`epoch-student-webapp`，`feat/i18n`），但 worker 的实际 `gerrit_upload` 推送/回读/绑定、prepare 目标分支、并发提交与 `target_moved` 后变基重传尚未执行。`verification.md` 区分已运行检查、测试覆盖与未验证边界。
>
> 任务归属：代码与测试由 lead 实现；Gerrit prompts 与 skill 由 prompt-writer 实现；openspec artifacts 与文档（`docs/003`、`docs/004`、`docs/006`、`docs/007`、`docs/002`、`CHANGELOG.md`、`SETUP.md`）由 docs-writer 完成。

## 0. 设计与规格

- [x] 0.1 编写 `proposal.md`：说明为何需要 Gerrit 目标分支、回读修复与并发上传/变基；列出 What Changes 与边界。
- [x] 0.2 编写 `design.md`：D1 配置与解析优先级、D2 prepare、D3 上传、D4 回读修复、D5 镜像刷新与 `target_moved`、D6 受理 `target_branch`、D7 环境/读取/候选、D8 面板/文档/验证；风险与兼容性。
- [x] 0.3 编写 `specs/gerrit-target-branches/spec.md`：8 组 Requirement 与 Scenario，覆盖配置/解析、prepare、上传与回读、并发与镜像、受理与环境、读取/候选、面板、提示词/文档。
- [x] 0.4 编写 `tasks.md` 与 `verification.md`，明确测试覆盖与未验证边界。

## 1. 目标分支配置与解析（`gerrit-target-branches`）

- [x] 1.1 `src/deployment.ts`：`GERRIT_BRANCH_NAME`、`GerritAccountsSchema.targetBranch`（主项目，空默认）、`GerritRepoConfigSchema.targetBranch`（companion，可选）、`RepoAccount.targetBranch`；非法分支名被 schema 拒绝。
- [x] 1.2 `src/forge/gerrit.ts`：`resolveGerrit` 把主项目与 companion 的非空 `targetBranch` 写入 `RepoAccount.targetBranch`，空值不写入；`setupFields` 纳入 `targetBranch`，保存该字段走 setup 并重启。
- [x] 1.3 `src/forge/gerrit-git.ts`：`gerritTargetBranch`（工单 `execution.targetBranch` > 仓库 `targetBranch` > 默认分支）与 `assertGerritTargetBranch`（缺失/不可用分支名报错）。
- [x] 1.4 测试：`tests/gerrit-setup.spec.ts` 覆盖主项目/companion 目标分支解析、空值省略、非法分支名拒绝与 `setupFields`；`tests/gerrit-upload.spec.ts` 覆盖优先级与目标分支校验。

## 2. prepare 基于目标分支

- [x] 2.1 `prepareGerritWorkspace`：解析并校验目标分支；镜像 fetch 与 `HEAD`（默认分支）保持；校验目标分支在镜像中存在，缺失时以清晰错误失败。
- [x] 2.2 clone 后从 `origin/<target>` 建立工单分支（`checkout -B`），并 `branch --set-upstream-to origin/<target>`；本地提交身份不变；非空目录保持不动。
- [x] 2.3 测试：`tests/gerrit-upload.spec.ts` 覆盖目标分支 prepare（HEAD 指向目标 tip、上游 `origin/feat/i18n`、文件来自目标分支）、缺失目标分支失败与既有准备失败用例。

## 3. 上传、回读修复与绑定

- [x] 3.1 `findChangeByChangeId`：保持 `?q=…&o=CURRENT_REVISION&n=10`；提交 SHA 取 `current_revision`（回退 `revisions[current_revision].commit`）；patchset 取 `revisions[current_revision]._number`（回退 `current_revision_number`）；不请求 `o=CURRENT_COMMIT`。
- [x] 3.2 `uploadGerritChange`/`pushAndFindChange`：按优先级解析目标分支；现取目标；校验单个非 merge 提交（允许旧基线）；推送 `refs/heads/work:refs/for/<target>%topic=<topic>`；回读校验、记录与绑定；`gerrit_upload` 仍无参数并透传结果。
- [x] 3.3 测试：`tests/gerrit-upload.spec.ts` 覆盖配置目标分支上传、工单 `execution.targetBranch` 覆盖、旧基线接受、`revisions[]` 无 `commit` 的回读；既有 `tests/gerrit-tools.spec.ts` 绑定/复用/拒绝回归保持不变。

## 4. 并发上传、镜像刷新与 `target_moved`

- [x] 4.1 `refreshGerritMirrorBranch`：上传现取目标后刷新持久镜像 `refs/heads/<target>`；其他 ref 保持 prepare 快照；镜像更新仍受进程内锁保护。
- [x] 4.2 `pushAndFindChange`：提交父提交不等于现取目标 tip 时返回 `target_moved: true`（含 `reused` 情况）；`gerrit_upload`/`UploadChangeOutput`/`PushResult` 透传该可选字段；宿主不自动 rebase/重试/串行化上传。
- [x] 4.3 `src/app/tools/gerrit.ts`：`gerrit_upload` 传入持久镜像路径，工具描述说明目标分支、并发上传与 `target_moved` 后 fetch/rebase/重传流程。
- [x] 4.4 测试：`tests/gerrit-upload.spec.ts` 覆盖旧基线 `target_moved: true`、镜像目标 ref 刷新为最新 tip、基于当前 tip 时无 `target_moved`。

## 5. 受理 `target_branch` 与 worker 环境

- [x] 5.1 `src/app/assessment.ts`、`src/policy.ts`、`src/core/ports.ts`：评估 accept 接受可选 `target_branch`，输出 `targetBranch`（含 `observe` 模式 `would_accept.proposal`）。
- [x] 5.2 `src/app/tools/main.ts`、`src/executor/dsh.ts`、`src/core/model.ts`：`orchestrator_route` accept 项接受 `target_branch`；`ticketExecution` 把 `outcome.targetBranch` 写入每个工单的 `Execution.targetBranch`（多仓库 accept 的所有工单共享）。
- [x] 5.3 `src/app/execution-environment.ts`、`src/sources/kind.ts`、`src/sources/gerrit.ts`：向 Source 环境传递工单显式 `targetBranch`；Gerrit 环境新增 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`（解析后的目标分支），非 Gerrit 工单为空。
- [x] 5.4 提示词：Gerrit `admission.md`/`dispatch.md`、多 forge `runtime/forges` 说明与工具描述要求仅在请求者明确命名时填写 `target_branch`，否则省略；提示仅 Gerrit 生效且适用于整个 accept。
- [x] 5.5 测试：`tests/policy.spec.ts` 覆盖 `target_branch` 进入 accept/observe proposal；`tests/tools.spec.ts` 覆盖 `orchestrator_route` 将 `target_branch` 写到工单执行、超长值单独拒绝；`tests/gerrit-source.spec.ts` 覆盖环境变量优先级与非 Gerrit 空值。

## 6. 仓库读取与候选上下文

- [x] 6.1 `src/sources/gerrit-read.ts`：`readPath` 使用 `repo.targetBranch || repo.defaultBranch || 'master'` 读取文件内容与 Gitiles 目录。
- [x] 6.2 `src/app/repos.ts`：`repositoriesPayload` 仅在仓库配置 `RepoAccount.targetBranch` 时加入 `target_branch`；未配置的 Gerrit/GitLab/GitHub 仓库载荷不变。
- [x] 6.3 测试：`tests/gerrit-read.spec.ts` 覆盖按目标分支读取文件/目录、未配置时回落默认分支；`tests/mixed-forge.spec.ts` 覆盖候选 `repositories[].target_branch` 仅配置时存在。

## 7. 面板字段

- [x] 7.1 `src/sources/gerrit.ts`：主项目与每个 companion 卡片增加可选 `targetBranch` 字段，标签“目标分支（可选）/ Target branch (optional)”，模式 `GERRIT_BRANCH`，提示说明默认分支、并发上传、`target_branch` 覆盖与保存重启。
- [x] 7.2 `targetBranch` 纳入 Gerrit schema 与 `setupFields`，保存时执行 setup 检查并重启；面板字段由既有 Gerrit Source 卡片与字段测试按 `gerritKind.fields` 渲染覆盖。

## 8. 提示词与 skill

- [x] 8.1 `prompts/forge/gerrit/worker.md`、`work.md`、`cli.md`：说明 `$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`、目标来源、不得自行切换、冲突时 blocked、同分支并发 fetch/rebase、`target_moved: true` 后重传再 ready。
- [x] 8.2 `prompts/forge/gerrit/admission.md`、`dispatch.md` 与 `skills/dsh-superagent-gerrit/SKILL.md`：说明受理 `target_branch` 仅在明确命名时传入、适用整个 accept、仅 Gerrit；skill 同步 worker 变基流程。
- [x] 8.3 测试：`tests/gerrit-prompts.spec.ts` 新增目标分支/变基/`target_branch` 指导断言，并保留无 GitHub/GitLab 工作流用词的检查；`tests/model-surface.spec.ts` 预算记录本次 `target_branch` 字段的增长。

## 9. 文档与变更记录

- [x] 9.1 `docs/003-execution.md`：Gerrit prepare（目标分支与上游）、`gerrit_upload`（目标分支、回读、镜像刷新、`target_moved`、并发上传）、镜像说明、执行变量 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`、Gerrit change/组/合并说明。
- [x] 9.2 `docs/006-deployment.md`：卡片 `targetBranch` 字段、setup/执行、并发上传与限制、镜像快照说明、内部与多代码托管说明、错误表（目标分支错误与 `target_moved`）。
- [x] 9.3 `docs/007-architecture.md`：配置/解析、Forge 表、Gerrit 实现层、上传/回读/镜像、工具、环境、读取/候选、模块表与测试表更新。
- [x] 9.4 `docs/004-prompts.md`、`docs/002-authorization.md`、`docs/005-panel.md`：Gerrit 提示词的目标分支/变基/`target_branch` 指导；受理 `target_branch` 的授权语义与优先级；面板 Sources 字段列表中的目标分支字段。
- [x] 9.5 `CHANGELOG.md` Unreleased（Added / Changed / Fixed）与 `SETUP.md`（Gerrit 目标分支问题、设置字段、默认值、交接说明）更新；扫描 `README.md` 后无需改动。
- [x] 9.6 文档测试与链接检查：`pnpm vitest run tests/docs.spec.ts tests/class-docs.spec.ts` 通过；`git diff --check` 通过。

## 10. 验证与回归

- [x] 10.1 定向测试（2026-12-23，补充记录；结果见 `verification.md`）：`pnpm vitest run` 的 10 个 Gerrit/受理/策略/工具/混合/模型面测试文件（501 tests passed）、`tests/docs.spec.ts` + `tests/class-docs.spec.ts`（7 tests passed）、`tests/panel-source.spec.tsx` + `tests/environment.spec.ts`（52 tests passed）。lead 的 `pnpm check` 全量（91 files / 1710 tests）为权威集成结果，见 10.4。
- [x] 10.2 `openspec validate add-gerrit-target-branches --strict` 通过；`git diff --check` 通过（lead 在 10.4 集成时再次确认）。
- [ ] 10.3 真实 Gerrit 部署冒烟（**部分验证**，见 `verification.md` 第 3、5 节）：**已完成**——Gerrit Source 保存 `webapp.targetBranch = "feat/i18n"`（响应 `saved:true, revision:4, restarting:true`；`GET settings` 回读正确且其他仓库未变）、两个 blocked Gerrit 工单（`48bea0db6e91a48097806479ecec903f`、`baad350b3d4fa7a86e88cbcec34d05d4`）显示 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH = "feat/i18n"`（项目 `epoch-student-webapp`）、只读探针确认 change `61288` 在 `o=CURRENT_REVISION` 下 `current_revision` 存在而 `revisions[].commit` 缺失（`61288` 为 `ABANDONED` on `master`）。**未执行**——worker `gerrit_upload` 真实推送/回读/绑定（两个 blocked 工单等待人工回复/重试）、新工单 prepare 从 `feat/i18n` 建分支、`refs/for/feat/i18n` 推送与 ACL、`target_moved` 后 fetch/rebase/同 Change-Id 新 patchset、并发上传/提交顺序/`REBASE_IF_NECESSARY`、缺失目标分支的真实报错、companion 目标分支保存与回滚。
- [x] 10.4 lead 集成运行 `pnpm check`（2026-12-23 20:24–20:25，晚于 docs 编辑，权威集成检查）：`tsc --noEmit` 通过、全量 **91 files / 1710 tests passed**、`pnpm build` 成功；`openspec validate add-gerrit-target-branches --strict` valid、`git diff --check` 通过。`verification.md` 已按该结果更新。

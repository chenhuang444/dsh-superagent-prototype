# Verification — add-gerrit-target-branches

本文件记录本次 Gerrit 目标分支、上传回读修复与并发上传/变基能力的验证结果、覆盖矩阵与显式未验证边界。**真实 Gerrit 实例已配置，并完成了配置保存/重启、worker 环境核对与只读字段探针；实际的 worker `gerrit_upload` 推送/回读/绑定、prepare 目标分支、并发提交与变基重传尚未执行。**本文件不把模拟测试、只读探针或代码设计当作上传链路已在真实实例验证。

- 编写日期：2026-12-23
- 回填：2026-12-23，lead 完成集成检查（`pnpm check`）与真实部署/只读检查；docs-writer 的定向测试作为补充记录
- 工作树：`dsh-superagent-prototype`，基线 `4d9a2fd`（`docs(deployment): note --no-recurse-submodules for repositories with submodules`）
- 关联 change：`add-gerrit-forge`（Gerrit 宿主代写、镜像、上传、工具与提示词）、`add-forge-connections`（多 forge 连接与仓库目录）
- 契约来源：lead 派发的 `task-2` 契约与同工作树实现（`src/deployment.ts`、`src/forge/gerrit*.ts`、`src/sources/gerrit*.ts`、`src/app/*`、`src/executor/dsh.ts`、`src/core/*`、`prompts/forge/gerrit/**`、`skills/dsh-superagent-gerrit/SKILL.md`、`tests/*`）
- 分工：代码与测试由 lead 实现；Gerrit prompts/skill 由 prompt-writer 实现；openspec artifacts 与文档由 docs-writer 完成；集成与真实部署检查由 lead 执行。

## 1. 已运行检查

### 1.1 lead 集成与部署检查（2026-12-23 20:24–20:25；权威）

| 检查 | 结果 |
| --- | --- |
| `pnpm check`（`tsc --noEmit` + 全量 `pnpm test` + `pnpm build`） | **通过**：`tsc --noEmit` 无错误；全量 **91 files / 1710 tests passed**；`pnpm build` 成功。20:24–20:25 运行，晚于 docs 编辑，作为权威集成结果；与 docs-writer 定向测试不一致时以本行为准 |
| `openspec validate add-gerrit-target-branches --strict` | **通过**：`Change 'add-gerrit-target-branches' is valid` |
| `git diff --check` | **通过**：无空白错误 |
| 服务构建与重启 | **完成**：构建并重启 `superagent` 服务（PID `99702`；日志 `.artifacts/dsh-superagent-superagent-20261223-201814-99286.log`） |
| Gerrit Source 目标分支保存 | **完成**：`PUT /orchestrator/api/settings/source:gerrit` 保存 `webapp.targetBranch = "feat/i18n"`，响应 `saved:true, revision:4, restarting:true`；`GET /orchestrator/api/settings` 显示 `repos[id=webapp].targetBranch = "feat/i18n"`，其他仓库未变 |
| Worker 环境变量 | **完成**：两个 blocked Gerrit 工单（`/orchestrator/api/tickets/48bea0db6e91a48097806479ecec903f`、`/orchestrator/api/tickets/baad350b3d4fa7a86e88cbcec34d05d4`）的 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH = "feat/i18n"`（项目 `epoch-student-webapp`） |
| 只读真实 Gerrit 字段探针 | **完成**：`GET /a/changes/epoch-student-webapp~61288` 在仅 `o=CURRENT_REVISION` 时 `current_revision` 存在、`revisions[].commit` 缺失；加上 `o=CURRENT_COMMIT` 后该字段才出现。61288 状态为 `ABANDONED`，目标分支 `master` |
| 健康状态 | **部分/正常**：Gerrit、Feishu、Meego 与 runtime 健康为 ready；GitLab Source 仍为 `starting`，处于重启后历史 Thread 追赶（约 40 分钟的既有行为），不是错误 |

### 1.2 docs-writer 定向测试（补充记录，均早于 1.1）

| 检查 | 结果 |
| --- | --- |
| `pnpm vitest run tests/docs.spec.ts tests/class-docs.spec.ts` | **通过**：2 files / 7 tests passed（含文档链接、编号、模块表与测试表、类 JSDoc） |
| `pnpm vitest run tests/gerrit-setup.spec.ts tests/gerrit-source.spec.ts tests/gerrit-read.spec.ts tests/gerrit-upload.spec.ts tests/gerrit-tools.spec.ts tests/gerrit-prompts.spec.ts tests/policy.spec.ts tests/tools.spec.ts tests/mixed-forge.spec.ts tests/model-surface.spec.ts` | **通过**：10 files / 501 tests passed（59.92 s，2026-12-23 20:16–20:17） |
| `pnpm vitest run tests/panel-source.spec.tsx tests/environment.spec.ts` | **通过**：2 files / 52 tests passed（2026-12-23 20:18） |
| `openspec validate add-gerrit-target-branches --strict` | **通过**（docs-writer 在 docs 编辑后运行；lead 在 1.1 再次确认） |
| `git diff --check` | **通过**（同上，lead 在 1.1 再次确认） |

docs-writer 未运行 `pnpm typecheck`、`pnpm build` 或全量 `pnpm test` / `pnpm check`；这些由 lead 在 1.1 运行并通过。

## 2. 覆盖矩阵（Requirement → 测试 / 证据）

| Requirement | 覆盖与证据 | 状态 |
| --- | --- | --- |
| 目标分支配置与解析优先级（主项目 `targetBranch`、companion `repos[].targetBranch`、`RepoAccount.targetBranch`、工单覆盖、空=默认、非法名拒绝） | `tests/gerrit-setup.spec.ts`（主项目/companion 解析、空值省略、非法分支名拒绝、`setupFields` 含 `targetBranch`）；`tests/gerrit-upload.spec.ts`（仓库目标分支上传、工单 `execution.targetBranch` 覆盖为 `release/2.0`）；真实部署：管理 API 保存 `webapp.targetBranch = "feat/i18n"`，响应 `saved:true, revision:4, restarting:true`，`GET settings` 回读值正确且其他仓库未变 | 测试通过；主项目配置保存/重启与回读已实测；companion 目标分支保存与非法名拒绝仅由自动化测试覆盖 |
| prepare 基于目标分支：从 `origin/<target>` 建立工单分支、上游 `origin/<target>`、缺失目标分支失败、非空目录保留、镜像 `HEAD` | `tests/gerrit-upload.spec.ts` 新增“prepares the ticket branch from the configured target branch, tracking it, and uploads there”与缺失目标分支断言；既有“prepares the bare mirror…”与“非空目录保留”用例。真实部署中两个 blocked 工单显示目标分支环境值，但未观察到它们在配置后重新执行 prepare | 测试通过；真实 prepare 未执行（blocked 工单等待人工回复/重试） |
| `gerrit_upload`：解析目标分支、现取目标、校验单个非 merge 提交（允许旧基线）、推送 `refs/for/<target>%topic=…`、回读、记录与绑定 | `tests/gerrit-upload.spec.ts`（目标分支上传/覆盖、旧基线接受、push refspec、`current_revision` 回读）；`tests/gerrit-tools.spec.ts`（`gerrit_upload` 绑定/复用/拒绝）；`tests/gerrit-upload.spec.ts` 既有用例（Change-Id、邮箱、脏工作区、多提交/merge、recorded update、reused） | 测试通过；真实 worker `gerrit_upload` 推送/回读/绑定**未执行**（两个 blocked 工单等待人工回复/retry） |
| 回读修复：`current_revision` 取提交 SHA，`revisions` 取 patchset，不依赖 `o=CURRENT_COMMIT`，查询保持 `?q=…&o=CURRENT_REVISION&n=10` | `tests/gerrit-upload.spec.ts` 的 `findChangeByChangeId` 用例与 fake Gerrit 服务：`revisions[].commit` 被移除（只保留 `_number`），`current_revision` 提供 SHA；查询路径断言保持 `o=CURRENT_REVISION&n=10`。**真实只读探针**：change `61288`（`epoch-student-webapp`）在仅 `o=CURRENT_REVISION` 时 `current_revision` 存在、`revisions[].commit` 缺失，加 `o=CURRENT_COMMIT` 后出现，确认线上响应形状与修复目标一致 | 测试通过 + 真实 Gerrit 响应形状只读确认；真实 push 后的回读校验与 `claimChange` 绑定未执行（61288 为 `ABANDONED` on `master`，不是目标分支上的打开 change） |
| 镜像目标 ref 刷新与 `target_moved` | `tests/gerrit-upload.spec.ts`：先 prepare 建镜像，目标分支前进后上传返回 `target_moved: true`，并断言镜像 `refs/heads/main` 已刷新到最新 tip；基于当前 tip 时结果不含 `target_moved` | 测试通过；真实 `target_moved` → rebase → 新 patchset 流程未执行；`reused` 且目标前进的分支由实现路径覆盖，未单独新增用例 |
| 并发上传同一目标分支 | 宿主不按目标分支加锁或串行化，目标分支推进由 `target_moved` 提示 worker 变基；`tests/gerrit-upload.spec.ts` 的旧基线与镜像刷新用例验证单次上传的刷新与信号 | **仅单元/集成覆盖**：无并发时序/压测；真实 Gerrit 提交顺序、`REBASE_IF_NECESSARY` 与并发上传未执行 |
| 受理 `target_branch`：`orchestrator_eval_decide` 与 `orchestrator_route`；写入每个工单 `Execution.targetBranch`；仅显式命名；`observe` 模式 proposal；超长拒绝 | `tests/policy.spec.ts`（`target_branch` 进入 accept 与 `would_accept.proposal`，省略时不带键）；`tests/tools.spec.ts`（`orchestrator_route` accept 将 `target_branch` 写入工单执行；201 字符单独拒绝且不阻断其他项） | 测试通过；真实受理带 `target_branch` 未执行（部署只验证了仓库级 `targetBranch`） |
| Worker 环境 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`：优先级、非 Gerrit 为空、部署级只含主 forge | `tests/gerrit-source.spec.ts`（变量清单、默认分支、仓库目标、工单覆盖、companion 回落、personal 场景）；`tests/mixed-forge.spec.ts`；`tests/environment.spec.ts` 既有变量隔离用例。**真实部署**：两个 blocked 工单显示 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH = "feat/i18n"`（`epoch-student-webapp`），对应已保存的 `webapp.targetBranch` | 测试通过；真实 Gerrit 工单环境值已核对；非 Gerrit 工单为空由测试覆盖 |
| 提示词/skill：目标分支、不得自行切换、冲突 blocked、同分支 fetch/rebase、`target_moved` 重传；主 Session 仅明确命名时传 `target_branch`、适用整个 accept；无 GitHub/GitLab 用词 | `tests/gerrit-prompts.spec.ts` 新增完整目标分支/变基/路由指导断言；`tests/model-surface.spec.ts` 预算与模型可见面检查；`tests/gerrit-prompts.spec.ts` 既有禁用词与覆盖断言 | 测试通过；真实部署 worker 的提示词文本未单独抓取核对 |
| Gerrit 仓库读取使用目标分支；候选 `repositories[]` 仅配置时带 `target_branch` | `tests/gerrit-read.spec.ts`（主仓库 `targetBranch: feat/i18n` 读取文件，未配置的 companion 读默认分支，并断言请求路径）；`tests/mixed-forge.spec.ts`（有/无 `target_branch` 两种仓库） | 测试通过；真实实例读取/评估未执行 |
| 面板字段：主项目与 companion 的“目标分支（可选）/ Target branch (optional)”标签、校验、保存重启 | `tests/panel-source.spec.tsx` 按 `gerritKind.fields` 渲染/断言 Gerrit 字段标签（自动包含 `targetBranch`）；`tests/gerrit-setup.spec.ts` 覆盖 `setupFields` 含 `targetBranch`；`src/sources/gerrit.ts` 字段 hint 说明保存重启；真实部署通过管理 API 保存 `webapp.targetBranch` 并得到 `restarting:true` | 测试通过 + 管理 API 保存/重启已核对；浏览器 Web GUI 的字段布局/交互未人工截图验证；companion 字段保存未实测 |
| 文档与变更记录 | `tests/docs.spec.ts`、`tests/class-docs.spec.ts`、`git diff --check`、`openspec validate --strict`；文档修改清单见第 4 节；lead 在 1.1 再次确认 | 通过 |
| GitHub/GitLab 既有回归 | lead 的 `pnpm check` 全量 **91 files / 1710 tests passed**（含 `tests/github-baseline.spec.ts` 等既有套件）；真实部署中 GitLab Source 重启后处于历史 Thread 追赶（约 40 分钟既有行为），健康为 `starting` 而非错误 | 通过（全量集成）；部署期 GitLab Source 追赶属既有行为，未作为回归失败 |

## 3. 显式未验证边界

- **真实 Gerrit 上传/变基链路仍未验证（live upload path unverified）**：真实 Gerrit 实例（项目 `epoch-student-webapp`）已配置并验证了 Gerrit Source 保存、worker 环境与只读 change 响应；以下尚未执行，不能从只读探针推断为已通过：
  - **prepare 目标分支**：两个 blocked Gerrit 工单仍等待人工回复/重试，未观察到配置后在真实仓库上重新执行 prepare；目标分支 `feat/i18n` 是否在真实项目镜像中存在、从 `origin/feat/i18n` 建分支并设上游，未经真实执行验证；
  - **实际 `gerrit_upload` 推送/回读/绑定**：没有真实 push；61288/61229 类“推送后回读校验与 `claimChange` 绑定成功”仅由单元/集成测试覆盖（模拟 `o=CURRENT_REVISION` 响应），未在真实 Gerrit 上复现验证；
  - **`refs/for/feat/i18n` 推送与 ACL**：目标分支上的 `Push`/`Add Patch Set` 权限未实测；
  - **并发提交与变基**：多个工单/agent 同时向同一目标分支上传、Gerrit 提交顺序、`REBASE_IF_NECESSARY` 自动变基、冲突时的 rebase 均未执行；
  - **`target_moved` 闭环**：真实目标分支前进后返回 `target_moved: true`，worker 在镜像上 `git fetch origin <target>`、rebase 到 `origin/<target>`（保留 Change-Id）、再次 `gerrit_upload` 生成新 patchset 的完整流程未执行；
  - **缺失/拼错目标分支**：真实 prepare/upload 的报错未执行（仅自动化测试覆盖）。
- **只读探针的边界**：确认 `GET /a/changes/epoch-student-webapp~61288` 在仅 `o=CURRENT_REVISION` 时 `current_revision` 存在、`revisions[].commit` 缺失，加 `o=CURRENT_COMMIT` 后出现；61288 为 `ABANDONED`，目标分支 `master`，因此该探针只证明响应字段形状与设计假设一致，不证明目标分支上传、回读校验或绑定成功；其他 change 与 `feat/i18n` 上的 change 未做探针。
- **并发上传测试**：没有同时启动两个上传的并发/竞态测试；宿主不按目标分支加锁与 `refreshGerritMirrorBranch` 的进程内锁是代码设计。镜像刷新与持久化仅由单次上传的自动化测试覆盖，且未在真实实例上验证。
- **`target_moved` 的边界**：以“提交父提交 ≠ 现取目标 tip”判定；若多提交历史、merge 或其它情况仍应由 `validateCommit` 拒绝（既有测试覆盖）。`reused` 且目标前进时返回 `target_moved` 未单独新增测试用例；`current_revision` 缺失、仅 `revisions[].commit` 可用的回退路径未单独测试，真实实例探针显示 `o=CURRENT_REVISION` 下该字段缺失而非存在。
- **`target_branch` 仅 Gerrit 生效**：受理 schema 不因非 Gerrit 仓库拒绝该字段（主 Session 提示与工具描述限定“For a Gerrit accept”）；GitLab MR 目标分支不受影响，未新增“GitLab accept 携带 target_branch”的行为测试。部署中只验证了仓库级 `targetBranch`，未验证受理 `target_branch` 覆盖。
- **面板与真实 GUI**：字段标签与 schema 由 jsdom 测试覆盖，且管理 API 保存 `webapp.targetBranch` 返回 `restarting:true`、`GET settings` 回读正确；浏览器 Web GUI 的字段布局、提示文案与保存交互未人工截图验证。
- **`pnpm check` 与构建**：由 lead 于 2026-12-23 20:24–20:25 运行并通过（`tsc --noEmit`、全量 91 files / 1710 tests、`pnpm build`）；docs-writer 未运行这些命令。该结果晚于 docs 编辑，为权威集成结果。
- **部署环境注意**：重启后 GitLab Source 仍在追赶历史 Thread（约 40 分钟既有行为），健康为 `starting` 而非错误；Gerrit、Feishu、Meego 与 runtime 为 ready。两个 blocked Gerrit 工单等待人工回复/重试，因此部署检查未产生新的上传。部署冒烟与回滚：回滚只需移除 `targetBranch` / 不使用 `target_branch`，代码回退后旧字段被忽略，已有 change 的 Change-Id/topic/绑定记录不受影响。

## 4. 文档与 artifact 清单

- 新增：`openspec/changes/add-gerrit-target-branches/.openspec.yaml`、`proposal.md`、`design.md`、`specs/gerrit-target-branches/spec.md`、`tasks.md`、`verification.md`（本文件）。
- 更新：
  - `docs/003-execution.md`：Gerrit prepare 目标分支/上游、清理重建、`gerrit_upload` 行、镜像说明、执行变量 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`、Gerrit changes / 合并 / 需求组说明。
  - `docs/004-prompts.md`：Gerrit 提示词的目标分支/变基/`target_moved`/`target_branch` 指导、环境变量与多 forge 说明。
  - `docs/006-deployment.md`：Gerrit 字段表与 companion 说明、设置/执行步骤、多代码托管、Host-mediated writes 与限制、镜像快照、setup 检查、错误表（目标分支错误、上传 fetch/push 错误、`target_moved`）。
  - `docs/007-architecture.md`：配置与解析、Forge 表、Gerrit 实现层、工具与评估上下文、模块表、测试表、配置重载。
  - `docs/002-authorization.md`：新增“Choosing a target branch”小节与 `orchestrator_route` accept `target_branch` 说明。
  - `docs/005-panel.md`：Gerrit Source 卡片字段列表加入主项目与 companion 的可选目标分支。
  - `CHANGELOG.md` Unreleased：Added（目标分支配置/受理/环境/读取/面板）、Changed（上传目标分支、镜像刷新、`target_moved`、并发上传/提示词）、Fixed（`current_revision` 回读修复）；并同步旧的 Gerrit 上传条目为“目标分支”。
  - `SETUP.md`：Gerrit 目标分支问题、设置字段、默认值、准备与交接说明。
- 未改：`README.md`（无 Gerrit 具体配置/限制需要更新）；`src/`、`tests/`、`prompts/`、`skills/` 由其他队友修改，docs-writer 未编辑。

## 5. 真实实例检查记录（2026-12-23 部分回填）

| 检查项 | 状态 | 记录与证据 |
| --- | --- | --- |
| 服务构建与重启 | 已完成 | 构建并重启 `superagent`（PID `99702`；日志 `.artifacts/dsh-superagent-superagent-20261223-201814-99286.log`） |
| 主项目目标分支保存与回读 | 已完成 | `PUT /orchestrator/api/settings/source:gerrit` 保存 `webapp.targetBranch = "feat/i18n"`；响应 `saved:true, revision:4, restarting:true`；`GET /orchestrator/api/settings` 显示 `repos[id=webapp].targetBranch = "feat/i18n"`，其他仓库不变 |
| companion 目标分支保存 / 非法分支名拒绝 | 未执行（仅自动化测试） | 真实部署只保存了 `webapp` 的目标分支；schema/解析由 `tests/gerrit-setup.spec.ts` 覆盖 |
| Worker 环境变量 | 已完成（两个 blocked 工单） | 工单 `48bea0db6e91a48097806479ecec903f` 与 `baad350b3d4fa7a86e88cbcec34d05d4` 显示 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH = "feat/i18n"`（项目 `epoch-student-webapp`） |
| 新工单 prepare 基于 `feat/i18n` | 未执行 | blocked 工单等待人工回复/重试；环境值已见，但不能据此认为 prepare 已在真实仓库上以目标分支运行 |
| 只读 Gerrit 字段形状探针 | 已完成 | `GET /a/changes/epoch-student-webapp~61288`：仅 `o=CURRENT_REVISION` 时 `current_revision` 存在、`revisions[].commit` 缺失；加 `o=CURRENT_COMMIT` 后出现；61288 为 `ABANDONED` on `master` |
| `gerrit_upload` 真实推送/回读/绑定 | 未执行 | 两个 blocked 工单尚未上传；61288/61229 修复的真实推送后验证仍待人工回复/重试或新工单触发 |
| `refs/for/feat/i18n` 推送与 ACL | 未执行 | 需真实上传后确认 `Push`/`Add Patch Set` 权限 |
| `target_moved` → fetch/rebase → 新 patchset | 未执行 | 需先有真实目标分支上传与目标前进 |
| 并发上传 / 提交顺序 / `REBASE_IF_NECESSARY` | 未执行 | 需两个真实上传与人工提交 |
| 缺失/拼错目标分支的真实报错 | 未执行 | 仅自动化测试覆盖 |
| 合并/放弃、通知、普通评论/点名、混合部署回归 | 未专门执行 | 61288 只读可见为 `ABANDONED` on `master`；其余既有行为未在本次部署中复测 |
| 健康状态 | 部分/正常 | Gerrit、Feishu、Meego、runtime ready；GitLab Source `starting`（重启后历史 Thread 追赶约 40 分钟，既有行为，非错误） |
| 回滚 | 未执行 | 回滚方案为移除 `targetBranch` / 不使用 `target_branch`，不改数据库；未在本次部署执行 |

**后续执行清单（剩余真实冒烟）**：待两个 blocked 工单收到人工回复/重试或新建 Gerrit 工单后，验证 prepare（HEAD/上游在 `feat/i18n`）、`gerrit_upload` 推送/回读/绑定、`target_moved` 后 worker `git fetch origin feat/i18n` + rebase（保留 Change-Id）+ 再次上传新 patchset、并发上传与 `REBASE_IF_NECESSARY`、ACL 与缺失目标分支报错，并回填本节与第 3 节。

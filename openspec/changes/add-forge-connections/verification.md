# Verification — add-forge-connections

本文件记录本 change 的验证计划、当前已验证的设计事实、实现后的验证矩阵、显式未验证边界与文档清单。**本 change 是设计交付**：截至编写时，连接模型、setup/环境组合与运行时多 forge 的实现正在同一工作树由其他队友并行落地；本文件不声称任何未实际运行的测试结果。

- 编写日期：2026-12-17
- 工作树：`dsh-3e512f53-fe09`（分支 `dsh-3e512f53-fe09`，基线 `13885a9`，含多仓库需求组）
- 关联 change：`add-gerrit-forge`（Gerrit 账号/Source/工具/提示词）；被本 change 取代部分假设的旧 change：`add-forge-abstraction-gerrit`
- 契约来源：`/tmp/gerrit-contract.md` 与同工作树中已落地的连接模型代码（`src/deployment.ts`、`src/forge/index.ts`、`src/app/setup.ts`、`src/infra/environment.ts`、`src/infra/commands.ts`、`src/kv.ts`、`src/forge/gerrit-environment.ts` 等）

## 1. 当前已验证（设计阶段）

| 检查 | 结果 |
| --- | --- |
| `openspec validate add-forge-connections --strict` | 通过：`Change 'add-forge-connections' is valid`（2026-12-17 设计阶段运行，exit 0） |
| `openspec validate add-gerrit-forge --strict` | 通过：`Change 'add-gerrit-forge' is valid`（2026-12-17 设计阶段运行，exit 0） |
| `openspec validate add-forge-abstraction-gerrit --strict` | 通过（加入取代注记后仍 valid） |
| 设计文档与契约一致性 | 人工逐条对照 `/tmp/gerrit-contract.md` 与已落地代码（连接字段/helpers、`resolveDeployment`、`gerritConfigured`、`setupChangedActive`、`forgeEnvironments`、`KV.gerrit`、`gerritEnvironment`、`setup.accounts.connections`）；偏差与取舍记录在 `design.md`（如 Gerrit 显示名统一为 `!<n>`/`<repo>!<n>`、团队默认按 forge / override 归属、GitHub 主 + Gerrit 副的通用解析、仅禁用插件不停用连接、非主 forge 仓库不回退全局 prepare/cleanup） |
| 测试基线 | 契约记录基线为 `13885a9` 上 `pnpm test` 77 files / 1445 tests 通过；**本次设计任务未重新运行**，实现分支有并发改动，需由集成者在干净状态重跑并回填 |

设计阶段未运行 `pnpm typecheck`、`pnpm test`、`pnpm build` 或任何真实环境验证；这些都属于第 3 节的实现后工作。工作树中可见的 Gerrit 相关测试文件（`tests/gerrit-*.spec.ts` 等）与多 forge 接线改动由队友并行落地，本次设计交付未运行它们；不得把“文件存在”当作“测试通过”。

## 2. 验证矩阵（实现完成后运行并回填）

| 需求 / 任务 | 计划验证（测试文件或命令） | 证据与结果 |
| --- | --- | --- |
| 连接模型、helpers、旧记录推导、支持组合 | `tests/deployment.spec.ts`、`tests/mixed-forge.spec.ts`、`tests/setup-mixed.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 仓库目录合并、`gerrit` 主仓库 id、保留 id、跨连接重复 | `tests/setup-mixed.spec.ts`、`tests/mixed-forge.spec.ts`、`tests/gerrit-setup.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| `resolveForge` 主 forge 隔离、`resolveDeployment` 组合、活动 Gerrit 失败 | `tests/deployment.spec.ts`、`tests/setup-mixed.spec.ts`、`tests/gerrit-setup.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| `Setup.changed`/`checkAccounts` 按块检查、启停与空配置 | `tests/setup-mixed.spec.ts`、`tests/settings.spec.ts`、`tests/mixed-forge.spec.ts`（panel restart 提示） | 通过（见第 5 节；全量 91 files / 1627 tests） |
| worker 环境组合、shim 去重、Gerrit-only 失败 shim、混合无重复、verify | `tests/environment.spec.ts`、`tests/commands.spec.ts`；GitHub 基线快照 | 通过（见第 5 节；全量 91 files / 1627 tests） |
| `Commands.gerrit` 按仓库与路径安全、KV.gerrit | `tests/commands.spec.ts`、`tests/gerrit-http.spec.ts`、`tests/store.spec.ts`、`tests/mixed-forge.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 跨连接环境变量过滤 | `tests/environment.spec.ts`、`tests/mixed-forge.spec.ts`、`tests/gerrit-source.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| `reviewOf`/卡片/视图 `change_number` | `tests/cards.spec.ts`、`tests/mixed-forge.spec.ts`、`tests/views.spec.ts`、`tests/tools.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 按 Ticket 的 worker 提示词/skill/工具/评审参数、团队段默认与组段措辞 | `tests/prompts.spec.ts`、`tests/tools.spec.ts`、`tests/model-surface.spec.ts`、`tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 主 Session 多 forge 说明、skill 并集、主 forge skill 覆盖（非主 forge 覆盖按 v1 限制不被接受） | `tests/prompts.spec.ts`、`tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/github-baseline.spec.ts`、`tests/gitlab-prompts.spec.ts`、`tests/gerrit-prompts.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 跨 forge 准备/清理（非主 forge 仓库不回退全局）、Gerrit `prepareBase` 镜像准备 | `tests/mixed-runtime.spec.ts`、`tests/environment.spec.ts`、`tests/gerrit-upload.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 只读资源并集与分派、评估按 `repo.forge` 读取、`sourceRepoOf`/`resolveRepos` | `tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/assessment.spec.ts`、`tests/tools.spec.ts`、`tests/gerrit-read.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 结束通知按仓库 forge、跨 forge 组通知合并与一次结果 | `tests/mixed-runtime.spec.ts`、`tests/runtime.spec.ts`、`tests/outbox.spec.ts`、`tests/gerrit-change.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 状态接口与部署面板连接/身份 | `tests/http.spec.ts`、`tests/panel-deployment.spec.tsx`、`tests/locales.spec.ts`、`tests/mixed-forge.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 单 forge 回归 | `tests/github-baseline.spec.ts`；`tests/gitlab-*.spec.ts`；`tests/gerrit-*.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 类型/测试/构建/校验 | `pnpm typecheck`、`pnpm test`、`pnpm build`、`openspec validate add-forge-connections --strict`、`openspec validate add-gerrit-forge --strict`、`git diff --check` | 通过（见第 5 节；全量 91 files / 1627 tests） |
| 模拟混合部署端到端 | fake DSH host + fake Gerrit transport/临时 git：`tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/setup-mixed.spec.ts` | 通过（见第 5 节；全量 91 files / 1627 tests） |

## 3. 显式未验证边界（2026-12-17 回填）

- **已实测通过**：`pnpm typecheck`、`pnpm test`（最终 91 files / 1627 tests）、`pnpm build`、`pnpm check`（lead 集成运行）与定向 Gerrit/混合/GitLab/文档测试已通过（见第 5 节）；以下为仍未验证或需注意的边界。
- **真实环境未验证（unverified real environment）**：没有可用的真实 GitLab + Gerrit 混合实例或真实 Gerrit 3.10 服务器；模拟测试（fake HTTP/git、临时裸仓库、fake DSH host）不能替代真实环境。真实实例上需人工冒烟：setup、仓库目录、worker 环境（`glab`/`gh`/git credential/no Gerrit credential）、混合候选与路由、跨 forge 组、结束通知；步骤见 `docs/006-deployment.md` 与 `add-gerrit-forge/verification.md` 第 4 节。
- **GitHub 基线与 GitLab 回归**：`pnpm test` 通过且 `tests/__snapshots__/github-baseline.spec.ts.snap` 未被修改；GitLab dedicated 行为不变；GitLab `personal` 的 `[superagent]` 前缀与署名按 `add-gerrit-forge` 更新，相关断言更新属预期且测试通过；Meego 测试通过。
- **GitHub 主 + Gerrit 副**：机制上会组合，但不在 v1 的文档、验收与测试承诺内；未做专属测试与人工冒烟，不应宣称支持（`docs/006` 已列“Not a supported combination”）。
- **Gerrit 主 + GitLab 副**：明确不支持；`docs/006` 已说明，测试覆盖 `notForge` 与不组合。
- **团队段默认与 override**：`teamSection` 让未编辑的团队段跟随 Session 的 forge，编辑后的文本共享；`builtIn` 按主 forge 或 `base` 匹配决定 override 是否适用于该 forge；`mixed-forge` 测试覆盖团队段/override。**非主 forge 的 `skill/<forge>` 覆盖是 v1 已知限制**：`builtInPart`/`validate`/`save`/`defaults` 按主 forge 的 `builtInParts()` 判定，docs/007 记录混合部署中非主 forge skill 覆盖不被接受/显示，主 Session 仍从各 forge 内置文本注册全部启用 forge 的 skill；单一 Gerrit 可覆盖 `skill/gerrit`。混合部署的 `runtime/forges` 说明与 Gerrit skill 组合质量建议人工通读。
- **Gerrit change 显示名**：已统一为 `!<n>`/`<repo>!<n>`（`changeEndNotices`/`changeName`、工具拒绝、渠道链接、prompt/skill、docs/006、CHANGELOG）；`find` 输入仍接受 `12345`/`#12345`（搜索语法）；`docs/007` 中的 `#n` 是搜索语法说明。
- **仅禁用插件不等于停用连接**：`resolveDeployment` 只按 Gerrit Source 的启用与已命名配置决定活动连接；把 `dsh-superagent-gerrit` 插件设为 disabled 不会移除已配置的 Gerrit 连接（仍组合环境/仓库，但无 Source 轮询）。回滚/停用须通过设置禁用 Gerrit Source 或清空配置（docs/006 已说明）；活动连接而插件未注册的 `runtime` 健康提示未验证。
- **跨 forge 的 prepare/cleanup**：实现中非主 forge 仓库只运行自己的 `prepare`/`cleanup`（不回退全局），Gerrit 先由 `prepareBase` 从镜像建工作区；`tests/mixed-runtime.spec.ts` 覆盖“只跑仓库自己的 prepare/cleanup、不跑主 forge 全局命令”，`tests/gerrit-upload.spec.ts` 覆盖宿主镜像/工作区准备与失败；真实仓库的 prepare 示例未验证。
- **面板与真实 GUI**：连接列表、身份标注、变量声明、多 forge 说明与 Gerrit 字段在真实 Web GUI 中的显示/截图未验证；由 `tests/panel-*.spec.tsx`、`tests/mixed-forge.spec.ts`（panel restart 提示）等结构测试覆盖；`docs/005` 已更新。
- **跨连接仓库 id 迁移**：已有 GitLab companion id 为 `gerrit` 的部署启用 Gerrit 时必须先改 id；`docs/006` 给出改法（改 `repos` 配置或移除重加），未在真实配置上验证。
- **已解决（集成期）**：① 轮询参数：已把 `pollSeconds`/`failuresBeforeError` 从 `GerritAccountsSchema` 移到 `GerritConfigSchema`，`ACCOUNT_FIELDS.gerrit`/`setupChanged` 不再把它们当 setup 字段，保存即生效、不重启，与 `docs/006` 一致。② 混合部署团队段：`docs/006` 表格已改为“未编辑跟随各 forge 默认、编辑后共享”，与 `teamSection` 实现及同页第 6 条一致。
- **环境变量**：`environmentOf` 对 `FORGE_KINDS` 统一过滤（有 Ticket 仅匹配 forge；无 Ticket 仅主 forge 变量）；`docs/006` 的“部署级环境只带主 forge 的值”与实现一致；`mixed-forge` 测试覆盖 GitLab/Gerrit Ticket 与无 Ticket；单一 Gerrit 部署级环境有 Gerrit 值。
- **跨连接 JSON/资源**：`resourcesOf`/`readResource` 仅服务活动 forge；worker 语法列自己的 forge（路由可读其他活动 forge 原始记录）；`mixed-forge`/`mixed-runtime` 覆盖；真实跨 forge 组未验证。
- **发布/合并顺序**：宿主不自动协调跨 forge 顺序；同 Gerrit 实例 `submitWholeTopic` 仅文档说明；真实混合实例未验证。
- **并发/性能**：混合部署的 setup 多次探测、环境组合与轮询总量未做性能评测；Gerrit 侧轮询/失败阈值见 `add-gerrit-forge`。
- **`pnpm check` 由 lead 集成运行**：`pnpm check` exit 0（typecheck clean、91 files / 1627 tests passed、59.80 s、build 成功）；本任务另外分别运行过 `pnpm typecheck`、`pnpm test`（91 files / 1627 tests，49.93 s）与 `pnpm build`（见第 5 节）。真实 UI 截图未做。

## 4. 文档清单（后续与 lead/docs 一起落地）

> 本 change 不修改 `docs/*.md`；以下是实现确定后需要更新/新增的文档与检查项。Gerrit 专属章节（账号、ACL、触发、工具、镜像、限制等）见 `add-gerrit-forge/verification.md` 的文档清单，两份清单合并执行。**2026-12-17 回填：** docs 队友已更新 `docs/001`–`008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`examples/profile.cordis.patch.yml` 与 `package.json` 描述；`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 通过（见第 5 节）。下列条目保留作核对清单；第 3 节的两处文案差异已在集成期解决。

| 文件 | 需要更新/新增的内容 |
| --- | --- |
| `docs/001-domain.md` | 术语表可补 `Connection`（连接）与多 forge 关系；不改变已有概念含义 |
| `docs/002-authorization.md` | 候选/路由的 `repositories[].forge` 与 `source_repo`；Gerrit 来源仓库第一规则；跨 forge 组的角色与人工合入顺序；按仓库选择评审参数与只读边界（与 `add-gerrit-forge` 的 Gerrit 接收表章节衔接） |
| `docs/003-execution.md` | 按 Ticket 仓库 forge 选择提示词/skill/工具/评审参数/结束通知；跨 forge 组与人工合入顺序；worker 环境组合（多环境 shim/git 配置/hooks/verify）；跨连接环境变量过滤；只读资源（主 Session 并集、worker 语法按 Ticket forge、路由按启用 forge 分派）；`change_number` 卡片；非主 forge 仓库只跑自己的 prepare/cleanup、Gerrit 由宿主 `prepareBase` 从镜像准备；`DSH_SUPERAGENT_GERRIT_*` 与 Gerrit 无凭据（与 `add-gerrit-forge` 合并写） |
| `docs/004-prompts.md` | 主 Session 主 forge 文本 + `runtime/forges` 多代码托管说明 + 全部活动 forge skill；worker 按 Ticket forge 的运行时文本、team 默认与 skill；team 段未编辑跟随 Session forge、编辑后共享；override 归属（主 forge 或 `base` 匹配）与活动 forge skill 覆盖；prompt defaults/preview 行为 |
| `docs/005-panel.md` | 部署页活动连接列表、主连接标注、身份；GitLab/Gerrit 卡片同时出现；仓库/forge 标签与候选；变量声明；多 forge 说明的可视范围（如有）；变更历史/文案 |
| `docs/006-deployment.md` | “一个部署一个代码托管”改写为多连接模型；`forge` 取值与支持组合（GitHub 单、GitLab 单、Gerrit 单、GitLab 主 + Gerrit 副；GitHub 主 + Gerrit 非承诺；Gerrit 主 + GitLab 不支持）；混合部署 profile（保留 `dsh-superagent-gitlab`、启用 `dsh-superagent-gerrit`）；设置与重启规则（Gerrit 已命名字段/启停触发检查；仅禁用插件不会停用连接，回滚须禁用 Gerrit Source 或清空配置）；仓库 id/`gerrit` 冲突迁移；worker 环境与无 Gerrit 凭据；跨 forge 仓库只跑自己的 prepare/cleanup 与 Gerrit 宿主镜像准备；Gerrit 账号/ACL/镜像/上传/限制（与 `add-gerrit-forge` 合并）；回滚；troubleshooting（setup 错误、`notForge`、活动 Gerrit 失败、插件未启用）；/c/ 与 `#n` 搜索边界 |
| `docs/007-architecture.md` | Forges 一节改写连接模型（`Deployment.forges/connections/gerrit`、`ForgeConnection`、helpers、`resolveForge`/`resolveDeployment`/`resolveSourceAccounts`）；仓库目录与 `connection`；环境组合 `forgeEnvironments`；按 Ticket forge 的 `ticketForge`/`forgeOfRepo`、`Prompts.compose`/`teamSection`/`multiForgeNote`、`Sessions`、`ExecutorTools`、`Resources`、`Assessment`、结束通知与 prepare/cleanup；Gerrit 列加入 Forge 表（与 `add-gerrit-forge` 合并）；Gerrit reservation 一节更新为已实现与剩余限制；Modules 表加入 Gerrit 新模块（`src/forge/gerrit-*.ts`、`src/sources/gerrit-*.ts`、`src/app/tools/gerrit.ts` 等）；Tests 表加入 `tests/gerrit-*.spec.ts` 与新增连接/混合测试；Persistence 表加入 `KV.gerrit`；Model-facing interfaces 更新工具/资源/卡片/多 forge 说明 |
| `docs/008-cookbook.md` | “Add a forge”改写：连接模型与支持组合、活动 forge 集合、仓库目录/connection、setup 组合与按块检查、环境组合（含“无凭据 forge”）、按 Ticket forge 的 prompt/skill/tools/review/resources/end notices、团队段默认与 override 归属、跨 forge prepare/cleanup（非主 forge 不回退全局；Gerrit `prepareBase`）、Source 环境值按 forge 过滤、`runtime/forges` 多 forge 说明；GitLab 与 Gerrit 作为示例；“Add a Source”的 `environment` 步骤补充按 Ticket 仓库 forge 过滤 |
| `README.md`、`SETUP.md`、`package.json` 描述 | 从“GitHub 或 GitLab（+ companion）”扩展为含 Gerrit 与多 forge 连接的说明；混合部署与单一 Gerrit 的快速步骤/链接；限制与支持组合；`package.json` 描述与 `forge` 取值说明（若随文档更新） |
| `examples/profile.cordis.patch.yml` | `forge` 注释补 `gerrit`；新增/注释混合部署示例（`forge: gitlab`，启用 `dsh-superagent-gitlab` 与 `dsh-superagent-gerrit`，禁用 `dsh-superagent-github`）与单一 Gerrit 示例（`forge: gerrit`）；提示 Gerrit Source 需配置服务账号/凭据/项目 |
| `CHANGELOG.md` | Unreleased：多 forge 连接与按 Ticket forge、`RepoAccount.connection`、worker 环境组合、多 forge 主 Session 说明；Gerrit 的账号/触发/宿主代写/工具/prompt（与 `add-gerrit-forge` 合并）；GitLab `personal` 前缀/署名变更；内部 BREAKING（`Forge.resolve`、`Deployment` 可选字段、prompt/session/tools/resources 接线、Source 环境过滤）；Non-Goals/限制（GitHub+Gerrit、Gerrit 主 + GitLab、同 forge 多连接、LFS/submodule、跨 forge 自动合入） |
| 文档测试 | 更新后运行 `pnpm vitest run tests/docs.spec.ts tests/class-docs.spec.ts`；确认新模块/测试都登记、链接可解析、`docs/007` 的模块/测试/持久化表完整；必要时更新 `docs/006` 的 setup 错误与变量表 |

> 实现者注意：`tests/docs.spec.ts` 会检查 `docs/007` 列出的模块/测试与实际 `src/`、`tests/` 一致；新增 Gerrit 文件、`tests/gerrit-*.spec.ts` 与 `tests/mixed-*.spec.ts`/`tests/setup-mixed.spec.ts` 必须同步登记（本次已登记并通过 docs 测试）。文档更新完成前 `tests/docs.spec.ts` 可能失败，属预期；不得以删除测试方式通过。

## 5. 运行时结果（2026-12-17 回填，实测）

环境：工作树 `dsh-3e512f53-fe09`（分支 `dsh-3e512f53-fe09`，基线 `13885a9` + 未提交改动）；`vitest` 4.1.8，`vitest.config.ts` 的 `testTimeout`/`hookTimeout` 为 30 s；所有命令由本工作树运行。**真实环境未验证（unverified real environment）**，见第 3 节。

| 检查 | 实际输出/结果 |
| --- | --- |
| `pnpm typecheck`（`tsc --noEmit`） | **exit 0**，无类型错误（2026-12-17 约 19:46 运行） |
| `pnpm test`（`vitest run`） | **91 test files / 1627 tests passed**，exit 0。本任务最后一次运行：49.93 s（start 19:51:36）；lead 最终集成 `pnpm check`：59.80 s，exit 0（测试数同为 91 / 1627）。含 `tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/setup-mixed.spec.ts`、`tests/environment.spec.ts`、11 个 `tests/gerrit-*.spec.ts`、GitLab 全部测试、`tests/docs.spec.ts`、`tests/class-docs.spec.ts`、`tests/github-baseline.spec.ts`；`tests/__snapshots__/github-baseline.spec.ts.snap` 未被修改 |
| 定向 Gerrit + 混合 + GitLab + 文档 | `pnpm vitest run tests/gerrit-*.spec.ts tests/mixed-forge.spec.ts tests/mixed-runtime.spec.ts tests/setup-mixed.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts tests/github-baseline.spec.ts tests/gitlab-{identity,tools,mr,setup,prompts,source,channel,read,trigger}.spec.ts` → **26 files / 294 tests passed**，exit 0，109.55 s（start 19:48:01） |
| 定向环境/工具/混合 | `tests/environment.spec.ts tests/gerrit-tools.spec.ts tests/mixed-forge.spec.ts tests/mixed-runtime.spec.ts tests/setup-mixed.spec.ts` → **5 files / 61 tests passed**，exit 0，65.96 s（start 19:45:18）；其中 `tests/environment.spec.ts` 29 tests（含混合环境与 GitLab personal 前缀/页脚） |
| `pnpm build`（`tsdown`） | **exit 0**；ESM **22 files，total 1.21 MB**（`lib/gerrit-watch.js` 32.93 kB、`lib/index.js` ~603 KB 等）；`lib/client.js` 434.18 kB（434,179 bytes）；`package.json` 仅新增 `./gerrit-watch` 导出与 description 更新，**无新增外部依赖** |
| `openspec validate add-forge-connections --strict` | `Change 'add-forge-connections' is valid`（exit 0） |
| `openspec validate add-gerrit-forge --strict` | `Change 'add-gerrit-forge' is valid`（exit 0） |
| `openspec validate add-forge-abstraction-gerrit --strict` | `Change 'add-forge-abstraction-gerrit' is valid`（exit 0） |
| `git diff --check` | exit 0，无输出；另对新 openspec 目录 grep 行尾空白，无命中（新文件未跟踪） |
| `pnpm check` | lead 最终集成运行：**exit 0**（typecheck clean；91 files / 1627 tests passed，59.80 s；build 成功）；本任务也分别运行过 typecheck / test / build（同上） |
| 稳定性修正（集成期） | `vitest.config.ts` 全局 `testTimeout`/`hookTimeout` 30 s；environment shim 内层 exec 超时 60 s（解决并行负载下唯一一次全量超时 flake）；`gerrit-git.ts` 克隆失败时清理半成品 clone；测试夹具对齐（`testMixedGerritDeployment` 用 `web` + `acme/gerrit-app`，`testMixedDeployment` 保持 `infra`）；最终全量与定向测试均稳定通过 |
| 真实环境冒烟 | **未执行（unverified real environment）**；见第 3 节与 `add-gerrit-forge/verification.md` 第 4 节 |

**模拟混合部署端到端/重点覆盖（测试证据，不是真实实例）：**

- `tests/mixed-forge.spec.ts`：按 Ticket/仓库选择 forge、`ticketForge`/`sourceRepoOf`、候选 `repositories` 与 `primary`、评估读取 Gerrit 仓库、主 Session 主提示词+全部活动 forge skill+`runtime/forges` 说明、worker 按仓库 forge（提示词/skill/工具/review key/资源语法）、团队段默认与 override 归属、资源并集与分派、`orchestrator_report` 仅按仓库 forge、worker 只读自己 forge 原始记录而主 Session 读两者、环境变量按 forge 过滤（含无 Ticket 仅主 forge）、组段按 forge 措辞、panel restart 提示、`change_number` 卡片与各 forge Thread 形状。
- `tests/mixed-runtime.spec.ts`：混合部署启动（GitLab 主 + Gerrit 副）、主 Session 提示词/skill/读取语法、worker 按仓库 forge 的提示词/skill/工具/report key/读取范围、非主 forge 仓库只跑自己的 prepare/cleanup、单 Ticket 与组结束通知按仓库 forge。
- `tests/setup-mixed.spec.ts`：GitLab 主 + Gerrit 副组合解析为一个仓库目录、按块检查 Gerrit Source、已命名 Gerrit 配置参与 setup-read 而禁用/空白不参与。
- `tests/environment.spec.ts`：混合环境 shim/git 配置/hooks 组合（GitLab 的 `glab`/`gh`、GitLab personal 凭据与 pre-push、Gerrit 无凭据/无 hooks/无 `gh` 重复、Gerrit 单 forge `gh`/`glab` 失败 shim）、GitLab personal `[superagent]` 前缀/页脚。
- 连接/目录/解析：`tests/deployment.spec.ts`、`tests/setup-mixed.spec.ts`、`tests/gerrit-setup.spec.ts`；GitHub/GitLab 单 forge 回归：`tests/github-baseline.spec.ts`、`tests/gitlab-*.spec.ts` 全部通过。
- 文档：`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 通过；`docs/001`–`008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`examples/profile.cordis.patch.yml` 已更新。
- 已知偏差/未验证项：见第 3 节（真实环境、GitHub 主 + Gerrit 副、非主 forge skill 覆盖限制、插件未注册健康提示、跨连接仓库 id 迁移、面板 GUI 截图、性能等）。
8. 任何与 `design.md`/spec 不一致的实现偏差及处理结论。

> 状态（2026-12-17 回填）：本清单对应 `add-forge-connections` 的设计与计划。设计文档（第 0 节）与实现任务（第 2–6 节）已由 lead、runtime-mixed、gerrit-core、gerrit-tools、panel、docs 在同一工作树落地，并由 `pnpm typecheck`、`pnpm test`（91 files / 1627 tests passed）、`pnpm build`、定向 Gerrit/混合/GitLab/文档测试与 `openspec validate --strict` 实测通过（见 `verification.md` 第 5 节）。**未勾选项**：1.1（改动前基线未在本工作树单独留存；基线来自契约记录）。真实 GitLab + Gerrit 环境未验证（unverified real environment），见 `verification.md` 第 3 节；集成期已修复 `docs/006` 轮询参数重启文案差异（轮询字段移出 setup schema）与混合团队段文案。

## 0. 设计文档（本次）

- [x] 0.1 编写 `proposal.md`：说明为何在一个部署中同时接主 forge 与可选 Gerrit 连接、支持范围与非目标、能力拆分与影响面。
- [x] 0.2 编写 `design.md`：连接模型（D1）、仓库目录与 id（D2）、组合解析与 setup（D3）、worker 环境组合（D4）、按 Ticket 选择 forge 与多 forge 提示词（D5–D6）、兼容与回滚（D7），以及备选与风险。
- [x] 0.3 编写 `specs/forge-connections/spec.md` 与 `specs/per-ticket-forge/spec.md`：覆盖连接、目录、解析、setup、环境、命令/KV、状态接口、按 Ticket forge、主 Session 多 forge、评估/资源、卡片/结束通知、跨 forge 组与兼容。
- [x] 0.4 编写 `tasks.md` 与 `verification.md`（初始验证计划、显式未验证边界与文档清单）。
- [x] 0.5 与 lead / runtime-mixed / gerrit-core / gerrit-tools / gerrit-prompts 核对落地接口名与行为差异（`Setup.forgeFor` 是否存在、多 forge 说明与团队段/override 的最终行为、非主 forge 的 `skill/<forge>` override 校验、resources 语法与路由、`orchestrator_report` 按 Ticket 取 forge、Gerrit 显示名统一、非主 forge prepare/cleanup、仅禁用插件不停用连接），把偏差回填 `design.md` 与 `verification.md`。

## 1. 回归基线与测试守卫

- [ ] 1.1 记录改动前基线（**未做**：改动前未在本工作树单独运行 `pnpm check`；契约记录基线 77 files / 1445 tests，改动后实测见 `verification.md` 第 5 节）：在集成前运行 `pnpm typecheck`、`pnpm test`、`pnpm build` 并保存输出；确认 `tests/github-baseline.spec.ts` 快照通过并在改动后不变。验证：基线记录在 `verification.md`；GitHub 快照文件无改动。
- [x] 1.2 新增连接层测试（如 `tests/forge-connections.spec.ts` 或扩展 `tests/deployment.spec.ts` / `tests/forge-index.spec.ts`）：`activeForges`/`connectionsOf`/`accountOf`/`connectionOf`/`gerritOf` 的新旧记录、仓库合并顺序、跨连接重复 id、保留 id、支持组合、`resolveForge` 主 forge 隔离、`resolveDeployment` 组合与失败。验证：目标测试全绿；不改变现有 GitHub 断言。
- [x] 1.3 新增/扩展 setup 与环境测试：`Setup.changed` 对 Gerrit 命名/启用/禁用、空配置、无关 Source 的判定；`checkAccounts` 只解析被编辑 Source；`writeEnvironment`/`verifyEnvironment` 多环境组合、shim 去重、hooks/gitConfig 拼接、Gerrit-only 失败 shim、混合部署无重复 `gh`/`glab`。验证：`tests/deployment.spec.ts`、`tests/environment.spec.ts`、`tests/settings.spec.ts` 与新增测试通过；GitHub 环境快照不变。
- [x] 1.4 新增/扩展按 Ticket forge 的运行时测试：worker 提示词/skill/工具/评审参数与认领、主 Session 多 forge 说明与 skill 并集、只读资源并集与分派、`assessment.readPath`、`sourceRepoOf`、`reviewOf`、卡片、跨 forge 组与结束通知合并。验证：`tests/prompts.spec.ts`、`tests/model-surface.spec.ts`、`tests/tools.spec.ts`、`tests/cards.spec.ts`、`tests/resources.spec.ts`、`tests/assessment.spec.ts`、`tests/runtime.spec.ts`、`tests/review.spec.ts` 或新增测试通过。
- [x] 1.5 混合部署模拟端到端（fake DSH host + fake Gerrit HTTP/transport + fake git，或与 `add-gerrit-forge` 的夹具共用）：GitLab 主 + Gerrit 副的 setup、仓库目录、环境变量、GitLab Ticket 与 Gerrit Ticket 的提示词/工具、跨 forge 组、结束通知与一次结果。验证：新增端到端测试通过；真实环境边界记入 `verification.md`。

## 2. 连接模型与仓库目录（D1–D2）

- [x] 2.1 `src/deployment.ts`：`FORGE_KINDS` 含 `gerrit`；`Deployment.forges/connections/gerrit`、`ForgeConnection`、`RepoAccount.connection`；`activeForges`/`connectionsOf`/`accountOf`/`connectionOf`/`gerritOf` 与旧记录推导；`resolveGitlab`/`resolveDeployment`（GitHub resolver）写入 `forges`、`connections` 与仓库 `connection`；Gerrit 的 `GerritAccountsSchema`/`GerritAccount`/`resolveGerrit` 由 `add-gerrit-forge` 提供并在本模块汇总。验证：类型检查；旧夹具不需全量改写；`tests/deployment.spec.ts` 与新测试覆盖。
- [x] 2.2 `src/forge/types.ts` 与 `src/forge/index.ts`：`Forge.resolve` 增加 `primary?: boolean`；`resolveDeployment` 组合主 forge 与额外 Gerrit；`gerritConfigured`；`resolveSourceAccounts`；合并 `repos`/`connections`/`forges` 并校验跨连接仓库 id 唯一；`resolveForge` 保持主 forge。验证：`tests/deployment.spec.ts`、`tests/gerrit-setup.spec.ts`（`add-gerrit-forge`）与新增连接测试通过。
- [x] 2.3 仓库 id 规则与文档：混合部署的 `main`/`gerrit` 主仓库 id、Gerrit companion 保留 `main`/`gerrit`/`changes`、跨连接重复与旧 GitLab companion `gerrit` 冲突的处理；候选 `repositories[]` 的 `primary` 语义与 `source_repo`。验证：setup 错误码与场景测试；`docs/006` 记录迁移提示（见第 6 节）。

## 3. Setup、环境、命令与 KV（D3–D4）

- [x] 3.1 `src/app/setup.ts`：`setupChangedActive`/`activeFields`、`Setup.changed`、`checkAccounts` 使用 `resolveSourceAccounts`、`Setup.forges`/`Setup.forgeFor`、`writeEnvironment`/`verifyEnvironment` 组合；确认活动 Gerrit 连接失败阻塞 setup，禁用/空配置不参与。验证：`tests/settings.spec.ts`、`tests/environment.spec.ts`、`tests/gerrit-setup.spec.ts` 与新增用例通过。
- [x] 3.2 `src/infra/environment.ts`：`forgeEnvironments`、多环境 shim 并集去重（先到先得）、git 配置与 hooks 拼接、command 并集与 blocked 处理、逐环境 verify；`gerritEnvironment` 无凭据/无 hooks/无命令、仅在缺少 GitHub/GitLab 连接时给 `gh`/`glab` 失败 shim。验证：`tests/environment.spec.ts` 与新增 Gerrit 单/混合环境用例；GitHub 基线快照不变。
- [x] 3.3 `src/infra/commands.ts`：`Commands.gerrit` 委托 `gerritRequest`，保留 `withRepo`/`withSignal` 与路径安全；GitHub/GitLab 方法不变。验证：`tests/commands.spec.ts` 新增按仓库 Gerrit 调用、越界拒绝、无连接报错；`tests/gerrit-http.spec.ts` 覆盖传输。
- [x] 3.4 `src/kv.ts`：`KV.gerrit.cursor/upload/written` 与 `GerritUploadRecord`；不触碰既有键、不改 schema。验证：`tests/store.spec.ts` 或新增 KV 测试；旧库开库通过。
- [x] 3.5 跨连接环境变量：GitLab/Gerrit Source 的 `environment.values` 按 Ticket 仓库 forge 过滤（非该 forge 输出空值，无 Ticket 输出各自连接主仓库值）；`DSH_SUPERAGENT_REPO_*`/`GROUP_*` 保持。验证：`tests/environment.spec.ts` 与 Gerrit Source 测试覆盖 GitLab/Gerrit/Feishu 四类 Ticket。

## 4. 运行时按 Ticket 选择 forge（D5–D6）

- [x] 4.1 `src/forge/review.ts` 与 `src/app/cards.ts`：`reviewOf` 识别 `gerrit:<n>`/`gerrit:<repo>:<n>` → `change_number`；`ticketCard`/详情/视图按条件输出 `change_number`；GitHub/GitLab 不变。验证：`tests/review.spec.ts`、`tests/cards.spec.ts`、`tests/views.spec.ts` 新增 Gerrit 用例；GitHub 快照不变。
- [x] 4.2 `src/app/tools/executor.ts`、`src/app/tools/tool.ts`（及 `src/app/runtime.ts`）：按 Ticket 仓库 forge 取得 `Forge` 与对应 `SourceContext`；`orchestrator_report` 的 review 参数、读取与认领、`context`/`answer` 规则按该 forge；工具注入按 forge（GitLab/Gerrit）；`orchestrator_thread_*` 示例取该 forge；`readTool` 的资源语法按 Ticket forge、`readResource` 按活动 forge 分派。验证：`tests/tools.spec.ts`、`tests/runtime.spec.ts`、`tests/model-surface.spec.ts` 新增混合用例；GitHub 工具 schema 快照不变。
- [x] 4.3 `src/app/prompts.ts`、`src/app/context.ts`、`src/app/sessions.ts`、`src/app/skill-files.ts`：`skill/gerrit` 进入 `PART_KEYS`/`BUILT_IN_SKILLS`；worker 运行时提示词、团队段未编辑默认与组段措辞按 Ticket forge 组装（`teamSection`、`groupSection`）；override 按主 forge 或 `base` 匹配归属；主 Session 用主 forge 提示词 + 所有活动 forge skill + 生成的 `runtime/forges` 多代码托管说明（单 forge 无说明、不进 override/快照）；`prompts` 资源列出全部活动 forge skill；确认非主 forge 的 `skill/<forge>` override 在 `validate`/`defaultChanged`/`save`/`defaults` 中按活动 forge 并集处理。验证：`tests/prompts.spec.ts`、`tests/model-surface.spec.ts`、`tests/github-baseline.spec.ts`、`tests/gitlab-prompts.spec.ts`、`tests/gerrit-prompts.spec.ts` 与新增混合 prompt 测试。
- [x] 4.4 `src/app/resources.ts`、`src/app/assessment.ts`、`src/app/repos.ts`、`src/app/runtime.ts`：`resourcesOf`/`resourceGrammar` 与 `readResource` 支持活动 forge 分派（主 Session 列表并集、worker 语法按 Ticket forge、路由接受活动 forge）；`sourceRepoOf` 识别 Gerrit；`repositoriesPayload`/`resolveRepos` 支持 Gerrit 仓库与跨 forge 组；`orchestrator_eval_read`/评估 `readPath` 用 `repo.forge`；`ticketForge`/`forgeOfRepo`。验证：`tests/resources.spec.ts`、`tests/assessment.spec.ts`、`tests/repos.spec.ts`（或等价）、`tests/runtime.spec.ts`、`tests/gitlab-read.spec.ts`、`tests/gerrit-read.spec.ts`。
- [x] 4.5 `src/app/runtime.ts` 结束通知与组：单 Ticket 按仓库 forge 取 `review.endNotices`；组通知按渠道合并跨 forge 通知；`group_ended`、一次结果、重开不变。验证：`tests/runtime.spec.ts`、`tests/notices.spec.ts`（或等价）与混合组端到端测试。
- [x] 4.6 `src/app/views/*`/`src/app/http.ts`/`src/client/*`：状态接口与部署面板显示连接（见第 5 节）；候选/仓库显示的 `forge`；`views/settings.ts` 重启字段含活动 Gerrit 连接。验证：`tests/views.spec.ts`、`tests/http.spec.ts`、`tests/panel-deployment.spec.tsx`。
- [x] 4.7 跨 forge 准备/清理与 Gerrit 宿主准备：非主 forge 仓库只运行自己的 `prepare`/`cleanup`（不回退主 forge 全局）；Gerrit 工单先由 `prepareBase` 从宿主镜像建立/更新工作区并检出 Ticket 分支，再运行仓库自己的 `prepare`；失败只影响该 Ticket。验证：`tests/environment.spec.ts`、`tests/gerrit-git/upload` 相关测试、`tests/runtime.spec.ts` 或新增用例。
- [x] 4.8 Gerrit 显示名统一与文档：统一 `changeEndNotices`（当前 `#<n>`/`<repo>#<n>`）与工具/链接（当前 `!<n>`/`<repo>!<n>`）的 change 名称记法，非 `main` 仓库带仓库 id 前缀；同步 prompts/tests/docs。验证：`tests/gerrit-change.spec.ts`/`tests/gerrit-channel.spec.ts`/`tests/gerrit-tools.spec.ts`/prompt 测试与文档一致。

## 5. 面板、状态接口与文案

- [x] 5.1 `src/app/http.ts` 的 `setupView`：`accounts.connections`（id/forge/login/repository/web/identity）与主连接 `accounts.forge`；旧响应兼容。验证：`tests/http.spec.ts` 新增混合与单 forge 用例。
- [x] 5.2 `src/client/deployment.tsx`、`src/client/locales.ts`（及 `locale/*.json`）：部署页列出全部活动连接与身份、主连接标注；旧 `connections` 缺失时回退；新增中英文文案与术语。验证：`tests/panel-deployment.spec.tsx`、`tests/locales.spec.ts` 通过。
- [x] 5.3 Gerrit Source 设置卡与事实（由 panel 与 `add-gerrit-forge` 实现）：字段、提示、companion 卡片、身份/触发词、轮询参数、setup 问题与事实警告；混合部署中 GitLab 与 Gerrit 卡片同时可用。验证：`tests/panel-source.spec.tsx`（或新增 Gerrit panel 测试）、`tests/locales.spec.ts`。

## 6. 文档与变更记录（后续与 lead/docs 一起）

- [x] 6.1 按 `verification.md` 的文档清单更新 `docs/003`、`docs/006`、`docs/007`、`docs/008`、`README.md`、`SETUP.md`、`CHANGELOG.md` 与 `examples/profile.cordis.patch.yml`：多 forge 连接、支持的组合（GitLab 主 + Gerrit 副、单一 Gerrit）、`forge` 配置、profile 中启用 `dsh-superagent-gerrit` 与保留 `dsh-superagent-gitlab`、仓库 id/`gerrit` 冲突迁移、环境组合与 Gerrit 无凭据、按 Ticket 工具/提示词、团队段默认与 override、跨 forge prepare/cleanup 与宿主镜像准备、跨 forge 组与人工合入顺序、仅禁用插件不停用连接、显示名记法、未支持组合与回滚。验证：`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 通过（新模块与测试同步登记 `docs/007`）。

## 7. 验证与回归

- [x] 7.1 运行 `pnpm typecheck`；修复全部类型错误（`Deployment` 新字段、`Forge.resolve` 签名、`executorTools`/`Prompts`/`Sessions`/`resources` 的按 Ticket forge 接线）。验证：退出码 0。
- [x] 7.2 运行 `pnpm test`：全量通过；重点确认 `tests/github-baseline.spec.ts` 快照逐字不变、GitLab 单 forge 回归、`tests/gerrit-*.spec.ts` 与新增连接/混合测试全绿。验证：记录测试文件/用例数与失败修复。
- [x] 7.3 运行 `pnpm build`：`lib/index.js`、Source 入口与 client 产物正常；无新增外部依赖。验证：退出码 0。
- [x] 7.4 运行 `openspec validate add-forge-connections --strict` 与 `openspec validate add-gerrit-forge --strict`；`git diff --check`。验证：输出记录在 `verification.md`。
- [x] 7.5 与 `add-gerrit-forge` 的集成验证：两 change 的测试与文档契约一致（Gerrit 环境、工具、提示词、`KV.gerrit`、setup 错误、事件/通知）；确认无半成品声明已在文档中披露。验证：集成者复核并回填 `verification.md`。
- [x] 7.6 真实/模拟环境端到端：模拟混合部署见 1.5；真实 GitLab + Gerrit 实例上的 setup、轮询、上传与跨 forge 组若未执行，在 `verification.md` 明确标注 `unverified real environment` 与人工冒烟步骤。

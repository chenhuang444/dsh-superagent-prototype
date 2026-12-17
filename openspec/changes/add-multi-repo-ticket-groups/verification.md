# Verification — add-multi-repo-ticket-groups

本文件记录本 change 的自动化验证结果、模拟端到端覆盖、Gerrit 预留核对与已知边界。验证日期：2026-12-17；工作树基线：`9b61362`（含本 change 未提交改动）。模拟端到端基于仓库的 fake DSH host 与 `glab` 替身，**未在真实 GitLab 实例上运行端到端验证**（unverified real environment）。

## 1. 自动验证

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck`（`tsc --noEmit`） | 通过（exit 0） |
| `pnpm test`（`vitest run`） | **77 test files / 1445 tests passed**（最终运行约 25–35s）；`tests/groups.spec.ts` 14 个、`tests/groups-app.spec.ts` 5 个、`tests/settings.spec.ts` +1（companion repos 设置历史）、`tests/workspaces.spec.ts` +1（自定义 execution root 下的组共享目录）、`tests/gitlab-*.spec.ts`、`tests/panel-*.spec.tsx` 等全绿 |
| `pnpm build`（`tsdown`） | 通过（exit 0）；产出 `lib/index.js`、`lib/client.js` 与四个 Source 入口（17 files，约 1.01 MB），无新增外部依赖 |
| `openspec validate add-multi-repo-ticket-groups --strict` | `Change 'add-multi-repo-ticket-groups' is valid` |
| `openspec validate add-forge-abstraction-gerrit --strict` | `Change 'add-forge-abstraction-gerrit' is valid` |
| `pnpm vitest run tests/docs.spec.ts` | 6 tests passed（模块表、测试表、链接与文档约定仍通过） |
| `tests/github-baseline.spec.ts` | 4 tests passed；快照逐字未变（`tests/__snapshots__/github-baseline.spec.ts.snap` 未改动） |
| `git diff --check` | 干净（无输出，exit 0） |

补充说明：

- `pnpm test` 覆盖 `tests/groups.spec.ts`（14 个 core 测试：单仓库不变、建组、来源 Thread 归属、peer 消息、等待人/blocked、组结束与重开、outcome、`group.ended.at`、peer ending 不阻塞 ready Ticket 结束、组结果回复）与 `tests/groups-app.spec.ts`（5 个模拟端到端测试）。
- GitHub 部署的内置 prompt、skill、`orchestrator` 完整提示、Executor 工具 schema 与执行环境快照保持不变；GitLab 部署的 HTTP API/SSE 等既有回归测试（`tests/http.spec.ts`、`tests/runtime.spec.ts` 等）随全量测试通过。
- 实现细化已补入 `design.md` 与 `specs/ticket-groups/spec.md` 并由测试覆盖：
  1. `group.ended.at` 取最后一个结束 Ticket 的 `ended.at`（如 MR 合入/关闭时间），而非运行时处理时刻；重开再结束时取新的最后结束时间（`tests/groups.spec.ts` 的 group ending 用例、`tests/groups-app.spec.ts` 的 `ended.ended.at === closeMain` 与重开后再结束用例）。
  3. 组共享目录即使在自定义 `executor.directory` 覆盖 `stateDir`/`stateDir/groups` 时也不会被 `Workspaces` 列出或清理（`src/app/workspaces.ts` 的 `coversShared`；`tests/workspaces.spec.ts` 新用例）。
  4. GitLab `repos` 的增删改在设置历史中显示为可读的 `sourceRowsAdded`/`sourceRowsChanged`/`sourceRowsRemoved`（`settings-history.ts` 的通用 `rows` 分支；`tests/settings.spec.ts` 新用例）。
  2. `Tickets.unfinished` 忽略 `peer` Input（含 `event: 'ended'`）：已 `ready` 并绑定评审单的 Ticket 收到同伴结束事件后，评审单合入/关闭时仍结束，避免组卡住（`tests/groups.spec.ts` 的 “ends a ready ticket whose review closes even when a peer ending event arrived after its report” 用例）。

## 2. 模拟端到端覆盖（对应 tasks 8.5）

环境：测试夹具中的多仓库 GitLab 部署（`main` + companion `web`/`proto`）与 fake DSH host、`glab` 替身；HTTP/lark 调用被记录。5 个 `tests/groups-app.spec.ts` 测试覆盖：

| 8.5 步骤 | 证据 |
| --- | --- |
| 配置 `main` + companions 并通过 setup（校验、规范化路径、权限、保留 id/重复/超限） | `tests/gitlab-setup.spec.ts` › companion repositories 全部用例（含 `resolveGitlab` 解析与每个 setup 错误码）；`tests/fixtures/deployment.ts` 提供多仓库部署夹具 |
| 从 `web` MR 发起组请求（`change`/`context` 角色、来源仓库前置为 context 主 Ticket） | `tests/groups-app.spec.ts` › “prepends its source repository as a context primary ticket, keeps context tickets read-only, and merges one outcome” |
| Feishu 组请求：2 个 Ticket、目录、环境变量、worker 组 prompt、peer 消息、共享目录、组结束、一次结果、组重开 | `tests/groups-app.spec.ts` › “creates a group with two tickets, directories, environments and group prompts; peers message, end and deliver one result” |
| 候选与 companion URL 引用；读取组、成员与 companion Ticket | `tests/groups-app.spec.ts` › “lets the main Session read the group, its members and a companion URL reference from a candidate” |
| 仓库级 prepare/cleanup 覆盖、组环境变量、共享目录缺失时重建 | `tests/groups-app.spec.ts` › “uses a repository's own prepare and cleanup commands over the global ones, passes the group environment, and rebuilds a missing shared directory” |
| route / eval_decide 的 `repos`、未知仓库拒绝、响应 `group`/`ticket_ids` | `tests/groups-app.spec.ts` › “refuses an unknown repository and returns the group card and ticket ids from route and orchestrator_eval_decide”；`tests/tools.spec.ts`、`tests/assessment.spec.ts` |
| 基础库 MR 先合入唤醒业务 worker；两个 MR 都合入后组结束，来源会话收到一条合并通知（`[web!12](…)… [MR !9](…)…`）、主 Session 收到一条 `group_ended` relay、一次 result；`context` Ticket 不开 MR；同 outcome 重开不重发通知 | `tests/groups-app.spec.ts` › “creates a group…”（合并通知、`group_ended` relay、result 去重、重开断言）与 “prepends its source repository…”（context 只读、`completed`+`merged` 合并成 `completed`、GitLab 渠道无额外合并通知） |
| 单仓库部署回归 | `tests/github-baseline.spec.ts`、`tests/gitlab-source.spec.ts`、`tests/gitlab-mr.spec.ts`、`tests/gitlab-prompts.spec.ts`、`tests/gitlab-setup.spec.ts`、`tests/core-engine.spec.ts` 等既有断言保持通过 |

**边界：** 以上为模拟环境端到端；真实 GitLab 服务器上的 setup/轮询/评审单合入、真实 UI 截图与人工联调**未执行**（unverified real environment）。部署到真实多项目 GitLab 时建议按 `docs/006-deployment.md` 的「Companion repositories」「Requirement groups」小节做一次人工冒烟。

## 3. Gerrit 预留核对（tasks 9.1 / 9.3）

对照 design D10 与 `docs/007-architecture.md` 的 “Gerrit reservation” 一节逐项核对：

- [x] 仓库带 forge/来源：`RepoAccount { id, forge, source, project, projectId?, defaultBranch?, web, description?, prepare?, cleanup? }`；`Deployment.repos` 为仓库目录；GitHub 部署只有 `main`（`src/deployment.ts`；`tests/deployment.spec.ts`、`tests/gitlab-setup.spec.ts`）。
- [x] Forge 按仓库实例化：`ForgeReview.read(ctx, repo, number, signal)`、`claim` 使用 Ticket 仓库、`Forge.readPath(commands, repo, path, kind)`、`resource.read` 支持 `gitlab/<repoId>/…` 前缀（`src/forge/*`、`src/sources/gitlab-read.ts`；`tests/gitlab-read.spec.ts`、`tests/gitlab-mr.spec.ts`）。
- [x] 组名与 topic：`Group.name` 暴露为 `DSH_SUPERAGENT_GROUP_NAME`（单仓库 Ticket 保持自身短名）；`Group.repos` 可追加、组创建逻辑可复用（`src/core/tickets.ts`、`src/app/runtime.ts`、`src/app/execution-environment.ts`；`tests/groups-app.spec.ts`、`tests/environment.spec.ts`）。
- [x] 每仓库 prepare/cleanup 与执行环境：`RepoAccount.prepare/cleanup` 非空覆盖全局，执行环境含 `DSH_SUPERAGENT_REPO_*`、`DSH_SUPERAGENT_GROUP_*`（`src/app/runtime.ts`、`src/app/workspaces.ts`、`src/app/execution-environment.ts`；`tests/groups-app.spec.ts`、`tests/environment.spec.ts`）。
- [x] 组生命周期与 peer 唤醒不依赖 forge：`Tickets.end` 给存活同伴发 ending event、全部结束才 `group.ended`、合入/关闭只结束本 Ticket、`group_ended` relay 与合并通知、`orchestrator_reply purpose=result` 组结束后一次（`src/core/tickets.ts`、`src/core/replies.ts`、`src/app/runtime.ts`、`src/app/notices.ts`；`tests/groups.spec.ts`、`tests/groups-app.spec.ts`）。
- [x] `context` 基础库角色：只读参考，宿主拒绝写工具（仅允许本仓库讨论 `gitlab_reply`）与评审单报告参数；`change` 才开/绑定评审单（`src/app/tools/executor.ts`、`src/app/tools/gitlab.ts`；`tests/gitlab-tools.spec.ts`、`tests/groups-app.spec.ts`）。
- [x] 跨 forge 合入顺序仍不做；后续 Gerrit change 约定（`Group.name` 作为 `gerrit push --topic`、同一 Gerrit 多 change 可用同 topic 与 `submitWholeTopic`、跨 forge 仍人工、`RepoAccount.source` 预留给同 Source kind 多实例、多 forge 的 worker 环境/提示词/skill 组合延后）记录在 design D10、Non-Goals 与 `docs/007` “Gerrit reservation”（`docs/007-architecture.md` 该节已列明相同预留点）。
- [x] 多 forge 同时启用仍是本次 Non-Goal；Gerrit forge/Source 未实现，无半成品 pretending 支持。

## 4. 已知边界与未做（诚实披露）

- **真实 Gerrit 未实现**：Gerrit Source/forge、`gerrit push`/Change-Id、Gerrit 投票/评论、`gerrit:<server>:<change>` Thread 键等全部留待后续 Gerrit change；本次仅落地 design D10 的预留点。
- **多 forge 同时启用的环境/提示词/skill 组合未实现**：`RepoAccount.forge/source` 已留位，但 worker 环境仍只由部署的单一 forge 生成；跨 forge 的组内仓库组合、prompt/skill 选择与凭据并集留待后续。
- **组中途追加仓库工具未做**：`Group.repos` 可追加、`Tickets.create` 的组创建路径可复用，但未提供 `orchestrator_group_add_repo` 工具；后续加工具时需处理 context 自动/change 需人确认、该仓库 prepare 与新建 Ticket。
- **真实 GitLab 多项目端到端未跑**（unverified real environment）：模拟端到端见第 2 节；真实服务器上的 setup 探测（多项目权限/重复路径）、多仓库轮询、真实 MR 合入顺序与 UI 展示待部署时冒烟。
- **`orchestrator_eval_decide` 的未知仓库为抛错形态**：`resolveRepos` 抛出带可用仓库列表的错误（工具调用失败），而 `orchestrator_route` 对未知仓库返回该 item 的 `refused` 字段；两者都拒绝且列出可用 id，但返回形态不同。Spec 统一写“被拒绝并列出可用仓库 id”，prompt 不依赖具体形态。
- **companion 短形式不解析**：搜索/引用识别只把 `!n`/`#n` 解析为主仓库、把 Issue/MR URL 按仓库目录的项目路径解析；`web!12`/`web#12` 短形式与未配置项目的 URL 不解析（不误指向主仓库）。文档（`docs/006`、skill）已注明。
- **共享组目录与自定义 execution root（已在代码中收紧）**：组共享目录固定为 `<stateDir>/groups/<group name>`；`Workspaces.entries()` 通过 `coversShared` 排除所有组目录及其在 execution root 下的祖先，所以即使 `executor.directory` 覆盖 `stateDir` 或 `stateDir/groups`，组目录也不会被列出、扫描或清理。`tests/workspaces.spec.ts` 新增用例验证该布局；`docs/003`/`docs/006` 仍按默认布局描述，结论同样成立。
- **其它非目标**：宿主端口分配（由 worker 通过共享目录协商，推荐 `runtime.json`）；组级独立面板页面（本期只在 Ticket 列表/详情展示组与 peer 链接）；GitHub companion 仓库配置（GitHub 部署仍只有 `main`）；跨 forge 原子合入；`group/` 只读资源（本期不新增）；`answer` 的更多组内特化（保持只读、`ready` 即 completed）。
- **文档补齐**：`docs/002-authorization.md`、`docs/004-prompts.md`、`docs/008-cookbook.md` 由 task-8 补齐（已完成，`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 通过）；`docs/001`、`003`、`005`、`006`、`007`、`CHANGELOG.md`、`README.md`、`SETUP.md` 随 task-7 更新。
- **改动前基线**（第 5 节已记录）：在 `9b61362` 上测得 `pnpm typecheck` 通过、`pnpm test` 75 files / 1368 tests 通过、`tests/github-baseline.spec.ts` 快照已存在且通过；改动前未单独跑 `pnpm build`（最终 build 通过）。


## 5. 改动前基线

在改动前的工作树（`9b61362`，2026-12-17 15:40 左右）已运行：

- `pnpm typecheck` → 通过；
- `pnpm test` → **75 test files / 1368 tests passed**；
- `tests/github-baseline.spec.ts` 快照已存在且通过（改动后快照未改）。

改动前未单独运行 `pnpm build`；最终 `pnpm build` 通过（ESM 17 files 约 1.01 MB，另 CJS client 1 file 约 421 kB）。最终 `pnpm check`（typecheck + test + build）在集成后运行通过。


## 6. 后续 UI 改进（用户反馈 2026-12-17）

用户反馈 Companion repositories 原五行表格在 800px 面板下输入框过窄、内容看不全、字段无可见标签（截图）。已改进并验证：

- 通用表单能力：`FieldSpec` 的 `rows` 支持 `layout: 'cards'`、列级 `hint`/`multiline`/`maxLength`、`addLabel`/`rowLabel`；`select` 支持 `wide: true`（`src/sources/kind.ts`、`src/client/settings-kit.tsx`、`src/client/client.css`）。
- Companion repositories 卡片（`src/sources/gitlab.ts`）：每仓库一张卡片，标题“仓库 N / Repository N”与可见“删除 / Delete”按钮；“仓库 id、项目、说明、准备命令、清理命令”均有可见标签与简短提示；说明、prepare、cleanup 为占满宽度的多行输入（`maxLength` 500/4000）；已保存 id 只读并在提示说明不可修改；字段级总说明在卡片上方可见而非只藏在 InfoTip。
- Identity：选项文案缩短为“智能体自己的账号（dedicated）/我本人的账号（personal）”，`wide` 使控件占满宽度、长选项可换行，不再重叠。
- 测试：`tests/panel-source.spec.tsx` 更新为卡片结构断言（5 个标签、3 个“可选”、5 条提示、只读 id、`TEXTAREA`、wide 字段、添加第二仓库并保存长 prepare 命令）；`tests/styles.spec.ts`（类使用/规则格式）、`tests/locales.spec.ts` 通过；全量面板测试与 `pnpm typecheck` 通过。
- 边界：未在带登录态的实时 Web GUI 中截图复核（本会话无法取得运行实例的 launch token）；布局与交互由 jsdom 结构断言 + CSS 规则检查覆盖，并把 jsdom 导出的真实 Source 卡片 DOM 配上实际 `client.css` 在 800px 浏览器窗口中做了中/英文离线预览复核（卡片、标签、提示、多行命令、只读 id、Identity 换行均正常；预览文件与临时服务已清理）。文档同步更新 `docs/005-panel.md`、`docs/006-deployment.md`、`docs/008-cookbook.md`、`CHANGELOG.md`、`design.md` D6、`repo-catalog/spec.md`。

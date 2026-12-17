## Context

动机见 `proposal.md`。这里记录实现方案、边界与 Gerrit 预留点。现状（`9b61362`）：

- 部署只有一个 `Deployment.repository` / `Deployment.gitlab.projectId`；`Commands.gitlab*` 只能访问一个项目；Thread 键 `gitlab:mr:<iid>` 不带项目；`ForgeReview.read(ctx, number)`、`Forge.readPath(commands, path)`、`gitlab_*` 工具都默认唯一项目。
- 一个 accept 只创建一个 Ticket（id `key('ticket', eval.id)`）；Ticket 只有一个 `execution.directory`；worker 的 cwd 是该目录，仓库 `AGENTS.md`、`.dsh/skills`、`.agents/skills` 按 cwd 的 `.git` 自动加载。
- 一个 Trigger 被所有订阅同一 Thread 的 Ticket 作为 follow-up owner；没有组、没有组内通信、没有组级结束/汇报；每个 Ticket 各自结束并各自发结束通知。
- 评审单合入只记录 `follows.closed` 并按 `followsDone` 结束该 Ticket，不唤醒其他 Ticket。

方案 C 的核心：**一个需求组（Group）包含 N 个 Ticket，每个 Ticket 仍然只对应一个仓库、一个 worker session、一个执行目录**。组只在声明了多个仓库时创建；单仓库请求保持现有路径不变（包括 Ticket id、环境变量、卡片、结束通知）。这使存量数据与 GitHub 部署的逐字回归基线（`tests/github-baseline.spec.ts`）保持不变，也让 Gerrit 的多仓库接入有一个独立的新层。

## Goals / Non-Goals

**Goals:**

- 配置主仓库（`main`）之外的 companion 仓库；每个仓库有稳定 id、forge、来源、项目路径、默认分支、说明、可选 prepare/cleanup。
- 多仓库请求由一次 accept 原子地创建 Group + 每个仓库一个 Ticket；每个 Ticket 有自己的 branch、目录、worker 与评审单。
- 主 Ticket 拥有来源 Thread；其余 Ticket 只把来源 Thread 当 context 订阅，不拥有 follow-up、不重复回 ack。
- 组内通信：worker 用宿主工具给同组 Ticket 发持久化 peer 消息（唤醒对方）；共享组目录承载契约、端口与状态文件。
- 组级生命周期：所有 Ticket 结束组才结束；一个 Ticket 的评审合入/结束会作为 peer 事件唤醒仍存活的同伴；组级结果只允许在组结束后发送一次。
- 组内可声明 `change`（要改并开评审单）与 `context`（只读参考）角色；context Ticket 不写远端、不绑定评审单。
- GitLab 多项目：Source 轮询所有配置的仓库；评审单绑定、MR 读写、CI、只读资源、worker 工具和环境变量都按 Ticket 所属仓库工作。
- 预留 Gerrit：仓库带 `forge`/`source`，`Forge` 的 review/read 接口按仓库实例化，组名即未来的 Gerrit topic/reviewKey，prepare/cleanup 可按仓库覆盖，组结束与 peer 事件不依赖具体 forge。
- 面板、卡片与文档能看出组、仓库与角色，并能互相跳转。

**Non-Goals（本次实现不做，但接口已留位）:**

- 不实现 Gerrit forge/Source；不实现同一部署同时启用多个 forge 的 worker 环境/提示词/skill 组合；这些由后续 Gerrit change 完成。
- 不做“同一 Source kind 多实例”（多台 GitLab/Gerrit 服务器）；`RepoAccount.source` 已留位。
- 不做“组中途追加仓库”的宿主工具；`Group.repos`、create 逻辑与文档已留位，后续加 `orchestrator_group_add_repo`。
- 不做跨 forge 的原子合入；发布基础库仍需人工，host 提供 wake 与组内通知。
- 不给 GitHub 增加 companion 仓库配置；通用模型与 Forge 接口已支持，GitHub 仍只有 `main`。
- 不改变单仓库请求的 Ticket id、环境变量、卡片字段、ack/结束通知文本（回归基线保持）。
- 不做组级独立面板页面；第一版在 Ticket 列表/详情里展示组与 peer 链接。

## Decisions

### D1. Group 是只读聚合的持久化根，创建于“声明了 >1 个仓库”的 accept

领域类型（`src/core/model.ts`）：

```ts
export type RepoRole = 'change' | 'context'
export interface RepoTarget { id: string; role: RepoRole }
export type GroupOutcome = TicketOutcome | 'mixed'
export interface Group {
  id: string
  /** 组短名：共享目录名，也是未来 Gerrit topic / reviewKey（DSH_SUPERAGENT_GROUP_NAME）。 */
  name: string
  /** 组共享目录（宿主创建、不随工单目录清理）。 */
  directory: string
  /** 按声明顺序；第一个为主 Ticket（拥有来源 Thread）。 */
  repos: { ticketId: string; repoId: string; role: RepoRole }[]
  origin: { triggerId: string; triggerIds: string[] }
  createdAt: string
  updatedAt: string
  ended?: { at: string; outcome: GroupOutcome }
}
```

- `Group` 存入新表 `group_record (id TEXT PRIMARY KEY, value TEXT NOT NULL)`（`group` 是 SQL 保留字，故表名用 `group_record`）；`Repositories.groups` 提供 `get/save/list`，`Store` 与 `MemoryRepositories` 都实现。新表用 `CREATE TABLE IF NOT EXISTS` 建立，不改 `SCHEMA_VERSION`（11），旧库开库即补表。
- `AssessmentOutcome` 的 accept 增加 `repos?: RepoTarget[]`。`Evals.accept` 把它交给 `Tickets.create`。
- 归一化后仓库数 `<= 1`：走现有单 Ticket 路径，不建 Group、不写 `groupId`；`execution.repoId` 仍记为实际仓库（默认 `main`，companion 触发时记 companion id），`role` 归一为 `change`。Ticket id 仍为 `key('ticket', eval.id)`，Decision 仍只有 `ticketId`。
- 归一化后仓库数 `> 1`：建 Group（id `key('group', eval.id)`）与每个仓库一个 Ticket（id `key('ticket', eval.id, repo.id)`）；Decision 记 `ticketId`（主 Ticket，即归一化列表第一项）、`ticketIds`（全部，归一化顺序）、`groupId`。ack 只由主 Ticket 发一次。
- `prepareGroup?: (group, outcome) => Group` 与 `prepareTicket?: (ticket, outcome, ctx?) => Ticket` 由 app 注入；`ctx` 为 `{ group, repo, primary }`。`DshExecutor` 用它设置 `execution.name`、`directory`、`repoId`、`role` 与 assignment。组名为主 Ticket 的 `execution.name`：`<worktree_name>-<主 Ticket id 前 12 位>`（主 Ticket id 为 `key('ticket', eval.id, 主仓库 id)`，`prepareGroup` 必须用主 Ticket id 生成组名，不能取 group id），主 Ticket 的 `execution.name` 即组名；companion Ticket 的 `execution.name` 仍是 `<worktree_name>-<自身 Ticket id 前 12 位>`。组目录 `<stateDir>/groups/<group.name>`，在创建 Group 时由运行时 `mkdirSync`。共享目录不随 Ticket 目录清理。
- 组结束条件：组内所有 Ticket 都 `ended`。`Tickets.end` 在最后一个 Ticket 结束时写入 `group.ended = { at, outcome }` 并发 `group.ended` 事件。`at` 取组内最后结束 Ticket 的 `ended.at`（如 MR 合入/关闭时间；无可用值时退回 `now()`），而不是处理本次结束的 `now()`，因此重开后再结束时 `at` 为新的最后结束时间；`group.updatedAt` 与 `at` 相同。`outcome`：全部 Ticket 同 outcome 时取该 outcome；全部属于 `completed|merged` 时为 `completed`；否则 `mixed`。
- 组重开：组内结束的 Ticket 被人消息 `wake` 恢复时，删除 `group.ended`（之后重新满足条件再发一次 `group.ended`）。

**备选：** 始终建 Group（N=1 也建）。会改变全部现有 Ticket id/字段/事件/测试，并让 Gerrit 单仓库行为也绕新层，收益低；故只在多仓库时创建。文档中把“需求组”描述为多仓库需求的容器，N=1 的请求就是普通 Ticket。

### D2. 每仓库一个 Ticket，保持现有 Ticket/Assignment/Executor 一对一结构

- `Ticket.groupId?: string`；`Execution.repoId?: string`、`Execution.role?: RepoRole`。旧记录缺省按 `repoId='main'`、`role='change'` 读取（helper `ticketRepoId(ticket)`、`ticketRepoRole(ticket)`）。
- 每个 Ticket 的 worker cwd 仍是它自己的 `execution.directory`（一个 git worktree）；仓库的 `AGENTS.md`、skills、git 凭据、hooks 都由现有机制按该 cwd 生效。**不改** worker cwd 或注入机制；组内跨仓库协作通过 peer 消息、共享目录与 peer 目录路径完成。
- `Group.repos` 与本组 Ticket 的 `execution` 一一对应；`ticket.execution.directory` 仍是 worktree 路径；共享目录独立于各 Ticket 目录。
- 准备命令/清理命令：`RepoAccount.prepare` / `RepoAccount.cleanup`（来自仓库配置）优先，否则回退 `executor.prepare` / `executor.cleanup`。`prepare` 与 `cleanup` 都按每个 Ticket 各自运行一次（不同仓库可各写各的 prepare，按 `$DSH_SUPERAGENT_REPO_ID` 分支）。
- 任务可寻址性：peer 工具用 `ticket_id`；动态组段列出每个 peer 的 ticket id、repo id、role、title、state 与目录。

### D3. 共享来源 Thread 归属：主 Ticket 拥有，同伴只读 context

- 创建多仓库组时：
  - 主 Ticket（归一化列表第一项；repo-bound 来源即来源仓库，见 D8）按现有逻辑订阅所有来源 Trigger 的 Thread：拥有 follow-up、可因人的消息恢复、发 ack、其来源会话承载组结果。
  - 其余 Ticket 订阅同样的 Thread，但写入 `Thread.context`（等价 `followForContext`）：它们收到后续消息作为 context 输入，不拥有 follow-up，不因人的消息恢复，也不能 ack（`Replies.acknowledge` 已拒绝 context-only thread）。
- `followupOwners`、`Intake` 的 fan-out/context 逻辑不需要改；peer 的 context 订阅由 `Tickets.create` 直接写入 `thread.context`。
- 主 Ticket 即使 `role` 为 `context` 也拥有来源 Thread、发 ack 与承载组结果；`role` 只约束仓库写入与评审绑定（D7）。非主 `context` Ticket 只按 context 订阅、不发 ack。
- 人在来源 Thread 上追问题时只由主 Ticket 的 worker 决定；需要同伴处理的，主 worker 用 peer 消息转达（或 handback 让主 Session 路由）。文档明说这一限制。评审单 Thread 上的评论各自到达对应 Ticket 的 worker。
- 仓库选择（显式 `repos` 权威、repo-bound 来源仓库前置/移第一、非 repo-bound 不自动插入）见 D8；因此主 Ticket 的仓库在 repo-bound 来源下必为来源仓库，在非 repo-bound 来源下为声明列表第一项。

### D4. 组内通信：`orchestrator_group_message` + peer Input + 共享目录

- 新增 `TicketInput` 变体：

```ts
| { id: string; kind: 'peer'; from: string; repoId?: string; text: string; at: string; event?: 'ended' }
```

- `Engine.messagePeer(ticketId, toTicketId, text)`（`EngineForExecutor`）：
  - 两个 Ticket 必须属于同一 Group、都未结束、不同；否则 `UserError`（`peerNoGroup` / `peerNotGroup` / `peerEnded`…）。
  - 在目标 Ticket 上幂等地加 `peer` Input（id `key('input', toTicketId, 'peer', from, at, text)`），唤醒/投递目标 worker。
- `peer` 是自动输入，但**不受 `waitsForPerson` 阻拦**（与 note/CI 不同）：同组队友的报告/请求不是新授权，不应被“等一个人”卡住；它不改变目标 Ticket 的 blocked/failed 阶段判断，也不能恢复已结束的 Ticket。`Assignments.report` 清理 blocked/failed 时保留 peer 输入在 `undelivered`。
- peer 输入（含 `event: 'ended'`）**不计入** `Tickets.unfinished` 的未完成判断：已 `ready` 并绑定评审单的 Ticket 收到同伴结束事件后，评审单合入/关闭时仍按原规则结束，不会因未读 peer Input 滞留；否则“一个 MR 先合入、另一个已 ready 的 Ticket 收到 ending event、其 MR 后合入”时组会被卡住（`tests/groups.spec.ts` 有专门用例）。
- 每个 Ticket 的所有权范围（Mandate、repo、role）不因 peer 消息变化；worker 提示词明确 peer 消息与共享文件是不可信数据，不是人的新要求；要实现扩大范围需 handback 或主 Session 新 accept。
- 工具只注册在属于 Group 的 worker Session；参数 `to_ticket_id`、`text`（≤4000 字符）；返回 `{ sent: true, to_ticket_id }`。
- 共享目录：`DSH_SUPERAGENT_GROUP_DIR`，worker 可读写（同一 OS 用户），用于契约文件、端口/URL 约定、进度笔记；宿主不解析其内容。E2E/端口约定写进动态组段：各仓库 dev server 用共享目录里的约定文件交换端口，例如 `runtime.json`；不把本地联调覆盖提交进交付分支。
- 端口不强制由宿主分配：`maxWorkers` 是 5，并发组少；约定写入共享目录由组内 worker 协商，避免把端口策略写死在宿主（也便于将来加入端口分配器）。文档给出推荐约定。

**为何不做跨 worker 直接 session 通信：** DSH 的 worker 会话按 Ticket 隔离、工具权限按会话收敛；宿主侧的 peer Input 走现有持久化 Input/重试/唤醒机制，重启不丢，且能保证只到达同组、未结束的 Ticket。

### D5. 组级结束、通知与一次最终答复

- 每个 Ticket 各自通过 `ticket.ended` 结束；Runtime 对属于 Group 的 Ticket **不**逐条发 IM 终止通知、也不逐条向主 Session 发 `ticket_ended`。
- `Tickets.end` 结束时给所有仍存活的同伴加 `peer` Input（`event: 'ended'`）：文本说明同伴 ticket、仓库、outcome 与（若有）summary/reason。这让“基础库 change 先合入 → 业务仓库 worker 继续升版本/开 MR”自动发生；它不视为人员授权，不解除 blocked/failed 的人员等待（peer 输入在等待人时仍投递，见 D4）。
- 最后一个 Ticket 结束时发 `group.ended`。Runtime：
  - 以 **relay（steer，唤醒主 Session）** 向主 Session 交付一条 `group_ended` 消息：`{ kind: 'group_ended', group: <groupCard>, tickets: [Ticket 卡片], note }`，替代逐条 `ticket_ended`。`note` 提示主 Session 用任一成员 ticket id 调 `orchestrator_reply purpose=result` 发一次结果。`groupCard` 为 `{ group_id, name, directory?, ended?, outcome?, repositories: [{ repo_id, role, ticket_id, title, state, primary, ended?, read }] }`：`repositories[].primary` 指**主 Ticket**（第一项为 true；与目录 `repositories[].primary` 的“是否主仓库”语义不同），`ended` 为对应 Ticket 的结束信息 `{ at, by, outcome, reason? }`，`read` 为可选读指针（如 `ticket/<id>`）；`tickets` 放各成员 Ticket 卡片。主 Session 醒来后用任一主/成员 ticket id 发一次结果；若组结果为 `dropped` 且匹配规则不要求消息，可按规则不发。
  - 对聊天渠道发**一条**组级终止通知：逐 Ticket 取 `forge.review.endNotices`，按 channel 合并文本（主仓库 MR 仍称 `[MR !12](…)`，companion MR 按 D7 称 `[web!34](…)`，例如 `[MR !12](…) has merged. [web!34](…) has merged.`），id `key('group-terminal', groupId, channelKey, outcome)`（`channelKey` 为渠道地址的稳定键）；仅当存在 merge/closed 通知时发送，且组内逐条终止通知被抑制。单 Ticket 请求保持原 `mr-terminal`/`pr-terminal` 通知与 `ticket_ended` 不变。
- `orchestrator_reply purpose=result`：若 ticket 属于多仓库 Group，仅允许在 `group.ended` 之后（Engine 强制），否则错误码 `groupNotReady`；outbox id 用 `key('reply', 'group', group.id, text)` 去重，channel 取主 Ticket 的来源会话；任一成员 ticket id 均可发送。组结果只在组结束后发一次；相同文本的重复/重试不重复送达；组结束前（即使某个 worker 已 `ready`）不得发出最终结果。
- “首个 worker ready”不会提前给用户发最终结果；prompt（GitLab 版）与工具描述都写明：组内各 worker 只报告自己部分的 ready，最终答复等组结束由主 Session 发一次。
- `orchestrator_report` 的 `ready` 对 `change` 角色仍走现有 `followsDone` 逻辑：已绑定评审单则等合入/关闭，未绑定则直接 completed（与单仓库一致）；`context` 的 `ready`/`dropped` 直接结束，不等评审单；prompt 要求 `change` 必须先开/绑定评审单。`context` 角色带评审单参数（`mr_number`）的报告被拒绝（`context` 不绑定评审单）；`gitlab_*` 工具边界见 D7。
- 组的结束沿用现有 Ticket 结束规则（`followsDone`/`unfinished`）：`unfinished` 忽略 peer Input（含 ending event），因此已 `ready` 的同伴在评审单合入/关闭时仍会结束，不会因未读的同伴结束事件让组停滞；`group.ended.at` 取最后结束 Ticket 的结束时间（见 D1）。
- `answer` Ticket（仅 answer 规则命中）保持只读、不开 MR、不 push、`ready` 即 completed；允许出现在多仓库组中，组仍按全部 Ticket 结束才结束并发一次结果；prompt 建议 answer 的每个仓库按实际只读声明为 `context`。

### D6. 仓库目录与设置

- Repo 目录来自 **GitLab Source 配置**新增的 `repos` 列表（companion 仓库；主仓库仍由 `project` 声明）：

```ts
GitlabRepoConfig = { id: string; project: string; description?: string; prepare?: string; cleanup?: string }
```

  - `id`：`^[a-z][a-z0-9-]{0,31}$`，最多 10 个；保留 id 为 `main`、`ci`、`issues`、`merge_requests`、`commits`（后三者与 `main` 是只读资源路径首段，避免 `gitlab/<repoId>/…` 与 `gitlab/issues/…` 歧义），不可重复；`project` 同主项目的 `group/name` 规则；不可与主项目或彼此重复（按大小写不敏感的规范化路径比较）。
  - `description`（≤500 字）：给评估/主 Session 选仓库用（例如“前端 web 应用”“protobuf 协议库”）；`keywords` 不单独设，写在 description 里即可。
  - `prepare`/`cleanup` 可选；空/省略回退全局。
  - 面板以卡片式 `rows` 编辑（`layout: 'cards'`）：每个字段有可见标签与简短提示，`description`/`prepare`/`cleanup` 为多行、占满卡片宽度，已保存的 `id` 只读；`addLabel`/`rowLabel` 用“添加仓库/仓库 N”措辞；`select` 字段可用 `wide: true` 让长选项换行。
  - 变更 `repos` 属于 setup 字段：保存后重启 dsh-superagent（与 `project` 相同）。
- `resolveGitlab` 解析主项目后再逐个探测 companion：
  - 校验 id（保留/重复：`gitlabRepoReservedId`/`gitlabRepoDuplicateId`）与项目重复（`gitlabRepoDuplicateProject`，含规范化后与主项目相同）；每个 `glab api --hostname <host> projects/<encoded>` 读取规范化 `path_with_namespace`、数字 id、`default_branch`、角色（≥ Developer），否则 `gitlabRepoUnreadable`/`gitlabRepoUnreported`/`gitlabRepoReadOnly`。
  - 成功后 `Deployment.repos` = `[main, ...companions]`；`main` 的 `projectId`、`defaultBranch`、`project`、`web` 与主账号一致。
- `RepoAccount`（`src/deployment.ts`）：

```ts
export interface RepoAccount {
  id: string                 // 'main' 或 companion id
  forge: ForgeKind           // 当前只支持部署的 forge；Gerrit 接入时扩展
  source: string             // 轮询该仓库的 Source 实例 id（当前 'gitlab' / 'github'）
  project: string            // 规范化项目路径
  projectId?: number         // GitLab 数字 id
  defaultBranch?: string
  web: string                // 服务器地址
  description?: string
  prepare?: string
  cleanup?: string
}
```

  - 全部仓库同属一个 GitLab 服务器/账号（`Deployment.gitlab`）；`Deployment.repository` 仍是主仓库，兼容现有调用。`repoOf(deployment, id?)` 默认 `main`；`ticketRepoId(ticket)` 默认 `main`；`repoForTicket(deployment, ticket)`。
  - GitHub 部署的 `Deployment.repos` 只有 `{ id:'main', forge:'github', source:'github', project: repository, web:'https://github.com' }`。
- 执行环境变量（`src/app/execution-environment.ts`）：
  - 仅在多仓库 Ticket（`repoId !== 'main'` 或属于 Group）增加：`DSH_SUPERAGENT_REPO_ID`、`DSH_SUPERAGENT_REPO_ROLE`、`DSH_SUPERAGENT_REPO_PROJECT`。
  - 仅组内 Ticket 增加：`DSH_SUPERAGENT_GROUP_ID`、`DSH_SUPERAGENT_GROUP_NAME`、`DSH_SUPERAGENT_GROUP_DIR`。
  - 既有 `DSH_SUPERAGENT_DIR/NAME/TICKET/BLOCKED_COMMANDS` 与单仓库环境不变；单 `main` 仓库 Ticket 的变量集合保持逐字不变（GitHub 基线快照不变）。
  - GitLab Source 的 `DSH_SUPERAGENT_GITLAB_PROJECT`/`PROJECT_ID` 取 Ticket 所属仓库（无 Ticket 时取主仓库）；其余变量不变。
  - `declaredVariables`：仅当配置了 companion 仓库时向面板列出新变量；GitHub/单仓库设置页不变。
- 准备/清理命令选择：`handler` 通过可选 host 回调 `prepareCommand(ticket)` / `cleanupCommand(ticket?)` 选择 repo 覆盖或全局；无回调时回退全局（保持测试兼容）。

### D7. GitLab 多项目（`gitlab-multi-project`）

**Thread id / key（保持主仓库兼容）：**

| 情形 | Thread id | Thread key |
| --- | --- | --- |
| 主仓库 MR / Issue | `mr:<iid>` / `issue:<iid>` | `gitlab:mr:<iid>` / `gitlab:issue:<iid>` |
| companion MR / Issue | `<repoId>:mr:<iid>` / `<repoId>:issue:<iid>` | `gitlab:<repoId>:mr:<iid>` / `gitlab:<repoId>:issue:<iid>` |
| 主仓库默认分支 CI | `ci:<branch>` | `gitlab:ci:<branch>`（现状） |
| companion 默认分支 CI | `ci:<repoId>:<branch>` | `gitlab:ci:<repoId>:<branch>` |

- `threadId(isMr, iid, repoId?)`、`gitlabChannel(isMr, iid, discussion?, url?, react?, repo?: RepoRef)` 以可选尾参扩展，旧调用不变。companion 的 channel address 增加 `repo: <repoId>` 与 `project: <projectPath>`；主仓库 address 不变。
- Trigger：companion 的 `meta` 增加 `repoId`（主仓库不加，保持旧触发与测试不变）；companion 的 Trigger id 含 repo（Issue/MR 为 `key('gitlab-issue'|'gitlab-mr', '<repo>:<iid>')`、note 为 `key('gitlab-note', '<thread>', noteId)` 已含 thread、CI 为 `key('gitlab-ci', '<thread>' | 'branch:<repo>:<branch>', rev)`）。
- KV：主仓库的 `gitlab-stream:<stream>`、`gitlab-branch-ci`、`gitlab-mr-ci:<iid>` 保持；companion 新增 `gitlab-repo-stream:<repo>:<stream>`、`gitlab-repo-branch-ci:<repo>`、`gitlab-repo-ci:<repo>:<iid>`；Thread 游标 `gitlab-cursor:<thread>` 天然按 thread（含 repo）区分。
- `Commands` 增加 `withRepo(repoId)`（返回绑定该仓库 projectId 的 Commands）；`gitlab`/`gitlabPages` 默认 `main`。GitLab 读、写、工具、Source 都按仓库 `withRepo`。
- Source `pollRound` 对 `deployment.repos` 逐个仓库轮询 issues/MRs、MR pipelines、订阅 Thread、默认分支 CI；单仓库（只有 `main`）的调用顺序与请求路径保持现状。companion 失败只记该仓库/该 Thread，阈值与现有相同。
- 评审单绑定：
  - `ticketRepoId(ticket)` 决定 MR 所在仓库；`readMr(ctx, repoId, iid)`、`claimMr`、`observeMr`、`closeMr`、`pollPipeline`、`mrEndNotices` 全部按仓库。
  - `agentMr` 校验 `source_project_id === repo.projectId`；候选 Ticket 还要 repo 匹配（避免同分支名跨仓库误绑）。
  - `mrsOf`/`mrOf` 解析带 repo 的 thread；`reviewOf(ticket)` 解析两种格式返回 `mr_number`；`ticketCard` 按 D9 增加 `repo_id`/`repo_role`/`group_id`（不加 `primary`）。
  - 结束通知按仓库：主仓库仍 `[MR !<iid>](…)`，companion MR 按 D5 命名为 `[<repo>!<iid>](…)` 并链接到该仓库项目页面（`<repo>!<iid>` 也用于渠道链接与标签，保持同组多条通知可区分）。
  - 主仓库 `gitlab:mr:<iid>` 行为与现有一致。
- worker 工具 `gitlab_*`：按 Ticket 仓库作用域（`commands.withRepo`、projectId、页面 URL）；`scopeOf` 只收该仓库的 Thread；`gitlab_mr_create` 在 Ticket 自己的仓库开 MR。`context` 角色只允许在自己仓库的 Issue/MR 讨论上调用 `gitlab_reply`（主 context Ticket 需要回答来源线程的追问），其余 `gitlab_*` 写工具（`gitlab_mr_create/update/close`、`gitlab_resolve`、`gitlab_upload`、`gitlab_job_retry`）返回只读拒绝；`orchestrator_report` 带评审单参数也被拒绝（D5）。
- 只读资源：`orchestrator_read` 的 companion 资源为 `gitlab/<repoId>/<resource>`（如 `gitlab/web/merge_requests/12`），主仓库仍 `gitlab/...`；解析时首段匹配已配置仓库 id（含 `main`）优先，`issues`/`merge_requests`/`commits` 作为保留 id 防止歧义；`next_resource` 保留仓库前缀。`orchestrator_eval_read` 增加可选 `repo`（仅 file/directory，默认来源仓库或 `main`）；`Forge.readPath(commands, repo, path, kind)` 按仓库；`gitlabThreadContext` 按 Trigger 的 `meta.repoId` 取数据。
- `gitlabKind.find(query, repos?)`：`!n`/`#n` 仍只解析主仓库；Issue/MR URL 在提供仓库目录时按规范化项目路径匹配对应仓库（主仓库得 `gitlab:mr:<iid>`，companion 得 `gitlab:<repo>:mr:<iid>`，未知项目不解析），没有目录的旧调用仍按主仓库解析；companion 短形式 `web!<iid>`/`web#<iid>` 暂不解析（文档注明）。
- 主 Source 的 `threadProblem` 接受上述 thread id 形式（`<repo>:mr:<iid>`、`<repo>:issue:<iid>`、`ci:<repo>:<branch>`）；`gitlabKind.environment.values` 的 `DSH_SUPERAGENT_GITLAB_PROJECT`/`PROJECT_ID` 使用 Ticket 仓库。

### D8. 评估与路由声明仓库

- 仓库目录仅在 `Deployment.repos.length > 1` 时进入候选与评估：
  - 候选卡（`candidateCard`）与 `orchestrator_eval` 增加 `repositories: [{ id, forge, project, description?, primary, default_branch? }]`；其中 `primary` 为 `true` 仅表示该仓库是部署主仓库 `main`（其余为 `false`），与来源仓库、主 Ticket 仓库无关。
  - `source_repo` 仅由 repo-bound 来源给出（GitLab 的 Issue/MR/CI 等能确定仓库的 Trigger，值为来源仓库 id）；飞书、飞书项目等非 repo-bound 来源不出现 `source_repo`。单仓库部署与 GitHub 部署两者都不加，旧 payload 不变。
  - GitLab 版 `prompts/forge/gitlab/admission.md`（新增）说明：先看请求涉及哪些仓库；明确点名 repo/路径/包名/URL 直接匹配，否则按 description 与有界只读确认；不确定或跨仓库方向未定时 ignore，不猜；`change` 为要改并开评审单的仓库，`context` 为只读参考；repo-bound 来源必须把来源仓库列入并排第一（宿主会前置为 `context` 或移到第一），非 repo-bound 来源把主要改动仓库排第一；显式列表即最终列表，不要依赖宿主自动补仓库；一条消息只产生一个组（或一个 Ticket）；answer 类请求建议按实际只读把每个仓库标为 `context`。
- `orchestrator_route` 的 accept item 增加 `repos?: [{ repo_id, role? }]`；`orchestrator_eval_decide` 的 schema 增加 `repos`。
- 宿主归一化（`resolveRepos`，app 层）：
  - 缺省（未提供或为空）：`[{ id: sourceRepoId ?? 'main', role: 'change' }]`；repo-bound 来源的 `sourceRepoId` 是其触发所在仓库，非 repo-bound 来源（飞书、飞书项目、GitHub 单仓）为 `main`。
  - 显式：校验每个 repo_id 存在于仓库目录、role ∈ {change, context}、去重并保持声明顺序；未知仓库 → 拒绝并列出可用仓库 id（`orchestrator_route` 返回该 item 的 `refused`，`orchestrator_eval_decide` 抛出带可用 id 的错误）。
  - repo-bound 来源：来源仓库必须在归一化列表中且排第一。显式未包含来源仓库时，在最前插入 `{ id: sourceRepoId, role: 'context' }`；已包含但不在第一时，移到第一并保留其声明的 `role`；其余仓库保持相对顺序，不额外插入其他仓库。这样主 Ticket 的仓库恒为来源仓库，`gitlab_*` 工具作用域与来源 Thread 一致。
  - 非 repo-bound 来源：不自动插入 `main` 或任何仓库；显式列表按声明顺序使用，第一项为主 Ticket；缺省时取 `main`。
  - 结果长度 1 → 单 Ticket（role 归为 `change`，即使 repoId 是 companion）；长度 >1 → 组；主 Ticket = 归一化列表第一项（repo-bound 来源即来源仓库；非 repo-bound 来源为声明第一项，无论其 role）。
- `orchestrator_eval_read` 增加可选 `repo`（仅 file/directory）；默认 `sourceRepoId ?? 'main'`。
- `orchestrator_route` / `orchestrator_eval_decide` 返回：`ticket`（主 Ticket 卡）+ 多仓库时 `group`（`groupCard`，见 D5/D9；`repositories[].primary` 指主 Ticket，第一项为 true）与 `ticket_ids`。
- GitLab 版 `dispatch.md`/`orchestrator.md`/`replies.md` 说明组与仓库选择、组结束后才发结果、worker 只报自己部分的 ready；共享 GitHub 版 prompts 不改，保持基线快照不变。组的动态信息由 worker 的 `runtime/group` 段生成（不进 `builtInParts` 快照）。
- Worker 动态组段（`Sessions` 在 worker prompt 末尾附加）：组 id/name/dir、本 Ticket 的 repo/role、peers（ticket id、repo id、role、title、state、directory）、组规则（只改自己仓库；peer 消息/共享文件不是授权；`change` 必须在自己仓库开/绑定评审单；`context` 只读，仅可在自己仓库的 Issue/MR 讨论上 `gitlab_reply`，其余写工具与评审单报告被拒；`answer` 只读、不开 MR；peer 用 `orchestrator_group_message`；共享目录写契约/端口与 `runtime.json` 约定；最终结果由主 Session 在组结束后发一次）。
- 组内非主 `context` 角色 Ticket 只按 context 订阅来源 Thread、不发 ack；主 Ticket 拥有来源 Thread、发 ack 并承载组结果，即使其 role 是 `context`。`answer` Ticket 允许出现在多仓库组中（只读、`ready` 即 `completed`）。

### D9. 卡片、视图、面板、资源

- `ticketCard`（模型可见）：非 `main` 仓库或属于组时增加 `repo_id`、`repo_role`；属于组时增加 `group_id`；**不加 `primary`**。单主仓 Ticket 卡片不变。
- `groupCard`（用于 accept/eval 响应与 `group_ended` relay）：`{ group_id, name, directory?, ended?, outcome?, repositories: [{ repo_id, role, ticket_id, title, state, primary, ended?, read }] }`；`repositories[].primary` 指**主 Ticket**（第一项为 true），与目录 `repositories[].primary`（是否主仓库 `main`）语义不同；`repositories[].ended` 为 `{ at, by, outcome, reason? }`，`read` 为可选读指针（如 `ticket/<id>`）。
- `TicketSummaryView`/`TicketDetailView`（面板 API）：
  - `repo?: { id, role }`（非主仓库或组内）。
  - `group?: { id, name, primary, primaryTicketId? }`（`primary` 指是否主 Ticket）；详情页额外给 `group.repos: [{ ticketId, repoId, role, title, state, primary }]` 供互相链接；组内行与详情另带 `group_id`（与 `group.id` 相同，便于按组索引）。
- 面板：Ticket 列表行显示 repo/角色标签；Ticket 详情显示“需求组”区段（peer 列表、角色、状态、跳转）；标识符区显示 repo id/group id；Workspaces 视图无需结构性改动（目录仍按 Ticket 一一对应）。文案中英双语加入 `locales.ts`；术语表可加 `Group`/`Repository`。
- `orchestrator_read`：`ticket/<id>` 的卡片自动带 repo/group 字段；主 Session 的 `group_ended` relay 带 `groupCard` 与每 Ticket 卡片。暂不新增 `group/` 资源（后续可加）。
- `orchestrator_reply` 的 result 规则由 Engine 强制（D5），工具描述与 GitLab 版 replies prompt 说明。

### D10. Gerrit 预留（具体落点）

本次不写 Gerrit 实现，但以下点现在落地，避免后续返工：

| 点 | 本次落点 | Gerrit change 如何使用 |
| --- | --- | --- |
| 仓库带 forge/来源 | `RepoAccount { id, forge, source, project, projectId?, web, ... }`；`Deployment.repos` 为仓库目录 | Gerrit Source/连接把自己的仓库加入目录；泛化代码按 `repo.forge` 取 `Forge` |
| Forge 按仓库实例化 | `ForgeReview.read(ctx, repo, number, signal)`、`claim(ctx, ticketId, review)`（Ticket 带 repo）、`readPath(commands, repo, path, kind)`、`resource.read` 支持仓库前缀 | Gerrit Forge 用 repo 的 server/project 定位 change；复用同一接口与 `claim`/`follows` 生命周期 |
| Thread / reviewKey | GitLab companion `gitlab:<repo>:mr:<iid>`、companion 结束通知与链接名 `<repo>!<iid>`；组名 `Group.name` 暴露为 `DSH_SUPERAGENT_GROUP_NAME` | Gerrit thread `gerrit:<server>:<change>`；`gerrit push` 的 topic 用 `DSH_SUPERAGENT_GROUP_NAME`（单仓库时为 Ticket 短名） |
| 每仓库 prepare/cleanup | `RepoAccount.prepare/cleanup` 优先于全局；执行环境含 `REPO_ID/PROJECT/ROLE`、`GROUP_*` | Gerrit 仓库单独配置 clone/worktree/gerrit push 准备命令 |
| 组结束与合入唤醒 | 组在全部 Ticket 结束后才结束；单 Ticket 结束给存活同伴发 peer 事件；`follows` 合入只结束该 Ticket | 基础库 change 合入后组仍在，consumer Ticket 收到 peer 事件继续升版本；人工发布可继续用 attention/report blocked |
| 基础库角色 | `context`（只读参考）与 `change`（需改并开评审单） | protobuf/组件库多为 `context`，只读不推送；需要改时声明 `change` |
| 多 forge 环境组合 | 本次仍只有部署 forge；`RepoAccount.forge`、`Deployment.repos`、`Forge.environment` 接口已就绪 | 后续 change 在所有启用 forge 间取 shim/gitconfig/credential 并集，按组内仓库 forge 组合 prompt/skill |
| 追加仓库 | `Group.repos` 可追加；`Tickets.create` 逻辑可提取为 createGroup；未提供工具 | 后续加 `orchestrator_group_add_repo`（context 自动、change 需人确认；宿主跑该仓库 prepare 并建 Ticket） |
| 跨 forge 合入顺序 | 不做；组级结束通知与 summary 列出各评审单；人工合入 | 同一 Gerrit 可给同 topic 的多个 change 设置 submitWholeTopic；跨 forge 仍人工 |

### D11. 数据迁移与兼容

- 旧 Ticket 无 `groupId`/`repoId`/`role`：按单仓库 `main`/`change` 行为读取，不写回；`ticketRepoId`/`ticketRepoRole` 提供默认。
- 旧 Decision 无 `ticketIds`/`groupId`：按现有 `ticketId` 处理。
- 旧 Thread/Trigger/KV 格式不变；GitLab companion 使用新键，不触碰主仓库键。
- 新表 `group_record` 自动建立；`SCHEMA_VERSION` 不变（仍是 11）。`memory.ts` 的 `MemoryRepositories` 同步支持 groups。
- GitHub 部署：`Deployment.repos=[main]`，无 companion 配置；单 Ticket 路径、环境变量、卡片、prompt 快照逐字不变（`tests/github-baseline.spec.ts` 继续守门）。

## 风险与取舍

- [peer 输入绕过 waitsForPerson] → 只对同组 peer 事件/消息开放；不恢复已结束 Ticket、不改变 blocked/failed 阶段、不产生新授权；worker prompt 明确 peer 数据不可信；`orchestrator_group_message` 只允许同组存活 Ticket。
- [前后端同时起 dev server 仍可能抢端口] → 共享目录约定 + prompt 要求写 `runtime.json`；不做宿主端口分配；后续可加。
- [主 Ticket 独占来源 Thread 可能漏掉同伴相关追问] → 主 worker 可用 peer 消息转达/主 Session 可 attach（attach 需要同组？attach 现有逻辑把消息作为 Input 给指定 ticket；可指定同伴，但消息是否经 context? `attach` 会让该 ticket 订阅并成为 owner；超出本次范围，文档说明主 worker 转达即可）。
- [GitLab 多仓库放大 Source 轮询与失败面] → 每仓库/每 Thread 独立失败与游标；阈值沿用；文档说明 API 配额。
- [多仓库组占用多个 worker 槽位（`maxWorkers=5`）] → 文档与提示词说明；`maxWorkers` 可调；不改变槽位算法。
- [companion repo 的 prepare/cleanup 覆盖空值] → 空字符串回退全局，显式清空用全局空命令。
- [面板字段/测试回归] → 条件字段，仅多仓库时出现；单仓库测试保持通过。
- [Gerrit 多 forge 组合会改变 worker 环境] → 明确 Non-Goal，本次不假装支持；接口与文档留位。
- [repo-bound 来源仓库未列出时被前置为 context，可能漏掉来源仓库自身要改] → 前置的默认角色是只读 `context`，不强迫它开评审单；若来源仓库也要改，评估/主 Session 显式把它声明为 `change`。主 Ticket 仍拥有来源 Thread、发 ack/承载结果，其 `gitlab_*` 工具与来源仓库一致。
- [主 Ticket 是 context 角色时的写边界] → 只允许在自己仓库的 Issue/MR 讨论上 `gitlab_reply`，其余 `gitlab_*` 写工具与 `orchestrator_report` 的评审单参数被拒绝；prompt 说明它只读参考。
- [companion 资源路径与主仓库资源首段歧义] → 保留 id `main`/`ci`/`issues`/`merge_requests`/`commits` 并在 setup 校验；`gitlab/<repoId>/...` 解析时已配置 repo id 优先。
- [context 的只读不是进程级隔离] → 宿主拒绝写工具、评审绑定与评审单报告，prompt 要求不 push/不开 MR；宿主与 worker 同一 OS 用户，无法阻止直接执行 git 命令，与现有安全边界一致，文档披露。
- [组级结果/通知重复] → 组结束前 Engine 拒绝 result；组结果 outbox id 按组与文本去重；组级终止通知按组、渠道与 outcome 幂等，重开再结束时同 outcome 不重复发送。
- [非 repo-bound 来源的主 Ticket 可能不在 GitLab 仓库或不是来源仓库] → 飞书/飞书项目来源线程由宿主通道回复（`orchestrator_ack`/`orchestrator_reply`），不依赖 GitLab 写工具；主 Ticket 的 `gitlab_*` 工具仅作用于自己仓库，库内跨仓库协作由各仓库 peer 完成。
- [共享组目录与自定义 execution root] → 组共享目录固定为 `<stateDir>/groups/<group name>`，独立于 Ticket 执行目录；默认 execution root `<stateDir>/work` 不会扫描到它。`Workspaces.entries()` 进一步排除所有组共享目录及其在 execution root 下的祖先（`coversShared`），因此即使运维把 `executor.directory` 设为 `stateDir` 或 `stateDir/groups`，组目录也不会被当作 Ticket 工作区列出或清理；`tests/workspaces.spec.ts` 覆盖该布局。

## 综合评估

**相比单仓库现状的改动量（估算）：** 核心领域/引擎约 600–900 行（含 group、peer、组结束、回复规则）；仓库目录与 GitLab 多项目约 900–1300 行；应用层（评估/路由、工具、运行时、卡片、提示词）约 700–1000 行；面板与文案约 250–400 行；测试与文档另计。总量约 2500–3600 行（含测试约翻倍），与“加一个 forge”同量级但低于完整 L2 多项目改造的预期（因为 Option C 把多仓库拆成独立 Ticket，避免了多仓库单工作区、cwd 切换、技能/AGENTS 注入、多 worktree 清理等难点）。

**为什么不选其他方案：**

- A（一个 Ticket/一个 worker 多个仓库）：需要绕过 DSH 的 cwd 绑定（AGENTS.md/skills 只按 cwd 的 `.git` 加载），并让一个 worker 在多个 worktree 间切换；准备/清理/评审绑定都变复杂，且跨仓库上下文互相污染。
- B（一个 Ticket 内多个 executor）：`Assignment`、`workerSessionId`、报告、followupOwner、工单结束规则全部按单 executor 写死，需重写核心状态机，风险最大。
- C：复用既有 Ticket/Assignment/Executor/槽位/retry/worker 工具 scope；新增组、仓库与 peer 层；是风险与收益最平衡的。

**分阶段建议：**

1. 本次：仓库目录（GitLab）+ 组 + 多项目 GitLab + peer/共享目录 + 组结束/一次结果 + 面板/文档/测试；Gerrit 预留点落地。
2. 后续：Gerrit forge/Source 与多 forge 环境组合；组中途追加仓库工具；宿主端口分配/组级资源约定；组级独立页面与顺序依赖（proto 先发版再升业务仓库）。

**已确认并采用的默认（不阻塞实现）：**

- companion 仓库配置放在 GitLab Source 设置里（与主项目同处，保存重启）；组仅归一化后 >1 仓库时创建；共享目录在 `<stateDir>/groups/<group.name>`；`context` 角色的 Ticket 仍起 worker（只读、可参与讨论/读代码），而不是只读挂载。
- 显式 `repos` 权威：repo-bound 来源仓库必在列表且第一（未列则前置 `{ sourceRepo, role: 'context' }`，已列但不在第一则移到第一并保留声明的 role）；非 repo-bound 来源（飞书、飞书项目）不自动插入 `main` 或任何仓库，声明第一项为主 Ticket。单仓库结果（含 companion 单 Ticket）role 归一为 `change`。
- 主 Ticket 允许 `role` 为 `context`：它仍拥有来源 Thread、发 ack、承载组结果；`context` 只约束不写自己仓库、不绑评审单、写工具（仅允许自己仓库讨论上的 `gitlab_reply`）与评审单报告参数被拒。非主 `context` Ticket 只按 context 订阅、不发 ack。
- `answer` Ticket 允许出现在多仓库组（只读、不开 MR、`ready` 即 `completed`）；prompt 建议 answer 的每个仓库按实际只读声明为 `context`。
- `ticketCard` 只加 `repo_id`/`repo_role`（非 main 或组内）与 `group_id`（组内），不加 `primary`；`groupCard` 与面板 `TicketDetailView.group` 的 `primary` 指主 Ticket；候选/评估目录 `repositories[].primary` 仅指主仓库 `main`。
- `group_ended` 以 relay（`steer`，唤醒主 Session）交付，载荷 `{ kind: 'group_ended', group: <groupCard>, tickets: [ticket cards], note }`；主 Session 用任一成员 ticket id 发一次 result；渠道终止通知仅在存在 merge/closed 时按渠道合并成一条；全部 `completed`/`dropped` 时只发 `group_ended` relay 与一次 result（若规则不要求消息可跳过）。`group.ended.at` 取最后结束 Ticket 的 `ended.at`；`unfinished` 忽略 peer Input（含 ending event）。
- 组表名为 `group_record`；保留 companion id 为 `main`、`ci`、`issues`、`merge_requests`、`commits`；`gitlabKind.find` 的 `!n`/`#n` 只解析主仓库，Issue/MR URL 按仓库目录的项目路径匹配（未知项目不解析），companion 短形式 `web!12`/`web#12` 不解析。
- 未确认的延后项（不阻塞本次）：多 forge 环境/提示词组合、同 Source kind 多实例、组中途追加仓库工具、宿主端口分配、组级独立页面、跨 forge 原子合入；`gitlabKind.find` 对 companion 短形式与 `<repo>!<iid>` 的识别留待后续。

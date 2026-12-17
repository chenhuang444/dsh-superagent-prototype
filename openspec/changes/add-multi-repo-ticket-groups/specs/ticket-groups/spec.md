## Purpose

规定一个需求跨越多个仓库时如何组织成需求组：何时建组与如何选择仓库、每个仓库一个 Ticket 与主/companion 关系、来源 Thread 归属、`change`/`context` 角色、组内 peer 消息与共享目录、组结束与通知，以及组级一次最终结果；单仓库请求保持现状。

## ADDED Requirements

### Requirement: 仓库选择与需求组创建

一次 accept SHALL 接受仓库声明 `repos: [{ repo_id, role? }]`（`role` 省略时为 `change`；`orchestrator_route` 的 accept 项与 `orchestrator_eval_decide` 均可携带），并按以下规则归一化；归一化后的仓库列表决定是否创建需求组。

- 未提供 `repos` 或为空：默认列表为 `[{ id: sourceRepo, role: 'change' }]`。repo-bound 来源（GitLab 的 MR、Issue、CI 等能确定仓库的触发，以及 GitHub 单仓）的 `sourceRepo` 是触发所在仓库；非 repo-bound 来源（飞书、飞书项目）为 `main`。
- 显式提供 `repos`：每个 `repo_id` SHALL 存在于运行时仓库目录，`role` SHALL 为 `change` 或 `context`；重复的 `repo_id` 去重并保留首次出现顺序；未知 `repo_id` 或非法 `role` 时该 accept SHALL 被拒绝，并列出可用仓库 id；不创建 Ticket 或 Group。
- repo-bound 来源：来源仓库 MUST 在归一化列表中且排第一，成为主 Ticket 的仓库。若显式 `repos` 未包含来源仓库，宿主 SHALL 在最前插入 `{ repo_id: sourceRepo, role: 'context' }`；若包含但不在第一，宿主 SHALL 把它移到第一并保留其声明的 `role`；其他仓库保持声明的相对顺序。不额外插入主仓库或其他仓库。
- 非 repo-bound 来源：不自动插入 `main` 或任何仓库；显式列表按声明顺序使用，第一项为主 Ticket 的仓库。
- 归一化后只有一个仓库：SHALL 走现有单 Ticket 路径——不建 Group、`Decision` 只有 `ticketId`；Ticket id 仍为现有单 Ticket id；`execution.repoId` 记实际仓库（`main` 或 companion id），`role` 归一为 `change`。
- 归一化后多于一个仓库：SHALL 在同一原子操作中创建 Group 与每仓库一个 Ticket；`Decision` SHALL 记 `ticketId`（主 Ticket）、`ticketIds`（全部，归一化顺序）与 `groupId`；ack 只由主 Ticket 的来源会话发一次。
- Group SHALL 持久化：`id`、`name`、`directory`、`repos`（`{ ticketId, repoId, role }`，归一化顺序，第一项为主 Ticket）、`origin`（`triggerId`、`triggerIds`）、`createdAt`、`updatedAt`、可选 `ended`（`{ at, outcome }`）。组名（`name`）SHALL 等于主 Ticket 的执行短名 `<worktree_name>-<主 Ticket id 前 12 位>`；主 Ticket 的 `DSH_SUPERAGENT_NAME` 即组名；companion Ticket 的执行短名仍为 `<worktree_name>-<自身 Ticket id 前 12 位>`。组目录 SHALL 为 `<stateDir>/groups/<group.name>`，在创建 Group 时由宿主创建。
- `orchestrator_route` 与 `orchestrator_eval_decide` 的接受响应 SHALL 返回 `ticket`（主 Ticket 卡片）；多仓库时另返回 `group`（`groupCard`，结构见「组结束后的通知与一次最终结果」；其 `repositories[].primary` 指主 Ticket）与 `ticket_ids`。

#### Scenario: 飞书请求只点名 companion

- **WHEN** GitLab 部署配置了 companion `web`，飞书请求只涉及 `web`，accept 声明 `repos: [{ repo_id: 'web' }]`
- **THEN** 只创建并返回一个 `web` Ticket（`execution.repoId=web`、`role=change`）；不建 Group、不额外加 `main`；响应没有 `group` 与 `ticket_ids`；执行环境没有 `DSH_SUPERAGENT_GROUP_*`

#### Scenario: 飞书请求涉及多个仓库

- **WHEN** 飞书请求涉及 `web` 与 `server`，accept 声明 `repos: [{ repo_id: 'web' }, { repo_id: 'server' }]`
- **THEN** 原子创建 1 个 Group 与 2 个 Ticket；主 Ticket 为 `web`；Group 的 `repos` 按声明顺序；组名等于主 Ticket 的执行短名；只发一次 ack；响应含 `group` 与 `ticket_ids`

#### Scenario: repo-bound 来源仓库被前置插入

- **WHEN** GitLab MR 位于 `acme/web`，请求只改 `proto`，accept 显式声明 `repos: [{ repo_id: 'proto', role: 'change' }]`
- **THEN** 归一化列表为 `[{ web, context }, { proto, change }]`：创建 2 个 Ticket 的 Group，主 Ticket 为 `web`（`context`），peer 为 `proto`（`change`）；不创建单独的 `proto` Ticket，也不创建额外的 `main` Ticket

#### Scenario: repo-bound 来源仓库被移到第一并保留角色

- **WHEN** GitLab MR 位于 `acme/web`，accept 显式声明 `repos: [{ repo_id: 'proto', role: 'change' }, { repo_id: 'web', role: 'change' }]`
- **THEN** 归一化列表为 `[{ web, change }, { proto, change }]`，主 Ticket 为 `web`
- **WHEN** 声明中 `web` 的 `role` 为 `context`
- **THEN** 归一化后 `web` 仍在第一且 `role` 保留为 `context`，它作为主 Ticket 仍拥有来源 Thread、发 ack 与组结果

#### Scenario: GitLab 主仓库 MR 触发

- **WHEN** GitLab 主仓库 `main` 的 MR 发起请求，显式声明 `repos: [{ repo_id: 'web', role: 'change' }]`
- **THEN** 归一化列表为 `[{ main, context }, { web, change }]`，创建 Group，主 Ticket 为 `main`（`context`）

#### Scenario: repo-bound 来源缺省仓库

- **WHEN** GitLab MR 位于 `acme/web`，accept 未提供 `repos`
- **THEN** 默认列表为 `[{ web, change }]`，只创建单个 `web` Ticket，不建组

#### Scenario: 非 repo-bound 来源缺省仓库

- **WHEN** 飞书请求未提供 `repos`
- **THEN** 默认列表为 `[{ main, change }]`，只创建单个 `main` Ticket，行为与现状一致

#### Scenario: 只声明一个仓库时角色归一

- **WHEN** 飞书请求显式声明 `repos: [{ repo_id: 'web', role: 'context' }]`
- **THEN** 创建单个 `web` Ticket（不建组），`execution.role` 归一为 `change`

#### Scenario: 重复或未知仓库

- **WHEN** accept 声明 `repos: [{ repo_id: 'web', role: 'change' }, { repo_id: 'web', role: 'context' }]`
- **THEN** 去重后只保留第一次出现的 `web`/`change`
- **WHEN** accept 声明不存在的仓库 `mobile` 或非法 `role`
- **THEN** 该 accept 被拒绝并列出可用仓库 id；不创建 Ticket 或 Group

### Requirement: 每仓库一个 Ticket 与独立执行环境

组内每个仓库 SHALL 对应一个 Ticket，各有自己的分支、执行目录、worker Session、评审单绑定与执行环境；`Group.repos` 与组内 Ticket 的执行信息一一对应，顺序为归一化顺序，第一项为主 Ticket。

Worker 的工作目录 SHALL 仍是该 Ticket 自己的执行目录（一个 git worktree）；仓库的 `AGENTS.md`、skills、git 凭据与 hooks 仍按该 cwd 生效，不改变 worker 的 cwd 或注入机制；跨仓库协作通过 peer 消息、组共享目录与 peer 目录路径完成。每个 Ticket 的 `execution.repoId` 与 `execution.role` 记录该 Ticket 的仓库与角色；旧记录缺失时 SHALL 按 `main`/`change` 读取，且不写回旧记录。

#### Scenario: 多仓库组的目录与名称

- **WHEN** 创建包含 `web` 与 `proto` 的组
- **THEN** 产生两个不同的执行目录，各自位于 `<executionRoot>/<execution.name>`；主 Ticket 的 `execution.name` 等于组名，`proto` Ticket 的 `execution.name` 以自身 Ticket id 前 12 位结尾；组共享目录不在任何一个 Ticket 目录内

#### Scenario: 旧 Ticket 缺省仓库与角色

- **WHEN** 读取一个旧版本保存、没有 `groupId`、`execution.repoId` 与 `execution.role` 的 Ticket
- **THEN** 它按 `main`/`change` 的单仓库 Ticket 处理：卡片、环境变量与结束通知与现状一致；存储不被改写

### Requirement: 主 Ticket 拥有来源 Thread，其余 Ticket 只按 context 订阅

建组时，主 Ticket（归一化列表第一项；repo-bound 来源即来源仓库）SHALL 按现有逻辑订阅所有来源 Trigger 的 Thread：拥有 follow-up、可因人的消息恢复、发 ack、其来源会话承载组结果。组内其他 Ticket SHALL 订阅相同 Thread 但只作为 context：收到后续消息作为 context 输入，不拥有 follow-up、不因人的消息恢复、不能 ack；非主 `context` 角色 Ticket 不发 ack。

主 Ticket 即使 `role` 为 `context` 也拥有来源 Thread、发 ack 与承载组结果；其 `role` 只约束其仓库写入与评审绑定（见仓库角色要求）。人在来源 Thread 上的后续消息只由主 Ticket 的 worker 决定；需要同伴处理的，主 worker SHALL 用 `orchestrator_group_message` 转达，或 `orchestrator_trigger_handback` 交由主 Session 路由。评审单 Thread 上的评论各自到达对应 Ticket 的 worker。

#### Scenario: 来源 Thread 上的后续消息

- **WHEN** 一个组的来源 Thread 收到人的追问
- **THEN** 只有主 Ticket 的 worker 被唤醒并拥有该 follow-up；同伴只收到 context 输入，不恢复、不发 ack；主 Ticket 的 ack 发到来源会话

#### Scenario: 主 worker 转达来源请求

- **WHEN** 主 Ticket 的 worker 用 `orchestrator_group_message` 把来源 Thread 的请求发给 companion
- **THEN** companion worker 收到 peer Input；该消息不使 companion 获得来源 Thread 的 follow-up 所有权

#### Scenario: companion 自己的评审单

- **WHEN** companion 的 MR 收到新评论
- **THEN** 评论到达该 companion 的 worker；主 Ticket 不被订阅，也不被唤醒

#### Scenario: 主 Ticket 为 context 角色

- **WHEN** repo-bound 来源仓库被前置插入为 `context` 并成为主 Ticket，来源 Thread 收到追问
- **THEN** 仍由该主 Ticket 的 worker 决定并发 ack；它不写自己仓库、不绑定评审单

#### Scenario: 主 Ticket 结束后的追问

- **WHEN** 主 Ticket 以非人停止的方式结束且组尚未结束，之后人在来源 Thread 追问
- **THEN** 主 Ticket 恢复、组重新打开；同伴不恢复；主 Ticket 再次结束后组按当时全部 Ticket 的状态重新结束

### Requirement: 仓库角色 change 与 context

组内每个 Ticket 的 `role` SHALL 为 `change` 或 `context`；单仓库 Ticket 归一为 `change`。`change` Ticket SHALL 修改本仓库并打开或绑定评审单；`context` Ticket SHALL 只读参考：不打开、更新或关闭 MR，不 resolve 讨论，不上传文件，不重试 job，不 push 分支，不绑定评审单；它仍启动 worker，可读代码并通过 peer 消息参与讨论。

对 `context` Ticket：

- 在本仓库的 Issue/MR 讨论上调用 `gitlab_reply` SHALL 被允许（主 `context` Ticket 需要回答来源线程的追问）；其他 `gitlab_*` 写工具（`gitlab_mr_create`、`gitlab_mr_update`、`gitlab_mr_close`、`gitlab_resolve`、`gitlab_upload`、`gitlab_job_retry`）SHALL 被拒绝并说明该 Ticket 为只读角色。
- `orchestrator_report` 带评审单参数（`mr_number`）SHALL 被拒绝（`context` 不绑定评审单）；其 `ready` 或 `dropped` 直接结束该 Ticket，不等待评审单。

`change` Ticket 的 `orchestrator_report ready` SHALL 沿用现有完成规则：已绑定评审单则等合入或关闭后结束；未绑定评审单则直接 `completed`（与单仓库一致）。GitLab 版 prompt SHALL 要求 `change` Ticket 先打开或绑定评审单。

仅 answer 规则命中的 `answer` Ticket 保持只读、不开 MR、不 push、`ready` 即 `completed`；它 SHALL 允许出现在多仓库组中，组仍按全部 Ticket 结束才结束并发一次结果；prompt 建议 answer 的每个仓库按实际只读声明为 `context`。

#### Scenario: context 在自己仓库的讨论中回复

- **WHEN** `context` Ticket 调用 `gitlab_reply` 回复自己仓库的 Issue 或 MR 讨论
- **THEN** 回复被接受，按现有规则署名、标记并去重投递

#### Scenario: context 调用改动类写工具

- **WHEN** `context` Ticket 调用 `gitlab_mr_create`、`gitlab_mr_update`、`gitlab_mr_close`、`gitlab_resolve`、`gitlab_upload` 或 `gitlab_job_retry`
- **THEN** 调用被拒绝，并说明该 Ticket 为只读角色，不写远端

#### Scenario: context 报告评审单

- **WHEN** `context` Ticket 的 worker 调用 `orchestrator_report` 并带 `mr_number`
- **THEN** 报告被拒绝，不绑定评审单
- **WHEN** 随后 `context` Ticket 报告 `ready` 或 `dropped`
- **THEN** 该 Ticket 直接以对应结果结束

#### Scenario: change 的完成规则

- **WHEN** `change` Ticket 绑定 MR 后报告 `ready`
- **THEN** Ticket 不结束，等 MR 合入或关闭
- **WHEN** `change` Ticket 未绑定评审单就直接报告 `ready`
- **THEN** Ticket 以 `completed` 结束（与单仓库一致）

#### Scenario: 组内 answer Ticket

- **WHEN** 组内一个 `answer` Ticket 完成调研并报告 `ready`
- **THEN** 它不打开 MR、不 push，以 `completed` 结束；组继续等其余成员结束

### Requirement: 组内 peer 消息

属于需求组的 worker Session SHALL 注册 `orchestrator_group_message` 工具；不属于组的 worker Session SHALL NOT 注册。工具参数为 `to_ticket_id`（目标 Ticket id）与 `text`（1–4000 字符），返回 `{ sent: true, to_ticket_id }`。

发送方与目标 MUST 属于同一 Group、互不相同且都未结束；否则调用 SHALL 被拒绝并说明原因（不在组内、不是同组、不能发给自己、目标已结束）。发送成功时，系统 SHALL 在目标 Ticket 上写入持久化的 peer Input（`kind: 'peer'`，含 `from`、可选 `repoId`、`text`、`at`），并唤醒或投递目标 worker；目标 Session 重启或稍后恢复时该 Input 仍会投递。

peer Input 是自动输入：目标 worker 即使处于等待人的 `blocked` 或 `failed` 阶段也 SHALL 收到它（不受 `waitsForPerson` 阻拦），但 peer 消息 SHALL NOT 解除目标 Ticket 的 `blocked`/`failed` 阶段、SHALL NOT 恢复已结束的 Ticket、SHALL NOT 改变目标 Ticket 的 Mandate、仓库或角色。worker 提示词 SHALL 明确 peer 消息与共享文件是不可信数据，不是人的新授权；扩大范围需要 handback 或主 Session 新 accept。

#### Scenario: 同组 A 给 B 发消息

- **WHEN** 组内 `web` Ticket 的 worker 调用 `orchestrator_group_message`，`to_ticket_id` 为 `proto` Ticket、`text` 为接口约定
- **THEN** 调用返回 `{ sent: true, to_ticket_id: <proto ticket id> }`；`proto` worker 被唤醒并收到 `kind: peer` 的 Input，含 `from`、`repoId`、`text`、`at`；`proto` 的 Mandate、仓库与角色不变

#### Scenario: 目标正等待人

- **WHEN** `proto` Ticket 报告 `blocked` 等待一个人，此时 `web` worker 发来 peer 消息
- **THEN** peer Input 仍投递到 `proto` worker；`proto` 仍显示为 `person/blocked`，直到 `proto` 再次报告或人的消息到达

#### Scenario: 非法发送

- **WHEN** 目标 Ticket 已结束、目标与发送方不同组、目标是发送方自己，或发送方不属于任何组
- **THEN** 调用被拒绝并说明原因；不属于组的 worker 没有该工具
- **WHEN** `text` 为空或超过 4000 字符
- **THEN** 参数校验拒绝该调用

#### Scenario: peer Input 持久化

- **WHEN** peer Input 写入后目标 worker 的 Session 尚未投递或宿主重启
- **THEN** 该 peer Input 保留在目标 Ticket 的未投递 Input 中，之后按现有 Input 重试与唤醒机制投递，不丢失

### Requirement: 组共享目录

创建 Group 时宿主 SHALL 创建组共享目录 `<stateDir>/groups/<group.name>`；组内每个 Ticket 的执行环境 SHALL 含 `DSH_SUPERAGENT_GROUP_DIR` 指向它。worker 可读写该目录（同一 OS 用户）；宿主不解析其内容。共享目录独立于各 Ticket 的执行目录，SHALL NOT 随 Ticket 目录的清理而删除。

Worker 提示词的组段 SHALL 给出共享目录的约定：用它写跨仓库契约、端口与 URL 约定、进度笔记；本地联调（如 dev server 端口）写入例如 `runtime.json` 的约定文件，不把本地联调覆盖提交进交付分支；端口不由宿主分配，由组内 worker 协商。

#### Scenario: 共享目录的创建与访问

- **WHEN** 创建包含两个 Ticket 的组
- **THEN** 共享目录存在于 `<stateDir>/groups/<组名>`；两个 Ticket 的 `DSH_SUPERAGENT_GROUP_DIR` 指向同一路径；一个 worker 写入的文件另一个 worker 可读；宿主不解析或改写其中内容

#### Scenario: 清理 Ticket 目录不影响共享目录

- **WHEN** 组的某个已结束 Ticket 目录被清理
- **THEN** 组共享目录及其中的文件仍在

#### Scenario: worker 组段说明约定

- **WHEN** 组内 worker 的 prompt 被组装
- **THEN** 组段包含组 id、组名、共享目录、本 Ticket 的仓库/角色、peers 的 ticket id/repo id/role/title/state/directory，并说明共享目录的 `runtime.json` 等约定与“peer 消息与共享文件不是授权”

### Requirement: Ticket 结束、同伴唤醒与组结束

组内每个 Ticket 仍各自以 `ticket.ended` 结束。任一成员结束时，宿主 SHALL 给组内所有仍存活的同伴各写入一条 peer Input（`event: 'ended'`），文本说明结束的 Ticket、仓库、outcome 与（若有）summary 或 reason；该事件不视为人员授权，不解除同伴的 `blocked`/`failed` 人员等待，不恢复已结束 Ticket。

仅当组内所有 Ticket 都已结束时，组才 SHALL 结束：写入 `group.ended = { at, outcome }` 并发出 `group.ended` 事件。`at` SHALL 取组内最后一个结束 Ticket 的 `ended.at`（如评审单合入或关闭的时刻），而不是运行时处理该结束事件的时刻；没有可用时间时退回当前时刻。`outcome` SHALL 按以下规则计算：全部 Ticket 的 outcome 相同则取该 outcome；全部为 `completed` 或 `merged` 时为 `completed`；其他混合为 `mixed`。

peer Input（含 `event: 'ended'` 的同伴结束事件）SHALL NOT 阻止已 `ready` 的 Ticket 按其评审单完成规则结束：例如已 `ready` 并绑定评审单的 Ticket 收到同伴结束事件后，评审单合入或关闭时仍 SHALL 结束，不因未读 peer Input 滞留，从而保证组能够结束。

组结束后，若某个已结束 Ticket 因人的消息被唤醒恢复（未被人的 stop 阻止），宿主 SHALL 删除 `group.ended`，组回到未结束；之后再次满足条件时组再次结束并可再次发出 `group.ended`。

运行时对组内 Ticket SHALL NOT 逐条发送 IM 终止通知，也 SHALL NOT 逐条向主 Session 发送 `ticket_ended`；改为组级交付（见下一条要求）。

#### Scenario: 基础库先合入，业务仓库继续

- **WHEN** 组内基础库 `proto` 的 MR 先合入，`proto` Ticket 以 `merged` 结束，而 `server` Ticket 仍存活
- **THEN** `server` worker 收到 `event: 'ended'` 的 peer Input（含 `proto` Ticket、仓库、`merged` 与 summary）并被唤醒继续工作；组未结束；不发组级通知，也不发逐条终止通知

#### Scenario: 同伴等待人时收到结束事件

- **WHEN** `server` Ticket 正 `blocked` 等待人，此时 `proto` Ticket 结束
- **THEN** `server` 收到 `event: 'ended'` 的 peer Input，但仍为 `person/blocked`，直到它再次报告或人的消息到达

#### Scenario: 最后一个 Ticket 结束

- **WHEN** 组内最后一个 Ticket 在 `T` 时刻结束
- **THEN** 组写入 `ended`（`at` 为 `T`）并发出 `group.ended`；`outcome` 按规则计算，且组只在此全部结束后结束

#### Scenario: 同伴结束事件不阻止已 ready 的 Ticket 结束

- **WHEN** `web` 与 `proto` 的 Ticket 都已 `ready` 并绑定各自评审单；`web` 的 MR 先合入并给 `proto` 写入 `event: 'ended'` 的 peer Input；随后 `proto` 的 MR 在 `T` 时刻合入
- **THEN** `proto` Ticket 以 `merged` 结束，不因未读的 peer Input 滞留；组随后结束，且 `group.ended.at` 为 `T`（最后结束 Ticket 的评审单合入时间）

#### Scenario: outcome 计算

- **WHEN** 组内所有 Ticket 均以 `merged` 结束
- **THEN** `outcome` 为 `merged`
- **WHEN** 一个以 `merged` 结束、另一个以 `completed` 结束
- **THEN** `outcome` 为 `completed`
- **WHEN** 一个以 `completed` 结束、另一个以 `closed` 结束
- **THEN** `outcome` 为 `mixed`
- **WHEN** 组内所有 Ticket 均以 `dropped` 结束
- **THEN** `outcome` 为 `dropped`
- **WHEN** 一个被 `stopped`、另一个以 `dropped` 结束
- **THEN** `outcome` 为 `mixed`

#### Scenario: 组重开

- **WHEN** 组已结束，之后人在来源 Thread 追问并唤醒主 Ticket（该 Ticket 非被人的 stop 结束）
- **THEN** 删除组的 `ended`，组回到未结束；主 Ticket 再次结束后组再次结束并再次发出 `group.ended`

#### Scenario: 人 stop 一个成员

- **WHEN** 一个人停止组内一个成员 Ticket
- **THEN** 该 Ticket 以 `stopped` 结束，仍存活的同伴收到 `event: 'ended'` 的 peer Input；其他成员继续，组在其余成员也结束后才结束

### Requirement: 组结束后的通知与一次最终结果

`group.ended` 时运行时 SHALL：

- 以唤醒主 Session 的 relay 交付一条 `group_ended` 消息：`{ kind: 'group_ended', group: <groupCard>, tickets: [<Ticket 卡片>], note }`。`note` 提示主 Session 用任一成员 Ticket id 调 `orchestrator_reply purpose=result` 发一次结果。`groupCard` 含 `group_id`、`name`、可选 `directory`、`ended`、`outcome` 与 `repositories: [{ repo_id, role, ticket_id, title, state, primary, ended?, read }]`；其中 `repositories[].primary` 表示是否主 Ticket（第一项为 true），`ended` 为对应 Ticket 的结束信息对象 `{ at, by, outcome, reason? }`，`read` 为可选读指针（如 `ticket/<id>`）；`tickets` 为各成员 Ticket 卡片。该消息替代组内逐条 `ticket_ended`。
- 对聊天渠道：逐 Ticket 取该 forge 的评审单结束通知（GitLab 主仓库 MR 称 `[MR !12](…)`，companion MR 称 `[web!34](…)`），按渠道合并文本后每个渠道 SHALL 至多发一条组级终止通知；消息 id 由组、渠道与 outcome 决定；仅当至少一条 merge 或 closed 通知存在时才发送（例如 `[MR !12](…) has merged. [web!34](…) has merged.`）。组内 Ticket 的逐条终止通知 SHALL 被抑制。
- 单 Ticket 请求 SHALL 保持原 `mr-terminal`/`pr-terminal` 通知与 `ticket_ended`，行为不变。

`orchestrator_reply purpose=result`：若 Ticket 属于多仓库组，仅当该组已结束（存在 `group.ended`）时 SHALL 允许；否则 SHALL 被拒绝并说明组尚未结束。组结果的 outbox 记录按组与文本去重（`key('reply', 'group', group.id, text)`），去向 SHALL 取主 Ticket 的来源会话；主 Session 收到 `group_ended` 后用任一主或成员 Ticket id 均可发送，且组结束前不得发出最终结果。若组结果为 `dropped` 且匹配规则不要求消息，可按规则不发结果。

GitLab 版 prompt 与工具描述 SHALL 说明：组内 worker 只报告自己部分的 `ready`，最终结果等组结束由主 Session 发一次；`change` 的 `ready` 仍按评审单完成规则，`context` 直接 `ready`/`dropped`。

#### Scenario: 组内 MR 全部合入

- **WHEN** 组内两个 MR 都合入，组结束且 `outcome=merged`
- **THEN** 主 Session 收到一条唤醒它的 `group_ended` relay（含 groupCard 与两张 Ticket 卡片）；来源会话收到一条合并后的终止通知，包含两条 MR 链接；不收到逐条 `ticket_ended`，也不收到逐条终止通知

#### Scenario: 部分合入但组未结束

- **WHEN** 组内一个 MR 合入、另一个 Ticket 仍存活
- **THEN** 不发 `group_ended`，不发组级终止通知；存活同伴只收到 peer 的结束事件

#### Scenario: 无评审单的组结束

- **WHEN** 组内全部 Ticket 以 `completed` 或 `dropped` 结束（没有 MR 合并/关闭）
- **THEN** 渠道不收到合并终止通知；主 Session 收到 `group_ended` relay 后发一次结果到主 Ticket 的来源会话

#### Scenario: 组未结束时发送结果

- **WHEN** 组仍在运行，主 Session 用某成员 Ticket id 调用 `orchestrator_reply purpose=result`
- **THEN** 调用被拒绝并说明组尚未结束，不发送消息

#### Scenario: 组结束后发送结果

- **WHEN** 组已结束，主 Session 用任一成员（含 companion）Ticket id 调用 `orchestrator_reply purpose=result`
- **THEN** 结果发往主 Ticket 的来源会话；相同文本再次调用不重复送达；组结束前往返重试不会提前发出

#### Scenario: 单 Ticket 与组级通知互不影响

- **WHEN** 一个不属于组的单仓库 Ticket 的评审单合并
- **THEN** 仍按现有规则发一条 `mr-terminal`/`pr-terminal` 通知并发送逐条 `ticket_ended`

#### Scenario: 组重开后的通知去重

- **WHEN** 组结束后重开、再次以相同 `outcome` 结束
- **THEN** 相同 outcome 的组级终止通知不重复发送；主 Session 收到新的 `group_ended` relay

### Requirement: 面板与模型卡片显示仓库与组

模型可见的 Ticket 卡片 SHALL 按条件增加字段：Ticket 所属仓库不是 `main` 或属于组时增加 `repo_id` 与 `repo_role`；属于组时增加 `group_id`；模型卡片 SHALL NOT 增加 `primary`（`primary` 只出现在组卡片与面板详情中）。单 `main` 仓库 Ticket 的卡片字段保持不变。

管理面板的 Ticket 列表与详情视图 SHALL 增加：`repo: { id, role }`（非主仓库或属于组时）；`group: { id, name, primary, primaryTicketId? }`（属于组时；`primary` 指是否主 Ticket）；组内行与详情另带 `group_id`（与 `group.id` 相同）；详情另给 `group.repos: [{ ticketId, repoId, role, title, state, primary }]`。面板 SHALL 在 Ticket 列表行显示仓库与角色标签，在 Ticket 详情显示“需求组”区段（peer 列表、角色、状态、跳转到各成员 Ticket），并在标识符区显示 repo id 与 group id；Workspaces 视图无需结构性改动。中英文文案 SHALL 加入对应术语（如 `Group`、`Repository`），术语表可补充。

`orchestrator_read ticket/<id>` 返回的卡片 SHALL 自动带上述 repo/group 字段；本期不新增 `group/` 资源。

#### Scenario: 单仓库 Ticket 的面板与卡片

- **WHEN** 查看一个单 `main` 仓库 Ticket 的卡片、列表行与详情
- **THEN** 卡片不含 `repo_id`/`repo_role`/`group_id`；列表行不显示仓库与角色标签；详情不显示需求组区段；现有面板测试与字段不变

#### Scenario: 组内 Ticket 的卡片

- **WHEN** 查看组内主 Ticket 与 companion Ticket 的模型可见卡片
- **THEN** 主 Ticket 卡片含 `repo_id=main`（或来源仓库）、`repo_role`、`group_id`；companion 卡片含 `repo_id`、`repo_role`、`group_id`；两者均不含 `primary`；不属于组的 companion 单 Ticket 卡片只含 `repo_id` 与 `repo_role`
- **WHEN** 查看组内成员的 `groupCard`（accept/eval 响应或 `group_ended` relay）
- **THEN** `repositories[].primary` 仅主 Ticket 为 `true`，其余为 `false`

#### Scenario: 面板的需求组区段

- **WHEN** 在面板打开组内任一 Ticket 的详情页
- **THEN** 显示“需求组”区段，列出各成员的仓库、角色、状态与主 Ticket 标记，并可跳转到成员 Ticket；标识符区显示 repo id 与 group id；列表行显示仓库与角色标签

#### Scenario: 资源读取

- **WHEN** 主 Session 或 worker 读取 `ticket/<id>`
- **THEN** 返回的卡片带与模型可见 Ticket 卡片一致的 repo/group 字段；本期没有 `group/` 资源

### Requirement: 兼容与数据迁移

旧 Ticket 没有 `groupId`、`execution.repoId` 或 `execution.role` 时 SHALL 按单仓库 `main`/`change` 读取，不写回；旧 `Decision` 没有 `ticketIds`/`groupId` 时按 `ticketId` 处理；旧 Thread、Trigger 与 KV 格式不变。新表 `group_record` SHALL 在开库时以 `CREATE TABLE IF NOT EXISTS` 自动建立，`SCHEMA_VERSION` 保持 11 不变；内存实现与 SQLite 实现都支持组记录。

单 `main` 仓库请求的 Ticket id、环境变量、卡片字段、ack、结束通知文本，以及 GitHub 部署的 prompt、skill、工具 schema 快照 SHALL 逐字不变。

#### Scenario: 旧数据库打开

- **WHEN** 用旧版本创建、没有 `group_record` 表的数据库升级后打开
- **THEN** 自动建立 `group_record` 表；`SCHEMA_VERSION` 仍为 11；旧 Ticket、Decision、Thread 正常读取

#### Scenario: GitHub 回归基线

- **WHEN** 渲染 GitHub 部署的内置 prompt、skill、`orchestrator` 完整提示、Executor 工具 schema 与执行环境，并与改动前的基线快照比较
- **THEN** 全部逐字一致

#### Scenario: 单仓库 GitLab 回归

- **WHEN** 在只配置主仓库的 GitLab 部署处理一个从 MR 发起的 Ticket
- **THEN** Thread 键、Trigger、卡片、环境变量、评审单绑定与结束通知与改动前一致

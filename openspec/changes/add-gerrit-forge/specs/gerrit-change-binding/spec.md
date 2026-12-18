## Purpose

规定 Gerrit change 与工单的绑定规则：哪些 change 可以被认领、一工单一 change/仓库、来源 change 只评论、读取与跟随、目标分支与 topic、合并/放弃如何结束工单并通知其他渠道、跨 forge 的提交顺序，以及 v1 的改动范围限制。

## ADDED Requirements

### Requirement: 可绑定的 change 与认领规则

工单的 Gerrit change 认领（`claimChange`，供 `orchestrator_report` 的 `change_number` 与 `gerrit_upload` 后的绑定使用）SHALL 只接受以下两类 change：

- **来源 change**：工单 origin trigger 来自 Gerrit（`source === 'gerrit'`），其 `meta.repoId` 等于工单仓库 id、`meta.changeNumber` 等于该 change 的 `_number`；
- **宿主上传的 change**：`KV.gerrit.upload(ticketId, repoId)` 存在，且记录与该 change 的编号、仓库 id、项目名和 Change-Id 全部匹配。

其他 change SHALL 被拒绝，拒绝原因说明只接受来源 change 或宿主为该工单上传的 change。认领还 SHALL 校验：

- 工单存活（已结束则拒绝）；`context` 角色工单不绑定任何评审（拒绝并说明只读仓库）；工单仓库的 forge 必须为 Gerrit 且 `change.project` 与仓库项目匹配（忽略大小写；错误说明期望项目）；
- 同一 change 不得同时属于另一个打开工单（该 change 已被同仓库打开工单跟随则拒绝）；
- 同一工单在同一仓库只能跟随一个 change（已跟随另一个 change 则拒绝，错误列出）；
- change 已是 `MERGED`/`ABANDONED` 时校验通过但不绑定（下一轮轮询报告结束）；
- 认领不按 topic、分支名或提交者决定归属；不自动认领任何 change（见「不按 topic 自动认领与来源 change 只评论」）。

认领成功 SHALL 同步绑定 Thread：`bindThread(ticketId, {source:'gerrit', id: gerritThread(repoId, n)}, own)`，其中 `own = true` 当且仅当该 change 由宿主上传记录匹配（来源 change 为 `false`）；写入 Thread meta（`number`、`project`、`repoId`、`url`、可选 `changeId`/`topic`）。

`orchestrator_report` 带 `change_number` 时 SHALL 先读取该 change 并按上述规则认领，认领被拒绝则整次报告不生效；`context` 角色或 `answer` 工单带评审参数沿用现有拒绝规则。

#### Scenario: 认领来源 change

- **WHEN** 工单由 change 123 的点名评论发起，worker 调用 `orchestrator_report` 带 `change_number: 123`
- **THEN** 读取 change 123；项目匹配、是来源 change、无其他工单占用；绑定 Thread `gerrit:<repo>:123`（`own=false`）并记录报告

#### Scenario: 认领宿主上传的 change

- **WHEN** worker 已用 `gerrit_upload` 上传 change 456 并写入 `KV.gerrit.upload(ticketId, repoId)`，随后以 `change_number: 456` 报告
- **THEN** 记录匹配；以 `own=true` 绑定；报告成功

#### Scenario: 未记录的 change 被拒绝

- **WHEN** worker 报告一个由智能体账号上传、topic 相同但不在 `KV.gerrit.upload(ticketId, repoId)` 中的 change
- **THEN** 认领被拒绝，原因说明只接受来源 change 或宿主为该工单上传的 change；报告不生效、不绑定

#### Scenario: 项目不匹配

- **WHEN** 工单仓库为 `proto`，worker 报告 `widgets` 项目的 change 123
- **THEN** 认领被拒绝并指明 change 属于 `widgets` 而非 `proto`

#### Scenario: 已被另一个工单占用

- **WHEN** 工单 A 已跟随 change 100，工单 B 报告同一 change 100
- **THEN** 工单 B 的认领被拒绝，原因是该 change 已属于另一个打开工单

#### Scenario: context 或已结束工单

- **WHEN** `context` 角色工单报告 `change_number`，或已结束工单尝试认领
- **THEN** 报告/认领被拒绝；`context` 不绑定评审、不等待 change 结束

### Requirement: 一工单一 change/仓库、来源 change 只评论、不按 topic 自动认领

- 一个工单在同一 Gerrit 仓库 SHALL 至多跟随一个 change；该 change 是来源 change（只评论）或宿主上传的 change（可更新 patchset）。
- **来源 change 只评论**：由 Gerrit change 发起的工单（来源 change 即其 origin trigger 所指的 change）SHALL 只通过 `gerrit_reply`/`gerrit_resolve` 在该来源 change 上评论与解决，并把 `change_number` 指向它完成绑定；`gerrit_upload` SHALL 对该工单始终拒绝——无论来源 change 是否已绑定——不得新建 change，也不得向来源 change 上传 patchset。若 worker 的提交带有来源 change 或其他未记录 change 的 Change-Id，宿主 SHALL 通过 `ensureChangeId`/`pushAndFindChange` 拒绝；只有本工单 `KV.gerrit.upload` 记录的 change（同一 Change-Id）可以接收后续 patchset。非 Gerrit 来源（如飞书请求）的工单可在自己的 Ticket 分支上传一个新 change 并绑定它。
- **新工作另起工单**：人若要在现有 change 之外改代码，应另行发起请求（飞书等）；来源 change 工单本身只评论，不同时绑定第二个 change。
- **不按 topic 自动认领**：topic 只用于组内关联（见目标与 topic），不证明 change 归属；智能体上传的 change 只有在宿主成功记录并绑定后才属于工单；任何仅凭 topic/分支/提交者匹配的自动认领 SHALL NOT 发生（personal 共享账号下尤其不能据此把人的或他人的 change 当成工单的）。Change-Id 已属于未记录 change 时拒绝（除非当前 revision 恰为该提交，见上传恢复语义）。
- source change 的绑定与“显式采纳”：宿主上传记录建立后，该工单的 change 可被后续 patchset 更新；除此之外不存在按 topic/分支“采纳”他人 change 的路径。

#### Scenario: 来源 change 工单的上传被拒绝

- **WHEN** 工单由 change 123 上的点名评论发起（无论是否已绑定来源 change 123），worker 提交一个不含 Change-Id 或使用新 Change-Id 的 commit 并调用 `gerrit_upload`
- **THEN** 宿主拒绝并提示该工单的来源是 change 123、来源 change 只评论，应使用 `gerrit_reply`；不推送、不记录、不绑定任何新 change；`gerrit_reply`/`gerrit_resolve` 仍作用于来源 change 123

#### Scenario: 非 Gerrit 来源工单上传新 change

- **WHEN** 工单由飞书等非 Gerrit 请求发起（没有 Gerrit 来源 change）；worker 在 Ticket 分支上提交一个不含 Change-Id 的 commit 并调用 `gerrit_upload`
- **THEN** 宿主创建一个新 change 并绑定它（`own=true`）；此后 amend（保留记录的 Change-Id）再上传只更新该 change

#### Scenario: 同 topic 的他人 change 不被认领

- **WHEN** 某人手动上传了一个 topic 等于工单短名或组名的 change，工单没有对应来源 trigger 或上传记录
- **THEN** 该 change 不自动绑定到工单；智能体不回复/不更新它；报告该 change 会被拒绝

#### Scenario: 上传后新 patchset 仍属同一 change

- **WHEN** 工单已上传 change 456（记录 Change-Id），worker amend 提交（保留 Change-Id）后再次调用 `gerrit_upload`
- **THEN** 宿主向 change 456 上传新 patchset，仍只跟随该 change；不新建 change、不产生第二个绑定

#### Scenario: 试图再开一个 change

- **WHEN** 工单已跟随 change 456，worker 修改了 Change-Id 后调用 `gerrit_upload`
- **THEN** 宿主因本工单已跟随另一个 change 而拒绝（一工单一 change/仓库）；错误说明用原 Change-Id amend 或先处理原 change

### Requirement: 读取、跟随与 change 生命周期

- `readChange` SHALL 通过 `GET changes/<encoded project>~<n>?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS` 读取 change，宽松解析 `project`、`_number`、`status`、`topic`、`owner`、`current_revision`、`current_revision_number`、`messages`、`labels`、`updated`/`submitted` 等；单条坏消息被跳过，不使整条 change 失败。
- 工单跟随的 change SHALL 在每轮轮询中被读取（见 `gerrit-source`）：`MERGED` 关闭为 merged、`ABANDONED` 关闭为 closed、restore 后恢复跟随；新 patchset（同 Change-Id）保持原绑定与 Thread；新的点名评论继续到达 worker。
- `changesOf(ticket, open?)` 列出工单跟随的 Gerrit change（仓库、编号、Thread key）；`changeOf(ticket)` 给出卡片上的 `change_number`（最后打开的 follow，否则最后 follow）；`reviewOf`/`REVIEW_KEYS` 对 `gerrit:<n>`/`gerrit:<repo>:<n>` 返回 `change_number`。
- 结束规则：`change` 工单报告 `ready` 且已绑定 change 时 SHALL 等该 change 合并或放弃后才结束；未绑定 change 的 `ready` 直接 `completed`（与 GitLab 一致，prompt 要求先上传/绑定）；`context` 不绑定评审、`ready`/`dropped` 直接结束；`answer` 不上传、`ready` 即完成。

#### Scenario: 新 patchset 保持绑定

- **WHEN** 工单跟随 change 456，worker 上传 patchset 2 后评审者在 change 上留下点名评论
- **THEN** Thread 仍为 `gerrit:<repo>:456`；评论作为新 Trigger 到达该工单 worker；不产生新工单或新绑定

#### Scenario: 未绑定 change 的 ready

- **WHEN** `change` 工单未上传/未绑定任何 change 就调用 `orchestrator_report ready`
- **THEN** 工单按现有规则直接结束为 `completed`（不等待评审）；prompt 要求 change 工单先上传或绑定

#### Scenario: 卡片上的 change 编号

- **WHEN** 工单绑定 change 12 后出现在卡片或 `orchestrator_read ticket/<id>`
- **THEN** 卡片含 `change_number: 12`；其 worker 的 `orchestrator_report` 评审参数为 `change_number`

#### Scenario: 已结束的 change 不绑定

- **WHEN** worker 报告一个已经 MERGED/ABANDONED 的 change（来源或记录匹配）
- **THEN** 认领校验通过但不建立新的绑定；下一轮轮询按状态结束对应工单

### Requirement: 目标分支、topic 与改动范围

- `gerrit_upload` 的目标分支 SHALL 固定为工单仓库的默认分支（setup 解析的 `repo.defaultBranch`，即项目 HEAD；未知时上传报错）；SHALL NOT 支持选择其他分支、读取 `.gitreview`/跟踪分支/远端地址，也不支持 `--branch`/`--remote`/`--topic` 参数。
- change 的 topic SHALL 由宿主计算：工单属于需求组时用组名（`Group.name`；runtime/Source 上下文提供），否则用工单短名 `ticket.execution.name`；组内所有 Gerrit change 共享同一 topic；worker 不得自行设置或修改 topic。
- 一次上传 SHALL 只包含一个非 merge 提交（相对于默认分支），由宿主校验（见 `gerrit-host-upload`）；不支持一次上传多个提交、merge 提交或空提交。
- 不修改仓库的 remote、hooks、`.gitreview` 或 push 脚本；不执行仓库自带的 push 脚本。

#### Scenario: 默认目标分支

- **WHEN** Gerrit 项目默认分支为 `release/2.0`（由 HEAD 解析），worker 在 Ticket 分支上提交一个 commit 后调用 `gerrit_upload`
- **THEN** 宿主推送到 `refs/for/release/2.0%topic=<topic>`；不读取 `.gitreview` 或当前分支的跟踪远端

#### Scenario: 需求组的共享 topic

- **WHEN** 一个需求组含 Gerrit 仓库 `gerrit` 与 `proto` 两个 change Ticket，组名为 `fix-date-1a2b3c4d5e6f`
- **THEN** 两个 `gerrit_upload` 上传的 change 都带 `topic=fix-date-1a2b3c4d5e6f`；worker 的 `$DSH_SUPERAGENT_GERRIT_TOPIC` 等于组名

#### Scenario: 单工单的 topic

- **WHEN** 不属于组的 Gerrit 工单短名为 `fix-date-1a2b3c4d5e6f`
- **THEN** 上传的 change 带 `topic=fix-date-1a2b3c4d5e6f`

#### Scenario: 多提交被拒绝

- **WHEN** worker 在目标分支之上提交了两个非 merge commit 后调用 `gerrit_upload`
- **THEN** 宿主拒绝并说明只接受一个提交；不推送

### Requirement: 结束与通知

- 工单因跟随的 change 合并/放弃结束时，Gerrit Source SHALL 更新状态并按既有 `followsDone` 规则结束工单（`merged`/`closed`）。
- 结束通知（`changeEndNotices`）SHALL 只发给工单的**非 Gerrit 渠道**（如飞书、GitLab 渠道），每个渠道一条；Gerrit 渠道自身 SHALL NOT 收到其 change 的结束通知（页面已显示结果）。`context` 工单不绑定评审、不发评审结束通知。
- 通知取最后关闭的 own（宿主上传）change，否则最后关闭的跟随 change；文本按请求语言（含汉字且无假名用中文，否则英文）：
  - 合并：`[<name>](url) 已合并。` / `[<name>](url) has merged.`
  - 关闭：`[<name>](url) 已关闭，未合并。` / `[<name>](url) was closed without merging.`
  - 链接为该 change 的 Gerrit 页面；`<name>` 统一为 `!<n>`（主仓库，可省略仓库前缀）或 `<repo>!<n>`（非主仓库，如 `web!12`/`gerrit!12`，MUST 带仓库 id 前缀以区分同组 change）；结束通知、Thread 标题、工具拒绝、渠道链接、prompt/skill 与文档使用同一记法（`find` 的输入仍接受 `12345`/`#12345`）。
- 通知 id 按 change/仓库、渠道来源、渠道地址与 outcome 幂等；重启/重试不重复发送；需求组内各 Ticket 的通知由组层按渠道合并为一条（`add-forge-connections`）。
- 单 Gerrit 渠道的来源工单：change 合并/放弃后工单结束，无额外 Gerrit 通知；`ticket_ended`/`group_ended` 与一次结果流程不变。

#### Scenario: 飞书来源的工单合并

- **WHEN** 从飞书话题发起的 Gerrit 工单，其 change 123 被 Submit
- **THEN** 飞书话题收到一条中文通知 `[!123](<url>) 已合并。`（非主仓库为 `[<repo>!123](<url>)`）；Gerrit change 上没有额外通知；工单以 merged 结束

#### Scenario: 放弃 change

- **WHEN** 人 abandon 了工单跟随的 change
- **THEN** 工单以 closed 结束；非 Gerrit 渠道收到一条“已关闭，未合并”的通知；Gerrit 渠道无通知

#### Scenario: 重复事件不重发

- **WHEN** 由于重启或游标回退，同一合并结果被处理两次
- **THEN** 通知 id 相同，非 Gerrit 渠道只收到一条

#### Scenario: 混合组内通知合并

- **WHEN** 组内 GitLab MR `!12` 与 Gerrit change（副连接主仓库 `gerrit` 的 7）都合并，来源为飞书
- **THEN** 飞书收到组层合并的一条通知，含两个评审单的名称（Gerrit 非主仓库名带 `gerrit` 前缀）与链接；Gerrit 渠道无额外通知；主 Session 收到一次 `group_ended` 并发出一次结果

### Requirement: 跨 forge 提交顺序与人工合并

- v1 SHALL NOT 自动协调跨 forge（或跨仓库）的提交/合入顺序；组只在全部 Ticket 结束后结束，一个 Ticket 结束以 peer ending event 唤醒存活同伴；基础库/共享库 change 需人等 Submit/发布后，消费方 worker 再继续；prompt、skill 与文档说明。
- 同 Gerrit 实例的多个 change 共享 topic 时，可使用实例的 `submitWholeTopic` 由 Gerrit 整组提交（运营选项，宿主不设置、不依赖）；跨 forge 顺序由人决定；宿主 SHALL NOT 自动 Submit、abandon 或 merge 任何 change。
- 跨 forge 组（GitLab + Gerrit）SHALL 允许各 Ticket 按本仓库 forge 使用自己的 change/context 角色、评审、工具与结束规则；组规则（peer 消息、共享目录、组结束、一次结果）与 forge 无关。

#### Scenario: 基础库 change 等待提交

- **WHEN** 组内 Gerrit 基础库 Ticket 已 ready 并等待人 Submit，GitLab 消费方 Ticket 仍在工作
- **THEN** 基础库 Ticket 保持等待（不自行 Submit）；消费方不因组未结束而结束；人 Submit 后 Gerrit Ticket 结束并以 peer 事件唤醒 GitLab Ticket，消费方继续并开自己的 MR

#### Scenario: 跨 forge 顺序由人决定

- **WHEN** 组内 GitLab MR 与 Gerrit change 都 ready
- **THEN** 宿主不自动合并/提交任一评审单；文档与提示词说明由人决定合入顺序；`submitWholeTopic` 仅作为同一 Gerrit 实例的运营选项说明，不跨 forge 生效

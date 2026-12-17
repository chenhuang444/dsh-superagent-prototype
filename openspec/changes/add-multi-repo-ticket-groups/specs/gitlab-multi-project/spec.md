## Purpose

规定 GitLab 在部署配置多个项目后的可观察行为：按仓库区分的 Thread、Trigger、Channel 与 KV 标识，多仓库轮询，按仓库的评审单绑定与 CI，按仓库作用域的 worker 工具与只读资源，以及评估/路由看到的仓库目录；主仓库与单项目部署的行为保持不变。

## ADDED Requirements

### Requirement: 按仓库区分的 Thread、Trigger 与 Channel 标识

GitLab 的 Thread、Trigger 与回复地址 SHALL 按仓库区分，主仓库保持现有格式：

| 情形 | Thread id | Thread key |
| --- | --- | --- |
| 主仓库 MR / Issue | `mr:<iid>` / `issue:<iid>` | `gitlab:mr:<iid>` / `gitlab:issue:<iid>` |
| companion MR / Issue | `<repoId>:mr:<iid>` / `<repoId>:issue:<iid>` | `gitlab:<repoId>:mr:<iid>` / `gitlab:<repoId>:issue:<iid>` |
| 主仓库默认分支 CI | `ci:<branch>` | `gitlab:ci:<branch>` |
| companion 默认分支 CI | `ci:<repoId>:<branch>` | `gitlab:ci:<repoId>:<branch>` |

- companion 的 Trigger SHALL 在 `meta.repoId` 记录仓库 id，其 Trigger id SHALL 含仓库前缀（如 Issue/MR 的 `<repo>:<iid>`，note 已含带仓库的 Thread，CI 含带仓库的 Thread 或 `branch:<repo>:<branch>`）；主仓库的 Trigger 不写 `meta.repoId`，id 格式不变。
- companion 的 Channel 地址 SHALL 增加 `repo: <repoId>` 与 `project: <projectPath>`；主仓库地址保持现状。companion 的链接与标签 SHALL 指向该仓库项目（如 `web!12`、`web#12`），主仓库仍为 `!12`、`#12`。
- 主仓库的 KV 键保持现状：`gitlab-stream:<stream>`、`gitlab-branch-ci`、`gitlab-mr-ci:<iid>`；companion SHALL 使用独立键 `gitlab-repo-stream:<repo>:<stream>`、`gitlab-repo-branch-ci:<repo>`、`gitlab-repo-ci:<repo>:<iid>`。Thread 的 note 游标键 `gitlab-cursor:<thread>` 按含仓库的 Thread 自然区分。
- GitLab Source SHALL 接受上述所有 Thread id 形式作为合法订阅与检查输入；不符合形式的 Thread 仍只影响该 Thread 的错误。
- GitLab 的搜索：`!n`、`#n` 只解析主仓库；Issue/MR URL 在提供部署仓库目录时按规范化项目路径匹配对应仓库；companion 短形式 `web!<iid>`/`web#<iid>` 不解析（详见「搜索与兼容边界」）。

#### Scenario: 主仓库 MR 的标识与现状一致

- **WHEN** 主仓库 `acme/app` 的 MR !12 产生 Trigger
- **THEN** Thread 为 `gitlab:mr:12`、`meta.repoId` 不存在、Channel 地址不含 `repo`/`project`、Trigger id 与改前一致；链接标签为 `!12` 且指向主项目

#### Scenario: companion MR 的标识

- **WHEN** companion `web`（`acme/web`）的 MR !12 产生 Trigger
- **THEN** Thread 为 `gitlab:web:mr:12`（key 为 `gitlab:web:mr:12`）；Trigger `meta.repoId=web`，id 含 `web:12`；Channel 地址含 `repo=web` 与 `project=acme/web`；链接指向 `https://gitlab.example.com/acme/web/-/merge_requests/12`，标签为 `web!12`

#### Scenario: 同号 MR 不互相覆盖

- **WHEN** 主仓库与 companion `web` 各有一个 MR !12，且 `web` 还有默认分支 CI
- **THEN** 分别得到 `gitlab:mr:12`、`gitlab:web:mr:12` 与 `gitlab:ci:web:<branch>` 三个独立 Thread；各自的 Trigger、游标与 CI 指纹互不覆盖

#### Scenario: companion 的默认分支 CI Thread

- **WHEN** `web` 的默认分支 `main` 流水线失败
- **THEN** Thread 为 `gitlab:ci:web:main`，而不是主仓库的 `gitlab:ci:main`

#### Scenario: 接受 companion Thread 形式

- **WHEN** 订阅或检查 `gitlab:web:mr:12`、`gitlab:web:issue:3`、`gitlab:ci:web:main`
- **THEN** 被视为合法的 GitLab Thread id；`gitlab:web:12` 等非法形式被拒绝并给出正确形式

### Requirement: 多仓库轮询

GitLab Source 每轮 SHALL 遍历本次部署的仓库目录（`Deployment.repos`，主仓库在前）：逐仓库读取自各仓库游标以来更新的 Issue 与 MR 及其新评论、打开工单所跟随 MR 的流水线、订阅的 Thread，以及启用 `observeCi` 时各仓库默认分支的流水线。观察开关（接收新 Issue、MR、评论、默认分支流水线）SHALL 对各仓库生效。

只配置主仓库的部署，其轮询顺序与请求路径 SHALL 与现状一致。某个仓库的读取失败 SHALL 只记录在该仓库或该 Thread 上，不阻止主仓库与其他 companion 的读取；失败仓库的游标不前进，下一轮重试；连续失败达到阈值后健康项报错，恢复后清除，阈值与现有相同。各仓库的列表游标、Thread 游标、MR 流水线指纹与默认分支 CI 状态 SHALL 相互独立。

#### Scenario: 轮询三个仓库

- **WHEN** 部署仓库目录为 `main`、`web`、`proto`，`observeIssues`/`observeMergeRequests`/`observeComments`/`observeCi` 打开，三个仓库各有新 Issue、MR、评论与默认分支流水线
- **THEN** 三个仓库的 Trigger 均被接收，各自使用自己的 Thread 键、Trigger id 与游标；主仓库的 Thread 与键保持现状

#### Scenario: 单仓库部署保持现状

- **WHEN** GitLab 部署只配置主仓库并轮询一轮
- **THEN** 轮询步骤顺序与请求路径与改动前一致（只读取主仓库一次）

#### Scenario: companion 读取失败不影响其他仓库

- **WHEN** 轮询中 `web` 的 MR 列表返回 500，而主仓库与 `proto` 正常
- **THEN** 主仓库与 `proto` 的读取与 Trigger 正常完成；`web` 的游标不前进、下一轮重试，失败记在 `web` 或对应 Thread 上；连续失败达到 `failuresBeforeError` 后健康项报错，恢复后清除

#### Scenario: 各仓库流水线状态独立

- **WHEN** 主仓库与 `web` 各有一个 MR !5 的流水线变化
- **THEN** 主仓库的 CI 指纹与 revision 使用 `gitlab-mr-ci:5`，`web` 使用 `gitlab-repo-ci:web:5`；两者互不影响，各自产生自己的 Trigger

### Requirement: 评审单绑定、卡片与结束通知按仓库

Ticket 的 `execution.repoId`（缺省 `main`）SHALL 决定其评审单所在仓库：读取 MR、认领、观察、关闭、流水线读取与结束通知都按该仓库执行。候选认领 SHALL 校验 MR 的 `source_project_id` 等于 Ticket 所在仓库的项目 id；按分支自动认领时，只有与 MR 同仓库的 Ticket 才是候选，因此不同仓库的同名分支或同号 MR 不会互相绑定。来源 MR 的绑定 SHALL 同时匹配来源 Trigger 的仓库、iid 与 Ticket 的仓库。

Ticket 的评审单编号（`mr_number`）SHALL 能从两种 Thread 形式（`gitlab:mr:<iid>` 与 `gitlab:<repo>:mr:<iid>`）解析；模型可见的 Ticket 卡片按 ticket-groups 的要求按条件增加 `repo_id`/`repo_role`/`group_id`（不加 `primary`）。MR 流水线读取与 Thread 上的 CI 事实 SHALL 使用该 Ticket 仓库的 MR。

结束通知 SHALL 按 MR 所在仓库生成链接与名称：主仓库 MR 仍称 `MR !<iid>`；companion MR 称 `<repoId>!<iid>`（如 `web!12`），链接指向该仓库的项目页面。组内 Ticket 的结束通知由组级合并规则发送（见 ticket-groups）；单 Ticket 时主仓库通知与现状一致。

#### Scenario: companion Ticket 绑定自己仓库的 MR

- **WHEN** `web` Ticket 的 worker 用 `mr_number: 12` 报告一个由智能体账号在 `acme/web` 上打开的 MR !12
- **THEN** 绑定到 `gitlab:web:mr:12`，Ticket 开始跟随该 Thread；主仓库的同号 MR 不受影响

#### Scenario: 拒绝其他仓库的 MR

- **WHEN** `web` Ticket 报告一个位于主仓库 `acme/app` 的 MR !12，或一个由他人上传的 MR
- **THEN** 报告被拒绝，原因说明 MR 不属于该 Ticket：需是来源 MR，或是智能体账号从该 Ticket 仓库、分支末段等于 `DSH_SUPERAGENT_NAME` 的 MR

#### Scenario: 同名分支不跨仓库误绑

- **WHEN** 主仓库与 `web` 各有一个由智能体账号打开、源分支末段相同的 MR，`web` Ticket 正在该分支上工作
- **THEN** 自动认领只匹配 `web` Ticket 与 `web` 的 MR；主仓库的 MR 不会绑定到 `web` Ticket

#### Scenario: companion 的 MR 合入与结束通知

- **WHEN** 一个单仓库 `web` Ticket 的 MR `web!12` 合入
- **THEN** Ticket 以 `merged` 结束；非 GitLab 渠道收到一条通知，正文含 `[web!12](https://gitlab.example.com/acme/web/-/merge_requests/12)` 并说明已合并/已关闭；主仓库 Ticket 仍收到 `[MR !12](…)` 形式的通知

#### Scenario: 卡片与评审单编号

- **WHEN** 读取 `web` Ticket 的卡片
- **THEN** `mr_number` 来自 `gitlab:web:mr:12`；卡片含 `repo_id=web` 与 `repo_role`（组内时另有 `group_id`；模型卡片不含 `primary`）

#### Scenario: 主仓库评审单行为不变

- **WHEN** 只配置主仓库的 GitLab 部署处理 MR !34 的绑定、CI 与结束通知
- **THEN** Thread 键、评审单编号、结束通知的文本、id 与链接均与改动前一致

### Requirement: 按仓库作用域的 worker 工具

GitLab 的读写调用 SHALL 能按仓库绑定到对应项目，未指定仓库时默认主仓库。worker 的 `gitlab_*` 工具 SHALL 只作用于该 Ticket 自己仓库的 Issue 与 MR：作用域只包含该 Ticket 的 Channel、来源 Trigger 与跟随 Thread 中属于该仓库的项；创建 MR、更新/关闭 MR、回复、resolve、上传与重试 job 都使用该仓库的项目 id、默认分支与页面 URL。

`gitlab_mr_create` SHALL 在 Ticket 自己的仓库打开 MR；`context` 角色只允许在自己仓库的讨论上使用 `gitlab_reply`，其他 `gitlab_*` 写工具被拒绝（见 ticket-groups 的仓库角色要求）。主 Session 的回复与通知仍按各自 Thread 的仓库寻址。

#### Scenario: companion Ticket 的工具有效范围

- **WHEN** `web` Ticket 调用 `gitlab_reply` 回复 `web` 的 MR 讨论，或调用 `gitlab_mr_create` 从自己的分支开 MR
- **THEN** 请求发往 `acme/web` 的项目；新 MR 的源项目为 `web`，目标分支默认取 `web` 的默认分支；返回的 `mr_number` 与链接指向 `web`

#### Scenario: 跨仓库写入被拒绝

- **WHEN** `web` Ticket 尝试在它没有来源、未跟随的主仓库 MR 或 Issue 上调用 `gitlab_reply`、`gitlab_mr_update` 或 `gitlab_mr_close`
- **THEN** 调用被拒绝，并说明该 Issue/MR 不是这个 Ticket 的 GitLab Thread

#### Scenario: 上传与 job 重试按仓库

- **WHEN** `web` Ticket 调用 `gitlab_upload` 或 `gitlab_job_retry`
- **THEN** 上传与 job 查询/重试发往 `web` 的项目；仅当 job 属于该 Ticket 的仓库且属于其 MR/分支时才会重试

#### Scenario: 主仓库工具有效范围不变

- **WHEN** 主仓库 Ticket 调用 `gitlab_*` 工具
- **THEN** 请求仍发往主项目，作用域、标记、签名与去重行为与改动前一致

### Requirement: 按仓库的只读资源与评估读取

`orchestrator_read` 的 GitLab 资源 SHALL 支持仓库前缀：主仓库仍是 `gitlab/issues/<iid>`、`gitlab/merge_requests/<iid>`、`gitlab/commits/<sha>/pipelines` 及它们的子路径；companion 为 `gitlab/<repoId>/<resource>`（如 `gitlab/web/merge_requests/12/notes/1`、`gitlab/web/commits/<sha>/pipelines`）。路径首段匹配已配置的仓库 id（含 `main`）时 SHALL 优先按该仓库解析；由于 `issues`、`merge_requests`、`commits` 是保留 id（见 repo-catalog），主仓库路径不会被 companion 遮蔽。分页的 `next_resource` SHALL 保留仓库前缀。

`orchestrator_eval_read` SHALL 接受可选 `repo` 参数（仅用于 `file` 与 `directory`），默认取候选的来源仓库（repo-bound 来源），否则 `main`；读取使用该仓库的默认分支。评估读取某个 Trigger 的 Thread 上下文 SHALL 按 Trigger 的 `meta.repoId` 读取对应仓库；`orchestrator_read` 的 `thread/<key>` 等按 Thread 自然区分仓库。

#### Scenario: 读取 companion 原始资源

- **WHEN** 主 Session 读取 `gitlab/web/merge_requests/12` 或 `gitlab/web/merge_requests/12/notes/2`
- **THEN** 通过 `web` 的项目读取该 MR 或评论页；`next_resource` 仍以 `gitlab/web/` 开头

#### Scenario: 主仓库资源路径不变

- **WHEN** 读取 `gitlab/merge_requests/12` 或 `gitlab/issues/3`
- **THEN** 仍读取主仓库；即使存在 companion，路径语义不变

#### Scenario: 评估按仓库读取文件

- **WHEN** 评估在 GitLab `web` MR 的候选中调用 `orchestrator_eval_read` 读取 `README.md` 且未给 `repo`
- **THEN** 读取 `web` 默认分支的 `README.md`
- **WHEN** 同一评估传入 `repo: 'proto'`
- **THEN** 读取 `proto` 默认分支的对应文件；传入未知仓库或把 `repo` 用于非 file/directory 读取时被拒绝

#### Scenario: Thread 上下文按 Trigger 仓库读取

- **WHEN** 评估一个 `web` MR 上的 Trigger
- **THEN** 其初始 Thread 窗口与 `root`/`parent`/`thread` 读取都使用 `web` 的项目；主仓库 Trigger 仍读取主项目

### Requirement: 多仓库评估与路由的仓库目录

仅当 `Deployment.repos` 多于一个仓库时，候选卡与 `orchestrator_eval` 的响应 SHALL 增加 `repositories: [{ id, forge, project, description?, primary, default_branch? }]`：`primary` 为 `true` 仅表示该仓库是部署主仓库 `main`（其余为 `false`），与来源仓库或主 Ticket 仓库无关。仅 repo-bound 来源（GitLab 的 MR、Issue、CI 等能确定仓库的 Trigger）SHALL 同时给出 `source_repo`（来源仓库 id）；非 repo-bound 来源（飞书、飞书项目）不出现 `source_repo`。单仓库部署不出现这两个字段，旧 payload 保持不变。

`orchestrator_route` 的 accept 项与 `orchestrator_eval_decide` SHALL 接受 `repos: [{ repo_id, role? }]`；归一化与拒绝规则按 ticket-groups 的「仓库选择与需求组创建」执行；`orchestrator_eval_read` 按上一条要求接受 `repo`。路由与评估结果 SHALL 返回主 Ticket 卡片；多仓库时另返回 `group`（`groupCard`：`group_id`、`name`、`repositories: [{ repo_id, role, ticket_id, title, state, primary, ended?, read }]` 等，`repositories[].primary` 指主 Ticket）与 `ticket_ids`。

GitLab 版 `admission` prompt SHALL 说明仓库选择：先判断请求涉及哪些仓库；明确点名仓库、路径、包名或 URL 时直接匹配，否则按 `description` 与有界只读确认；方向不确定或跨仓库方向未定时忽略，不猜；`change` 为要改并开评审单的仓库，`context` 为只读参考；repo-bound 来源必须把来源仓库列入且排第一（宿主会补齐/前置为 `context` 或移到第一）；非 repo-bound 来源把主要改动仓库排第一；显式列表即最终列表；一条消息只产生一个组或一个 Ticket；answer 类请求建议按实际只读声明 `context`。GitLab 版 `dispatch`/`orchestrator`/`replies` prompt 与工具描述 SHALL 说明组与仓库、组结束后才发结果、worker 只报告自己部分的 `ready`。共享的 GitHub 版 prompt 不改，GitHub 快照保持不变。

#### Scenario: 多仓库部署的候选卡与评估载荷

- **WHEN** 部署仓库目录为 `main`、`web`、`proto`，一个 GitLab `web` MR 触发候选
- **THEN** 候选卡与 `orchestrator_eval` 含 `repositories`：`main` 的 `primary=true`，`web` 与 `proto` 的 `primary=false`，并含各自 `project`、`forge` 与可选 `description`/`default_branch`；另含 `source_repo: 'web'`

#### Scenario: 飞书候选的仓库目录

- **WHEN** 同一部署收到飞书候选
- **THEN** 候选卡与 `orchestrator_eval` 含 `repositories`，但不含 `source_repo`

#### Scenario: 单仓库部署的旧 payload

- **WHEN** 一个只配置主仓库的 GitLab 部署或 GitHub 部署产生候选
- **THEN** 候选卡与 `orchestrator_eval` 不含 `repositories` 或 `source_repo`，字段与改动前一致

#### Scenario: 路由/评估声明仓库与响应

- **WHEN** GitLab `web` MR 的 accept 声明 `repos: [{ repo_id: 'proto', role: 'change' }]`
- **THEN** 归一化为 `[{ web, context }, { proto, change }]`，创建组；响应含主 Ticket（`web`）卡片、`ticket_ids` 与 `group`（`group_id`、`name`、`repositories` 含各 `repo_id`/`role`/`ticket_id`/`state`/`title`）
- **WHEN** 声明未知仓库 `mobile`
- **THEN** 该 accept 被拒绝并列出可用仓库 id，不创建 Ticket

#### Scenario: prompt 与回归

- **WHEN** 检查 GitLab 版 Admission、Dispatch、Replies 与 worker 组段
- **THEN** 包含仓库目录、来源仓库排第一、组与 `group_ended` 后发结果、worker 只报自己 `ready` 等说明；GitHub 部署的内置 prompt、skill 与工具 schema 快照不变

### Requirement: 搜索与兼容边界

GitLab 的搜索 SHALL 把 `!n`、`#n` 解析为主仓库的 Issue/MR Thread。Issue/MR 的页面 URL（含主机、项目路径、`/-/issues|merge_requests/<iid>` 与可选的 note/query 片段）在提供部署仓库目录时 SHALL 按规范化项目路径匹配对应仓库：匹配主仓库返回主仓库 Thread，匹配 companion 返回 companion Thread，未知项目不返回 Thread；没有仓库目录的旧调用 SHALL 仍把 URL 解析为主仓库 Thread。companion 的短形式 `<repo>!<iid>` 与 `<repo>#<iid>` 暂不解析为 Ticket 引用（文档注明该限制）。主仓库的 Thread 键、Trigger、KV 键、评审单绑定、结束通知与单项目部署行为 SHALL 保持不变；GitHub 部署不启用多仓库能力，其回归基线不变。

#### Scenario: 编号只解析主仓库

- **WHEN** 搜索 `!12` 或 `#12`
- **THEN** 分别返回 `gitlab:mr:12` 与 `gitlab:issue:12`

#### Scenario: URL 按仓库目录解析

- **WHEN** 部署仓库目录含 `main`（`acme/widgets`）与 `web`（`acme/web`），搜索 `https://gitlab.example.com/acme/web/-/merge_requests/12#note_5`
- **THEN** 返回 `gitlab:web:mr:12`
- **WHEN** 搜索主仓库 `https://gitlab.example.com/acme/widgets/-/merge_requests/34` 或大小写不同的 `https://gitlab.example.com/ACME/Web/-/merge_requests/12`
- **THEN** 分别返回 `gitlab:mr:34` 与 `gitlab:web:mr:12`
- **WHEN** 搜索一个不在仓库目录中的项目 URL（如 `https://gitlab.example.com/acme/other/-/merge_requests/12`）
- **THEN** 不返回任何 Thread（不误指向主仓库）

#### Scenario: companion 短形式不解析

- **WHEN** 搜索 `web!12` 或 `web#12`
- **THEN** 不返回 Thread，也不误解析为 `gitlab:mr:12` 或 `gitlab:issue:12`；文档说明该限制

#### Scenario: 无仓库目录的旧调用

- **WHEN** 搜索一个 Issue/MR URL 时调用方没有提供仓库目录
- **THEN** 按改动前的行为解析为主仓库 Thread

#### Scenario: 主仓库与单项目回归

- **WHEN** 只配置主仓库的 GitLab 部署运行现有 GitLab 测试
- **THEN** Thread、Trigger、KV、评审单、通知与轮询请求保持原有断言；GitHub 回归基线快照（内置 prompt、skill、工具 schema 与执行环境）不变

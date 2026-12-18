## Purpose

规定 Gerrit 的宿主代写边界、宿主镜像与工作区准备、`gerrit_upload` 的校验/Change-Id/推送/回读/记录与幂等、`gerrit_reply`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention` 的行为、共享账号的 `[superagent]` 前缀/页脚与 tag、权限边界（不投票、不 Submit、不 abandon、不直接 push/调写 API）以及安全边界与限制。

## ADDED Requirements

### Requirement: 无 worker Gerrit 凭据与宿主代写边界

- worker 环境 SHALL 不包含 Gerrit 凭据（netrc 内容、密码或凭据文件路径）与 `gerrit` 命令；worker 的 git 配置不包含 Gerrit 凭据助手或 URL 重写；gerrit 的 shim/环境由 `add-forge-connections` 组合（单 Gerrit 部署提供 `gh`/`glab` 失败 shim，混合部署不重复 GitLab 的 shim）。
- 所有 Gerrit 网络写入（上传 patchset、评论/回复、解决线程、加评审人、请求关注）SHALL 由宿主持有凭据并代为执行：宿主读取 netrc、使用 `/a/` + BasicAuth（HTTP/HTTPS 与可选 CA），通过 `gerritRequest`（REST）与宿主 git（镜像/上传，使用临时 askpass 脚本）访问 Gerrit。
- worker SHALL 只通过 `gerrit_*` 工具写入；不得直接运行 `git push`、调用 Gerrit REST/写 API、修改 remote/hooks/Change-Id/topic/投票/状态/项目配置；prompt 与 skill 明确要求；工具实现不接受 push options、不提供原始写 API。
- 凭据 SHALL 仅在宿主进程与临时 askpass 脚本中出现，不写入数据库、日志、prompt、worker 环境或命令行参数；错误文本不包含秘密。

#### Scenario: Gerrit 单 forge 的 worker 环境

- **WHEN** 检查 Gerrit 单 forge 部署的 worker 环境（环境变量、`worker-gitconfig`、`worker-bin`）
- **THEN** 没有 Gerrit 密码、netrc 内容或凭据文件路径；没有 `gerrit` 命令；git 配置无 Gerrit credential helper；`gh`/`glab` 为失败 shim；worker 只能通过 `gerrit_*` 工具写入

#### Scenario: worker 尝试直接推送

- **WHEN** worker 在工单目录对 Gerrit 远端运行 `git push`
- **THEN** 没有可用 Gerrit 凭据，推送无法完成（或远端拒绝）；prompt 要求改用 `gerrit_upload`；宿主上传仍可在同一分支上成功

#### Scenario: 混合部署的 GitLab 凭据不影响 Gerrit

- **WHEN** GitLab 主 + Gerrit 副部署的 worker 运行 `git push` 到 GitLab
- **THEN** 使用 GitLab 环境的凭据（既有行为）；Gerrit 仓库的推送仍只经 `gerrit_upload`，worker 不持有 Gerrit 凭据

### Requirement: 宿主镜像与工作区准备

- 宿主 SHALL 为每个 Gerrit 仓库维护本地 bare 镜像：`<stateDir>/gerrit-mirrors/<repoId>.git`（`gerritMirrorPath`）。镜像的远端 origin SHALL 指向配置服务器的认证 URL `<url>/a/<项目路径各段 URL 编码>`；更新镜像 SHALL 用宿主凭据与 CA 执行 `git fetch --prune --no-tags origin '+refs/heads/*:refs/heads/*'`，同一镜像的更新串行化。
- 新 Gerrit Ticket 的工作区 SHALL 在运行仓库自己的 `prepare` 命令之前由宿主准备（`prepareBase` → `prepareGerritWorkspace`）：
  - 工单目录不存在或为空时：从镜像 `clone` 到工单目录，检出 `repo.defaultBranch` 的远端分支，再切换到工单本地分支（`gerritWorkBranch`：工单短名经 git 分支名安全字符清洗；避免与原分支同名冲突时按实现处理），并把本地 `user.name`/`user.email` 设为账号用户名与提交邮箱；
  - 工单目录非空时：不覆盖现有内容（重试/恢复保留 worker 的提交），仅更新镜像；
  - 默认分支未知或不在镜像中、镜像 fetch/clone 失败：报出明确原因，该 Ticket 的 prepare 失败（`PrepareFailed`），不启动 worker；其他 Ticket 不受影响。
- 镜像路径 SHALL 通过 `DSH_SUPERAGENT_GERRIT_MIRROR` 暴露给 Gerrit Ticket 的 worker，作为**只读**参考（查看历史/diff）；worker 不得向镜像或 Gerrit 直接 push，也不得把镜像当作交付分支。工作区是 worker 实际提交的地方。
- 非主 forge 仓库的准备/清理规则遵循 `add-forge-connections`：Gerrit 仓库只运行自己的 `prepare`/`cleanup`，不回退主 forge 的全局命令；宿主准备在任何仓库级 prepare 之前完成。
- 限制：镜像只 fetch 分支，不 fetch 标签或 change refs，因此来源 change 的 patchset 不会自动检出（不提供 `_CHANGE_REF`）；不初始化 submodule；不拉取/上传 LFS 对象。

#### Scenario: 新 Gerrit Ticket 的工作区

- **WHEN** 一个新 Gerrit Ticket 的目录为空，`repo.defaultBranch` 为 `main`，工单短名为 `fix-date-1a2b3c4d5e6f`
- **THEN** 宿主更新镜像（clone 若不存在），clone 到工单目录，检出 `main` 后切到本地分支 `fix-date-1a2b3c4d5e6f`，设置本地提交身份为 Gerrit 账号与提交邮箱；随后（若有）运行该仓库的 prepare 命令

#### Scenario: 重试不丢提交

- **WHEN** 一个 Gerrit Ticket 的 prepare 因后续命令失败而重试，工单目录已有 worker 的提交
- **THEN** 宿主准备不覆盖非空目录；保留现有分支与提交；重新运行仓库的 prepare 命令

#### Scenario: 镜像 fetch 失败

- **WHEN** 镜像更新时 Gerrit 不可达或认证失败
- **THEN** 该 Ticket 的 prepare 失败并报告原因（不启动 worker）；其他仓库的 Ticket 不受影响；修正后重试/人的消息可再次触发

#### Scenario: 只读镜像路径

- **WHEN** 检查 Gerrit Ticket 的执行环境
- **THEN** `DSH_SUPERAGENT_GERRIT_MIRROR` 为 `<stateDir>/gerrit-mirrors/<repoId>.git`；prompt/skill 告诉 worker 只用它读历史/diff，不向它 push

### Requirement: `gerrit_upload`

`gerrit_upload` 工具 SHALL 不接受任何参数（`z.object({}).strict()`），只对存活、角色为 `change`、仓库 forge 为 Gerrit、非 `answer`、来源不是 Gerrit change 的工单可用；`context`、`answer`、已结束、非 Gerrit 仓库、来源为 Gerrit change 的工单（无论是否已绑定来源 change）、已有其他同仓库跟随 change 的工单 SHALL 被拒绝。来源 change 工单只接收评论/解决，永不新建 change，也不向来源 change 上传新 patchset（见 `gerrit-change-binding`）。

上传 SHALL 按以下步骤由宿主完成（辅助函数 `ensureChangeId`、`validateCommit`、`pushAndFindChange` 可注入 git/http 供测试）：

1. **提交与 Change-Id**：
   - 读取工单当前分支/HEAD 的提交；检查提交消息 footer 的 Change-Id（`Change-Id: I<40 hex>`；兼容文档化的 `Link: <url>/id/I…` 形式）；
   - 有效 Change-Id 保留；若工单已记录上传，Change-Id 必须是记录的 Change-Id（提交无 Change-Id 时使用记录的 Change-Id 注入）；
   - 提交无 Change-Id：有记录则用记录值，否则由提交对象确定性派生一个合法 Change-Id；用 `commit-tree` 重写提交对象（保留 tree、parents、author/committer 名称、邮箱、时间与消息/原 trailers）并用带旧值检查的 `update-ref` 移动 HEAD/分支；不修改工作区/index、不执行任何 hook；
   - 格式错误、重复或不在 footer 的 Change-Id 拒绝并说明修复方式；提交带其他 change 的 Change-Id 拒绝。
2. **工作区与提交校验**：
   - 工单工作区干净（已跟踪与未跟踪改动都已提交或移除）；
   - 当前在 Ticket 分支上（非 detached；分支名等于工单短名（原样或清洗后）或以 `/<工单短名>` 结尾；不是目标分支或其他分支）；HEAD 为待上传提交；
   - 作者邮箱与提交者邮箱都在 Gerrit 账号登记邮箱（`account.emails`，含主邮箱）中；
   - 待上传提交是 `target..HEAD` 中唯一的提交，且为非 merge 提交、其父提交在目标分支可达；拒绝 0 个/多个/根/merge 提交、已合入或非线性的情况并说明修复。
3. **目标分支与 topic**：
   - 目标分支取工单仓库的 `defaultBranch`（若未知则报错）；不读取 `.gitreview`/跟踪分支/远端；
   - topic 由宿主计算：属于需求组时为组名（`Group.name`），否则为工单短名；空则报错；不接收参数覆盖。
4. **查重、推送与回读**：
   - 先按 `changes/?q=project:<project> change:<Change-Id>&o=CURRENT_REVISION&n=10` 查找已有 change：
     - 已记录上传的工单：必须找到记录对应的 change（项目/编号/Change-Id 匹配）且为 `NEW`；提交正好是其当前 revision 则 `reused=true` 不推送，否则作为新 patchset 上传；
     - 无记录：Change-Id 已属于其他 change 时拒绝，除非该 change 当前 revision 恰为本次提交（说明上次推送成功但记录未保存，按 `reused=true` 采用）；无 Change-Id 冲突则创建新 change；
   - 在私有临时 bare 仓库中：fetch 目标分支（从 Gerrit 现取）与工单工作区的 worker 分支，按上述规则校验提交；
   - 仅推送精确 refspec `refs/heads/work:refs/for/<target>%topic=<topic>`；不传其他 push option、不 force；通过宿主 askpass（读 netrc）与 CA 认证；宿主 git 禁用 hook 与交互提示、清理环境；推送失败把 Gerrit/git 的诊断（不含秘密）作为错误；
   - 回读：再按 Change-Id 查询，校验编号与记录一致（若记录）、状态 `NEW`、当前 revision 等于推送提交、patchset 可读；校验失败报错并清理临时仓库/askpass；
   - 返回 `{change_number, url, patchset, reused}`；其中 `url` 为 `<url>/c/<project>/+/<n>`；`reused=true` 表示未推送（已有同一当前 revision 或采用上次已推送的提交）。
5. **记录与绑定**：成功回读校验后把 `{ticketId, repoId, project, change, changeId, patchset, at, url}` 写入 `KV.gerrit.upload(ticketId, repoId)`；`gerrit_upload` 随后读取该 change 并 `claimChange` 绑定（若绑定被拒，工具报错并返回失败；记录已写入，重试按记录复用同一 change，但一工单多 change 的限制仍生效）。
6. **不修改**：不修改仓库 remote、hooks、`.gitreview`、分支名/worktree 之外的已有提交内容；除补 Change-Id 外不重写提交。

#### Scenario: 首次上传创建 change

- **WHEN** 工单短名 `fix-date-1a2b3c4d5e6f`，worker 在 Ticket 分支上提交一个 commit（无 Change-Id）后调用 `gerrit_upload`，仓库默认分支 `main`
- **THEN** 宿主为提交补 `Change-Id: I…`（不改 author/committer 与消息正文）、推送到 `refs/for/main%topic=fix-date-1a2b3c4d5e6f`、回读验证后记录并绑定该 change；返回 `{change_number, url, patchset, reused:false}`；`orchestrator_report` 可用该 `change_number`

#### Scenario: 已记录的 change 上传新 patchset

- **WHEN** worker amend 提交并保留原 Change-Id 后再次调用 `gerrit_upload`
- **THEN** 宿主找到记录的 change，校验提交为相对目标分支的唯一非 merge 提交，推送为新 patchset；返回同一 change 的 `change_number` 与新 `patchset`；不新建 change

#### Scenario: 重复上传同一提交

- **WHEN** worker 未改提交，再次调用 `gerrit_upload`
- **THEN** 宿主发现该 change 当前 revision 已是该提交，不推送，返回 `reused:true` 与原 `change_number`/`patchset`

#### Scenario: 工作区不干净或提交不合规

- **WHEN** 工作区有未提交/未跟踪改动、HEAD detached、当前分支既不是 Ticket 分支也不以 `/<工单短名>` 结尾、提交者邮箱不在账号邮箱中、或 `target..HEAD` 含多个提交/merge 提交/根提交、或提交已包含在目标分支
- **THEN** 上传被拒绝并给出具体修复原因；不推送、不写入上传记录

#### Scenario: Change-Id 冲突

- **WHEN** worker 提交带一个已存在于 Gerrit、但未记录为该工单上传的 change 的 Change-Id
- **THEN** 上传被拒绝并说明该 Change-Id 属于其他 change；不向它添加 patchset

#### Scenario: 上传后的绑定与记录

- **WHEN** `gerrit_upload` 推送并回读成功
- **THEN** `KV.gerrit.upload(ticketId, repoId)` 写下 change/Change-Id/patchset/url；工单绑定该 change（`own=true`）；`orchestrator_report change_number` 可再次认领；`gerrit_reply` 等工具可作用于它

#### Scenario: 上下文、answer 与已结束工单

- **WHEN** `context` Ticket、`answer` Ticket 或已结束工单调用 `gerrit_upload`
- **THEN** 工具拒绝并说明原因；不推送、不记录

#### Scenario: 一个工单只能上传一个 change

- **WHEN** 工单已上传 change A，worker 用新的 Change-Id 提交并调用 `gerrit_upload`
- **THEN** 宿主拒绝（一工单在同一仓库只有一个 change）；提示用原 Change-Id amend 或先处理/评论原 change；不推送

#### Scenario: Gerrit 来源 change 工单只能评论

- **WHEN** 工单由现有 Gerrit change 上的点名评论发起（无论是否已绑定它），worker 调用 `gerrit_upload`
- **THEN** 宿主拒绝并提示来源 change 只评论、使用 `gerrit_reply`/`gerrit_resolve`；不推送、不记录、不新建或绑定任何 change

### Requirement: `gerrit_reply` 与 `gerrit_resolve`

- 每次调用 SHALL 重读工单与范围：工单存活、仓库 forge 为 Gerrit；可操作的 change 为本仓库的来源 change、本工单记录的宿主上传 change、本工单在本仓库跟随且非 context-only 的 change；显式 `change_number` 不在范围内则拒绝并列出范围内的 change；省略时选最后打开的 follow（卡片 change）、否则来源 change、否则唯一的 change、否则拒绝。
- `gerrit_reply`：参数 `{ change_number?: positive int, comment_id?: string, text: string（1–20,000 字符）}`；`comment_id` 可为原始评论 id 或资源/URL 显示的 `#comment-<id>` 形式；带 `comment_id` 时先在该 change 上定位评论（不存在则拒绝），以内联回复（`in_reply_to`、`path`、`line`、`side`）发出；否则发 change 级消息。正文由 `signedBody` 签名（personal 加前缀/页脚；dedicated 原样），并用调用参数派生的宿主 tag（`gerritTag(key('gerrit-tool', ticketId, 'gerrit_reply', 规范化参数))`）标记；先按 tag 查重，已存在则返回 `{message_id, url, reused:true}`；否则发布后按 tag 取回 id 并返回 `{message_id, url, reused:false}`。`context` 工单允许 reply（仅此写工具）；`answer` 允许 reply；已结束拒绝。不投票。
- `gerrit_resolve`：参数 `{ change_number?: positive int, comment_id: string, unresolved?: boolean }`（默认 `false` 解决；`true` 重开）；评论必须在该 change 上；发布空消息的内联回复（`in_reply_to`、`unresolved`，带 tag）；`context` 工单拒绝；幂等（同调用已有 tag 则不重复发布）；返回 `{change_number, comment_id, unresolved, reused}`；不投票。
- 评论发布 SHALL 通过 `postReview`（`ReviewInput` 的 `message`/`comments`/`tag`/`notify`/`omit_duplicate_comments`，不包含 `labels`、submit 或 abandon 字段）；`notify` 默认 `OWNER_REVIEWERS`、`omit_duplicate_comments` 默认 `true`；tag 必须以 `dsh-superagent:` 开头（`postReview` 校验）。

#### Scenario: 回复行内评论

- **WHEN** worker 用 `gerrit_reply` 回答一次行内评论触发（提供其 `comment_id` 与文本）
- **THEN** 宿主在该评论所在文件/行/侧以内联回复发出；正文带宿主 tag（personal 还带前缀/页脚）；返回评论 id 与锚点 URL；不改变任何投票

#### Scenario: 重试不重复

- **WHEN** 一次 `gerrit_reply` 已发出但响应超时，worker 用相同参数重试
- **THEN** 宿主按标签找到已发布的消息/评论，返回 `reused:true`；change 上只有一条回复

#### Scenario: 解决线程

- **WHEN** worker 用 `gerrit_resolve` 解决一条已修复的行内评论（`comment_id`，`unresolved` 省略）
- **THEN** 宿主在该评论线程发布空消息的内联回复并设 `unresolved:false`，带宿主 tag；返回 `{change_number, comment_id, unresolved:false, reused:false}`；不投票；再次调用返回 reused

#### Scenario: 范围外 change

- **WHEN** worker 指定一个不在本工单范围内（其他仓库、context-only follow、未记录的上传、非本工单 change）的 `change_number`
- **THEN** 工具拒绝并列出本工单可操作的 change 名称；不发送请求

#### Scenario: context 与已结束工单

- **WHEN** `context` 工单调用 `gerrit_resolve` 或任何工单已结束时调用 `gerrit_reply`
- **THEN** 拒绝并说明原因；`context` 只能 `gerrit_reply`

### Requirement: `gerrit_add_reviewer` 与 `gerrit_request_attention`

- 每次调用 SHALL 重读工单与范围（同上：仅本工单可操作的 change、本仓库、存活工单）；`context` 工单 SHALL 被拒绝；已结束工单 SHALL 被拒绝；不投票、不 Submit、不改项目配置。
- `gerrit_add_reviewer`：参数 `{ change_number?: positive int, reviewer: string（1–255）}`；`reviewer` 可为 Gerrit 账号 id、用户名、邮箱或全名；宿主先查 `accounts/<encoded who>/detail`：查到且带 `SERVICE_USER` 则拒绝（不给服务账号加评审）；未知/403/404 原样交给 Gerrit；POST `changes/<encoded project>~<n>/reviewers`，body `{ reviewer: <id 或原值> }`；返回 `{reviewer, change_number}`；不自动加 attention（除 Gerrit 自身行为）。
- `gerrit_request_attention`：参数 `{ change_number?: positive int, user: string（1–255）, reason: string（1–500）}`；先解析账号并拒绝 `SERVICE_USER`；POST `changes/<encoded project>~<n>/attention`，body `{ user: <id 或原值>, reason }`；返回 `{change_number, user, reason}`；目标须已是该 change 的 reviewer/CC/uploader/owner（Gerrit 规则；不满足时返回 Gerrit 错误，工具不自动加评审）。
- 两个工具失败时把 Gerrit 的原因转成清晰错误（不含秘密）；不把失败说成成功。

#### Scenario: 添加评审人

- **WHEN** worker 在某工单的 change 上调用 `gerrit_add_reviewer`，`reviewer` 为人类账号 `lisi` 或邮箱
- **THEN** 宿主解析账号（拒绝服务账号）后向 Gerrit 添加评审人；返回 `{reviewer, change_number}`；不投票

#### Scenario: 拒绝服务账号

- **WHEN** `reviewer` 或 `user` 指向带 `SERVICE_USER` 的账号
- **THEN** 工具拒绝并请选择人类账号；不发送请求

#### Scenario: 请求关注

- **WHEN** worker 调用 `gerrit_request_attention` 并给出 `user` 与 `reason`
- **THEN** 宿主把该用户加入 change 的 attention set 并带上原因；返回 `{change_number, user, reason}`；Gerrit 因该用户不是 reviewer/CC/uploader/owner 而拒绝时，工具返回该错误

#### Scenario: context 工单

- **WHEN** `context` 工单调用 `gerrit_add_reviewer` 或 `gerrit_request_attention`
- **THEN** 工具拒绝；不发送请求

### Requirement: 共享账号的 `[superagent]` 前缀、页脚与 tag

- 在“以人的账号代发”的共享账号模式下——Gerrit `personal`、GitLab `personal`、飞书项目（Meego，始终本人账号）——宿主写出的可见正文 SHALL 以粗体 `**[superagent]**` 独占首行开始，并以 Meego 风格页脚结束（按正文/被答复请求的语言选择）：
  - 中文：`—— 由 DSH superagent 代 <account> 发出。👉 找 agent 请在评论开头写 \`<trigger>:\`；直接 @<account> 是找本人。`
  - 英文：`— Posted by DSH superagent on behalf of <account>. 👉 To address the agent, start a comment with \`<trigger>:\`; mentioning @<account> reaches the person.`
  - `<trigger>` 为实际配置的触发词（默认 `agent`），放在行内代码/高亮中；`<account>` 不在页脚中形成真实 @mention（可用零宽字符或渠道格式），触发词与页脚本身不 summon 智能体；渠道可用 Markdown/高亮包装可见文字，但人读到的文字与上述一致。
- 适用范围：Gerrit personal 的宿主评论/回复/解决（空消息可只带 tag 不补正文）、GitLab personal 的宿主 note/回复/MR 与 Issue 描述/关闭说明/ack、Meego 评论。**不适用**于：Gerrit/GitLab `dedicated`、GitHub、Feishu bot、worker 手写文本（prompt 要求不自行添加）、提交说明与 change/MR/Issue 描述（`[superagent]` 与页脚不得进入交付内容）。
- 归因与去重标识：
  - GitLab personal SHALL 保留隐藏 HTML 标记 `<!-- dsh-superagent:<id> -->` 用于 `byAgent`；
  - Gerrit personal SHALL 使用 `ReviewInput.tag = dsh-superagent:<id>`（`gerritTag`：把非 `[A-Za-z0-9._-]` 字符替换为 `_`）；tag 随 review 应用于 change message 与 inline comments（以及若未来扩展的 vote），Gerrit 返回 `ChangeMessageInfo.tag` / `CommentInfo.tag`。带 `dsh-superagent:` tag 的消息/评论在 personal 下属于智能体（无论账号）；同账号不带 tag 的属于操作者本人；引用前缀/触发词不改变归属或点名。
  - Gerrit dedicated：不加前缀/页脚；仍用 host tag 做幂等/去重与辅助识别；`byAgent` 以服务账号自身（id/用户名/邮箱）判断；服务账号写的一切算智能体（故建议加入 Service Users 组）。
  - 智能体自己的判定（`agentMessage`/`byAgent`）：personal = 带宿主 tag；dedicated = tag 或作者为服务账号；不因正文含 `[superagent]`/`agent:` 而成为智能体；`[superagent]` 是出站标记，不是入站点名。
- 版本兼容：GitLab personal 由旧署名更新为上述前缀/页脚（可见文字对齐；hidden marker 保留）；GitLab dedicated 与 GitHub 不变；Meego 现有彩色前缀/高亮/署名行为与规则保持兼容（文案对齐）。prompt/skill 明确告诉 worker：宿主会签名/tag，worker 只写正文，绝不自己写 `[superagent]`、页脚或 tag；提交说明/change 描述不带这些。
- 测试：`tests/gerrit-identity.spec.ts`（前缀、中英页脚、触发词、页脚不 summon/不 mention、tag 生成/清洗/识别、`agentMessage` 区分、dedicated 无签名）；GitLab 的 identity/mr/tools/channel 测试同步 personal 文案；`tests/github-baseline.spec.ts` 不变；Gerrit prompt/skill 测试检查相关表述。

#### Scenario: Gerrit personal 的评论

- **WHEN** Gerrit personal 身份下，宿主以操作者账号发布一条回复，正文为「好的」（中文请求）
- **THEN** 实际发送的正文首行为 `**[superagent]**`，随后是「好的」，再是中文页脚（含配置触发词、代操作者发出、@账号用零宽字符避免 mention）；`ReviewInput.tag` 以 `dsh-superagent:` 开头；页脚自身不 summon 智能体、不形成真实 @mention

#### Scenario: Gerrit personal 的英文页脚

- **WHEN** 被答复的请求为英文，宿主发布回复
- **THEN** 页脚为英文 `— Posted by DSH superagent on behalf of <account>. 👉 ...`；前缀仍为 `**[superagent]**`

#### Scenario: GitLab personal 的对齐

- **WHEN** GitLab personal 身份下宿主发布 note、MR 描述或 ack
- **THEN** 可见正文以 `**[superagent]**` 开头、以对应语言页脚结束，并保留隐藏 HTML 标记用于 `byAgent`；GitLab dedicated 与 GitHub 的正文不变

#### Scenario: Gerrit dedicated 不带签名

- **WHEN** Gerrit dedicated 身份下宿主发布评论或回复
- **THEN** 正文按 worker 原文发送，不加 `[superagent]` 前缀与页脚；仍带 `dsh-superagent:<id>` tag 以幂等/去重；服务账号自身写的消息被识别为智能体

#### Scenario: 提交说明与描述不带前缀

- **WHEN** worker 提交的提交说明或 change 描述包含普通文本
- **THEN** 宿主不会向提交说明或 change 描述添加 `[superagent]`/页脚；prompt/skill 要求 worker 也不添加；来源 change 的评论带签名按 personal 规则处理

#### Scenario: 引用前缀不构成点名

- **WHEN** 人在 personal 评论中引用 `[superagent]` 或「找 agent 请写 agent:」，但自己不在行首写触发词
- **THEN** 该评论不被识别为智能体所写，也不构成点名；不唤醒智能体

#### Scenario: 自定义触发词

- **WHEN** personal 的 `trigger` 配置为 `bot`，宿主发布中文回复
- **THEN** 前缀不变；页脚写「找 agent 请在评论开头写 \`bot:\`」；页脚不 summon，且行内代码中的 `bot:` 不触发

### Requirement: 权限边界与禁止操作

- `gerrit_*` 工具与宿主渠道 SHALL NOT 提供或执行：任何投票（Code-Review、Verified 或任意 label）、Submit、abandon、restore、merge、修改项目配置；不得发送 `ReviewInput.labels`；不得直接 `git push`、传 push options、force push 或调用原始 Gerrit 写 API；不得修改 change 的 Change-Id/topic/status。
- 允许的操作仅限：`gerrit_upload`（创建/更新本工单的 change）、`gerrit_reply`（改变更消息/内联回复）、`gerrit_resolve`（解决/重开行内线程）、`gerrit_add_reviewer`、`gerrit_request_attention`，以及宿主渠道的评论/回复/ack/结束通知。
- 人负责评审、投票、Submit 或 abandon/restore；change 的合并/放弃是结束工单的唯一评审完成方式；prompt/skill 说明并禁止 worker 自行投票/提交/合并；worker 可读取投票/标签/状态但不得改变。
- 角色边界：已结束工单拒绝全部写工具；`context` 工单只允许 `gerrit_reply`（无 upload/resolve/reviewer/attention）；`answer` 工单不上传 change；`gerrit_upload` 额外拒绝答案工单；`orchestrator_report` 的 `context`/`answer` 评审参数拒绝沿用现有规则。
- 一次上传一个非 merge 提交、一个工单一个仓库一个 change、目标分支为默认分支（见 `gerrit-upload` 与 `gerrit-change-binding`）。

#### Scenario: 没有投票或 Submit 的工具

- **WHEN** 检查 Gerrit worker 的工具列表与 `postReview` 的请求体
- **THEN** 工具只有 `gerrit_upload`/`gerrit_reply`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention` 及通用 `orchestrator_*`；`ReviewInput` 不含 `labels`、submit 或 abandon 字段；不存在任何投票/合并/放弃工具

#### Scenario: 人完成评审与提交

- **WHEN** 智能体的 change 获得人投的 `Code-Review+2` 与 `Verified+1`（人自行投票），随后人 Submit
- **THEN** 智能体不投票、不 Submit；change 状态变为 MERGED 后轮询结束该工单（merged）；prompt 要求等待人完成评审与提交

#### Scenario: 工具范围与角色

- **WHEN** `context` 工单尝试 `gerrit_upload`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention`，或 `answer` 工单尝试 `gerrit_upload`，或已结束工单调用任一工具
- **THEN** 均被拒绝并说明角色/状态原因；不发送写请求

#### Scenario: worker 试图绕过工具

- **WHEN** worker 运行 `git push` 或直接调用 Gerrit REST 写接口
- **THEN** worker 环境无 Gerrit 凭据与 CLI，请求无法通过认证/被拒；这是 guardrail（见安全边界），prompt 明确禁止；正常写入必须经 `gerrit_*` 工具

### Requirement: 安全边界、Guardrail 与限制

- 文档（`docs/006`）与 prompt/skill SHALL 明确披露：宿主与 worker 运行在同一 OS 用户下，**宿主代写与无凭据 worker 是 guardrail，不是硬安全边界**；worker 在进程层仍可能读取宿主状态目录/配置/数据库（含 netrc 路径）或直接访问网络，因此不能把“无凭据”视为对恶意 worker 的隔离。建议默认使用 dedicated 服务账号 + 专用组 + 最小权限 ACL；`personal` 仅在无法创建服务账号时使用，并接受其完整账号权限、审计/通知显示为本人、可能被 worker 绕过等风险。
- 凭据保护：netrc 0600、普通文件、非符号链接；每次请求重新读取；askpass 脚本与临时目录 0700 并在用后删除；错误/日志秘密脱敏；秘密不写入数据库明文、prompt、worker 环境或 argv。宿主自身进程需要持有凭据，这是所有宿主代写方案的前提。
- 已知限制（SHALL 在 prompt/skill/文档说明）：
  - 每工单/仓库一个 change；一次一个非 merge 提交；目标分支固定为默认分支；不读 `.gitreview`/push 脚本；不执行仓库自带 push 脚本；
  - 来源 change 不自动检出 patchset，只评论/解决；不提供 `_CHANGE_REF`；
  - 不支持 LFS 对象上传/拉取与 submodule 递归拉取/更新；需要这些能力的仓库或改动在 v1 不被支持（可能缺少大文件/子模块内容），团队应在使用前确认；
  - 无新 change 触发、无按 topic 自动认领、无投票/Submit/abandon/restore、无 `gerrit` CLI/raw API/push options/force push；
  - 无 Gerrit SSH/`stream-events`、Checks API、默认分支 CI；无多 Gerrit 连接/账号；无跨 forge 自动合入顺序；
  - ACL 不能由 setup 完整验证；实例差异（`/accounts/self` 404、BasicAuth、gitiles、query limit、`requireChangeId`、`submitWholeTopic`、tag 回显、`omit_duplicate_comments`/`in_reply_to` 行为）需部署冒烟确认并记录。
- 面版事实在 personal 下显示本人账号权限警告；dedicated 非服务账号显示警告（见 `gerrit-connection`）。

#### Scenario: 安全边界写入文档与提示词

- **WHEN** 更新 Gerrit 部署文档与 worker prompt/skill
- **THEN** 说明同 OS 用户的 guardrail 性质、推荐 dedicated 服务账号 + 专用组 + 最小权限 ACL、personal 的风险与适用场景、netrc/askpass 保护与秘密不落日志；不宣称进程级隔离

#### Scenario: 限制在提示词与文档中可见

- **WHEN** worker 阅读 Gerrit prompt/skill 或运维阅读部署文档
- **THEN** 看到：只用 `gerrit_upload`、不直接 push/调写 API；一工单一 change；来源 change 只评论；目标默认分支；LFS/submodule 不支持；无投票/Submit/abandon；人等评审/提交；跨 forge 顺序由人决定

#### Scenario: 不支持的仓库能力

- **WHEN** 仓库依赖 Git LFS 对象才能构建，或需要更新 submodule 指针到新提交
- **THEN** 宿主镜像/上传不拉取/上传 LFS 对象、不递归拉取 submodule；该改动不能保证在 Gerrit 上可评审/可构建；文档/提示词在开始前提醒团队确认（v1 不支持）

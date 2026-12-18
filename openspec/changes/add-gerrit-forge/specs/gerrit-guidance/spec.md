## Purpose

规定 Gerrit 的 guidance 交付：Gerrit 版提示词（prompt 覆盖文件与内容要求）、`dsh-superagent-gerrit` skill、面板/文案/事实/健康与 setup 错误的呈现、文档与变更记录的交付要求，以及 GitHub/GitLab 既有文案的兼容变更。

## ADDED Requirements

### Requirement: Gerrit 版提示词

- 当部署包含 Gerrit 连接（单一 Gerrit 或混合部署中 Gerrit 仓库的 worker/主 Session）时，含托管工作流用词的内置 prompt 文件 SHALL 由 `prompts/forge/gerrit/` 下的同名文件覆盖共享文本；至少包含：`worker.md`、`orchestrator.md`、`work.md`、`dispatch.md`、`replies.md`、`subscriptions.md`、`admission.md`、`cli.md`、`handoff.md`、`handoff-worker.md`、`team/communication.md`、`team/scope.md`、`team/delivery.md`。每个覆盖文件 SHALL 有对应的共享文件作为基线；`shared.md`、`handoff-orchestrator.md` 可继续读共享文本。
- Gerrit 覆盖文件、skill 与实际渲染的 Gerrit 提示词 SHALL NOT 出现 GitHub/GitLab 工作流用词（`gh `、`GitHub`、`github.com`、`GitLab`、`glab`、`pull request`、`PR`/`MR`、`mr_number`/`pr_number`、`DSH_SUPERAGENT_GITLAB/GITHUB`、`refs/pull`、`refs/merge-requests`、`merge request`、`[bot]` 等；`merge`、`agent:`、`[superagent]` 属 Gerrit 自身词汇）；覆盖文件为 `tests/gerrit-prompts.spec.ts` 所检查的集合。
- Gerrit 提示词 SHALL 至少覆盖：
  - **宿主代写与只读**：读用 `orchestrator_read`（`gerrit/changes/<n>` 及 `/messages`、`/comments`）与只读本地镜像 `$DSH_SUPERAGENT_GERRIT_MIRROR`（若设置）；没有 worker `gerrit` CLI、没有 Gerrit 凭据；只用 `gerrit_upload`/`gerrit_reply`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention` 写入；绝不 `git push` 或调用 Gerrit REST/写 API；绝不修改 Change-Id/topic/投票/状态/项目配置；
  - **上传流程**：在 prepare 创建的 Ticket 分支上（`$DSH_SUPERAGENT_NAME` 或以 `/$DSH_SUPERAGENT_NAME` 结尾）提交；一工单一 change/仓库；保持相对目标分支一个提交，调用 `gerrit_upload`；宿主检查工作区/分支/提交邮箱、补 Change-Id、设置 topic（`$DSH_SUPERAGENT_GERRIT_TOPIC`）、推送并绑定；amend 保留 Change-Id 再上传新 patchset；上传/采纳后立即 `orchestrator_report progress` 带 `change_number` 与 URL；
  - **来源 change 只评论**：来源 change 只接收评论/解决，绝不 `gerrit_upload` 上传；只有来源 change 或宿主记录的 change 可作用；
  - **点名与签名**：personal 下 people 用 `$DSH_SUPERAGENT_GERRIT_TRIGGER:` 行首触发词，`@本人` 是找本人，自己的 change 上普通评论也需触发词；dedicated 下用 `@$DSH_SUPERAGENT_GERRIT_ACCOUNT` 或登记邮箱；host 在 personal 下加 `[superagent]` 首行与页脚，dedicated 不加；worker 不自己写前缀/页脚/tag，提交说明与 change 描述不带这些；引用不构成点名；
  - **不投票/不 Submit/不 abandon**：绝不投票（Code-Review/Verified/任何 label）、绝不 Submit/abandon/restore/merge/改项目配置；人评审、投票并提交或放弃；合并/放弃结束工单；
  - **唤醒与状态**：只有明确点名的人类消息/评论唤醒；普通评论、纯投票、标签变化、系统/服务账号消息不唤醒（仍可读）；合并/放弃结束工单；worker 应主动读取当前评审状态；
  - **组与顺序**：需求组内所有 Gerrit change 共享组 topic（`$DSH_SUPERAGENT_GROUP_NAME`，即 `$DSH_SUPERAGENT_GERRIT_TOPIC`）；worker 不自行设置/修改 topic；`orchestrator_group_message`、共享目录 `$DSH_SUPERAGENT_GROUP_DIR`、peer ending 唤醒；只报告本仓库部分，最终结果由主 Session 在组结束后发一次；基础库/共享库 change 等人提交/发布；跨仓库/跨 forge 顺序由人决定；`context` 只可 reply、无 upload/resolve/reviewer/attention；`answer` 不改代码/不上传；
  - **限制与安全**：目标分支固定默认分支；LFS/submodule 不支持；同一工单只一个 change；无新 change 触发；无自动认领；guardrail 而非硬边界（同 OS 用户）。
- `admission.md` SHALL 说明：Gerrit 候选只来自明确点名的评论/消息；多仓库部署的仓库选择（`repositories`、`source_repo`、来源仓库第一、change/context、answer 不限上传）、跨 forge 组、组结束与一次结果、不确定时的 ignore 规则；不能沿用“普通评论/新 change 成为候选”的假设。
- 单一 Gerrit 部署的 `admission.md`/`dispatch.md`/`replies.md`/`orchestrator.md` 等为主提示词；混合部署的主 Session 使用主 forge 提示词 + 生成的 `runtime/forges` 多代码托管说明（`add-forge-connections`），Gerrit 细节由 Gerrit skill 与该说明承担。Gerrit worker 使用 Gerrit 版运行时提示词与未编辑的团队默认（`add-forge-connections`）。
- `tests/gerrit-prompts.spec.ts` SHALL 验证：每个 Gerrit 覆盖有共享基线；Gerrit 文件与 skill 无禁用词；关键规则（工具、无 CLI、无投票/Submit、来源 change 只评论、personal/dedicated、组 topic/peer/结束）逐项存在；Gerrit 为活动/主 forge 时 `builtInParts('gerrit')` 含 `skill/gerrit` 且不含 `skill/github`/`skill/gitlab`，渲染的 orchestrator/worker/skill 无禁用词；`tests/github-baseline.spec.ts` 不变。

#### Scenario: Gerrit worker 提示词

- **WHEN** 检查 Gerrit 部署（或混合部署中 Gerrit Ticket）worker 的渲染提示词
- **THEN** 含 `gerrit_upload`/`gerrit_reply`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention`、`gerrit/changes/<n>`、`$DSH_SUPERAGENT_GERRIT_MIRROR`、`$DSH_SUPERAGENT_GERRIT_TOPIC`、`change_number`、`agent:`/`[superagent]`、来源 change 只评论、无投票/Submit/abandon、组 topic/peer、LFS/submodule/默认分支限制等；无 `gh`/`glab`/GitHub/GitLab/`mr_number` 等禁用词

#### Scenario: Gerrit admission 提示词

- **WHEN** 检查 Gerrit 版 `admission.md` 或单 Gerrit 部署的主 Session 提示词
- **THEN** 说明 Gerrit 候选只来自明确点名、未点名评论/纯投票/标签变化/系统消息不进入评估；多仓库 `repositories` 与 `source_repo`、来源仓库第一、change/context、跨 forge 组与一次结果

#### Scenario: 覆盖文件与基线

- **WHEN** 运行 `tests/gerrit-prompts.spec.ts` 的覆盖检查
- **THEN** `prompts/forge/gerrit/` 下的文件集合与预期覆盖列表一致；每个文件都有同名共享文件；不存在无基线的 Gerrit 覆盖

#### Scenario: 单 Gerrit 与混合部署的提示词来源

- **WHEN** 分别检查单一 Gerrit 部署与 GitLab 主 + Gerrit 副部署的主 Session
- **THEN** 前者使用 Gerrit 版主提示词；后者使用 GitLab 主提示词并含 `runtime/forges` 说明（列出 Gerrit 与 `dsh-superagent-gerrit`），Gerrit worker 仍用 Gerrit 版提示词

### Requirement: Gerrit skill

- `skills/dsh-superagent-gerrit/SKILL.md` SHALL 存在，front matter `name: dsh-superagent-gerrit` 与说明；内容覆盖：
  - 用 `orchestrator_read` 读 `gerrit/changes/<n>`、`/messages`、`/comments`（非主仓库前缀 `gerrit/<repoId>/…`，`next_resource` 保持前缀）；读本地只读镜像；`gerrit/changes` 只读；
  - 没有 worker Gerrit CLI/凭据，绝不 `git push`、调 Gerrit REST/写 API 或修改 Change-Id/topic/投票/状态/项目配置；只用 `gerrit_*` 工具；
  - 工具用法：`gerrit_upload` 无参数；`gerrit_reply` 的 `change_number`/`comment_id`/`text`；`gerrit_resolve` 的 `comment_id`/`unresolved`；`gerrit_add_reviewer`；`gerrit_request_attention`；上传返回 `{change_number, url, patchset, reused}`；上传/采纳后立即 `orchestrator_report progress` 带 `change_number`；
  - 分支/提交：在 prepare 创建的 Ticket 分支上，作者/提交者邮箱用 `$DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL`；一工单一 change/仓库；一个提交领先目标分支，amend 保留 Change-Id 再上传；来源 change 只报告并评论，绝不 `gerrit_upload`；
  - 组：每仓库/角色（`DSH_SUPERAGENT_REPO_*`）、`orchestrator_group_message`、共享目录、组 topic = `$DSH_SUPERAGENT_GROUP_NAME`（= `$DSH_SUPERAGENT_GERRIT_TOPIC`）、peer ending 唤醒、只报本仓库部分、最终结果由主 Session 发一次、基础库等待人提交、跨 forge 顺序由人决定、`context` 只 reply、`answer` 不上传；
  - 身份：personal 行首触发词/`@本人` 只找本人/`[superagent]` 前缀与页脚/tag/普通评论不唤醒；dedicated `@服务账号`/邮箱/无前缀页脚；人投票/提交/放弃；
  - ack/reply/resolve 工作流：对人请求 `orchestrator_ack`；评审评论按 `comment_id` 回复与解决；不投票、不 Submit/abandon；收尾 `orchestrator_report`。
- skill SHALL 被注册到 Gerrit Session（worker 按其仓库 forge；主 Session 全部活动 forge；单一 Gerrit 为主）；`PART_KEYS` 与 `BUILT_IN_SKILLS` 含 `skill/gerrit`/`gerrit`。单一 Gerrit（Gerrit 为主 forge）下团队可覆盖 `skill/gerrit`；混合部署中主 Session 从 Gerrit 内置文本注册 Gerrit skill，但 `skill/gerrit` 不是主 forge 的 part，非主 forge 的覆盖不被接受/显示（v1 限制，见 `add-forge-connections` 与 `docs/007`）；非活动 forge 的 Gerrit skill 不注册/不显示；Gerrit skill 文本不含 GitHub/GitLab 禁用词。

#### Scenario: Gerrit worker 的 skill 注册

- **WHEN** 检查 Gerrit Ticket 的 worker Session 技能
- **THEN** 注册 `dsh-superagent-gerrit`（与 Feishu/团队 skill 若配置）；不注册 `dsh-superagent-gitlab`/`dsh-superagent-github`

#### Scenario: skill 内容守卫

- **WHEN** 运行 `tests/gerrit-prompts.spec.ts` 读取 `SKILL.md`
- **THEN** front matter 名称为 `dsh-superagent-gerrit`，正文含无 CLI/凭据、`gerrit_*` 工具、`gerrit/changes/<n>`、`$DSH_SUPERAGENT_GERRIT_MIRROR`、`change_number`、来源 change 只评论、无投票/Submit/abandon、组 topic、personal/dedicated 等；无禁用词

#### Scenario: 单一 Gerrit 与混合部署

- **WHEN** 单一 Gerrit 部署（主 Session 与 worker）与混合部署（主 Session 与 Gerrit worker）分别检查技能
- **THEN** 前者注册 Gerrit skill（及 Feishu/团队）；混合主 Session 同时注册 GitLab 与 Gerrit skill；Gerrit worker 只注册 Gerrit（及 Feishu/团队）

### Requirement: 面板、事实、错误文案与状态

- Gerrit Source 设置卡 SHALL 提供并本地化：URL、项目、companion 仓库（卡片式：id 只读、项目、说明、prepare、cleanup、保留/重复提示）、凭据文件、CA（可选）、身份（`dedicated`/`personal`，宽控件与说明）、触发词、轮询参数（高级折叠）；保存触发检查/重启的提示（含活动连接场景）。
- 事实与警告 SHALL 显示：项目；身份（personal 权限/签名/无 worker 凭据说明；dedicated 服务账号或非服务账号警告）；Gerrit Source 的 `facts` 行为与 `src/client/locales.ts` 中英文。
- 所有 `gerrit*` setup 错误码（`gerritUrlUnset`、`gerritProjectUnset`、`gerritCredentialUnset`、`gerritCredentialMissing`、`gerritCredentialFile`、`gerritAuthFailed`、`gerritNoAccount`、`gerritProjectUnreadable`、`gerritProjectUnreported`、`gerritRepoReservedId`、`gerritRepoDuplicateId`、`gerritRepoDuplicateProject`、`gerritRepoUnreadable`、`gerritRepoUnreported`、`gerritCaInvalid`、`gerritPersonalServiceUser`、`gerritHeadUnknown`）SHALL 有中英文文案与修复提示；问题位置显示在 Gerrit Source 卡片。
- `gerrit` 健康项（Source 卡与概览）SHALL 本地化（`source.gerrit`/`health.gerrit`、`notForge`/`sourceOff`/`pollFailures` 等）；部署页与状态接口按 `add-forge-connections` 显示活动 Gerrit 连接、账号、项目与身份；Gerrit 变量声明在面板列出；Ticket 渠道区对 Gerrit 使用合适的链接图标/标签。
- 面板/文案测试：`tests/panel-source.spec.tsx`（或新增 Gerrit 面板测试）覆盖 Gerrit 字段、事实/警告、保存交互；`tests/panel-deployment.spec.tsx` 覆盖连接与身份；`tests/locales.spec.ts` 覆盖新文案与 setup 错误；`tests/styles.spec.ts` 等既有守卫通过。

#### Scenario: Gerrit 卡片与事实

- **WHEN** 打开 Gerrit Source 卡片（dedicated 非服务账号与 personal 本人账号两种）
- **THEN** 显示所有字段及提示；dedicated 非服务账号显示“不是服务账号”警告；personal 显示本人账号权限/签名/无 worker 凭据说明；中英文均完整

#### Scenario: setup 错误在卡片中定位

- **WHEN** Gerrit setup 因 401 或凭据文件权限失败
- **THEN** 面板在 Gerrit Source 下显示对应中英文问题与修复提示；其他 Source 不受影响

#### Scenario: 状态与健康

- **WHEN** Gerrit 为活动连接，检查 `/orchestrator/api/state` 与概览
- **THEN** `setup.accounts.connections` 含 Gerrit 连接（id/forge/login/repository/web/identity）；部署页显示连接与身份；`health.gerrit` 显示 `ready`/错误等本地化状态

### Requirement: 文档、示例与变更记录

- 文档 SHALL 覆盖 Gerrit 相关主题（与 `add-forge-connections` 的文档清单合并执行；本 change 不改 `docs/*.md`，清单见 `verification.md`）：
  - `docs/001-domain.md`：Gerrit 术语（change、patchset、topic、attention set、Service Users、Change-Id）；
  - `docs/002-authorization.md`：Gerrit 接收规则（只有明确点名的人类消息/评论；未点名/纯投票/标签/系统消息不唤醒；`agent:` personal；`@服务账号`/邮箱/`<GERRIT_ACCOUNT_id>` dedicated；接收表只有 comments 行且未点名不可入；来源 change 只评论；组/跨 forge 顺序）；
  - `docs/003-execution.md`：Gerrit 镜像/宿主准备/`prepareBase`/工作区、执行环境变量（10 个 `DSH_SUPERAGENT_GERRIT_*` 与 `DSH_SUPERAGENT_REPO_*`/`GROUP_*`）、无 worker 凭据/无 CLI、`gerrit_upload` 校验与 Change-Id/topic/目标默认分支、LFS/submodule 限制、结束通知、`change_number` 与跨 forge 组；
  - `docs/004-prompts.md`：Gerrit 覆盖文件、`[superagent]` 前缀/页脚与 tag、Gerrit skill、主 Session 多代码托管说明、团队段/override 规则；
  - `docs/005-panel.md`：Gerrit Source 卡片字段/事实/警告、连接显示、变量声明、健康、setup 错误；
  - `docs/006-deployment.md`：Gerrit 账号创建/服务账号 + 专用组 + Service Users、ACL 默认与最小权限、HTTP password/auth token、netrc 0600、CA、dedicated/personal 步骤与风险、`/accounts/self` 与 ACL 已知差异、单一 Gerrit 与混合部署步骤、prepare/cleanup 示例、限制、安全边界（guardrail/同 OS 警告）、回滚与排障、冒烟清单；
  - `docs/007-architecture.md`：Gerrit 模块（`src/forge/gerrit-*.ts`、`src/sources/gerrit-*.ts`、`src/app/tools/gerrit.ts`）、`tests/gerrit-*.spec.ts`、`KV.gerrit`、Forge 表 Gerrit 列、资源/工具/卡片/提示词、Gerrit reservation 更新、依赖规则；
  - `docs/008-cookbook.md`：Add a forge 的 Gerrit 示例（无凭据 forge、宿主代写、请求验证）、Add a Source 的 Gerrit 触发/策略示例；
  - `README.md`、`SETUP.md`、`examples/profile.cordis.patch.yml`：Gerrit 支持与 profile 示例（单一 `forge: gerrit` 与 GitLab 主 + Gerrit 副）、凭据准备步骤、限制与安全提示；
  - `CHANGELOG.md`：Unreleased 增加 Gerrit forge/Source/工具/prompt/skill、共享账号前缀/页脚（含 GitLab personal 变更与 Meego 对齐）、`KV.gerrit`、setup 错误码、限制与安全边界、非目标；注明内部 BREAKING 与旧 change 被取代。
- 示例/文档 SHALL 不声称未验证的真实实例 capability（例如“已在某公司 Gerrit 3.10 验证”除非确有记录）；真实实例结果按 `verification.md` 回填。
- 文档更新后 SHALL 运行 `pnpm vitest run tests/docs.spec.ts tests/class-docs.spec.ts` 并保持通过；新模块/测试同步登记 `docs/007`。

#### Scenario: 文档清单落实

- **WHEN** 实现完成后按 `verification.md` 清单更新文档
- **THEN** 上述主题均可在对应 `docs/00x` 找到；`tests/docs.spec.ts` 与 `tests/class-docs.spec.ts` 通过；`docs/007` 的模块/测试/持久化表完整

#### Scenario: 部署文档的账号与安全章节

- **WHEN** 运维按 `docs/006-deployment.md` 配置 Gerrit（dedicated 与 personal 两种）
- **THEN** 文档给出服务账号/专用组/Service Users/ACL 默认、netrc 与 CA、`/accounts/self` 与 ACL 不可完全验证的说明、personal 的完整权限与同 OS guardrail 警告、冒烟清单与回滚步骤；不含未经验证的断言

#### Scenario: 变更记录

- **WHEN** 查看 `CHANGELOG.md` Unreleased
- **THEN** 列出 Gerrit 新增能力、共享账号签名变更、GitLab personal 可见前缀/页脚更新、内部 BREAKING、未支持项（投票/Submit、LFS/submodule、新 change 触发、按 topic 自动认领、跨 forge 自动合入、worker Gerrit CLI/凭据）与安全边界提示

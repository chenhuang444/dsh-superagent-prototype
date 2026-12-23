## Purpose

规定 Gerrit 目标分支能力：主项目与 companion 仓库的 `targetBranch` 配置和解析优先级、基于目标分支的 prepare、`gerrit_upload` 的目标分支校验/推送/回读修复与绑定、并发上传与镜像目标 ref 刷新、`target_moved` 与 worker 变基、受理的 `target_branch` 与 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` 环境变量、Gerrit 仓库读取与候选载荷、面板字段以及提示词/文档要求。

## ADDED Requirements

### Requirement: 目标分支配置与解析优先级

Gerrit 目标分支 SHALL 支持两级配置并解析为一个目标分支：

- 主项目的 `GerritAccountsSchema.targetBranch` 可选的字符串，默认空；companion 仓库的 `GerritRepoConfigSchema.targetBranch` 可选的字符串；
- 非空值 SHALL 为合法 git 分支名（`GERRIT_BRANCH_NAME`：字母、数字、`.`、`_`、`/`、`-`，不得以 `-`/`.`/`/` 开头或结尾，不得含 `..`、`//`、`@{`），空字符串或未设置表示未配置；
- `resolveGerrit` SHALL 把非空配置写入对应 `RepoAccount.targetBranch`；空配置不写入该字段；
- 目标分支 SHALL 按以下优先级解析（`gerritTargetBranch`）：工单 `execution.targetBranch`（受理显式 `target_branch`）> 仓库 `RepoAccount.targetBranch` > 仓库 `RepoAccount.defaultBranch`；都缺失时解析为 `undefined`，由调用方以清晰错误失败；
- 不得把 `targetBranch` 当成默认分支解析结果：`RepoAccount.defaultBranch` 仍由项目 `HEAD` 决定，镜像 `HEAD` 仍指向默认分支。

#### Scenario: 主项目配置目标分支

- **WHEN** Gerrit Source 配置 `project: infra/widgets`、`targetBranch: feat/i18n`，项目默认分支为 `main`
- **THEN** 解析后的主仓库带有 `targetBranch: 'feat/i18n'` 与 `defaultBranch: 'main'`；未指定单工单目标时，该仓库工单解析出的目标分支为 `feat/i18n`

#### Scenario: companion 仓库配置目标分支

- **WHEN** companion `web` 配置 `project: acme/web`、`targetBranch: release/1.2`，其默认分支为 `main`
- **THEN** 解析后的 `RepoAccount` id `web` 带有 `targetBranch: 'release/1.2'`；其他未配置目标的仓库仍使用各自默认分支

#### Scenario: 工单覆盖仓库配置

- **WHEN** 仓库配置 `targetBranch: feat/i18n`，而受理结果带 `target_branch: feat/other`，工单 `execution.targetBranch` 为 `feat/other`
- **THEN** 该工单的 prepare、`gerrit_upload`、`DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` 与仓库读取都使用 `feat/other`；同仓库其他未指定目标的工单仍使用 `feat/i18n`

#### Scenario: 未配置即默认分支

- **WHEN** 仓库没有 `targetBranch`，工单没有 `execution.targetBranch`，默认分支为 `main`
- **THEN** 解析出的目标分支为 `main`，与改动前行为一致

#### Scenario: 非法目标分支被拒绝

- **WHEN** 配置的 `targetBranch` 含空白、`..`、`//`、以 `/` 开头或结尾，或为其他不可用 git 分支名
- **THEN** 配置校验失败并指出分支名规则；不保存该配置。若运行时解析到不可用分支名（如损坏记录），`assertGerritTargetBranch` 抛错并在错误中给出分支与项目

### Requirement: prepare 基于目标分支

`prepareGerritWorkspace` SHALL 以解析后的目标分支准备 Gerrit Ticket 工作区：

- 无法解析目标分支、分支名不可用或目标分支不在镜像中时，prepare SHALL 以清晰错误失败（该 Ticket 的 prepare 失败，不启动 worker）；错误 SHALL 指出项目与分支；
- 镜像 SHALL 仍按 `+refs/heads/*:refs/heads/*` 从 Gerrit fetch，并保持 `HEAD` 指向 `repo.defaultBranch ?? target`；
- 工单目录缺失或为空时，宿主 SHALL clone 镜像，并把工单分支建立在 `origin/<target>` 上（本地分支名仍为 Ticket 短名经 git 安全字符处理后的名字），并把该分支的上游设为 `origin/<target>`；
- 工单目录非空时 SHALL 保持现有内容与分支不变（重试保留 worker 提交）；
- 目标分支存在性 SHALL NOT 在 setup 阶段校验；setup 仍只解析项目 `HEAD` 默认分支。

#### Scenario: 从目标分支检出新工单

- **WHEN** 工单目录为空、目标分支为 `feat/i18n`、镜像与 Gerrit 上有该分支，且 Ticket 短名为 `fix-gap-1a2b3c4d5e6f`
- **THEN** 宿主 fetch 镜像并 clone 到工单目录，从 `origin/feat/i18n` 创建本地分支 `fix-gap-1a2b3c4d5e6f`，并将其上游设为 `origin/feat/i18n`；本地提交身份仍为 Gerrit 账号与提交邮箱

#### Scenario: 目标分支不在镜像

- **WHEN** 配置的目标分支为 `feat/i18n`，但 Gerrit 项目没有该分支（镜像 fetch 后 `refs/heads/feat/i18n` 不存在）
- **THEN** prepare 失败，错误说明该项目的目标分支不在镜像中；不 clone、不启动 worker，其他 Ticket 不受影响

#### Scenario: 目标分支名缺失或不可用

- **WHEN** 仓库既没有 `defaultBranch` 也没有可用目标分支，或目标分支名包含不安全 ref 语法
- **THEN** prepare 失败并指出项目及错误；不创建工单目录

#### Scenario: 重试保留已有提交

- **WHEN** 工单目录已存在且含 worker 的提交或未跟踪文件，prepare 再次运行
- **THEN** 宿主仍更新镜像，但不覆盖目录、不切换分支、不重置上游；已有提交保留

### Requirement: gerrit_upload 目标分支、回读修复与绑定

`gerrit_upload` SHALL 保持无参数，并由宿主把工单的提交上传到解析后的目标分支：

- 宿主 SHALL 按「目标分支配置与解析优先级」解析目标分支，并校验其为可用分支名；
- 宿主 SHALL 从 Gerrit 现取目标分支（临时 bare 仓库 fetch `+refs/heads/<target>:refs/heads/target`）；不得复用 prepare 时的旧目标 tip；
- `validateCommit` SHALL 校验工单工作区干净、分支属于工单、作者与提交者邮箱属于 Gerrit 账号、提交是单个非 merge 提交且 `target..commit` 恰有一个提交；提交的父提交只需可达目标分支，因此基于较旧目标 tip 的提交 SHALL 仍被接受（由 `target_moved` 提示变基）；
- 宿主 SHALL 推送唯一 refspec `refs/heads/work:refs/for/<target>%topic=<topic>`，不传其他 push option；
- 宿主 SHALL 回读 change 并校验 change 编号、状态 `NEW`、当前提交 SHA 与 patchset，然后记录 `KV.gerrit.upload` 并绑定到 Ticket；`reused` 语义与一工单一 change/仓库、Change-Id 规则保持既有行为；
- 多个工单/agent SHALL 能同时向同一目标分支上传 change；宿主不按目标分支串行化上传、不自动提交/合并，也不把目标分支前进当作错误。

回读修复（`findChangeByChangeId`）SHALL：

- 查询保持 `changes/?q=project:<project> change:<Change-Id>&o=CURRENT_REVISION&n=10`，不要求 `o=CURRENT_COMMIT`；
- 从 `current_revision` 读取当前补丁集提交 SHA（仅在缺失时回退 `revisions[current_revision].commit`）；
- 从 `revisions[current_revision]._number` 读取补丁集编号（回退 `current_revision_number`）；
- 上传后的验证、记录与绑定因此在 Gerrit 只返回 `current_revision`、`revisions[]` 不带 `commit` 时也能成功。

#### Scenario: 推送到配置的目标分支

- **WHEN** Gerrit 仓库配置 `targetBranch: feat/i18n`，工单在 ticket branch 上提交一个非 merge 提交并调用 `gerrit_upload`
- **THEN** 宿主现取 `feat/i18n`，校验提交在 `feat/i18n` 上恰有一个非 merge 提交，推送 `refs/heads/work:refs/for/feat/i18n%topic=<topic>`，回读该 change 并记录、绑定；返回 `change_number`、`url`、`patchset`、`reused`

#### Scenario: 工单 target_branch 覆盖仓库目标

- **WHEN** 仓库配置 `targetBranch: feat/i18n`，受理 `target_branch` 为 `feat/other`，worker 调用 `gerrit_upload`
- **THEN** 推送 refspec 使用 `refs/for/feat/other%topic=<topic>`，校验与回读也针对 `feat/other`

#### Scenario: 基于较旧目标 tip 的提交仍被接受

- **WHEN** 工单的提交基于旧目标 tip，目标分支在期间前进，但 `target..commit` 恰有一个非 merge 提交
- **THEN** 校验通过并推送 change；结果带 `target_moved: true`（见下一条）

#### Scenario: 回读使用 current_revision

- **WHEN** 上传推送成功，Gerrit 的 change 查询只返回 `current_revision` 与 `revisions[current_revision]._number`，`revisions[current_revision]` 不带 `commit` 字段
- **THEN** `findChangeByChangeId` 返回该当前提交 SHA 与 patchset；`gerrit_upload` 校验通过、写入上传记录并绑定 change，不因缺少 `revisions[].commit` 失败

#### Scenario: 多个工单并发上传同一目标分支

- **WHEN** 两个工单或两个 agent 同时向 `feat/i18n` 调用 `gerrit_upload`，各自基于各自的目标 tip 提交
- **THEN** 两者各自推送到 `refs/for/feat/i18n`，形成各自 topic 的 change；宿主不互相阻塞，也不代替 Gerrit 安排提交顺序；无冲突时由项目的 `REBASE_IF_NECESSARY` 在提交时变基

#### Scenario: 目标分支被拒绝

- **WHEN** Gerrit 拒绝推送或拒绝从 Gerrit fetch 目标分支
- **THEN** 工具报错并指出目标分支与项目；不记录新上传

### Requirement: 镜像目标 ref 刷新、`target_moved` 与 worker 变基

- `gerrit_upload` 在从 Gerrit 现取目标分支后 SHALL 刷新持久镜像的 `refs/heads/<target>`（`refreshGerritMirrorBranch`），使其等于刚现取的目标 tip；该刷新发生在提交校验与推送之前，因此即使随后校验/推送失败，worker 仍可获取刷新后的目标；
- 镜像的其他 ref SHALL 保持 prepare 时的快照，不被上传刷新；镜像整体 fetch 仍只在 prepare 时发生；
- 当提交的父提交不是现取目标 tip 时，上传结果 SHALL 包含可选 `target_moved: true`；提交父提交等于现取目标 tip 时 SHALL NOT 包含该字段。该判断同时适用于新上传与 `reused`；
- `gerrit_upload` 工具描述、Gerrit 提示词与 skill SHALL 说明：worker 收到 `target_moved: true` 后，应 `git fetch origin <target>`、把提交变基到 `origin/<target>`（保留 Change-Id），再次调用 `gerrit_upload` 上传同一 change 的新 patchset，然后才报告 ready；多个 change 可指向同一分支，提交前可先 fetch/rebase；目标分支由宿主决定，worker 不自行选择/切换，若需求与目标冲突则报告 blocked；
- 宿主 SHALL NOT 因 `target_moved` 自动变基、拒绝推送、自动重试或代替 worker 提交；该信号是提示而非强制。

#### Scenario: 目标前进后返回 target_moved

- **WHEN** 工单分支的提交父提交为旧目标 tip，上传时现取的目标 tip 已前进
- **THEN** 宿主先刷新持久镜像的 `refs/heads/<target>` 为现取 tip，再校验并推送；返回结果包含 `target_moved: true`；worker 可从镜像 `git fetch origin <target>` 并 rebase

#### Scenario: 基于当前目标 tip 的上传

- **WHEN** 提交的父提交就是现取目标 tip
- **THEN** 结果不包含 `target_moved`；worker 不需要因目标前进而重传

#### Scenario: 重复上传且目标已前进

- **WHEN** 工单已记录 change，worker 再次调用 `gerrit_upload`，提交已是 change 当前补丁集（`reused: true`），但其父提交落后于现取目标 tip
- **THEN** 仍刷新镜像目标 ref，返回 `reused: true` 与 `target_moved: true`，不一致时由 worker 变基后重传

#### Scenario: 其他分支保持快照

- **WHEN** 上传刷新了目标 `feat/i18n` 后，worker 检查镜像的另一个分支 `main`
- **THEN** `main` 仍是 prepare 时 fetch 的快照；只有 `feat/i18n` 被上传刷新

### Requirement: 受理 target_branch 与 worker 环境变量

- `orchestrator_eval_decide`（评估 accept）与 `orchestrator_route`（accept 项）SHALL 接受可选 `target_branch`，并把它作为该 accept 的 `targetBranch` 存入每个新工单的 `Execution.targetBranch`；一个 accept 跨多个仓库时，每个仓库的工单都记录同一值；
- 主 Session 的提示词（Gerrit admission、dispatch 及多 forge 说明）与工具描述 SHALL 要求：仅当请求者明确指定目标分支（例如“提交到 feat/i18n”“基于 feat/i18n”）时才填写 `target_branch`，否则省略；不得依据上下文或偏好自行挑选；`target_branch` 只对 Gerrit 仓库生效，适用于该 accept 的每个仓库；
- `target_branch` 在非 Gerrit 仓库不产生 GitLab MR 目标分支等效果；文档不得宣称 GitLab 支持；
- Gerrit Source 的执行环境 SHALL 新增 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`，值为解析后的目标分支（工单 `execution.targetBranch` > 仓库 `targetBranch` > 默认分支）；非 Gerrit 工单该变量为空字符串；部署级环境只在主 forge 为 Gerrit 时带值；
- 该值在 prepare、上传与 worker 提示词中一致；工单的 `Execution.targetBranch` 随工单持久化，重启/重试不丢失。

#### Scenario: 显式命名目标分支的 Gerrit 受理

- **WHEN** 请求者在 Gerrit 评论中明确要求把改动提交到 `feat/i18n`，主 Session 的 accept 带 `target_branch: feat/i18n`
- **THEN** 生成的工单 `execution.targetBranch` 为 `feat/i18n`；worker 环境 `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` 为 `feat/i18n`；prepare 与上传以其为目标

#### Scenario: 未命名目标分支的受理

- **WHEN** 请求没有明确指定目标分支
- **THEN** 主 Session 省略 `target_branch`；工单没有 `execution.targetBranch`；环境变量为仓库配置的目标分支或默认分支

#### Scenario: 多仓库 accept 复用同一 target_branch

- **WHEN** 一个 accept 声明两个仓库（其中至少一个是 Gerrit 仓库）并带 `target_branch: release/1.2`
- **THEN** 两个工单的 `execution.targetBranch` 都是 `release/1.2`；Gerrit 工单使用它，GitLab 仓库的工单不因此改变 MR 目标分支；GitLab 工单的 Gerrit 变量为空

#### Scenario: 非 Gerrit 工单不泄露目标变量

- **WHEN** 检查 GitLab 主 + Gerrit 副部署中一个 GitLab 工单或部署级环境
- **THEN** `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` 为空字符串，与其他 Gerrit 变量一样不泄露到非 Gerrit 工单

### Requirement: 仓库读取与候选上下文

- Gerrit 仓库的文件与目录读取（`readPath`）SHALL 使用 `repo.targetBranch`（配置的目标分支），未配置时用 `repo.defaultBranch`，仍未知时回退 `master`；读取内容来自该分支；
- `orchestrator_eval` 返回的候选 `repositories[]` SHALL 仅在仓库配置了 `targetBranch` 时包含 `target_branch` 字段；未配置时保持既有字段（`id`、`forge`、`project`、`description?`、`primary`、`default_branch?`）；`source_repo` 不变；
- 候选卡片/仓库选择与 `orchestrator_eval_read` 的仓库读取 SHALL 使用该仓库目标分支；评估可据此判断请求涉及的分支与仓库；
- 该上下文不改变仓库 id、角色、排序或既有字段含义。

#### Scenario: 读取目标分支上的文件

- **WHEN** 仓库配置 `targetBranch: feat/i18n`，主 Session 或 worker 读取仓库中的一个文件或目录
- **THEN** Gerrit 文件内容端点与 Gitiles 目录列表都使用 `refs/heads/feat/i18n`；未配置目标分支时使用默认分支

#### Scenario: 候选上下文包含配置的目标分支

- **WHEN** `orchestrator_eval` 为多仓库部署构建上下文，其中一个 Gerrit 仓库配置了 `targetBranch: feat/i18n`，另一个未配置
- **THEN** 配置了的仓库项带有 `target_branch: 'feat/i18n'`；未配置的仓库项不含 `target_branch`；两者都保留既有字段

### Requirement: 面板字段与 setup 重启

- Gerrit Source 卡片 SHALL 为主项目提供可选 `targetBranch` 字段，并为每个 companion 仓库卡片提供可选 `targetBranch` 字段，中英文标签为“目标分支（可选）/ Target branch (optional)”；输入须通过 Gerrit 分支名校验，留空表示默认分支；
- 卡片提示 SHALL 说明：留空使用默认分支；多个工单/agent 可同时提交到同一分支；上传会刷新镜像并提示落后工单 rebase；受理 `target_branch` 可覆盖单个工单；
- 保存 `targetBranch` SHALL 视为 setup 字段：先执行 Gerrit 账号/项目检查，成功则重启 dsh-superagent；检查失败则拒绝保存；现有 `repos`、`url`、`project` 等字段的行为不变；
- 面板事实、健康与 setup 错误不因本字段改变语义；配置的目标分支存在性不在 setup 检查。

#### Scenario: 保存主项目目标分支

- **WHEN** 在 Gerrit 卡片填写主项目目标分支 `feat/i18n` 并保存
- **THEN** 保存触发 Gerrit setup 检查；通过后重启 dsh-superagent；重新读取配置时 `targetBranch` 为 `feat/i18n`，解析后的主仓库带该目标

#### Scenario: 保存 companion 目标分支

- **WHEN** 在 companion `web` 的卡片填写目标分支 `release/1.2` 并保存
- **THEN** 保存触发 Gerrit setup 检查并重启；解析后的 `web` 仓库带 `targetBranch: 'release/1.2'`；清空该字段则表示 `web` 使用默认分支

#### Scenario: 非法分支名在面板被拒绝

- **WHEN** 在目标分支字段输入含空白或 `..` 等不合法分支名
- **THEN** 字段校验失败，不保存该配置，不触发重启

### Requirement: 提示词、skill 与文档

- Gerrit worker 提示词（`worker.md`、`work.md`、`cli.md`）、主 Session 的 `admission.md`/`dispatch.md` 与 `skills/dsh-superagent-gerrit/SKILL.md` SHALL 覆盖：目标分支变量与来源优先级、宿主决定目标分支（worker 不自行选择/切换、冲突时报告 blocked）、多个 change 同分支的 fetch/rebase、`target_moved: true` 后的重传流程；主 Session 仅在请求者明确命名时填写 `target_branch`，否则省略，并适用于该 accept 的所有仓库；
- 多 forge 的 `runtime/forges` 说明与 `gerrit_upload` 工具描述 SHALL 同步说明目标分支与 `target_moved`；
- 文档 SHALL 同步更新：`docs/003`（prepare、`gerrit_upload`、镜像、执行变量表）、`docs/004`（Gerrit 提示词指导）、`docs/006`（卡片字段、setup/execution、并发与限制、镜像说明、错误表）、`docs/007`（配置、上传、环境、读取、模块/测试表）、`CHANGELOG.md`、`SETUP.md`（Gerrit 字段与默认值适用处）；不得声称已验证真实 Gerrit 上的并发/变基行为；
- 既有 GitHub/GitLab 提示词快照与工作流用词约束保持：Gerrit 文本不得引入其他 forge 的工作流词。

#### Scenario: worker 收到 target_moved 的指导

- **WHEN** 检查 Gerrit worker 的渲染提示词或 skill
- **THEN** 含 `$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`、目标分支来源优先级、`git fetch origin $DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`、rebase 到 `origin/$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`（保留 Change-Id）、`target_moved: true` 后再次 `gerrit_upload` 并等待新 patchset 再 ready、不得自行选择或切换目标分支、冲突时报告 blocked

#### Scenario: 主 Session 的 target_branch 指导

- **WHEN** 检查 Gerrit `admission.md`/`dispatch.md` 或单 Gerrit 部署的主 Session 提示词
- **THEN** 说明仅当请求者明确命名目标分支（如“提交到 feat/i18n”“基于 feat/i18n”）时传 `target_branch`，否则省略使用仓库配置/默认分支；不得凭上下文猜测；适用于该 accept 的每个仓库；仅 Gerrit 仓库使用

#### Scenario: 文档同步与未验证边界

- **WHEN** 阅读 `docs/003`、`docs/006`、`docs/007`、`docs/004`、`CHANGELOG.md` 与本 change 的 `verification.md`
- **THEN** 目标分支配置/优先级、prepare/上传/镜像刷新、`target_moved`、受理字段、环境变量、读取/候选与面板字段均有描述；`verification.md` 区分由测试覆盖与待验证的真实 Gerrit 行为

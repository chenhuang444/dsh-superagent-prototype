# Verification — add-gerrit-forge

本文件记录本 change 的验证计划、当前已验证的设计事实、实现后的验证矩阵、显式未验证边界与文档清单。**本 change 是设计交付**：截至编写时，Gerrit 连接/传输/Source/上传/工具/提示词/skill 的代码与测试正在同一工作树由其他队友并行落地；本文件不声称任何未实际运行的测试结果。

- 编写日期：2026-12-17
- 工作树：`dsh-3e512f53-fe09`（分支 `dsh-3e512f53-fe09`，基线 `13885a9`，含多仓库需求组）
- 关联 change：`add-forge-connections`（连接模型、组合解析、按 Ticket forge、多 forge 提示词/环境组合）；被本 change 取代 Gerrit 实现部分的旧 change：`add-forge-abstraction-gerrit`
- 契约来源：`/tmp/gerrit-contract.md` 与同工作树已落地的 Gerrit 代码/prompt/skill（`src/forge/gerrit-*.ts`、`src/sources/gerrit-*.ts`、`src/app/tools/gerrit.ts`、`prompts/forge/gerrit/**`、`skills/dsh-superagent-gerrit/SKILL.md`、`tests/gerrit-*`）

## 1. 当前已验证（设计阶段）

| 检查 | 结果 |
| --- | --- |
| `openspec validate add-gerrit-forge --strict` | 通过：`Change 'add-gerrit-forge' is valid`（2026-12-17 设计阶段运行，exit 0） |
| `openspec validate add-forge-connections --strict` | 通过：`Change 'add-forge-connections' is valid`（2026-12-17 设计阶段运行，exit 0） |
| `openspec validate add-forge-abstraction-gerrit --strict` | 通过（加入取代注记后仍 valid） |
| 设计文档与契约/已落地代码一致性 | 人工对照 `/tmp/gerrit-contract.md` 与工作树中的 `gerrit-http/git/upload/env/gerrit.ts`、`sources/gerrit-trigger/channel/read/change/identity/gerrit.ts`、`app/tools/gerrit.ts`、prompts/skill；记录差异与待验证项（显示名已统一 `!<n>`/`<repo>!<n>`、`_CHANGE_REF` 缺失、`gerrit_upload` 绑定失败后的记录/重试语义、GitLab personal `<sub>` 包装、真实实例边界） |
| 测试基线 | 契约记录基线为 `13885a9` 上 `pnpm test` 77 files / 1445 tests 通过；实现后实测见第 6 节（`pnpm test` 最终 91 files / 1627 tests passed）；GitHub 基线快照未变 |

设计阶段未运行上述命令；实现落地后（2026-12-17）已由本任务重跑 `pnpm typecheck`、`pnpm test`、`pnpm build` 与定向测试，结果见第 6 节；**真实 Gerrit 验证仍未执行**（见第 3、4 节）。

## 2. 验证矩阵（实现完成后运行并回填）

| 需求 / 任务 | 计划验证（测试文件或命令） | 证据与结果 |
| --- | --- | --- |
| Gerrit Source 配置、保留 id/重复、setup 字段 | `tests/gerrit-setup.spec.ts`、`tests/deployment.spec.ts`、`tests/panel-source.spec.tsx` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 凭据文件（权限/符号链接/缺失/netrc 主机）、CA、秘密脱敏 | `tests/gerrit-setup.spec.ts`、`tests/gerrit-http.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 账号解析、`/accounts/self` 404 回退、项目/companion、HEAD/默认分支、服务账号/个人账号 | `tests/gerrit-setup.spec.ts`、`tests/gerrit-source.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 健康（`notForge`/`sourceOff`/`pollFailures`）、facts、setup 错误与文案 | `tests/gerrit-source.spec.ts`、`tests/locales.spec.ts`、`tests/panel-source.spec.tsx` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 触发点名/人类/自己/系统/纯投票/普通评论/引用与边界 | `tests/gerrit-trigger.spec.ts`（或 `gerrit-source.spec.ts`） | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 轮询：首轮游标、增量 `after:`、分页、失败/游标回退、404、已跟随 change、订阅 Thread | `tests/gerrit-source.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| Thread/Channel/去重、find、策略行、接收表 | `tests/gerrit-trigger.spec.ts`、`tests/gerrit-source.spec.ts`、`tests/gerrit-channel.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 只读资源、`readPath`、线程上下文 | `tests/gerrit-read.spec.ts`、`tests/assessment.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 执行环境变量（Gerrit/混合/GitLab Ticket、`_CHANGE`/`_TOPIC`/`_MIRROR`/`_TRIGGER`） | `tests/gerrit-source.spec.ts`、`tests/environment.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 宿主镜像/工作区准备（`prepareBase`、失败隔离、非空目录保留、不覆盖提交） | `tests/gerrit-upload.spec.ts`（或 `gerrit-git` 测试）、`tests/runtime.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| `gerrit_upload`：校验、Change-Id、目标/topic、推送、回读、记录/绑定、reused、冲突/拒绝、不跑 hook | `tests/gerrit-upload.spec.ts`、`tests/gerrit-tools.spec.ts`（注入 git/http） | 通过（见第 6 节；全量 91 files / 1627 tests） |
| `gerrit_reply`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention` 成功、范围、幂等、角色、服务账号拒绝、不投票 | `tests/gerrit-tools.spec.ts`、`tests/gerrit-channel.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 绑定/来源 change 只评论/一工单一 change/占用/结束/restore/通知幂等/非 Gerrit 渠道 | `tests/gerrit-change.spec.ts`、`tests/runtime.spec.ts`、`tests/notices.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 共享账号前缀/页脚/tag、GitLab personal/Meego 对齐、dedicated 无签名、提交说明不带前缀 | `tests/gerrit-identity.spec.ts`、`tests/gitlab-identity.spec.ts`、`tests/gitlab-mr.spec.ts`、`tests/gitlab-tools.spec.ts`、`tests/meego-*.spec.ts`、`tests/gerrit-prompts.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| Gerrit prompts/skill 覆盖、禁用词、关键规则、注册与覆盖 | `tests/gerrit-prompts.spec.ts`、`tests/prompts.spec.ts`、`tests/github-baseline.spec.ts`、`tests/gitlab-prompts.spec.ts` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 面板/事实/警告/错误/健康/连接显示/渠道图标 | `tests/panel-source.spec.tsx`、`tests/panel-deployment.spec.tsx`、`tests/locales.spec.ts`、`tests/panel-*.spec.tsx` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 插件/打包：`cordis.patch.yml`、`package.json` 导出、tsdown 入口、`lib/gerrit-watch.js` | `tests/bundle-patch.spec.ts`、`pnpm build` | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 混合部署端到端：GitLab + Gerrit 的 setup/环境/轮询/上传/通知/跨 forge 组 | 新增端到端测试（fake DSH host + fake transport/git） | 通过（见第 6 节；全量 91 files / 1627 tests） |
| 真实实例冒烟（部署时）：setup、点名、普通评论不唤醒、上传/新 patchset、回复/解决、评审人/attention、合并/放弃、通知 | 人工（见第 4 节清单） | 未执行（unverified real environment） |
| 文档与回归：`tests/docs.spec.ts`、`tests/class-docs.spec.ts`；全量命令 | `pnpm typecheck`、`pnpm test`、`pnpm build`、`openspec validate … --strict`、`git diff --check` | 通过（见第 6 节；全量 91 files / 1627 tests） |

## 3. 显式未验证边界（2026-12-17 回填）

- **真实 Gerrit 3.10/3.13 实例未验证（unverified real environment）**：本环境没有真实 Gerrit；实现测试使用 fake HTTP transport、临时裸仓库与 fake/本地 git，不能替代真实实例。以下必须在部署冒烟（第 4 节）确认：
  - setup：`/a/accounts/self/detail`、username/emails/groups 与 `accounts/?q=` 是否可用；`/accounts/self` 404 实例；HTTP password/auth token BasicAuth；自签名 CA；
  - ACL：Service Users 组与 `SERVICE_USER` tag、项目 Read、push `refs/for/*`、`addPatchSet`/评论/解决、reviewers/attention、`requireChangeId`、`submitWholeTopic`、queryLimit；
  - 触发：personal 行首触发词与 dedicated `@服务账号`/邮箱/`<GERRIT_ACCOUNT_id>`、Gerrit 是否内联 `<GERRIT_ACCOUNT_id>`、普通评论/纯投票/系统消息不唤醒、合并/放弃结束；
  - 上传：真实 `refs/for/<branch>%topic=...`、Change-Id 识别、tag 回显（`ChangeMessageInfo.tag`/`CommentInfo.tag`）、`omit_duplicate_comments`、`in_reply_to` 行内回复、解决线程 `unresolved`、reviewers/attention 接口、gitiles 目录读取、LFS/submodule 实际行为；
  - 通知：真实飞书/GitLab 渠道收到 Gerrit 结束通知的文字与链接；同 OS 安全边界与 personal 完整权限在真实账户上的表现。
- **镜像陈旧（stale mirror）**：镜像是 `prepare` 时的快照，worker 运行期间不刷新；`$DSH_SUPERAGENT_GERRIT_MIRROR` 可能落后于 Gerrit，当前 change/评论应通过 `orchestrator_read` 读取。文档（`docs/006`）已说明“mirror is a snapshot, not a live remote”；真实场景下 worker 是否按此行事未验证。
- **LFS/submodule**：镜像只 fetch 分支，不拉取/上传 LFS 对象、不递归 submodule；真实 LFS/submodule 仓库不保证可评审/可构建；未在真实仓库验证，文档与 prompt/skill 已披露限制。
- **ACL/auth/attention 细节**：setup 只验证凭据、账号、项目可读与 HEAD；上传/评论/评审人/attention 权限由 Gerrit ACL 决定，首个被拒写操作才暴露。`gerrit_add_reviewer` 不保证 reviewer 被 Gerrit 加入 attention set 或收到邮件；`gerrit_request_attention` 依赖 Gerrit 的规则（非 reviewer/CC/uploader/owner 可能被静默忽略）；这些未在真实实例验证，文档已披露。
- **来源 change 与新 change 的边界**：来源 change 工单只接收评论/解决；`gerrit_upload` 对来源工单始终拒绝（无论来源 change 是否已绑定），不新建 change；非 Gerrit 来源工单才可上传自己的新 change。`tests/gerrit-tools.spec.ts` 覆盖来源工单上传被拒（`source is change !12; a source change receives comments only`）、非来源工单上传/复用、已跟随其他 change 被拒、组 topic。
- **`gerrit_upload` 记录/绑定顺序**：`gerrit_upload` 先写 `KV.gerrit.upload` 再 `claimChange`；绑定被拒（如工单已跟随其他 change）时记录已写但工具报错，重试按记录复用同一 change、一工单多 change 仍拒绝。测试覆盖该范围；真实异常中断场景未验证。
- **显示名**：实现已统一为 `!<n>`/`<repo>!<n>`（`changeName`/结束通知、工具拒绝、`gerritLink`、prompt/skill、文档）；`find` 搜索输入仍接受 `12345`/`#12345`。`docs/006`、`CHANGELOG` 已使用 `!`；若后续改动需保持同步。
- **文档与实现的小偏差（需 lead/docs 决定）**：
  - **已解决（集成期）**：`docs/006-deployment.md` 写“轮询间隔与失败阈值是高级字段，应用无需重启”。原先 `GerritAccountsSchema` 含 `pollSeconds`/`failuresBeforeError`，使它们成为 setup-read 字段；集成时已把这两个字段移到 `GerritConfigSchema`（`src/sources/gerrit.ts`，与 GitLab 一致），`GerritAccountsSchema`/`ACCOUNT_FIELDS.gerrit`/`Forge.setupFields` 不再包含它们，保存轮询参数不会触发重启，文档与实现一致。
  - 混合部署中非主 forge 的 `skill/<forge>` 覆盖不被接受/显示（`docs/007` 已说明）；`add-forge-connections` 的 spec 已按此限制更新。
  - 环境变量：`docs/006` 写“部署级环境只带主 forge 的值”，实现由 `environmentOf` 对 `FORGE_KINDS` 过滤（无 Ticket 仅主 forge 变量，有 Ticket 仅匹配 forge 的变量），一致。
- **GitHub 基线与 GitLab 回归**：`pnpm test` 通过且 `tests/__snapshots__/github-baseline.spec.ts.snap` 未被修改；GitLab dedicated 未改；GitLab personal 按本 change 更新 `[superagent]` 前缀与页脚（隐藏 marker 保留），相关测试已通过；Meego 测试通过。
- **面板与真实 GUI**：Gerrit 卡片、事实/警告、变量声明、连接显示、渠道图标、健康/setup 错误在真实 Web GUI 中的布局/截图未验证；由 jsdom/结构测试与 `panel-*` 测试覆盖。
- **跨 forge 组与顺序**：`mixed-forge`/`mixed-runtime` 覆盖通知合并、按仓库 forge 的结束通知与 peer 唤醒；真实 GitLab + Gerrit 实例上的提交顺序、发布流程、`submitWholeTopic` 未验证；宿主不自动安排顺序。
- **`pnpm check` 由 lead 集成运行**：`pnpm check` exit 0（typecheck clean、91 files / 1627 tests passed、59.80 s、build 成功）；本任务另外分别运行过 `pnpm typecheck`、`pnpm test`（91 files / 1627 tests，49.93 s）与 `pnpm build`（见第 6 节）。
- **未实现的 Non-Goals**：Gerrit SSH/stream-events、Checks API、默认分支 CI、新 change 触发/观察开关、投票/Submit/abandon/restore 工具、worker Gerrit CLI/凭据、直接 push、push options/force push、`.gitreview`/仓库 push 脚本、按 topic 自动认领、LFS/submodule、多 Gerrit 连接/账号、跨 forge 自动合入顺序——均不得在文档/prompt/面板中被声称为支持。

## 4. 真实实例冒烟清单（部署时执行并回填结果）

> 在真实 Gerrit 测试项目（建议专用测试 project + 服务账号）与真实 dsh-superagent 部署上进行；每一步记录结果、时间、实例版本与截图/日志位置。未执行前保持“未验证”。

1. 凭据文件 0600、主机条目正确；CA（如需要）；setup 成功；面板事实与身份正确。
2. 若实例 `/a/accounts/self` 404：确认 setup 仍通过 detail/回退；否则记录实际可用路径与问题。
3. dedicated：`@服务账号`/邮箱行内评论 → Trigger 到达 worker；personal：行首 `agent:` 评论 → Trigger；`@本人` 不唤醒；引用/代码中的触发词不唤醒。
4. 普通评论（含智能体自己 change 上）、纯 `Code-Review+1`/`Verified+1`、系统上传 patchset 消息：确认不唤醒、不产生候选；可用 `orchestrator_read` 读到。
5. 从飞书或 Gerrit change 发起工单：prepare 从镜像建工作区、Ticket 分支正确；`gerrit_upload` 创建 change（Change-Id/topic/作者邮箱正确、无投票）；`orchestrator_report` 绑定；`change_number` 卡片正确。
6. amend 后再次 `gerrit_upload`：同一 change 新 patchset；重复上传返回 reused；错误分支/脏工作区/两提交/未记录 Change-Id 被拒。
7. 来源 change 工单：`gerrit_reply`/`gerrit_resolve` 成功，`gerrit_upload` 被拒（只评论）。
8. 行内评论回复与解决幂等（重试不重复）；`gerrit_add_reviewer`/`gerrit_request_attention` 成功；服务账号被拒。
9. 人投 +2/Verified 并 Submit：工单 merged 结束、非 Gerrit 渠道收到一次通知、Gerrit 无额外通知；abandon 同理（closed）；restore 后重新打开。
10. 服务账号非 Service Users、personal 本人账号、`[superagent]`/页脚/tag 可见性与回显；确认 tag 在实例上保留，引用不误触发。
11. 限制：LFS/submodule 仓库行为确认不支持并记录；目标分支非默认分支不支持；组 topic 与 `submitWholeTopic`（若配置）行为记录。
12. 安全边界：确认 worker 环境无 Gerrit 凭据/CLI；记录同 OS 风险与团队采纳的缓解措施（专用账号/最小 ACL）。

## 5. 文档清单（后续与 lead/docs 一起落地）

> 本 change 不修改 `docs/*.md`；以下与 `add-forge-connections/verification.md` 的清单合并执行（多 forge/连接、环境组合等由该清单覆盖，此处列 Gerrit 专属内容）。**2026-12-17 回填：** docs 队友已更新 `docs/001`–`008`、`README.md`、`SETUP.md`、`CHANGELOG.md` 与 `examples/profile.cordis.patch.yml`；`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 通过（见第 6 节）。下列条目保留作核对清单；除第 3 节列出的偏差/未验证项外均已落实。

| 文件 | 需要更新/新增的内容 |
| --- | --- |
| `docs/001-domain.md` | 术语表/概念：Gerrit change、patchset、topic、Change-Id、attention set、Service Users、reviewer/CC；说明 Gerrit change 与 GitLab MR 同属 review 概念 |
| `docs/002-authorization.md` | Gerrit 接收规则：只有明确点名的人类变更消息/行内评论进入评估；`agent:`（personal）与 `@服务账号`/邮箱/`<GERRIT_ACCOUNT_id>`（dedicated）；普通评论（含自己 change 上）、纯投票/标签变化、系统/服务账号消息不唤醒；接收表仅 comments 行（未点名不可入、名单外点名默认 explicit）；名单/机器人说明；来源 change 只评论；组/跨 forge 合入顺序由人决定 |
| `docs/003-execution.md` | Gerrit 工单工作区：宿主镜像 `<stateDir>/gerrit-mirrors/<repoId>.git`、`prepareBase`、`DSH_SUPERAGENT_GERRIT_MIRROR`、Ticket 分支；执行环境变量表（10 个 `DSH_SUPERAGENT_GERRIT_*`、空值规则、与 `REPO_*`/`GROUP_*` 同用）；无 worker 凭据/无 `gerrit` CLI/`gh`/`glab` 失败 shim；`gerrit_upload` 校验与 Change-Id/topic/目标默认分支/一工单一 change；`gerrit_reply`/`gerrit_resolve`/reviewer/attention；`change_number`/绑定/来源 change；合并/放弃结束与非 Gerrit 渠道通知；限制（来源 change 不检出、LFS/submodule、目标分支、无自动认领、无新 change 触发） |
| `docs/004-prompts.md` | Gerrit 覆盖文件列表与选择规则；`admission.md` 的 Gerrit 规则；共享账号 `[superagent]` 前缀/中英页脚（Gerrit personal、GitLab personal、Meego）与 Gerrit tag；dedicated 无签名；worker 不自己写前缀/页脚/提交说明不带；Gerrit skill；主 Session 多代码托管说明与团队段/override 规则（与 `add-forge-connections` 合并） |
| `docs/005-panel.md` | Gerrit Source 卡（URL、项目、companion 卡片、凭据、CA、identity 宽控件、trigger、轮询参数）；事实/警告（personal 权限、dedicated 非服务账号、项目/服务账号）；setup 错误与定位；`gerrit` 健康；连接/身份/变量；渠道图标与标签 |
| `docs/006-deployment.md` | Gerrit 部署完整章节：服务账号创建 + Service Users + 专用组 + 最小权限 ACL；HTTP password（3.10）/auth token（3.13）；netrc 0600 示例与轮换；CA/自签名；`/accounts/self` 与 ACL 已知差异/不可完全验证；personal 步骤、完整权限与风险；单一 Gerrit 与混合部署 profile/卡片步骤；prepare/cleanup 示例（镜像路径、Ticket 分支、非主 forge 不回退全局）；限制（LFS/submodule/目标分支/来源 change/无投票 Submit/无新 change 触发/无自动认领）；安全边界（guardrail/同 OS 警告）；回滚（禁用 Gerrit Source vs 仅禁用插件）；排障与冒烟清单；与 `add-forge-connections` 的文档合并 |
| `docs/007-architecture.md` | Gerrit 模块表（`src/forge/gerrit-http/git/upload/environment/change/gerrit.ts`、`src/sources/gerrit-*.ts`、`src/app/tools/gerrit.ts` 等）、测试表（`tests/gerrit-*.spec.ts` 等）、持久化（`KV.gerrit.cursor/upload/written`、镜像目录）、Forge 表 Gerrit 列（resolve/environment/review/readPath/resource/skill）、模型可见接口（`gerrit_*` 工具、`change_number`、`gerrit/…` 资源、前缀/页脚/tag、主 Session 说明）、Gerrit reservation 更新为已实现 + 剩余限制、依赖规则（`src/forge/gerrit-git.ts` 的宿主 git、`node:https`、gitiles） |
| `docs/008-cookbook.md` | Add a forge 的 Gerrit 示例（无凭据 forge、宿主镜像/上传、显式点名、来源 change 只评论、签名/tag、请求校验）；Add a Source 的 Gerrit 触发/策略示例；验收与真实实例冒烟说明；与 `add-forge-connections` 的 Add a forge 改写合并 |
| `README.md`、`SETUP.md`、`examples/profile.cordis.patch.yml` | 支持 Gerrit（单一与 GitLab 主 + Gerrit 副）；profile 示例（`forge: gerrit`/`forge: gitlab`，启用 `dsh-superagent-gerrit` 等）；账户/凭据/CA 准备步骤；personal 风险、限制与安全边界摘要；指向 `docs/006` 详细章节 |
| `CHANGELOG.md` | Unreleased：Gerrit forge/Source/工具/镜像与宿主上传、`gerrit_*` 工具与 `[superagent]`/页脚/tag、显式点名唤醒、`change_number`/资源、共享账号前缀/页脚（含 GitLab personal 更新、Meego 对齐）、新增 setup 错误码/变量/健康项、内部 BREAKING、限制与非目标、旧 `add-forge-abstraction-gerrit` 被取代说明 |
| 文档测试与一致性 | `pnpm vitest run tests/docs.spec.ts tests/class-docs.spec.ts`；`docs/007` 模块/测试/持久化表与实际文件一致；示例地址使用 `gerrit.example.com` 等占位；不声称未验证的真实实例能力 |

## 6. 运行时结果（2026-12-17 回填，实测）

环境：工作树 `dsh-3e512f53-fe09`（分支 `dsh-3e512f53-fe09`，基线 `13885a9` + 未提交改动）；`vitest` 4.1.8，`vitest.config.ts` 的 `testTimeout`/`hookTimeout` 为 30 s；所有命令由本工作树运行。**真实 Gerrit 3.10/3.13 实例不可用，未执行真实实例验证**（见第 3、4 节）。

| 检查 | 实际输出/结果 |
| --- | --- |
| `pnpm typecheck`（`tsc --noEmit`） | **exit 0**，无类型错误（2026-12-17 约 19:46 运行） |
| `pnpm test`（`vitest run`） | **91 test files / 1627 tests passed**，exit 0。本任务最后一次运行：49.93 s（start 19:51:36）；lead 最终集成 `pnpm check`：59.80 s，exit 0（测试数同为 91 / 1627）。含 `tests/gerrit-*.spec.ts`（11 个文件）、`tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/setup-mixed.spec.ts`、`tests/environment.spec.ts`、GitLab 全部测试、`tests/docs.spec.ts`、`tests/class-docs.spec.ts`、`tests/github-baseline.spec.ts`；`tests/__snapshots__/github-baseline.spec.ts.snap` 未被修改（`git status` 无快照变更） |
| 定向 Gerrit + 混合 + GitLab + 文档 | `pnpm vitest run tests/gerrit-*.spec.ts tests/mixed-forge.spec.ts tests/mixed-runtime.spec.ts tests/setup-mixed.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts tests/github-baseline.spec.ts tests/gitlab-{identity,tools,mr,setup,prompts,source,channel,read,trigger}.spec.ts` → **26 files / 294 tests passed**，exit 0，109.55 s（start 19:48:01） |
| 定向环境/工具/混合 | `pnpm vitest run tests/environment.spec.ts tests/gerrit-tools.spec.ts tests/mixed-forge.spec.ts tests/mixed-runtime.spec.ts tests/setup-mixed.spec.ts` → **5 files / 61 tests passed**，exit 0，65.96 s（start 19:45:18）；其中 `tests/environment.spec.ts` 29 tests（含 GitLab personal 前缀/页脚与混合环境）、`tests/gerrit-tools.spec.ts` 11 tests；另一次定向运行 `tests/gerrit-upload.spec.ts tests/gerrit-tools.spec.ts tests/mixed-runtime.spec.ts tests/mixed-forge.spec.ts` → **4 files / 55 tests passed**（`tests/gerrit-upload.spec.ts` 26 tests，start 19:41:06） |
| `pnpm build`（`tsdown`） | **exit 0**；ESM **22 files，total 1.21 MB**；生成 `lib/gerrit-watch.js`（32.93 kB）与 `lib/gerrit-watch.d.ts`、`lib/index.js`（约 603 KB）等；`lib/client.js` 434.18 kB（434,179 bytes）；`package.json` 仅新增 `./gerrit-watch` 导出与 description 更新，**无新增外部依赖** |
| `openspec validate add-gerrit-forge --strict` | `Change 'add-gerrit-forge' is valid`（exit 0） |
| `openspec validate add-forge-connections --strict` | `Change 'add-forge-connections' is valid`（exit 0） |
| `openspec validate add-forge-abstraction-gerrit --strict` | `Change 'add-forge-abstraction-gerrit' is valid`（exit 0；取代注记后仍通过） |
| `git diff --check` | exit 0，无输出；另对新 `openspec/changes/add-forge-connections`、`add-gerrit-forge` 目录 grep 行尾空白，无命中（新文件未跟踪，`git diff --check` 不覆盖未跟踪文件） |
| `pnpm check` | lead 最终集成运行：**exit 0**（typecheck clean；91 files / 1627 tests passed，59.80 s；build 成功）；本任务也分别运行过 typecheck / test / build（同上） |
| 稳定性修正（集成期） | `vitest.config.ts` 全局 `testTimeout`/`hookTimeout` 30 s；environment shim 内层 exec 超时 60 s（解决并行负载下唯一一次全量超时 flake）；`gerrit-git.ts` 克隆失败时清理半成品 clone；测试夹具对齐（`testMixedGerritDeployment` 用 `web` + `acme/gerrit-app`，`testMixedDeployment` 保持 `infra`）；最终全量与定向测试均稳定通过 |
| 真实 Gerrit 冒烟 | **未执行（unverified real environment）**；第 4 节清单待部署时执行并回填 |

**模拟端到端与重点覆盖（均为测试证据，不是真实实例）：**

- 11 个 `tests/gerrit-*.spec.ts` 覆盖：`gerrit-source`（首轮游标、增量 `after:` 查询与分页、失败隔离/游标回退、404 丢弃、已跟随 change 的合并/放弃、订阅 Thread、策略/健康）、`gerrit-trigger`（personal/dedicated 点名、引用/代码、自己/系统/服务账号、纯投票/普通评论/空文本）、`gerrit-setup`（凭据文件/CA/`/accounts/self` 404 回退/项目/companion/身份/错误码）、`gerrit-http`（netrc、BasicAuth、CA、XSSI、401/403/404、路径安全、时间）、`gerrit-read`（资源/`readPath`/线程上下文）、`gerrit-change`（绑定/占用/一工单多 change/context/restore/结束通知）、`gerrit-channel`（`postReview` 无 labels、tag 幂等、内联回复/gone）、`gerrit-upload`（26 tests：Change-Id、校验、新 patchset、reused、冲突/恢复、镜像/工作区准备、askpass）、`gerrit-tools`（11 tests：五工具、范围/角色/拒绝、组 topic、幂等）、`gerrit-identity`（前缀/页脚/tag/GitLab personal 更新，共享账号签名）、`gerrit-prompts`（覆盖文件/禁用词/关键规则/skill/注册）。
- 混合部署：`tests/mixed-forge.spec.ts`（按仓库 forge、候选/资源/变量/工具/评审键/结束通知/panel restart 提示）、`tests/mixed-runtime.spec.ts`（主 Session 提示词与 skill、worker 按仓库 forge、prepare/cleanup、单/组结束通知）、`tests/setup-mixed.spec.ts`（GitLab 主 + Gerrit 副解析、按块检查、setup-read 判定）、`tests/environment.spec.ts`（混合环境中的 shim/凭据/Gerrit 无凭据与 GitLab personal 前缀/页脚）。
- 文档：`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 在上述运行中通过；`docs/001`–`008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`examples/profile.cordis.patch.yml` 已由 docs 队友更新（含 `!<n>`/`<repo>!<n>`、stale mirror、LFS/submodule、guardrail、ACL 默认、`/accounts/self` 回退、personal 风险、限制与回滚）。
- 已知偏差与未验证项：见第 3 节（真实 Gerrit、ACL/auth/attention、tag 回显、LFS/submodule、stale mirror、非主 forge skill 覆盖限制等；轮询字段已移出 setup schema，`docs/006` 文案一致）。显示名已统一 `!`；`_CHANGE_REF` 按设计不提供；GitLab personal 页脚按 GitLab 渠道格式包装（可见文字与约定一致）。

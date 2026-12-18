> 状态（2026-12-17 回填）：本清单对应 `add-gerrit-forge` 的设计与计划。设计文档（第 0 节）与实现任务（第 2–9 节）已由 gerrit-core、gerrit-tools、gerrit-prompts、gitlab-format、lead、runtime-mixed、panel、docs 在同一工作树落地，并由 `pnpm typecheck`、`pnpm test`（91 files / 1627 tests passed）、`pnpm build`、定向 Gerrit/混合/文档测试与 `openspec validate --strict` 实测通过（见 `verification.md` 第 6 节）。**未勾选项**：1.1（改动前基线未在本工作树单独留存；基线来自契约记录）、10.3（真实 Gerrit 3.10/3.13 冒烟未执行，环境不可用，`unverified real environment`）。11.5 联合复核已完成，集成期发现的文档差异（轮询参数重启、混合团队段、来源 change 上传边界）已修复并回填。旧 `add-forge-abstraction-gerrit` 中与本 change 冲突的任务（worker `gerrit push`、投票唤醒、topic 自动认领等）按本清单重写，不再直接执行。

## 0. 设计文档（本次）

- [x] 0.1 编写 `proposal.md`：说明为何按新决策重做 Gerrit（多连接、宿主代写、显式点名、来源 change 只评论、无投票/Submit、个人身份 guardrail）并列出旧 change 被取代的设计。
- [x] 0.2 编写 `design.md`：D1 连接配置/凭据/CA/账号/身份/ACL 与实例差异；D2 唯一显式点名唤醒；D3 轮询/Thread/资源/搜索/策略/环境；D4 绑定/来源 change/目标分支/topic/结束通知/跨 forge 顺序；D5 宿主镜像与准备；D6 上传与工具；D7 前缀/页脚/tag 与 GitLab personal/Meego 对齐；D8 权限/安全边界/限制；D9 提示词/skill/面板/文档；风险、迁移、开放问题。
- [x] 0.3 编写五份 spec：`gerrit-connection`、`gerrit-source`、`gerrit-change-binding`、`gerrit-host-upload`、`gerrit-guidance`。
- [x] 0.4 编写 `tasks.md` 与 `verification.md`（初始验证计划、显式未验证边界与文档清单）。
- [x] 0.5 与 lead / gerrit-core / gerrit-tools / gerrit-prompts / runtime-mixed / panel 核对落地差异：`_CHANGE_REF` 缺失下的来源 change 工作区、显示名记法（`#` vs `!`）、`gerrit_upload` 绑定失败时的记录/重试语义、`DSH_SUPERAGENT_GERRIT_TOPIC` 的传入（`groupName`）、`accounts/self` 回退路径、`Service Users` 组名、`postReview` 不传 `labels`、GitLab personal 页脚包装（`<sub>`）、真实实例限制；把结论回填 `design.md`/`verification.md`。

## 1. 回归基线与测试守卫

- [ ] 1.1 记录改动前基线（**未做**：改动前未在本工作树单独运行 `pnpm check`；契约记录基线 77 files / 1445 tests，改动后实测见 `verification.md` 第 6 节）：在集成前运行 `pnpm typecheck`、`pnpm test`、`pnpm build` 并保存输出；确认 `tests/github-baseline.spec.ts` 快照通过且改动后不变。验证：基线记录在 `verification.md`。
- [x] 1.2 新增 `tests/gerrit-identity.spec.ts`、`tests/gerrit-prompts.spec.ts`、`tests/gerrit-http.spec.ts`、`tests/gerrit-setup.spec.ts`、`tests/gerrit-trigger.spec.ts`、`tests/gerrit-source.spec.ts`、`tests/gerrit-read.spec.ts`、`tests/gerrit-change.spec.ts`、`tests/gerrit-channel.spec.ts`、`tests/gerrit-upload.spec.ts`、`tests/gerrit-tools.spec.ts`（按实际拆分可合并）；用 fake Gerrit HTTP transport、注入 git 与临时裸仓库避免真实 Gerrit。验证：目标测试全绿；不依赖真实 Gerrit 3.10。
- [x] 1.3 回归边界：`tests/github-baseline.spec.ts` 逐字不变；GitLab dedicated/单 forge 行为不变（GitLab personal 仅前缀/页脚文案更新，相关断言同步）；`tests/docs.spec.ts`/`tests/class-docs.spec.ts` 在文档更新后通过。验证：相关测试与快照核对记录在 `verification.md`。
- [x] 1.4 模拟端到端（fake DSH host + fake Gerrit transport + fake/临时 git）：单一 Gerrit 与 GitLab 主 + Gerrit 副的 setup、轮询、显式点名唤醒、上传/绑定、回复/解决、合并/放弃结束与通知、组 topic、跨 forge 组。验证：新增端到端测试通过；真实环境未验证边界披露。

## 2. 连接、账号与 setup（`gerrit-connection`）

- [x] 2.1 配置与 Schema：`GerritAccountsSchema`（URL、项目、credential、CA、identity、trigger、repos、pollSeconds、failuresBeforeError）与 `GerritConfigSchema`；companion 校验（保留 `main`/`gerrit`/`changes`、重复 id/项目、上限）；`ACCOUNT_FIELDS.gerrit`/`setupFields`/`setupChanged` 集成（`add-forge-connections`）；Source 字段与提示（URL/项目/companion 卡片/凭据/CA/identity/trigger/轮询）。验证：`tests/deployment.spec.ts`、`tests/gerrit-setup.spec.ts`、`tests/panel-source.spec.tsx`。
- [x] 2.2 凭据与 CA：`checkCredentialFile`（绝对路径、普通文件、非符号链接、0600、netrc host 条目）、`checkCaFile`（PEM）、每次请求重读、秘密脱敏；`gerritRequest` 的 BasicAuth/`/a/`/`)]}'`/CA/超时/路径拒绝；测试自签或 fake transport。验证：`tests/gerrit-setup.spec.ts`、`tests/gerrit-http.spec.ts`、`tests/commands.spec.ts`。
- [x] 2.3 `resolveGerrit`：`accounts/self/detail` 为主 + username/emails/groups/accounts query 回退；401/403 → `gerritAuthFailed`；项目/companion 读取与规范名、HEAD 默认分支/回退 `master`/`gerritHeadUnknown`；`serviceUser` 判定（tag/Service Users 组）；personal 拒绝服务账号；dedicated 非服务账号事实警告；`GerritAccount`、仓库目录（`main`/`gerrit`/companion）、`connection` 与 `forges`。验证：`tests/gerrit-setup.spec.ts` 覆盖各错误码与回退、`/accounts/self` 404 场景；`tests/deployment.spec.ts`。
- [x] 2.4 setup 错误码与文案：`src/setup.ts` 与 `src/client/locales.ts` 全部 `gerrit*` 码；`SetupPlace` 加 `gerrit`；面板按 Gerrit Source 定位；健康 `gerrit`（`notForge`/`sourceOff`/`pollFailures`）、`facts`（personal 权限警告、dedicated 非服务账号警告、服务账号/项目）；`DSH_SUPERAGENT_GERRIT_*` 变量声明。验证：`tests/locales.spec.ts`、`tests/panel-source.spec.tsx`、`tests/gerrit-source.spec.ts`。

## 3. 传输、宿主 Git、镜像与准备（`gerrit-host-upload` / `add-forge-connections`）

- [x] 3.1 `src/forge/gerrit-http.ts`：netrc 解析、`gerritCredential`、`gerritRequest`（`node:https`、BasicAuth、CA、`)]}'`、错误含状态不含秘密、路径安全）、`gerritPath`、时间解析/`gerritAfter`、可注入 transport。验证：`tests/gerrit-http.spec.ts`（200/401/403/404/XSSI/CA/路径拒绝/超时/秘密脱敏/时间往返）。
- [x] 3.2 `src/forge/gerrit-git.ts`：`hostGit` 干净环境/禁 hook/禁 prompt/超时、`gerritMirrorPath`、`gerritRemoteUrl`、`askpassScript`/`gerritAuthEnv`/`withAskpass`（0700、临时目录、清理、CA）、镜像锁、`branchOfName`/`gerritWorkBranch`/`ticketBranches`、`prepareGerritWorkspace`（初始化镜像、fetch、clone、检出默认分支与 Ticket 分支、本地身份、非空目录不覆盖、失败清理）。验证：`tests/gerrit-upload.spec.ts` 或 `tests/gerrit-git.spec.ts` 用临时仓库与 fake git 覆盖；无真实 Gerrit。
- [x] 3.3 `Runtime.prepareBase` 接入：Gerrit 仓库在 prepare 命令前调用 `prepareGerritWorkspace`；失败转 `PrepareFailed`；非主 forge 仓库只跑自己的 prepare/cleanup；`DSH_SUPERAGENT_GERRIT_MIRROR` 环境值；镜像更新失败只影响该 Ticket。验证：`tests/runtime.spec.ts`、`tests/environment.spec.ts`、`tests/gerrit-upload.spec.ts` 或新增调度测试。

## 4. Source：轮询、触发、资源、策略、环境（`gerrit-source`）

- [x] 4.1 `src/sources/gerrit-trigger.ts`：Thread id/key/parse/`threadProblem`、`gerritChangeUrl`、`gerritChannel`、Account/Change/Comment schema、`authorOf`/`actorId`/`sameGerritAccount`/`agentTag`/`autogenerated`/`byAgent`/`isHuman`、`addressesAgent`（personal `summons`/dedicated `@登录名`/邮箱/`<GERRIT_ACCOUNT_id>`/`ownWords`）、`forOwnerOnly`、`commentPlace`、`changeMessageTrigger`/`commentTrigger`。验证：`tests/gerrit-trigger.spec.ts` 覆盖点名/引用/代码/大小写/边界/自己/系统/服务账号/纯投票/空文本/行内位置。
- [x] 4.2 `src/sources/gerrit.ts`：kind 字段与描述、`GerritConfigSchema`、`scope`、`health:['gerrit']`、`channel`/`threadContext`/`threadProblem`、`find`（数字/`#n`/`/c/...` URL/未知项目）、`policy`（allowed、explicit、comments 行固定 cells、无 bots）、`environment`（10 变量、按 Ticket 仓库过滤、`_MIRROR`/`_TOPIC`/`_CHANGE`、personal trigger）、`facts`（personal/非服务账号/项目）、插件入口 `dsh-superagent-gerrit` 与轮询循环（`notForge`/`setupPending`/`sourceOff`、失败阈值、`pollSeconds`）。验证：`tests/gerrit-source.spec.ts`、`tests/gerrit-setup.spec.ts`、`tests/locales.spec.ts`、`tests/bundle-patch.spec.ts`。
- [x] 4.3 轮询：`pollRound`/`pollProject`/`processChange`/`pollFollowed`/`pollThreads`：首轮只设游标；`after:` 查询与 `S=`/`_more_changes` 分页上限；每轮读取消息+评论并生成 Trigger；`observeChange` 先于消息；Thread `gerritCursor`；游标推进/失败回退/404 记入健康；已跟随 change 独立读取；失败隔离与 `failuresBeforeError`。验证：`tests/gerrit-source.spec.ts` 覆盖首轮、增量、分页、失败隔离/游标、已跟随合并/放弃、订阅 Thread、404、恶意/畸形响应、`find`。
- [x] 4.4 只读资源与读取：`src/sources/gerrit-read.ts` 的 `readGerrit`（摘要/消息/评论、仓库前缀、拒绝非 Gerrit 前缀、`next_resource`）、`readPath`（REST base64 文件、gitiles 目录、隐藏/`node_modules` 拒绝、404/错误）、`gerritThreadContext`（行内线程 root/parent/thread、变更消息会话、`agent`/`owner`/`bot`、`reply_to`、`messageId`）。验证：`tests/gerrit-read.spec.ts` 覆盖项目、资源、读取与评估上下文；`tests/assessment.spec.ts` 的 Gerrit 读取。
- [x] 4.5 渠道：`src/sources/gerrit-channel.ts` 的 `postReview`（仅 message/comments/tag/notify/omit_duplicate_comments；tag 必须为 host tag；不发送 `labels`）、`sendGerrit`（change 级/内联、signed body + tag、幂等、父评论 gone 回退、change 404 `'gone'`、其他抛错重试）、`gerritLink`（change/讨论链接与标签）、辅助 `readMessages`/`readComments`/`findComment`/`findTagged`。验证：`tests/gerrit-channel.spec.ts` 覆盖重试不重复、内联位置、无 votes、gone/回退、链接。
- [x] 4.6 读取/绑定辅助：`src/sources/gerrit-change.ts`（`CHANGE_OPTIONS`、`readChange`/`readComments`、`changesOf`/`changeOf`、`changeOutcome`、`claimChange`、`observeChange`、`changeEndNotices`）与 `src/forge/gerrit-change.ts` 的 `gerritReview` 适配。验证：`tests/gerrit-change.spec.ts` 覆盖绑定、占用、一工单多 change、context、结束通知幂等、restore。

## 5. 绑定、目标、结束与组（`gerrit-change-binding`）

- [x] 5.1 `claimChange`/`observeChange`/`changesOf`/`changeOf` 与 `gerritReview`：来源 change 与上传记录匹配（编号/repoId/project/ChangeId）；context 拒绝；项目匹配；一 change 一打开工单；一工单一 change/仓库；已结束 change 不新绑；Thread meta/own 标记；`change_number` 报告认领与失败事务。验证：`tests/gerrit-change.spec.ts`、`tests/tools.spec.ts`、`tests/cards.spec.ts`。
- [x] 5.2 结束与通知：合并/放弃状态 → `threadClosed` merged/closed；`at` 取 submitted/updated；restore 恢复；`changeEndNotices` 只发非 Gerrit 渠道、文本中英、幂等 id、own/最后 follow、长/重复事件；组层合并（`add-forge-connections`）覆盖跨 forge；单 Gerrit 来源无额外通知。验证：`tests/gerrit-change.spec.ts`、`tests/runtime.spec.ts`、`tests/notices.spec.ts`、混合组端到端。
- [x] 5.3 目标分支与 topic：目标固定 `repo.defaultBranch`；topic = 组名否则短名（`uploadTopic`/`groupName`）；一 commit 校验；不读 `.gitreview`/跟踪分支/push 脚本；组内共享 topic。验证：`tests/gerrit-upload.spec.ts`、`tests/gerrit-tools.spec.ts`、组端到端。
- [x] 5.4 跨 forge/跨仓库顺序与限制：不自动安排顺序；`submitWholeTopic` 仅文档说明；peer ending event 唤醒；基础库等待人提交；提示词/skill/文档说明；限制清单（一 change、默认分支、LFS/submodule、无自动认领、来源 change 只评论、无新 change 触发、无 raw CLI）在测试/提示词/文档中可核对。验证：组端到端、prompt 测试、文档复核。

## 6. 宿主上传与工具（`gerrit-host-upload`）

- [x] 6.1 `src/forge/gerrit-upload.ts`：`findChangeByChangeId`、解析提交/`ensureChangeId`（Change-Id footer、确定性派生、`commit-tree` + `update-ref`、不跑 hook、记录/冲突规则）、`validateCommit`（工作区干净、Ticket 分支、邮箱、唯一非 merge 提交、父在地）、`pushAndFindChange`（临时 bare、现取目标、push refspec + topic、宿主凭据、回读验证、`reused`）、`uploadGerritChange`（前置拒绝、记录 KV、返回）。验证：`tests/gerrit-upload.spec.ts` 用临时 git 仓库与 fake http/git 覆盖全部场景（首次上传、新 patchset、重复 reused、多提交/merge/根/已合入、脏工作区、detached/错误分支、邮箱不符、Change-Id 冲突/记录不符/记录缺失恢复、临时清理、不跑 hook）。
- [x] 6.2 `src/app/tools/gerrit.ts`：`scopeOf`（来源/记录/跟随非同 context/仓库限定/存活重读）、`pickChange`、`resolvePerson`（Service User 拒绝）、`gerrit_upload`（无参数、角色/answer/跟随他 change 拒绝、调用上传后 `claimChange`）、`gerrit_reply`（comment_id 定位/内联/change 级、签名+tag、幂等、返回）、`gerrit_resolve`（空内联回复/unresolved、幂等、context 拒绝）、`gerrit_add_reviewer`（解析/拒绝服务账号/POST reviewers）、`gerrit_request_attention`（解析/拒绝服务账号/POST attention + reason）；错误信息清晰不含秘密。验证：`tests/gerrit-tools.spec.ts` 覆盖成功/拒绝/范围/幂等/角色/服务账号/一次性/不投票。
- [x] 6.3 工具接线：`executorTools` 按 Ticket forge 注入 `gerritTools` 并传组名；`orchestrator_report` 的 `change_number` 读取/认领；`orchestrator_read` 的 Gerrit 资源；`gerrit_upload` 后绑定；`context`/`answer` 规则；GitHub/GitLab 工具不变（`add-forge-connections`）。验证：`tests/tools.spec.ts`、`tests/runtime.spec.ts`、`tests/model-surface.spec.ts`、`tests/github-baseline.spec.ts`。
- [x] 6.4 安全边界与限制落地：prompt/skill/面板/文档写明 guardrail 性质、同 OS 警告、ACL 不可完全验证、personal 完整权限、建议服务账号 + 专用组 + 最小 ACL；LFS/submodule/目标分支/无 push options 等限制；测试检查 prompt/skill 关键句与文档清单。验证：`tests/gerrit-prompts.spec.ts`、文档复核、`verification.md`。

## 7. 身份签名、前缀/页脚与 tag（含 GitLab personal / Meego 对齐）

- [x] 7.1 `src/sources/gerrit-identity.ts`：`PREFIX`/`TAG_PREFIX`/`gerritTag`/`authedByTag`/`authorId`/`agentMessage`/`signature`/`signedBody`（personal 首行 `**[superagent]**` + 中英页脚；dedicated 原样；页脚不 summon/不 mention；触发词来自配置；空正文处理）。验证：`tests/gerrit-identity.spec.ts`（已有）。
- [x] 7.2 `src/sources/gitlab-identity.ts` 与 GitLab 测试：personal 正文统一为 `**[superagent]**` 首行 + Meego 风格中英页脚（保留 hidden HTML marker；dedicated 不变）；相关断言（`gitlab-identity`、`gitlab-mr`、`gitlab-tools`、`gitlab-channel`）同步；GitHub 基线不变。验证：目标测试通过；GitLab dedicated 无行为变化。
- [x] 7.3 Meego 对齐核查：确认 Meego 现有 `[superagent]` 彩色前缀/高亮触发词/署名与新文案一致（必要时只改文案）；测试通过。验证：`tests/meego-*.spec.ts` 与输出检查。
- [x] 7.4 提交说明/change 描述不带前缀/页脚；worker prompt 明确不自行写前缀/页脚/tag；引用不构成点名/归属；dedicated 仍用 tag 幂等；personal tag 回显依赖；文档披露实例差异。验证：prompt 测试、identity 测试、文档复核。

## 8. 提示词、skill、面板与文案

- [x] 8.1 `prompts/forge/gerrit/**`：按设计覆盖列表写齐（worker/orchestrator/work/dispatch/replies/subscriptions/admission/cli/handoff/handoff-worker/team 三段），无 GitHub/GitLab 禁用词；内容覆盖宿主上传/无 CLI/无凭据/来源 change 只评论/签名与触发/无投票 Submit/组 topic/跨 forge 顺序/限制/安全。验证：`tests/gerrit-prompts.spec.ts`。
- [x] 8.2 `skills/dsh-superagent-gerrit/SKILL.md`：按设计内容写齐；`src/app/prompts.ts`/`skill-files.ts`/`sessions.ts` 注册（`PART_KEYS`/`BUILT_IN_SKILLS`/活动 forge skills/按 Ticket forge）；`prompts/forge/gerrit` 文件被 `forgePromptFile` 选中。验证：`tests/gerrit-prompts.spec.ts`、`tests/prompts.spec.ts`、`tests/github-baseline.spec.ts`、`tests/gitlab-prompts.spec.ts`。
- [x] 8.3 Gerrit Source 卡片/事实/错误文案/健康/连接显示：`src/sources/gerrit.ts` 字段与 facts、`src/setup.ts`/`src/client/locales.ts` 全部错误码、`src/client/deployment.tsx` 连接与身份、`src/client/ticket.tsx` 渠道图标、`src/app/http.ts` 状态；`tests/panel-source.spec.tsx`、`tests/panel-deployment.spec.tsx`、`tests/locales.spec.ts`、`tests/panel-*.spec.tsx`。验证：面板与文案测试全绿；真实 GUI 截图/人工复核列为未验证或补充。
- [x] 8.4 插件与打包：`cordis.patch.yml` 加 `dsh-superagent-gerrit`（disabled）；`package.json` 导出 `./gerrit-watch` 与 files；`tsdown.config.ts` 入口；`src/index.ts` 导入 Gerrit forge/Source；`tests/bundle-patch.spec.ts`、`tests/build`/`pnpm build` 核对。验证：构建产物存在（`lib/gerrit-watch.js` 等），测试通过。
- [x] 8.5 主 Session 多 forge 说明与团队段/override 的 Gerrit 覆盖面（`add-forge-connections`）：`runtime/forges` 说明列出 Gerrit、`dsh-superagent-gerrit`、`change_number`；Gerrit worker 团队段未编辑时取 Gerrit 默认，编辑后共享；混合部署中 `skill/gerrit` 覆盖可用性（若 v1 声明可覆盖）复核。验证：`tests/prompts.spec.ts`、`tests/gerrit-prompts.spec.ts` 与混合 prompt 测试。

## 9. 跨 change 集成（`add-forge-connections`）

- [x] 9.1 连接与 setup 集成：`resolveDeployment` 组合 Gerrit 副连接；`checkAccounts` 解析 Gerrit Source；`writeEnvironment`/`verifyEnvironment` 组合（Gerrit 无凭据/hook/命令，`gh`/`glab` 失败 shim 不重复）；`setup.accounts.connections`；`commands.gerrit`；`KV.gerrit`；Source 环境过滤；仅禁用插件不停用连接的文档与行为。验证：`tests/deployment.spec.ts`、`tests/gerrit-setup.spec.ts`、`tests/environment.spec.ts`、`tests/commands.spec.ts`、`tests/store.spec.ts`、`tests/http.spec.ts`。
- [x] 9.2 运行时集成：`reviewOf`→`change_number`；`ticketCard`/视图；`executorTools` 按 Ticket forge（`gerrit_*`/`change_number`/认领）；`orchestrator_report` 事务；`orchestrator_read` 资源并集/分派；评估 `readPath`；`sourceRepoOf`/`resolveRepos`；结束通知按仓库 forge 与组合并；非主 forge prepare/cleanup 与 `prepareBase`；Gerrit 工具与 prompt/skill 仅在 Gerrit Ticket/活动 forge 生效。验证：混合部署模拟端到端、`tests/runtime.spec.ts`、`tests/tools.spec.ts`、`tests/resources.spec.ts`、`tests/assessment.spec.ts`、`tests/cards.spec.ts`、`tests/prompts.spec.ts`。
- [x] 9.3 显示名统一（`#` vs `!`）与混合组通知：统一 change 名称记法并同步 `gerrit-change.ts`/`gerrit-channel.ts`/`gerrit-tools.ts`/prompt/tests/文档；跨 forge 组通知合并可区分仓库。验证：相关测试通过且文档/prompt 一致。

## 10. 文档与变更记录（后续与 lead/docs 一起）

- [x] 10.1 按 `verification.md` 的文档清单更新 `docs/001`–`008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`examples/profile.cordis.patch.yml`；补齐 Gerrit 账号/ACL、`/accounts/self` 与 ACL 已知差异、netrc/CA、dedicated/personal、宿主代写/无 worker 凭据、镜像/准备/上传、限制、安全边界（guardrail/同 OS）、跨 forge 组、回滚与排障、冒烟清单；与 `add-forge-connections` 的文档清单合并执行。验证：`tests/docs.spec.ts`、`tests/class-docs.spec.ts` 通过；`docs/007` 新模块与测试表完整。
- [x] 10.2 `CHANGELOG.md` Unreleased 条目（含 GitLab personal 可见前缀/页脚变更、Meego 对齐、内部 BREAKING、非目标与限制）与 `README`/`SETUP` 快速步骤；不写未验证的真实实例断言。验证：文档复核 + docs 测试。
- [ ] 10.3 真实实例冒烟清单（**未执行**：真实 Gerrit 3.10/3.13 环境不可用；未验证边界见 `verification.md` 第 3、4 节，部署时执行）：setup（含 `/accounts/self` 404 实例）、点名唤醒、普通评论/纯投票不唤醒、上传新 change/新 patchset、来源 change 评论、回复/解决、评审人/attention、合并/放弃结束、通知、混合部署、安全边界与限制确认。

## 11. 验证与回归

- [x] 11.1 运行 `pnpm typecheck`；修复全部类型错误。验证：退出码 0。
- [x] 11.2 运行 `pnpm test`：全量通过；重点确认 `tests/github-baseline.spec.ts` 快照不变、GitLab 回归、`tests/gerrit-*.spec.ts` 与混合部署测试全绿。验证：记录测试文件/用例数与失败修复。
- [x] 11.3 运行 `pnpm build`：`lib/gerrit-watch.js`/forge 等产物正常；无新增 npm 依赖（`git diff package.json` 核对）。验证：退出码 0。
- [x] 11.4 运行 `openspec validate add-gerrit-forge --strict` 与 `openspec validate add-forge-connections --strict`；`git diff --check`。验证：输出记录在 `verification.md`。
- [x] 11.5 与 `add-forge-connections` 联合复核（**已完成**：设计/任务/文档/测试交叉核对；集成期修复了轮询参数 setup-read 差异、混合团队段文案、来源 change 工单上传边界并回填 `verification.md` 第 3/6 节；未发现未披露的半成品支持）：设计/任务/文档/测试一致；无未披露的半成品支持（如新 change 触发、按 topic 认领、worker push、投票/Submit、LFS/submodule、真实实例已验证声明）。验证：集成者复核并回填 `verification.md`。

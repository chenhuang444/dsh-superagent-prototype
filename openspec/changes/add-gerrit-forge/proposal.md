## Why

公司的代码托管在私有部署的 Gerrit 3.10 上；历史仓库仍在 GitLab。`add-forge-abstraction-gerrit` 曾按“一个部署只接一个 forge、worker 自己用 `gerrit` 命令推送、所有评论与投票都唤醒智能体、按 topic 自动认领”设计 Gerrit，但这些前提在确认的产品决策下已被取代：

- 一个部署需要 GitLab 主 + Gerrit 副的多连接（`add-forge-connections`）；
- 默认用 Gerrit 服务账号 + 专用组，也允许用本人账号（personal），但**两种身份下 worker 都不持有 Gerrit 凭据**，上传与所有写操作由宿主代发；
- 只有**明确点名**的评论/变更消息才唤醒智能体；普通评论（即使在自己的 change 上）、纯投票/标签变化和系统消息不唤醒，change 的合并/放弃仍结束跟随它的工单；
- 智能体只上传自己的 patchset、评论/回复/解决线程/加评审人/请求关注，不投票、不 Submit、不 abandon/restore；来源 change 只评论，不自动按 topic 认领。

本 change 在 `add-forge-connections` 的连接模型上实现 Gerrit：账号与 setup、显式点名的 Gerrit Source、change 绑定与结束、宿主镜像/准备与代写上传、`gerrit_*` 工具、个人/服务账号的签名与 tag，以及 Gerrit 版提示词、skill 与面板；旧 change 中与此冲突的 worker `gerrit push`、投票唤醒、topic 自动认领等设计由本 change 取代。

## What Changes

- **Gerrit 连接与账号**：Gerrit Source 配置（URL、主项目、netrc 凭据文件、可选 CA、identity、触发词、companion 项目、轮询参数）；`resolveGerrit` 校验凭据文件/CA、解析账号（`/a/accounts/self/detail`，兼容 `/accounts/self` 404 的接口回退与按用户名查询 id）、读取主项目与 companion 的规范名和默认分支；`dedicated`（默认，服务账号 + 专用组）与 `personal`（本人账号，opt-in 的宿主代写 guardrail）；personal 拒绝服务账号，dedicated 非服务账号给出警告；ACL 由 Gerrit 外部管理且 setup 不能完全验证；新增 `gerrit*` setup 错误码、事实与健康状态。
- **Gerrit Source 与触发**：按仓库游标轮询 project 的变更消息与行内评论，并跟踪已跟随的 change；只把明确点名的人类消息/评论转成 Trigger：personal 为行首触发词加冒号（默认 `agent:`），dedicated 为 `@服务账号`/登记邮箱/`<GERRIT_ACCOUNT_<id>>`；自己/系统/服务账号消息与纯投票、标签变化、普通评论都不唤醒；change 合并/放弃仍关闭 follow；提供 `gerrit:<n>`/`gerrit:<repo>:<n>` Thread、资源 `gerrit/changes/...`、搜索、策略接收表（仅 comments 行，未点名不可入）、线程上下文与执行环境变量。
- **change 绑定与结束**：工单只能绑定来源 change 或宿主为该工单记录的上传 change；一个 change 同时只属于一个进行中的工单，一个工单在一个仓库只跟随一个 change；来源 change 只评论/解决，不接收 `gerrit_upload` 的新 patchset；上传目标为仓库默认分支、topic 为组名（组内）或工单短名；合并/放弃按 `merged`/`closed` 结束工单并向非 Gerrit 渠道发一次通知；Gerrit 渠道自身不收到结束通知；跨 forge 提交顺序由人决定。
- **宿主镜像、准备与代写上传**：宿主维护 `<stateDir>/gerrit-mirrors/<repoId>.git` 并通过认证 `/a/` URL 用宿主凭据更新；`prepareBase` 在 prepare 命令前从镜像建立/更新工单工作区并检出 Ticket 分支；`DSH_SUPERAGENT_GERRIT_MIRROR` 暴露只读镜像路径；worker 无 Gerrit 凭据、无 `gerrit` 命令；`gerrit_upload` 由宿主校验工作区/分支/提交邮箱/单一非 merge 提交、补 Change-Id（`commit-tree` + `update-ref`，不跑 hook）、用临时 bare 仓库与宿主凭据推送 `refs/for/<branch>%topic=<topic>`、按 Change-Id 回读校验、记录 `KV.gerrit.upload` 并绑定；`gerrit_reply`、`gerrit_resolve`、`gerrit_add_reviewer`、`gerrit_request_attention` 均带 `dsh-superagent:<id>` tag 并幂等；worker 无投票、Submit、abandon/restore、直接 push 或原始写 API。
- **共享账号的可见标识**：personal（Gerrit personal、GitLab personal）与飞书项目（Meego）等“以人的账号代发”的模式，宿主写出的正文以粗体 `**[superagent]**` 为首行，并以 Meego 风格页脚结尾（中英文，说明代谁发出与如何找 agent；触发词与账号不真正 mention）；GitLab personal 保留隐藏 HTML 标记，Gerrit personal 用 `ReviewInput.tag = dsh-superagent:<id>` 区分智能体与本人；Gerrit dedicated 不加前缀/页脚但仍用 tag；提交说明与 change 描述不加前缀/页脚；prompt 要求 worker 不自己写这些标记。
- **安全边界与限制**：明确 guardrail 与硬边界的区别——宿主与 worker 是同一 OS 用户，worker 没有凭据但也可能读取宿主状态目录中的 netrc 文件路径；建议服务账号 + 专用组 + 最小权限 ACL，personal 仅在无法建服务账号时使用；不支持 LFS 对象上传/拉取、submodule 拉取、直接 `git push`/原始 Gerrit API、强制推送选项、`.gitreview`/仓库 push 脚本、新 change 触发、投票/Submit/abandon、多个 Gerrit 账号/连接；目标分支固定为默认分支。
- **提示词、skill、面板与文档**：新增 `prompts/forge/gerrit/**` 与 `skills/dsh-superagent-gerrit/SKILL.md`；主 Session 多 forge 说明（`add-forge-connections`）列出 Gerrit；Gerrit Source 卡片、事实与警告、setup 错误、`gerrit` 健康项、连接显示；文档更新见 `verification.md` 清单。

**非目标**：Gerrit SSH/`stream-events`、Checks API、默认分支 CI、新 change 观察开关、投票/Submit/abandon/restore 工具、worker 直接 push 或调用 Gerrit REST、按 topic 自动认领、LFS/submodule 支持、跨 forge 自动合入顺序、多个 Gerrit 连接/账号、GitLab 主之外再挂 Gerrit 以外的多连接组合（GitHub 主 + Gerrit 不在 v1 支持范围，见 `add-forge-connections`）。

## Capabilities

### New Capabilities
- `gerrit-connection`：Gerrit Source 配置、凭据文件与 CA、账号解析与回退、服务账号/本人账号身份、ACL 与已知实例差异、setup 错误、事实、健康与面板。
- `gerrit-source`：Gerrit 的轮询、显式点名唤醒规则、Thread/Trigger/Channel 标识、合并/放弃观察、搜索、接收策略、只读资源、评估上下文与执行环境变量。
- `gerrit-change-binding`：可绑定的 change 与认领规则、一工单一 change/仓库、来源 change 只评论、目标分支与 topic、读取/跟随、结束通知、跨 forge 合入顺序与限制。
- `gerrit-host-upload`：宿主镜像/工作区准备、宿主代写边界、`gerrit_upload`、`gerrit_reply`/`gerrit_resolve`/`gerrit_add_reviewer`/`gerrit_request_attention`、共享账号前缀/页脚与 tag、权限边界与安全边界。
- `gerrit-guidance`：Gerrit 版提示词与 skill、面板/文案、文档与变更记录要求。

### Modified Capabilities
<!-- openspec/specs 为空；GitLab/GitHub 单 forge 行为由尚未归档的 changes 定义。本 change 只按 `add-forge-connections` 更新共享账号（GitLab personal、Meego）的可见前缀与页脚。 -->

## Impact

- 代码：新增 `src/forge/gerrit-http.ts`、`gerrit-git.ts`、`gerrit-upload.ts`、`gerrit-environment.ts`、`gerrit.ts`；`src/sources/gerrit-identity.ts`、`gerrit-trigger.ts`、`gerrit-channel.ts`、`gerrit-read.ts`、`gerrit-change.ts`、`gerrit.ts`；`src/app/tools/gerrit.ts`、`src/forge/review.ts`（Gerrit review 映射）；修改 `src/deployment.ts`、`src/setup.ts`、`src/app/setup.ts`、`src/infra/commands.ts`、`src/infra/environment.ts`、`src/kv.ts`、`src/forge/index.ts`、`src/forge/types.ts`、`src/app/{prompts,context,sessions,runtime,resources,assessment,repos,cards,http,views,source-context}.ts`、`src/client/{deployment,locales,ticket,...}`、`src/sources/gitlab-identity.ts`（共享账号前缀/页脚）。
- 打包与插件：`package.json` 增加 `./gerrit-watch` 导出；`tsdown.config.ts` 增加 `gerrit-watch` 入口；`cordis.patch.yml` 加入默认禁用的 `dsh-superagent-gerrit`；`src/index.ts` 导入 Gerrit forge 与 Source。
- 数据：新增 `KV.gerrit.cursor/upload/written` 族与 `GerritUploadRecord`；不新增表、不改 `SCHEMA_VERSION`；不触碰 GitHub/GitLab 键；宿主镜像位于 `<stateDir>/gerrit-mirrors/`。
- 内容与文档：新增 `prompts/forge/gerrit/**`、`skills/dsh-superagent-gerrit/SKILL.md`；更新 `docs/001`–`008`、`README.md`、`SETUP.md`、`CHANGELOG.md`、`examples/profile.cordis.patch.yml`；新模块/测试登记 `docs/007`。
- 外部依赖：Gerrit REST API（3.10；3.13 的 auth token 作为 opaque 密码兼容）、Gitiles 插件（目录读取）、宿主 `git`、`node:https`；不新增 npm 依赖；不提供 worker `gerrit` CLI、不收录官方 `commit-msg` 脚本（由宿主 `commit-tree` 补 Change-Id）。

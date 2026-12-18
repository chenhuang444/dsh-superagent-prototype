## Purpose

规定 Gerrit 连接如何配置、校验与解析：Gerrit Source 字段、netrc 凭据文件与 CA 的要求、setup 的账号与项目探测及回退、服务账号（dedicated）与本人账号（personal）的身份规则、ACL 期望与已知实例差异、setup 错误、事实、健康项与面板显示。

## ADDED Requirements

### Requirement: Gerrit Source 配置

Gerrit Source SHALL 接受以下配置（`GerritAccountsSchema`，`GerritConfigSchema` 与之相同并严格校验）：

- `url`：`https://host[:port]`，不带路径与结尾斜杠；
- `project`：Gerrit 主项目名，`group/name`（可含多级组）或单段 `[A-Za-z0-9_.-]+`；
- `credential`：netrc 格式凭据文件的绝对路径；
- `ca`：可选，PEM CA 证书文件的绝对路径；
- `identity`：`dedicated`（默认）或 `personal`；
- `trigger`：`[A-Za-z][A-Za-z0-9_-]{0,31}`，默认 `agent`（仅 personal 用于点名）；
- `repos`：companion 项目列表，每项 `{ id, project, description?, prepare?, cleanup? }`，最多 `LIMITS.repos` 个；`id` 匹配 `^[a-z][a-z0-9-]{0,31}$`，保留 `main`、`gerrit`、`changes`，同列表不得重复 id，项目不得与主项目或彼此重复（按规范项目名忽略大小写比较）；
- `pollSeconds`：60–3600，默认 60；`failuresBeforeError`：1–20，默认 3。

这些字段都属于 setup 读取的配置（`GerritAccountsSchema`）：在 Gerrit 为主 forge 或作为活动副连接时，保存其中任何字段 SHALL 触发 Gerrit 账号检查，检查通过后保存并重启 dsh-superagent；检查失败则拒绝保存。Gerrit Source 设置卡 SHALL 为上述字段提供中英文标签、提示与 companion 卡片编辑入口（id 只读、保留/重复规则提示、多行 prepare/cleanup）。

#### Scenario: 保存合法的 Gerrit 配置

- **WHEN** 在 Gerrit Source 卡片填写 `https://gerrit.example.com`、`widgets`、0600 权限的 netrc 路径、可选 CA、`identity: dedicated` 与 companion `proto`（`infra/proto`）并保存
- **THEN** 保存先做 Gerrit setup 检查；通过后重启；面板保留配置并显示 companion

#### Scenario: 非法 URL、项目或触发词

- **WHEN** `url` 为 `http://gerrit.example.com` 或带路径/结尾斜杠，或 `trigger` 不是合法单词，或 `pollSeconds` 小于 60
- **THEN** 配置校验失败并指出规则；不保存、不探测 Gerrit

#### Scenario: companion 保留 id 或重复

- **WHEN** companion 的 `id` 为 `main`、`gerrit` 或 `changes`，或两个 companion id 相同，或 companion 项目与主项目/彼此重复
- **THEN** setup 失败（`gerritRepoReservedId`/`gerritRepoDuplicateId`/`gerritRepoDuplicateProject`）并指出冲突；不开始轮询

### Requirement: 凭据文件与 CA

Gerrit 凭据 SHALL 来自 Source 配置的 netrc 文件，文件 SHALL 满足：绝对路径；普通文件、不是符号链接；只有所有者可读写（无 group/other 权限位，0600）；含 `machine <host>`（或 `default`）条目的 `login` 与 `password`。密码可为 Gerrit 3.10 的 HTTP password 或 3.13 的 auth token，按 opaque 处理。

- 凭据与 CA 路径 SHALL 被校验：缺失文件报 `gerritCredentialMissing`，格式/权限/符号链接/缺主机条目报 `gerritCredentialFile`；CA 非绝对路径、不可读或不含 PEM 证书报 `gerritCaInvalid`。
- 凭据 SHALL NOT 出现在 Source 设置之外的地方中：不写入数据库明文、日志、错误信息、prompt、执行环境变量或命令行参数；错误文本中的秘密被替换为 `[redacted]`。
- 每次 Gerrit 请求 SHALL 重新读取凭据文件，使运维轮换 HTTP 密码/令牌后无需重启即可生效；宿主 git 的 askpass 也在提示时读取该文件。
- CA 文件存在时，宿主的 Gerrit HTTPS 请求与宿主 git 操作（镜像 fetch、上传 push）SHALL 用它校验证书；未配置 CA 时使用系统信任；自签名服务器未配置 CA 时 setup 或运行时请求失败并给出 TLS/认证相关错误。

#### Scenario: 凭据文件权限过宽或缺失

- **WHEN** 凭据文件权限为 0644、是符号链接、不存在，或其中没有 `gerrit.example.com` 的完整条目
- **THEN** setup 停在等待状态并报告对应 `gerritCredentialFile`/`gerritCredentialMissing` 问题，指明文件与原因

#### Scenario: 轮换密码后无需重启

- **WHEN** 运维修改 netrc 中的密码后，下一次 Gerrit 请求（轮询、评论或上传）到达
- **THEN** 宿主重新读取文件并使用新密码；成功的请求不受旧连接影响；旧密码失效时 401 按认证失败处理

#### Scenario: 自签名证书与 CA

- **WHEN** Gerrit 使用自签名证书且配置了有效 CA 文件
- **THEN** setup、轮询、宿主 git fetch/push 与资源读取均通过 CA 校验；CA 文件无效或未配置时失败并提示检查 CA/证书

#### Scenario: 秘密不泄漏

- **WHEN** 凭据错误导致 Gerrit 返回 401，或 git 推送失败
- **THEN** 错误信息、健康详情与日志包含 HTTP 状态/Gerrit 消息，但不包含 netrc 密码；设置、prompt 与 worker 环境中也没有该秘密

### Requirement: 账号解析与回退

`resolveGerrit` SHALL 解析账号与仓库目录：

1. 以 netrc 凭据请求 `accounts/self/detail`（BasicAuth `/a/`）；401/403 SHALL 立即报 `gerritAuthFailed`（附 host 与状态）。`/accounts/self` 可能 404，SHALL NOT 作为依赖。
2. 若 detail 不可用，SHALL 回退读取 `accounts/self/username`、`accounts/self/emails`、`accounts/self/groups`（认证拒绝仍失败）；用户名、邮箱与首选邮箱按 detail/emails 汇总；account id 缺失时按 `accounts/?q=username:<login>`（或 `email:`）查询并匹配用户名/邮箱；仍无则报 `gerritNoAccount`。
3. SHALL 读取主项目 `projects/<encoded project>` 取规范项目名；读取失败报 `gerritProjectUnreadable`，未返回项目名报 `gerritProjectUnreported`；companion 逐个探测并报 `gerritRepoUnreadable`/`gerritRepoUnreported`。
4. SHALL 读取每个项目（主项目与 companion）的 `HEAD` 得到默认分支：`refs/heads/<branch>` 取分支名；HEAD 读取失败/无 `ref` 时回退 `master`；`ref` 不是 `refs/heads/` 分支时报 `gerritHeadUnknown`。
5. 成功时产出 `Deployment.gerrit`（`url`、`host`、`web`、规范 `project`、`login`、`accountId`、`email`、`emails`、`identity`、`trigger`、`credentialFile`、可选 `caFile`、`serviceUser`）与仓库目录：主仓库 id 在 Gerrit 主 forge 时为 `main`、在 GitLab/GitHub 主 + Gerrit 副时为 `gerrit`，随后是 companion；每个仓库带 `forge: 'gerrit'`、`source: 'gerrit'`、`connection: 'gerrit'`、`project`、`defaultBranch`、`web`、可选 `description`/`prepare`/`cleanup`。
6. 认证/项目错误 SHALL 使 setup 停在等待状态，并属于 Gerrit Source（`SetupPlace` 为 `gerrit`）；修正后重新保存或点击“重新检查”。

#### Scenario: `/accounts/self` 404 的实例

- **WHEN** 实例对 `/a/accounts/self` 返回 404，但 `accounts/self/detail`（或 username/emails/groups 与账号查询）可用
- **THEN** setup 正常解析出账号 id、用户名与邮箱，不因 `/accounts/self` 404 失败

#### Scenario: 密码或令牌错误

- **WHEN** 凭据中的密码无效，`accounts/self/detail` 返回 401
- **THEN** setup 报 `gerritAuthFailed`（含 host 与 HTTP 状态 401），不继续探测项目；面板在 Gerrit Source 下显示该问题

#### Scenario: 项目不可读或不存在

- **WHEN** 凭据有效但账号读不到主项目或某个 companion 项目
- **THEN** setup 报 `gerritProjectUnreadable` 或 `gerritRepoUnreadable`（指明项目/companion id）并停在等待状态；不开始轮询

#### Scenario: 默认分支回退

- **WHEN** 主项目的 `projects/<p>/HEAD` 读取失败或没有 `ref`
- **THEN** 该仓库的 `defaultBranch` 回退为 `master`；若返回的 `ref` 不是 `refs/heads/` 则报 `gerritHeadUnknown`

#### Scenario: 混合部署的副连接

- **WHEN** `forge: gitlab` 且 Gerrit 作为副连接解析成功
- **THEN** 主仓库 id 为 `gerrit`，其项目为规范主项目名；companion 使用配置 id；`Deployment.gerrit`、`Deployment.account`（仍为 GitLab）与仓库目录按 `add-forge-connections` 合并

### Requirement: 身份：服务账号（dedicated）与本人账号（personal）

- 默认身份 SHALL 为 `dedicated`：智能体使用自己的 Gerrit 服务账号（建议加入 Gerrit 的 `Service Users` 组，配合专用组与最小权限 ACL）；该账号写的一切算智能体。dedicated 下若账号不是服务账号（无 `SERVICE_USER` tag 且不在 `Service Users` 组），setup SHALL 允许通过但给出事实警告（可能误把人的账号当服务账号；若是本人账号应改 personal）。
- `personal` 为 opt-in：智能体以操作者本人账号的 HTTP 密码/令牌行事，所有写入由宿主代理，写出的内容带 `[superagent]` 前缀、页脚与 `dsh-superagent:<id>` tag（见 `gerrit-host-upload`）；worker 无 Gerrit 凭据。
- `personal` 下若账号是服务账号（`SERVICE_USER` tag 或 `Service Users` 组），setup SHALL 报 `gerritPersonalServiceUser` 并失败（personal 需要本人账号；若要使用服务账号，应把 identity 改为 dedicated）。
- 两种身份下，`trigger` 仅 personal 使用；`DSH_SUPERAGENT_GERRIT_TRIGGER` 仅 personal 非空。
- 面板事实 SHALL 显示当前账号与身份：personal 显示以本人账号权限行事、写入带前缀/署名/tag、worker 无凭据等说明；dedicated 非服务账号显示警告；服务账号显示当前服务账号事实。

#### Scenario: 默认 dedicated 服务账号

- **WHEN** identity 为默认的 `dedicated`，账号带 `SERVICE_USER` tag 或属于 `Service Users` 组
- **THEN** setup 成功；面板显示当前服务账号；`DSH_SUPERAGENT_GERRIT_IDENTITY=dedicated`、`_TRIGGER` 为空

#### Scenario: dedicated 使用非服务账号

- **WHEN** identity 为 `dedicated`，账号没有 `SERVICE_USER` 且不在 `Service Users` 组
- **THEN** setup 仍成功，但面板事实警告“该账号不是服务账号；dedicated 下它写的一切都算智能体的；若是本人账号请改 personal，否则加入 Service Users 组”

#### Scenario: personal 使用服务账号

- **WHEN** identity 为 `personal`，账号带 `SERVICE_USER` tag 或属于 `Service Users` 组
- **THEN** setup 报 `gerritPersonalServiceUser` 并停在等待状态；提示把 identity 改为 dedicated 才能使用该服务账号

#### Scenario: personal 使用本人账号

- **WHEN** identity 为 `personal`，账号是操作者本人（非服务账号）
- **THEN** setup 成功；面板事实说明以本人账号权限行事、写入带 `[superagent]` 前缀/页脚/tag、worker 无 Gerrit 凭据；`_TRIGGER` 为配置的触发词

### Requirement: ACL 期望、已知实例差异与不可验证边界

- 文档与面板 SHALL 说明期望的 Gerrit 权限与 ACL 默认：服务账号至少能读项目、推送 `refs/for/*`、评论/回复/解决线程、加评审人、请求关注；不依赖投票或 Submit 权限（智能体不投票、不 Submit）。ACL 由 Gerrit 管理，setup SHALL 只验证能验证的部分（登录、账号、项目可读、默认分支），SHALL 明确披露上传/评论/评审人/attention 等细粒度权限无法在 setup 时完全验证，运行时失败以 Gerrit 的 HTTP 状态/消息呈现。
- 文档 SHALL 说明已知实例差异与处理：
  - `/a/accounts/self` 可能 404，setup 使用 detail 与回退接口；无需修改实例即可运行；
  - 认证为 `/a/` + BasicAuth：使用 Gerrit 的 HTTP password（3.10）或 auth token（3.13），不是 SSO/网页密码；
  - 自签名实例需配置 `ca`；
  - 目录读取依赖 gitiles 插件；不可用时 `readPath` 报明确错误并提示在本地镜像查看；
  - 查询分页/条数受实例 `queryLimit` 影响，轮询按 `_more_changes` 分页并设页数上限；大项目可调大 `pollSeconds`；
  - `Service Users` 组名/标签、ACL 默认值、`requireChangeId`、`submitWholeTopic` 依实例配置；部署时按文档冒烟清单验证，并把结果记录到部署文档/工单（不伪造为已验证）。
- setup 失败 SHALL 以 Gerrit 的 `gerrit*` 错误码（`gerritUrlUnset`、`gerritProjectUnset`、`gerritCredentialUnset`、`gerritCredentialMissing`、`gerritCredentialFile`、`gerritAuthFailed`、`gerritNoAccount`、`gerritProjectUnreadable`、`gerritProjectUnreported`、`gerritRepoReservedId`、`gerritRepoDuplicateId`、`gerritRepoDuplicateProject`、`gerritRepoUnreadable`、`gerritRepoUnreported`、`gerritCaInvalid`、`gerritPersonalServiceUser`、`gerritHeadUnknown`）与中英文案呈现，问题位置为 Gerrit Source。

#### Scenario: 权限不足在 setup 后才暴露

- **WHEN** 账号能读项目（setup 通过），但没有向 `refs/for/*` 推送的 ACL
- **THEN** setup 成功；首次 `gerrit_upload` 时宿主收到 Gerrit 的拒绝（403/错误消息），工具返回清晰失败，不声称上传成功；文档说明需检查项目 ACL

#### Scenario: gitiles 未安装

- **WHEN** 实例未安装 gitiles 插件，评估读取 Gerrit 仓库目录
- **THEN** 目录读取失败并给出明确错误，提示在本地镜像中查看；文件读取（核心 REST）仍可用；文档说明该限制

#### Scenario: setup 错误文案与位置

- **WHEN** 触发任一 `gerrit*` setup 错误
- **THEN** 面板在 Gerrit Source 下显示对应中英文问题与修复提示；状态接口的 `setup.problem.place` 为 `gerrit`；不显示为 GitHub/GitLab 的错误

### Requirement: 健康、事实与面板

- Gerrit Source SHALL 只用健康项 `gerrit` 报告状态：
  - 部署没有 Gerrit 连接（`Deployment.gerrit` 不存在：未配置、未启用、被禁用或以 `forge: gitlab/github` 且 Gerrit 未成为活动连接）时，不轮询并报告 `paused` + `notForge`；
  - setup 未完成时报 `paused` + `setupPending`；Source 实例被关闭（活动连接存在但配置不可用）时报 `sourceOff`；
  - 正常轮询后报 `ready`（详情含本轮变更数、仓库数、404 丢弃/跳过等）；连续失败达到 `failuresBeforeError` 报 `error`（`pollFailures`，含次数与最后错误），恢复后清除。
- `gerritKind.facts` SHALL 提供项目与身份事实/警告（见身份要求）；`setup.accounts.connections` 与部署页 SHALL 显示 Gerrit 连接（id/forge/login/repository/web/identity），并区分主连接（`add-forge-connections`）。Gerrit Source 设置卡、事实、setup 问题、健康详情与新的 `gerrit*` 文案 SHALL 有中英文；Gerrit 变量声明在面板中列出（见 `gerrit-source`）。

#### Scenario: 未配置 Gerrit 的 GitLab 部署

- **WHEN** `forge: gitlab` 且 Gerrit 未配置/未启用
- **THEN** Gerrit Source（若插件已加载）不轮询并报告 `notForge`；部署运行正常，无 Gerrit setup 问题

#### Scenario: 活动 Gerrit 连接正常轮询

- **WHEN** 混合部署或单一 Gerrit 部署的 Gerrit Source 启用并完成 setup
- **THEN** `gerrit` 健康项先 `ready`（含本轮变更数）；部署页与状态接口显示 Gerrit 连接与身份；无错误

#### Scenario: 轮询失败阈值

- **WHEN** `failuresBeforeError` 为 3，连续三轮轮询因网络/401 失败
- **THEN** 前两轮保持安静并在下一轮重试；第三轮 `gerrit` 健康项变为 `error`，详情含失败次数与最后错误；恢复成功后清零并回到 `ready`

#### Scenario: 面板的 Gerrit 卡片

- **WHEN** 打开 Gerrit Source 设置卡
- **THEN** 显示 URL、项目、companion 卡片、凭据文件、CA、身份（宽控件）、触发词与轮询参数；事实区显示账号/身份/项目与相应警告；保存触发 Gerrit 检查并重启

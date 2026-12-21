# Verification — add-multi-gitlab-servers

- 日期：2026-12-21
- 工作树：主工作树 `/Users/classuo0103336/agent-and-harness/dsh-superagent-prototype`，基线 `8d51c86`，改动未提交（working tree）。
- 设计来源：本 change 的 `design.md`；实现范围见 `git diff --stat`。

## 1. 已验证

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过（exit 0） |
| `pnpm test` | 通过：91 files / 1705 tests（较基线 91 files / 1689 tests 新增 16 个多服务器/相关测试） |
| 定向：`tests/gitlab-setup.spec.ts` | 22 tests 通过：两服务器解析、相同项目路径跨服务器、独立 personal/trigger、id/host/connection/重复 id、缺失字段与只读错误 |
| 定向：`tests/gitlab-source.spec.ts` | 35 tests 通过：双服务器轮询/glab/host/游标、legacy 身份过滤、URL 搜索、环境变量、facts |
| 定向：`tests/gitlab-tools.spec.ts` / `gitlab-channel.spec.ts` / `gitlab-mr.spec.ts` / `gitlab-read.spec.ts` | 通过：legacy 回复/MR 创建/链接、ack 与完成反应、MR 绑定/结束通知/旧服务器 URL、旧服务器原始记录读取 |
| 定向：`tests/commands.spec.ts` | 通过：`withRepo('legacy')` 使用 legacy glab/host/project 101 |
| 定向：`tests/environment.spec.ts` | 通过：多服务器 `glab` 分派（origin、`--hostname`、`--repo`、默认主服务器）、双 host git 凭据/URL 重写、verify |
| 定向：`tests/panel-source.spec.tsx` / `panel-deployment.spec.tsx` | 通过：服务器/仓库卡片编辑保存；连接地址显示 |
| `pnpm build` | 通过（exit 0） |
| `openspec validate add-multi-gitlab-servers --strict` | 通过 |
| `git diff --check` | 通过 |

## 2. 真实环境验证（2026-12-21）

已在本机 superagent 上完成两台真实 GitLab 的配置与冒烟（非仅 fake）：

| 检查 | 结果 |
| --- | --- |
| 主服务器 `https://git.classup.info`，`epoch/gakku-webapp-monorepo-gitlab`，personal | 保持原配置；setup 通过 |
| 额外服务器 id `gakku-ios`：`https://gitlab.classup.info`，`epoch-client-ios/gakku`，personal，trigger `agent` | 新建 `glab-agent-personal-gitlab` / `glab-agent-worker-gitlab`；host token `api`、worker token `read_api`+`write_repository`；两 wrapper 均登录 `chenhuang`（新服务器 user id 57）；项目 Developer 权限（group access 30，默认分支 `master`） |
| 额外仓库 `gakku-android`：`epoch-client/gakku`，connection `gakku-ios` | 项目 Developer 权限（group access 30，默认分支 `main`）；本地 clone 至 `/Users/classuo0103336/classupProjects/gakku-android` |
| setup | `GET /orchestrator/api/state`：`setup.problem = null`；connections 含 `gitlab`（`git.classup.info`）、`gakku-ios`（`gitlab.classup.info`，personal @chenhuang）、`gerrit` |
| 仓库目录与轮询 | Source 已对 `gakku-ios`、`gakku-android` 建立 `gitlab-repo-stream:*:issues/merge_requests` 游标（`2026-12-21T10:06:52.989Z`），说明两台新仓库经新服务器 wrapper 成功读取；GitLab Source 重启后仍在轮询历史 subscribed Threads（既有行为，量约 1100 Threads），检查时显示 `starting` |
| worker `glab` 分派 | 使用生成的 `worker-bin/glab` 实跑：在 `gakku-ios`、`gakku-android` checkout 中按 origin 选中新服务器（user id 57）；在 webapp checkout 中选中主服务器（user id 40）；无仓库时 `--hostname gitlab.classup.info` 与 `--repo https://gitlab.classup.info/...` 均选中新服务器 |
| worker git 凭据与 prepare | `worker-gitconfig` 同时包含两台服务器的 credential helper 与 URL 重写；用 worker token 通过 HTTPS 成功 fetch iOS/Android；按配置的 prepare 命令对两仓库各创建并清理了一个临时 worktree（iOS 需 `--no-recurse-submodules`，否则 fetch 会尝试拉取 gerrit/子模块失败；该 flag 已写入准备命令） |

## 3. 未验证 / 边界

- **真实工单端到端未验证**：没有在新服务器真实创建 Issue/评论→Trigger→评估→worker→MR→👀/✅ 的完整流程；自动化与上述冒烟覆盖了 setup、认证、轮询游标、glab 分派、git fetch 与 prepare。真实触发验证可在接入后由一次实际请求完成。
- **worker 运行期 `glab` 分派**：已用生成的 shim 实跑真实仓库与参数；未在真实 DSH worker Session 中跑完整 prepare→clone→glab→push 流程。
- **iOS 子模块**：prepare 跳过了 submodule fetch（避免依赖 Gerrit SSH）；若 iOS 构建需要 `dev_pods` 子模块，worker 需另行 `git submodule update --init` 或后续把子模块初始化加入 prepare。
- **共享策略**：按设计，allowed/bots/admission/observe 与轮询为每 Source 一份；按服务器拆分策略未实现，也不在本次目标。
- **GitHub/Gerrit 多连接**：未改变，仍不支持；GitLab + Gerrit + 额外 GitLab 只做了代码路径与已有混合测试回归，没有专门的三连接端到端测试。
- **`glab` 在非仓库且未带 host/URL 参数**时回退主服务器；需要 worker 在仓库目录中运行，或显式传 `--hostname`/`--repo`（提示词与文档已说明）。

## 3. 其余回归

- 全量 `pnpm test` 通过，包含 `tests/github-baseline.spec.ts`（GitHub 快照）、`tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/setup-mixed.spec.ts`、`tests/gerrit-*.spec.ts` 与 `tests/docs.spec.ts`（模块/测试清单、链接检查）。
- 未修改 SQLite schema 与既有 KV 键；`servers`/`extraRepos` 默认空，旧设置无需迁移。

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

## 2. 未验证 / 边界

- **真实环境未验证**：没有在两台真实 GitLab（尤其含 personal token、不同 glab wrapper 与受保护分支）上运行端到端 setup、轮询、推送、MR 与反应。自动化使用 fake probe/glab。
- **worker 运行期 `glab` 分派**：已通过真实 shell 运行 `glab` shim（`tests/environment.spec.ts`）验证；未在真实 DSH worker Session 中跑完整 prepare→clone→glab 流程。
- **共享策略**：按设计，allowed/bots/admission/observe 与轮询为每 Source 一份；按服务器拆分策略未实现，也不在本次目标。
- **GitHub/Gerrit 多连接**：未改变，仍不支持；GitLab + Gerrit + 额外 GitLab 只做了代码路径与已有混合测试回归，没有专门的三连接端到端测试。
- **`glab` 在非仓库且未带 host/URL 参数**时回退主服务器；需要 worker 在仓库目录中运行，或显式传 `--hostname`/`--repo`（提示词与文档已说明）。

## 3. 其余回归

- 全量 `pnpm test` 通过，包含 `tests/github-baseline.spec.ts`（GitHub 快照）、`tests/mixed-forge.spec.ts`、`tests/mixed-runtime.spec.ts`、`tests/setup-mixed.spec.ts`、`tests/gerrit-*.spec.ts` 与 `tests/docs.spec.ts`（模块/测试清单、链接检查）。
- 未修改 SQLite schema 与既有 KV 键；`servers`/`extraRepos` 默认空，旧设置无需迁移。

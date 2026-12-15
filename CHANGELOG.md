# Changelog

All notable changes to dsh-superagent are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- A Feishu Project (Meego) Source, phase 1. Feishu Project has no bot account, so the Source works under the operator's own account through the `meegle` CLI, with a profile of its own (`superagent` by default). It polls the views you name by link and, when **我的待办** is on, your to-do items in the chosen spaces. A work item that enters this scope for the first time becomes a Trigger; items already there when a view is added do not, and neither do items you created. Comments on watched and subscribed work items become Triggers too. See [006 Deployment](docs/006-deployment.md).
- On Feishu Project, people address the agent with a comment line that starts with the trigger word and a colon, `agent:` by default, optionally after mentions or `回复@…`. Quotes and code do not count, and neither does a work item's description. A comment that does not address the agent reaches it only on a work item with a live Ticket.
- The agent's replies on Feishu Project are comments under your name. Each starts with `[superagent]` in bold, each character in its own colour, and ends with a signature line saying that DSH superagent posted it for you, followed by an invisible marker; dsh-superagent also records the comments it posts. It tells its own comments from yours by either, and posts a reply once even when a send is retried. Feishu does not notify you of your own account's comments, so replies and results start with a mention of you and put you on the comment's notify list, which a mention alone does not do; **评论里 @ 我** (`notify`) extends it to acknowledgements or turns it off. After commenting, the agent also adds you to the work item's watchers unless you are there; **评论时把我加为关注人** (`watch`) turns this off.
- The Feishu Project Policy part lists user_keys, with the admission rows `items` and `comments`. Setup reports a missing `meegle`, a profile that is not signed in and a profile without a site; these pause only the Feishu Project Source. The `meego` health entry reports the scope and how many rounds a full turn of its comments takes.
- Workers get a read-only `meegle` in `worker-bin`. It runs under the Source's profile, refuses `--profile`, and allows only commands that read; every other command is refused with the note that it writes. Workers have no tool to write to Feishu Project yet.
- GitLab setup names a project or group access token as a way to give the agent an account of its own, with no administrator: [006 Deployment](docs/006-deployment.md) and [SETUP.md](SETUP.md) describe it, and the setup questions skip commit identity and auto-merge in personal access token mode.
- Under `dedicated`, setup reads the token's expiry date, and the GitLab card warns before it expires, as personal mode already did.
- The GitLab card warns when the agent's account is on the allowed list and is no bot user: that is usually your own token with Identity left at `dedicated`, which drops every request you make.
- Two example rules, **Plan changes** (`plan-change`) and **API changes** (`api-change`), start off in new settings. Turned on, they let an announcement that a plan or an interface the code uses changed, with the new version stated or linked, become work even from people off the allowed list. Existing settings keep their rules; add the two with **Default rules** in the Policy panel to use them.
- A rule can be of kind **Answer only** (`kind: answer`). It admits a concrete question about the project, such as whether an RPC can take a new parameter, without the implementation intent and settled target a change needs. Its Ticket researches the question and answers it in its thread, and the Ticket ends with that answer. Its worker opens no PR or MR; the host refuses one. A later request in the thread to implement is handed back and starts its own Ticket, which can name a model tier. The example rule **Questions and research** (`research`) is of this kind and starts off in new settings.
- A ticket can change model tier while it works. A person on the allowed list asks for it on the ticket's thread, for example "换 complex-ui 深入分析", and the Executor switches with `orchestrator_model_switch`. The worker's Session uses the new model from its next step and keeps its branch, directory and history. The ticket card and page show the new tier. `default` switches back to the Executor model.
- An answer-only ticket treats a request for a deeper analysis as its own work, so it can switch tier and go on in the same thread; only a request to implement starts another ticket.
- The Policy panel's **Default rules** button lists the rules this version ships with, with a count of those missing or changed. A rule no existing rule shares an ID with can be added; a rule with that ID whose name, kind or instruction differs can be reset to the default, keeping whether it is on. Existing settings pick up new or updated default rules this way after an upgrade.
- A GitLab bot entry can use `*` for any run of characters, such as `project_61_bot_*`, so the bot users of a project's access tokens stay on the list when a token is rotated. An entry needs a letter or digit, so `*` alone is refused. Other Sources' lists and the allowed lists still match exact names.
- A change rule can be marked **Match is the request** (`matchIsRequest`): its match is itself the request, such as a bug entering a watched view, so the host accepts it without someone asking for the work. The target must still be settled, with no product or design decision open. Before, a rule that took every new bug admitted only the bugs whose assessment also recorded a request, and held the others.
- A default rule **Bug triage** (`bug-triage`), marked so, starts off in new settings. Turned on, it has each new bug in a watched scope investigated and answered on the bug. Existing settings add it with **Default rules**; a rule of your own with this ID shows as differing and can be reset to it.
- An accept the host holds because its direction is not settled, although a rule matched, shows as **matched but held**. The Overview counts the day's held Decisions, Eval lists them under their own filter, and a held Trigger can be sent to Eval again.
- **Extra tools** in the Eval and Execution settings grant the main Session or Executor Sessions, with their subagents, more of the profile's tools, such as a memory plugin's `memory_search`. Each list shows the profile's tools the role lacks, under one note on the risk: these Sessions handle other people's messages with full access, so a granted tool runs as you. DSH does not say which tools only read, so no tool is marked on its own. Only the panel can change the lists; a grant applies from a running Session's next step.

### Changed

- On GitLab, the agent answers a standard comment in that comment's discussion, as it already did for diff notes and threads, instead of with a new top-level note; GitLab turns the comment into a thread. Workers see each note's `discussion_id`, and `gitlab_reply` asks for it.
- On GitLab, an acknowledgement is an 👀 reaction on the person's note, or on a new Issue or merge request, instead of a note. Where there is nothing to react to, it is still a note.
- Personal mode refuses a glab signed in as a bot user, such as a project access token's, and says to use `dedicated` for it, instead of reporting that the two glabs are signed in to different accounts.

### Fixed

- `orchestrator_thread_follow` refuses a Thread key its Source cannot read, such as `gitlab:100` for MR !100, and names the right form (`gitlab:mr:100`). Its description gives the deployment's forge's example instead of always `github:<number>`.
- A subscribed GitLab or GitHub Thread whose id names no Issue, MR or PR no longer fails every polling round. The error stays on that Thread, and the Source's health stays ready and names it.
- A Ticket whose Executor got a follow-up after its `ready` Report, such as review comments, now shows Working instead of Awaiting review until the Executor reports again or ends its turn.

## 0.2.2-rc.3 - 2026-11-26

This release still targets the DSH 0.2.2-rc.x interfaces and requires DSH 0.2.2-rc.2 or later.

### Added

- Personal access token mode for GitLab. Set **Identity** to `personal` on the GitLab Source when the project cannot have an account of the agent's own. The agent then works under the operator's account with two tokens: `api` for dsh-superagent, and `read_api` with `write_repository` for the **Worker glab**. Setup checks that both belong to one user and have those scopes. The default, `dedicated`, keeps the existing behaviour. See [006 Deployment](docs/006-deployment.md).
- Under `personal`, everything dsh-superagent writes on GitLab carries a signature line above its hidden marker. A note of the account without the marker counts as the person's own words. People address the agent with the **Trigger** word and a colon at the start of a line, `agent:` by default, optionally after mentions. Quotes and code do not count. A note that only mentions the person is not for the agent, unless it answers in a discussion the agent took part in.
- Under `personal`, the worker's git refuses to push tags, delete remote branches or push the default branch. dsh-superagent withdraws auto-merge on a ticket's MR and signs again an MR description that lost its marker. The GitLab Source warns when the account is a Maintainer, when GitLab did not report the tokens' scopes, and when a token expires within 14 days.
- GitLab write tools for workers: `gitlab_reply`, `gitlab_resolve`, `gitlab_mr_create`, `gitlab_mr_update`, `gitlab_mr_close`, `gitlab_upload` and `gitlab_job_retry`. They run with dsh-superagent's glab, act only on the ticket's own Issues and MRs, and find what an earlier attempt of the same call posted.

### Changed

- GitLab workers write to GitLab only through the `gitlab_*` tools, in both identities. The GitLab prompts and the `dsh-superagent-gitlab` skill no longer show `glab api -X POST` or `PUT`; glab stays for reads.

## 0.2.2-rc.2 - 2026-11-25

This release still targets the DSH 0.2.2-rc.x interfaces and requires DSH 0.2.2-rc.2 or later.

### Added

- Cleanup of Ticket directories. A cleanup command in the Execution settings removes an ended Ticket's directory once the retention period passed, seven days by default. It is skipped while tracked files have uncommitted changes or a person's message waits to resume the Ticket; untracked files do not stop it. An automatic pass runs at start, every hour and when a Ticket is accepted. Without a cleanup command nothing is cleaned, so existing deployments are unchanged. See [003 Execution](docs/003-execution.md#cleaning-up-ticket-directories).
- A Workspaces view under Execution lists every Ticket directory with its Ticket and Executor, git state, size and cleanup state, and the directories no Ticket names. A person can clean one now or force a cleanup, which also discards uncommitted changes. `GET workspaces` and `POST workspaces/<name>/clean` serve it.
- A Ticket whose cleaned directory is rebuilt by the prepare command tells its worker that local changes and installed dependencies are gone.

### Fixed

- A main Session archived in the DSH Web UI no longer stops dsh-superagent. DSH refused each of its steps, so candidates timed out without a Decision while every health entry stayed ready. The next delivery now creates a new main Session in its place.

## 0.2.2-rc.1 - 2026-11-20

This release targets the DSH 0.2.2-rc.x interfaces. It requires DSH 0.2.2-rc.2 or later, as `engines.dsh` and the peer dependencies state.

### Added

- GitLab support. A deployment sets `forge: github` (the default) or `forge: gitlab`. The GitLab Source receives Issues, merge requests, comments, diff discussions, approvals and pipelines from one project, and the agent answers in the original discussion. The agent account signs in through its own `glab` wrapper, and git uses `glab` as its credential helper for the configured instance only. The GitLab address is given at setup; nothing is preset. See [006 Deployment](docs/006-deployment.md).
- `SETUP.md` asks whether the code host is GitHub or GitLab and guides a GitLab setup: the agent account, its token, the `glab` wrapper and the profile.
- GitLab prompts under `prompts/forge/gitlab/` and the `dsh-superagent-gitlab` skill.
- A Forge layer (`src/forge/`) that routes code-host behaviour: setup checks, the worker environment, review reports, ticket cards, repository reads, skills and prompt texts. [008 Cookbook](docs/008-cookbook.md) describes how to add a forge.
- Model tiers in the Execution settings. Each tier has a name, a hint and a model. When the requester asks for one, an accept may name it in `executor_tier`, and the worker Session starts on that tier's model.
- The Assessor, Executor and tier model fields offer every configured provider in a dropdown, then that provider's models and the chosen model's reasoning efforts. A provider whose model list failed to load is named with its error.

### Changed

- Built against DSH 0.2.2-rc.2 (cordis 4.1.0, schemastery 3.19.0). The Executor uses `waitForTreeWork`, `listDescendants` and `interrupt` in place of the removed child-session methods, reads worker transcripts from session persistence, and records role models with `agent.model.select`.

### Fixed

- A worker turn or hand-off no longer fails with `subagents.waitForChildren is not a function` on DSH 0.2.2.
- `scripts/dsh-superagent` no longer fails when `ps` prints bytes that are not valid UTF-8.

### Unchanged

- GitHub deployments behave as before. The GitHub baseline snapshot tests pass without updates.

## 0.1.0 - 2026-10-31

- First published research prototype.

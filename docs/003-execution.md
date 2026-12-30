# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready`, and no Input reached the running Assignment since | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since. A peer message from the Ticket's Group does not release it | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`. An Input delivered after a `ready` Report, such as a review comment, does the same, until the Executor reports again or ends its turn.

A peer message or a teammate's ending event from the Ticket's Group is delivered even while the Ticket waits for a person; it does not release a `blocked` or `failed` Ticket, which stays in its `person` stage until a person's message, a later Report or a retry ends the hold.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

A requirement group has one Ticket per repository, so each of its Tickets has its own branch, directory, Executor Session and review. The Group itself has a shared directory, `<stateDir>/groups/<group name>`, apart from the Ticket directories. The primary Ticket's short name is the group name, `<worktree_name>-<primary Ticket id first 12>`; a peer Ticket's short name is `<worktree_name>-<its own Ticket id first 12>`. Single-repository Tickets keep `<worktree_name>-<Ticket id first 12>`.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

DeepSeek Harness refuses every step of an archived Session. If someone archives the main Session in the Web UI, the next candidate, relay or notice for it creates a new main Session, records its id, and tells it which Session it replaced; this also happens at startup. The archived Session is left as it is, and unarchiving it does not bring it back as the main Session. An archived Executor Session is not replaced: its Ticket stays where it is until someone unarchives it.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

A requirement group uses one worker slot for each of its Tickets: each Ticket launches, works and waits on its own. A Group of five Tickets therefore needs five free slots to run all five at once; with the default limit of five, a larger Group runs its remaining Tickets in turns, and they wait in `working / queued`.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

Each Ticket runs the prepare command once for its own directory, with its own repository and role in the execution variables. A repository may set a prepare command that overrides the global one for its Tickets; without one, the global `executor.prepare` runs. The same choice applies to a repository's cleanup command. A prepare command that serves several repositories can branch on `$DSH_SUPERAGENT_REPO_ID`. In a deployment with more than one code host, the global prepare and cleanup belong to the primary forge's repositories: a repository of the added Gerrit connection runs only its own prepare command, or none, and only its own cleanup command, or none.

For a Gerrit Ticket, the host prepares the workspace before the prepare command runs, whenever the Ticket directory is missing (a first launch or a rebuild after cleanup). It keeps a bare mirror of each Gerrit repository under `<stateDir>/gerrit-mirrors/<repoId>.git`, fetches the project's branches into it with the host's netrc credential, and clones the mirror into the missing directory, checks out the Ticket's target branch — the target branch the accept named for it, else the repository's configured target branch, else its default branch — and switches to a local branch named after the Ticket's short name, tracking `origin/<target>`. A directory that already holds files is left as it is, so a retry keeps the worker's commits. The prepare command then runs as usual and can read the mirror path from `$DSH_SUPERAGENT_GERRIT_MIRROR`; a Gerrit Ticket needs no prepare command to get a checkout. The mirror is fetched at that preparation: a later launch whose directory exists is not prepared again, and the mirror's other branches are not fetched while a worker runs, so they can lag behind Gerrit; the target branch ref is the exception, refreshed by `gerrit_upload` when it fetches the target fresh (see below), so the worker can fetch it and rebase. `orchestrator_read` reads the change's current messages and comments from Gerrit itself. A mirror fetch, missing target branch or clone failure fails preparation as a failed prepare command does; a clone or checkout that fails after creating the directory removes the partial directory, so a retry prepares it again. The host's git runs with hooks disabled and refuses a Gerrit credential prompt. Workers never receive the Gerrit credential or a Gerrit CLI, and never push to Gerrit directly.

Before a Group Ticket's prepare command runs, the host makes sure the Group's shared directory exists, recreating it if it was removed. A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Cleaning up Ticket directories

A Ticket directory stays after its Ticket ends. With a cleanup command set, dsh-superagent removes the directory once the Ticket has been ended for the retention period, seven days by default. The period counts from the Ticket's latest end: a Ticket that resumes and ends again starts it anew. An automatic pass looks at every directory under the execution root at start, every hour and whenever a Ticket is accepted. It holds no worker slot and waits while processing is paused or setup is incomplete.

The pass runs the cleanup command with `sh` in the execution root, with the Ticket's execution variables, for at most ten minutes. A repository's own cleanup command overrides the global one for its Tickets; in a deployment with more than one code host, a repository of the added Gerrit connection uses only its own cleanup command, and the global cleanup is not run for it. A directory no Ticket names uses the global command. It skips a directory whose tracked files have uncommitted changes, and one whose Ticket a person's message waits to resume; untracked files do not stop it. The command should remove the directory and keep the branch, for example `git -C /home/me/src/widgets worktree remove --force "$DSH_SUPERAGENT_DIR"` for a GitHub or GitLab workspace. A Gerrit workspace is a plain clone from the host mirror, not a worktree of a local clone, so its cleanup command is typically `rm -rf -- "$DSH_SUPERAGENT_DIR"`; in a deployment with more than one code host, a Gerrit repository runs only its own cleanup command, never the global one. A command that fails, or finishes and leaves the directory, records its output, and the pass does not run the same command on it again. Without a cleanup command, nothing is cleaned automatically.

A Group's shared directory lies under `<stateDir>/groups`, apart from the Ticket directories, and is never cleaned with them: removing one Ticket's directory leaves the Group's files for its other Tickets. The host's Gerrit mirrors under `<stateDir>/gerrit-mirrors` lie outside the Ticket directories too and are never cleaned with them; a missing mirror is fetched again when a Gerrit Ticket is prepared. A cleaned Gerrit Ticket directory is rebuilt from the mirror at its resolved target branch (the Ticket's named target branch, else the repository's configured target branch, else its default branch): commits that were never uploaded to Gerrit are not recovered, so upload work that should outlive the directory.

The Workspaces view of the Execution status lists each directory with its Ticket and Executor, its git state and size from the last scan, and its cleanup state. A person can clean a directory now, before its retention period ends, or force a cleanup. A forced cleanup also discards uncommitted changes, and removes the directory itself when the command fails or leaves it. A directory no Ticket names is listed as orphaned; its cleanup command receives an empty `DSH_SUPERAGENT_TICKET`. A directory whose Ticket is open cannot be cleaned. A launch of a Ticket waits for a cleanup of its directory that runs.

When a person's message resumes a Ticket whose directory was cleaned, the prepare command runs again, as for a new Ticket. The worker's assignment message then says when the directory was cleaned, and that uncommitted changes, untracked files and installed dependencies are gone. So that the worker finds its commits, the prepare command should check out the Ticket's branch when it exists:

```sh
REPO=/home/me/src/widgets; BRANCH="agent/$DSH_SUPERAGENT_NAME"
if git -C "$REPO" show-ref --verify --quiet "refs/heads/$BRANCH"; then
  git -C "$REPO" worktree add "$DSH_SUPERAGENT_DIR" "$BRANCH"
else
  git -C "$REPO" fetch --no-tags "$DSH_SUPERAGENT_GITLAB_URL/$DSH_SUPERAGENT_GITLAB_PROJECT.git" "${DSH_SUPERAGENT_GITLAB_MR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
  git -C "$REPO" worktree add -b "$BRANCH" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
fi
```

On GitHub, fetch from `https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git` and `${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}` instead.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Gerrit writes through the host

A Gerrit Ticket's worker has no Gerrit credential, no `gerrit` CLI and no git credential for the Gerrit server. Its Session gets the `gerrit_*` tools; a GitLab Ticket's Session gets `gitlab_*` instead, and no Session gets both. Every Gerrit write is made by the host under the deployment's Gerrit account, in the Ticket's repository and on the changes the Ticket may act on: its source change, the change the host uploaded for it, and the changes it follows other than for context only. A `context` Ticket may only reply (`gerrit_reply`) on its source change or the changes it follows; it binds no change, and an answer-only Ticket uploads nothing. Every tool rereads the Ticket, so a change bound later is in scope at once, and refuses an ended Ticket.

| Tool | What it does |
| --- | --- |
| `gerrit_upload` | Uploads the Ticket's single commit from its ticket branch; takes no arguments. The host resolves the target branch — the target branch the accept named for the Ticket, else the repository's configured target branch, else its default branch — and fetches it fresh from Gerrit. It checks that the worktree is clean, the branch is the Ticket's, the author and committer emails are among the Gerrit account's, and the branch adds exactly one non-merge commit on top of the fetched target (a commit based on an older target tip is accepted). It adds a `Change-Id` when the commit has none, pushes `refs/for/<target>%topic=<topic>` (the requirement group's name in a group, else the Ticket's short name) and nothing else, refreshes the mirror's `refs/heads/<target>` to the fetched target tip, reads the change back by `Change-Id` (its current commit SHA from `current_revision` and its patchset from `revisions`, which needs no `o=CURRENT_COMMIT`) and verifies its current commit and patchset, records it in `KV.gerrit.upload` and binds it to the Ticket. It returns `change_number`, `url`, `patchset`, `reused` and, when the commit's parent is not the fetched target tip, `target_moved: true`; the worker then fetches the refreshed target, rebases its commit (keeping the `Change-Id`) and calls `gerrit_upload` again for a new patchset. Calling it again for the commit already at the change's current revision returns the change without pushing; an amended commit with the recorded `Change-Id` uploads a new patchset of the same change. Several Tickets or agents may upload changes to the same target branch; when a person submits them, Gerrit's submit order and the project's `REBASE_IF_NECESSARY` settings handle conflict-free rebasing, and the host neither serializes those uploads nor rebases for the worker. A Ticket whose origin is a Gerrit change comments only: `gerrit_upload` refuses it, so it neither creates another change nor uploads a patchset to the source change; reply or resolve on the source change instead. |
| `gerrit_reply` | Posts a change-level message, or with `comment_id` an inline reply in that comment's thread. Writes are signed and tagged; the call is deduplicated by tag, so a retry returns the earlier `message_id`, `url` and `reused: true`. |
| `gerrit_resolve` | Resolves (`unresolved: false`, default) or reopens an inline comment thread with an empty tagged inline reply. It casts no vote. |
| `gerrit_add_reviewer` | Adds a person as reviewer of a change the Ticket may act on. A service account is refused. It casts no vote; the prompt asks the worker to say a review was requested only after the tool confirms it. |
| `gerrit_request_attention` | Adds a person to the change's attention set with a one-sentence reason. The person must already be a reviewer, CC, uploader or owner of the change, as Gerrit requires; a service account is refused. |

No tool casts a vote (`Code-Review`, `Verified` or any label), submits, abandons or restores a change, merges it, or calls a raw Gerrit write API; `postReview` sends only a message, inline comments, the host tag and notification/dedupe flags. A person reviews, votes, submits or abandons every change. The host also never edits a change's `Change-Id`, topic, status or project configuration; a change topic is set only on upload.

A change that started the Ticket is its source change: it is bound by reporting its `change_number`, and a source-change Ticket comments only (`gerrit_upload` refuses it); it is commented on with `gerrit_reply`, resolved with `gerrit_resolve`, and may receive reviewers or attention requests. An uploaded change is bound to the Ticket that uploaded it through the host's upload record; another Ticket cannot claim it. Each Ticket binds at most one change per repository, and one change binds to at most one open Ticket. A change that has already been submitted or abandoned is validated but not bound; the next poll reports its end instead.

Under `personal`, the host signs every comment and reply it posts with the `[superagent]` first line and the footer, and tags every review with `dsh-superagent:<id>`; under `dedicated` it adds neither prefix nor footer but still tags its reviews for dedupe and ownership. Commit messages and change descriptions never receive that prefix or footer. Neither is an address: a person quoting either writes as themselves. Under `personal`, a trigger line addresses the agents it names — leading mentions name those people's agents, and a line with no mention addresses the commenter's own agent — so reaching this agent takes a trigger line naming the account or written by it. Under `dedicated`, a mention of the service account addresses it.

The host's Git mirror fetches branches only: Git LFS objects and submodules are not fetched or initialized, so a Gerrit Ticket works with ordinary Git objects and should not rely on LFS content or submodule checkouts; the upload pushes only the commit's Git objects. Only the mirror's target branch ref is refreshed by an upload; every other branch the mirror holds is the snapshot of the Ticket's preparation.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id. The primary Ticket of a Group takes the group name as its short name |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_REPO_ID`, `DSH_SUPERAGENT_REPO_ROLE`, `DSH_SUPERAGENT_REPO_PROJECT` | Executor | A multi-repository Ticket's repository id, its role (`change` or `context`) and the repository's project path. Added only when the Ticket works outside the primary repository `main` or belongs to a Group |
| `DSH_SUPERAGENT_GROUP_ID`, `DSH_SUPERAGENT_GROUP_NAME`, `DSH_SUPERAGENT_GROUP_DIR` | Executor | A Group Ticket's Group id, group name and shared directory. Added only for a Ticket of a Group |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_GITLAB_URL`, `DSH_SUPERAGENT_GITLAB_ACCOUNT`, `DSH_SUPERAGENT_GITLAB_IDENTITY`, `DSH_SUPERAGENT_GITLAB_TRIGGER`, `DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL` | GitLab | The server's address, the agent account and its identity mode, the trigger word under `personal`, and the commit email |
| `DSH_SUPERAGENT_GITLAB_PROJECT`, `DSH_SUPERAGENT_GITLAB_PROJECT_ID` | GitLab | The project path (`group/name`) and numeric id of the Ticket's repository; the primary repository when there is no Ticket |
| `DSH_SUPERAGENT_GITLAB_ISSUE_IID`, `DSH_SUPERAGENT_GITLAB_MR_IID`, `DSH_SUPERAGENT_GITLAB_MR_HEAD` | GitLab | The Issue or merge request that started the Ticket, and its head ref when it is a merge request |
| `DSH_SUPERAGENT_GERRIT_URL`, `DSH_SUPERAGENT_GERRIT_ACCOUNT`, `DSH_SUPERAGENT_GERRIT_IDENTITY`, `DSH_SUPERAGENT_GERRIT_TRIGGER`, `DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL` | Gerrit | The server's address, the agent account and its identity mode, the trigger word under `personal`, and the commit email |
| `DSH_SUPERAGENT_GERRIT_PROJECT` | Gerrit | The project of the Ticket's repository, or the primary Gerrit project when there is no Ticket |
| `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` | Gerrit | The branch the Ticket's change targets: the target branch the accept named for it, else the repository's configured target branch, else its default branch; empty for a Ticket whose repository is not Gerrit |
| `DSH_SUPERAGENT_GERRIT_CHANGE`, `DSH_SUPERAGENT_GERRIT_CHANGE_URL` | Gerrit | The source change that started the Ticket and its web page; empty when the Ticket did not start on a Gerrit change |
| `DSH_SUPERAGENT_GERRIT_TOPIC`, `DSH_SUPERAGENT_GERRIT_MIRROR` | Gerrit | The topic the host sets on the Ticket's change (the Group's name in a requirement group, else the Ticket's short name), and the host's read-only bare mirror of the Ticket's repository |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |
| `DSH_SUPERAGENT_MEEGO_ITEM`, `DSH_SUPERAGENT_MEEGO_TRIGGER` | Feishu Project | The link of the work item that started the Ticket, empty otherwise, and the trigger word |

A Ticket of the primary repository outside a Group gets none of the repository or group variables, so a single-repository deployment's variables are unchanged. `DSH_SUPERAGENT_NAME` is the group name on a Group's primary Ticket and the Ticket's own short name on a peer; `DSH_SUPERAGENT_TICKET` is always the Ticket's own id. `DSH_SUPERAGENT_GITLAB_PROJECT` and `DSH_SUPERAGENT_GITLAB_PROJECT_ID` name the Ticket's own repository, so a worker's `glab` and git commands use that repository's project; the other GitLab variables keep their meaning. GitLab variables are filled only for a Ticket whose repository is GitLab, and Gerrit variables only for a Ticket whose repository is Gerrit: a Ticket of the other forge gets empty values, so a prepare command that branches on `$DSH_SUPERAGENT_REPO_ID` never reads one forge's project from the other's variable. In the deployment-wide environment (no Ticket), only the primary forge's variables carry values and another connection's are empty.

Ticket-specific values come from its Execution, its Group, its repository and its originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh`, GitLab through the agent's `glab`, and Feishu through the bot's `lark-cli`. A Gerrit worker has no Gerrit CLI and no Gerrit credential: its Gerrit writes go through the host's `gerrit_*` tools, and reads come from `orchestrator_read` and the local mirror. Blocked commands fail when invoked by name. On a Gerrit-only deployment, `gh` and `glab` fail with a message pointing at the `gerrit_*` tools; on a GitLab-plus-Gerrit deployment, GitLab's `glab` and its `gh` failure message remain.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Merging

On GitHub and GitLab, auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

On Gerrit there is no auto-merge and no merge tool. The host never votes, submits, abandons or merges a change; a worker reports `ready` with the change's URL and `change_number`, and a person reviews, votes and submits or abandons it. Submission ends the Ticket as merged and abandonment ends it as closed. Delivery requirements for a Gerrit deployment should say that a person submits, and that a submission completes the request. A Gerrit instance's `submitWholeTopic` can let a person submit a topic's changes together; the host neither sets nor relies on it, and people choose the order in which changes land. A project configured with Gerrit's `REBASE_IF_NECESSARY` submit type can rebase a conflict-free change onto a target branch that moved since it was uploaded when a person submits it; the host relies on that only as a convenience, and a worker whose commit is based on an older target tip rebases and uploads a new patchset when `gerrit_upload` reports `target_moved: true`.

## How a Ticket ends

- **Ready without a review:** a `ready` Report ends the Ticket as completed when it follows no open review: no pull request, merge request or Gerrit change.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
- **In a Group:** a Ticket ends by the same rules on its own; its end wakes its live peers, and the Group ends once every Ticket ended. Notices and the final result follow the Group's rules below.

### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions: a later human comment that addresses the agent resumes it. An unaddressed human comment does not resume a Ticket that ended merged or closed; when no other Ticket owns it, it goes to Eval as an ordinary message and may become a candidate.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Gerrit changes

A Gerrit Ticket follows the change it started from once its Executor reports its `change_number`, and the change the host uploaded for it. The host binds at most one change per Ticket and repository; a change that already ended is validated but not bound, and the next poll reports its end. A source-change Ticket comments only and refuses uploads; an uploaded change belongs to the Ticket named in the host's upload record. A change targets the Ticket's resolved target branch rather than necessarily the repository's default branch: the push sets the target branch, and the host never changes a change's target branch afterward. Several changes from one or more Tickets may target the same branch, and the Tickets of a Group may target different branches.

The Ticket is done when its change is submitted (`merged`) or abandoned (`closed`). A merge or abandonment does not end the Ticket while resumed, retried or recovered work is unfinished; the same follow-up conditions as for pull requests apply, and a later `ready` Report ends it once that work is done. The Ticket keeps its Subscription to the change. A later addressed comment resumes it. An unaddressed comment does not resume a Ticket whose change was submitted or abandoned: with **Receive ordinary comments and change messages** (`observeComments`) on it becomes an ordinary Trigger and, when no other Ticket owns it, goes to Eval and may become a candidate; pure votes and label changes never become Triggers. With `observeComments` off, only addressed comments become Triggers at all; new settings have it on.

Chat Channels receive one final notice about a submitted or abandoned change: a Markdown link to the change page named `!12` (or `<repo>!<n>` for a companion repository), followed by `has merged.` or `was closed without merging.` in the request's language. The Gerrit change page shows the submitted or abandoned state itself, so no notice is posted on the change. The post is idempotent per Ticket, Channel and outcome.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request. A Ticket whose review ended merged or closed owns no unaddressed message on its Threads: that message is never delivered to its Executor and gets no follow-up strength from it; once no other Ticket owns it, it goes to Eval as an ordinary message, where the admission table decides whether it becomes a candidate. An addressed message still resumes such a Ticket. Other ended Tickets that a person did not stop, including those ended `completed` or `dropped`, still resume on a human message.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

In a Group, only the primary Ticket owns follow-ups on the source Threads; its peers follow those Threads for context only. A follow-up on a peer's own review Thread belongs to that peer. Anything a peer must do from the source Thread reaches it through the primary worker's `orchestrator_group_message`.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

## Requirement groups

An accept that names more than one repository creates a Group, with one Ticket per repository in the declared order. Only the first Ticket is primary; the rest are its peers. The primary Ticket owns the source Threads: it acknowledges the request once and decides follow-ups there. Peer Tickets subscribe to the same source Threads for context only, so later messages reach them as context without giving them follow-up ownership, resuming them or letting them acknowledge there. A comment on a peer's own review Thread reaches that peer's worker alone. Follow-ups on the source Thread are the primary worker's to decide; anything a peer must do goes to it through `orchestrator_group_message`, or back to the main Session through a hand-back.

Each Ticket works only in its own repository and role. A `change` Ticket edits its repository and opens or follows its review. A `context` Ticket reads its repository for reference and changes nothing: `orchestrator_report` refuses a review number on it, the host refuses its GitLab write tools other than `gitlab_reply` on its own repository's Issues and merge requests, and on Gerrit its `gerrit_upload`, `gerrit_resolve`, `gerrit_add_reviewer` and `gerrit_request_attention`, allowing only `gerrit_reply` on its source change or changes it follows; its `ready` or `dropped` Report ends it at once without waiting for a review. The role is not a process boundary: a `context` worker still runs as the operator's OS user and can reach the repository directly, as any worker can. An `answer` Ticket in a Group stays read-only, uploads no change and ends with its answer, like any answer Ticket.

On Gerrit, a `change` Ticket uploads its own change in its own repository, and the host sets every change of the Group to the Group's name as its topic; a Ticket started from an existing Gerrit change comments only and uploads nothing. Each Gerrit Ticket's change targets its repository's configured target branch, or the target branch the accept named, which applies to every repository of the accept; the Tickets of a Group may therefore target different branches, and several changes may target the same branch. A Group may span repositories of different code hosts: each Ticket keeps its own forge's review, tools and end notice, and people decide the order in which changes across repositories and code hosts are submitted or merged. The host neither submits nor merges a change and does not rely on `submitWholeTopic`.

### Peer messages and the shared directory

A worker of a Group Ticket has `orchestrator_group_message`, with `to_ticket_id` and `text` (at most 4,000 characters); it returns `{ sent: true, to_ticket_id }`. The sender and the target must belong to the same Group, be different Tickets and both be live. A Ticket outside a Group has no such tool.

A peer message is stored as a `peer` Input on the target Ticket and wakes or delivers to its worker like any other Input: it survives a restart, waits for delivery while the worker is unreachable, and is retried. A peer Input is delivered even while the target waits for a person after a `blocked` or `failed` Report, and it does not end that hold or change the target's Mandate, repository or role. The worker prompt says that peer messages and shared files are teammate data, not a person's request or new authority; extending the work needs a hand-back or a new accept.

Every Group has a shared directory, `<stateDir>/groups/<group name>`, given to all its workers in `DSH_SUPERAGENT_GROUP_DIR`. The host creates it with the Group and recreates it before a prepare if it is gone. It does not read or rewrite files there, and does not clean it with Ticket directories. Workers, the same OS user, use it for contracts, ports and URLs, and progress notes. For local end-to-end work, agree on ports and URLs in a file there, such as `runtime.json`, rather than assuming fixed ports; the host assigns no ports. Keep local integration overrides out of the delivery branch and deliver released versions: a base library publishes a release, and the consuming repository depends on that release rather than on a local path override.

The worker prompt ends with a dynamic requirement group section: the Group's id, name and shared directory; the Ticket's repository and role; its peers, with ticket id, repository, role, state, title and directory; and these rules. It is added only to a Group Ticket's prompt, so the prompt of a single-repository Ticket is unchanged.

### Ending a group, notices and one result

Each Ticket ends by the rules above. When a Ticket ends, every live peer gets a `peer` Input with `event: 'ended'`: which Ticket and repository ended, its outcome, and its last summary or reason. It wakes the peer's worker, so a consumer can go on when a base library's merge request merges first: its Ticket ends, the consumer bumps the dependency to the released version and opens its own merge request, and the Group waits for that Ticket too. The ending event is not a person's authorization and does not end a `blocked` or `failed` hold. The Group ends when every Ticket has ended. Its outcome is the common outcome when all agree, `completed` when all are `completed` or `merged`, and `mixed` otherwise. A person's message that resumes an ended Ticket deletes the Group's end, so the Group ends again when that Ticket ends again.

A Group's Tickets do not each produce a chat terminal notice or a `ticket_ended` notice to the main Session. When the Group ends, the host sends the main Session a `group_ended` relay that wakes it: the group card (its id, name, directory, ended outcome, and each repository's ticket, role, state, end and read pointer) and each member Ticket's card, with a note asking for the Group's one result. If at least one Ticket ended with its review merged or closed, the host also sends one merged terminal notice per chat Channel, naming each review once as a link, for example `MR !12 has merged. web!34 has merged.`; a companion repository's review is named `<repo>!<iid>` and links to that repository's project. A Gerrit change is named `!12` (or `<repo>!34` for a companion repository's change) and linked to its change page, followed by `has merged.` or `was closed without merging.`; the Gerrit channel itself gets no end notice. A reopened Group that ends again gets a new relay; the terminal notice is still sent once per Group, Channel and outcome.

`orchestrator_reply purpose=result` on a Ticket of a Group is refused until the Group ended (`groupNotReady`). After it ended, any member Ticket's id may be used; the result goes once to the primary Ticket's source conversation, and the same text is not delivered twice across retries or across the Group's Tickets. A `trigger_id` or `answer_to` naming a human follow-up does not redirect it, consume a worker report or answer that follow-up Thread. No final result goes out while the Group is still running, even after a worker reports `ready`: each worker reports only its own part, and the main Session sends the Group's one result after `group_ended`. A Group whose Tickets all ended `dropped` gets no result when the matched rules ask for no message.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input. A peer message or ending event from its Group is the exception: it is delivered and wakes the worker, without ending the hold.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session; peer messages from its Group still are.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold; a peer message does not.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and review (pull request, merge request or Gerrit change).

The Executor model applies only when a Session is created; an existing Session keeps its model.

### Model tiers

The Execution settings may name model tiers, each with a name, a hint and a model. The main Session's Policy section lists them. An accept names one in `executor_tier` only when the person who asked named that tier, its model, or a description only it fits, such as "the expensive model", for this work; quoted text and the main Session's own view of the task do not count. An unknown tier refuses the accept.

The ticket's Execution keeps the tier and the model it held at acceptance, and the worker's Session starts on that model in place of the Executor model; later edits of the tier leave the ticket as it started. The acknowledgement ends with the tier and its model, and the ticket card and ticket page show them. A ticket without a tier uses the Executor model.

A ticket can also change tier while it works. When tiers are configured, the worker's prompt lists them and names the one the ticket runs on. A person on the Source's allowed list may ask on one of the ticket's own Threads for another tier or for the default model, for example a stronger model for a deeper analysis. The Executor then calls `orchestrator_model_switch` with that message and the tier. The host refuses a message from someone off the list, one that did not reach the ticket on its own Threads, and a tier that is not configured. The ticket records the new tier, and the worker's Session uses its model from its next step, keeping its branch, directory and history; a step already running finishes on the old model. A failed model switch leaves the tier as it was.

### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and code host before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Groups and their shared directories, Subscriptions, pending messages (including peer Inputs) and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards. A Group's `group_ended` relay and its merged terminal notice are stored work too: the relay reaches the main Session, and the notice goes through the Outbox like any other message.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

On Gerrit, each repository, followed change and subscribed Thread is read on its own: a failed read keeps its error on the change's Thread and is retried on the next poll. The round reports an error once `failuresBeforeError` rounds fail in a row (1 to 20, default 3), and any successful round resets the count. A change Gerrit answers 404 for is named as gone and does not fail the round. A repository's cursor stays at one second before the oldest failed change so the next round reads it again; Trigger ids deduplicate the overlap.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.

### Reply destinations

An answer and an attention question go where the human message that raised them was written, else to the Ticket's source conversation; a result goes to the Ticket's source conversation. The source conversation is the origin Trigger's conversation, or the Ticket's first conversation when the origin has none.

`orchestrator_reply purpose=answer` keeps its rule: it must name an original human message in `trigger_id`, the worker must have reported `reply_to_trigger_id` for that message, and the answer goes where that person wrote. That report is a permission the Ticket records as an answer; one message consumes it, and identical transport retries are deduplicated, so a later update to that follow-up needs a new follow-up message or goes to the source conversation. The question that starts an answer-only Ticket is such a human question; the Ticket's initial change request needs no such report, since its normal result goes to the source conversation. A `result` without `trigger_id` goes to the source conversation. With `trigger_id`, a `purpose=result` goes where that human message was written and consumes the same permission when the worker reported `reply_to_trigger_id` for it on one of the Ticket's own, non-context Threads. Otherwise a trigger that is the Ticket's origin or lies on its source Thread still receives the result in the source conversation, and a trigger from another conversation is refused (`notDestination`); the main Session omits `trigger_id` to send the result to the source conversation. A review comment or finding the worker resolved silently or answered on the review itself is already answered; no separate answer, result or completion reply goes out for it. A requirement group's result is not redirected by `answer_to` or `trigger_id`, consumes no worker permission and does not itself answer a follow-up Thread: it goes once to the primary Ticket's source conversation after the Group ended. `purpose=attention` stays as before: where the human message that raised the current question was written, else to the source conversation.

When a worker report answers a human question or completes a request in a follow-up written in another conversation, its `reply_to_trigger_id` names that message; the report relay carries it as `answer_to`, and the main Session passes it as `trigger_id` to `orchestrator_reply` for the answer or result. The report's own `trigger_id` is the Ticket origin; `answer_to` names the follow-up being answered. Ordinary progress reports authorize no destination.

### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message that resumes an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then. A message that does not resume one, such as an unaddressed message on a merged or closed Ticket, waits for Eval like any other candidate.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.

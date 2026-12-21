# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent account on each code host,** as the primary code host (`github`, `gitlab` or `gerrit`), when GitLab is primary a GitLab Source that may connect several GitLab servers, and optionally a second Gerrit connection. A deployment has one GitHub account, one Gerrit connection, and one account per GitLab server in this version. On GitHub and GitLab the agent comments, pushes branches and opens pull requests or merge requests as each server's account, through a CLI signed in only as that account: `gh` for GitHub, `glab` for each GitLab server. On Gerrit the host writes as the account through the Gerrit REST API and its own git pushes, using a netrc credential file; workers get no Gerrit credential.
- **Optional:** a Feishu bot for chat requests, and Feishu Project (Meego) for work items and their comments, read under your own account.

Plugin configuration holds the state directory, machine limits and the primary code host (`forge`). Use the panel for everything else: Sources for the repositories and accounts, Policy for allowed lists, and Execution for worker directories and commands. On GitLab and Gerrit, the Source also takes companion repositories, so one request can span several projects. On a deployment with more than one code host, each connection has its own Source card and repository catalog, and a request can span repositories of both.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

A Gerrit connection reduces what a worker's environment holds: the host makes every Gerrit call and push, and workers get no Gerrit credential, no Gerrit CLI and no git credential for the Gerrit server. That is a guardrail, not a process boundary: workers still run as the same OS user and can read the netrc credential file by path if they try. Gerrit's ACLs and a dedicated OS account are the real limits.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- For GitHub: GitHub CLI (`gh`) 2.48 or later. For GitLab: a recent GitLab CLI (`glab`), one that has `glab auth git-credential` and `glab api --paginate --output ndjson`; 1.40 or later is safe. Source CLI fields must point to `gh`, `glab` or `lark-cli` wrappers; the host relies on their subcommands and output formats. For Gerrit, no CLI is needed: dsh-superagent calls Gerrit's REST API and runs its own git with an HTTPS credential from a netrc file.
- The code host: a repository on github.com, a project on a GitLab instance served at `https://host[:port]`, or a project on a Gerrit instance served at `https://host[:port]` (see [GitLab deployments](#gitlab-deployments), [Gerrit deployments](#gerrit-deployments) and [Multiple code hosts](#multiple-code-hosts)). GitHub Enterprise Server, and GitLab or Gerrit served under a path such as `https://host/gitlab`, are not supported. GitHub needs no configuration beyond the CLI; GitLab needs each server's address, project and glab. Gerrit needs its address, the primary project, and a netrc credential file readable only by its owner; an optional CA file covers a private CA. Gerrit is HTTPS only; SSH remotes, `.gitreview` and custom push scripts are not used.
- To create a checkout per Ticket on GitHub or GitLab, keep a local clone from which the prepare command can add worktrees, and one clone for each companion repository. Install `git-lfs` if such a repository uses Git LFS. A Gerrit workspace needs no clone: the host keeps a bare mirror of each Gerrit project under `<stateDir>/gerrit-mirrors` and clones Ticket directories from it. Git LFS objects and submodules are not fetched into that mirror.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot
- For Feishu Project: `meegle` (tested with 1.0.27) and your own Feishu Project account

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Agent GitLab account

On GitLab, the agent is an account of its own on the operator's own GitLab instance; `https://gitlab.example.com` stands for its address below. There are three ways to get one, in this order of preference:

- **A user for the agent,** as in the steps below. Creating a user needs an administrator of the instance.
- **A project or group access token,** as in [Project or group access token](#project-or-group-access-token) below. Creating one needs the Maintainer role on the project (Owner on the group), and no administrator.
- **Neither:** the agent works under your own account, as in [Personal access token mode](#personal-access-token-mode-gitlab).

The first two are `dedicated` identity, the GitLab Source's default; the third is `personal`.

1. Create a GitLab user for the agent, and add it to the project as Developer or higher. The agent pushes its branches and opens merge requests, so Reporter is not enough.
2. As that user, create a personal access token with the scopes `api`, `read_repository` and `write_repository`, and an expiry date you will remember to renew.
3. Give it a glab that uses only its own configuration:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/glab-agent <<'EOF'
   #!/bin/sh
   export GLAB_CONFIG_DIR="$HOME/.config/glab-agent"
   exec glab "$@"
   EOF
   chmod +x ~/.local/bin/glab-agent
   glab-agent auth login --hostname gitlab.example.com --stdin < token.txt && rm token.txt
   glab-agent auth status --hostname gitlab.example.com
   ```

   For an address with a port, pass `--hostname gitlab.example.com:8443`. The last command names the account it is signed in as. dsh-superagent reads it with `glab-agent api --hostname gitlab.example.com user`.

   By default glab keeps the token in the operating system's keyring when one is available. glab keys keyring entries by host and does not separate them by `GLAB_CONFIG_DIR`, so a token the operator's own glab keeps there for the same host would collide with the agent's. Add `--insecure-storage` to the login when the operator's own glab uses the same host, or when the keyring is not available to the service, for example in a tmux session started over SSH on Linux: the token is then kept in plain text in `~/.config/glab-agent/config.yml`, which glab writes readable only by the operator's user. Prefer the keyring when neither applies.

### Project or group access token

A project access token comes with a bot user of its own, which GitLab creates with the token: the agent acts as that bot user. It needs no administrator, and its notes, merge requests and commits appear under the token's name, not yours.

1. In the project, open **Settings → Access tokens** and add a token. Give it a name people will recognize, such as `superagent`; it becomes the bot user's display name. Choose the role **Developer**, the scopes `api`, `read_repository` and `write_repository`, and an expiry date you will remember to renew; many GitLab instances require one. A group access token, under the group's **Settings → Access tokens**, works the same way for every project of the group.
2. Sign a glab wrapper in with it, as in step 3 above, then read the bot user's username, which GitLab chose when it created the token:

   ```sh
   glab-agent auth login --hostname gitlab.example.com --stdin < token.txt && rm token.txt
   glab-agent api --hostname gitlab.example.com user
   ```

   The `username` looks like `project_12_bot_<hash>`, and `bot` is `true`.
3. On the GitLab Source, leave **Identity** at `dedicated` and set **glab** to the wrapper. Put the people who may ask for work, not the bot, on the GitLab allowed list.

**Using it.** People address the agent by mentioning the bot user. Its username is long, so type `@` and the token's name, and pick the bot from GitLab's suggestions.

**Limits.** A project access token works only in its own project, so the agent cannot read other projects, for example to follow a linked Issue elsewhere or to work in a companion repository; use a group access token or an agent user added to each project instead. Setup reads the token's expiry date, and the panel warns before it expires; to renew it, rotate the token in **Settings → Access tokens**, sign the wrapper in again with the new token, and check setup again. GitLab deletes the bot user when its token is revoked or, on some versions, when it expires; a new token then has a new bot user, which the people who mention the agent need to learn.

### Personal access token mode (GitLab)

Use this mode only when the project cannot have an account of the agent's own: creating a user needs an administrator, and a project or group access token needs the Maintainer role. In personal mode the agent works under the operator's own GitLab account. Set **Identity** to `personal` on the GitLab Source; the default, `dedicated`, keeps the account above.

1. As yourself, create two legacy personal access tokens, each with an expiry date about 90 days ahead:
   - `superagent-host` with the scope `api`. Only dsh-superagent itself uses it: polling, and every note, merge request and discussion change the agent makes.
   - `superagent-worker` with exactly `read_api` and `write_repository` (`read_repository` and `read_user` are allowed too). Workers use it: they read the API and push branches, and GitLab refuses their API writes, so everything they post goes through dsh-superagent's tools.
2. Give each token a glab with its own configuration, as in step 3 above:

   ```sh
   for name in glab-agent glab-agent-worker; do
     printf '#!/bin/sh\nexport GLAB_CONFIG_DIR="$HOME/.config/%s"\nexec glab "$@"\n' "$name" > ~/.local/bin/$name
     chmod +x ~/.local/bin/$name
   done
   glab-agent auth login --hostname gitlab.example.com --stdin < host-token.txt && rm host-token.txt
   glab-agent-worker auth login --hostname gitlab.example.com --stdin < worker-token.txt && rm worker-token.txt
   ```

   The keyring note above applies to both, and more so here: your own glab, `glab-agent` and `glab-agent-worker` all sign in to the same host, so add `--insecure-storage` to both logins unless your own glab keeps its token in a file.
3. On the GitLab Source, set **Identity** to `personal`, **glab** to `/home/me/.local/bin/glab-agent`, **Worker glab** to `/home/me/.local/bin/glab-agent-worker`, and **Trigger** to the word that addresses an agent (`agent` by default). Put your own username on the GitLab allowed list.

Setup checks that both glabs are signed in to the same account, that the host token has `api`, and that the worker token has `read_api` and `write_repository` and nothing broader. It reads both tokens' expiry dates; the panel warns before they expire. GitLab before 15.5 cannot report a token, so setup then skips these checks and says so. The worker glab is required: personal mode has no single-token form, because a worker posting with the host token would write notes the agent cannot tell from yours.

**Using it.** A line that starts with the trigger word and a colon (`agent:` by default) addresses the agents it names: with no leading mention it addresses the commenter's own agent, and with leading mentions it addresses those people's agents. So `agent: fix the spacing` written by you reaches your agent, and `@<your username> agent: fix the spacing` written by anyone else reaches it too; a colleague's bare `agent:` is for the colleague's own agent and is not a Trigger here. `@<your username>` alone addresses you, not the agent. Everything the host writes on GitLab starts with a bold `**[superagent]**` first line, then the text, then a footer naming you and saying how to address your agent; the Chinese footer is `—— 由 DSH superagent 代 <username> 发出。👉 找 <username> 的 agent 请写 \`@<username> agent:\`；直接 @<username> 是找本人。`, and the English one reads `— Posted by DSH superagent on behalf of <username>. 👉 To reach <username>'s agent, write \`@<username> agent:\`; mentioning @<username> reaches the person.` The footer follows the request's language and names the account without mentioning it. Notes, replies, merge request descriptions and acknowledgement notes (when an acknowledgement cannot be a 👀 reaction) carry the prefix and footer above the hidden marker by which dsh-superagent recognizes its own notes; 👀 and ✅ reactions carry no text, and `dedicated` is unchanged. Commit messages never carry the prefix or footer.

**Ordinary comments.** Beyond review decisions on a merge request the agent opened itself, the GitLab Source receives notes that address the agent and, in new settings, other notes and diff comments too: **Receive comments in the project** (`observeComments`) is on by default. Under `personal`, a trigger line that names nobody is the commenter's own agent, so a colleague's bare `agent:` is not an addressed request; a trigger line aimed at another agent is skipped even while every comment is received. To have your agent handle a review comment from another account, write `@<your username> agent:` (or have the reviewer on the allowed list and write an ordinary review comment). The admission table's `comments` row decides which remaining notes become candidates: an unlisted sender who addresses the agent defaults to `inferred`, an unlisted sender who does not defaults to `ignore`, and a listed sender's unaddressed note defaults to `inferred`. A note that only mentions `@<your username>` stays yours: it is skipped unless the agent has already written in that discussion. **Receive new Issues** and **Receive new merge requests** stay off until switched on; when on, they receive items that do not mention the agent, and a new item that only mentions you is skipped. A new Issue or merge request description follows the same trigger-line rule: its author's own `agent:` addresses the author's agent, `@<your username> agent:` addresses yours, and a description that addresses another agent is skipped. A candidate from an ordinary note is judged only against the enabled rules that apply to GitLab; **Review fixes** and **Design questions** are on by default, and new settings default to `auto` accept mode, so switch to `observe` if you want the recorded Decisions reviewed before the agent acts. Receiving every comment can deliver many notes; switch **Receive comments in the project** off to receive only notes that address the agent.

**Limits.**

- The host token reaches every project you can reach; only dsh-superagent's own process holds it. The worker token can read every project you can read.
- The prefix and footer are an outbound signature, not an address: a person who quotes them writes as themselves, and a message that only mentions your username reaches you, not the agent.
- `write_repository` accepts git push options, which can change a merge request's title, description, labels and auto-merge. Workers are told not to use them, and dsh-superagent turns auto-merge back off when a push enabled it.
- GitLab's audit log, push events and pipelines show you, and pipelines run with your role. If you are a Maintainer, the panel warns: protect the default branch so that nobody pushes to it directly.
- GitLab does not notify you of your own actions, so you get no notification of the agent's notes; follow its progress in the panel or Feishu. Each discussion the agent posts in makes you a participant, so you get notified of later replies there, and a person the agent mentions sees the mention as yours.
- GitLab CE has no approval rules, so nothing stops you from approving and merging the agent's merge requests yourself: agree in the team that someone else approves them.
- Workers' git runs a pre-push guard from `<stateDir>/worker-hooks`, which refuses tags, deleting remote branches and pushing to the remote's default branch. It is a guardrail, not a boundary: a repository whose own configuration sets `core.hooksPath`, or `git push --no-verify`, skips it.

**Rotation.** Before a token expires, create a new one with the same scopes, sign the matching glab in again with it, and check setup again from the panel.

### Agent Gerrit account

On Gerrit the agent works as the account named by a netrc credential file. The preferred identity is **`dedicated`**: a service account of the agent's own. A **`personal`** deployment, where the agent uses your own account, is described in the next section.

The host uses this account for every Gerrit read and write: setup's project reads, polling, change reads, the mirror fetch, uploads, replies, resolutions, reviewer and attention requests. Workers never receive the credential and never run a Gerrit CLI.

1. **Create the service account and a dedicated group.** As a Gerrit administrator, create a user for the agent, with a username and an email. Create a group for it, such as `dsh-superagent`, and add the user to it. Put it in Gerrit's built-in **Service Users** group too; the name must be exactly `Service Users` (create it if the instance lacks it; before Gerrit 3.3 it was `Non-Interactive Users`). Setup reports the account as a service user only when `/a/accounts/self/detail` carries the `SERVICE_USER` tag or one of its groups is named `Service Users`, and the panel's Gerrit facts warn when a `dedicated` account is not one. Membership matters beyond the warning: Gerrit never adds a Service User to a change's attention set, and treats its replies as a bot's, which is what the agent needs; Service Users also get the batch thread pool.
2. **Give the account only the ACLs it needs.** Setup reads the account and each project and resolves each default branch, but reading and pushing are governed by the instance's ACLs; setup does not verify them beyond project readability. In a stock Gerrit instance (3.10 and 3.13), `All-Projects` grants `Registered Users` — every signed-in account, including a service account — `Push`, `Add Patch Set` and `Push Merge` on `refs/for/*`, plus `Code-Review -1..+1` and `Forge Author` on `refs/heads/*`, and `Read` on `refs/heads/*` to `Anonymous Users`. A service account can therefore upload to, and add patch sets to changes in, every project it can read unless project ACLs narrow that. Recommended:
   - Grant the agent's group `Read` and `Push` on `refs/for/*` for the projects it works on. Do not grant `Submit`, `label-Code-Review` or any other label vote, direct branch writes (`refs/heads/*`: `push`, `create`, `delete`), `refs/meta/config`, tags or `refs/notes/*`. `Push Merge` and `Forge Author` are not needed: the host uploads one non-merge commit authored with the account's own email.
   - **Recommended deny list** for the agent's group: label votes (`label-*`), `Submit`, direct branch writes (`push`, `create`, `delete` on `refs/heads/*`), `refs/meta/config`, `refs/tags/*` and `refs/notes/*`. On projects the agent must not touch, set `Read` to `DENY` for the group (a per-project `Read` DENY hides a project that stock `All-Projects` opens to `Anonymous Users`) and block `push`, `addPatchSet` and `pushMerge` on `refs/for/*`. Remember that `BLOCK` rules are evaluated from the parent project down and a child project cannot re-allow a blocked permission: block at a parent that does not include the target projects, or deny in each project outside scope.
   - Check the account's effective access in Gerrit's Access tab (or with `GetAccess`) rather than assuming a project ACL overrides inherited `All-Projects` rules. Project owners can mark a permission `exclusive` to limit it to chosen groups, and can make `addPatchSet` exclusive so that only change owners or chosen groups add patch sets to existing changes.
3. **Create the credential.** In the account's **Settings → HTTP Credentials**, create an HTTP password (the form Gerrit 3.10 and earlier use; on 3.13 and later it is deprecated but still maps to a legacy token) or, on Gerrit 3.13 and later, generate an auth token. Gerrit shows the secret once; an auth token can have a lifetime (unlimited by default), so note its expiry for rotation. Both are opaque secrets used as the netrc password; a 3.13 auth token has no scopes and carries the account's whole access, so it cannot be narrowed and relies on the ACLs above. Write the netrc file as the operator, readable only by its owner:

   ```sh
   install -m 600 /dev/null ~/.config/dsh-superagent/gerrit.netrc
   ```

   and put one line in it: `machine gerrit.example.com login <username> password <http-password-or-auth-token>`. The file must be an absolute path to a regular, non-symlink file with no group or other permissions (0600). dsh-superagent re-reads it on every request, so a rotated password or token takes effect without a restart; the secret never enters the database, logs, worker environment or prompts, and the host redacts it from error messages.
4. **A private CA, if any.** When `https://...` uses a certificate signed by a private CA, put the CA's PEM file on the host at an absolute path and set **CA certificate file** on the Gerrit card. The host uses it for REST calls and for the git mirror and upload; without it, TLS verification fails.
5. **Set the Source.** On the Gerrit card set the address, primary project, credential file and identity `dedicated`, then save. Setup reads the account, the primary project and each companion project, and resolves each default branch from `GET /projects/<project>/HEAD` (`refs/heads/<branch>`), falling back to `master` when HEAD cannot be read; a HEAD that names a non-branch ref fails with `gerritHeadUnknown`. Companion projects are checked and get their own default branches.

**Verification limits.** Setup reads `/a/accounts/self/detail` first and falls back to `/a/accounts/self/username`, `/a/accounts/self/emails`, `/a/accounts/self/groups` and an account query when an endpoint is unavailable; some instances answer 404 on `/a/accounts/self`, so setup does not rely on it. It checks that the account resolves, that each project is readable and that HEAD resolves. It does not test a push to `refs/for/*`, read access to every ref or the full ACL. A refused upload or comment names the ACL problem at the first write.

### Personal Gerrit identity

Use `personal` only when the instance cannot have a service account or the team accepts that the agent acts with your own Gerrit account. Set **Identity** to `personal` and the **Trigger** word (`agent` by default).

1. Create an HTTP password or, on Gerrit 3.13 and later, an auth token for your own Gerrit account, and write the netrc file at mode 0600 as above. Gerrit shows it once; note any token lifetime for rotation.
2. Set the address, project, credential file, identity `personal` and trigger word on the Gerrit card. Setup refuses `personal` when the account is in the Service Users group (`gerritPersonalServiceUser`); setup warns when `personal` is in use and lists the identity in the panel's account facts.

**Using it.** A line that starts with the trigger word and a colon (`agent:` by default), after any mentions, addresses the agents it names: with no leading mention it addresses the commenter's own agent, and with leading mentions it addresses those people's agents. On Gerrit those mentions may be written `@<username>`, `@<email>` or `<GERRIT_ACCOUNT_<id>>`. So `agent: fix the spacing` written by you reaches your agent, and `@<your username> agent: fix the spacing` written by anyone else reaches it too; a colleague's bare `agent:` is for the colleague's own agent and is not a Trigger here, and a trigger line aimed at another agent is skipped. `@<your username>` alone addresses you, not the agent. Ordinary comments, even on the agent's own change, are received by default too: the Gerrit Source's **Receive ordinary comments and change messages** switch (`observeComments`) is on in new settings, so they can become candidates or follow-ups. A comment that only mentions `@<your username>` stays yours and is skipped unless the agent has already joined the change (a host-tagged write or a subscribed Ticket). Everything the host posts as a comment on a change starts with a bold `**[superagent]**` first line, then the text, then its footer (`—— 由 DSH superagent 代 <username> 发出。👉 找 <username> 的 agent 请写 \`@<username> agent:\`；直接 @<username> 是找本人。`, or its English version). Because Gerrit has no hidden marker that survives every view, the host tags each review with `dsh-superagent:<id>` instead; Gerrit returns the tag on the change message and inline comments, and a message of the account without a tag is treated as yours. Commit messages and change descriptions never carry the prefix or footer.

**Limits — a guardrail, not a boundary.** The account's whole permissions are the agent's permissions: ACLs decide what it may read, vote, submit, push and administer. Setup checks that the credential authenticates and that the projects are readable; it cannot verify every ACL, whether your account is a Maintainer, or whether it may push to `refs/for/*`. Workers run as your OS user and can read the netrc file, so a worker that tries can act outside the host's tools; the host's own calls never vote, submit or abandon, but your account may be able to. Gerrit does not notify you of your own actions, so you receive no email for comments the agent writes as you; the change page, the panel and project watchers show them. Because the agent writes under your account, the prefix and footer are the only visible sign that a comment is the agent's, and a person quoting them writes as themselves.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version. Receiving every message in a chat (**全部消息**), whether the chat is listed under **接收的群** or comes through **其他群**, also needs the app's permission to read all messages in groups.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

### Feishu Project (optional)

The Feishu Project Source (Meego) reads work items and their comments from Feishu Project. Feishu Project has no bot account and no token with narrower permissions, so the agent works under your own account, through the `meegle` CLI. This is the same situation as GitLab and Gerrit `personal` identity, and it uses the same `[superagent]` opening line, footer and `agent:` trigger; its footer highlights the trigger word in colour and needs no account mention. Unlike GitLab and Gerrit `personal`, a trigger line here addresses the deployment's agent directly, whatever account writes it or is mentioned.

It receives:

- **New work items** that enter what you watch: the views you name by link and, when **我的待办** is on, your to-do items in the chosen spaces. A work item counts once, the first time it appears. Items already there when you add a view are not new. Items you created yourself are skipped; ask about them with a comment.
- **Comments** on watched work items and on work items a Ticket follows. Only a comment can address the agent: a line that starts with the trigger word and a colon, `agent: 看看` for example, optionally after mentions or `回复@…`. Quotes and code do not count. A line like that in a work item's description does not count either, because anyone can edit the description.

1. Install `meegle` (`npm install -g @lark-project/meegle`) and give dsh-superagent a profile of its own, apart from the one you use yourself:

   ```sh
   meegle config profile create superagent
   meegle --profile superagent auth login --host <host>
   meegle --profile superagent auth status --format json
   ```

   `<host>` is your company's Feishu Project site, such as `project.example.com`. The login opens a browser; add `--device-code` on a machine without one. Do not run `meegle config profile use`: it changes the profile your own `meegle` uses. `meegle` sends failure diagnostics to its vendor by default; `meegle telemetry disable` turns them off.
2. Enable the `dsh-superagent-meego` entry, as Machine configuration below says. In **Settings → Sources → 飞书项目**, set the `meegle` command or its absolute path, and the profile, `superagent`. Saving checks the login, reads your name and user_key with `user me`, then restarts dsh-superagent. Then choose the spaces, paste the view links and set the switches; these apply without a restart.
3. Under **Policy → On each Source → 飞书项目**, list the user_keys that may ask for work. `meegle user me` prints yours. Under the default admission cells, an unlisted sender's comment that addresses the agent is an inferred candidate, while an unlisted sender's new work item is ignored unless the `items` row's unlisted-unaddressed cell is set to `inferred`; set the `comments` row's unlisted-addressed cell to `ignore` to require the list.

Workers get a `meegle` too, in `<stateDir>/worker-bin`. It runs your `meegle` under the Source's profile and allows only commands that read: work items, comments, views, workflows, relations, attachments to download, `url decode`, `project search`, users, teams, `inspect` and help. It refuses `--profile` and every other command, saying the command writes. Workers cannot write to Feishu Project yet; they reply through dsh-superagent, which posts the comment.

**Limits.**

- Everything the agent posts is a comment under your name. It starts with `[superagent]` in bold, each character in its own colour, and ends with a line saying that DSH superagent posted it for you and how to address the agent, with the trigger word highlighted, followed by an invisible marker of zero-width characters. Feishu does not notify you of comments your own account posts, so a reply or result starts with a mention of you and puts you on the comment's notify list (`comment add --notify-user-list`), which does; a mention alone shows your name but does not notify you; **评论里 @ 我** (`notify`) sets this to every comment, acknowledgements too (`all`), or none (`none`). After a comment, the agent adds you to the work item's watchers (关注人) unless you are there, so Feishu notifies you of later changes; **评论时把我加为关注人** (`watch`, on by default) turns this off. dsh-superagent also records each comment it posts, and tells its own comments from yours by that record or the marker.
- Feishu Project does not mark comments of automations, so every comment counts as a person's.
- There is no push: the Source polls, every minute by default. Each round reads the comments of at most 40 work items by default (`maxItems`); when more are watched, they take turns, so a comment can wait up to ⌈watched items / 40⌉ rounds. Work items with a live Ticket are read every round. The `meego` health entry says how many rounds a full turn takes.
- A comment that does not address the agent reaches it only on a work item with a live Ticket.
- The worker's `meegle` prevents mistakes, not intent. Workers run as your OS user and can read the keychain, so a worker that tries can write with your account.
- How long a login lasts is not known yet. `meegle` refreshes the access token itself; once it cannot, its commands fail, and you sign the profile in again with the command of step 1.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.2
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there, and for Feishu Project the `dsh-superagent-meego` entry. The `webserver` entry sets the panel's port.

The primary code host is `forge`; enable its Source plugin and disable `dsh-superagent-github` when it is not GitHub. A GitLab-primary deployment may also enable `dsh-superagent-gerrit`, which adds a Gerrit connection when the Gerrit Source is enabled and configured. A Gerrit-primary deployment enables `dsh-superagent-gerrit` and disables the GitHub Source; the GitLab Source is not part of a Gerrit-primary deployment. The comments in [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) show the GitLab, Gerrit and GitLab-plus-Gerrit profiles.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration, the Gerrit mirrors in `gerrit-mirrors`, by default the Ticket directories in `work`, and the shared directories of requirement groups in `groups`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |
| `forge` | no | The primary code host: `github` (the default), `gitlab` or `gerrit`. Its Source plugin must be enabled: `dsh-superagent-github`, `dsh-superagent-gitlab` or `dsh-superagent-gerrit`. A GitHub or GitLab deployment that enables and configures the Gerrit Source adds a Gerrit connection beside it. Changing `forge` remounts the plugin |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the primary code host's Source: the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`; on GitLab, the address, the project, the agent's glab and any companion repositories, as [GitLab deployments](#gitlab-deployments) describes; on Gerrit, the address, project, credential file, optional CA, identity, trigger word and companion projects, as [Gerrit deployments](#gerrit-deployments) describes. A GitLab-primary deployment that also works on Gerrit sets the Gerrit Source as well; a Gerrit-primary deployment leaves the GitLab Source off. Requests normally arrive through the agent account's notifications on GitHub. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not, so post a new comment instead. On GitLab and Gerrit the Source polls for changes, addressed comments and, by default, ordinary comments. GitHub, GitLab and Gerrit also have receive switches: comments are on by default in new settings, while the switches for new Issues, pull requests, merge requests and CI are off. They are GitHub's **Receive new Issues in the repository**, **Receive new pull requests in the repository**, **Receive comments in the repository** and **Receive the default branch's CI** (`observeIssues`, `observePulls`, `observeComments`, `observeCi`); GitLab's **Receive new Issues in the project**, **Receive new merge requests in the project**, **Receive comments in the project** and **Receive the default branch's pipeline** (`observeIssues`, `observeMergeRequests`, `observeComments`, `observeCi`); and Gerrit's **Receive ordinary comments and change messages** (`observeComments`). With a switch on, the Source receives the messages it covers, and the admission table decides whether they become candidates. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, whether to receive direct messages, and whether other chats the bot joins receive nothing, mentions only (the default), or every message (with history recovery).
2. **Policy.** The default rules can be edited or removed. In new settings all eight start on: Copy fixes, Visual fixes, Plan changes, API changes, Questions and research, Bug triage, Review fixes and Design questions. Plan changes and API changes let people outside the allowed list bring a changed plan or interface to the agent; Questions and research is an **Answer only** rule that lets people outside the allowed list who address the agent get a question about the project researched and answered; Bug triage is marked **Match is the request** and has each new bug that enters a watched scope, such as a Feishu Project view, investigated and answered on the bug without anyone asking, when the admission table admits the item (its creator is on the allowed list, or the row's unlisted-unaddressed cell is set to `inferred`); Review fixes (`review-fix`, a change rule) and Design questions (`design-question`, an **Answer only** rule) apply to GitHub, GitLab and Gerrit Sources and let a code-review comment that asks for a small settled fix, or a concrete design question in a review discussion, become proactive work when the Source receives it as a candidate. New settings start in `auto` accept mode, so a matching proactive candidate is accepted; switch to `observe` to record what would be accepted without doing it. Each rule's **Applies to Sources** checkboxes limit the rule to the Source kinds chosen; with none chosen it applies to every Source. **Default rules** adds missing default rules and resets changed ones, comparing name, kind, match-is-the-request, instruction and applicable Sources, and keeps whether each rule is on. Under **On each Source**, add the GitHub accounts, GitLab usernames or Gerrit usernames, Feishu users and Feishu Project user_keys, who may ask for work; until a list has someone, no request can become a Ticket. A Gerrit service account is never on the list; with **Receive ordinary comments and change messages** (`observeComments`) on (the default in new settings), the Gerrit admission row covers ordinary comments too, and with it off only explicitly addressed comments and change messages. The admission table's default cells make a listed sender's unaddressed message and an unlisted sender's message that addresses the agent inferred candidates, and an unlisted sender's unaddressed message is ignored; see [002 Authorization](002-authorization.md#admission). With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. On GitHub and GitLab, give each Ticket a checkout of the repository from a local clone; on GitHub:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   A Gerrit repository needs no clone and no prepare command: the host keeps a bare mirror under `<stateDir>/gerrit-mirrors` and clones the Ticket directory from it, on a branch named after the Ticket's short name; an optional prepare command still runs for extra setup (in a mixed deployment only the repository's own prepare command, not the global GitLab one), and `$DSH_SUPERAGENT_GERRIT_MIRROR` names the mirror for read-only inspection. To remove the directories of ended Tickets, set a cleanup command and the retention days, seven by default. Which command applies depends on the repository's kind: a GitHub or GitLab workspace is a worktree of a local clone, so its cleanup is typically `git -C /home/me/src/widgets worktree remove --force "$DSH_SUPERAGENT_DIR"`; a Gerrit workspace is a plain clone from the host mirror, not a worktree, so its cleanup is typically `rm -rf -- "$DSH_SUPERAGENT_DIR"` (or a command set on that Gerrit repository, since in a mixed deployment a Gerrit repository runs only its own cleanup command, not the global GitLab one). [003 Execution](003-execution.md#cleaning-up-ticket-directories) describes the rules and a prepare command that rebuilds a cleaned GitHub or GitLab directory from its branch; a cleaned Gerrit directory is rebuilt from the mirror at its default branch, so unuploaded commits are lost. With companion repositories, each Ticket runs the prepare and cleanup command for its repository: set a command per companion, or branch on `$DSH_SUPERAGENT_REPO_ID` in the global one, as [Preparing several repositories](#preparing-several-repositories) shows.

   List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the disclosure line of messages on the code host, review bots, the commit author and the auto-merge condition. On Gerrit, say in Delivery requirements that a person reviews and submits or abandons every change and that submission completes the request; do not ask the agent to vote, submit or write the `[superagent]` prefix and footer, which the host owns. In a deployment with GitLab and Gerrit together, keep team sections neutral between the code hosts or state which commands apply to which, since an edited team section reaches workers of both forges as written.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem`, `feishuProblem` and `meegoProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them: `repository`, `agent`, `forge` of the primary connection, `connections` (each active connection's `id`, `forge`, `login`, `repository`, `web` and, for GitLab and Gerrit, `identity`), and `feishu`; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |
| `GET workspaces?filter=<attention, due, failed, orphan or all>` | The Ticket directories: `root`, `scannedAt`, `retentionDays`, `cleanupCommand` (whether the global command or a repository's own cleanup applies to any directory), `counts` per filter, and `items`, each with `name`, `directory`, `exists`, `state` (`active`, `retained`, `due`, `skipped`, `failed`, `cleaned` or `orphan`), `reason`, its last scan's `facts`, its `ticket` and its last `cleanup` |
| `POST workspaces/<name>/clean` with `{"force": false}` | Cleans a directory now: its cleanup record, with `state` `cleaned` or `failed` and the command's `output`. `force: true` also discards uncommitted changes and removes what the command leaves |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `workspaces` | Ticket directory cleanup: an error while a directory's last cleanup failed |
| `github`, `gitlab`, `gerrit`, `feishu`, `meego`, `history` | Source polling, events and history recovery. `gerrit` reports its polling round's updated changes and any failures or changes gone from Gerrit, and reports `notForge` when the deployment has no Gerrit connection; `meego` also names how long the login has left, the work items in scope and how many rounds a full turn of their comments takes |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:gitlab`, `source:gerrit`, `source:feishu`, `source:meego`: `{"enabled": true, "config": {…}}`. GitLab's config has `url`, `project` and `cli`, `identity` (`dedicated` by default, or `personal`), `workerCli` and `trigger` (personal), `repos` as companion repositories `[{"id": "web", "project": "acme/web", "description": "…", "prepare": "…", "cleanup": "…"}]` (the last three optional; at most 10), `pollSeconds` (60 by default) and the switches `observeIssues`, `observeMergeRequests`, `observeComments` and `observeCi` (`observeComments` on by default; the others off). Gerrit's config has `url` (`https://host[:port]`), `project`, `credential` (absolute netrc path), optional `ca`, `identity` (`dedicated` or `personal`), `trigger` (`agent` by default, personal only), `repos` as companion projects in the same shape (at most 10), the switch `observeComments` (on by default), `pollSeconds` (60, from 60 to 3600) and `failuresBeforeError` (3, from 1 to 20). GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi` (`observeComments` on by default; the others off), which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages` (on by default), and `otherChats` as `"none"`, `"mentions"` or `"all"` (`"mentions"` by default; `"all"` receives all messages in other chats the bot has joined). Feishu Project's (`meego`) has `cli` and `profile` (`superagent` by default), `trigger` (`agent` by default), `spaces` as `[{"projectKey": "…"}]`, `views` as `[{"url": "https://project.example.com/…"}]`, the switch `todo` for 我的待办, off by default, `notify` (`replies` by default, or `all` or `none`), which comments mention and notify you, the switch `watch`, on by default, which adds you to the watchers of a work item the agent comments on, and `pollSeconds` (60), `maxItems` (40) and `failuresBeforeError` (3).
- `policy`: `{"rules": [{"id": "review-fix", "name": "Review fixes", "enabled": true, "sources": ["github", "gitlab", "gerrit"], "instruction": "…"}], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. A rule's optional `sources` lists the Source kinds it applies to, such as `github`, `gitlab`, `gerrit`, `feishu` or `meego`; any lowercase Source kind fits the schema. Omitted, it applies to every Source; when given, the list must be non-empty and without repeats. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, by `issues`, `pulls`, `comments` or `ci` for GitHub, by `issues`, `merge_requests`, `comments` or `ci` for GitLab, whose part is `{"allowed": [{"id": "<username>"}], "bots": [{"id": "<username>"}]}`, by `comments` for Gerrit, whose part is `{"allowed": [{"id": "<username>"}]}` with no bots (its unaddressed cells apply only while `observeComments` is on), and by `items` or `comments` for Feishu Project (`meego`), whose part is `{"allowed": [{"id": "<user_key>", "name": "…"}]}` with no bots; an unset cell takes its default (see [002 Authorization](002-authorization.md#admission)): `listedUnaddressed` and `unlistedAddressed` are `inferred`, and `unlistedUnaddressed` is `ignore`.
- `eval`: `mode`, `timeoutSeconds`, `model` and `extraTools`, the profile tools the main Session gets beyond its own. `executor.extraTools` grants Executor Sessions and their subagents more of them. Only the panel may change either list.
- `executor`: `model`, `tiers`, `maxWorkers`, `directory`, `prepare`, `cleanup`, `retentionDays`, `blockedCommands` and `extraTools`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## GitLab deployments

A GitLab deployment works on one or more GitLab servers: the primary server uses the GitLab Source's main fields, and additional servers are added under **Other GitLab servers** and **Repositories on other servers**, as [Additional GitLab servers](#additional-gitlab-servers) describes; [Multiple code hosts](#multiple-code-hosts) describes a GitLab deployment with a Gerrit connection added beside it. With `forge: gitlab` on the `dsh-superagent` entry, the GitLab Source takes the GitHub Source's place: it polls the project's Issues and merge requests and replies on them, and the agent delivers its work as merge requests. The GitHub Source, if it stays enabled, reports *Off: not this deployment's code host* and polls nothing. GitLab has no notifications the agent can read, so the Source reads the Issues and merge requests updated since its last poll, every minute by default, with their discussions. Issues are `#<iid>` and merge requests `!<iid>`; the two are numbered separately. On the same GitLab instance the Source can also take companion repositories, so that one request spans several projects; each repository then gets its own Ticket and review, as [Companion repositories](#companion-repositories) and [Requirement groups](#requirement-groups) describe.

1. **Account.** Create the agent user, its token and its glab wrapper, as in Agent GitLab account above; or a project or group access token, as in Project or group access token; or, without either, your own two tokens as in Personal access token mode.
2. **Profile.** Set `forge: gitlab` on the `dsh-superagent` entry, enable `dsh-superagent-gitlab` (`disabled: false`) and disable `dsh-superagent-github` (`disabled: true`), as the comments in [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) show.
3. **GitLab Source.** In **Settings → Sources → GitLab**, set the primary server's address (`https://gitlab.example.com`, or with a port, without a path or a trailing slash), its project as `group/name` with every subgroup, and the agent's glab, for example `/home/me/.local/bin/glab-agent`. To work in more projects on the primary server, add them under **Other repositories on the primary server** (**Companion repositories**). To connect another GitLab server, add it under **Other GitLab servers** and its other projects under **Repositories on other servers**, as [Additional GitLab servers](#additional-gitlab-servers) describes. Saving checks every configured server's account, project and role and each repository, then restarts dsh-superagent.
4. **Policy.** Under **On each Source → GitLab**, list the GitLab usernames that may ask for work, and the bots whose messages may become candidates. GitLab's bots are bot users, such as the users of project and group access tokens; a CI or review bot that runs under an ordinary user counts as a person unless it is on the bot list. A GitLab bot entry may use `*` for any run of characters, such as `project_12_bot_*` for every bot user a project's access tokens create; it needs at least one letter or digit, so `*` alone is refused. The match covers the whole username and ignores case, and an exact entry wins over a pattern. By default the Source receives notes that address the agent, review decisions on the agent's own merge requests, and ordinary comments: **Receive comments in the project** is on in new settings, while **Receive new Issues** and **Receive new merge requests** stay off until wanted. Under `personal`, a trigger line addresses the agents it names: no mention means the commenter's own agent, and leading @mentions mean those people's agents, so another account reaches your agent with `@<your username> agent:`; a trigger line for another agent is skipped even while every comment is received. To have ordinary code-review comments become candidates, set the `comments` row's unaddressed cells as the team wants (an unlisted sender who addresses the agent defaults to `inferred`, an unlisted sender who does not defaults to `ignore`, and a listed sender's unaddressed note defaults to `inferred`); **Review fixes** and **Design questions** are on by default, and new settings default to `auto` accept mode, so switch to `observe` at first if you want to review the recorded Decisions before the agent acts. A note that only mentions your account is meant for you: it is skipped unless the agent has already written in that discussion, and a new Issue or merge request that only mentions you is skipped. The controls are the same in `dedicated` and `personal`; only who wrote a note and whom it addresses differ.
5. **Execution.** Each Ticket's checkout comes from a local clone of the project. The prepare command adds a worktree from the default branch, or from the merge request that started the Ticket:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "$DSH_SUPERAGENT_GITLAB_URL/$DSH_SUPERAGENT_GITLAB_PROJECT.git" "${DSH_SUPERAGENT_GITLAB_MR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   With companion repositories, keep one clone for each and see [Preparing several repositories](#preparing-several-repositories).
6. **Companion repositories.** Optional. Under **Other repositories on the primary server** on the GitLab card, add the other projects on the primary GitLab server as labeled cards; each has a stable id, its project, what it holds, and optional prepare and cleanup commands. Saving checks every repository and restarts dsh-superagent, as for the primary project. Projects on other GitLab servers go under **Repositories on other servers**, not here.

A person asks for work by writing `@<agent username>` (under `personal`, a line that starts with the trigger word and a colon addresses the commenter's own agent, while `@<username> agent:` addresses that person's agent) in a new Issue, a merge request description or a note, including a note on a diff. A note is answered in its own discussion: a reply to a standard comment makes GitLab turn that comment into a thread, which someone resolves once it is settled, as with diff notes. The agent acknowledges a request with an 👀 reaction on the note, or on the new Issue or merge request, instead of a note. When the worker reports a ready result, the host replaces its own 👀 reactions on the Ticket's acknowledged notes and descriptions with ✅ (`white_check_mark`); a requirement group waits until every member Ticket has reported ready or finished. ✅ means the agent's part is done and ready for review, not that the merge request has merged: waiting, blocked and failed work keeps 👀, and dropped or stopped work is left as it was. A merge request the agent opens from its project, on a branch whose last path segment is the Ticket's short name, binds to the Ticket, as does the merge request that started it; its notes, approvals, requests for changes and pipeline changes then reach the worker. The Ticket ends when the merge request merges or closes.

Auto-merge uses `glab mr merge <iid> --auto-merge --sha <sha>` of the account that the Delivery requirements name, never the agent's: GitLab merges once the pipeline succeeds, and only if the source branch's head is still `<sha>`. Withdrawing it cancels *merge when pipeline succeeds* through the API.

### Companion repositories

The primary project is still `project`. Companion repositories are other projects on the same GitLab instance, under the same agent account, edited as labeled cards on the GitLab card: each card shows a field name and a short hint under every field, gives long text and commands a full-width multi-line box, and keeps a saved repository id read-only. The fields are:

| Column | Meaning |
| --- | --- |
| Repository id | A stable id for cards, environment variables, Thread keys and read resources: lowercase letters, digits and `-`, starting with a letter, at most 32 characters. At most 10 companions. `main`, `ci`, `issues`, `merge_requests` and `commits` are reserved: `main` names the primary repository, `ci` a default-branch pipeline Thread, and the last three begin `gitlab/<repoId>/…` resource paths. Ids must be unique |
| Project | `group/name` with every subgroup. It must not repeat the primary project or another companion; GitLab's canonical paths are compared, ignoring case |
| Description | Optional, at most 500 characters. Tells assessments and the main Session what the repository holds, such as "frontend web app" or "protobuf definitions", so they choose which repositories a request spans; put keywords here |
| Prepare command, Cleanup command | Optional. A non-empty command overrides the global Execution command for that repository's Tickets; empty or omitted falls back to the global one. The primary repository has no per-repository override |

Saving the GitLab card runs setup for the primary project and then for each companion: it reads the canonical project path, numeric project id, default branch and the agent's role, and needs the Developer role or higher on each. A reserved or repeated id, a project that repeats another, an unreadable repository or one without push access fails setup, naming the repository, its project where one is known, and the cause; nothing polls until it is fixed. All repositories in `repos` share the primary GitLab server's address and account, so a project access token that reaches only one project cannot cover companions there: use a group access token or add the agent user to each project. Repositories on another GitLab server are listed under **Repositories on other servers** and use that server's own glab and account. Without companion repositories the catalog holds only `main`, and polling, Threads, keys, cards and notices are exactly as before.

A polling round visits every repository: its Issues and merge requests with new notes, its open Tickets' merge requests and pipelines, its subscribed Threads, and its default branch's pipeline when **Receive the default branch's pipeline** is on. Each repository and Thread keeps its own read position and failure; one repository failing does not stop the others, and its cursor stays until a later round reads it. Each repository adds API calls to every round, so raise `pollSeconds` if the instance's rate limit is tight.

### Additional GitLab servers

The GitLab Source can connect several GitLab servers at once, each with its own address, account and glab. This is for teams whose historical projects remain on an older GitLab instance while new work lives on another. The primary server is configured by the GitLab card's main fields. Each additional server is one card under **Other GitLab servers**:

| Column | Meaning |
| --- | --- |
| Server id | Lowercase letters, digits and `-`, starting with a letter, at most 32 characters; read-only once saved. It is both the connection id for this server and the repository id of its primary project. `main`, `ci`, `issues`, `merge_requests`, `commits` and `gitlab` are reserved |
| Server address | `https://host[:port]` without a path or trailing slash. Every server must use a different address |
| Primary project | The server's primary project as `group/name`, with every subgroup. It may repeat a project path on another server: different servers are different projects |
| Description | Optional, at most 500 characters. Tells assessments and the main Session what this server's primary project holds, such as "iOS native app"; put keywords here |
| Agent glab | The glab wrapper signed in to the agent account on this server; it should differ from the primary server's. Personal identity also needs a worker glab |
| Identity, Worker glab, Trigger | The same meanings as on the primary server, chosen for this server's account. The trigger word can differ per server |
| Prepare command, Cleanup command | Optional. Non-empty commands override the global Execution commands for this server's primary project; empty falls back to the global ones. Other repositories on this server set their own under **Repositories on other servers** |

Each additional server has its own glab account and wrapper: repeat the [Agent GitLab account](#agent-gitlab-account) or [Personal access token mode (GitLab)](#personal-access-token-mode-gitlab) steps for the old server's host, with its own `GLAB_CONFIG_DIR` and `--hostname <old host>` login; a project or group access token must be created on that server. In personal mode, that server's **Worker glab** is its own read-only wrapper, and its **Trigger** word may be set separately. Repositories on an additional server other than its primary project are added under **Repositories on other servers**. Each has a repository id, the server id it belongs to (`connection`), a project, an optional description and optional prepare/cleanup commands. Repository ids are unique across the whole deployment and are how cards, Thread keys, read resources, run variables and notices name the repository; a repository on an additional server is always prefixed with its id, such as `legacy!12` for an MR or `legacy#7` for an Issue, and its originals are read as `gitlab/legacy/merge_requests/12`. The additional server's primary project itself uses the server id as its repository id.

An example profile or settings block adds `servers` and `extraRepos` to the `gitlab` Source:

```yaml
gitlab:
  enabled: true
  config:
    url: https://gitlab.example.com
    project: acme/widgets
    cli: /home/me/.local/bin/glab-agent
    servers:
      - id: legacy
        url: https://gitlab.legacy.example.com
        project: legacy/app
        description: Legacy app
        cli: /home/me/.local/bin/glab-agent-legacy
        prepare: git -C /srv/legacy-app worktree add "$DSH_SUPERAGENT_DIR" ...
    extraRepos:
      - id: legacy-web
        connection: legacy
        project: legacy/web
        description: Legacy frontend
```

Setup resolves the primary server first, then each additional server and its repositories in order, and fails at the GitLab card naming the server or repository when any account, project or role check fails; nothing polls until it succeeds. The servers' accounts are independent: each server's glab, identity, trigger, personal worker glab and token expiry are checked separately, and a worker on a repository of another server acts only with that server's account and credentials.

**What is shared and what follows the server.** The GitLab Source's policy is shared by all its servers: the allowed usernames, bot list, admission table, receive switches (`observeIssues`, `observeMergeRequests`, `observeComments`, `observeCi`) and polling settings apply to every connected server. Usernames from both servers can be listed together; if two servers have different people with the same username, one allowed entry admits both. Each repository keeps its own cursors, Threads, Tickets and links. A Ticket's environment names its own server (`DSH_SUPERAGENT_GITLAB_URL`, account, project id and commit email), its worker's `glab` shim selects the server from the repository's `origin` or from a host or URL in the command's arguments, and the git configuration carries credentials and URL rewrites for every configured server. Prepare commands therefore need to clone the repository of the right server, for example with `$DSH_SUPERAGENT_GITLAB_URL/$DSH_SUPERAGENT_GITLAB_PROJECT.git`; keep one clone per repository and see [Preparing several repositories](#preparing-several-repositories). If the repository has active submodules whose URLs point elsewhere, add `--no-recurse-submodules` to the prepare command's `git fetch`; otherwise the fetch may try to reach those submodules as well and fail before the ticket starts. Workers can initialize submodules separately when a build needs them. The pre-push guard applies to the whole worker environment once any connected server uses personal identity.

**Limits.** Each additional server needs its own address; two connections to the same host are refused. A server id is read-only after saving, like a companion repository id, and a saved `extraRepos` entry names its server id, so plan ids before saving. The number of servers and `extraRepos` entries is bounded like companion repositories. A GitLab deployment still has one allowed list and one prompt configuration for all servers; per-server policy or team text is not supported in this version. Adding an additional server is opt-in and changes nothing for a deployment without `servers`.

### Requirement groups

When one request spans several repositories, dsh-superagent creates a requirement group: one Ticket per repository, each with its own branch, directory, worker Session and merge request. A group is created only when the accept names more than one repository; a request for one repository is a single Ticket as before. The first repository is the primary Ticket: it owns the request's source Thread, acknowledges the request once and carries the group's final result. The other Tickets follow the source Thread for context only. On GitLab, the primary Ticket's 👀 acknowledgement reactions change to ✅ only once every member Ticket has reported ready or finished, not when the primary alone is done.

Each Ticket has a role in its repository:

- **Change** (`change`): edit the repository, push the branch and open or bind its merge request. A `change` Ticket reports its own review with `mr_number` and waits for that merge request to merge or close; one that reports `ready` without a review ends as completed, as a single Ticket does, and the GitLab prompts ask it to open or bind its review first.
- **Reference only** (`context`): read the repository for reference and report findings to the team. The host refuses its `gitlab_*` write tools other than `gitlab_reply` on its own repository's Issues and merge requests, refuses a review number on `orchestrator_report`, and ends it as soon as it reports `ready` or `dropped`. It still starts its own worker, so it can read code and take part through `orchestrator_group_message`. Use it for a shared library or protocol repository a request only reads, or a repository that only helps the assessment. The role is not a process boundary: the worker still runs as the operator's OS user and can reach the repository directly.

Which repositories a request spans is decided at assessment or routing time. A request that arrives on GitLab, from an Issue or merge request, a comment or a pipeline, must include that repository and keep it first: if the declared list omits it, the host adds it first as **Reference only**; if it appears later, the host moves it first keeping its declared role. Requests from Feishu or Feishu Project do not belong to a repository; their declared order stands, the first repository is primary, and nothing else is added. Declaring a single repository creates one ordinary Ticket with role **Change**. An answer-only request that spans repositories is a group too; declare each repository **Reference only**.

The group's shared directory is `<stateDir>/groups/<group name>`, and the primary Ticket's short name is the group name. Every worker of the group gets the directory as `DSH_SUPERAGENT_GROUP_DIR`; the host creates it with the group, recreates it before a prepare if it is missing, does not parse it, and never cleans it with Ticket directories. Workers use it to agree on contracts, ports and URLs, and progress. For local end-to-end work, write the chosen ports and URLs to a file there, such as `runtime.json`, instead of assuming fixed ports: the host assigns none. Keep local integration overrides out of the delivery branch and deliver released versions; a local path override from one repository's checkout is not what the consumer should commit.

Each Ticket takes its own worker slot, so a group of N Tickets needs N free slots; the default `maxWorkers` is 5, and the Execution settings can raise or lower it. A group's Tickets still end on their own: when one ends, its still-live peers receive a peer ending event, even while a peer waits for a person, without ending that wait. A shared library and a consumer therefore work as two **Change** Tickets: the library's merge request merges first and ends that Ticket; the consumer's worker is woken, updates the dependency once the version is released, and opens its own merge request. The host neither merges nor releases: people, or the merge CLI that Delivery requirements name, merge and release, and the consumer depends on the released version. The group ends only when every Ticket ended; its outcome is the common outcome, `completed` when every Ticket completed or merged, else `mixed`.

When the group ends, the main Session receives one `group_ended` message listing the group and its Tickets, instead of a `ticket_ended` message per Ticket, and sends the group's one result to the primary Ticket's source conversation; a result is refused while the group is still running. For channels other than GitLab, the host sends one merged notice per Channel when any review merged or closed, with each review linked once and named `MR !12` or `web!34`, for example `MR !12 has merged. web!34 has merged.`; a group's Tickets do not each send their own. A single-repository Ticket keeps its own end notice and `ticket_ended` message. A person resuming an ended Ticket reopens the group.

A person's follow-up on the source Thread is decided by the primary Ticket's worker. To have a peer act, the primary worker messages it with `orchestrator_group_message`; a comment on a peer's own merge request reaches that peer's worker directly. Peer messages and shared files are teammate data, not a person's new request or authorization; workers are told so, and extending the work beyond a Ticket's scope needs a hand-back or a new request.

### Preparing several repositories

Each Ticket runs the prepare and cleanup command for its repository, once. Either give each companion its own **Prepare command** and **Cleanup command** on the GitLab card, or write one global command that branches on the Ticket's repository. A command's variables include:

- `DSH_SUPERAGENT_REPO_ID`: the Ticket's repository, such as `web`; the primary repository is `main`. A single Ticket of the primary repository has no repository variables, so write `${DSH_SUPERAGENT_REPO_ID:-main}`;
- `DSH_SUPERAGENT_REPO_ROLE`, `DSH_SUPERAGENT_REPO_PROJECT`: the Ticket's role and the repository's project path. `DSH_SUPERAGENT_GITLAB_PROJECT` and `DSH_SUPERAGENT_GITLAB_PROJECT_ID` also name the Ticket's repository;
- `DSH_SUPERAGENT_GROUP_NAME`, `DSH_SUPERAGENT_GROUP_DIR`: the group and its shared directory, on a Ticket of a group.

One global prepare command for a two-repository deployment, with a local clone for each repository:

```sh
case "${DSH_SUPERAGENT_REPO_ID:-main}" in
  main) REPO=/home/me/src/app ;;
  web) REPO=/home/me/src/web ;;
  *) echo "No clone for $DSH_SUPERAGENT_REPO_ID" >&2; exit 1 ;;
esac
git -C "$REPO" fetch --no-tags "$DSH_SUPERAGENT_GITLAB_URL/$DSH_SUPERAGENT_GITLAB_PROJECT.git" "${DSH_SUPERAGENT_GITLAB_MR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
git -C "$REPO" worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
```

and the matching cleanup command:

```sh
case "${DSH_SUPERAGENT_REPO_ID:-main}" in
  main) REPO=/home/me/src/app ;;
  web) REPO=/home/me/src/web ;;
  *) exit 1 ;;
esac
git -C "$REPO" worktree remove --force "$DSH_SUPERAGENT_DIR"
```

A directory no Ticket names, such as an orphan, is cleaned with the global cleanup command only. A failed prepare fails only its own Ticket; a retry or a person's message on its Threads runs it again. [003 Execution](003-execution.md#preparing-a-ticket-directory) describes the rules.

### Reviews, files and search across repositories

A Ticket works only in its own repository: its `mr_number` binds a merge request of that repository alone, its CI events come from that repository's pipelines, its `gitlab_*` write tools act on its own repository's Issues, merge requests and discussions, and its branch push goes to that repository's project. The same merge request number or branch name in another repository never binds to it. On a companion repository an agent merge request is named `<repo>!<iid>` in notices and links, such as `web!34`; the primary repository keeps `!<iid>`.

Threads of companion repositories carry the repository id: `gitlab:<repo>:mr:<iid>`, `gitlab:<repo>:issue:<iid>` and `gitlab:<repo>:ci:<branch>`. Primary repository Threads keep `gitlab:mr:<iid>`, `gitlab:issue:<iid>` and `gitlab:ci:<branch>`. The agent's read tools follow the same split: `gitlab/<repoId>/…` reads a companion repository's original records, such as `gitlab/web/merge_requests/12/notes/2` or `gitlab/web/commits/<sha>/pipelines`, while `gitlab/…` reads the primary repository; assessments read files and directories from a chosen repository too.

The panel's search resolves `!12` and `#12` to the primary repository's merge request and Issue. A merge request or Issue page URL is matched by its project path: it resolves to that repository's Thread when the project is in the catalog, and to nothing when it is not. The short companion forms `web!12` and `web#12` are not resolved yet; search for the full URL instead.

## Multiple code hosts

A deployment has one primary code host, set by `forge`, and may add a Gerrit connection beside it. The connections and their support in this version are:

| Combination | Supported | How it is configured |
| --- | --- | --- |
| GitHub only | Yes | `forge: github` (the default), GitHub Source enabled |
| GitLab only | Yes | `forge: gitlab`, GitLab Source enabled, GitHub Source disabled |
| Gerrit only | Yes | `forge: gerrit`, Gerrit Source enabled, GitHub Source disabled |
| GitLab primary + Gerrit connection | Yes | `forge: gitlab`; GitLab and Gerrit Sources enabled; GitHub Source disabled |
| GitHub primary + Gerrit connection | Not a supported combination | The connection layer resolves it like GitLab plus Gerrit, but it is outside this version's supported and tested combinations; use one code host or GitLab plus Gerrit |
| Gerrit primary + GitLab connection | No | A Gerrit-primary deployment does not compose the GitLab Source; it reports `notForge` |
| Several GitLab servers in one deployment | Yes | `forge: gitlab`; the GitLab Source's **Other GitLab servers** and **Repositories on other servers**, with one account and glab per server; see [Additional GitLab servers](#additional-gitlab-servers) |
| Two accounts on the same GitLab server, or two GitHub/Gerrit connections | No | One GitLab account per server, and one connection per GitHub and Gerrit code host. Two GitLab connections to the same address are refused |

A connection is one code host, its Source, its account and its web address; the primary connection is the one `forge` names. Every repository belongs to one connection: the primary repository `main` and its companion repositories belong to the primary connection, each additional GitLab server brings its own primary repository, whose id is the server id, followed by the repositories in `extraRepos` for that server, and the added Gerrit connection brings its own primary repository, whose repository id is `gerrit`, followed by its companion projects. Repository ids are unique across the whole deployment. The GitLab Source can own several GitLab connections, one per server, while GitHub and Gerrit have one connection each.

To run GitLab and Gerrit together:

1. **Accounts.** Configure the GitLab account as in [Agent GitLab account](#agent-gitlab-account) or [Personal access token mode (GitLab)](#personal-access-token-mode-gitlab), and the Gerrit account as in [Agent Gerrit account](#agent-gerrit-account) or [Personal Gerrit identity](#personal-gerrit-identity). The GitLab and Gerrit connections may use different people's accounts, different credential files and different identities; neither account is shared across code hosts.
2. **Profile.** Set `forge: gitlab` on the `dsh-superagent` entry, enable `dsh-superagent-gitlab` and `dsh-superagent-gerrit`, and disable `dsh-superagent-github`, as the comments in [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) show.
3. **Sources.** Save the GitLab card and its companion repositories first, then the Gerrit card with its address, project, credential file, optional CA, identity, trigger and companion projects. Each Source's save runs setup for that connection and restarts dsh-superagent when it succeeds. Once the Gerrit Source is enabled and names any configuration, setup resolves it as an active connection: a Gerrit setup failure stops setup at the Gerrit card and names it there; to run GitLab alone again, disable the Gerrit Source or clear its configuration. See [Gerrit deployments](#gerrit-deployments) for the fields.
4. **Policy.** Under **On each Source**, list the GitLab usernames under GitLab and the Gerrit usernames under Gerrit. Each has its own allowed list, bot list (GitLab) and admission table; neither list admits work on the other code host. Rules are shared by the deployment: a rule's **Applies to Sources** limits it to one code host's Source kind, and with none chosen it assesses candidates from both; an assessment judges only the enabled rules that apply to its candidate's Source.
5. **Execution.** Each GitLab repository keeps its local clone and uses its own prepare/cleanup commands or the global ones; Gerrit repositories need no clone and use the host's mirror. A Gerrit repository of the added connection runs only its own prepare and cleanup commands (or none), not the global GitLab commands. The global command can branch on `$DSH_SUPERAGENT_REPO_ID` among the primary forge's repositories. Gerrit variables are set only for a Gerrit Ticket and GitLab variables only for a GitLab Ticket; a Ticket of the other forge sees empty strings, and the deployment-wide environment carries only the primary forge's values.
6. **Prompts.** The main Session keeps the primary (GitLab) forge's texts, registers the GitLab and Gerrit skills, and gets a generated `## code hosts` section naming both, their review parameters (`mr_number`, `change_number`) and the per-repository rule. Each worker uses its own repository's forge texts and skill; its `orchestrator_report` takes `mr_number` for a GitLab Ticket or `change_number` for a Gerrit one. An unedited team section follows each forge's default; a team section the team edited reaches both forges as written, so write it neutral between code hosts or name which parts apply to which.
7. **Worker environment.** The environment composes both connections: GitLab's `glab` shim, GitLab credentials in the git configuration and, in personal mode, the pre-push guard; Gerrit adds no shim, no git credential and no hooks. Workers get no Gerrit credential. GitLab's `gh` failure shim remains; Gerrit does not add another.

What stays per repository in a mixed deployment:

| Aspect | Follows the Ticket's repository |
| --- | --- |
| Worker prompt and built-in skill | GitLab or Gerrit texts, and `dsh-superagent-gitlab` or `dsh-superagent-gerrit`; team sections: an unedited one follows each forge's default, an edited one is shared as written |
| Write tools | `gitlab_*` for a GitLab Ticket, `gerrit_*` for a Gerrit Ticket; never both in one Session |
| Review | `mr_number` binds a merge request of the GitLab repository; `change_number` binds a Gerrit change; a change binds only as source change or host upload |
| Reads | `gitlab/<repoId>/…` and `gerrit/<repoId>/…` originals; assessments read paths from the chosen repository's forge; the main Session can read originals of both |
| Preparation and cleanup | GitLab repositories use their own prepare and cleanup overrides or the global commands; Gerrit repositories get the host mirror and host-side workspace preparation, and use only their own prepare and cleanup commands (the global commands belong to the primary forge's repositories) |
| Environment variables | Each Source fills its variables only for its own Tickets; `DSH_SUPERAGENT_GITLAB_PROJECT` is empty on a Gerrit Ticket and `DSH_SUPERAGENT_GERRIT_PROJECT` is empty on a GitLab Ticket |
| Review end notices | GitLab's `mrEndNotices` or Gerrit's `changeEndNotices`, sent to the Ticket's other chat channels; the GitLab MR page or Gerrit change page shows its own state |
| Requirement-group topic | A Gerrit change gets the Group's name as its topic; a GitLab merge request uses its branch and merge request as usual |

**Requirement groups across code hosts.** A request may declare repositories of both connections: for example, a protobuf project on Gerrit and a web app on GitLab. The group is created as usual with one Ticket per repository; the source repository (of the GitLab Issue/MR or Gerrit change) is kept first, and a request from Feishu or Feishu Project chooses freely. Each Ticket works only in its own repository and forge: GitLab repositories keep their branches and merge requests as before, and every Gerrit change in the group carries the group's name as its topic. The host does not configure Gerrit's `submitWholeTopic`, and people decide in which order GitLab merge requests and Gerrit changes are merged or submitted. A base or shared library change waits for a person to submit or publish it before a consumer repository relies on it; when a Ticket ends, the peer ending event lets the consumer continue within its own Mandate. The group ends when every Ticket ended, then sends its one result through the primary Ticket's source conversation and one merged notice per chat channel naming each review as its forge names it (`MR !12`, `web!34`, `!56`, `proto!57`), with each change and merge request linked to its page.

**Migrating an existing GitLab companion id `gerrit`.** The added Gerrit connection's primary repository uses the id `gerrit`. A GitLab deployment that already has a companion repository with id `gerrit` must rename that companion before enabling the Gerrit connection: saved companion ids are read-only in the panel, so edit `repos` in the profile's `cordis.patch.yml` or the saved settings block, or remove and re-add the companion card, then save. Otherwise setup refuses the duplicate id (`More than one repository has the id gerrit`). GitLab project paths and Gerrit project names may coincide across the two connections; repository ids keep them apart.

**Limits of a mixed deployment.** There is one prompt configuration and one set of team sections for the deployment; there is no per-forge team section in this version. A request can span code hosts, but there is no atomic cross-forge merge or automatic ordering: people choose the landing order, and the host never merges or submits anything. Rollback is direct: disable or clear the Gerrit Source (or set `forge` back to `gitlab`), save, and the deployment runs with GitLab alone; existing GitLab records and any Gerrit Threads and KV records stay in the database.

## Gerrit deployments

With `forge: gerrit` on the `dsh-superagent` entry, the Gerrit Source takes the GitHub Source's place and the deployment's primary repository is `main`, the configured primary Gerrit project. A GitLab-primary deployment can also enable the Gerrit Source as a second connection; the settings are the same, with the connection's primary repository id `gerrit` instead of `main`, as [Multiple code hosts](#multiple-code-hosts) describes.

The Source receives explicitly addressed human change messages and inline comments on the configured projects, plus the submitted or abandoned state of changes that Tickets follow; in new settings it also receives ordinary human change messages and inline comments, because **Receive ordinary comments and change messages** (`observeComments`) is on. With the switch off, only explicitly addressed messages are received. [Gerrit triggers and reviews](#gerrit-triggers-and-reviews) describes the filters. A deployment works with Gerrit's REST API over HTTPS, with a netrc credential, and with host-side git; no Gerrit CLI and no SSH remote are used. Changes are `!<number>` in the panel and on the primary repository; a companion project's change is `<repo>!<number>`. A change Thread is `gerrit:<number>`, or `gerrit:<repo>:<number>` for a companion project (the added connection's primary repository has id `gerrit`, so its Threads are `gerrit:gerrit:<number>`). The Gerrit card has these fields:

| Field | Meaning |
| --- | --- |
| Gerrit address (`url`) | `https://host[:port]`, without a path or trailing slash; it is the operator's own instance, never preset |
| Project (`project`) | The primary Gerrit project, `group/name` or one segment; the Source polls this project and its changes |
| Companion repositories (`repos`) | Optional other projects on the same Gerrit instance that this deployment works in too, at most 10, edited as labeled cards: id, project, optional description, optional prepare and cleanup commands. Ids use the same lowercase pattern as GitLab's companions; `main`, `gerrit` and `changes` are reserved, ids and projects must be unique within the connection, and a companion's project may not repeat the primary project |
| Credential file (`credential`) | Absolute path to a regular, non-symlink netrc file with no group or other permissions (0600), holding `machine <host> login <username> password <secret>`. The secret is an HTTP password or a Gerrit 3.13 auth token and stays in the file: dsh-superagent reads it per request and never stores, logs, prompts or passes it to workers |
| CA certificate file (`ca`) | Optional absolute path to a PEM certificate for a private CA, used by REST calls and host git |
| Identity (`identity`) | `dedicated` (the default; a service account of the agent's own) or `personal` (your own account; refused for a service user). See [Agent Gerrit account](#agent-gerrit-account) and [Personal Gerrit identity](#personal-gerrit-identity) |
| Trigger (`trigger`) | With `personal`, the word that followed by a colon at a line start addresses an agent (`agent` by default): alone it addresses the commenter's own agent, and after mentions of people it addresses those people's agents; unused with `dedicated` |
| Receive ordinary comments and change messages (`observeComments`) | On by default in new settings. On, ordinary human change messages and inline comments on every configured project become Triggers too: the admission table decides whether they become candidates, and comments on a change a live Ticket follows reach its worker as follow-ups. Off, only messages that address the agent become Triggers. The switch applies from the first polling round after it is on (for a new settings, the Source's first round); earlier comments are not read back. Pure votes and review summaries, label changes, autogenerated and service-user messages, the agent's own writes, and under `personal` comments meant only for the operator (unless the agent has joined the change) still do not become Triggers. It is not a setup field: turning it on or off needs no restart |
| Polling interval (`pollSeconds`) | 60 to 3600 seconds, 60 by default |
| Failed polls before reporting an error (`failuresBeforeError`) | 1 to 20, 3 by default; one failed poll is retried on the next round |

1. **Account.** Create the service account (recommended) with its dedicated group, Service Users membership, ACLs and netrc credential file, as in [Agent Gerrit account](#agent-gerrit-account); or prepare your own account's credential as in [Personal Gerrit identity](#personal-gerrit-identity). For a private CA, place its PEM file on the host.
2. **Profile.** Set `forge: gerrit` on the `dsh-superagent` entry, enable `dsh-superagent-gerrit` (`disabled: false`) and disable `dsh-superagent-github` (`disabled: true`), as the comments in [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) show. Leave `dsh-superagent-gitlab` disabled. In a GitLab-plus-Gerrit deployment, keep `forge: gitlab` and enable both Source plugins instead.
3. **Gerrit Source.** In **Settings → Sources → Gerrit**, set the address, project, credential file, optional CA, identity and trigger word, and any companion projects. Saving those account fields checks the credential file, the account, the primary project and each companion project and their default branches, then restarts dsh-superagent; the polling interval and failure threshold are advanced fields that apply without a restart. **Receive ordinary comments and change messages** (`observeComments`) is on by default in new settings and likewise applies without a restart: switching it on starts ordinary comments from the next polling round, and earlier comments are not read back. The account facts show the identity and warn when a `dedicated` account is not a Service User.
4. **Policy.** Under **On each Source → Gerrit**, list the Gerrit usernames that may ask for work. Its admission table has one row, change messages and inline comments. With **Receive ordinary comments and change messages** (`observeComments`) on (the default in new settings), the row's note reads **全部** (`All`) and all three cells are offered: unaddressed comments follow the two unaddressed cells (an unlisted sender's unaddressed comment defaults to `ignore`; a listed sender's unaddressed comment defaults to `inferred`), and an unlisted sender who addresses the agent defaults to `inferred`. With the switch off, the Source emits only explicitly addressed messages, so the row offers only the unlisted-addressed cell: a listed sender who addresses the agent makes an explicit request, and anyone else who addresses it follows that cell, `inferred` by default. Under `personal`, a trigger line names whose agent it addresses: a bare trigger by another account is that account's own agent and is not received, while naming the account before the trigger addresses your agent; a trigger line aimed at another agent is skipped even while ordinary comments are received. To let ordinary review comments become candidates, set the cells as the team wants; **Review fixes** and **Design questions** are on by default. New settings default to `auto` accept mode; switch to `observe` if you want to review the recorded Decisions first. There is no bot list: service-user, autogenerated and deleted-account messages never become Triggers, and pure votes and review summaries are skipped. Under `personal`, a comment that mentions your account without addressing the agent is meant for you; it is skipped unless the agent has already joined the change. A merged or abandoned change does not resume on an unaddressed comment; such a comment still goes to Eval as an ordinary candidate.
5. **Execution.** No clone or prepare command is required for Gerrit repositories: the host keeps a bare mirror of each project at `<stateDir>/gerrit-mirrors/<repoId>.git`, fetches it with its own credential when preparing a Ticket, and builds a missing Ticket directory from it on a branch named after the Ticket's short name. In a Gerrit-only deployment an optional prepare command (global or per repository) still runs for extra setup and a cleanup command removes Ticket directories as for other forges; in a mixed deployment a Gerrit repository runs only its own prepare and cleanup commands, not the global GitLab ones. `$DSH_SUPERAGENT_GERRIT_MIRROR` names the mirror for read-only inspection. A cleaned Gerrit directory is rebuilt at the default branch, so unuploaded commits are lost; upload before it is cleaned.
6. **Companion projects and groups.** Companion projects are other projects on the same Gerrit instance and account, edited as labeled cards on the Gerrit card. Saving checks every project and restarts dsh-superagent. A request that names several repositories opens a requirement group; every Gerrit change of the group shares the Group's name as its topic. On a single Gerrit instance, `submitWholeTopic` can let a person submit the topic's changes together; the host neither sets nor relies on that option.

### Gerrit triggers and reviews

**Triggers.** An addressed human change message or inline comment becomes a Trigger; in new settings ordinary human change messages and inline comments also do, as **Ordinary comments (`observeComments`)** below describes. Under `personal`, a line that starts with the trigger word and a colon (`agent:` by default), after any mentions, addresses the agents it names: a bare trigger addresses the commenter's own agent, and mentions of people before it address those people's agents; a trigger line aimed at another agent is not received. Under `dedicated`, a mention of the service account's username, one of its emails or `<GERRIT_ACCOUNT_<id>>` does. Quotes and code do not count. A new change or a new patch set by itself is not a Trigger; the Source reads changes updated since its cursor and emits comments within them. A comment addressed to the agent on a change a Ticket follows reaches that Ticket's worker and resumes an ended Ticket that a person did not stop (unless its change was submitted or abandoned; see **Ending**); it is not assessed. A comment addressed to the agent on a change no Ticket follows enters Eval like any other request.

**Ordinary comments (`observeComments`).** **Receive ordinary comments and change messages** is on by default in new settings. With it on, ordinary human change messages and inline comments on every configured project are received too, from the first polling round after it is on (for a new settings, the Source's first round); earlier comments are not read back, and turning the switch off and on again starts again from the new moment. With it off, only messages that address the agent become Triggers. Under `personal`, a trigger line aimed at another agent is skipped even while ordinary comments are on. Ordinary comments become candidates through the `comments` admission row, and ordinary comments on a change a live Ticket follows reach that Ticket's worker as follow-ups. What still never becomes a Trigger: pure votes and review summaries (a change message whose text is only a patch-set line, label votes or a comment count), label changes, autogenerated messages, service-user and deleted-account messages, and the agent's own writes (its account under `dedicated`, its host tag under `personal`). An ordinary change message carrying human text after a review summary is kept with the summary stripped. An ordinary change message that repeats an inline comment of the same review — same author, same normalized text, within a minute and on the same patch set when both name one — is dropped in favour of the inline comment; addressed change messages are kept as before. Under `personal`, a comment that mentions your account (`@<login>`, an email or `<GERRIT_ACCOUNT_<id>>`) without addressing an agent is meant for you: it is skipped unless the agent has already joined the change (a host-tagged write, a write of the agent account, or a subscribed Ticket). Under `dedicated` every human comment is ordinary input. Nothing polls Gerrit CI, checks or tests. [002 Authorization](002-authorization.md#ordinary-comments-on-gerrit) gives the admission and follow-up rules.

**Reviews.** A Gerrit change is the Ticket's review: `orchestrator_report` takes `change_number`, a Ticket card names it like `pr_number` or `mr_number`, and `reviewOf` reads it from the Ticket's change Thread. A Ticket binds at most one change per repository, and a change binds to at most one open Ticket. It binds when it is the Ticket's source change (the change whose addressed comment started the Ticket) and the worker reports its `change_number`, or when it is a change the host uploaded for the Ticket and recorded in `KV.gerrit.upload`; a change created by hand with the same topic or branch, or one uploaded by someone else, is never adopted. A source-change Ticket comments only and refuses `gerrit_upload`; an upload belongs to the Ticket that uploaded it. A change that already ended is validated but not bound; the next poll reports its end. A `context` Ticket binds no change and may only call `gerrit_reply`, on its source change or a change it follows; an answer-only Ticket uploads nothing.

**Ending.** When a person submits the change, the Ticket ends as merged; when a person abandons it, the Ticket ends as closed. The Ticket keeps its Subscription: a later addressed comment can resume it, while an unaddressed comment does not resume a Ticket whose change was submitted or abandoned. With `observeComments` on, that unaddressed comment goes to Eval as an ordinary candidate; it is not delivered to the ended Ticket's worker. The host posts no end notice on the Gerrit change itself (the change page shows the state); it sends one notice to the Ticket's other chat channels, linking the change and naming it `!12` for the primary project or `<repo>!34` for a companion. A group ends when every Ticket ended, merges those notices into one per channel, and sends its one result. A base or shared library change waits for a person to submit or publish it; when the peer Ticket ends, its ending event wakes the consumer Ticket, which continues within its own Mandate against what was submitted or published.

### Host-mediated writes and limits

Workers have no Gerrit credential, no `gerrit` CLI and no git credential for the Gerrit server. They read with `orchestrator_read` (`gerrit/changes/<n>`, its `/messages` and `/comments`, under `gerrit/<repoId>/…` for companions) and the read-only local mirror `$DSH_SUPERAGENT_GERRIT_MIRROR`. Every write goes through the host's `gerrit_*` tools: `gerrit_upload` (the only path for a new change or a new patch set), `gerrit_reply`, `gerrit_resolve`, `gerrit_add_reviewer` and `gerrit_request_attention`. The host's git runs with hooks disabled and only through an ephemeral askpass bound to the netrc file; it passes no push option beyond the topic in the refspec, pushes nothing but `refs/for/<default branch>%topic=<topic>`, and never votes, submits, abandons, restores or merges a change. [003 Execution](003-execution.md#gerrit-writes-through-the-host) describes each tool and the upload checks in detail.

**Limits and operational notes.**

- **Addressing this agent always wakes it, and ordinary comments are received by default.** Pure votes, label changes, new changes or patch sets, autogenerated messages and service-user messages never become Triggers, even when they mention the agent. Under `personal`, a trigger line aimed at another agent is not received at all. With **Receive ordinary comments and change messages** on (the default in new settings), ordinary human comments are received under the rules above; pure votes and review summaries, label changes, system messages and owner-only comments the agent has not joined still are not. With the switch off, only messages that address this agent are Triggers. Nothing polls Gerrit CI, checks or tests: CI results do not wake a worker. To have the agent look at a CI failure, name the account before the trigger (personal) or mention the service account (dedicated). For a review comment, either address the agent or let `observeComments`, the admission table and an enabled rule admit it. A change's submitted or abandoned state is always processed for Tickets that follow it.
- **Ordinary comments and admission.** Receiving ordinary comments is on by default in new settings; it covers every configured project and can deliver many comments. They become candidates when the admission cell allows and the accept mode is `observe` or `auto`, and an assessment accepts one only when a rule that applies to Gerrit matches (an unlisted sender who addresses the agent defaults to `inferred`; an unlisted sender who does not defaults to `ignore`; a listed sender's unaddressed comment defaults to `inferred`). **Review fixes** and **Design questions** are on by default; in `auto` mode (the default in new settings) a matching candidate is accepted, and in `observe` mode the agent records what would be accepted without doing it. An ordinary comment on a change a live Ticket follows still reaches that Ticket's worker without an assessment, as its follow-up. Comments older than the moment the switch took effect are not read.
- **No votes, submissions, abandonments, restores or merges from the host.** Workers never vote; a person reviews, votes and submits or abandons every change. `gerrit_add_reviewer` only adds a reviewer and `gerrit_request_attention` only adds a person to the attention set. There is no auto-merge for Gerrit, and `submitWholeTopic` is the instance's setting, not the host's.
- **Reviewer and attention notifications.** No reviewer is required: `gerrit_upload` adds none, and the host does not notify a reviewer or watcher of its own; with no reviewer, a change waits for whoever watches the project or sees it on the change page, and Gerrit's notification settings decide whether they get email. `gerrit_add_reviewer` adds the person Gerrit names and Gerrit's rules usually put a new reviewer in the attention set; whether they receive email depends on their own Gerrit notification settings and the project's watchers. The host posts comments and resolutions with `notify: OWNER_REVIEWERS`, so Gerrit notifies the change owner and reviewers, never the account that posted. `gerrit_request_attention` requires the person to already be a reviewer, CC, uploader or owner; Gerrit silently ignores anyone else, and also ignores someone already in the attention set, so a successful response does not prove the person was added. Service users are refused by the host and excluded from attention sets by Gerrit. Under `personal`, your own Gerrit account receives no email for its own comments; follow the change page or panel.
- **The mirror is a snapshot, not a live remote.** It is fetched only when a Ticket directory is prepared (missing, as on a first launch or after cleanup), not on every launch and not while a worker runs. A worker's `$DSH_SUPERAGENT_GERRIT_MIRROR` can lag behind Gerrit; read the current change through `orchestrator_read`. A fetch or clone failure fails preparation as a failed prepare command does; a partial directory from a failed clone or checkout is removed, so a retry prepares again.
- **LFS and submodules are not supported.** The mirror fetches branches only; Git LFS objects and submodule contents are not fetched, initialized or uploaded. A repository that needs either cannot be fully built or tested from the mirror.
- **Repository hooks do not run on host upload.** The host pushes with hooks disabled and rewrites the commit with `commit-tree` to add a Change-Id when needed, so local `commit-msg`, `pre-commit` or `pre-push` hooks and custom push scripts do not run. Gerrit's server-side hooks, validators and ACLs still apply and may reject an upload; the worker should run the project's checks itself.
- **One change per Ticket and repository, and only the default branch.** `gerrit_upload` pushes to the repository's default branch (resolved from HEAD at setup), with the Ticket's topic. A source change on another branch can still be followed and commented on, but new changes always target the default branch; there is no target-branch setting. A Ticket that follows a change cannot upload another one, and a Ticket whose source is a Gerrit change comments only on that source change and refuses `gerrit_upload`; work that needs a new change opens another Ticket (for example from a Feishu request).
- **The host never adopts a change by topic or branch.** Topics group changes for people; they do not bind a change to a Ticket. Only the source change and the host's own upload record bind.
- **Credential and token limits.** The netrc file is read per request; rotating the password or token needs no restart. Gerrit 3.13 auth tokens are opaque and have no scopes, so they carry the account's whole access; restrict the account with ACLs. The credential file is re-read and only ever held in memory for a request; it is never in the database, logs, worker environment or prompts, and error messages redact the secret. `personal` identity is a guardrail, not a boundary: workers run as your OS user and can read the file if they try.
- **HTTPS only, no SSH or custom push scripts.** The configured address is `https://host[:port]`; SSH remotes, `.gitreview` and repository push scripts are not used. Only HTTPS paths under `/a/` are called; absolute and traversal paths are refused.
- **Setup's ACL check is limited.** Setup verifies the credential file, the account and each project's readability and default branch; it does not test pushing to `refs/for/*` or read access to every ref. See [Agent Gerrit account](#agent-gerrit-account) for the stock `All-Projects` caveat and a recommended deny list.
- **Scope of the configuration.** One Gerrit connection and account per deployment; a Gerrit-primary deployment has no second GitLab connection, and an added Gerrit connection is composed only into a GitHub- or GitLab-primary deployment (GitLab primary is the supported combination). Re-running setup or changing account fields restarts dsh-superagent; disabling the Gerrit Source returns a GitLab deployment to GitLab alone.

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the code host's repository or project and the agent's push access, writes the worker environment, and checks that git uses only the agent's credentials for the code host. On GitLab it checks the primary server's project and its companion repositories in `repos` in order, then each additional server and its `extraRepos` repositories in order: its id and project rules, its canonical path, numeric project id, default branch and the agent's role, which needs Developer or higher. On Gerrit it checks the credential file and the account, then the primary project and each companion project and their default branches; it does not test a push to `refs/for/*`. On a GitLab deployment with an added Gerrit connection, setup resolves both connections: a Gerrit failure is recorded at the Gerrit card and stops setup until it is fixed or the Gerrit Source is disabled. A Feishu setup failure disables only the Feishu Source, and a Feishu Project setup failure pauses only the Feishu Project Source.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `glab` runs the agent's glab; `lark-cli` runs the bot's CLI; with Feishu Project, `meegle` runs the Source's `meegle` under its profile, for read commands only; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target. A Gerrit-only deployment provides `gh` and `glab` shims that fail and point at the `gerrit_*` tools; a GitLab-plus-Gerrit deployment keeps GitLab's `glab` and its failing `gh`; there is no `gerrit` command.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed. Each active forge contributes its own lines: the git configuration is the union of the active connections', in primary-to-added order.

On a GitLab deployment (or the GitLab connection of a mixed deployment), `glab` runs the agent's glab (in personal mode the worker glab) of the ticket's server with `GITLAB_HOST` set to that server's host; with several GitLab servers, the shim selects the server from a host or URL in the command's arguments, else from the repository's `origin` remote, else the primary server. `gh` fails, saying to use `glab`, so a worker never reaches the operator's own `gh`; and the git configuration selects each server's `glab auth git-credential` as the credential helper of that server's address, rewrites `git@<host>:` and `ssh://git@<host>/` addresses of every configured server to HTTPS, and holds nothing for github.com. `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN`, `CI_JOB_TOKEN` and `GITLAB_HOST` are removed from the agent's environment, so glab uses only the wrapper's login. dsh-superagent's own glab calls pass `--hostname` and turn off glab's update check and prompts. In personal mode the git configuration also sets `core.hooksPath` to `<stateDir>/worker-hooks`, which holds the pre-push guard; each hook there runs the repository's own hook of the same name after it, so hooks such as Git LFS's keep working.

On a Gerrit connection, the worker's environment gains no credential and no git lines: no Gerrit credential helper, URL rewrite or hook. The host keeps the netrc file and uses it only for its own REST calls and host git, through a temporary askpass program. Workers read from the local mirror and write only through the host's `gerrit_*` tools.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. On GitLab, mention the agent's username in a new Issue or note in the project; with a project access token, the bot user's, which GitLab suggests when you type `@` and the token's name; in personal access token mode, start a line with `agent:` instead; another account asks your agent by writing `@<your username> agent: <request>`. On Gerrit, comment on a change with a line that starts with `agent: <request>` under `personal` (another account addresses your agent with `@<your username> agent: <request>`), or mention the service account (`@<username> <request>`, or an email or `<GERRIT_ACCOUNT_<id>>`) under `dedicated`; pure votes and label changes do not wake the agent. For Feishu, mention the bot in a configured chat. For Feishu Project, comment `agent: <request>` on a work item in a watched view. On GitHub, GitLab and Gerrit, ordinary comments are received by default too: the admission table, the accept mode and the enabled rules decide whether one becomes a candidate.

On Gerrit, the agent acknowledges the request in the triggering comment's thread (or on the change), commits on the Ticket's branch and uploads its change through the host; the Ticket shows the change number. A person reviews, votes and submits or abandons the change: submission ends the Ticket as merged and abandonment ends it as closed. After that, only a comment that addresses the agent resumes the Ticket; an unaddressed comment goes to Eval as an ordinary candidate while `observeComments` is on (the default in new settings). The agent never votes, submits or merges. A change that started a Ticket receives no uploads; an uploaded change gets new patch sets from later `gerrit_upload` calls.

With companion repositories, a request that names more than one of them becomes a requirement group: each repository gets its own Ticket in the Execution list, tagged with its repository and role, and the group ends and reports once when all its Tickets ended. On a mixed GitLab-plus-Gerrit deployment, the group may hold GitLab merge requests and Gerrit changes together; every Gerrit change carries the group's name as its topic, and people choose the order in which changes across code hosts land.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

GitHub deployments need no change: `forge` defaults to `github`, and the GitLab and Gerrit plugins are inserted disabled. To move a deployment from GitHub to GitLab, stop it, change `forge` and the plugin toggles as in GitLab deployments, start it and set the GitLab Source; Tickets and Threads from GitHub stay in the database but no longer receive anything. The same applies when moving to Gerrit. A team that overrode a built-in part or a team section on GitHub keeps its text, which names GitHub's commands: rewrite it for the new forge. An overridden built-in part may instead drop its override to follow the new forge's default; the GitLab and Gerrit team defaults are in `prompts/forge/gitlab/team/` and `prompts/forge/gerrit/team/`.

Existing GitLab deployments need no change for companion repositories, several GitLab servers or multi-repo groups: without `repos`, `servers` or `extraRepos`, the catalog holds only `main`, and polling, Threads, keys, cards and notices stay as they were. Adding `servers` and `extraRepos` is opt-in; `servers` is empty by default. The `group_record` table is created when the database opens; the schema version stays 11, so no migration step is needed. Companion repositories, worker groups and their shared directories, and the per-repository prepare and cleanup commands are opt-in settings. A GitLab `personal` deployment's new host-written bodies start with a bold `[superagent]` line and use the newer footer; the hidden marker and the Threads, keys and tool behavior are unchanged.

Adding Gerrit is opt-in. To run GitLab and Gerrit together, keep `forge: gitlab`, enable `dsh-superagent-gerrit` and configure the Gerrit Source as in [Multiple code hosts](#multiple-code-hosts); a GitLab companion repository whose id is `gerrit` must be renamed first, because the added Gerrit connection's primary repository takes that id. To move a deployment to Gerrit only, set `forge: gerrit`, enable `dsh-superagent-gerrit`, disable `dsh-superagent-github`, and configure the Gerrit Source. Existing Tickets, Threads, settings and prompt overrides stay; Gerrit adds its own Threads and `KV.gerrit` records (`gerrit-cursor:`, `gerrit-upload:`, `gerrit-written:`, `gerrit-observe-comments`) and keeps its mirrors under `<stateDir>/gerrit-mirrors`. To roll back, disable or clear the Gerrit Source (or set `forge` back to `gitlab`/`github`) and save; Gerrit data stays in the database for a later re-enable.

Rules are shared by the deployment, and a rule may name the Source kinds it applies to; existing rules have none and keep applying to every Source. New settings start with all eight default rules enabled and apply them to the Sources their `sources` list names (the review rules to GitHub, GitLab and Gerrit). Existing settings keep their own rules; add **Review fixes** (`review-fix`), **Design questions** (`design-question`) and any other missing default rules with **Default rules** in the Policy panel if wanted — a missing rule is added enabled, while resetting an existing rule keeps whether it is on. **Default rules** also resets a default rule whose applicable Sources differ. The built-in admission prompts and the shared, GitLab and Gerrit workflow texts changed to match; overridden parts edited from older defaults show **Default updated**. The schema version stays 11 and no migration step is needed.

New settings also default to `auto` accept mode, `maxWorkers` 5, `observeComments` on for GitHub, GitLab and Gerrit, Feishu `otherChats` `mentions` (**仅 @**), and `inferred` for the admission table's unlisted-addressed cell. An upgrade keeps every value existing settings saved: their rules, accept mode, `maxWorkers`, receive switches, `otherChats` and admission cells stay as they are, so for example an existing Source that has `observeComments` off keeps receiving only messages that address the agent. A value an existing settings never saved takes the new default: an admission cell left unset — for example, the unlisted-addressed cell of a scope whose row was saved without it — now resolves to `inferred`, so an unlisted sender who addresses the agent becomes an inferred candidate, and a Source config saved before `observeComments` or `otherChats` existed reads the new default until a value is saved for it. Change a value in the panel to adopt a new default or set another one.

A Ticket whose review ended merged or closed now resumes only on a human message that addresses the agent. An unaddressed human message there is not delivered to its worker and gets no follow-up strength; it goes to Eval as an ordinary candidate under the admission table. On GitHub and GitLab this changes behavior where a Source receives ordinary comments; on Gerrit only with `observeComments` on, since unaddressed comments otherwise never become Triggers (new settings receive ordinary comments by default, so it applies there unless a receive switch is turned off). Attaching such a message to that Ticket is refused (`reviewClosedUnaddressed`). Tickets ended `completed` or `dropped`, Tickets a person stopped, and live Tickets keep their previous rules. `observeComments` is on in new settings; an existing Source that has it off (including an existing Gerrit Source) receives no ordinary comments until it is turned on, and turning it on starts from that moment without reading older comments.

In a deployment with more than one code host, team sections are shared: an unedited section follows each forge's default, while a section the team edited is read by workers of both forges as written. Review edited sections and any **Default updated** parts after enabling the second code host.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The GitLab Source names no GitLab address.` | Set the primary address, `https://host[:port]` without a path, on the GitLab card |
| `The GitLab Source names no project.` | Set the project, `group/name` with every subgroup, on the GitLab card |
| `The agent glab is not set.` | Set the agent's glab wrapper on the GitLab card |
| `The agent glab was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent glab cannot read its account on …` | Sign the wrapper in with `glab auth login --hostname <host> --stdin`, as in Agent GitLab account; check that the token has not expired or been revoked and has the `api` scope. If the operator's glab is signed in to the same host through the keyring, sign the wrapper in again with `--insecure-storage` |
| `The agent glab did not report a GitLab account on …` | The address is not a GitLab API, or a proxy answers in its place; check the address with `curl <address>/api/v4/version` |
| `@… cannot read … on …` (GitLab) or `The agent glab did not return … on …` | Add the agent user to the project on the named server, check the project's path, including subgroups, and that that server's glab token has the `api` and `read_repository` scopes |
| `@… cannot push to … on …; it needs the Developer role or higher.` | Give the agent user the Developer role or higher on the project or its group on the named server |
| `The companion repository id … is reserved (…); choose another id.` | Change the companion's **Repository id**: `main`, `ci`, `issues`, `merge_requests` and `commits` are reserved |
| `More than one repository has the id …; every repository needs its own id.` | Give each repository and server its own id across the whole deployment; a server id is also its primary repository id |
| `GitLab server … names no GitLab address` / `… names no project` / `… names no agent glab` / `The agent glab for GitLab server … was not found` | Complete that server's **Other GitLab servers** card: address, primary project and agent glab |
| `The GitLab server id … is reserved (…); choose another id.` / `More than one GitLab server has the id …` / `More than one GitLab server uses …` | Give each additional server its own id, address, and an id not in `main`, `ci`, `issues`, `merge_requests`, `commits`, `gitlab` |
| `Repository … names GitLab server …, which is not configured` | Set the repository's **Server** to a server id under **Other GitLab servers**, or move it to the primary server's repositories |
| `… on … is configured more than once (repository …); every repository needs its own project.` | A repository's **Project** repeats the server's primary project or another repository on the same server. The same project path on different servers is allowed; within one server remove or change the repeated project, as paths compare ignoring case |
| `@… cannot read companion repository … (…) on …` or `The agent glab did not return companion repository … (…) on …` | Add the agent user to that project on the named server, check its path including subgroups, and that the server's token has the `api` and `read_repository` scopes; a project access token reaches only its own project |
| `@… cannot push to companion repository … (…) on …; it needs the Developer role or higher.` | Give the agent account the Developer role or higher on that project or its group on the named server |
| `git does not read the https://… credential configuration dsh-superagent writes` | Install git 2.32 or later |
| `@… on … is a bot user, such as a project access token's; personal mode needs your own account.` | That server's glab is signed in with a project or group access token. Set that server's **Identity** to `dedicated` to use it as the agent's account, as in Project or group access token; or sign both glabs for that server in with your own personal access tokens |
| The GitLab card warns that the agent's account is on the allowed list | Under `dedicated`, everything that account writes counts as the agent's and is dropped, so its requests do nothing. If the glab holds your own token, set **Identity** to `personal` and add the worker glab; if the account is the agent's, take it off the allowed list |
| `Personal mode on … needs the worker glab, …` or `The worker glab for … was not found.` | Set the worker glab on that server's card (the primary card or an **Other GitLab servers** entry), as in Personal access token mode |
| `The worker glab cannot read its account on …` | Sign the worker glab in with its own token, `glab-agent-worker auth login --hostname <host> --stdin`; with the keyring, add `--insecure-storage` |
| `The worker glab on … is signed in as @…, not @…` | Sign both glabs for that server in to your own account, each with its own token |
| `The agent glab's token on … has the scopes …` | Sign that server's agent glab in with a token that has `api` |
| `The worker glab's token on … must have exactly read_api and write_repository …` | Create that server's worker token again with only `read_api` and `write_repository`, and sign the worker glab in with it |
| `GitLab on … did not report the token of a glab.` | GitLab answered `personal_access_tokens/self` with an error other than 404; the output says which, often an expired or revoked token |
| `dsh-superagent: push refused: …` (worker) | The pre-push guard of personal mode refused a tag, a deletion or the default branch; a person does those |
| `The Gerrit Source names no Gerrit address.` | Set the address, `https://host[:port]` without a path, on the Gerrit card |
| `The Gerrit Source names no project.` | Set the primary project, `group/name` or one segment, on the Gerrit card |
| `The Gerrit Source names no credential file.` | Set the netrc credential file's absolute path on the Gerrit card |
| `The Gerrit credential file was not found.` | Create the file at the named path, mode 0600, with the `machine <host> login <username> password <secret>` line |
| `The Gerrit credential file must be a regular file, readable only by its owner (0600), with … in netrc format` | The output names the fault: an absolute path, a regular non-symlink file, `chmod 600` (no group/other bits), and a netrc entry for the configured host with a login and password. An HTTP password, or on Gerrit 3.13 and later an auth token, is accepted as the password |
| `Gerrit on … refused the credential (HTTP …); check the username and the HTTP password or auth token.` | The credential does not authenticate: check the username and that the HTTP password or auth token is current and not revoked; create a new one under **Settings → HTTP Credentials** and rewrite the netrc line. Setup and polling read the file again, so no restart is needed for a corrected file; choose **Check again** |
| `Gerrit on … did not report the account for this credential.` | The detail endpoint and its fallbacks returned no account; check that the account is active and that the credential belongs to it. Some instances answer 404 on `/a/accounts/self`; setup already falls back to `/detail`, username, emails, groups and an account query, so this means none of them resolved |
| `@… cannot read Gerrit project …` or `Gerrit did not return project …` | Check the project path (including its group) and grant the account's group `Read` on the project (or on its parent); see [Agent Gerrit account](#agent-gerrit-account) |
| `@… cannot read companion repository … (…)` or `Gerrit did not return companion repository … (…)` | Check the companion project's path and grant the account's group `Read` there; companions are checked in order and the message names the repository and project |
| `The companion repository id … is reserved (…); choose another id.` | Change the companion's **Repository id**: `main`, `gerrit` and `changes` are reserved for a Gerrit connection (on a mixed deployment `gerrit` is the added connection's primary repository) |
| `More than one repository has the id …; every repository needs its own id.` | Give each companion its own id, and check the GitLab and Gerrit connections together: a GitLab companion with id `gerrit` conflicts with the added Gerrit connection. Rename the saved id as [Multiple code hosts](#multiple-code-hosts) describes |
| `… is configured more than once (repository …); every repository needs its own project.` | A companion project repeats the primary project or another companion; project names compare ignoring case |
| `The Gerrit CA file … is not a readable certificate file.` | Point the field at an absolute path to a readable PEM file, or clear it when the server uses a public CA |
| `@… is a Gerrit service user; personal identity needs your own account. Set Identity to dedicated …` | The credential belongs to an account in the Service Users group or with the `SERVICE_USER` tag. Use `dedicated` for that service account, or use your own account's HTTP password/auth token for `personal` |
| `Gerrit did not report the default branch of …; set the default branch or check the project configuration.` | The project's `HEAD` does not point at a `refs/heads/*` branch; fix `HEAD` in Gerrit (or its initial branch) and choose **Check again** |
| `The Gerrit credential file … cannot be read` or `… has no netrc entry for <host> with a login and password` (at runtime) | The file was removed or changed after setup, or the host in the file does not match the configured address; restore the file and permissions, then choose **Check again** |
| A Ticket fails with `Preparing the workspace failed: Could not fetch … from Gerrit into …` | The host could not fetch the project: check the credential, its ACLs, the server's TLS/CA and that the address is reachable from the host; retry the Ticket after fixing |
| `The ticket worktree … is not clean`, `… is on a detached HEAD`, `… is on branch …, upload from the ticket branch`, `The commit's author email … is not an email of the Gerrit account`, `The ticket adds … commits on top of …` (gerrit_upload) | Fix what the message names: commit or remove worktree changes; check out the ticket branch (its short name or a branch ending in `/<name>`); commit as the Gerrit account (or one of its registered emails, or the Delivery requirements author); keep exactly one non-merge commit ahead of the target branch |
| `Commit … has Change-Id …` or `… carries Change-Id …, but this ticket already uploaded change …` (gerrit_upload) | Keep exactly one valid `Change-Id` trailer (`I` plus 40 lowercase hex digits) in the message footer. To update the ticket's recorded change, amend using its recorded Change-Id; to upload a different change, a new Ticket is needed |
| `Change-Id … already belongs to change …` (gerrit_upload) | The commit copies another change's Change-Id. Drop it and let the host add one, or amend the Ticket's own commit |
| `This ticket already follows change …; one change per ticket and repository`, `This ticket's source is change …; a source change receives comments only` or `… is not one of this ticket's Gerrit changes` | A Ticket binds at most one change per repository. A source-change Ticket comments only on its source change (`gerrit_reply`/`gerrit_resolve`), and a Ticket that already follows another change uploads none; work on another change needs its own Ticket (for example started from a Feishu request or from an addressed comment there) |
| `Cannot add … as reviewer: … is a service account; choose a person's Gerrit account` or `Could not add … as reviewer of …` | Choose a person's account, not a Service User or CI account; if Gerrit refused the request, the output names its reason (ACL, unknown account or reviewer eligibility) |
| `Could not add … to the attention set of …` or an attention request that seems to do nothing | Gerrit only accepts a person who is already a reviewer, CC, uploader or owner and not already in the attention set; others are silently ignored. Add the person as reviewer first or check the change's attention set. Service accounts are refused |
| Nothing happens after a Gerrit personal trigger | Under `personal`, a line starting with the trigger word and no mention addresses the commenter's own agent, so another account must name your account before the trigger (`@<username> agent:`), using a username, email or `<GERRIT_ACCOUNT_<id>>` mention; a trigger line aimed at another agent is skipped even while ordinary comments are received, and the account's own trigger line also addresses its agent. A comment that only mentions your account is skipped unless the agent has joined the change. Check the admission cells and enabled rules too |
| Nothing happens after `agent:` or a mention on Gerrit | Check that the author may originate work: a listed sender who addresses the agent makes an explicit request; an unlisted sender who addresses it is an inferred candidate under the default cell, which the default `auto` mode admits (the cell can also be set to explicit, which works in every mode), and the enabled rules that apply to Gerrit decide whether it becomes work. Check that the Gerrit Source is on, processing is not paused, and the `gerrit` health entry is ready. An addressed human comment or change message always wakes the agent: under `personal` the trigger line must be written by the account or name it before the trigger, and a line aimed at another agent is not received; under `dedicated` it must mention the service account's username, email or `<GERRIT_ACCOUNT_<id>>`. Quotes and code do not count. Pure votes, label changes, CI bots, Service Users and autogenerated messages never wake it. A new change or patch set alone does not wake it. Ordinary human comments are received by default too (`observeComments` on); for those, see the next rows |
| Gerrit CI failure or review comment did not wake the agent | Gerrit CI results are never polled; votes, label changes and autogenerated or service-user messages are not Triggers, and unaddressed comments are not Triggers unless **Receive ordinary comments and change messages** is on (it is on by default in new settings). Either name the account before the trigger (personal) or mention the service account (dedicated), or leave the switch on and let the admission table and an enabled rule decide; see the next row. A change's submitted or abandoned state is still processed for Tickets that follow it |
| Nothing happens after an ordinary Gerrit comment | Check that **Receive ordinary comments and change messages** is on (it is on by default in new settings) and the comment is newer than the moment it took effect; that it is human (not a Service User, autogenerated, deleted account or the agent's own write); that it is not a pure vote or review summary; that under `personal` it is not a trigger line aimed at another agent (such a line is not received), and that it does not merely mention your account (such a comment is skipped unless the agent has joined the change through a host write or a subscribed Ticket). Then check the admission table's cells (an unlisted sender who addresses the agent defaults to `inferred`; an unlisted sender who does not defaults to `ignore`; a listed sender's unaddressed comment defaults to `inferred`), the accept mode (new settings default to `auto`; `observe` only records what would be accepted), and that an enabled rule that applies to Gerrit matches (**Review fixes** and **Design questions** are on by default). A new change or patch set alone still does not wake the agent |
| A merged or closed review does not resume on an unaddressed comment, or `Only a message that addresses the agent can resume a ticket whose review merged or closed; accept new work instead` (`reviewClosedUnaddressed`) | Intended: after a pull request, merge request or Gerrit change merges or closes, only a human comment that addresses the agent resumes its Ticket. An unaddressed comment where the Source receives ordinary comments goes to Eval as an ordinary candidate, and attaching it to that Ticket is refused. Accept new work with `orchestrator_route` instead. Tickets that ended `completed` or `dropped` still resume on any human message; a Ticket a person stopped receives nothing |
| `gerrit_add_reviewer` returns success but the reviewer is not on the change | The host adds the reviewer through Gerrit's reviewers endpoint; if Gerrit's response was an error the tool throws with the reason. Check the account identifier and the change page; unknown identifiers may be passed through to Gerrit instead of being resolved |
| The Gerrit card says the account is not a service user | Under `dedicated`, everything the account writes counts as the agent's. If it is your own account, set Identity to `personal`; if it is the agent's, add it to Gerrit's **Service Users** group |
| The `gerrit` health entry is paused with `Off: not this deployment's code host` | The deployment has no Gerrit connection: set `forge: gerrit` or enable and configure the Gerrit Source beside GitLab, and make sure `dsh-superagent-gerrit` is enabled (for `forge: gerrit` the GitHub/GitLab Source reports the same off state) |
| The `gerrit` health entry shows polling failures | One failed poll is retried next round; `failuresBeforeError` (3 by default) failures in a row report an error. The detail names the failed change or repository and the reason; a change Gerrit answers 404 for is reported as gone, not as a failure |
| Search for a Gerrit change finds nothing | `12345`/`#12345` maps to the primary Gerrit repository and a `/c/<project>/+/<n>` page URL resolves by project path when the project is in the catalog; for a companion project use its full change URL or its `gerrit:<repo>:<n>` Thread key |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `The meegle of the Feishu Project Source was not found.` | Install `meegle` (`npm install -g @lark-project/meegle`), or set its absolute path on the Feishu Project card |
| `meegle profile … is not signed in; run … in a terminal, then check again.` | Run the named command, `meegle --profile <profile> auth login --host <host>`, with your company's Feishu Project site as `<host>`, then choose **Check again**. A profile that was never created needs `meegle config profile create <profile>` first |
| `meegle profile … did not report its Feishu Project site.` | `meegle --profile <profile> auth status --format json` shows no `host`; sign the profile in again with `--host <host>` |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a GitLab personal trigger | Under `personal`, a line starting with the trigger word and no mention addresses the commenter's own agent; to address this deployment's agent from another account, write `@<account> agent:` on the same line. A trigger line for another agent is skipped even while ordinary comments are received; the account's own trigger line also addresses its agent, and a note that only mentions the account is skipped unless the agent has joined the discussion. Check the admission cells and the enabled rules too |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment. On GitLab, check the `gitlab` health entry, and that the mention is the agent's exact username; under `personal`, a bare trigger from another account is for that account's own agent, so name this account before the trigger. On Gerrit, see the Gerrit rows above: an explicitly addressed human comment or change message wakes the agent, and ordinary human comments are received by default under the admission table; the `gerrit` health entry must be ready. On Feishu Project, check the `meego` health entry, that the comment's line starts with the trigger word and a colon, and that the work item is in a watched view or space |
| `meegle: … is refused: it may write to Feishu Project …` (worker) | The worker's `meegle` allows only reads; the worker asks dsh-superagent to post instead |

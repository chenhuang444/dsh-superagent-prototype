# 002 Authorization

Authorization determines who may start work and what that work may include. This document builds on [001 Domain model](001-domain.md).

The host enforces allowed lists, rules and Mandates. Messages, comments and quoted documents are inputs to a decision; they cannot change those permissions.

## Two paths for a Trigger

### Eval: deciding whether to start work

The Source records whether a message addresses the agent: `mention` for a mention of the bot or agent account, and `direct` for a direct message. The gate checks the sender and the Source's Policy:

- An allowed person who addresses the agent makes an explicit request.
- A person's follow-up on a Thread with Tickets follows the rules below.
- Other human messages use the admission table for their receiving scope.
- A bot on the Source's bot list can produce an inferred candidate, never an explicit request. Other bots are not admitted.

### Subscriptions: continuing existing work

Every message on a subscribed Thread reaches its subscribed Tickets as context, including messages from bots and CI. This delivery bypasses the gate and grants no new authority. Each Ticket remains limited by its Mandate.

A person's message on a Ticket's own Thread belongs to that Ticket's Executor to decide. The same applies when the main Session attaches a message to a Ticket. While an Executor owns the message, it takes no Eval and gets no Decision. Each Executor either handles the request within its Ticket's scope or hands it back for routing elsewhere.

Ownership continues while the Ticket is live, even if a person removes its Subscription. It also covers an ended Ticket that was not stopped by a person and has the message waiting to resume it.

The main Session receives a follow-up notice. While an Executor owns the message, the main Session may only stop work on the person's request; accept, attach, ignore and requeue are refused. A stop still passes through the gate with the follow-up strength described below.

### Handing back and releasing follow-ups

An Executor hands a message back once when it asks for work beyond the Ticket's scope or belongs to another Ticket. The Ticket keeps its Subscription. If an attached Thread is unrelated, the Executor hands back the messages it owns there.

A message goes to a fresh Eval only after no Ticket still owns it. Its candidate includes the Executors' reasons. The gate judges it as an ordinary message on that Thread, and the main Session can accept it, attach it elsewhere or ignore it. Handing back a message the Ticket did not own, such as a bot message or one a person already sent to Eval, queues nothing.

When a Ticket ends, it releases follow-ups its Executor did not read or take up. These include messages never delivered to the Executor and messages delivered after its last Report or turn end, provided it neither acknowledged, answered nor handed them back. Each released message goes to Eval when no other Ticket owns it. A stop ends only the stopped Ticket's work.

A stopped Ticket does not send its stop message to Eval again unless another Ticket handed it back. The main Session that stopped it may accept the rest of the message as new work.

A person can send an owned follow-up to Eval from the panel. If the main Session then attaches it back to a live Ticket, the Executor receives it again. The panel also offers re-evaluation when no effective judgement covers the message.

### Context-only subscriptions

An Executor can follow a related Thread, such as another Issue or pull request, for context. Its messages reach the Ticket but grant no authority or follow-up strength. Human messages there do not resume an ended Ticket unless the main Session attaches a message from that Thread. Notes from the main Session about other work are also context only. The peer Tickets of a requirement group follow their source Threads this way, as described below.

Human messages that reach no Ticket, including Threads whose Tickets were stopped by a person, take the Eval path. Bot messages take that path independently of their delivery to subscribed Tickets.

## Requirement groups and repository roles

An accept over more than one repository creates a requirement group, with one Ticket per repository ([001 Domain model](001-domain.md)). The rules below say what each Ticket is authorized to do. The host enforces them; prompt text only explains them.

### Choosing repositories

- An accept may declare `repos`: configured repositories from the deployment's catalog, each with role `change` or omitted, or `context`. An unknown repository or any other role refuses the accept, and no Ticket or Group is created.
- A request from a repository-bound Source, which on GitLab is an Issue, merge request, comment or pipeline in a repository, must include its source repository and keep it first. If the declaration omits it, the host prepends it as `context`; if it appears later, the host moves it first and keeps its declared role. The host adds no other repository.
- A request from a Source that no Trigger binds to a repository, such as Feishu or Feishu Project, has no source repository: its declared order stands, the first repository is the primary Ticket, and nothing is added.
- The declared list is authoritative. The host adds no repository beyond the source-repository rule, and a single normalized repository creates an ordinary Ticket of role `change`, not a Group.
- Each Ticket of a Group is created by the same accept Decision, under a Mandate with that accept's scope, matched rules and strength, and is further limited by its own repository and role. The Decision records `ticketId` (the primary Ticket), `ticketIds` and `groupId`.

### Primary and peer Tickets

- The first Ticket of a Group is primary. It owns the source Threads: it acknowledges the request once and its Executor decides human follow-ups there.
- The other Tickets subscribe to the same source Threads for context only. Later messages reach them as context, but they own no follow-up there, are not resumed there and cannot acknowledge there. A person's message on a source Thread resumes only the primary Ticket, when its Mandate revalidates.
- A comment on a peer's own review Thread reaches that peer's Executor, and a review's close or merge ends only the Ticket that follows it.
- When the primary worker finds that a request belongs to a peer, it passes it on with `orchestrator_group_message`, or hands it back for a fresh Eval. Either way, follow-up ownership of the source Thread stays with the primary Ticket.

### Roles: change and context

- A `change` Ticket may edit its own repository, push its branch and open or bind its review, within its Mandate. A `ready` Report with no review ends it as completed, as for a single-repository Ticket.
- A `context` Ticket is read-only. The host refuses its GitLab write tools other than `gitlab_reply` on its own repository's Issues and merge requests, refuses a review number in `orchestrator_report`, and ends it when it reports `ready` or `dropped`. It opens no review and pushes nothing; the prompts say so, and the host refuses the tools that would.
- The role is not a process boundary. A `context` worker, like every worker, runs as the operator's OS user and can reach the filesystem and git directly. The role, like the other host checks, keeps calls within the Ticket and makes an over-reaching call fail; it does not sandbox the process.
- A primary Ticket may itself have role `context` when the source repository is only read. It still owns the source Threads, acknowledges the request and carries the Group's result; its role limits only its own repository writes and review binding.

### Peer messages, shared files and ending events

- A peer Input from another Ticket of the Group, and anything a peer writes in the shared group directory, is teammate data. It is not a person's message, not a request and not authority to widen a Ticket's Mandate, repository or role. The worker prompt states this.
- A peer message or ending event is delivered even while the target Ticket waits for a person after a `blocked` or `failed` Report. It does not end that hold, does not change the Ticket's stage, and does not resume an ended Ticket; the Ticket still waits for a person's message, a later Report or a retry.
- Work outside a Ticket's repository or role is beyond its authority: the worker hands it back, or the primary worker passes it to the peer that owns it. A new scope needs a new accept; peer coordination cannot grant it.
- A Ticket's end wakes its live peers with an ending event, so they can continue within their own Mandates, for example bumping a dependency after a base library's review merged. That event grants no authority of its own: one repository's merge does not authorize changes in another repository beyond the peer's Mandate, and a release or merge still needs a person or CI as the prompts say.

### Group ending, reopening and the one result

- Each Ticket ends by the ordinary rules and on its own. The Group ends when every Ticket ended, with the common outcome, `completed` when all Tickets completed or merged, else `mixed`. The Group's ending grants no Ticket new authority.
- A person's message that resumes an ended Ticket also reopens its Group. Revalidation before resume checks the resumed Ticket's Mandate as described below; peers stay ended and are not resumed. The Group ends again once every Ticket ended again.
- The Group's result may be sent only after the Group ended: `orchestrator_reply purpose=result` on any member Ticket is refused before that (`groupNotReady`). After the Group ended, any member Ticket's id may name it; it is sent once for the whole Group to the primary Ticket's source conversation, and the same text is delivered no second time. Sending it with a peer's id does not give the peer the source Thread or the result.
- A Group's Tickets do not each send a review-end notice or a `ticket_ended` notice. When the Group ends, the host sends one `group_ended` message to the main Session, and one merged review notice per chat Channel when any of its reviews merged or closed. Single-repository Tickets keep their own notices.

## Strength

| Strength | Cases |
| --- | --- |
| explicit | A person on the list addresses the agent, or follows up on a Thread that already has a Ticket; a cell of the admission table set to explicit request |
| inferred | A person not on the list follows up on a Thread with a Ticket, unless their cell of the admission table is explicit; a cell of the admission table set to inferred candidate; a message of a bot on the Source's bot list that addresses the agent or arrives where the Source receives every message |
| not admitted | Any other bot's message, everything the admission table ignores, and every inferred case while the accept mode is `off` |

For an unlisted person, an explicit admission cell takes precedence even on a Thread with Tickets and works in every accept mode. Otherwise their follow-up is inferred and is not admitted in `off` mode. Messages on Threads followed only for context use the admission table instead of follow-up strength.

## Admission

Each Source's Policy has an admission table. Its rows are receiving scopes:

- **Feishu:** each configured chat, other chats the bot receives mentions from, and direct messages. Other chats are received only when **其他群** is set to **仅 @** on the Feishu card.
- **GitHub:** new Issues, new pull requests, comments and the default branch's CI.
- **Feishu Project:** `items`, new work items entering the watched scope (the views and, when switched on, 我的待办), and `comments`. A new work item never addresses the agent, so its row offers only the two cells for unaddressed messages, keyed by the item's creator. To have new bugs in a watched bug view looked into, set its unlisted cell to inferred and keep the accept mode at `observe` at first. The `comments` row offers only the unlisted-addressed cell. Feishu Project has no bot list.

A row has up to three cells. Each cell decides whether a message becomes an explicit request, an inferred candidate or nothing:

| Cell | Choices | Default |
| --- | --- | --- |
| On the list, not addressing the agent | inferred, ignore | inferred |
| Not on the list, addressing the agent | explicit, inferred, ignore | ignore |
| Not on the list, not addressing the agent | inferred, ignore | ignore |

Cells for unaddressed messages are available only where the Source receives every message, such as a Feishu chat set to **全部消息** or a GitHub scope with its receive-all switch enabled. A CI result has no sender, so its row offers only the last cell. Bot messages use the bot list instead of these cells.

Setting the unlisted-addressed cell to explicit lets anyone in that scope request work by mentioning the agent. This can be useful for a dedicated support chat. Inferred candidates still depend on the accept mode. Follow-ups normally bypass this table, except that an explicit cell still grants explicit strength.

The admission table is part of the Policy version. Weakening a cell does not immediately stop open Tickets accepted under it. It can revoke their Mandates when they are revalidated before resuming.

### Bots and automated reviewers

The host recognizes GitHub Apps, logins ending in `[bot]`, and Feishu bots as bots. A Source can list bots such as `dependabot[bot]` whose messages may become inferred candidates. They must either address the agent or post in a scope that receives every message. They cannot make explicit requests or stop Tickets.

An automated reviewer using an ordinary account counts as a person to the host. Its comments reach subscribed Tickets and generate follow-up notices. Team prompt text must identify such accounts as automated reviewers.

## Routing candidates

The main Session routes explicit candidates with `orchestrator_route`. One call can contain several accept, attach, stop or ignore decisions. Each item is processed independently: a refused item or a missing field does not prevent the others from running.

On a multi-repository deployment, an accept item, or an accept the assessment records with `orchestrator_eval_decide`, may declare `repos: [{ repo_id, role? }]`. The host normalizes the declaration against the repository catalog and the Trigger's source repository as described under Requirement groups and repository roles; a refused declaration refuses that route item, and an assessment's accept records no Decision and creates no Ticket. An accept over several repositories creates the Group and its Tickets in one Decision, with one acknowledgement from the primary Ticket.

An inferred candidate normally needs a full assessment. There is one shortcut: if its card clearly touches no enabled rule, such as plain chat or unrelated discussion, the main Session may ignore it directly. The Decision records `ignoredFromCard` to distinguish this from a rule assessment. The main Session reads the enabled rules in its Policy prompt section.

Accepting an inferred candidate always requires an assessment. Direct accept refuses a Trigger that the gate did not admit as explicit.

## Accept mode and rules

The accept mode is part of the Policy:

| Mode | Effect |
| --- | --- |
| `off` | Nothing inferred becomes a candidate, such as an unaddressed message, a bot's message or the follow-up of a person not on the list |
| `observe` (default) | Inferred candidates are assessed; a positive assessment is recorded as ignore marked "would accept", and nothing is accepted |
| `auto` | A positive assessment of an inferred candidate accepts it |

Explicit requests work in every mode. Start in `observe` and switch to `auto` after reviewing the recorded Decisions. Each assessment judges every enabled rule exactly once, whether it matches or not. A proactive accept requires at least one matching rule.

Each rule describes a kind of proactive work. The Ticket's Mandate records the matched rules, and its Executor receives their names and instructions. A requirement group's Tickets each record the accept's matched rules, each further limited by its repository and role.

For that Ticket, a rule's process and communication requirements override the defaults. A silence rule can suppress an acknowledgement; a review rule can name the required reviewer and approval before merge. Requirements that apply to every Ticket belong in team prompt sections instead.

New settings start with the default rules. Existing settings keep their own rules through an upgrade, so new or updated default rules do not reach them by themselves. The Policy panel's **Default rules** lists every default rule against the current ones by ID: a missing one can be added, and one whose name, kind or instruction differs can be reset to the default without changing whether it is on. Both are draft edits that take effect on save.

### Answer-only rules

A rule of kind `answer` admits a question instead of a change. An assessment that matches only answer rules accepts without implementation intent or a settled target, so a question that leaves a design decision open, such as whether an RPC can take an optional parameter, still qualifies. Any matched change rule keeps the usual direction checks.

The Mandate records that the Ticket only answers. Its Executor researches, changes no code and answers in the Thread with a `ready` Report, which ends the Ticket. The host refuses a pull request or merge request from it. A later request in the Thread for a deeper or different analysis stays within the Ticket, which can change model tier for it, as the Execution document describes. A request to implement is beyond the Ticket: its Executor hands it back, and the main Session can accept it as a Ticket of its own on the same Thread, with a model tier if the person names one.

An answer-only accept may span several repositories. Every Ticket of the Group answers and stays read-only: it opens no review, its Executor refuses one, and it ends with its answer. The Group ends only after all its Tickets ended, and then sends one result; the GitLab admission prompt asks the assessor to declare the repositories such a request reads, preferably as `context`.

### Rules whose match is the request

A change rule can be marked **Match is the request** (`matchIsRequest`). Its match is itself the request, such as a bug entering a watched view: nobody has to ask for the work. When every matched change rule is marked so, the host does not require `implementation_requested`; the target must still be settled and no product or design decision may remain. An answer rule asks for no change, so the mark does not apply to it. The default rule **Bug triage** (`bug-triage`) is marked so and starts off.

Without the mark, a rule that admits every new bug works only when the main Session also records that someone asked for the change. The main Session reads a bare bug report either way, so such a rule admits some bugs and holds others.

### Held Decisions

The host records an accept as `ignore` with the reason `directionUnsettled` when the main Session matched a rule but the direction it recorded is not settled. The panel shows such a Decision as **matched but held**, counts the day's held Decisions in the Overview and lists them under their own filter in Eval. A person can send a held Trigger to Eval again, after changing the rule or once the discussion settles its direction.

## Policy version

Rules, accept mode and each Source's Policy form the Policy version. Every Mandate records the version under which it was accepted.

A version change discards running Evals and queues their Triggers again. It also sends a policy-changed Input to each affected live Ticket. The Input explains whether:

- a matched rule changed, including its new text, or no longer applies;
- the requester may no longer start work; or
- proactive work is no longer accepted, for example because the mode changed from `auto`.

Unaffected Tickets receive no notice. The change does not immediately revoke live Tickets' Mandates.

Source configuration is separate from Policy. It controls what enters the system: which chats are read and whether a scope receives all messages or only mentions. A Mandate records its Source and receiving scope. Resuming needs the Source to still listen to the Thread, but does not require it to still receive every message there.

Replies wait while their Source is off. They are dropped if the Source no longer listens to their destination.

A condition on what the Executor may do with its own result, such as when it may merge, does not decide who may authorize work. It is part of the agent's instructions, not of the Policy.

## Resume and stop

An ended Ticket keeps its Mandate. A person's message on one of its own Threads can resume the same work without a new Eval or Decision, regardless of who sent it. Bots and CI do not wake ended Tickets. The Executor decides whether the request fits the scope and ends the round if it does not. Resuming a member of a requirement group also reopens the Group; its peers stay ended, and the Group ends again once every Ticket ended again.

Only three operations change a Mandate: accept creates it, a person's stop withdraws it, and failed revalidation revokes it. A Ticket stopped by a person stays ended and receives nothing more. Work requested there needs a new accept.

### Revalidation before resume

The Source must still listen to the original Thread. The remaining checks depend on the Mandate's basis:

- An explicit follow-up Mandate passes.
- An inferred Mandate needs `auto` mode and its matched rules still enabled.
- A Mandate admitted by a table cell must still receive at least its original strength under today's table and sender membership. Removing a sender from the list can therefore revoke a Mandate accepted through the listed-sender cell.
- A bot's Mandate requires that bot to remain on the Source's bot list. Inferred table and bot Mandates also need `auto` mode and enabled matched rules.
- Other Mandates require the sender to remain on the Source's allowed list.

If revalidation fails, the Ticket stays ended and takes none of its waiting messages. Each message is treated as having reached no Ticket; if no other Ticket owns it, it goes to Eval. The main Session is not told it reached a worker. This also applies after a processing pause. Attaching to the Ticket is refused, and further work requires a new accept.

- **A person saying "stop" in a Thread is an ordinary Trigger,** and Eval decides stop. An Executor cannot declare that a person asked it to stop.
- **Stop in the panel is a command.** It acts on the Ticket directly and is recorded as a manual stop.
- **Waiting conditions belong to Sources.** A condition such as "no assignee for N hours" would be a Source that waits and checks again itself; Eval never waits.

## When Eval does not finish

The time limit starts when the candidate reaches the main Session. Time spent waiting for delivery does not count, and an undelivered candidate never expires.

An expired Eval queues its Triggers for another attempt. After two consecutive retries, the third expiry records `unavailable`. An assessment failure also records `unavailable`; a later Trigger can start a new Eval. A Policy change or a decision made against an outdated Policy records `unavailable` and immediately queues the batch under the current version.

The `evals` health entry reports unresolved unavailable Decisions from the last hour. `scripts/dsh-superagent status` includes that error.

The panel asks for human attention only when the unavailable Decision is less than 24 hours old, is still the latest Decision on its Thread, has not been dismissed, and the Thread is neither queued nor evaluating. A person can evaluate the Trigger again or dismiss the problem.

# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

Runtime chooses a requirement group's name and shared directory before its Tickets are prepared (`prepareGroup`), creates the directory under `<stateDir>/groups/<name>`, and passes each Ticket's preparation its group, repository and primary flag. It picks each Ticket's prepare and cleanup commands from its repository's overrides, falling back to the global settings. When a Group ends, Runtime merges its Tickets' review end notices into one notice per channel and sends the `group_ended` relay; `eventNotice` suppresses the per-Ticket `ticket_ended` notice for Group members. The Group shared directory lies under `<stateDir>/groups`, apart from the Ticket directories, and `Workspaces` never cleans it.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository catalog (the primary repository and, on GitLab, its companion repositories) and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices, skipping `ticket.ended` for a Group's Tickets; `groupEndedRelay` builds the relay of a Group that ended; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets, Requirement groups and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareGroup`, `prepareTicket`, `now` and `emit`; `prepareTicket` receives the Ticket's `PreparedTicketContext` (`group`, `repo`, `primary`), and `prepareGroup` chooses a Group's name and shared directory before its Tickets are prepared.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable. An accept creates one Ticket for one repository, or a Group with one Ticket per declared repository, recording `ticketIds` and `groupId` on its Decision | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment (a Group's primary Ticket owns the source Threads and its peer Tickets subscribe to them for context only), the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes including peer messages and peer ending events, resume and the messages a resume refuses, retry, restart, stop and end, the Group's end and reopening, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person. Automated Inputs are held while the worker waits for a person, except peer Inputs, which carry no new authority and are still delivered | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result and the attention message, each by the rule that allows it. A Group's result is allowed only after the Group ended, once for the whole Group, on the primary Ticket's source conversation | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did. A Ticket of a Group ends on its own; the Group ends once every Ticket ended |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically; with more than one declared repository, it creates the Group and one Ticket per repository instead, the primary Ticket acknowledging once, and records `ticketIds` and `groupId` on the Decision. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention`. A Group member's `result` is refused until the Group ended (`groupNotReady`), then queued once for the whole Group on the primary Ticket's source conversation |
| Executor | `messagePeer(ticketId, toTicketId, text)` | A worker's message to another live Ticket of its Group, stored as a `peer` Input on the target, which wakes or delivers to its worker. Refused outside a Group, for the sender itself, and for an ended target |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended. A Group Ticket's end notifies its live peers, and the last one ends the Group |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true; `heldAutomatic` in `src/core/tickets.ts` names the automatic Inputs it holds, all but peer Inputs, which are delivered as teammate facts without ending the hold.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership. A Group's peer Tickets subscribe to the source Threads only for context, so they never appear here.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

In a requirement group, a Ticket's end also writes a peer Input with `event: 'ended'` to every live peer, and the last Ticket's end records `ended` on the Group and emits `group.ended`. A person resuming one of its ended Tickets deletes the Group's `ended`, so it ends again later. A Group's result reply is refused until `ended` holds.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `group.created`, `ticket.resumed`, `ticket.ended`, `group.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. `ticket.ended` of a Group member produces no `ticket_ended` notice; `group.ended` sends the `group_ended` relay and the merged review-end notice through `Runtime.groupEnded`, and `eventNotice` gives it no notice of its own. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a single-repository Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`. It names the Ticket its accept created in `ticketId`, and when the accept created a requirement group, all of them in `ticketIds` (repository order) and the Group in `groupId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `groupId` when the Ticket is one repository of a requirement group; `execution`, what the Executor chose (`name`, `directory`, `assignment`, optional `tier`, and `repoId` and `role` of the repository it works in, which records from before groups omit); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

A `Group` records its `id`, its shared `name` and `directory`, its `repos` as `{ ticketId, repoId, role }` in declaration order (the first Ticket is primary), its `origin` trigger batch, times and optional `ended: { at, outcome }`. `RepoTarget` is `{ id, role }` and `RepoRole` is `change` or `context`; `GroupOutcome` is a `TicketOutcome` or `mixed`. `normalizeRepos` defaults an empty declaration to `[{ id: 'main', role: 'change' }]` and drops repeated ids keeping the first; the single-repository creation path and `resolveRepos` turn a single target's role into `change`. `groupOutcome` returns the common outcome, `completed` when all Tickets are `completed` or `merged`, else `mixed`. `ticketRepoId` and `ticketRepoRole` read `main` and `change` for records from before groups, without writing them back. A Group's shared name and directory are chosen by the Runtime's `prepareGroup`, which the Engine calls before preparing its Tickets.

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A peer Input (`kind: 'peer'`) carries the sending Ticket (`from`), its optional `repoId`, the `text`, `at`, and `event: 'ended'` for a teammate's ending event; it is delivered even while the worker waits for a person. A Thread also lists in `context` the subscribed Tickets that follow it only for context, including a Group's peer Tickets, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Matches of answer rules alone need no direction, and matches whose change rules all make the match the request (`matchIsRequest`) need no `implementation_requested`. Outside auto mode, an inferred accept becomes a “would accept” record. A matched accept without settled direction becomes an ignore with `directionUnsettled`, which views call `blocked`.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets`, `decisions` and `groups`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`. Requirement groups live in their own `group_record` table; `groups` offers `get`, `save` and `list`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, a person's follow-up, or a Group's `group_ended` message, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it. A Group's merged review-end notice uses the same effect | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`. `find(query, repos)` receives the deployment's repository catalog when the caller has it, so a kind can match a URL to its repository. A kind's `environment` receives the repository and role of the Ticket whose environment is being computed, besides the deployment, configuration and Trigger.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search, passing the repository catalog when given.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

The GitLab Source works over its deployment's repository catalog (see [Forges](#forges)): each polling round reads every repository's lists, Threads, merge request pipelines and default-branch CI, with independent cursors and failure accounting. The primary repository keeps the original Thread ids (`mr:<iid>`, `issue:<iid>`, `ci:<branch>`), Trigger ids and KV keys; a companion repository prefixes them with its id (`web:mr:<iid>`, `gitlab:web:mr:<iid>`, `ci:web:<branch>`) and writes its own `gitlab-repo-*` KV keys. Its review binding, CI reads, writes and `gitlab/<repoId>/…` originals all use the Ticket's repository through `Commands.withRepo`.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per Ticket, and for a requirement group a shared directory besides. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome, context)` supplies the Engine's `prepareTicket` hook: short name, directory, `ticketExecution` assignment text, and, from the context, `repoId` and `role`. The primary Ticket of a Group takes the Group's name as its short name, `<worktree_name>-<primary Ticket id first 12>`; a peer takes `<worktree_name>-<its own Ticket id first 12>`; `ticketWorktreeName` derives both. `workerSessionId(ticket.id)` derives the Session id.

Before a launch or a delivery that wakes an idle worker, `prepareDirectory` recreates a Group's shared directory if missing and runs the prepare command chosen by the host for the Ticket: its repository's own `prepare` override, else the global `executor.prepare`. `Workspaces` makes the same choice for cleanup, and an orphan directory uses the global command only.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. A Group uses one slot per Ticket. `activeCount` supplies panel load.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, including a peer message or a teammate's ending event as teammate data, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch. On a deployment with more than one repository, `context` adds the repository catalog and, for a repository-bound Trigger, `source_repo` (`repositoriesPayload` in `src/app/repos.ts`); `read` reads files and directories from the repository named by `repo` (source repository or `main` by default); and `decide` resolves the declared `repos` against the catalog and the Trigger's source repository (`resolveRepos`) before building the outcome, and answers `ticket_ids` and `group_id` for a group. `repositoriesPayload` and `resolveRepos` live in `src/app/repos.ts`, with `sourceRepoOf`, which binds a Trigger to its repository.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment or fields listed in `SETUP_FIELDS` (`src/deployment.ts`). On GitLab, `repos` is a setup field like `project`: a save that changes the companion repositories runs setup for them and restarts dsh-superagent. `GitlabAccountsSchema` in `src/deployment.ts` defines the list with `GitlabRepoConfigSchema`, and `resolveGitlab` turns it into `Deployment.repos`.

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

GitLab's `prompts/forge/gitlab/admission.md` replaces the shared admission text under that forge and describes repository choice and requirement groups; the other GitLab texts name the group rules as well, and the shared GitHub texts stay unchanged. A worker of a requirement group gets one more section at the end of its prompt, the dynamic requirement group section (also called `runtime/group`), built per Ticket by `Sessions.groupSection` rather than stored in the prompt configuration; it is not a key of `builtInParts` and is empty for every other Ticket.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

For a worker whose Ticket belongs to a requirement group, `groupSection` builds the dynamic requirement group section (also called `runtime/group`; it is not a key of `builtInParts`) appended to the composed prompt: the Group's id, name and shared directory, the Ticket's repository and role, each peer's ticket id, repository, role, state, title and directory, and the group rules. It is empty for every other Ticket, so a single-repository prompt is unchanged. The tools of a worker Session likewise come from its Ticket: only a Group Ticket gets `orchestrator_group_message`, and a GitLab Ticket gets the `gitlab_*` tools scoped to its repository.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, starts and stops dsh-superagent, creates each Group's shared directory, chooses per-repository prepare and cleanup commands, and sends a Group's merged end notice and `group_ended` relay |
| `src/app/notices.ts` | Domain events, a Group's ending, and worker reports into notices and relays for the main Session |
| `src/app/repos.ts` | Repository selection for the main Session: the source repository of a Trigger, the repository catalog for assessments and candidate cards, and the normalization of declared repositories into a Ticket or a Group |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards; repository declarations on accepts, peer messages, and the review and role checks of a GitLab worker |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models; a Ticket's repository and Group fields, `groupCard`, and the repository catalog in candidate cards |
| `src/sources/github*.ts`, `src/sources/gitlab*.ts`, `src/sources/feishu*.ts`, `src/sources/meego*.ts`, `src/sources/poll.ts` | GitHub, GitLab, Feishu and Feishu Project payloads into Triggers and Thread facts, and messages into CLI calls; GitLab's multi-repository Threads, Triggers, binding and reads |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, the repository catalog and its lookups, repository-scoped CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`. The repository and group members follow the same pattern: `prepareGroup` and `prepareTicket` on the Engine's options, `prepareCommand` and `cleanupCommand` on the executor and workspace hosts, `repos` on `LinkHost`, and the deployment and catalog on the main tools' host.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Requirement groups, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A Ticket directory's last cleanup (`KV.workspaces.cleanup`) | Workspaces |
  | A Group's shared directory | Runtime creates it when the Group is created; the DshExecutor recreates it before a Ticket's prepare if it is missing |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, `workspaces` Workspaces, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates, among them a Ticket's repository and group and its `repoId` and `role` in `execution`. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread, such as a companion repository's id, is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Forges

A deployment works on one code host, its forge (`Machine.forge`: `github`, the default, or `gitlab`), and on one or more repositories, its catalog (`Deployment.repos`): the primary repository `main` first, then on GitLab the companion repositories. Setup resolves the catalog; `primaryRepo`, `repoOf` and `repoForTicket` in `src/deployment.ts` read it (`repoOf` defaults to `main`, and legacy callers without `repos` fall back to the primary account), while `Deployment.repository` and `Deployment.account.repository` stay the primary repository for existing callers. `Forge` (`src/forge/types.ts`) holds what the parts of dsh-superagent that are not a Source need from it, and generic code reaches it through `forgeOf(machine.forge)` (`src/forge/index.ts`), never by naming a host. The review and read members take the repository they act on, and `Commands.withRepo(repoId)` binds GitLab CLI calls and resource reads to that repository's project:

| Need | Forge member | GitHub | GitLab |
| --- | --- | --- | --- |
| Setup of the agent's account and the repository catalog | `resolve` | `resolveDeployment`: the `gh` account and push access; `repos` holds `main` alone | `resolveGitlab`: the address, the `glab` account and commit email, the primary project and each companion repository from `repos`, with the Developer role on each |
| Worker shims, git credentials and their check | `environment` | `gh`, github.com's credential helper | `glab` with `GITLAB_HOST`, `glab auth git-credential` for the GitLab address alone, a `gh` that refuses |
| The Executor's report of its review | `review.param`, `read(ctx, repo, number, signal)`, `claim` | `pr_number`, `claimPull` | `mr_number`, `claimMr`; `claim` checks the MR's `source_project_id` against the Ticket's repository, and branch candidates are limited to that repository |
| A ticket card's review, the end notice | `review.of`, `endNotices` | `pullOf`, `pullEndNotices` | `mrOf`, `mrEndNotices`; companion reviews are named `<repo>!<iid>` and link to their project |
| Repository reads of assessments | `readPath(commands, repo, path, kind)` | the contents API of its one repository | `repository/files` and `repository/tree` of the given repository |
| Originals of `orchestrator_read` | `resource` | `github/…` | `gitlab/…` for the primary repository, `gitlab/<repoId>/…` for a companion |
| The built-in skill | `skill` | `dsh-superagent-github` | `dsh-superagent-gitlab` |

`Deployment.account` is the forge account generic code reads (login, email, repository, web address); `Deployment.github` and `Deployment.gitlab` hold the forge's own details, and exactly one is set. `githubOf` and `gitlabOf` read them and throw on a deployment of the other forge, so a GitHub-only path cannot run on GitLab unnoticed. `repoOf` and `Commands.withRepo` refuse an unknown repository id with the configured ids. A GitHub deployment's catalog holds only `main`. The GitLab forge registers itself with `registerForge` when `src/forge/gitlab.ts` loads, which `src/index.ts` imports.

The built-in texts follow the forge (`src/app/context.ts`): `prompts/<name>.md` is GitHub's text and every forge's default, and `prompts/forge/<forge>/<name>.md` replaces it under that forge, as GitLab's `admission.md` does. The Runtime selects the forge's texts at start (`useForgeTexts`). Built-in parts keep their keys, but only the forge's skill part exists: `skill/github` or `skill/gitlab`. `tests/github-baseline.spec.ts` holds a GitHub deployment's texts, tools and variables byte for byte, and `tests/gitlab-prompts.spec.ts` that GitLab's name no GitHub workflow and describe repository choice and requirement groups.

The other forge's Source, if installed, reports `notForge` and polls nothing, its fields are no setup fields (`setupFields(forge)`), and its execution variables are left out.

Some generic modules still refer to a Source by name:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`; it passes the repository catalog to `SourceRegistry.find` so a GitLab URL resolves to its repository's Thread.
- `src/app/resources.ts` reads the `feishu/` originals, and the forge's.
- `src/forge/review.ts` knows each forge Source's review Thread shapes: GitHub's numbers and GitLab's `mr:<iid>` per repository, optionally prefixed by a companion repository id.
- Sessions and Prompts register Feishu's built-in skill and the forge's. Migration converts schema-10 records, which were GitHub's.
- Setup probes only the forge's and Feishu's account fields. Only those Sources receive account setup problems through `SourceContext.problem`.

### Gerrit reservation

The multi-repository layer keeps a forge out of its group rules and leaves these hooks for a later Gerrit forge and Source (the change's design document, `openspec/changes/add-multi-repo-ticket-groups/design.md`, D10, lists the same points):

- **Repositories carry their forge and Source.** `RepoAccount` has `forge` and `source`, and `Deployment.repos` is the catalog; generic code can pick a forge per repository, while this release still uses the deployment's one forge (`Machine.forge`). A Gerrit forge can add its own fields to `RepoAccount` without changing group code.
- **Forge interfaces take a repository.** `ForgeReview.read(ctx, repo, number, signal)`, `claim` on the Ticket's repository, `readPath(commands, repo, path, kind)` and `resource.read` with a repository prefix are already repo-scoped, so a Gerrit forge locates a change by the repository's server and project under the same interface and `claim`/`follows` lifecycle.
- **Group name as topic.** `Group.name` is `DSH_SUPERAGENT_GROUP_NAME` for every member Ticket (a single-repository Ticket keeps its own short name), so a Gerrit push can use it as the topic or review key. The group layer does not assume a review's Thread or label format; GitLab's `gitlab:<repo>:mr:<iid>` and `<repo>!<iid>` live in the GitLab Source and forge.
- **Per-repository preparation.** `RepoAccount.prepare` and `cleanup` override the global commands per repository, and the execution environment carries the repository, role and group variables, so a Gerrit repository can configure its own clone, worktree and `gerrit push` preparation.
- **Group end and merge wakeup do not depend on a forge.** A changed review ends only its Ticket; its live peers receive the ending event, and the Group ends once all its Tickets ended. A base library's change can merge first and release its consumer through the peer event; a publication still needs a person or CI, and can be raised as an attention request.
- **Roles and extensions.** `change` and `context` are defined by the group layer, not a forge; `Group.repos` can be appended in storage, and a later add-repository tool can build on the group creation path, though no host tool exposes it yet. Multi-forge worker environments, prompts and skills, and cross-forge merge ordering are left to the Gerrit change; the group's one result lists each review.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment`, `resolveGitlab` and `resolveFeishuBot` read the repository catalog and the accounts from the Source settings, each CLI run as Executor shells run it; `resolveGitlab` probes the primary project and then each companion repository of `repos`, checking ids, projects, Developer access and canonical paths. `RepoAccount`, `Deployment.repos`, `primaryRepo`, `repoOf` and `repoForTicket` describe and look up the catalog; `RESERVED_REPO_IDS`, `GitlabRepoConfigSchema` and `SETUP_FIELDS` define what setup validates and reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share, including the companion-repository problems `gitlabRepoReservedId`, `gitlabRepoDuplicateId`, `gitlabRepoDuplicateProject`, `gitlabRepoUnreadable`, `gitlabRepoUnreported` and `gitlabRepoReadOnly` |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer, including companion repositories and peer message length |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take; GitLab companion repositories add the `gitlab-repo-stream`, `gitlab-repo-branch-ci` and `gitlab-repo-ci` families |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/forge/types.ts` | The `Forge` protocol: a code host's account, setup (with its repository catalog), worker environment, review rules (read per repository), repository reads, originals and skill |
| `src/forge/index.ts` | The forges by kind, `forgeOf` and `resolveForge`, the setup of the deployment's one forge (`Machine.forge`) |
| `src/forge/review.ts` | `reviewOf`: the review a ticket card names, `pr_number` or `mr_number`, from the Threads the ticket follows, including a companion repository's `mr:` Thread |
| `src/forge/github.ts`, `github-environment.ts` | The GitHub forge: pull requests as reviews, the `github/` originals, and the `gh` shim and github.com credentials of the worker environment; its catalog has only `main` |
| `src/forge/gitlab.ts` | The GitLab forge, which registers itself: merge requests as reviews (`mr_number`) read in the Ticket's repository, the `gitlab/` originals (repository-prefixed for companions) and repository reads |
| `src/forge/gitlab-environment.ts` | The GitLab worker environment: the `glab` shim, which sets `GITLAB_HOST`, the blocked-command hint, git's credential helper and SSH rewrites for the GitLab address alone, and their check |
| `src/core/model.ts` | The domain types, among them the typed Ticket, `MandateBasis`, `Group`, `RepoTarget`, `RepoRole` and `GroupOutcome`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment`, `latestReport`, `normalizeRepos`, `groupOutcome`, `ticketRepoId` and `ticketRepoRole` |
| `src/core/ports.ts` | The ports: `Repositories` (with `groups`), `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events, including `group.created` and `group.ended` |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor`; `messagePeer` joins the Executor's part |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, `EngineOptions` (with `prepareGroup`) and `PreparedTicketContext` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions; an accept creates one Ticket, or a Group with one Ticket per declared repository |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs; creating a Group's Tickets with primary and context subscriptions, peer messages, peer ending Inputs, the Group's end and reopening, and `heldAutomatic` |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports; peer Inputs survive a `blocked` or `failed` hold |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes, including a Group's one result after its end |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS`, including the peer-message and group-result refusals |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs; a group's ids are derived from the Eval and each repository |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests, including `groups` |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop; it prepares Groups, creates their shared directories, chooses per-repository prepare and cleanup commands, and ends Groups with one merged notice and the `group_ended` relay |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `groupEndedRelay`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, its `group_record` table and `groups` repository, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers; the repository catalog and `source_repo`, repository-scoped `orchestrator_eval_read`, and normalization of declared repositories on accept |
| `src/app/repos.ts` | Repository selection for the main Session: `sourceRepoOf`, which repository a Trigger is bound to; `repositoriesPayload`, the catalog for assessments and candidate cards; and `resolveRepos`, the normalization of declared repositories into one Ticket or a Group's repositories |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values (including repository, role and Group variables for multi-repository Tickets), the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/workspaces.ts` | `Workspaces`: the Ticket directories under the execution root, their cached scan, the automatic cleanup of ended Tickets' directories after the retention period with each repository's cleanup override, the cleanups a person starts, and the view of the Workspaces list |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard`, with the repository catalog and `source_repo` on a multi-repository deployment |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads, Groups and Decisions for models, the closed set of ticket card states `TICKET_STATES`, `groupCard`, and `textPage`; a Ticket card gains `repo_id`, `repo_role` and `group_id` only when it is outside `main` or in a Group |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role; GitLab originals reach companion repositories through `gitlab/<repoId>/…` in the forge's resource reader |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools: repository declarations on `orchestrator_route` and `orchestrator_eval_decide`, the Group card and ticket ids in accept answers, and the Group result rule |
| `src/app/tools/executor.ts` | An Executor Session's tools: `orchestrator_group_message` for a Group Ticket, repository-scoped review reads and reports, and the review refusal for a `context` Ticket |
| `src/app/tools/gitlab.ts` | A GitLab deployment's Executor write tools, run with the host's glab on the Ticket's own repository's GitLab threads and signed with the host's marker; a `context` Ticket may only reply |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits, one status per kind of failure, and the resolved repository catalog passed to the panel's views so search resolves a companion repository URL |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them; a Ticket row carries `repo`, `group_id` and `group` for a multi-repository Ticket, and `ViewHost.repos` carries the repository catalog for search |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page with its requirement group and member links, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search (Tickets there with their repository and group; `!n`/`#n` resolve to the primary repository and page URLs by project path through the catalog) and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, `WorkerSlots`, `ticketExecution`, `ticketWorktreeName`, `inputMessage`, `mandateInstructions` and `PrepareContext`; it prepares each Ticket with its group, repository and role, recreates a Group's shared directory before prepare, and runs the repository's prepare command override |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents`, `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the deployment's repository and validated; `glab`, `gitlab` and `gitlabPages`, limited to the GitLab project of the repository `withRepo` names (default `main`) the same way; `repo`, the repository a Commands instance is scoped to; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, among them the read-only `meegle` of Feishu Project, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol; `find(query, repos)`, and `EnvironmentInput` with the Ticket's repository, role and group |
| `src/sources/registry.ts` | `SourceRegistry`; its `find` passes the repository catalog to each kind that supports search |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub, GitLab, Feishu and Feishu Project polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, and subscribed Threads |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | The pull request rules: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/gitlab.ts` | The GitLab kind and plugin entry, exported as `./gitlab-watch`: its fields (including the companion `repos` rows), scope, Policy rows, execution variables, facts and search, and a poll round over every repository in the catalog — Issues and merge requests with their discussions, subscribed Threads, merge request pipelines and each default branch's pipeline — keeping the primary repository's keys and companion-specific cursors; its `find` resolves `!n`/`#n` to `main` and page URLs by project path |
| `src/sources/gitlab-identity.ts` | Under the GitLab identity (`dedicated` or `personal`), who wrote a note or item, whom it addresses (`@login` or the trigger word), and the marker and signature of what the host writes |
| `src/sources/gitlab-trigger.ts` | GitLab Issues, merge requests, notes, review decisions and pipeline changes as Triggers; mentions and GitLab addresses; `threadId`/`parseThreadId`/`parseCiThread` for primary and companion Thread ids, companion `meta.repoId` and reply addresses |
| `src/sources/gitlab-mr.ts` | The merge request rules per repository: which merge requests a Ticket follows (`claimMr`, `observeMr`), the closes it reports to the Engine, and `mrEndNotices`, the chat notice of a Ticket that ended merged or closed, naming a companion review `<repo>!<iid>` |
| `src/sources/gitlab-channel.ts` | The GitLab Channel: notes on Issues and merge requests and replies in their discussions, kept once by a hidden marker, and acknowledgements as an 👀 reaction, kept once by the account's reaction; `sent` or `gone`; a companion address names its own `repo` and `project` for writes and links |
| `src/sources/gitlab-read.ts` | Reads of Issues, merge requests, notes, discussions and pipelines, repository paths per repository, the `gitlab/` resources with a companion repository's `<repoId>/` prefix, and the Thread context of assessments per Trigger repository |
| `src/sources/personal-identity.ts` | What a Source under the operator's own account shares, GitLab `personal` and Feishu Project: `ownWords`, the text without quotes and code; `summons`, whether a line starts with the trigger word, after mentions a Source can normalize first; and the invisible marker of zero-width characters the host appends to what it writes |
| `src/sources/meego.ts` | The Feishu Project (Meego) kind and plugin entry, exported as `./meego-watch`: its fields, scope, Policy rows (`items`, `comments`), execution variables, facts and search |
| `src/sources/meego-trigger.ts` | Work items of views and 我的待办 and their comments, as `meegle` answers them, as Triggers; mentions, who wrote a comment (the host, the operator or someone else) and Feishu Project addresses |
| `src/sources/meego-read.ts` | The Thread context of assessments: a work item's description, then its comments by page |
| `src/sources/meego-channel.ts` | The Feishu Project Channel: signed comments under the operator's account, kept once by an invisible marker and the host's record of what it wrote, `sent` or `gone` |
| `src/sources/meego-loops.ts` | The Feishu Project poll round: spaces, views and 我的待办 with their baselines, new work items, and the comments of watched and subscribed work items, read in turns of `maxItems` |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, the Decision filters of the Eval status, and the repository and group fields a Ticket row and page may carry |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/tools.tsx` | The Extra tools picker of the Eval and Executor settings: the profile's tools a role does not have, under one note on the risk, and granted names the profile has no tool for |
| `src/client/workspaces.tsx` | The Workspaces view of the Execution status: each Ticket directory with its Ticket, Executor, git state, size and cleanup state, and the cleanup and forced cleanup |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its requirement group, authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages; a Ticket row carries its repository and role tag and **Primary ticket** marker |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label; `ticketStateMark` marks a group peer's card state the same way |
| `src/client/locales.ts` | All copy in both languages, the new setup and peer-message refusals, and the glossary of [001 Domain model](001-domain.md), including Group, Repository and repository roles |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text; includes the requirement group peer row style |

`src/sources/github.ts`, `src/sources/gitlab.ts`, `src/sources/feishu.ts` and `src/sources/meego.ts` are also the entries of the four Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch`, `./gitlab-watch`, `./feishu-watch` and `./meego-watch`. The bundle's `cordis.patch.yml` inserts the five plugins, with GitLab, Feishu and Feishu Project disabled.

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/groups.spec.ts` | Requirement groups in the Engine: single-repository accepts stay as they were; a multi-repository accept creates one Group and a Ticket per repository with one acknowledgement and primary/context source-Thread subscriptions; peer messages and holds; peer ending events; group outcomes and reopening; the one group result |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, repository-scoped GitHub and project-scoped GitLab calls, and `Commands.withRepo` |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, when it lets go, the repository catalog and `source_repo` in assessment context, repository-scoped eval reads, and `resolveRepos` selection and validation |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, and a host that stops |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/workspaces.spec.ts` | Workspaces on real git worktrees: the scan, cleanup after the retention period, its skips, failed and forced cleanups, orphaned directories and links out of the root |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/master-archive.spec.ts` | A main Session archived in DSH's Web UI, replaced by a new one on the next delivery |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts`, `tests/model-tiers.spec.ts` | Model budget retries, the models of the two roles, and the Executor's model tiers |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/groups-app.spec.ts` | A GitLab deployment with a companion repository end to end: group creation through routing and assessment, per-Ticket directories, environments and the worker group prompt, per-repository prepare and cleanup commands and the shared group directory, peer messages and ending events, the `group_ended` relay and merged notice, the one result, repository-scoped reports and context roles, a repository-bound source repository prepended as the primary context Ticket, and candidate references to a companion repository |
| `tests/gitlab-tools.spec.ts` | The GitLab write tools: the Ticket's repository's threads they may act on, the marker and signature, retries that find an earlier post, the Ticket branch of a new MR, and a `context` Ticket's reply-only boundary |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, the shapes and checks of the other main Session tools, and repository declarations on accepts |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to, and search resolving a companion repository URL to its own Thread with the catalog while `!12` stays on the primary repository |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, including `group_record`, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | Compact cards of Tickets, requirement groups, Threads and Decisions; repository and group fields appear only on the Tickets that need them, and `groupCard` names the primary Ticket |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/gitlab-prompts.spec.ts` | A GitLab deployment's built-in texts: each GitLab file replaces a shared one, GitLab's admission text describes repository choice and requirement groups, and nothing GitLab Sessions read names the GitHub workflow |
| `tests/gitlab-setup.spec.ts` | `resolveGitlab`: the agent's glab account, project access, every GitLab setup problem, and companion repositories: ids, canonical paths, Developer access, duplicate projects and overrides |
| `tests/gitlab-identity.spec.ts` | The trigger word and what does not count as one, the agent's and the person's notes under `personal`, and the signature |
| `tests/gitlab-trigger.spec.ts` | GitLab notes, Issues, merge requests, review decisions and pipelines as Triggers; mentions, bots, search (primary and repository-catalog URLs), scope, the Policy part and the execution variables per repository |
| `tests/gitlab-source.spec.ts` | The GitLab Source's poll rounds: observe switches, review notes, cursors on abort and failure, subscribed Threads, merge request and default-branch pipelines, its health, among it `notForge` for both forge Sources, and multiple repositories with independent cursors, reads and failures |
| `tests/gitlab-mr.spec.ts`, `tests/gitlab-channel.spec.ts`, `tests/gitlab-read.spec.ts` | The merge request rules and end notices per repository (including `<repo>!<iid>`); the GitLab Channel's marker, discussion replies, `gone` and companion addresses; the `gitlab/` reads with companion repository prefixes, pipelines as CI, repository paths per repository, Thread context and the forge's registration |
| `tests/meego-source.spec.ts` | The Feishu Project Source's poll rounds: view and 我的待办 baselines, new work items and the operator's own skipped, comment cursors and the turns of `maxItems`, and its health |
| `tests/meego-trigger.spec.ts` | Feishu Project work items and comments as Triggers: mention normalization and `agent:` after `回复@…`, the marker, the host's, the operator's and others' comments, scope, the Policy rows and search |
| `tests/meego-channel.spec.ts` | The Feishu Project Channel: the signature, one comment across a retry, the record of what the host wrote, and `gone` |
| `tests/github-baseline.spec.ts` | A GitHub deployment's built-in parts, prompts, skills, Executor tool schemas and execution environment, held as snapshots so a change of the code host layer leaves them as they were |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the repository catalog and its lookups, the agent's process environment and the multi-repository execution variables, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route, including a Ticket row's repository, role and primary markers and a Ticket page's requirement group |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history (including the GitLab companion repositories rows), the prompts, the Deployment page, and the panel's search, glossary (with Group, Repository and repository roles) and route memory |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify, including a group peer's state |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, every setup problem and glossary term in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved GitHub or GitLab deployment and its repository catalog, including a two-repository GitLab deployment; `gitlab.ts`, GitLab REST payloads and a `glab` stand-in for the primary and companion repositories; `gitlab-identity.ts`, the agent account's GitLab identities; `meego.ts`, `meegle` answers of a made-up space on `project.example.com`; `git.ts`, the environment of every git the tests start, which names no repository; and `async.ts`.

## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution (including repository and role), Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `group_record` | Requirement groups: id, name, shared directory, repositories with their ticket ids and roles in declaration order, origin trigger batch, times, and optional `ended` with its time and outcome. The table is created with `CREATE TABLE IF NOT EXISTS` when the Store opens a database, so `SCHEMA_VERSION` stays 11 | Engine |
| `decision` | Decisions, by Thread, including `ticketIds` and `groupId` when an accept created a Group | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it. `group_record` is created the same way, so a database from before requirement groups needs no migration.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>` and `gitlab-cursor:…` (the Thread key, which carries a companion repository id), PR and MR CI fingerprints, seen Feishu-topic messages, and Feishu Project's seen work items, comment cursors (`meego-cursor:<id>`), markers and the comments the host wrote (`meego-written:<id>`); keys begin with the kind or `thread-` plus a Thread key. GitLab companion repositories write `gitlab-repo-stream:<repo>:<stream>`, `gitlab-repo-branch-ci:<repo>` and `gitlab-repo-ci:<repo>:<iid>`, leaving the primary repository's keys as they were |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets, their Threads and their Groups; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

The main Session has 14 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

On a multi-repository deployment, an accept item of `orchestrator_route` and an `orchestrator_eval_decide` accept take `repos: [{ repo_id, role? }]`; `resolveRepos` validates and orders them against the catalog and the Trigger's source repository, and the answer names the primary Ticket card, plus, when an accept created a Group, its `group` card and `ticket_ids`. `orchestrator_eval_read` takes `repo` for a file or directory read; `orchestrator_reply purpose=result` on a Group member is allowed only after the Group ended. The `decide` row above describes how an accept becomes one Ticket or a Group.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session also has DeepSeek Harness's `skill`, `bash`, `read`, `read_image`, `job_output`, `job_list` and `job_kill`. Avoiding code reads is a prompt rule, not a tool restriction.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`). Shell commands and job waits return after 5 seconds. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker.

The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has seven application tools, a Ticket of a requirement group has one more, and a GitLab deployment's Executors have their write tools too:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a review in the Ticket's repository (`pr_number` or `mr_number`) under the review rules; a `context` Ticket's review parameter is refused |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |
| `orchestrator_model_switch` | Switch the ticket to another model tier, or the default model, when a person on the allowed list asked on its own Threads |
| `orchestrator_group_message` | Requirement-group Tickets only: send `to_ticket_id` and `text` (at most 4,000 characters) to another live Ticket of the same Group, as a persistent peer Input that wakes its worker |
| `gitlab_reply`, `gitlab_resolve`, `gitlab_mr_create`, `gitlab_mr_update`, `gitlab_mr_close`, `gitlab_upload`, `gitlab_job_retry` | GitLab deployments only: write to the Ticket's own repository's Issues and MRs with the host's glab, each body signed with the host's marker; under `personal` the workers' glab only reads. A `context` Ticket may call only `gitlab_reply` |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently. Only a Group Ticket's worker Session registers `orchestrator_group_message`, and `gitlab_*` calls use the Ticket's repository and its own repository's Threads; a review reported with `mr_number` or `pr_number` is read from the Ticket's repository.

The execution environment section of a worker's prompt lists its variables: a multi-repository Ticket's include `DSH_SUPERAGENT_REPO_ID`, `DSH_SUPERAGENT_REPO_ROLE` and `DSH_SUPERAGENT_REPO_PROJECT`; a Group Ticket's also `DSH_SUPERAGENT_GROUP_ID`, `DSH_SUPERAGENT_GROUP_NAME` and `DSH_SUPERAGENT_GROUP_DIR`; and a GitLab Ticket's `DSH_SUPERAGENT_GITLAB_PROJECT` and `DSH_SUPERAGENT_GITLAB_PROJECT_ID` name its repository. The full table and its conditions are in [003 Execution](003-execution.md#execution-variables).

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill, todo and subagent tools. A person may grant more of the profile's tools in the Execution settings (`executor.extraTools`), and the main Session more than its own (`eval.extraTools`), such as a memory plugin's; only the panel can change these lists, and Sessions set their restriction again when the lists or the profile's tools change, so a grant applies from a running Session's next step. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch. An accept that created a Group also returns `group` (`groupCard`) and `ticket_ids`; a single-repository accept returns neither.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`, or `prompts/forge/gitlab/admission.md` on GitLab), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- On a multi-repository deployment, `repositories`: each repository's `id`, `forge`, `project`, optional `description` and `default_branch`, and `primary`, which marks only the deployment's primary repository `main`; and, for a repository-bound Trigger, `source_repo`. Single-repository deployments have neither.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id. `orchestrator_eval_read` reads a `file` or `directory` from the repository `repo` names, defaulting to the source repository or `main`.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`. A Ticket's card adds `repo_id` and `repo_role` when the Ticket works outside `main` or belongs to a Group, and `group_id` when it belongs to one; it never carries `primary`. `groupCard` lists each repository's `repo_id`, `role`, `ticket_id`, `title`, `state`, `primary` (the Group's primary Ticket, first in order), optional `ended`, and `read`, and carries the Group's own `ended` and `outcome` once it ended. The catalog's `primary` (the deployment's `main` repository) and `groupCard.repositories[].primary` (the Group's primary Ticket) are different notions.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision, with `ticketIds` and `groupId` when an accept created a Group |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs; its card carries the repository and Group fields of a multi-repository Ticket |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` or `gitlab/…` | Original Source records, described in the Source skills; a deployment has its forge's. On GitLab, a companion repository's original puts its repository id first: `gitlab/<repoId>/merge_requests/<iid>`, `gitlab/<repoId>/issues/<iid>`, `gitlab/<repoId>/commits/<sha>/pipelines` and their subpaths, with `next_resource` keeping the prefix; the primary repository keeps the unprefixed paths |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`. There is no `group/` resource in this release: the main Session reads a Group through its `group_ended` relay, the accept answer's `group` card, and each member's `ticket/<id>` card.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action; on a multi-repository deployment also `repositories` and, for a repository-bound Trigger, `source_repo` |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |
| `group_ended` | `{ kind: 'group_ended', group: <groupCard>, tickets: [<Ticket card>], note }`, steering the main Session to send the Group's one result with any member Ticket id |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. A Group member's end produces no `ticket_ended` notice; the Group's `group_ended` relay replaces them. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, plain Input text, a note, or a peer message or ending event from another Ticket of the Group, marked as teammate data. A worker of a Group also gets the dynamic requirement group section at the end of its system prompt. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md` and its GitLab override `prompts/forge/gitlab/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI or GitLab's companion repositories (`repos`), and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub, GitLab and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.

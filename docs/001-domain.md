# 001 Domain model

This document names the concepts of dsh-superagent and the rules each one keeps. The code, the tools the agents call, the panel and the other documents use these terms and no others. Following [000 Philosophy](000-philosophy.md), the model holds only concepts the work needs, and a business need becomes an attribute of one of them.

## Flow

Work moves from Trigger to Eval to execution. A Source produces Triggers. A Trigger fans out as context to the Tickets subscribed to its Threads. A person's message that reached a Ticket this way stays with that Ticket; every other Trigger enters Eval, which decides whether it asks for new work. When Eval accepts, it creates a Ticket with a Mandate for one repository, or, when the request spans several repositories, a Group holding one Ticket for each. An Assignment hands each Ticket to an Executor, and results go back to the Source through a Channel. A Group ends when its last Ticket ends, and its result goes out once.

```mermaid
flowchart LR
  S[Source] -->|Trigger| T[Thread]
  T -->|batch| E[Eval]
  T -->|Subscription fan-out| K[Ticket]
  E -->|accept: one Ticket, or a Group with one Ticket per repository| K
  E -->|ignore / unavailable| X[recorded]
  E -->|accept several repositories| G[Group]
  G -->|one Ticket per repository| K
  P[Policy change] -->|notice| K
  K -->|Assignment| W[Executor]
  K -->|Channel| S
  K -->|ends; the last Ticket ends the Group| G
  K -->|peer Input, in a Group| K
```

## Concepts

Source, Thread, Eval, Mandate and Subscription form the core domain; the rest supports them.

| Concept | Definition | Rules it keeps | Why it exists |
| --- | --- | --- | --- |
| Source | A stream of events. A Source kind is a reusable implementation; a Source instance is one configuration of a kind: whether it runs and what it listens to | Holds its read position and its own bot identity. Defines what counts as an event, including conditions that only hold over time. Drops the bot's own messages and Triggers outside what it listens to before they enter the domain. Translates each Trigger into the Threads it belongs to and the Channel addresses to reply on | A restart must not replay events |
| Trigger | One immutable event with the Source's own metadata, such as its actor | Belongs to one or more Threads. Accepting a Trigger twice creates one Ticket. A Trigger of a Source that can name its repository also names it, so a request from it belongs to that repository's Threads | The unit of audit and of idempotence |
| Thread | Triggers in time order; the Source defines which Triggers form one Thread | At most one Eval runs on it at a time. It may have several Tickets. It holds its Subscriptions, the running Eval and its Decision history | Gives Eval a consistent view and its context |
| Correlation | The relation between Threads that one Trigger belongs to | Adds context; never routes | Lets Eval follow related evidence |
| Channel | The write side of a Thread; the Source defines its addresses | A Thread may have several Channels; a Ticket holds a set of them | Acknowledgements, replies, pull requests and resolved reviews are all writes |
| Policy | The versioned assessment rules and each Source's part: who may originate work through that Source, in that Source's own identities, how the list is synchronized, and which bots may make candidates. A rule may name the Source kinds it applies to; without them it applies to every Source | The Policy version covers the rules, the accept mode and the Source parts. An assessment judges the enabled rules applicable to its candidate's Source, and an inferred Mandate needs its matched rules still enabled and applicable before it resumes. A change that bears on a live Ticket, such as a change to a rule it was accepted under, is delivered to its Assignment; it does not revoke Mandates. Identities on different Sources are never mapped to each other | When the rules change, a running Eval must be discarded |
| Repository | A code repository the deployment works on: a stable id, its forge and Source, its project path, and a description for choosing it | A deployment has one primary code host; a GitLab-primary deployment may also add a Gerrit connection. The primary repository `main` belongs to the primary connection, each connection may add companion repositories, and an added Gerrit connection's primary repository has its own id (`gerrit`). Every Repository belongs to one connection and its Source. Every Ticket works in one Repository; a `change` Ticket edits it and opens or follows its review, and a `context` Ticket only reads it. An accept names only configured Repositories; an unknown one is refused | Branches, reviews, CI, files and credentials belong to one repository; the catalog lets a request choose among them |
| Eval | The judgement on a batch of Triggers, in two layers: gate and assessment | Input: the Trigger batch, a Thread snapshot, every Ticket on the Thread including ended ones, the catalogue of Repositories, and the current Policy. Output: a Decision. Holds no state | Decides whether new work starts, goes on or stops |
| Mandate | What an accept grants: the Policy version, the scope, the strength, the matched rules, the sender's identity on that Source and how the Source received the Trigger | Immutable; wider scope means a new Ticket. A Ticket's end does not end it: only a person's stop withdraws it, and a Policy that no longer holds it revokes it. Revalidated against the current Policy before an ended Ticket resumes, including whether each matched rule still applies to the Ticket's Source | States why the work may be done, and how far it may go |
| Ticket | A unit of authorized work in one repository | Only Eval creates one. One accept creates one Ticket when it names one repository, or one Ticket per repository of a Group when it names several. Refers to its Mandate; holds its Channels and Inputs; records its Repository and, in a Group, its role and the Group. Goes open → ended, and back to open when a person's message on one of its Threads resumes it, unless a person stopped it, or it ended merged or closed and the message does not address the agent. Defines its own state instead of following the Executor's | Owns the execution and its reports |
| Group | The Tickets of one request that spans more than one repository, in declared order | Only Eval creates one, in the same accept as its Tickets, and only when the accept names more than one repository. Its first Ticket is primary: it owns the source Threads, acknowledges the request once and carries the group's result; the other Tickets follow those source Threads for context only. A Ticket belongs to at most one Group. Each Ticket ends on its own; the Group ends when every Ticket ended, with the common outcome, `completed` when all are `completed` or `merged`, else `mixed`. A person resuming an ended Ticket reopens the Group. After the Group ends, its result may be sent once, by any Ticket's id, to the primary Ticket's source conversation. Its Tickets exchange peer Inputs: a worker's message to a teammate, and the fact that a teammate ended | One request often spans repositories; each Ticket keeps one repository, directory and worker, while the Group gives the work one end and one result |
| Assignment | The binding of a Ticket to one Executor instance | A Ticket has several over time. Goes pending → running → ended independently of the Ticket. Each Ticket of a Group has its own Assignment, Executor Session and directory, so a Group with several Tickets holds one worker slot for each. Only its final report may end the Ticket on the Executor's side | The Executor is outside the domain, but who executes must be inside it |
| Subscription | A many-to-many relation between Tickets and Threads, held by the Thread | A matching Trigger fans out to every live subscribed Ticket, with no check of who sent it; a person's message that reaches a Ticket this way takes no Eval. A Thread an Executor follows for context reaches its Ticket the same way, but lends it no authority and does not resume it. In a Group, only the primary Ticket subscribes to the source Threads as their owner: a follow-up there is the primary worker's to decide, and only it may acknowledge there. The other Tickets subscribe to the same Threads for context only: later messages reach them as context, but they own no follow-up, are never resumed there and cannot acknowledge there. A Ticket's own review Thread reaches only it. An ended Ticket keeps its Subscriptions, including that of a pull request or change that closed or merged: a person's message resumes it under the same Mandate, with no Eval or Decision, except that after a merge or close only a message that addresses the agent resumes it; an unaddressed message there never reaches that Ticket's Executor, and when no other Ticket owns it, it goes to Eval instead. Messages from bots and CI do not reach it, since its Executor reads its Threads again when it resumes. A Ticket a person stopped receives nothing. The main Session attaches a Thread to an existing Ticket only when its message points at that Ticket explicitly. A person can drop every Subscription on a Thread; an Executor can drop only its own Ticket's Subscription to a Thread it finds unrelated, except the Thread its Ticket started on and a Thread a Source made it follow, such as its pull request's | Later discussion reaches the Executor without anyone mentioning the agent again |

Several code hosts in one deployment are several connections: the primary forge (`github`, `gitlab` or `gerrit`), when GitLab is primary an optional Gerrit connection added beside it, and additional GitLab servers configured in the GitLab Source. Each connection has one account and one Source: the GitLab Source may own several GitLab connections, one per server, while GitHub and Gerrit have one each in this version. A Ticket's repository names its connection and forge, and its worker prompt, write tools, review parameter and reading resources follow that forge; a GitLab Ticket's commands, credentials and links follow its repository's server. The main Session follows the primary forge and knows the active connections. A GitLab primary supports several GitLab servers and an added Gerrit connection; a Gerrit primary does not compose a GitLab connection.

A person is not a domain concept. A Trigger carries its actor's identifier as the Source gives it. An allowed list is a Source's part of the Policy, in that Source's identities. That one person has accounts on several Sources is prompt text that the agents read when they need it.

The Executor, with its Sessions and directories, is outside the domain and connects through Assignments. A Group's shared directory is the Executor's as well: the Group records its path, and the host creates and keeps the directory. A Group adds no Executor of its own; each of its Tickets has one, and the Tickets coordinate through peer Inputs and their shared directory.

Aggregates: a Source holds its read position. A Thread holds its Subscriptions, its running Eval, which runs serially and merges Triggers that arrive meanwhile into the next batch, and its Decision history. A Ticket holds its Assignments, Channels and Inputs, and refers to Decisions by id. A Group holds its Tickets, the trigger batch it was created from, and its end once it ended.

## Rejected concepts

| Rejected | Reason |
| --- | --- |
| One Executor working across several repositories | DSH binds a worker's directory to one repository: the repository's `AGENTS.md`, skills and git credentials load from the working directory's `.git`, so one worker would switch directories, mix their context and need one directory per repository anyway. A Group gives each repository its own Ticket, Executor Session and directory, and coordinates through peer Inputs and a shared directory |
| Several Executors in one Ticket | Assignment, Executor Session, report, follow-up ownership and the Ticket's end rules all bind one Executor to one Ticket; several Executors in one Ticket would rewrite that lifecycle. A Group keeps every Ticket bound to one Executor and one repository |
| A Group for every accept, a single repository included | It would change every existing Ticket id, card, environment variable and end notice, and put single-repository work through a new layer for no gain. One repository stays a lone Ticket; a Group is the container of a multi-repository request |
| A Principal or Membership as an entity, or mapping identities across Sources | A person is Trigger metadata; an allowed list is a Source's part of the Policy; a cross-Source mapping is prompt text |
| Eval scheduling its own delayed Triggers | A condition that needs waiting is an ordinary Source, so Eval never depends back on Sources |
| Waiting or revoked Eval states | Waiting belongs to Sources; an Eval that runs out of time queues its Triggers again, or ends `unavailable` |
| At most one live Ticket per Thread | One Thread can carry several independent pieces of work; the assessment avoids duplicates from the Ticket list |
| An "append to Ticket" Decision | Appending is Subscription fan-out and needs no Eval |
| Admission checks on Subscriptions | A Subscription covers the whole Thread; the Mandate separates authorization from context |
| Correlation that routes | Subscriptions route; Correlation only adds context |
| Ticket state that follows the DSH Session | A Ticket can be handed off, resumed, or run by several Executors, so it defines its own state |
| An Executor declaring that a person asked it to stop | Only Eval decides the strength of an end |
| Cancelling running Tickets on a Policy change | A cancelled change leaves half-finished work; the change is recorded and delivered instead |
| Locking all of an Executor Session's tools when it fails or blocks | It would refuse a person working directly in the Session, and the report after recovery; pausing automatic input is enough |
| Inferring "waiting on a person" from a report's free text | The classification needs structured facts; the Executor asks through a structured field |

## What is reusable

The concepts above and their rules are reusable. The Source implementations, the Policy contents, the Executor and the Channel implementations belong to a deployment. Each Source keeps its own words internally, such as message, chat or notification, and translates them into Triggers.

| Part | In this repository |
| --- | --- |
| Source | Feishu: live events, history recovery, polling of subscribed topics. GitHub: notifications, subscribed Issues and pull requests, CI changes, pull requests merged or closed, and, where its receive switches are on (comments by default), every new Issue, pull request and comment in the repository and the default branch's CI. GitLab: polling of the configured project's and, when companion repositories are configured, each repository's Issues, merge requests, comments, CI and default-branch pipelines. Gerrit: polling of the configured project's and, when companion projects are configured, each project's addressed change messages and inline comments and, when the Source's `observeComments` switch is on (on by default in new settings), its ordinary human change messages and inline comments, plus the submitted or abandoned state of followed changes. Feishu Project: polling of watched views and, if switched on, 我的待办, for new work items, and of the comments of watched and subscribed work items |
| Policy | Assessment rules and the Source kinds each applies to, and each Source's allowed list, its sync, its bot list and its admission table |
| Executor | A DSH Executor Session and a directory per Ticket, a shared directory per Group, in an execution environment whose variables the Executor and the Sources register; for Gerrit, the host prepares each Ticket directory from its own mirror, since workers hold no Gerrit credential |
| Channel | Feishu topic replies, GitHub comments and review thread replies, GitLab notes and discussion replies, Gerrit change messages and inline replies, Feishu Project comments posted under the operator's account with a signature line |

## Glossary

A reference list of the terms this and the later documents use, with their Chinese names; the later documents explain the terms not introduced above. The panel shows one language at a time; its (?) button opens this glossary with both languages. The messages agents send to people on a code host and Feishu use plain language, not these terms.

| Term | 中文 | Meaning |
| --- | --- | --- |
| Agent | 智能体 | The automated team member dsh-superagent runs, acting on Sources through identities such as a GitHub, GitLab or Gerrit account and a Feishu bot |
| Main Session | 主 Session | The DSH Session that evaluates Triggers, accepts and dispatches Tickets, and replies; `orchestrator` in code and prompts |
| Executor Session | 执行器 Session | The DSH Session an Executor runs for one Ticket; `worker` in code and prompts |
| Source | 来源 | A stream of events: a kind that a plugin provides, plus one instance configuration |
| Trigger | 触发 | One immutable event from a Source |
| Thread | 线程 | Triggers in time order; the unit within which Evals run one at a time |
| Correlation | 关联 | The relation between Threads that share a Trigger; it adds context only |
| Channel | 渠道 | The write side of a Thread |
| Policy | 策略 | The versioned rules for accepting work, and each Source's part of it, such as who may ask for work there |
| Policy version | 策略版本 | The identifier of one combination of rules, Source parts and accept mode; every Mandate records it |
| Eval | 评估 | The process that turns a batch of Triggers into a Decision |
| Gate | 准入 | The deterministic first layer of Eval: who may originate work, and with what strength |
| Assessment | 研判 | The model's judgement during Eval |
| Decision | 决定 | The result of Eval |
| Mandate | 授权 | What an accept grants: strength, scope and the Policy version it relied on |
| Ticket | 工单 | A unit of authorized work |
| Group | 需求组 | The Tickets of one request that spans several repositories: one Ticket per repository, the first primary and sending the group result. Its primary Ticket owns the source Threads and acknowledges the request once; a person resuming an ended Ticket reopens the Group |
| Repository | 仓库 | A code repository a Ticket works in; each repository of a requirement group has one Ticket, the first being the primary repository. A deployment has a primary repository, `main`, and per code-host connection optional companion repositories; an added Gerrit connection brings its own primary repository, which has the id `gerrit` |
| Repository role | 仓库角色 | What a Ticket does in its repository: `change` (改动) edits it and opens or follows its review; `context` (只读参考) reads it for reference only |
| Assignment | 派工 | The binding of a Ticket to one Executor instance |
| Subscription | 订阅 | The relation between a Ticket and a Thread |
| Fan-out | 扇出 | Delivering Triggers of a subscribed Thread to a Ticket as context |
| Executor | 执行器 | The port that runs Assignments: one Executor Session and one directory per Ticket |
| Execution environment | 执行环境 | Where Executor Sessions and the prepare command run: variables that the Executor and the Sources register, each with a key, a value and a description |
| Report | 报告 | The state an Assignment reports to its Ticket |
| Attention | 待人工决定 | A question on a Ticket that waits for a person's answer |
| Disposition | 去向 | The record of a Trigger being filtered, evaluated or fanned out |
| Input | 输入 | Context delivered to a Ticket: fanned-out Triggers, Policy changes, resumes, text and peer messages |
| Scope | 范围 | The work a Mandate allows |
| Strength | 强度 | How strong the basis of a Mandate or an Eval is |

| Group | Values |
| --- | --- |
| Decision | accept 接单 · stop 停止 · ignore 忽略 · unavailable 未完成 |
| Strength | explicit 明确 · inferred 推断 |
| Assignment | pending 待启动 · running 执行中 · ended 已结束 |
| Report | progress 进展 · waiting 等待 · ready 就绪 · blocked 受阻 · failed 失败 · dropped 无需处理 |
| Repository role | change 改动 · context 只读参考 |

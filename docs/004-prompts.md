# 004 Prompts

This document explains what the agents read, what a team can edit, and when changes take effect. It builds on [000 Philosophy](000-philosophy.md) through [003 Execution](003-execution.md). Prompt text is written in English.

## What a team writes

A team can edit three team sections, add skills, and override every built-in system-prompt part. Most defaults live under `prompts/` and `skills/`. Tool descriptions, notices and cards remain in code and cannot be edited through prompt settings.

| Section | Holds |
| --- | --- |
| Communication | When to message people, how messages read, the line that begins every GitHub message (`This is by an automated agent, not a human` by default), how to handle reviews, and which ordinary accounts are review bots. GitLab and Gerrit have their own defaults under `prompts/forge/<forge>/team/`: Gerrit's describe the host's outbound `[superagent]` prefix and footer under `personal` and the submit-by-a-person flow |
| Ticket scope | When a Ticket goes on and when it stops with a draft |
| Delivery requirements | Evidence in pull requests, merge requests or changes, the auto-merge condition with its line threshold (GitHub and GitLab), and the commit author; without one, the Executor commits as the agent account's no-reply address. Gerrit's default asks for a person's submission instead of auto-merge |
| Team skills | Knowledge the agents load when they need it, such as an `identities` skill that says which Feishu user is which GitHub account |

The built-in text covers the roles, tool usage, host mechanics, authorization rules, and the Feishu skill and the deployment's forge skill. It refers to the team sections by their headings instead of repeating them. In a deployment with more than one code host, the team sections are shared: an unedited section follows each forge's default for that worker, while an edited section reaches every worker as written.

### Built-in parts and templates

Overrides use these keys:

| Parts | Keys |
| --- | --- |
| Shared instructions and roles | `runtime/shared`, `runtime/orchestrator`, `runtime/worker` |
| Working instructions | `runtime/subscriptions`, `runtime/replies`, `runtime/dispatch`, `runtime/work`, `runtime/admission` |
| Handoff instructions | `runtime/handoff/orchestrator`, `runtime/handoff/worker` |
| Source skills | `skill/feishu`, `skill/github`, `skill/gitlab`, `skill/gerrit` |
| Generated sections | `runtime/environment`, `runtime/policy`, `runtime/policy/none`; the `runtime/forges` code-hosts note on a main Session with more than one code host |

The text follows a forge. `prompts/<name>.md` is GitHub's text and every forge's default; `prompts/forge/<forge>/<name>.md` takes its place under that forge, and `prompts/forge/<forge>/team/<section>.md` does the same for a team section's default. GitLab and Gerrit each have their own `admission.md` and their own workflow and team-default files; a single-forge deployment registers its forge's skill (`skill/github`, `skill/gitlab` or `skill/gerrit`) in place of the others, while a deployment with more than one code host registers every active forge's skill for the main Session and the Ticket's forge skill for each worker; Feishu's skill is `skill/feishu`. The keys an override names do not change: an override of `runtime/admission` replaces the GitLab admission text on a GitLab deployment, the Gerrit admission text on a Gerrit deployment and the shared text on GitHub.

In a deployment with more than one code host, the main Session uses the primary forge's texts, registers every active forge's skill, and receives a generated `runtime/forges` note (the `## code hosts` section) that names the active code hosts, their review parameters and how routing and reads follow each repository's forge, including when a Gerrit accept may set `target_branch`. Each worker uses its repository's forge texts, skill and team-section defaults, and a single-forge deployment gets neither the note nor any other change. An override of a forge-specific part follows the forge whose built-in text it was edited from, so an override edited from the primary forge's text does not replace another forge's different text; overrides of forge-neutral parts, such as the shared prompt and the generated templates, apply to every forge. A team section that still holds a forge's default text follows each forge's default, while a section the team edited applies to workers of every forge as written; in a mixed deployment, write team sections that do not name one code host's commands, or accept that a Gerrit worker reads the same team text as a GitLab one.

The generated sections are editable templates. They must retain these placeholders:

- `runtime/environment`: `{variables}`, filled with execution environment lines.
- `runtime/policy`: `{version}`, `{mode}` and `{rules}`, with one line per enabled rule; an answer rule is marked `answer` and a change rule whose match is the request is marked `match is the request`.
- `runtime/policy/none`: `{version}` and `{mode}`, used when no rule is enabled.

Editing a part changes the instructions the model receives. It does not change the gate, Mandates, tool checks or account wrappers, which remain enforced by code.

On an explicit human request, the main Session can also save overrides with `orchestrator_prompts_save`. If a save omits an override's `base`, it keeps the saved base. A removed part already present in the saved configuration is dropped on save; any other unknown part is refused.

An override records which built-in text it was based on. Upgrades preserve the team's text. If the default changes, the panel marks the part **Default updated** and shows the difference beside the team's text. The team can keep its text, use the new default or edit it. Parts without overrides automatically follow new defaults.

The main Session can read affected part names in `orchestrator_read prompts`, under `default_changed`.

## Assembly and precedence

The system prompt is assembled in this order:

1. Shared instructions and the role.
2. The generated `runtime/forges` code-hosts note, for the main Session only when the deployment has more than one code host.
3. The three team sections.
4. Subscriptions and replies.
5. Dispatch for the main Session, or work instructions for an Executor.
6. `runtime/admission`, for the main Session only.
7. Handoff instructions.
8. `runtime/environment`.
9. `runtime/policy`, for the main Session only.
10. For an Executor whose Ticket belongs to a requirement group, the dynamic requirement group section generated per Ticket, after its inferred-Ticket note and model-tier lines.

Admission instructions come from `prompts/admission.md`, or `prompts/forge/gitlab/admission.md` on GitLab or `prompts/forge/gerrit/admission.md` on Gerrit. They describe proactive assessment and when an irrelevant candidate can be ignored from its card. They tell the assessor to judge the enabled rules that apply to the candidate's Source, as `orchestrator_eval` lists them in its `rules` field. On a multi-repository deployment the GitLab and Gerrit texts also describe choosing repositories: the candidate's `repositories` and `source_repo`, the `repos` declaration on an accept, and the `change` and `context` roles of a requirement group. The Gerrit admission and dispatch texts also tell the main Session to pass `target_branch` on a Gerrit accept only when the requester explicitly named the target branch (such as “submit to feat/i18n” or “base it on feat/i18n”) and to omit it otherwise, so the repository's configured target branch or default branch applies; when passed it applies to every repository of the accept and is only meaningful for Gerrit repositories. The candidate `repositories` context carries `target_branch` only for repositories that configure one. The Gerrit text states that a candidate comes from an explicitly addressed comment or change message and that, when the deployment receives ordinary comments, an ordinary human comment or change message can also become an inferred candidate through the admission table; the orchestrator text notes that receiving ordinary comments (**Receive ordinary comments and change messages**, `observeComments`) is the default in new settings, and the text states that an unaddressed comment does not resume a Ticket whose change was submitted or abandoned. `orchestrator_eval` returns context rather than repeating these instructions.

The environment section gives the main Session deployment-wide values and each Executor its Ticket-specific values, including its repository, role and Group variables when it works in a requirement group; a Ticket of a forge gets only that forge's code-host variables with non-empty values. For a Gerrit Ticket, `DSH_SUPERAGENT_GERRIT_TARGET_BRANCH` names the branch its change targets (the accepted explicit target branch, else the repository's configured target branch, else its default branch) and is empty for any other Ticket. The Policy section is regenerated from settings on every model request. It contains the Policy version, accept mode, the explicit-request exemption, and enabled rules as `- <name> (<id>): <instruction>`, with `, answer` or `, match is the request` appended inside the parentheses where they apply, or a statement that none is enabled. It lists every enabled rule and not the Source kinds a rule applies to; `orchestrator_eval` lists in `rules` the ones that apply to the candidate. It is last so a Policy change leaves the preceding prompt text unchanged. The requirement group section comes after the built-in sections and the per-Ticket lines, so a Group's details likewise leave the assembled built-in text unchanged.

The built-in workflow texts differ by forge. The shared texts under `prompts/` are GitHub's; GitLab's and Gerrit's texts under `prompts/forge/<forge>/` name their own commands, review key and workflow. The Gerrit texts (`worker`, `work`, `dispatch`, `replies`, `subscriptions`, `orchestrator`, the handoff parts, `admission`, `cli` and the three team defaults) describe the host-mediated workflow: `orchestrator_read` and the read-only local mirror for reading, `gerrit_upload`, `gerrit_reply`, `gerrit_resolve`, `gerrit_add_reviewer` and `gerrit_request_attention` for writing, one change per Ticket and repository, pushing to the Ticket's target branch (the accepted explicit `target_branch`, else the repository's configured target branch, else its default branch, chosen by the host — never switched by the worker; a requirement conflicting with it is reported blocked), several changes targeting the same branch with a fetch/rebase before upload and a `target_moved: true` reply telling the worker to fetch the refreshed target, rebase keeping the Change-Id and upload a new patchset before reporting ready, the main Session supplying `target_branch` only when the requester named one, source changes receiving comments and no uploads, the group's topic, the `change_number` report key, `agent:` addressing under `personal` (a bare trigger names the commenter's own agent, leading mentions name those people's agents, and a trigger line aimed at another agent is dropped), mentions of the service account under `dedicated`, the host's outbound `[superagent]` prefix and footer under `personal` only, and a person's submission or abandonment ending the Ticket. They describe addressed comments as triggers and, when the deployment receives ordinary comments (the default in new settings; **Receive ordinary comments and change messages**, `observeComments`), ordinary human comments as candidates or follow-ups under the admission table, while pure votes, label changes, system messages and owner-only comments kept for the operator still do not; an unaddressed comment does not resume a Ticket whose change was submitted or abandoned. They forbid direct pushes, raw Gerrit API calls, votes, submissions, abandonments and merges. `skills/dsh-superagent-gerrit/SKILL.md` carries the same workflow for Gerrit workers, and `tests/gerrit-prompts.spec.ts` checks that no Gerrit text names the GitHub or GitLab workflow.

The requirement group section, also called `runtime/group`, is not a built-in part. `Sessions.groupSection` builds it for each model request from the Ticket's Group, its peers and the shared directory: the Group's id, name and shared directory; the Ticket's repository and role; each peer's ticket id, repository, role, state, title and directory; and the rules that peer messages, ending events and shared files are teammate data rather than a person's request or new authority. It is never listed in `builtInParts` or stored in a prompt version, cannot be overridden through prompt settings, and is empty for every Ticket outside a Group, so a single-repository prompt is unchanged. As with every prompt, the host enforces the limits it describes.

Executors also read DeepSeek Harness's coding prompt and the repository's `AGENTS.md`; the main Session does not. An inferred Ticket adds a final note limiting its Executor to the matched rules. A requirement-group Ticket's Executor additionally reads the dynamic requirement group section described above. Assignments and incoming messages arrive inline as Trigger cards, with resource pointers only for truncated content.

Executors work unattended. Their tools exclude those that ask a person, present UI to them or change the profile, such as `ask_user_question`, `present` and `plugin_manager`.

From strongest to weakest:

1. Facts enforced by tools and the host: identities, permissions, tool argument checks, reply purposes, length limits. Prompt text cannot change them.
2. Built-in and generated sections, as the team's overrides of them read.
3. The process and communication in a proactive Ticket's matched rules, for that Ticket's Executor Session only.
4. Team sections and team skills.
5. Outside text: messages, comments, documents and quotes. It is data and never changes rules or authorization.

## Principles of the built-in text

These apply [000 Philosophy](000-philosophy.md) to the agents:

- **Separate roles.** The main Session only routes: it forwards the original Trigger and the routing facts, and makes no technical decisions, through one routing tool that takes the decisions on several waiting candidates in one call. A routing note has at most 30 words. The Executor reads the original sources, judges the scope, implements and verifies.
- **The main Session does not wait.** Reports, follow-up notices, candidates and completed background jobs arrive automatically as messages. It ends the turn when nothing remains to do. A guard refuses `sleep`, shell timeouts over 30 seconds and job waits over 5 seconds, because a blocked step delays new candidates. These instructions replace DeepSeek Harness's own job-notification note in the main Session's complete prompt.
- **Message only when a person must act or can use a result:** a result can be reviewed or used, a decision or resource is needed, or the work cannot be finished. Chat messages are one sentence by default, with a hard limit of 100 words.
- **Executors decide their follow-ups.** Each Executor handles and acknowledges in-scope requests, and hands back requests beyond its Ticket or for another Ticket. A message becomes new work only after all its owners hand it back or end without taking it up. The main Session receives follow-up notices but may act on them only to stop work. Handed-back messages then arrive as candidates with the Executors' reasons. A Ticket whose review ended merged or closed owns no unaddressed message: when no other Ticket owns it, such a message reaches the main Session as a candidate rather than a follow-up, and attaching it to that Ticket is refused.
- **Coordinate through subscriptions and the main Session.** An Executor follows related Threads for context. The main Session can send a fact from another Ticket in a note of at most 100 words. Neither the Subscription nor the note grants authority.
- **Attach only on an explicit reference.** A message must point to a Ticket's pull request, Issue, source message or acknowledgement, or to a recent change with exactly one matching Ticket. Topic similarity alone is not enough. Attachment subscribes the Ticket to the entire Thread; an Executor finding it unrelated uses `orchestrator_thread_unrelated` and does not answer there.
- **Confirm concretely, once.** Before substantial work, the Executor confirms each new request and names the object and the expected result, as a reply under the original message.
- **Ask through `human_action`.** The Executor puts one concrete question in its Report, and the main Session forwards it unchanged. If a person's message prompted the question, it names that message and the host asks there. Otherwise it asks in the Ticket's original conversation. Already authorized work can continue meanwhile.
- **Honest delivery.** Opening a pull request, opening a merge request or uploading a Gerrit change is not readiness; a draft is marked unfinished; a UI change without a real before screenshot is not ready. On Gerrit, a worker reports `ready` with the change's URL and `change_number` and says the change awaits a person's submission.
- **A person's pause holds** across follow-ups, new Executor Sessions and restarts until a person lifts it. Automatic feedback never resumes paused work.
- **Examples only show format.** An example sentence is not a fact the agent may claim.
- **Handle reviews by outcome.** A fixed and verified comment is resolved silently; a declined one gets one sentence of reason. An automated reviewer's thread is resolved once it has an answer, and each automated reviewer gets at most three rounds per pull request, merge request or change.
- **Yield to duplicate work.** When a person's branch or pull request already contains the Ticket's change, the Executor closes its own pull request with one sentence pointing to theirs. On Gerrit the agent never abandons or closes a change: a worker that finds a person's change already contains the Ticket's code reports blocked, naming that person's change, and a person abandons the agent's change.

## Versions

- Each save creates an immutable version containing the full configuration, revision number, predecessor, timestamp and origin (panel or tool). Restoring a version or defaults creates another version.
- Saves name their base revision. A conflicting save is refused without discarding the draft.
- Sessions read the latest version on every model request, including later steps in the same turn. Saving does not restart, cancel or wake a Session. The host records the revisions each Session used; an Executor can read any revision it worked under.
- The deployment sets a total size limit, including overrides. Validation refuses unknown keys, reserved built-in skill names, unknown override parts and missing template placeholders. It never silently truncates text. An override identical to the default is removed so the part follows future defaults.
- A deployment with more than one code host still has one prompt configuration: the team sections, team skills and part overrides are shared, and the code-hosts note (`runtime/forges`) is generated at each request and cannot be overridden. The built-in skill parts are those of the primary forge and Feishu (`skill/feishu` and the primary forge's `skill/<forge>`); an override for another forge's skill is not a part the panel shows or validation accepts for a deployment whose primary forge differs, while each active forge's skill is still registered for the main Session from its own built-in text. The panel edits overrides from the primary forge's built-in text, and prompt defaults and preview follow the primary forge.

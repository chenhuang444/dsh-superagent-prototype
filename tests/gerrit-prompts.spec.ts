/**
 * A Gerrit deployment's built-in texts: each file under prompts/forge/gerrit takes the place of the shared file of its name,
 * and what Gerrit Sessions read names no GitHub or GitLab workflow. The texts are read from their files, so this spec holds
 * before the runtime registers the Gerrit forge; when it does, the composed prompts and skill are checked as well.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { forgePromptFile, forgeTexts, useForgeTexts } from '../src/app/context.ts'
import { builtInParts, composePrompt, composeSkill, defaultPrompts } from '../src/app/prompts.ts'
import { promptFile } from '../src/app/skill-files.ts'
import { packagePath } from '../src/infra/paths.ts'

afterEach(() => { useForgeTexts('github') })

/** The words of the GitHub and GitLab workflows, which no Gerrit text may use; `agent:`, `[superagent]` and "merge" are Gerrit's own. */
const FORBIDDEN_WORDS = /\bgh\b|GitHub|github\.com|GitLab|gitlab\.|\bglab\b|pull request|\bPRs?\b|\bMRs?\b|mr_number|pr_number|DSH_SUPERAGENT_GITLAB|DSH_SUPERAGENT_GITHUB|\[bot\]|refs\/pull|refs\/merge-requests|merge[ _-]requests?/i
const forbiddenWord = (text: string): string | undefined => text.match(FORBIDDEN_WORDS)?.[0]
/** The shared Feishu skill, which every forge reads, names "a related issue or PR" generically; nothing else in it is GitHub's. */
const FEISHU_SHARED = 'creating a related issue or PR'
const gerritWord = (text: string): string | undefined => forbiddenWord(text.replaceAll(FEISHU_SHARED, ''))

/** Every Gerrit override, by its path under prompts/forge/gerrit and without `.md`. */
const GERRIT_OVERRIDES = ['worker', 'orchestrator', 'work', 'dispatch', 'replies', 'subscriptions', 'admission', 'cli',
  'handoff', 'handoff-worker', 'team/communication', 'team/scope', 'team/delivery'] as const
type GerritText = typeof GERRIT_OVERRIDES[number]
const GERRIT_SKILL_PATH = packagePath('skills', 'dsh-superagent-gerrit', 'SKILL.md')
/** A Gerrit prompt file as the runtime renders it, read without depending on the forge being registered. */
const GERRIT_TEXTS = new Map<GerritText, string>(GERRIT_OVERRIDES.map(name => [name, forgePromptFile(name, 'gerrit')]))
const text = (name: GerritText): string => GERRIT_TEXTS.get(name)!
/** The skill's own front matter and body, parsed as skill-files.ts does. */
const SKILL_RAW = readFileSync(GERRIT_SKILL_PATH, 'utf8').replaceAll('\r\n', '\n')
const SKILL_MATCH = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n\n([\s\S]*)$/.exec(SKILL_RAW)
const SKILL_NAME = SKILL_MATCH?.[1] ?? ''
const SKILL_DESCRIPTION = SKILL_MATCH?.[2] ?? ''
const SKILL_BODY = SKILL_MATCH?.[3] ?? ''
/** The rendered paragraph that starts with `prefix`; promptFile keeps one source paragraph per line. */
function paragraph(content: string, prefix: string): string {
  const found = content.split('\n').find(line => line.startsWith(prefix))
  if (!found) throw new Error(`No rendered paragraph starts with ${JSON.stringify(prefix)}`)
  return found
}
/** Whether the runtime has registered the Gerrit forge skill and built-in parts; false until the lead's wiring lands. */
const GERRIT_PARTS = (() => { try { return builtInParts('gerrit') } catch { return undefined } })()
const GERRIT_REGISTERED = !!GERRIT_PARTS && Object.hasOwn(GERRIT_PARTS, 'skill/gerrit')

it('replaces only shared files, each by its own name', () => {
  const root = packagePath('prompts', 'forge', 'gerrit')
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort()
  expect(files).toEqual([...GERRIT_OVERRIDES].map(name => `${name}.md`).sort())
  for (const file of files) expect(existsSync(packagePath('prompts', file)), file).toBe(true)
  for (const name of GERRIT_OVERRIDES) expect(forgePromptFile(name, 'gerrit'), name).toBe(promptFile(`forge/gerrit/${name}`))
  // A file with no Gerrit override keeps reading the shared text.
  expect(forgePromptFile('shared', 'gerrit')).toBe(promptFile('shared'))
  expect(forgePromptFile('handoff-orchestrator', 'gerrit')).toBe(promptFile('handoff-orchestrator'))
})

it('gives every Gerrit prompt and skill text that names no GitHub or GitLab workflow', () => {
  // The detector catches the workflow words this test exists to exclude, and lets Gerrit's own words through.
  for (const sample of ['run gh pr list', 'open a merge request', 'GitLab', 'GitHub', 'mr_number', 'pull request'])
    expect(forbiddenWord(sample), sample).toBeDefined()
  expect(forbiddenWord('agent: **[superagent]** at a merge of changes')).toBeUndefined()

  for (const name of GERRIT_OVERRIDES) {
    expect(text(name).trim().length, name).toBeGreaterThan(0)
    expect(forbiddenWord(text(name)), name).toBeUndefined()
    // Gerrit resources are single-page; a worker must never wait for a next_resource field.
    expect(text(name), name).not.toContain('next_resource')
  }
  expect(SKILL_BODY).not.toContain('next_resource')
  expect(SKILL_MATCH, 'SKILL.md front matter').not.toBeNull()
  expect(SKILL_NAME).toBe('dsh-superagent-gerrit')
  expect(SKILL_DESCRIPTION.trim().length).toBeGreaterThan(0)
  expect(SKILL_BODY.trim().length).toBeGreaterThan(0)
  expect(forbiddenWord(SKILL_RAW), 'SKILL.md').toBeUndefined()
})

it('tells Gerrit Sessions the host-mediated change workflow and the actions a worker never takes', () => {
  const worker = text('worker'), work = text('work'), delivery = text('team/delivery'), cli = text('cli')
  const communication = text('team/communication'), subscriptions = text('subscriptions'), skill = SKILL_BODY

  // Host tools only: read through orchestrator_read and the local mirror; write only through the gerrit_* tools.
  for (const tool of ['gerrit_upload', 'gerrit_reply', 'gerrit_resolve', 'gerrit_add_reviewer', 'gerrit_request_attention'])
    expect(worker, tool).toContain(tool)
  expect(worker).toContain('Write to Gerrit only with the gerrit_* tools')
  expect(delivery).toContain('gerrit_add_reviewer')
  expect(delivery).toContain('gerrit_request_attention')
  expect(worker).toContain('there is no Gerrit CLI for workers')
  expect(worker).toMatch(/never run git push/i)
  expect(worker).toMatch(/never call Gerrit's REST API/i)
  expect(worker).toContain('orchestrator_read')
  expect(worker).toContain('gerrit/changes/<n>')
  expect(worker).toContain('$DSH_SUPERAGENT_GERRIT_MIRROR')
  expect(cli).toContain('There is no Gerrit CLI for workers')
  expect(cli).toContain('no Gerrit credential')
  expect(cli).toMatch(/never call Gerrit's REST API or run git push/i)
  expect(cli).toContain('gerrit/changes/<n>')
  expect(cli).toContain('next_offset')
  expect(cli).toContain('single-page')
  expect(skill).toContain('There is no Gerrit CLI for workers')
  expect(skill).toMatch(/never run `git push`/)
  expect(skill).toContain('gerrit/changes/<n>')
  expect(skill).toContain('$DSH_SUPERAGENT_GERRIT_MIRROR')

  // cli.md explains the Gerrit environment variables the worker works with.
  for (const name of ['DSH_SUPERAGENT_GERRIT_URL', 'DSH_SUPERAGENT_GERRIT_PROJECT', 'DSH_SUPERAGENT_GERRIT_ACCOUNT',
    'DSH_SUPERAGENT_GERRIT_IDENTITY', 'DSH_SUPERAGENT_GERRIT_TRIGGER', 'DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL',
    'DSH_SUPERAGENT_GERRIT_CHANGE', 'DSH_SUPERAGENT_GERRIT_CHANGE_URL', 'DSH_SUPERAGENT_GERRIT_TOPIC',
    'DSH_SUPERAGENT_GERRIT_TARGET_BRANCH', 'DSH_SUPERAGENT_GERRIT_MIRROR', 'DSH_SUPERAGENT_REPO_ID', 'DSH_SUPERAGENT_REPO_PROJECT',
    'DSH_SUPERAGENT_REPO_ROLE', 'DSH_SUPERAGENT_GROUP_NAME', 'DSH_SUPERAGENT_GROUP_DIR']) expect(cli, name).toContain(name)

  // One change per ticket and repository; the host adds Change-Id and topic, and uploads on the ticket branch.
  expect(worker).toContain('Commit on the ticket branch prepare created for you')
  expect(worker).toContain('Keep one change per ticket and repository')
  expect(worker).toContain('adds a Change-Id when the commit has none')
  expect(worker).toContain('$DSH_SUPERAGENT_GERRIT_TOPIC')
  expect(work).toContain('adds a Change-Id when missing')
  expect(work).toContain('sets the topic')
  expect(work).toMatch(/never run git push/)
  expect(skill).toContain('one change per ticket and repository')
  expect(skill).toContain('adds a Change-Id when the commit has none')
  expect(skill).toContain('prepares your ticket directory from its local mirror')

  // A source change receives comments only.
  expect(worker).toContain('receives comments only')
  expect(worker).toContain('never upload to it with gerrit_upload')
  expect(work).toContain('A source change receives comments only')
  expect(skill).toContain('never upload to it')

  // Never vote, Submit, abandon or restore, or edit project configuration: a person reviews and merges by submitting.
  expect(worker).toContain('Never vote')
  expect(worker).toContain('never Submit, abandon or restore a change')
  expect(worker).toContain('never modify project configuration')
  expect(worker).toContain('a person reviews, votes and submits or abandons every change')
  expect(delivery).toContain('Never vote on a change')
  expect(delivery).toContain('never Submit, abandon or restore a change')
  expect(delivery).toMatch(/a person reviews, votes and merges every change by submitting it/)
  expect(skill).toContain('never Submit, abandon or restore a change')
  expect(skill).toContain('never call Gerrit\'s REST API')

  // Votes and label changes never wake; merge/abandon ends the ticket.
  expect(text('orchestrator')).toContain('A Gerrit change ends its ticket when a person submits or abandons it')
  expect(text('subscriptions')).toContain('A verified change submission ends the bound tickets as merged, and an abandonment ends them as closed')
  expect(worker).toContain('pure votes, label changes and system messages never wake you')
  expect(worker).toContain('comments addressed to you always reach you')
  expect(worker).toContain('ordinary human comments may reach you as follow-ups')
  expect(skill).toContain('it ends as closed')
  expect(skill).toContain('the ticket ends as merged')

  // change_number reporting for the ticket's bound change.
  expect(work).toContain('with change_number')
  expect(skill).toContain('orchestrator_report')
  expect(skill).toContain('change_number')
  expect(skill).toContain('state: progress')

  // Pure votes never wake, so the change summary exposes current votes and approvals in `labels`.
  for (const [name, content] of [['cli', cli], ['skill', skill]] as const) {
    expect(content, name).toContain('When a change has votes, the summary also carries `labels`')
    expect(content, name).toContain('votes: [{ by, value, at? }]')
    expect(content, name).toContain('approved?')
    expect(content, name).toContain('since pure votes and label changes never wake the agent')
  }
  expect(skill).toContain('labels?')
  expect(worker).toContain("Read current votes and approvals in the change summary's `labels`")
  expect(work).toContain("read the change summary's `labels`")
  expect(communication).toContain("read the summary's `labels`, messages and comments")
  expect(subscriptions).toContain("the change summary's `labels` lists the current votes")
})

it('tells Gerrit Sessions the ticket target branch, how to rebase when it moves, and how routing names one', () => {
  const worker = text('worker'), work = text('work'), cli = text('cli'), admission = text('admission'), dispatch = text('dispatch')
  const skill = SKILL_BODY

  // cli names the ticket's target branch among the Gerrit environment variables and explains where the host gets it.
  expect(cli).toContain('$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(cli).toContain("the branch this ticket's change targets")
  expect(cli).toContain("the requester's explicitly named target branch")
  expect(cli).toContain("repository's configured target branch")
  expect(cli).toContain('default branch')
  expect(cli).toContain('gerrit_upload uploads the commit there')

  // Worker, work rules and skill name the variable, base the commit on the target branch and never choose or push to one.
  for (const [name, content] of [['worker', worker], ['work', work], ['skill', skill]] as const) {
    expect(content, name).toContain('$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
    expect(content, name).toContain("the requester's explicitly named target branch")
    expect(content, name).toContain("repository's configured target branch")
    expect(content, name).toContain('default branch')
    expect(content, name).toContain('never choose or switch the target branch yourself')
    expect(content, name).toContain('report blocked')
    expect(content, name).toContain('people submit them in any order')
    expect(content, name).toContain('Gerrit rebases a submission when it does not conflict')
    expect(content, name).toContain('target_moved: true')
    expect(content, name).toContain('local mirror')
    expect(content, name).toContain('git fetch origin $DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
    expect(content, name).toContain('origin/$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
    expect(content, name).toContain('another change may have landed')
    expect(content, name).toContain('new patchset before reporting ready')
  }
  // The worker rules spell out the base/target and the fetch-rebase-re-upload steps in dedicated paragraphs.
  const workerTarget = paragraph(worker, 'The target branch is $DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(workerTarget).toContain('The target branch is $DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(workerTarget).toContain('one commit is expected on top of it')
  expect(workerTarget).toContain('gerrit_upload uploads there rather than always to the default branch')
  expect(workerTarget).toContain('base your commit on it')
  expect(workerTarget).toContain('never choose or switch the target branch yourself')
  expect(workerTarget).toContain('report blocked')
  const workerRebase = paragraph(worker, 'Several changes may target the same branch')
  expect(workerRebase).toContain('people submit them in any order')
  expect(workerRebase).toContain('Gerrit rebases a submission when it does not conflict')
  expect(workerRebase).toContain('If another change may have landed')
  expect(workerRebase).toContain('git fetch origin $DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(workerRebase).toContain('origin/$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(workerRebase).toContain('target_moved: true')
  expect(workerRebase).toContain('local mirror')
  expect(workerRebase).toContain('keeping its Change-Id')
  expect(workerRebase).toContain('gerrit_upload again for a new patchset before reporting ready')
  // The skill states the same base/target and rebase workflow.
  const skillTarget = paragraph(skill, "The ticket's change targets `$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH`")
  expect(skillTarget).toContain('one commit is expected on top of it')
  expect(skillTarget).toContain('`gerrit_upload` uploads there rather than always to the default branch')
  expect(skillTarget).toContain('never choose or switch the target branch yourself')
  expect(skillTarget).toContain('report blocked')
  expect(skillTarget).toContain('target_moved: true')
  expect(skillTarget).toContain('local mirror')
  expect(skillTarget).toContain('git fetch origin $DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(skillTarget).toContain('origin/$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(skillTarget).toContain('keeping its Change-Id')
  expect(skillTarget).toContain('new patchset before reporting ready')
  // work.md carries the same target-branch guard and rebase/re-upload steps in its work rules.
  expect(work).toContain("Base the commit on the ticket's target branch ($DSH_SUPERAGENT_GERRIT_TARGET_BRANCH)")
  expect(work).toContain('report blocked if the requirement conflicts with it')
  expect(work).toContain('keeping the Change-Id')
  expect(work).toContain('gerrit_upload again for a new patchset before reporting ready')

  // Main Session routing passes target_branch for Gerrit only, when the requester explicitly named it, and it applies to the whole accept.
  for (const [name, content] of [['admission', admission], ['dispatch', dispatch]] as const) {
    expect(content, name).toContain('For a Gerrit accept')
    expect(content, name).toContain('target_branch')
    expect(content, name).toContain('explicitly named the branch the change must target')
    expect(content, name).toContain('“submit to feat/i18n” or “base it on feat/i18n”')
    expect(content, name).toContain('omit it otherwise')
    expect(content, name).toContain("repository's configured target branch")
    expect(content, name).toContain('default branch')
    expect(content, name).toContain('every repository of the accept')
  }
  const admissionTarget = paragraph(admission, 'For a Gerrit accept, pass `target_branch`')
  expect(admissionTarget).toContain('omit it otherwise (including for an answer-only accept)')
  expect(admissionTarget).toContain('Never choose a target branch from context or preference')
  const dispatchTarget = paragraph(dispatch, 'For a Gerrit accept, an accept item may also carry `target_branch`')
  expect(dispatchTarget).toContain('omit it otherwise')
  expect(dispatchTarget).toContain('Never choose a target branch from context or preference')
})

it('tells personal and dedicated Gerrit Sessions who addresses them and who signs their comments', () => {
  const worker = text('worker'), communication = text('team/communication'), skill = SKILL_BODY

  // Personal: a trigger line names whose agent it addresses; @account is for the person; ordinary comments may reach the agent when observed.
  const personal = paragraph(worker, 'When $DSH_SUPERAGENT_GERRIT_IDENTITY is personal')
  expect(personal).toContain('$DSH_SUPERAGENT_GERRIT_TRIGGER:')
  expect(personal).toContain('`agent:` by default')
  expect(personal).toContain('addresses the agents it names')
  expect(personal).toContain("with no mention it addresses the commenter's own agent")
  expect(personal).toContain('a trigger line aimed at another agent does not reach you')
  expect(personal).toContain('only @mentions the account is for the person')
  expect(personal).toContain('When the deployment receives ordinary comments, an ordinary human comment or change message on your change can also reach you without that trigger')
  // Everything the host posts is signed under personal; the prefix and footer are outbound only and never in commit messages.
  const signing = paragraph(worker, 'The host signs every comment and reply it posts on a change')
  expect(signing).toContain('[superagent]')
  expect(signing).toContain('footer')
  expect(signing).toContain('outbound signatures only')
  expect(signing).toContain('commit messages or change descriptions')
  expect(signing).toContain('does not address you')
  // Dedicated: address the service account by @ or email, and no [superagent] prefix or footer.
  const dedicated = paragraph(worker, 'Under dedicated identity')
  expect(dedicated).toContain('@$DSH_SUPERAGENT_GERRIT_ACCOUNT')
  expect(dedicated).toContain('email addresses')
  expect(dedicated).toMatch(/no `\[superagent\]` prefix or footer/)
  expect((dedicated.match(/\[superagent\]/g) ?? []).length).toBe(1)

  // The Communication section states the same signing and trigger rules.
  const commSigning = paragraph(communication, 'The host signs every comment and reply it posts on a change')
  expect(commSigning).toContain('[superagent]')
  expect(commSigning).toContain('under dedicated identity it carries neither')
  expect(commSigning).toContain('outbound signatures only')
  expect(commSigning).toContain('never put either in commit messages or change descriptions')
  const commTriggers = paragraph(communication, "A person's addressed comment wakes you")
  expect(commTriggers).toContain('Under personal identity a trigger line addresses the agents it names')
  expect(commTriggers).toContain('a trigger line aimed at another agent wakes no one here')
  expect(commTriggers).toContain('A message that only mentions the account is for the person')
  expect(commTriggers).toContain('ordinary human comment or change message on your change can also reach you as a follow-up')
  expect(commTriggers).toContain('Pure votes, label changes and system messages never wake you')
  expect(commTriggers).toContain('An unaddressed comment does not resume a ticket whose change merged or was abandoned')

  // The skill says the same.
  expect(skill).toContain('`agent:` by default')
  expect(skill).toContain('`[superagent]`')
  expect(skill).toContain('Under dedicated identity')
  expect(skill).toContain('neither `[superagent]` nor the footer')
  expect(skill).toContain('a trigger line aimed at another agent does not wake you')
  expect(skill).toContain('comments addressed to the agent always do')
  expect(skill).toContain('ordinary human comments may reach you as follow-ups when the deployment receives them')
  expect(skill).toContain('An unaddressed comment does not resume a ticket whose change merged or was abandoned')
})

it('tells Gerrit Sessions how ordinary comments, owner-only comments, merged or closed tickets and applicable rules behave', () => {
  const admission = text('admission'), orchestrator = text('orchestrator'), subscriptions = text('subscriptions'), worker = text('worker')
  const work = text('work'), dispatch = text('dispatch'), communication = text('team/communication'), skill = SKILL_BODY

  // Rules are judged per candidate Source and the payload names them; an unaddressed candidate can qualify under a rule.
  expect(admission).toContain("enabled rules that apply to the candidate's Source")
  expect(admission).toContain('orchestrator_eval returns as its rules list')
  expect(admission).toContain("Return rule_assessments with exactly one entry for every enabled rule that applies to the candidate's Source (the rules list from orchestrator_eval)")
  expect(admission).toContain('Judge an unaddressed candidate')
  expect(dispatch).toContain('no enabled rule that applies to its Source')
  // Ordinary comments become candidates/follow-ups only when the deployment receives them; pure votes, labels and system messages never do.
  expect(admission).toContain('when the deployment receives ordinary comments, an ordinary human change message or inline comment can also become an inferred candidate')
  expect(admission).toContain('Pure votes, label changes, system messages and comments meant only for the operator account')
  expect(orchestrator).toContain('When the deployment receives ordinary comments')
  // The orchestrator text names receiving ordinary comments as the default in new settings.
  expect(orchestrator).toContain('When the deployment receives ordinary comments (the default)')
  expect(subscriptions).toContain('When the deployment receives ordinary comments')
  expect(subscriptions).toContain("an unaddressed comment on a thread whose tickets all ended merged or closed is no follow-up")
  expect(worker).toContain('when the deployment receives ordinary comments')
  expect(work).toContain('when the deployment receives ordinary comments')
  expect(dispatch).toContain('when the deployment receives ordinary comments')
  // Owner-only comments stay with the operator unless the agent has joined the change.
  expect(admission).toContain('comments meant only for the operator account (unless the agent has joined the change)')
  expect(admission).toContain("a trigger line aimed at another agent never becomes a candidate")
  expect(orchestrator).toContain('a comment that only mentions the account stays with the person unless the agent has joined the change')
  expect(orchestrator).toContain('a trigger line aimed at another agent is not received')
  expect(subscriptions).toContain('a trigger line aimed at another agent is not received')
  expect(subscriptions).toContain('A comment that only @mentions the account under personal identity is for the person unless the agent has joined the change')
  expect(worker).toContain('a message that only @mentions the account is for the person, not for you')
  expect(communication).toContain('a comment that only @mentions it stays with the person unless the agent has joined the change')
  expect(skill).toContain('unless the agent has joined the change')
  // Unaddressed comments never resume merged or abandoned changes; addressed ones do.
  expect(admission).toContain('An unaddressed message does not resume a ticket whose change merged or was abandoned')
  expect(orchestrator).toContain('an unaddressed comment does not resume a ticket whose change merged or was abandoned')
  expect(subscriptions).toContain("a merged or closed ticket's unaddressed comment is assessed as an ordinary candidate")
  expect(worker).toContain('An unaddressed comment does not resume a ticket whose change merged or was abandoned')
  expect(work).toContain('an unaddressed comment resumes only an ended ticket whose change did not merge or close')
  expect(dispatch).toContain('An unaddressed comment does not resume a ticket whose change merged or was abandoned')
  expect(skill).toContain('An unaddressed comment does not resume a ticket whose change merged or was abandoned')
})

it('tells Gerrit Sessions how to work in a requirement group and who submits changes', () => {
  const worker = text('worker'), work = text('work'), communication = text('team/communication'), delivery = text('team/delivery')
  const dispatch = text('dispatch'), replies = text('replies'), orchestrator = text('orchestrator'), admission = text('admission')
  const subscriptions = text('subscriptions'), skill = SKILL_BODY

  // Every change in the group shares the group's topic; peer messages and the shared directory coordinate the group.
  for (const [name, content] of [['worker', worker], ['work', work], ['delivery', delivery], ['skill', skill]] as const) {
    expect(content, name).toContain('$DSH_SUPERAGENT_GROUP_NAME')
    expect(content, name).toContain('$DSH_SUPERAGENT_GERRIT_TOPIC')
  }
  expect(worker).toContain('host sets it on upload')
  expect(worker).toContain('one change per ticket and repository')
  expect(worker).toContain('peer messages')
  expect(worker).toContain('orchestrator_group_message')
  expect(worker).toContain('$DSH_SUPERAGENT_GROUP_DIR')
  expect(worker).toContain("continue your part when a peer's ending event wakes you")
  expect(skill).toContain('Every Gerrit change in the group shares the topic')
  expect(skill).toContain('orchestrator_group_message')
  expect(skill).toContain('$DSH_SUPERAGENT_GROUP_DIR')

  // A base or shared library change waits for a person to submit or publish it; people order cross-forge landings.
  expect(work).toContain('A base or shared library change waits for a person to submit or publish it')
  expect(work).toContain('across repositories and forges, people decide the order in which changes land')
  expect(work).toContain('a group ends only after every ticket ended')
  expect(communication).toContain('with one end notice per channel for submitted or abandoned changes')
  expect(communication).toContain('A base or shared library change waits for a person to submit or publish it')
  expect(communication).toContain('people decide the order in which changes across repositories and forges land')
  expect(communication).toContain("the main Session sends the group's result only after the group ended")
  expect(delivery).toContain('A base or shared library change waits for a person to submit or publish it')
  expect(delivery).toContain('A requirement group spanning repositories on different forges has its submit or merge order chosen by people')
  expect(delivery).toContain('never set or change the topic yourself')
  expect(skill).toContain('A base or shared library change waits for a person to submit or publish it')
  expect(skill).toContain('a group spanning repositories on different forges has its submit or merge order chosen by people')

  // Dispatch, replies, orchestrator and admission know the group lifecycle and the single result.
  expect(dispatch).toContain('requirement group')
  expect(dispatch).toContain('group_ended relay')
  expect(dispatch).toContain('any member ticket id')
  expect(dispatch).toContain('web!12')
  expect(dispatch).toContain('one ticket per repository')
  expect(dispatch).toContain('order in which changes across repositories and forges land')
  expect(replies).toContain('group_ended relay')
  expect(replies).toContain('any member ticket id')
  expect(orchestrator).toContain('requirement group')
  expect(orchestrator).toContain('group_ended')
  expect(orchestrator).toContain('people decide the order in which changes across repositories and forges land')
  expect(subscriptions).toContain('primary ticket owns the source thread')
  expect(admission).toContain('source_repo')
  expect(admission).toContain('repositories')
  expect(admission).toContain('requirement group')
  expect(admission).toContain('one ticket per repository')
  expect(admission).toContain('Gerrit change candidate')
})

it.skipIf(!GERRIT_REGISTERED)('gives a Gerrit deployment built-in parts, prompts and skill that name no GitHub or GitLab workflow', () => {
  useForgeTexts('gerrit')
  const parts = builtInParts('gerrit')
  expect(Object.keys(parts)).toContain('skill/gerrit')
  expect(Object.keys(parts)).toContain('skill/feishu')
  expect(Object.keys(parts)).not.toContain('skill/github')
  expect(Object.keys(parts)).not.toContain('skill/gitlab')
  expect(Object.keys(builtInParts('github'))).not.toContain('skill/gerrit')
  for (const [key, part] of Object.entries(parts)) expect(gerritWord(part.text), key).toBeUndefined()

  const texts = forgeTexts('gerrit')
  for (const [name, content] of Object.entries(texts.teamDefaults)) expect(gerritWord(content), name).toBeUndefined()
  expect(texts.teamDefaults.communication).toBe(text('team/communication'))
  expect(texts.teamDefaults.scope).toBe(text('team/scope'))
  expect(texts.teamDefaults.delivery).toBe(text('team/delivery'))
  expect(texts.sourceSkills.gerrit).toBe(SKILL_BODY)
  expect(texts.mainAdmissionPolicy).toBe(text('admission'))
  expect(texts.cliNotes).toBe(text('cli'))

  const config = defaultPrompts()
  const prompts = { orchestrator: composePrompt(config, 'orchestrator'), worker: composePrompt(config, 'worker') }
  const skill = composeSkill(config, 'gerrit')
  for (const [name, content] of Object.entries({ ...prompts, gerrit: skill })) expect(gerritWord(content), name).toBeUndefined()
  expect(prompts.worker).toContain('gerrit_upload')
  expect(prompts.worker).toContain('$DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL')
  expect(prompts.worker).toContain('$DSH_SUPERAGENT_GERRIT_TARGET_BRANCH')
  expect(prompts.worker).toContain('$DSH_SUPERAGENT_GERRIT_MIRROR')
  expect(prompts.worker).toContain('[superagent]')
  expect(prompts.orchestrator).toContain('Never vote, Submit, abandon or restore a change')
  expect(prompts.orchestrator).toContain('group_ended relay')
  expect(skill).toContain('gerrit/changes/<n>')
  expect(skill).toContain('change_number')
  expect(skill).toContain('orchestrator_group_message')
  expect(skill).toContain('$DSH_SUPERAGENT_GROUP_NAME')
  expect(composeSkill(config, 'github')).toBe('')
  expect(composeSkill(config, 'gitlab')).toBe('')
})

it('tells Gerrit Sessions where an answer or a follow-up result is delivered, and that review findings stay silent', () => {
  const replies = text('replies'), work = text('work'), dispatch = text('dispatch')
  expect(replies).toContain('answer must reference an original human message.')
  expect(replies).toContain('A result without trigger_id goes to the ticket\'s source conversation.')
  expect(replies).toContain('another conversation without that report is refused (notDestination)')
  expect(replies).toContain('a result with trigger_id requires the same report for that message')
  expect(replies).toContain('a later update needs a new follow-up message or goes to the ticket\'s source conversation')
  expect(replies).toContain('Resolving a review comment or finding silently in its comment thread, or answering it there, is the response')
  expect(replies).toContain('a Feishu request on a Gerrit-origin ticket')
  expect(replies).toContain('it goes once to the primary ticket\'s source conversation, whatever answer_to or trigger_id names, and does not itself answer a follow-up thread')
  expect(work).toContain('completes a request in a follow-up message on one of the ticket\'s own, non-context threads')
  expect(work).toContain('including the question that starts an answer-only ticket')
  expect(work).toContain('Do not include reply_to_trigger_id for the ticket\'s initial change request')
  expect(work).toContain('answer in its change comment thread (that resolution or reply is the response; do not add an answer or completion reply)')
  expect(work).toContain('for a thread the ticket follows only for context (not one of its own)')
  expect(dispatch).toContain('When the report carries answer_to, pass that answer_to value as trigger_id to orchestrator_reply with purpose=answer or purpose=result')
  expect(dispatch).toContain('The report\'s own trigger_id is the ticket origin, not the follow-up; answer_to names the follow-up being answered, whose conversation is where that person wrote.')
  expect(dispatch).toContain('A result without answer_to goes only to the source conversation, not to that follow-up thread.')
  expect(dispatch).toContain('For a review comment or finding the worker resolved silently or answered in its change comment thread, send no separate answer or result: that resolution or reply is the response.')
})

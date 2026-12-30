/**
 * A GitLab deployment's built-in texts: each file under prompts/forge/gitlab takes the place of the shared file of its name,
 * and what GitLab Sessions read names no GitHub workflow. GitHub's texts are held by tests/github-baseline.spec.ts.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { forgeTexts, useForgeTexts } from '../src/app/context.ts'
import { builtInParts, composePrompt, composeSkill, defaultPrompts, environmentSection, policySection } from '../src/app/prompts.ts'
import { environmentOf } from '../src/app/execution-environment.ts'
import { packagePath } from '../src/infra/paths.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testGitlabDeployment } from './fixtures/deployment.ts'

afterEach(() => { useForgeTexts('github') })
/** The words of GitHub's workflow, which no GitLab text may use. */
const GITHUB_WORDS = /\bgh\b|GitHub|github\.com|pull request|\bPRs?\b|pr_number|DSH_SUPERAGENT_GITHUB|\[bot\]|refs\/pull|noreply\.github/
/** The shared Feishu skill, which every forge reads, names "a related issue or PR" generically; nothing else in it is GitHub's. */
const FEISHU_SHARED = 'creating a related issue or PR'
const githubWord = (text: string): string | undefined => text.replaceAll(FEISHU_SHARED, '').match(GITHUB_WORDS)?.[0]

it('replaces only shared files, each by its own name', () => {
  const root = packagePath('prompts', 'forge', 'gitlab')
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)))
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) expect(existsSync(packagePath('prompts', file)), file).toBe(true)
})

it('gives every built-in part of a GitLab deployment text that names no GitHub workflow', () => {
  const parts = builtInParts('gitlab')
  expect(Object.keys(parts)).toContain('skill/gitlab')
  expect(Object.keys(parts)).not.toContain('skill/github')
  expect(Object.keys(builtInParts('github'))).not.toContain('skill/gitlab')
  for (const [key, part] of Object.entries(parts)) expect(githubWord(part.text), key).toBeUndefined()
  const texts = forgeTexts('gitlab')
  for (const [name, text] of Object.entries(texts.teamDefaults)) expect(githubWord(text), name).toBeUndefined()
  expect(texts.teamDefaults.delivery).toContain('mr merge <iid> --auto-merge --sha <sha> --repo $DSH_SUPERAGENT_GITLAB_URL/$DSH_SUPERAGENT_GITLAB_PROJECT')
  expect(texts.teamDefaults.delivery).toContain('merge_requests/<iid>/cancel_merge_when_pipeline_succeeds')
  expect(texts.teamDefaults.delivery).toContain('public_email')
  // The GitHub texts stay the shared default.
  expect(forgeTexts('github').teamDefaults.delivery).toContain('pr merge <number> --auto --merge')
})

it('gives GitLab Sessions prompts and skills that name no GitHub workflow', () => {
  useForgeTexts('gitlab')
  const settings = SettingsSchema.parse({ sources: { feishu: { enabled: true, config: {} }, gitlab: { enabled: true, config: {} } } })
  const sources = new SourceRegistry(() => settings)
  // A GitLab profile disables the GitHub plugin, so its kind is not registered.
  sources.register(gitlabKind); sources.register(feishuKind)
  const config = defaultPrompts()
  const environment = environmentSection(config, environmentOf({ deployment: testGitlabDeployment(), sources, settings }))
  const texts = {
    orchestrator: composePrompt(config, 'orchestrator', environment, policySection(settings, config)),
    worker: composePrompt(config, 'worker', environment),
    gitlab: composeSkill(config, 'gitlab'),
    feishu: composeSkill(config, 'feishu'),
  }
  for (const [name, text] of Object.entries(texts)) expect(githubWord(text), name).toBeUndefined()
  expect(texts.feishu).toContain(FEISHU_SHARED)
  expect(texts.worker).toContain('mr_number')
  expect(texts.worker).toContain('$DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL')
  expect(texts.worker).toContain('DSH_SUPERAGENT_GITLAB_PROJECT_ID')
  // Workers write to GitLab only through the host's tools, which sign and mark what they post.
  expect(texts.gitlab).toContain('call gitlab_reply with kind mr')
  expect(texts.gitlab).not.toMatch(/glab api -X (POST|PUT)/)
  expect(texts.worker).toContain('write to it only with the gitlab_* tools')
  expect(texts.worker).not.toMatch(/glab (api -X|mr (note|create|update|close))/)
  expect(texts.worker).toContain('never use git push options')
  // Under personal identity, a bare trigger is the commenter's own agent; reaching this one names the account.
  expect(texts.worker).toContain('@<the account> $DSH_SUPERAGENT_GITLAB_TRIGGER:')
  expect(texts.worker).toContain('another person\'s bare `$DSH_SUPERAGENT_GITLAB_TRIGGER:` is not for you')
  expect(composeSkill(config, 'github')).toBe('')
})

it('selects per-forge texts and skill for a worker in a mixed deployment, keeping the team\'s edited sections', () => {
  useForgeTexts('gitlab')
  const config = defaultPrompts()
  // The stored team sections hold GitLab's default text; a Gerrit repository's worker gets Gerrit's defaults instead.
  expect(forgeTexts('gerrit').teamDefaults.delivery).not.toBe(forgeTexts('gitlab').teamDefaults.delivery)
  const gerrit = composePrompt(config, 'worker', undefined, undefined, 'gerrit')
  expect(gerrit).toContain('gerrit_upload')
  expect(gerrit).not.toContain('mr_number')
  expect(gerrit).toContain(forgeTexts('gerrit').teamDefaults.delivery)
  // A section the team edited stays as written for both forges.
  const edited = { ...config, delivery: 'Ship it our way.' }
  for (const forge of ['gitlab', 'gerrit'] as const) expect(composePrompt(edited, 'worker', undefined, undefined, forge)).toContain('Ship it our way.')
  // The GitLab primary's worker and skill keep GitLab's texts.
  expect(composePrompt(config, 'worker', undefined, undefined, 'gitlab')).toContain('mr_number')
  expect(composeSkill(config, 'gitlab')).toContain('mr_number')
  expect(composeSkill(config, 'gerrit', 'gerrit')).toContain('gerrit_upload')
})

it('tells GitLab Sessions how to choose repositories and work in a requirement group', () => {
  useForgeTexts('gitlab')
  const parts = builtInParts('gitlab')
  // The GitLab deployment's admission text replaces the shared one and carries the repository selection rules.
  expect(forgeTexts('gitlab').mainAdmissionPolicy).not.toBe(forgeTexts('github').mainAdmissionPolicy)
  const admission = parts['runtime/admission']!.text
  expect(admission).toContain('source_repo')
  expect(admission).toContain('repositories')
  expect(admission).toContain('Use repos only on an accept')
  expect(admission).toContain('change for a repository that needs edits and its own merge request')
  expect(admission).toContain('context for a repository read only for reference')
  expect(admission).toContain('the host prepends it as context when you omit it')
  expect(admission).toContain('One source message produces at most one ticket or one requirement group.')
  expect(admission).toContain('orchestrator_eval_read calls with repo')
  const dispatch = parts['runtime/dispatch']!.text
  expect(dispatch).toContain('optional repos: [{ repo_id, role }]')
  expect(dispatch).toContain('requirement group')
  expect(dispatch).toContain('group_ended relay')
  expect(dispatch).toContain('any member ticket id')
  expect(dispatch).toContain('web!12')
  expect(parts['runtime/replies']!.text).toContain('group_ended relay')
  expect(parts['runtime/replies']!.text).toContain('any member ticket id')
  expect(parts['runtime/orchestrator']!.text).toContain('requirement group')
  expect(parts['runtime/orchestrator']!.text).toContain('group_ended')
  expect(parts['runtime/subscriptions']!.text).toContain('primary ticket owns the source thread')
  const worker = composePrompt(defaultPrompts(), 'worker')
  expect(worker).toContain('orchestrator_group_message')
  expect(worker).toContain('DSH_SUPERAGENT_GROUP_DIR')
  expect(worker).toContain('DSH_SUPERAGENT_REPO_ROLE')
  expect(worker).toContain('A context ticket reads its repository for reference')
  expect(worker).toContain('runtime.json')
  const skill = composeSkill(defaultPrompts(), 'gitlab')
  expect(skill).toContain('gitlab/<repoId>/merge_requests/<iid>')
  expect(skill).toContain('orchestrator_group_message')
  expect(skill).toContain('runtime.json')
  expect(skill).toContain('web!12')
  expect(skill).toContain('The primary ticket owns the source thread')
  const team = forgeTexts('gitlab').teamDefaults
  expect(team.communication).toContain('requirement group')
  expect(team.communication).toContain('web!12')
  expect(team.communication).toContain('replaces its 👀 with ✅')
  expect(team.communication).toContain('not that the MR has merged')
  expect(team.delivery).toContain('$DSH_SUPERAGENT_GROUP_DIR')
  expect(team.scope).toContain('requirement group')
})

it("tells GitLab Sessions how the rules that apply to a candidate's Source are judged and how a merged or closed ticket resumes", () => {
  useForgeTexts('gitlab')
  const parts = builtInParts('gitlab')
  const admission = parts['runtime/admission']!.text
  expect(admission).toContain('rules list')
  expect(admission).toContain('resumes no ticket whose review merged or closed')
  expect(admission).toContain('as that rule defines one')
  expect(admission).not.toContain('addressed to the agent')
  expect(parts['runtime/orchestrator']!.text).toContain('an unaddressed message resumes one only if its review did not merge or close')
  expect(parts['runtime/subscriptions']!.text).toContain('a human\'s message there resumes the ticket under the same mandate before you see it if it addresses the agent or the ticket ended otherwise than by merge or close')
  expect(parts['runtime/subscriptions']!.text).toContain('a merged or closed ticket\'s unaddressed message is no follow-up, assessed as an ordinary candidate')
  expect(parts['runtime/dispatch']!.text).toContain('one whose review merged or closed that the message does not address')
  expect(parts['runtime/work']!.text).toContain('an unaddressed one resumes no merged or closed ticket')
})

it('tells GitLab Sessions where an answer or a follow-up result is delivered, and that review findings stay silent', () => {
  useForgeTexts('gitlab')
  const parts = builtInParts('gitlab')
  const replies = parts['runtime/replies']!.text
  expect(replies).toContain('answer must reference an original human message.')
  expect(replies).toContain('A result without trigger_id goes to the ticket\'s source conversation.')
  expect(replies).toContain('another conversation without that report is refused (notDestination)')
  expect(replies).toContain('a result with trigger_id requires the same report for that message')
  expect(replies).toContain('a later update needs a new follow-up message or goes to the ticket\'s source conversation')
  expect(replies).toContain('Resolving a review comment or finding silently in its discussion, or answering it there, is the response')
  expect(replies).toContain('a Feishu request on a GitLab-origin ticket')
  expect(replies).toContain('it goes once to the primary ticket\'s source conversation, whatever answer_to or trigger_id names, and does not itself answer a follow-up thread')
  const work = parts['runtime/work']!.text
  expect(work).toContain('completes a request in a follow-up message on one of the ticket\'s own, non-context threads')
  expect(work).toContain('including the question that starts an answer-only ticket')
  expect(work).toContain('Do not include reply_to_trigger_id for the ticket\'s initial change request')
  expect(work).toContain('answer in its MR discussion (that resolution or reply is the response; do not add an answer or completion reply)')
  expect(work).toContain('for a thread the ticket follows only for context (not one of its own)')
  const dispatch = parts['runtime/dispatch']!.text
  expect(dispatch).toContain('When the report carries answer_to, pass that answer_to value as trigger_id to orchestrator_reply with purpose=answer or purpose=result')
  expect(dispatch).toContain('The report\'s own trigger_id is the ticket origin, not the follow-up; answer_to names the follow-up being answered, whose conversation is where that person wrote.')
  expect(dispatch).toContain('A result without answer_to goes only to the source conversation, not to that follow-up thread.')
  expect(dispatch).toContain('For a review comment or finding the worker resolved silently or answered in its MR discussion, send no separate answer or result: that resolution, reply or ✅ completion reaction is the response.')
})

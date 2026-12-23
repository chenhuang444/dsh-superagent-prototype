/**
 * Runtime settings schemas, assessment validation, and policy gate evaluation.
 * Who may originate work is configured per Source in that Source's own identities; the Policy never maps a person across Sources.
 */
import { LIMITS } from './limits.ts'
import { z } from 'zod'
import { ADMISSION_DEFAULTS, type Admission, type AdmissionCell, type AdmissionRow } from './admission.ts'
import { key, reviewClosed, type AssessmentOutcome, type Mandate, type Policy, type PolicyEffect, type RepoTarget, type SourceScope, type Strength, type Thread, type Ticket,
  type Trigger, type ActorRef, type GateResult } from './core/index.ts'
import { nameMatches, sameName } from './infra/text.ts'
import { PROTECTED_COMMANDS } from './infra/environment.ts'

export const RuleIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const RuleMatchSchema = z.object({ rule_id: RuleIdSchema, reason: z.string().trim().min(1).max(500) }).strict()
export type RuleMatch = z.infer<typeof RuleMatchSchema>
export const RuleAssessmentSchema = RuleMatchSchema.extend({ matched: z.boolean() }).strict()
export type RuleAssessment = z.infer<typeof RuleAssessmentSchema>
export const AdmissionDirectionSchema = z.object({
  implementation_requested: z.boolean(),
  target_basis: z.enum(['specified', 'existing-standard', 'undetermined']),
  requires_design_decision: z.boolean(),
  evidence: z.string().trim().min(1).max(700),
}).strict()
export type AdmissionDirection = z.infer<typeof AdmissionDirectionSchema>
/**
 * Check whether an assessment established implementation intent and a settled target without open design decisions;
 * `implied` waives the intent when the matched rules make the match itself the request.
 */
export function directionAllowed(value: unknown, implied = false): value is AdmissionDirection {
  const result = AdmissionDirectionSchema.safeParse(value)
  return result.success && (implied || result.data.implementation_requested) && result.data.target_basis !== 'undetermined'
    && !result.data.requires_design_decision
}
export interface Assessment {
  decision: 'accept' | 'ignore' | 'unavailable'; rule_assessments: RuleAssessment[]; direction: unknown
  title: string; scope: string; reason: string; intent_evidence?: string | null; acknowledgement?: string | null; worktree_name?: string
  executor_tier?: string
  /** The repositories the accepted work spans, already resolved and validated by the host; more than one creates a requirement group. */
  repos?: RepoTarget[]
  /** For a Gerrit repository, the branch the requester explicitly named for the change; omitted uses the repository's target or default branch. */
  target_branch?: string
}
/**
 * Validate an assessment against the enabled rules that apply to `source` and convert it into an engine `AssessmentOutcome`.
 * Acceptance requires a settled direction, at least one matched enabled rule, and `intent_evidence`, and accepts an
 * inferred candidate only in `auto` mode (otherwise recording it as `would_accept`).
 * @throws when `rule_assessments` does not cover every applicable enabled rule exactly once, or an accept omits `intent_evidence`.
 */
export function assessmentOutcome(assessment: Assessment, settings: Pick<Settings, 'policy' | 'eval'>, strength: Strength, source?: string): AssessmentOutcome {
  const enabled = enabledRules(settings, source)
  const judged = assessment.rule_assessments
  const ids = new Set(judged.map(item => item.rule_id))
  if (judged.length !== enabled.length || ids.size !== judged.length || enabled.some(rule => !ids.has(rule.id))) {
    throw new Error('Exactly one assessment for every enabled rule is required; disabled, unknown or missing rule IDs are not allowed')
  }
  const matches = judged.filter(item => item.matched).map(({ rule_id, reason }) => ({ rule_id, reason }))
  const evidence = assessment.intent_evidence ? { intent_evidence: assessment.intent_evidence } : {}
  const audit = { matches, rule_assessments: judged, direction: assessment.direction, ...evidence }
  if (assessment.decision !== 'accept') return { kind: assessment.decision, reason: assessment.reason, audit }
  const matched = matches.map(match => enabled.find(rule => rule.id === match.rule_id)!)
  // Work that only answers a question needs no implementation intent or settled target: only answer rules matched it.
  const answer = matched.length > 0 && matched.every(rule => rule.kind === 'answer')
  // A rule whose match is the request, such as a bug filed into a watched view, needs no separate ask for the change.
  const changes = matched.filter(rule => rule.kind !== 'answer')
  const implied = changes.length > 0 && changes.every(rule => rule.matchIsRequest)
  if (!answer && !directionAllowed(assessment.direction, implied)) return { kind: 'ignore', audit, reason: { code: 'directionUnsettled' } }
  if (!matches.length) return { kind: 'ignore', audit, reason: { code: 'noRuleMatched' } }
  if (!assessment.intent_evidence) throw new Error('Acceptance requires intent_evidence')
  const { title, scope, worktree_name: name, executor_tier: tier } = assessment
  if (answer && !name) throw new Error('Accepted work requires a short English worktree_name')
  const only = answer ? { answer: true as const } : {}
  const repos = assessment.repos?.length ? { repos: assessment.repos } : {}
  const targetBranch = assessment.target_branch?.trim()
  const target = targetBranch ? { target_branch: targetBranch } : {}
  if (strength === 'inferred' && settings.eval.mode !== 'auto') {
    const proposal = { title, scope, worktree_name: name, ...tier ? { executor_tier: tier } : {}, ...repos, ...target, ...only }
    return { kind: 'ignore', audit: { ...audit, would_accept: true, proposal }, reason: { code: 'observed', values: { text: assessment.reason } } }
  }
  return { kind: 'accept', title, scope, reason: assessment.reason, ...(assessment.acknowledgement ? { acknowledgement: assessment.acknowledgement } : {}),
    rules: matches.map(match => match.rule_id), audit, ...(name ? { name } : {}), ...(tier ? { tier } : {}), ...repos,
    ...(targetBranch ? { targetBranch } : {}), ...only }
}
/** The rules new settings start with, all enabled; the panel offers them to add or reset in existing settings. */
export const DEFAULT_RULES: Rule[] = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore. Locating an element or calling it inconsistent, unattractive or hard to understand does not establish a target. Do not invent visual style, information hierarchy, rendering or interaction decisions. No redesign, new interaction or behavior. A known spacing defect does not authorize adjacent undefined restyling; assess only a clearly separable authorized scope. If direction or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question.' },
  // On by default: a team that does not want people off the allowed list to bring a changed plan or contract to the agent turns them off.
  { id: 'plan-change', name: 'Plan changes', enabled: true, instruction: 'Someone announces that the plan of work the agent did, is doing or is asked to do changed, and states or links the updated plan, such as a revised document or design. Accept it to bring the implementation in line: read the updated plan and the earlier Ticket, merge request or code, work out what changed, and update the implementation, on the existing branch or merge request when there is one. Implement only what the updated plan settles. If the announcement states no concrete difference, or the new plan leaves a decision open, observe only: no acknowledgement, worker or unsolicited question. Ignore plan discussions that change no work of the agent.' },
  { id: 'api-change', name: 'API changes', enabled: true, instruction: 'Someone announces a change to an API, RPC, event or data contract that code in this repository calls or implements: endpoints, methods, parameters, fields, types or error codes, with the new contract stated or linked, such as a document, schema or merge request. Accept it to adapt the code: find every caller, type and mock of the changed contract, update them and their tests to the new contract, and say in the merge request which part of the announcement each change follows. Do not change the other side of the contract, and keep the old contract working only when the announcement asks for it. If the new contract is not stated, observe only: no acknowledgement, worker or unsolicited question. Ignore announcements about contracts this repository does not use.' },
  // On by default: an answer rule lets people off the allowed list get questions about the project answered without asking first; turn it off to require explicit requests.
  { id: 'research', name: 'Questions and research', enabled: true, kind: 'answer' as const, instruction: 'Someone addresses the agent with a concrete question about this project that reading its code, history or documents can answer: how something works, whether a change is feasible and what it would take, or which approach fits better, such as whether an RPC can take an optional parameter. Accept it to research and answer: read the relevant code, judge feasibility, name the files, interfaces and callers involved, compare the options with their trade-offs and risks, and recommend one. Change no code. Ignore chat, opinions and questions about other products.' },
  // On by default: a team that watches a bug tracker has each new bug looked into without anyone asking; turn it off to ignore new bugs.
  { id: 'bug-triage', name: 'Bug triage', enabled: true, matchIsRequest: true, instruction: 'A new bug report about this project that enters a watched scope, filed by someone else, such as a bug work item entering a watched Feishu Project view. Filing it is the request to investigate; the expected behavior is the one the report states, or the correct behavior it implies, such as not freezing or crashing. Accept it to investigate: read the report, its comments, attachments and linked requirement, find the likely cause with the logs, error tracking and code search available, and reply once on the report with a short conclusion: cause, evidence and suggested fix, or what is missing to reproduce it. Do not change the report\'s fields or state. Open a pull or merge request only when the fix is small and clear; otherwise propose it in the reply. Ignore reports that are not bugs, and bugs whose expected behavior is left to a product decision.' },
  // On by default: comments on code reviews are assessed; both apply only to code-host Sources.
  { id: 'review-fix', name: 'Review fixes', enabled: true, sources: ['github', 'gitlab', 'gerrit'], instruction: 'A code review comment on this project\'s change asks for a specific modification to the code and states or implies a settled expected result, such as fixing a defect it identifies, renaming or extracting a named element, adding a missing test case, or aligning with an established project standard. Accept only a clearly separable, small internal change. Ignore approvals, praise, vague complaints, design preferences, open design debates, pure questions, comments meant for another person, and comments on a project this deployment does not work on. If the target or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question.' },
  { id: 'design-question', name: 'Design questions', enabled: true, kind: 'answer' as const, sources: ['github', 'gitlab', 'gerrit'], instruction: 'A concrete question raised in a code review discussion about this project\'s code, behavior, design or feasibility that reading its code, history or documents can answer: why something is written a certain way, whether an approach fits better, what a change would affect, or what its trade-offs are. Accept it to research and answer: read the relevant code and history, name the files, interfaces and callers involved, compare the options with their trade-offs and risks, and recommend one. Change no code. Ignore rhetorical questions, opinion polls, product decisions, questions about other products, and questions the discussion already answers.' },
]
/**
 * An assessment rule; its instruction may also specify PR reviewers and whether to wait for their approval. `kind` `answer`
 * admits a question to research and answer without changing code; a rule without it admits a change. `matchIsRequest` makes
 * a change rule's match the request itself, such as a bug filed into a watched view, so no one has to ask for the work.
 */
export const RuleSchema = z.object({ id: RuleIdSchema, name: z.string().trim().min(1).max(LIMITS.ruleName), enabled: z.boolean(),
  kind: z.enum(['change', 'answer']).optional(), matchIsRequest: z.boolean().optional(),
  /** The Source kinds this rule applies to; omitted, it applies to every Source. */
  sources: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).min(1).refine(sources => new Set(sources).size === sources.length, 'Duplicate rule sources').optional(),
  instruction: z.string().trim().min(1).max(LIMITS.ruleInstruction) }).strict()
export type Rule = z.infer<typeof RuleSchema>
/** Whether a rule applies to `source`: a rule without `sources`, or a Trigger without a Source, matches every Source; otherwise the rule must name `source`. */
export const ruleApplies = (rule: Pick<Rule, 'sources'>, source?: string): boolean =>
  !rule.sources?.length || !source || rule.sources.includes(source)
/** The enabled rules that apply to `source`, in configured order. */
export const enabledRules = (settings: Pick<Settings, 'policy'>, source?: string): Rule[] =>
  settings.policy.rules.filter(rule => rule.enabled && ruleApplies(rule, source))
export const RoleModelSchema = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1), reasoningEffort: z.string().trim().min(1).optional() }).strict()
export type RoleModel = z.infer<typeof RoleModelSchema>

export const AllowedSchema = z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()
const Weak = z.enum(['inferred', 'ignore'])
export const AdmissionRowSchema: z.ZodType<AdmissionRow> = z.object({ listedUnaddressed: Weak.optional(), unlistedAddressed: z.enum(['explicit', 'inferred', 'ignore']).optional(), unlistedUnaddressed: Weak.optional() }).strict()
export const AdmissionTableSchema = z.record(z.string(), AdmissionRowSchema)
export const SourcePolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]), admission: AdmissionTableSchema.default({}) }).catchall(z.unknown())
export type SourcePolicy = z.infer<typeof SourcePolicySchema>
export const PolicyConfigSchema = z.object({
  rules: z.array(RuleSchema).refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Duplicate rule IDs').default(DEFAULT_RULES),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourcePolicySchema).default({}),
}).strict()
/**
 * Profile tools a person grants a role beyond the ones dsh-superagent gives it, such as a memory plugin's, by tool name. A name
 * the profile has no tool for is kept and grants nothing until a tool of that name is registered.
 */
export const ExtraToolsSchema = z.array(z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'A tool name'))
  .max(LIMITS.extraTools).refine(names => new Set(names).size === names.length, 'Duplicate tool names').default([])
export const EvalConfigSchema = z.object({
  mode: z.enum(['off', 'observe', 'auto']).default('auto'),
  timeoutSeconds: z.number().int().min(LIMITS.evalTimeoutSeconds.min).max(LIMITS.evalTimeoutSeconds.max).default(120),
  model: RoleModelSchema.nullable().default(null),
  /** Tools the main Session gets beyond its own. */
  extraTools: ExtraToolsSchema,
}).strict()
const CommandNameSchema = z.string().regex(/^[A-Za-z0-9._-]+$/).refine(name => name !== '.' && name !== '..', 'Not a command name')
  .refine(name => !PROTECTED_COMMANDS.includes(name), `${PROTECTED_COMMANDS.join(', ')} cannot be blocked`)
export const TierNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'Lowercase letters, digits and hyphens, starting with a letter, at most 32 characters')
/** A named executor model a person may ask for when work starts; `hint` tells the main Session what it is for. */
export const ModelTierSchema = z.object({ name: TierNameSchema, hint: z.string().trim().max(LIMITS.tierHint).default(''), model: RoleModelSchema }).strict()
export type ModelTier = z.infer<typeof ModelTierSchema>
/**
 * Executor settings: worker model, model tiers, concurrency, ticket directory root (empty defaults to `<stateDir>/work`), `prepare` command,
 * the `cleanup` command that removes an ended ticket's directory once `retentionDays` passed (empty cleans nothing), and blocked commands.
 */
export const ExecutorConfigSchema = z.object({
  model: RoleModelSchema.nullable().default(null),
  tiers: z.array(ModelTierSchema).max(LIMITS.tiers).refine(tiers => new Set(tiers.map(tier => tier.name)).size === tiers.length, 'Duplicate tier names')
    .default([]),
  maxWorkers: z.number().int().min(LIMITS.maxWorkers.min).max(LIMITS.maxWorkers.max).default(5),
  directory: z.string().trim().refine(path => path === '' || path.startsWith('/'), 'An absolute path, or empty for <stateDir>/work').default(''),
  prepare: z.string().max(LIMITS.prepareCommand).default(''),
  cleanup: z.string().max(LIMITS.prepareCommand).default(''),
  retentionDays: z.number().int().min(LIMITS.retentionDays.min).max(LIMITS.retentionDays.max).default(7),
  blockedCommands: z.array(CommandNameSchema).default([]),
  /** Tools Executor Sessions and their subagents get beyond the work tools. */
  extraTools: ExtraToolsSchema,
}).strict()
export const SourceInstanceSchema = z.object({ enabled: z.boolean().default(true), config: z.record(z.string(), z.unknown()).default({}) }).strict()
export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceInstanceSchema).default({}),
  policy: PolicyConfigSchema.default(() => PolicyConfigSchema.parse({})),
  eval: EvalConfigSchema.default(() => EvalConfigSchema.parse({})),
  executor: ExecutorConfigSchema.default(() => ExecutorConfigSchema.parse({})),
}).strict()
export type Settings = z.infer<typeof SettingsSchema>
export type SettingsBlock = 'policy' | 'eval' | 'executor' | `source:${string}`
export type SettingsSave = SettingsBlock | 'pause'
export type SettingsOrigin = 'panel' | 'tool' | 'sync'

export const POLICY_REVISION = 'mandate-v3'
/**
 * Compute a version hash for settings that affect work authorization.
 * Changes to models, concurrency, pause state, or polling intervals do not invalidate existing decisions.
 */
export function policyVersion(settings: Settings): string {
  return key(POLICY_REVISION, JSON.stringify({ rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources }))
}
export function allowedSender(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  return settings.policy.sources[actor.source]?.allowed.find(entry => sameName(entry.id, actor.id))
}
/**
 * Look up `actor` in the Source's `bots` policy list (validated by the Source's kind), whose messages are admitted as inferred candidates at
 * most. An entry's `*` matches any run of characters, for Sources whose schema allows it; an exact entry wins over a pattern.
 */
export function listedBot(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  const bots = z.array(AllowedSchema).catch([]).parse(settings.policy.sources[actor.source]?.bots ?? [])
  return bots.find(entry => sameName(entry.id, actor.id)) ?? bots.find(entry => nameMatches(entry.id, actor.id))
}
export const anyoneAllowed = (settings: Settings): boolean => Object.values(settings.policy.sources).some(part => part.allowed.length > 0)
const senderName = (entry: z.infer<typeof AllowedSchema>): string => entry.name || entry.id

/** Check whether a thread has tickets of its own (excluding context-only subscriptions). */
const participating = (thread: Thread, tickets: Ticket[]): boolean =>
  [...thread.subscriptions, ...tickets.map(ticket => ticket.id)].some(id => !thread.context?.includes(id))
const listened = (sources: SourceScope, source: string, meta: Record<string, unknown>) => sources.scope({ source, meta })

function admissionCell(allowed: boolean, addressed: boolean): AdmissionCell | undefined {
  return allowed ? addressed ? undefined : 'listedUnaddressed' : addressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
}
function admissionOf(settings: Settings, source: string, row: string | undefined, cell: AdmissionCell): Admission {
  return (row === undefined ? undefined : settings.policy.sources[source]?.admission[row]?.[cell]) ?? ADMISSION_DEFAULTS[cell]
}
const STRENGTH: Readonly<Record<Admission, number>> = { ignore: 0, inferred: 1, explicit: 2 }

/** Compute how a settings change from `old` to `now` affects the authorization or matched rules of each open ticket. */
export function policyEffects(tickets: readonly Ticket[], old: Settings, now: Settings, scope: (settings: Settings) => SourceScope):
  Map<string, PolicyEffect> {
  const before = settingsPolicy(old, scope(old)), after = settingsPolicy(now, scope(now))
  const effects = new Map<string, PolicyEffect>()
  for (const ticket of tickets) {
    const source = ticket.mandate.basis.source ?? ticket.mandate.actor.source
    const rules = (ticket.mandate.basis.rules ?? []).flatMap((id): NonNullable<PolicyEffect['rules']> => {
      const was = old.policy.rules.find(rule => rule.id === id), is = now.policy.rules.find(rule => rule.id === id)
      const held = !!was?.enabled && ruleApplies(was, source), holds = !!is?.enabled && ruleApplies(is, source)
      if (!holds) return held ? [{ id, name: was!.name, change: 'disabled' }] : []
      return held && JSON.stringify(was) === JSON.stringify(is) ? [] : [{ id, name: is!.name, change: 'changed', instruction: is!.instruction }]
    })
    const effect: PolicyEffect = rules.length ? { rules } : {}
    if (before.revalidate(ticket.mandate) && !after.revalidate(ticket.mandate)) {
      // With the previous accept mode and rules, the Mandate holds unless the sender or receiving scope lost authorization.
      const asBefore = { ...now, eval: old.eval, policy: { ...now.policy, rules: old.policy.rules } }
      if (!settingsPolicy(asBefore, scope(now)).revalidate(ticket.mandate)) {
        Object.assign(effect, { requesterAllowed: false, requester: ticket.mandate.actor })
      } else if (ticket.mandate.strength === 'inferred' && old.eval.mode === 'auto' && now.eval.mode !== 'auto') effect.proactive = false
    }
    if (Object.keys(effect).length) effects.set(ticket.id, effect)
  }
  return effects
}
/** Build the active Policy for gating incoming Triggers and revalidating existing Ticket Mandates. */
export function settingsPolicy(settings: Settings, sources: SourceScope): Policy {
  const version = policyVersion(settings)
  const mode = settings.eval.mode
  /** Gate non-human triggers: only listed bots (as inferred candidates) and senderless system/CI events may pass; other bots are rejected. */
  const machineGate = (trigger: Trigger): GateResult => {
    const bot = trigger.actor.id ? listedBot(settings, trigger.actor) : undefined
    if (trigger.actor.id && !bot) return { admissible: false, reason: 'not_human' }
    const scope = listened(sources, trigger.source, trigger.meta)
    if (!scope.listened || !(trigger.addressed || scope.observed)) return { admissible: false, reason: 'not_human' }
    const recorded = { source: trigger.source, scope: trigger.meta, ...scope.row === undefined ? {} : { row: scope.row } }
    const addressed = trigger.addressed ? { addressed: trigger.addressed } : {}
    if (bot) {
      if (mode === 'off') return { admissible: false, reason: 'admission_ignored' }
      const basis = { ...recorded, via: 'bot' as const, sender: senderName(bot), ...addressed, observation: { mode } }
      return { admissible: true, strength: 'inferred', basis }
    }
    const cell = 'unlistedUnaddressed' as const
    if (admissionOf(settings, trigger.source, scope.row, cell) !== 'inferred' || mode === 'off') {
      return { admissible: false, reason: 'admission_ignored' }
    }
    return { admissible: true, strength: 'inferred', basis: { ...recorded, via: 'admission', cell, observation: { mode } } }
  }
  return {
    version, paused: settings.paused, evalTimeoutMs: settings.eval.timeoutSeconds * 1000,
    gate(trigger: Trigger, thread, tickets) {
      if (!trigger.human) return machineGate(trigger)
      const allowed = allowedSender(settings, trigger.actor)
      const scope = listened(sources, trigger.source, trigger.meta)
      const row = scope.listened ? scope.row : undefined
      const recorded = { source: trigger.source, scope: trigger.meta, ...row === undefined ? {} : { row }, ...allowed ? { sender: senderName(allowed) } : {} }
      if (allowed && trigger.addressed) return { admissible: true, strength: 'explicit', basis: { ...recorded, via: 'addressed', addressed: trigger.addressed } }
      const cell = admissionCell(!!allowed, !!trigger.addressed)!
      // Unaddressed messages only use the admission table when the Source observes all messages in that scope.
      const receivable = !!trigger.addressed || (scope.listened && scope.observed)
      const admission = receivable ? admissionOf(settings, trigger.source, row, cell) : 'ignore'
      const basis = { ...recorded, via: 'admission' as const, cell, ...trigger.addressed ? { addressed: trigger.addressed } : {} }
      // Check explicit admission cells before thread follow-ups so a thread's tickets never weaken an explicit request to a follow-up.
      if (admission === 'explicit') return { admissible: true, strength: 'explicit', basis }
      // An unaddressed message is no follow-up on a Thread whose own tickets all ended merged or closed: the admission table
      // decides it. Tickets that only follow the Thread for context lend no follow-up strength of their own either.
      const active = tickets.filter(ticket => !thread.context?.includes(ticket.id))
      const grantsFollowup = participating(thread, tickets)
        && (!!trigger.addressed || active.length === 0 || active.some(ticket => !ticket.ended || !reviewClosed(ticket)))
      // Direct-message threads belong to one sender (no follow-up for others), and inferred follow-ups require an accept mode other than off (when off, the table decides).
      if (!(trigger.addressed === 'direct' && !allowed) && (allowed || mode !== 'off') && grantsFollowup) {
        return { admissible: true, strength: allowed ? 'explicit' : 'inferred', basis: { ...recorded, via: 'followup' } }
      }
      if (admission === 'inferred' && mode !== 'off') return { admissible: true, strength: 'inferred', basis: { ...basis, observation: { mode } } }
      return { admissible: false, reason: !allowed ? 'not_a_member' : receivable && admission === 'ignore' ? 'admission_ignored' : 'no_mention' }
    },
    admitsInferred: (rules, source) => mode === 'auto' && rules.length > 0
      && rules.every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id && ruleApplies(rule, source))),
    revalidate(mandate: Mandate) {
      // Revalidation rules follow docs/002 (Eval path; Resume revalidates).
      const { basis } = mandate
      const { source } = basis
      const current = source && basis.scope ? listened(sources, source, basis.scope) : undefined
      if (current && !current.listened) return false
      // An inferred Mandate's rules must still be enabled and apply to the Source it was accepted on.
      const rulesOn = (rules: string[] | undefined) => (rules ?? []).every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id
        && ruleApplies(rule, source ?? mandate.actor.source)))
      // Explicit follow-ups remain valid; inferred follow-ups require auto mode and enabled matched rules.
      if (basis.via === 'followup') return mandate.strength === 'explicit' || (mode === 'auto' && rulesOn(basis.rules))
      // A bot's candidate holds only while the bot remains on its Source's bot list and passes the observation checks below.
      if (basis.via === 'bot' && !listedBot(settings, mandate.actor)) return false
      // An admission-table Mandate holds while the sender's current cell still grants at least the original strength.
      if (basis.via === 'admission') {
        const { cell } = basis
        const listed = !!allowedSender(settings, mandate.actor)
        // A listed sender who addresses the agent is always explicit and uses no table cell.
        if (cell === 'unlistedAddressed' && listed) return true
        // A sender added to the allowed list since acceptance moves to the listed cell, and still undergoes observation checks below.
        const now = cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : cell
        if (now === 'listedUnaddressed' && !listed) return false
        const admission = admissionOf(settings, source ?? '', current?.listened ? current.row : undefined, now)
        if (STRENGTH[admission] < STRENGTH[mandate.strength]) return false
        if (mandate.strength === 'explicit') return true
      } else if (basis.via !== 'bot' && !allowedSender(settings, mandate.actor)) return false
      // Observed/inferred Mandates hold only while auto mode is active and all matched rules remain enabled.
      if ((basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot') && basis.observation) return mode === 'auto' && rulesOn(basis.rules)
      return true
    },
  }
}

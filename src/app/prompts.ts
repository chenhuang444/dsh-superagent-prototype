/** Manages versioned role prompts, behavioral policies, and operational skills independently of access settings. */
import { z } from 'zod'
import { UserError, key, type Ticket } from '../core/index.ts'
import { policyVersion, type Settings, type SettingsOrigin } from '../policy.ts'
import { forgeTexts, textsForge } from './context.ts'
import { FORGE_KINDS, type ForgeKind } from '../forge/types.ts'
import { REVIEW_KEYS } from '../forge/review.ts'
import { environmentLines, type Variable } from './execution-environment.ts'
import { promptsNotice } from './notices.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import { Versions } from './versions.ts'
import { KV } from '../kv.ts'

/** Prompt sections the team writes; the built-in parts follow dsh-superagent's text until the team overrides them. */
export const TEAM_SECTIONS = ['communication', 'scope', 'delivery'] as const
export type TeamSection = typeof TEAM_SECTIONS[number]
/** Markdown headings for each team section; fixed prompt sections refer to them by these exact names. */
const TEAM_HEADINGS: Record<TeamSection, string> = { communication: 'Communication', scope: 'Ticket scope', delivery: 'Delivery requirements' }
export const SKILL_NAME = /^[a-z][a-z0-9-]*$/
/** Prefix prepended to skill names when registering them in DSH Sessions. */
export const SKILL_PREFIX = 'dsh-superagent-'
/** Every built-in skill's name, under any forge; a team skill may take none of them. */
const BUILT_IN_SKILLS: readonly string[] = ['feishu', 'github', 'gitlab', 'gerrit']
const SkillNameSchema = z.string().regex(SKILL_NAME).refine(name => !BUILT_IN_SKILLS.includes(name), 'This name belongs to a built-in skill')
/** The built-in parts a team may override, by key: both roles' parts, the Source skills, and the generated parts' templates. */
const PART_KEYS = ['runtime/shared', 'runtime/orchestrator', 'runtime/worker', 'runtime/subscriptions', 'runtime/replies',
  'runtime/dispatch', 'runtime/work', 'runtime/admission', 'runtime/handoff/orchestrator', 'runtime/handoff/worker', 'runtime/environment',
  'runtime/policy', 'runtime/policy/none', 'skill/feishu', 'skill/github', 'skill/gitlab', 'skill/gerrit'] as const
export type PartKey = typeof PART_KEYS[number]
/** The skill parts of the forges a deployment does not use, which its built-in parts leave out. */
const otherForgeSkills = (forge: ForgeKind): PartKey[] => FORGE_KINDS.filter(kind => kind !== forge).map(kind => `skill/${kind}` as const)
/** The code hosts' display names in generated notes. */
const FORGE_NAMES: Readonly<Record<ForgeKind, string>> = { github: 'GitHub', gitlab: 'GitLab', gerrit: 'Gerrit' }
/** A team's text for a built-in part, and `base`, the key of the built-in text it was edited from. */
const OverrideSchema = z.object({ text: z.string(),
  base: z.string().optional().describe('Key of the built-in text it was edited from; copy as read, or omit.') }).strict()
/**
 * A configuration, whose overrides may name a part a later version no longer has, which `Prompts.validate` drops when the
 * saved version holds it and refuses otherwise.
 */
export const PromptConfigSchema = z.object({ communication: z.string(), scope: z.string(), delivery: z.string(),
  skills: z.record(SkillNameSchema, z.string()), overrides: z.record(z.string(), OverrideSchema).optional()
    .describe('Text in place of a built-in part, by its key in prompts/defaults; a part not named follows its built-in text.') }).strict()
export type PromptConfig = z.infer<typeof PromptConfigSchema>
export interface PromptVersion { revision: number; previousRevision: number | null; savedAt: string; source: string; config: PromptConfig;
  /** Original unmigrated config preserved when differences cannot be compared across schema versions. */
  legacy?: { config: unknown } }
export const defaultPrompts = (forge: ForgeKind = textsForge()): PromptConfig => ({ ...forgeTexts(forge).teamDefaults, skills: {} })

const ENVIRONMENT_HEADING = 'Execution environment (from this installation\'s settings; it takes precedence over any repository or account named elsewhere in these instructions; an empty value means that part is not configured here). The prepare command of a ticket directory reads the same variables:'
const POLICY_HEAD = '## Policy\nPolicy version {version}; accept mode {mode}. The accept mode and the rules decide proactive candidates only: an explicit request is routed as dispatch says, in any mode and whatever the rules.'
type Role = 'orchestrator' | 'worker'
/** A built-in part a team may override: the roles that read it, its text, and the placeholders a template's override keeps. */
interface BuiltInPart { roles: readonly Role[]; text: string; placeholders?: readonly string[] }
const BOTH: readonly Role[] = ['orchestrator', 'worker'], MAIN: readonly Role[] = ['orchestrator'], WORKER: readonly Role[] = ['worker']
const parts = new Map<ForgeKind, Readonly<Record<PartKey, BuiltInPart>>>()
/**
 * The built-in parts of both roles' prompts, the Source skills of Feishu and of `forge`, and the templates of the generated
 * parts, whose data the system fills in, by the key an override names them by. Built on first use per forge, as the texts it
 * reads are imported in a cycle.
 */
export const builtInParts = (forge: ForgeKind = textsForge()): Readonly<Record<PartKey, BuiltInPart>> => {
  let built = parts.get(forge)
  if (!built) {
    const all = partsOf(forge)
    // Another forge's skill is no part of this deployment; its key names no part here.
    for (const key of otherForgeSkills(forge)) delete all[key]
    parts.set(forge, built = all as Record<PartKey, BuiltInPart>)
  }
  return built
}
function partsOf(forge: ForgeKind): Partial<Record<PartKey, BuiltInPart>> {
  const { sharedPrompt, masterPrompt, workerPrompt, guides, mainAdmissionPolicy, handoffPolicy, sourceSkills, cliNotes } = forgeTexts(forge)
  return {
  'runtime/shared': { roles: BOTH, text: sharedPrompt }, 'runtime/orchestrator': { roles: MAIN, text: masterPrompt },
  'runtime/worker': { roles: WORKER, text: workerPrompt },
  'runtime/subscriptions': { roles: BOTH, text: `## subscriptions\n${guides.subscriptions}` },
  'runtime/replies': { roles: BOTH, text: `## replies\n${guides.replies}` },
  'runtime/dispatch': { roles: MAIN, text: `## dispatch\n${guides.dispatch}` }, 'runtime/work': { roles: WORKER, text: `## work\n${guides.work}` },
  'runtime/admission': { roles: MAIN, text: mainAdmissionPolicy },
  'runtime/handoff/orchestrator': { roles: MAIN, text: handoffPolicy('orchestrator') },
  'runtime/handoff/worker': { roles: WORKER, text: handoffPolicy('worker') },
  'runtime/environment': { roles: BOTH, text: `${ENVIRONMENT_HEADING}\n{variables}`, placeholders: ['{variables}'] },
  'runtime/policy': { roles: MAIN, text: `${POLICY_HEAD} The enabled rules, by name and id:\n{rules}`, placeholders: ['{version}', '{mode}', '{rules}'] },
  'runtime/policy/none': { roles: MAIN, text: `${POLICY_HEAD} No rule is enabled: a proactive candidate can only be ignored.`,
    placeholders: ['{version}', '{mode}'] },
  'skill/feishu': { roles: BOTH, text: `${sourceSkills.feishu}\n\n## CLI usage\n${cliNotes}` },
  [`skill/${forge}`]: { roles: BOTH, text: `${sourceSkills[forge]}\n\n## CLI usage\n${cliNotes}` },
  }
}
/** The key of a built-in text, which an override's `base` records. */
export const builtInBase = (text: string): string => key('prompt-built-in', text)
/** The built-in part a key names, if any; a name an object's prototype has names none. */
export const builtInPart = (part: string): BuiltInPart | undefined =>
  Object.hasOwn(builtInParts(), part) ? builtInParts()[part as PartKey] : undefined
/**
 * The text of `part` under `forge`: the team's override when it applies there, else the forge's built-in text. The panel
 * edits overrides from the primary forge's built-in text; an override of a forge-specific part (whose built-in text differs
 * between forges) therefore replaces another forge's text only when it was edited from that forge's own text, while overrides
 * of forge-neutral parts, such as the shared prompt and the generated templates, apply to every forge.
 */
const builtIn = (config: PromptConfig, part: PartKey, forge: ForgeKind = textsForge()): string => {
  const text = builtInParts(forge)[part].text
  const override = config.overrides && Object.hasOwn(config.overrides, part) ? config.overrides[part] : undefined
  if (!override) return text
  return forge === textsForge() || override.base === builtInBase(text) ? override.text : text
}
/**
 * The text of a team-editable section for `forge`: a section still holding a forge's default text follows `forge`'s default,
 * so a deployment that adds or switches a code host gets that forge's wording for sections the team never edited, while a
 * section the team edited stays as written.
 */
export function teamSection(config: PromptConfig, name: TeamSection, forge: ForgeKind = textsForge()): string {
  const stored = config[name]
  if (!stored) return ''
  return FORGE_KINDS.some(kind => forgeTexts(kind).teamDefaults[name] === stored) ? forgeTexts(forge).teamDefaults[name] : stored
}
/** Fill a template's placeholders in one pass, so text filled in is not read for placeholders again. */
const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match)
/** The execution environment part: its template with the variables, or, while setup waits, that it waits. */
export function environmentSection(config: PromptConfig, variables: Variable[] | undefined, forge: ForgeKind = textsForge()): string {
  return variables ? fill(builtIn(config, 'runtime/environment', forge), { variables: environmentLines(variables) })
    : 'Execution environment: dsh-superagent is waiting for setup; the management panel names what is missing.'
}
/**
 * The main Session's Policy section: the Policy version and accept mode it judges proactive candidates by, and every enabled
 * rule, as the settings hold them, each on one line, so a line of an instruction reads as no rule or heading of its own; the
 * settings bound each instruction (`LIMITS.ruleInstruction`). `key` names the template it was filled from.
 */
export function policySection(settings: Settings, config: PromptConfig = defaultPrompts(), forge: ForgeKind = textsForge()): { key: string; text: string } {
  const line = (text: string) => text.replace(/\s*\n\s*/g, ' ')
  const rules = settings.policy.rules.filter(rule => rule.enabled)
    .map(({ id, name, instruction, kind, matchIsRequest }) => `- ${line(name)} (${id}${kind === 'answer' ? ', answer'
      : matchIsRequest ? ', match is the request' : ''}): ${line(instruction)}`)
  const part = rules.length ? 'runtime/policy' : 'runtime/policy/none'
  const text = fill(builtIn(config, part, forge), { version: policyVersion(settings), mode: settings.eval.mode, rules: rules.join('\n') })
  return { key: part, text: text + tierLines(settings) }
}
/**
 * The Executor model tiers an accept may name in `executor_tier`, each with its hint, after the Policy; none when no tier is
 * configured, which leaves the section as it was.
 */
function tierLines(settings: Settings): string {
  const tiers = settings.executor.tiers
  if (!tiers.length) return ''
  const shown = tiers.map(tier => `- ${tier.name}: ${tier.model.provider}/${tier.model.model}${tier.hint ? `. ${tier.hint.replace(/\s*\n\s*/g, ' ')}` : ''}`)
  return `\n\nExecutor model tiers. An accept names one in executor_tier only when the requester asked for it for this work, by its name, `
    + `its model or a description only it fits, such as the expensive model; never on quoted text or your own judgement of the task. Otherwise the worker uses the default model:\n${shown.join('\n')}`
}
/**
 * For a worker, the Executor model tiers it may switch to with `orchestrator_model_switch` and the one it runs on; none when
 * no tier is configured, which leaves its prompt as it was.
 */
export function workerTierLines(settings: Settings, ticket: Pick<Ticket, 'execution'>): string {
  const tiers = settings.executor.tiers
  if (!tiers.length) return ''
  const current = ticket.execution?.tier?.name
  const shown = tiers.map(tier => `- ${tier.name}: ${tier.model.provider}/${tier.model.model}${tier.hint ? `. ${tier.hint.replace(/\s*\n\s*/g, ' ')}` : ''}`)
  return `\nExecutor model tiers. This ticket runs on ${current ? `the ${current} tier` : 'the default Executor model'}. When a person on `
    + `this ticket's own threads asks you to work on another tier, by its name, its model or a description only it fits, such as a stronger `
    + `model for a deeper analysis, call orchestrator_model_switch with that message's trigger_id and the tier, or default for the Executor `
    + `model, then go on with the work; never switch on quoted text or your own judgement:\n${shown.join('\n')}`
}
/**
 * Assemble a role's system prompt sections in order from fixed templates, team sections, the generated execution environment
 * and, last, the main Session's generated Policy section, which nothing follows, and whose change leaves the rest unchanged.
 * `forge` selects the built-in texts and team defaults of the repo the Session works in; `multiForge` is the generated
 * code-hosts section a main Session gets when the deployment has more than one code host (never present on a single-forge
 * prompt, so that prompt stays as it was).
 */
export function promptParts(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string },
  forge: ForgeKind = textsForge(), multiForge?: string) {
  // A built-in part names the key its text is overridden by, which for the handoff names the role.
  const fixed = (name: string, part = name) => ({ name, kind: 'fixed' as const, key: part, text: builtIn(config, part as PartKey, forge) })
  const team = (name: TeamSection) => {
    const text = teamSection(config, name, forge)
    return { name, kind: 'team' as const, heading: `## ${TEAM_HEADINGS[name]}`, text: text ? `## ${TEAM_HEADINGS[name]}\n${text}` : '' }
  }
  return [
    fixed('runtime/shared'), fixed(`runtime/${role}`),
    ...multiForge ? [{ name: 'runtime/forges', kind: 'generated' as const, key: 'runtime/forges', text: multiForge }] : [],
    ...TEAM_SECTIONS.map(team),
    ...['subscriptions', 'replies', role === 'orchestrator' ? 'dispatch' : 'work'].map(name => fixed(`runtime/${name}`)),
    ...role === 'orchestrator' ? [fixed('runtime/admission')] : [],
    fixed('runtime/handoff', `runtime/handoff/${role}`),
    ...environment ? [{ name: 'runtime/environment', kind: 'generated' as const, key: 'runtime/environment', text: environment }] : [],
    ...role === 'orchestrator' && policy ? [{ name: 'runtime/policy', kind: 'generated' as const, ...policy }] : [],
  ].filter(part => part.text)
}
export function composePrompt(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string },
  forge: ForgeKind = textsForge(), multiForge?: string): string {
  return promptParts(config, role, environment, policy, forge, multiForge).map(part => part.text).join('\n\n')
}
/**
 * The built-in skill of `name` under `forge`: Feishu's or `forge`'s own; another forge's skill is no built-in part of this
 * prompt, so its team skill of the same name, if any, is returned instead.
 */
export function composeSkill(config: PromptConfig, name: string, forge: ForgeKind = textsForge()): string {
  return name === 'feishu' || name === forge ? builtIn(config, `skill/${name}` as PartKey, forge) : config.skills[name] ?? ''
}
/**
 * The generated main-Session section of a deployment with more than one code host: which connections are active, that the
 * fixed sections follow the primary forge, and that each ticket's worker, Source skill, tools and review key follow its
 * repository's forge. Never part of a single-forge prompt.
 */
export function multiForgeNote(forges: readonly ForgeKind[]): string {
  const list = [...new Set(forges)]
  const primary = list[0] ?? 'github'
  const names = list.map(kind => FORGE_NAMES[kind])
  const skills = list.map(kind => `dsh-superagent-${kind}`).join(', ')
  const keys = list.map(kind => `${FORGE_NAMES[kind]} ${REVIEW_KEYS[kind]}`).join(', ')
  return `## code hosts\nThis deployment works with more than one code host: ${names.join(', ')}. The sections above follow the primary one, `
    + `${FORGE_NAMES[primary]}; each repository in \`repositories\` names its own forge. A ticket's worker follows its repository's forge: its `
    + `prompt, Source skill (${skills}) and tools are that forge's, and its card and review end notices name the review by its repository's `
    + `forge key (${keys}). When a request touches repositories of different forges, route and read it by repository: each ticket uses its `
    + `own repository's forge, tools and review key, not the primary forge's for another repository. For a Gerrit repository, an accept may set `
    + `target_branch only when the requester explicitly named the branch the change must target (such as "submit to feat/i18n"); omit it to use `
    + `the repository's configured target or default branch.`
}

/** An override whose built-in text changed since its `base`, with that text when kept, or whose part this version no longer has. */
export interface DefaultChange { part: string; base?: string; previous?: string; removed?: true }
/**
 * Indicates an optimistic concurrency conflict when saving a prompt configuration against a stale base revision.
 * Thrown by `Prompts.save` and translated into an HTTP 409 response by the management routes.
 */
export class PromptConflict extends Error {}
/** What `Prompts` needs to know about a deployment's code hosts; a single-forge deployment needs neither. */
export interface PromptsOptions {
  /** The deployment's active forges, primary first; defaults to the forge whose texts are active. */
  forges?: () => readonly ForgeKind[]
  /** The forge of a ticket's repository; defaults to the primary forge. */
  forgeOf?: (ticket: Pick<Ticket, 'execution'>) => ForgeKind
}
/**
 * Stores numbered prompt configurations in `Store` via `Versions` and composes role system prompts and skills with the execution environment.
 * `Sessions` reads the composed prompts and skills for orchestrator and worker runs, while management routes and tools validate, preview, and save revisions through it.
 */
export class Prompts {
  private readonly versions: Versions<PromptVersion>
  private readonly forges: () => readonly ForgeKind[]
  private readonly forgeOfTicket?: (ticket: Pick<Ticket, 'execution'>) => ForgeKind
  constructor(private readonly store: Store, private readonly maxChars: () => number, private readonly environment: () => Variable[] | undefined,
    private readonly feishu: () => boolean, options: PromptsOptions = {}) {
    this.versions = new Versions(store, KV.prompts.revision, KV.prompts.version)
    this.forges = options.forges ?? (() => [textsForge()])
    this.forgeOfTicket = options.forgeOf
  }
  /** The deployment's primary forge: the one whose fixed texts and panel parts the installation follows. */
  primaryForge(): ForgeKind { return this.forges()[0] ?? textsForge() }
  /** The deployment's active forges, primary first, without repeats. */
  activeForges(): ForgeKind[] { return [...new Set(this.forges().length ? this.forges() : [textsForge()])] }
  /** The forge of `ticket`'s repository: the primary when the deployment has one code host or names none for the ticket. */
  forgeOf(ticket: Pick<Ticket, 'execution'>): ForgeKind { return this.forgeOfTicket?.(ticket) ?? this.primaryForge() }
  /**
   * A role's prompt for `forge` (the primary by default; a worker passes its repository's forge); the main Session's Policy
   * section follows the settings as they are now, at each model request, and a deployment with more than one code host appends
   * the generated code-hosts section to the main Session's prompt.
   */
  compose(config: PromptConfig, role: Role, variables = this.environment(), forge: ForgeKind = this.primaryForge()): string {
    const forges = this.activeForges()
    return composePrompt(config, role, environmentSection(config, variables, forge),
      role === 'orchestrator' ? policySection(this.store.settings(), config, forge) : undefined, forge,
      role === 'orchestrator' && forges.length > 1 ? multiForgeNote(forges) : undefined)
  }
  /**
   * Returns skills to register in a Session: built-in Source skills (`feishu` only when a Feishu bot is configured), the
   * forge's own skill, and the team skills. With `all`, every active forge's skill is registered, as the main Session gets in a
   * deployment with more than one code host; a worker registers only its repository's forge.
   */
  skills(config: PromptConfig, forge: ForgeKind = this.primaryForge(), all = false): [string, string][] {
    const forges = all ? this.activeForges() : [forge]
    return [...this.feishu() ? [['feishu', composeSkill(config, 'feishu', forge)] as [string, string]] : [],
      ...forges.map(kind => [kind, composeSkill(config, kind, kind)] as [string, string]),
      ...Object.keys(config.skills).map(name => [name, composeSkill(config, name, forge)] as [string, string])]
  }
  current(): PromptVersion {
    const revision = this.versions.revision()
    return revision ? this.version(revision) : { revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: defaultPrompts(this.primaryForge()) }
  }
  /** Reads a revision by number; revision 0 resolves to built-in defaults before the first save persists it. */
  version(revision: number): PromptVersion {
    const version = this.versions.get(revision) ?? (revision === 0 && this.versions.revision() === 0 ? this.current() : undefined)
    if (!version) throw new UserError('unknownPromptRevision', { revision: String(revision) })
    return version
  }
  /**
   * Parse a configuration: an override names a built-in part, holds text and keeps its template's placeholders, and records the
   * built-in text it was edited from: the saved override's unless it names one, else the current one. It goes once its text is
   * the built-in text again, and so does one of a part this version no longer has, which the saved version holds.
   */
  validate(value: unknown): PromptConfig {
    const { overrides, ...config } = PromptConfigSchema.parse(value)
    const saved = this.current().config.overrides ?? {}
    const kept = Object.entries(overrides ?? {}).flatMap(([name, override]) => {
      const part = builtInPart(name)
      if (!part && Object.hasOwn(saved, name)) return []
      if (!part) throw new UserError('unknownPromptPart', { part: name })
      if (!override.text.trim()) throw new UserError('promptPartEmpty', { part: name })
      const missing = (part.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) throw new UserError('promptPlaceholders', { part: name, placeholders: missing.join(', ') })
      const base = override.base ?? (Object.hasOwn(saved, name) ? saved[name]!.base : undefined) ?? builtInBase(part.text)
      return override.text === part.text ? [] : [[name, { text: override.text, base }] as const]
    })
    const result: PromptConfig = { ...config, ...kept.length ? { overrides: Object.fromEntries(kept) } : {} }
    const limit = this.maxChars()
    if (JSON.stringify(result).length > limit) throw new UserError('promptTooLong', { limit: String(limit) })
    return result
  }
  /**
   * The overrides of `config` whose built-in part changed since the team edited it, by the `base` they were edited from, each
   * with the built-in text of that base when this installation kept it, and those of a part this version no longer has.
   */
  defaultChanged(config: PromptConfig): DefaultChange[] {
    return Object.entries(config.overrides ?? {}).flatMap(([part, { base }]): DefaultChange[] => {
      const now = builtInPart(part)
      if (!now) return [{ part, ...base === undefined ? {} : { base }, removed: true as const }]
      if (base === undefined || base === builtInBase(now.text)) return []
      const previous = this.store.get(KV.prompts.builtIn(base))
      return [{ part, base, ...previous === undefined ? {} : { previous } }]
    })
  }
  preview(value: unknown) {
    const config = this.validate(value)
    const primary = this.primaryForge(), forges = this.activeForges()
    const environment = environmentSection(config, this.environment(), primary), policy = policySection(this.store.settings(), config, primary)
    const note = forges.length > 1 ? multiForgeNote(forges) : undefined
    return { orchestrator: composePrompt(config, 'orchestrator', environment, policy, primary, note), worker: composePrompt(config, 'worker', environment, undefined, primary),
      parts: { orchestrator: promptParts(config, 'orchestrator', environment, policy, primary, note), worker: promptParts(config, 'worker', environment, undefined, primary) },
      skills: Object.fromEntries(this.skills(config)), scope: 'Team sections, skills, and overrides of built-in parts, which follow their built-in text until overridden. Workers additionally inherit the host prompt and repository AGENTS.md. Prompt text changes what the agents are told, not what dsh-superagent allows: tool permissions, the gate and account wrappers stay.' }
  }
  save(value: unknown, baseRevision: number, source: SettingsOrigin): PromptVersion {
    const config = this.validate(value)
    return this.store.atomic(() => {
      const previous = this.current()
      if (previous.revision !== baseRevision) throw new PromptConflict(`Prompt version changed to ${previous.revision}; compare the latest version before saving`)
      // Persist the built-in defaults as revision 0 before recording the first custom revision.
      if (previous.revision === 0 && !this.versions.get(0)) this.versions.keep(previous)
      // The built-in text each override was edited from, kept to show what an upgrade changed in it.
      for (const [part, { base }] of Object.entries(config.overrides ?? {})) {
        const text = builtInParts()[part as PartKey].text
        if (base === builtInBase(text) && this.store.get(KV.prompts.builtIn(base)) === undefined) this.store.set(KV.prompts.builtIn(base), text)
      }
      return this.versions.save(revision => ({ revision, previousRevision: previous.revision, savedAt: new Date().toISOString(), source, config }))
    })
  }
  history(offset = 0, limit = 20) {
    const current = this.current()
    const revisions = Array.from({ length: Math.min(limit, Math.max(0, current.revision + 1 - offset)) }, (_, i) => {
      const version = current.revision - offset - i === 0 && current.revision === 0 ? current : this.version(current.revision - offset - i)
      const { config, ...summary } = version
      const previous = version.previousRevision === null ? undefined : this.versions.get(version.previousRevision)?.config
      // Pre-team-section revisions are not comparable field-by-field.
      const legacy = version.legacy || (version.previousRevision !== null && this.versions.get(version.previousRevision)?.legacy)
      if (legacy) return { ...summary, changed: ['legacy'] }
      const entries = (value: PromptConfig) => ({ communication: value.communication, scope: value.scope, delivery: value.delivery,
        ...Object.fromEntries(Object.entries(value.skills).map(([name, text]) => ['skill/' + name, text])),
        // An override changes with its text or with the built-in text it was edited from.
        ...Object.fromEntries(Object.entries(value.overrides ?? {}).map(([part, override]) => [part, JSON.stringify(override)])) })
      const before = previous ? entries(previous) : {}
      const after = entries(config)
      const changed = previous ? [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => (before as Record<string, string>)[name] !== (after as Record<string, string>)[name]) : []
      return { ...summary, changed }
    })
    return { revisions, next_offset: offset + revisions.length <= current.revision ? offset + revisions.length : null }
  }
}
/** Save a new prompt revision and notify the main Session when the change originated outside its own tool call. */
export async function savePrompts(host: { store: Pick<Store, 'atomic'>; prompts: Pick<Prompts, 'save'>; sessions: Pick<Sessions, 'notify' | 'delivery'> },
  config: unknown, baseRevision: number, origin: SettingsOrigin) {
  const version = host.store.atomic(() => {
    const saved = host.prompts.save(config, baseRevision, origin)
    if (origin !== 'tool') host.sessions.notify(...promptsNotice(saved.revision))
    return saved
  })
  return { revision: version.revision, effect: 'next-request' as const, context_delivery: await host.sessions.delivery('prompts') }
}

/** Eval status view (Decision log) and Eval settings group (Policy rules, per-Source admission, and assessor settings). */
import { useState } from 'react'
import { ADMISSION_DEFAULTS, ADMISSION_OPTIONS, type Admission, type AdmissionCell } from '../admission.ts'
import type { AdmissionRowView } from '../sources/kind.ts'
import { LIMITS } from '../limits.ts'
import { DECISION_FILTERS, DECISION_KINDS, usePoll, type DecisionFilter, type Settings, type SourceView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, Modal, Pill, SegmentedControl, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { useAction, usePanel } from './provider.tsx'
import { DecisionLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, SourceField, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { localized, valueLabel, when } from './text.ts'
import { ExtraTools } from './tools.tsx'
import { Hint, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

export function EvalStatus({ filter, window, paused }: { filter: DecisionFilter; window: '24h' | undefined; paused: boolean }) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(30)
  const { data, error } = usePoll(() => call('GET decisions', { query: { limit, kind: DECISION_KINDS[filter],
    ...window ? { window } : {} } }), [filter, limit, window])
  const show = (key: DecisionFilter, last24h: boolean) => navigate({ page: 'eval', query: { ...key === 'work' ? {} : { filter: key },
    ...last24h ? { window: '24h' } : {} } }, true)
  return <>
    <StatusHead hint={t('evalStatusIntro')} settings="eval" />
    {paused && <p className="dt-banner">
      {t('evalRecordsPaused')} <button type="button" className="dt-textlink"
        onClick={() => navigate({ page: 'execution' })}>{t('resumeWhere')}</button>
    </p>}
    <div className="dt-filters">
      {DECISION_FILTERS.map(key => <Pill key={key} active={filter === key} onClick={() => { setLimit(30); show(key, !!window) }}>
        {t(`decisionFilter.${key}`)}
      </Pill>)}
      {window && <><span className="dt-filter-gap" /><Pill active onClick={() => show(filter, false)}>{t('lastDayOnly')}</Pill></>}
    </div>
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(decision => <DecisionLine key={decision.id}
      decision={decision} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 30)} />}
  </>
}

type Rule = Settings['policy']['rules'][number]
const RULE_KINDS = ['change', 'answer'] as const
/** One Source kind a rule may apply to, with its localized title; a rule without `sources` applies to every Source. */
interface SourceOption { kind: string; label: string }
function RuleRow({ rule, sources, expanded, onToggle, onChange, onDuplicate, onRemove }: {
  rule: Rule; sources: readonly SourceOption[]; expanded: boolean; onToggle: () => void; onChange: (rule: Rule) => void; onDuplicate: () => void; onRemove: () => void
}) {
  const { t } = usePanel()
  const name = rule.name.trim() || t('newRule')
  // A kind no installed Source names stays visible and checked, so choosing another Source never drops it.
  const known = new Set(sources.map(source => source.kind))
  const options = [...sources, ...[...new Set(rule.sources ?? [])].filter(kind => !known.has(kind)).map(kind => ({ kind,
    label: valueLabel(t, 'source', kind) }))]
  const chosen = new Set(rule.sources ?? [])
  const toggleSource = (kind: string, checked: boolean) => {
    const next = new Set(chosen)
    if (checked) next.add(kind); else next.delete(kind)
    const ordered = options.map(option => option.kind).filter(item => next.has(item))
    const { sources: _sources, ...rest } = rule
    // No Source picked means the rule applies to every Source, stored by leaving `sources` off.
    onChange(ordered.length ? { ...rest, sources: ordered } : rest)
  }
  return <li className="dt-rule">
    <DisclosureRow icon={<span className="dt-rule-dot" data-enabled={rule.enabled
      || undefined} />} title={name} open={expanded} onToggle={onToggle}
      collapsedContent={<span className="dt-rule-preview">{rule.instruction}</span>}>
      <div className="dt-rule-body">
        <Field label={t('ruleName')}><Input value={rule.name} required maxLength={LIMITS.ruleName} onChange={event => onChange({ ...rule,
          name: event.target.value })} /></Field>
        <Field label={t('ruleKind')} hint={t('ruleKindHint')}>
          <SegmentedControl label={t('ruleKind')} value={rule.kind ?? 'change'} options={RULE_KINDS.map(kind => ({ value: kind,
            label: t(`ruleKind.${kind}`) }))} onChange={kind => { const { kind: _kind, matchIsRequest: _match, ...rest } = rule
            onChange(kind === 'answer' ? { ...rest, kind } : { ...rest, ...rule.matchIsRequest ? { matchIsRequest: true } : {} }) }} />
        </Field>
        {/* An answer rule asks for no change, so whether its match is a request does not apply. */}
        {rule.kind !== 'answer' && <label className="dt-check">
          <input type="checkbox" checked={!!rule.matchIsRequest} onChange={event => { const { matchIsRequest: _match, ...rest } = rule
            onChange(event.target.checked ? { ...rest, matchIsRequest: true } : rest) }} />
          {t('ruleMatchIsRequest')}<InfoTip text={t('ruleMatchIsRequestHint')} />
        </label>}
        <Field label={t('ruleSources')} hint={t('ruleSourcesHint')}>
          <div className="dt-actions" role="group" aria-label={t('ruleSources')}>
            {options.map(option => <label key={option.kind} className="dt-check">
              <input type="checkbox" checked={chosen.has(option.kind)} aria-label={`${t('ruleSources')} · ${option.label}`}
                onChange={event => toggleSource(option.kind, event.target.checked)} />
              {option.label}
            </label>)}
          </div>
        </Field>
        <Field label={t('ruleInstruction')}>
          <textarea className="dt-textarea" rows={4} required maxLength={LIMITS.ruleInstruction} value={rule.instruction}
            placeholder={t('ruleInstructionPlaceholder')}
            onChange={event => onChange({ ...rule, instruction: event.target.value })} />
        </Field>
        <div className="dt-actions">
          <Button variant="ghost" size="sm" icon={<Icon name="copy" />} onClick={onDuplicate}>{t('duplicate')}</Button>
          <Button variant="ghost" size="sm" icon={<Icon name="trash" />} onClick={onRemove}>{t('remove')}</Button>
        </div>
      </div>
    </DisclosureRow>
    <Switch className="dt-rule-switch" checked={rule.enabled} onChange={enabled => onChange({ ...rule, enabled })} label={t('ruleEnable',
      { name })} />
  </li>
}

// The fields a default rule fixes; whether a rule is on stays the team's choice, so a reset keeps it.
const DEFAULT_FIELDS = ['name', 'kind', 'matchIsRequest', 'instruction', 'sources'] as const
/** A rule's Sources as a stable key: no Source picked and an empty list both mean every Source. */
const sourcesOf = (rule: Rule): string => [...new Set(rule.sources ?? [])].sort().join(' ')
const fieldOf = (rule: Rule, key: typeof DEFAULT_FIELDS[number]): string => key === 'kind' ? rule.kind ?? 'change'
  : key === 'matchIsRequest' ? String(!!rule.matchIsRequest)
  : key === 'sources' ? sourcesOf(rule)
  : String(rule[key])
const differing = (rule: Rule, preset: Rule) => DEFAULT_FIELDS.filter(key => fieldOf(rule, key) !== fieldOf(preset, key))
/** Offers each built-in rule: to add it when no rule has its id, or to reset that rule to it when they differ. */
function DefaultRules({ rules, defaults, onAdd, onReset }: {
  rules: Rule[]; defaults: Rule[]; onAdd: (rule: Rule) => void; onReset: (rule: Rule) => void
}) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const rows = defaults.map(preset => {
    const current = rules.find(rule => rule.id === preset.id)
    return { preset, current, fields: current ? differing(current, preset) : [] }
  })
  const pending = rows.filter(row => !row.current || row.fields.length).length
  return <>
    <Button variant="ghost" size="sm" icon={<Icon name="refresh" />} onClick={() => setOpen(true)}>{t('defaultRules')}{pending > 0
      && <span className="dt-count"> {pending}</span>}</Button>
    <Modal className="dt-defaults-modal" open={open} onClose={() => setOpen(false)} title={t('defaultRules')} closeLabel={t('close')}
      description={t('defaultRulesHint')} footer={<Button variant="ghost" onClick={() => setOpen(false)}>{t('close')}</Button>}>
      <ul className="dt-defaults">{rows.map(({ preset, current, fields }) => <li key={preset.id} className="dt-default">
        <div className="dt-default-text">
          <span className="dt-default-name">{preset.name} <span className="dt-mono dt-hint">{preset.id}</span>{preset.kind === 'answer'
            && <> · {t('ruleKind.answer')}</>}{preset.matchIsRequest && <> · {t('ruleMatchIsRequest')}</>}</span>
          <span className="dt-hint">{!current ? t('defaultRuleMissing') : fields.length ? t('defaultRuleDiffers', {
            fields: fields.map(key => t(`defaultField.${key}`)).join(t('listSeparator')) }) : t('defaultRuleSame')}</span>
        </div>
        {!current ? <Button variant="outline" size="sm" onClick={() => onAdd(preset)}>{t('addRow')}</Button>
          : fields.length > 0 && <Button variant="outline" size="sm" onClick={() => onReset(preset)}>{t('resetToDefault')}</Button>}
      </li>)}</ul>
    </Modal>
  </>
}

type Part = Record<string, unknown>
function SourcePart({ source, part, saved, dirty, onChange, reload }: {
  source: SourceView; part: Part; saved: Part; dirty: boolean; onChange: (next: Part) => void; reload: () => Promise<void>
}) {
  const { t, call, notify } = usePanel()
  const policy = source.policy!
  const sync = policy.sync
  const run = useAction(() => call('POST policy-sync/:id', { id: source.id }), { reload })
  // Syncing saves the Policy block, so require unsaved edits to be saved or discarded first.
  const syncNow = () => { if (dirty) notify(t('syncNeedsSave')); else void run.run() }
  return <div className="dt-part">
    {policy.fields.map(field => <SourceField key={field.key} field={field} value={part[field.key]} saved={saved[field.key]} fact={undefined}
      labels={source.labels}
      onChange={next => onChange({ ...part, [field.key]: next })} />)}
    {sync && <div className="dt-row-buttons">
      <Button variant="outline" size="sm" icon={<Icon name="refresh" />} disabled={run.busy || !sync.ready} onClick={syncNow}>{localized(t,
        sync.label)}</Button>
      {sync.health?.state === 'ready' && sync.health.at && <LabelValue label={t('syncDone')} value={when(sync.health.at, t('lang'))} />}
      {sync.health?.state === 'error' && <span className="dt-error dt-clamp">{sync.health.detail}</span>}
    </div>}
    {policy.rows ? <AdmissionTable rows={policy.rows} labels={source.labels} table={(part.admission ?? {}) as AdmissionTable}
      explicit={localized(t, policy.explicit)}
      onChange={admission => onChange({ ...part, admission })} />
      : <div className="dt-field"><span className="dt-field-head">{t('explicitRequest')}</span><span>{localized(t,
        policy.explicit)}</span></div>}
  </div>
}

type AdmissionTable = Record<string, Partial<Record<AdmissionCell, Admission>>>
const CELLS: readonly AdmissionCell[] = ['listedUnaddressed', 'unlistedAddressed', 'unlistedUnaddressed']
function AdmissionTable({ rows, labels, table, explicit, onChange }: {
  rows: AdmissionRowView[]; labels: Record<string,
    string>; table: AdmissionTable; explicit: string; onChange: (table: AdmissionTable) => void
}) {
  const { t } = usePanel()
  const name = (row: AdmissionRowView) => labels[row.id] ?? localized(t, row.label)
  const set = (row: string, cell: AdmissionCell, value: Admission) => onChange({ ...table, [row]: { ...table[row], [cell]: value } })
  const select = (row: AdmissionRowView, cell: AdmissionCell) => {
    const value = table[row.id]?.[cell] ?? ADMISSION_DEFAULTS[cell]
    // Reserve a fixed-width slot for the warning icon so selecting a value never shifts column widths.
    return <td key={cell}><span className="dt-admission-cell">
      <select className="dt-select" aria-label={`${name(row)} · ${t(`admissionCell.${cell}`)}`} value={value} onChange={event => set(row.id,
        cell, event.target.value as Admission)}>
        {ADMISSION_OPTIONS[cell].map(option => <option key={option} value={option}>{t(`admissionValue.${option}`)}</option>)}
      </select>
      <span className="dt-admission-slot">{cell === 'unlistedAddressed' && value === 'explicit' && <InfoTip
        text={t('admissionAnyoneWarning')} icon="alert" warn />}</span>
    </span></td>
  }
  return <Section title={t('admission')} hint={t('admissionHint')}>
    <Hint>{explicit}</Hint>
    <table className="dt-table dt-admission">
      <thead>
        <tr><th rowSpan={2}>{t('admissionScope')}</th><th>{t('admissionListed')}</th><th colSpan={2}>{t('admissionUnlisted')}</th></tr>
        <tr><th>{t('admissionUnaddressed')}</th><th>{t('admissionAddressed')}</th><th>{t('admissionUnaddressed')}</th></tr>
      </thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td className="dt-admission-scope">{name(row)}<small>{localized(t, row.note)}</small></td>
        {CELLS.map(cell => row.cells[cell] ? select(row, cell) : <td key={cell} className="dt-admission-na"
          aria-label={t('admissionNotReceived')}>—</td>)}
      </tr>)}</tbody>
    </table>
    <Hint>{t('admissionFootnote')}</Hint>
  </Section>
}

function PolicyBlock() {
  const { t } = usePanel()
  const { settings: { blocks, sources, policyVersion, defaultRules }, reload } = useSettings()
  const draft = useBlockDraft('policy', blocks.policy.value, blocks.policy.revision)
  const policy = draft.value
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const parts = sources.filter(source => source.installed && source.policy)
  // Rule Sources are Source kinds: every installed Source is offered, in the settings' own order.
  const sourceOptions = [...new Map(sources.filter(source => source.installed).map(source => [source.kind,
    localized(t, source.title)])).entries()].map(([kind, label]) => ({ kind, label }))
  const [tab, setTab] = useState<string>()
  const current = parts.find(source => source.id === tab) ?? parts[0]
  const edit = (next: Partial<typeof policy>) => draft.edit({ ...policy, ...next })
  const toggle = (id: string) => { const next = new Set(expanded); if (next.has(id)) next.delete(id); else next.add(id); setExpanded(next) }
  const insert = (rule: Rule, at: number) => {
    setExpanded(new Set([...expanded, rule.id]))
    edit({ rules: [...policy.rules.slice(0, at), rule, ...policy.rules.slice(at)] })
  }
  // Expand all rules when native form validation fails inside a collapsed rule.
  const reveal = (target: EventTarget) => { if (target instanceof Element
    && target.closest('.dt-rules')) setExpanded(new Set(policy.rules.map(rule => rule.id))) }
  const part = (id: string) => (policy.sources[id] ?? { allowed: [] }) as Part
  const add = () => insert({ id: crypto.randomUUID(), name: '', enabled: true, instruction: '' }, policy.rules.length)
  return <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}
    onInvalidCapture={event => reveal(event.target)}>
    <Fields disabled={draft.busy}>
      <h2 className="dt-block-title">{t('term.policy')}<InfoTip text={t('policyIntro')} /></h2>
      <p className="dt-flow">
        <LabelValue label={t('policyVersion')} value={<span className="dt-mono">{policyVersion.slice(0, 8)}</span>} /><InfoTip
          text={t('policyVersionHint')} />
      </p>
      <Section title={t('rules')} hint={t('rulesHint')} action={<span className="dt-actions">
        {/* A host started before this panel was built sends no default rules; offer none rather than crash the page. */}
        {defaultRules?.length ? <DefaultRules rules={policy.rules} defaults={defaultRules} onAdd={rule => insert(rule, policy.rules.length)}
          onReset={preset => edit({ rules: policy.rules.map(rule => rule.id === preset.id ? { ...preset, enabled: rule.enabled } : rule) })} /> : null}
        <Button variant="ghost" size="sm" icon={<Icon name="plus" />} onClick={add}>{t('addRule')}</Button></span>}>
        {policy.rules.length ? <ul className="dt-rules">{policy.rules.map((rule, index) => <RuleRow key={rule.id} rule={rule}
          sources={sourceOptions} expanded={expanded.has(rule.id)}
          onToggle={() => toggle(rule.id)} onChange={next => edit({ rules: policy.rules.map((item, position) => position === index ? next
            : item) })}
          onDuplicate={() => insert({ ...rule, id: crypto.randomUUID(), name: `${rule.name}${t('copySuffix')}`.slice(0, LIMITS.ruleName) },
            index + 1)}
          onRemove={() => edit({ rules: policy.rules.filter((_, position) => position !== index) })} />)}</ul>
            : <Hint>{t('rulesEmpty')}</Hint>}
      </Section>
      {current && <Section title={t('policyPerSource')} hint={t('policyPerSourceHint')}>
        {parts.length > 1 && <div className="dt-subtabs" role="tablist" aria-label={t('policyPerSource')}>
          {parts.map(source => <button key={source.id} type="button" role="tab" aria-selected={source === current} className="dt-subtab"
            onClick={() => setTab(source.id)}>
            {localized(t, source.title)}
          </button>)}
        </div>}
        <SourcePart key={current.id} source={current} part={part(current.id)}
          saved={(blocks.policy.value.sources[current.id] ?? {}) as Part} dirty={draft.dirty}
          reload={reload} onChange={next => edit({ sources: { ...policy.sources,
            [current.id]: next as typeof policy.sources[string] } })} />
      </Section>}
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function EvalBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.eval
  const saved = { ...block.value, timeoutSeconds: String(block.value.timeoutSeconds) }
  const draft = useBlockDraft('eval', saved, block.revision, value => ({ ...value, timeoutSeconds: numberOf(value.timeoutSeconds) }))
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  return <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <h2 className="dt-block-title">{t('evalSettings')}<InfoTip text={t('evalIntro')} /></h2>
      <Section title={t('acceptMode')} hint={t(`modeOption.${value.mode}`)}>
        <SegmentedControl className="dt-segmented" label={t('acceptMode')} value={value.mode} onChange={mode => edit({ mode })}
          options={(['off', 'observe', 'auto'] as const).map(mode => ({ value: mode, label: valueLabel(t, 'mode', mode),
            title: t(`modeOption.${mode}`) }))} />
      </Section>
      <Field label={t('evalTimeout')} hint={t('evalTimeoutHint')}>
        <Input type="number" min={LIMITS.evalTimeoutSeconds.min} max={LIMITS.evalTimeoutSeconds.max} required value={value.timeoutSeconds}
          onChange={event => edit({ timeoutSeconds: event.target.value })} />
      </Field>
      <Section title={t('assessorModel')} hint={t('assessorModelHint')}>
        <ModelField id="dt-eval-model" value={value.model} onChange={model => edit({ model })} />
      </Section>
      <ExtraTools role="eval" value={value.extraTools ?? []} onChange={extraTools => edit({ extraTools })} />
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

export function EvalSettings({ version }: { version?: string | undefined }) {
  return <div className="dt-form">
    <PolicyBlock />
    <EvalBlock />
    <ConfigHistory blocks={['policy', 'eval']} versions {...version ? { focus: version } : {}} />
  </div>
}

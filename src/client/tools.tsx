/** Picker for the profile tools a person grants the main Session or Executor Sessions beyond their own, under one note on the risk. */
import { useState } from 'react'
import { LIMITS } from '../limits.ts'
import { DisclosureRow, Icon, Input, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { useSettings } from './settings-kit.tsx'
import { Hint } from './widgets.tsx'

/**
 * Lists the profile's tools the role does not have, each with a checkbox, and the granted names the profile has no tool for.
 * The risk note above the list covers every grant: DSH does not say which tools only read, so no tool is marked safe or risky.
 */
export function ExtraTools({ role, value, onChange }: { role: 'eval' | 'executor'; value: string[]; onChange: (next: string[]) => void }) {
  const { t } = usePanel()
  // A host older than this panel sends no tools; offer none rather than fail, until it restarts.
  const tools = useSettings().settings.tools ?? { available: [], base: { eval: [], executor: [] } }
  const [open, setOpen] = useState(value.length > 0)
  const [filter, setFilter] = useState('')
  const base = new Set(tools.base[role])
  const offered = tools.available.filter(tool => !base.has(tool.name))
  const missing = value.filter(name => !tools.available.some(tool => tool.name === name))
  const query = filter.trim().toLowerCase()
  const shown = offered.filter(tool => !query || tool.name.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query))
  const toggle = (name: string, on: boolean) => onChange(on ? [...value, name] : value.filter(item => item !== name))
  const full = value.length >= LIMITS.extraTools
  return <DisclosureRow icon={<Icon name="shield" />} open={open} onToggle={() => setOpen(!open)}
    title={<>{t('extraTools')} <span className="dt-count">{value.length}</span></>}>
    <div className="dt-disclosure-body">
      <Hint>{t(role === 'executor' ? 'extraToolsExecutorHint' : 'extraToolsEvalHint')}</Hint>
      <p className="dt-banner">{t('extraToolsRisk')}</p>
      {offered.length > 8 && <Input type="search" icon={<Icon name="search" size={14} />} aria-label={t('extraToolsFilter')}
        placeholder={t('extraToolsFilter')} value={filter} onChange={event => setFilter(event.target.value)} />}
      {missing.length > 0 && <ul className="dt-tool-list">{missing.map(name => <li key={name} className="dt-tool">
        <label className="dt-tool-head"><input type="checkbox" checked onChange={() => toggle(name, false)} />
          <span className="dt-mono">{name}</span><Tag tone="quiet" title={t('extraToolsMissingHint')}>{t('extraToolsMissing')}</Tag></label>
      </li>)}</ul>}
      {offered.length ? <ul className="dt-tool-list">{shown.map(tool => {
        const checked = value.includes(tool.name)
        return <li key={tool.name} className="dt-tool">
          <label className="dt-tool-head"><input type="checkbox" checked={checked} disabled={!checked && full}
            onChange={event => toggle(tool.name, event.target.checked)} />
            <span className="dt-mono">{tool.name}</span></label>
          {tool.description && <span className="dt-tool-description" title={tool.description}>{tool.description}</span>}
        </li>
      })}</ul> : <Hint>{t('extraToolsNone')}</Hint>}
    </div>
  </DisclosureRow>
}

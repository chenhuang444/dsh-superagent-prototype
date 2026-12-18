/** Settings view combining versioned configuration blocks, per-source forms and policy metadata, and execution environment details. */
import { setupFields } from '../../deployment.ts'
import type { ForgeKind } from '../../forge/types.ts'
import { KV } from '../../kv.ts'
import { DEFAULT_RULES, policyVersion } from '../../policy.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import { declaredVariables, executionRoot } from '../execution-environment.ts'
import type { ToolOptions } from '../sessions.ts'
import type { Store } from '../store.ts'
import { problemOf, sourceHealth, type HealthMap, type SetupState } from './sources.ts'

function policyOf(sources: SourceRegistry, id: string, health: HealthMap) {
  const policy = sources.kind(id)?.policy
  if (!policy) return {}
  const part = sources.policyPart(id)!
  const config = sources.instance(id)?.config ?? {}
  const sync = policy.sync && { label: policy.sync.label, ready: policy.sync.ready(part), health: health[`sync:${id}`] }
  return { policy: { fields: policy.fields, explicit: policy.explicit, ...policy.rows ? { rows: policy.rows(config) } : {}, ...sync
    ? { sync } : {} } }
}
/**
 * Builds the settings view by block (`{ value, revision }`), per-Source configuration and restart-sensitive fields,
 * and execution environment details (`stateDir` provides the default ticket working directory root).
 */
export function settingsView(store: Store, sources: SourceRegistry, health: HealthMap, setup: SetupState, stateDir: string, forge: ForgeKind = 'github',
  tools: ToolOptions = { available: [], base: { eval: [], executor: [] } }) {
  const settings = store.settings()
  // A mixed deployment's added Gerrit connection is setup-read too, so editing its Source restarts the plugin like the
  // primary forge's fields; a single-forge deployment keeps its forge's fields and Feishu/Meego.
  const restarts = { ...setupFields(forge), ...(setup.deployment?.gerrit && forge !== 'gerrit' ? setupFields('gerrit') : {}) }
  const block = <V>(name: 'policy' | 'eval' | 'executor', value: V) => ({ value, revision: store.blockRevision(name) })
  return {
    policyVersion: policyVersion(settings),
    defaultRules: DEFAULT_RULES,
    tools,
    blocks: { policy: block('policy', settings.policy), eval: block('eval', settings.eval), executor: block('executor',
      settings.executor) },
    sources: sources.instances(settings).map(instance => {
      const kind = sources.kind(instance.kind)
      const problem = problemOf(instance.id, setup)
      const { id, title } = sourceHealth(sources, instance, health)
      return { id, kind: instance.kind, title, description: kind?.description ?? { zh: '', en: '' }, installed: instance.installed,
        value: { enabled: instance.enabled, config: instance.config }, revision: store.blockRevision(`source:${instance.id}`),
        restarts: restarts[instance.id] ?? [], fields: kind?.fields ?? [], facts: kind?.facts?.(setup.deployment, settings.policy.sources[instance.id]) ?? {},
        labels: store.get(KV.sources.labels(instance.id)) ?? {}, ...problem ? { problem } : {}, ...policyOf(sources, instance.id, health) }
    }),
    environment: { root: executionRoot(settings, stateDir), variables: declaredVariables(sources, settings) },
  }
}
export type SettingsView = ReturnType<typeof settingsView>
export type SourceSettingsView = SettingsView['sources'][number]

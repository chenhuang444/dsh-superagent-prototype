/**
 * The Gerrit forge's worker environment: no Gerrit credential and no Gerrit CLI reach a worker; pushes and REST writes go
 * through the host's tools. A Gerrit-only installation still gives workers fail shims for `gh` and `glab` so a habit of
 * calling them never reaches an operator's own GitHub or GitLab account; a mixed deployment already gets them from its
 * GitHub or GitLab forge. Git gets no Gerrit credential lines and no hooks, and verify is a no-op.
 */
import type { ForgeEnvironment } from './types.ts'

/** The fail shim body for a forge CLI this installation does not provide. */
const missing = (name: 'gh' | 'glab', fail: (message: string) => string): string =>
  fail(`${name} is unavailable: this installation's code host is Gerrit; use the host's gerrit_* tools to upload, comment and review, and git or orchestrator_read to inspect the local mirror.`)
export const gerritEnvironment: ForgeEnvironment = {
  // Gerrit exposes no CLI to workers; `git` and `lark-cli` are the base commands every forge keeps.
  commands: [],
  shims: (input, _run, fail) => [
    ...!input.github ? [{ name: 'gh', body: missing('gh', fail) }] : [],
    ...!input.gitlab ? [{ name: 'glab', body: missing('glab', fail) }] : [],
  ],
  blockedHint: () => 'use the host\'s gerrit_upload, gerrit_reply, gerrit_resolve, gerrit_add_reviewer and gerrit_request_attention tools; read through orchestrator_read',
  // A Gerrit deployment gives workers no git credential and no URL rewrites: the host owns every network push and fetch.
  gitConfig: () => [],
  verify: async () => {},
}

/** Validation bounds shared between host schemas and management panel forms. */
export const LIMITS = {
  ruleName: 100,
  ruleInstruction: 2000,
  evalTimeoutSeconds: { min: 30, max: 600 },
  maxWorkers: { min: 1, max: 16 },
  prepareCommand: 4000,
  retentionDays: { min: 1, max: 365 },
  tiers: 10,
  tierHint: 200,
  extraTools: 100,
  /** Companion repositories one deployment may configure beyond its primary repository. */
  repos: 10,
  /** Length of a companion repository's routing description. */
  repoDescription: 500,
  /** Length of a peer message a worker may send another ticket of its group. */
  peerMessage: 4000,
  promptMaxChars: { min: 1000, max: 1_000_000 },
  admissionContextMaxPages: { min: 1, max: 100 },
  admissionContextTimeoutMs: { min: 1, max: 90_000 },
} as const

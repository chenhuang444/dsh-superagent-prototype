/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { CleanupRecord } from './app/workspaces.ts'
/** One host-mediated Gerrit upload: the ticket, repository, project, change, Change-Id and where it lives. */
export interface GerritUploadRecord { ticketId: string; repoId: string; project: string; change: number; changeId: string; patchset?: number; at: string; url: string }

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Workspaces: the last cleanup of each ticket directory by its name, until a rebuilt directory's worker is told. */
  workspaces: { cleanup: family<CleanupRecord, [name: string]>('workspace-cleanup:') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:') },
  /**
   * GitLab Source: per-list (`issues`, `merge_requests`) `updated_after` cursor; per-Thread (`issue:12`, `mr:34`, or
   * `web:mr:34` for a companion repository) note cursor; default-branch pipeline state; and per-MR pipeline fingerprint and
   * revision (`revision` counts reported changes so each produces a distinct Trigger ID). The primary repository keeps the
   * original keys; companion repositories write their own `repo-…` families so the primary's records are untouched.
   */
  gitlab: { stream: family<{ since: string }, [stream: 'issues' | 'merge_requests']>('gitlab-stream:'),
    cursor: family<string, [thread: string]>('gitlab-cursor:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('gitlab-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [iid: number]>('gitlab-mr-ci:'),
    repoStream: family<{ since: string }, [repo: string, stream: 'issues' | 'merge_requests']>('gitlab-repo-stream:'),
    repoBranchCi: family<{ branch?: string; failures?: string[]; revision: number }, [repo: string]>('gitlab-repo-branch-ci:'),
    repoCi: family<{ fingerprint: string; revision: number }, [repo: string, iid: number]>('gitlab-repo-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  /**
   * Gerrit Source: per-repository `after:` cursor; host-mediated upload records binding a ticket and repository to its
   * change, Change-Id and patch-set; tags already seen on a change (unused when Trigger IDs suffice); and the time the
   * `observeComments` switch took effect, so ordinary comments from before it are not replayed.
   */
  gerrit: { cursor: family<string, [repo: string]>('gerrit-cursor:'),
    upload: family<GerritUploadRecord, [ticket: string, repo: string]>('gerrit-upload:'),
    written: family<true, [change: number, message: string]>('gerrit-written:'),
    observeComments: record<string>('gerrit-observe-comments') },
  /**
   * Meego Source: work items it has seen in scope; scope targets (a view's link, `todo`) whose items it took as the baseline;
   * per-work-item comment cursor (epoch milliseconds); the spaces it resolved (simple name and name); the markers of comments
   * the host wrote (marker bits to the outbox message and, once found, the comment id) and the comment ids it wrote; the next
   * work item to read when a round reads only part of the scope; and the server's UTC offset in minutes.
   */
  meego: { seen: family<true, [workItem: string]>('meego-seen:'), baseline: family<true, [target: string]>('meego-baseline:'),
    cursor: family<number, [workItem: string]>('meego-cursor:'),
    space: family<{ simpleName: string; name: string }, [projectKey: string]>('meego-space:'),
    marker: family<{ message: string; comment?: string }, [bits: string]>('meego-marker:'),
    written: family<string, [comment: string]>('meego-written:'),
    rotation: record<number>('meego-rotation'), offset: record<number>('meego-offset') },
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}

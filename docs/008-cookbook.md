# 008 Cookbook

This cookbook shows how to extend dsh-superagent. It uses the terms in [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md), and the components in [007 Architecture](007-architecture.md).

## Add a Source

This recipe implements a Source kind called `webhook`. It reads an imaginary message queue through an invented CLI, `hookq`, and converts messages to Triggers. All other interfaces are part of dsh-superagent.

The implementation has four responsibilities: translate events, define receiving and authorization rules, provide replies and context, and maintain a polling loop. The numbered steps build those pieces in order.

The example assumes this CLI contract:

- `hookq pull --after <n> --json` prints the messages after position `n`, oldest first: `{"me": "<the agent's id on the queue>", "items": […], "next": <position>}`. An item has `id`, `conversation`, `thread` (the id of the message that started its thread, absent on that message), `sender` with `id` and `bot`, `mentions_me`, `text`, `at` and `url`.
- `hookq reply --conversation <id> --to <message id> --key <key> --text <text>` replies under a message, once per key. For a conversation that was deleted it fails with `{"error": {"code": 410, "message": "…"}}` on standard error.
- `hookq thread --conversation <id> --root <message id> --json`, with `--after <cursor>` for a later page, prints a page of a thread, oldest first: `{"items": […], "next": "<cursor>"}`, without `next` on the last page.

Put the kind and its plugin entry in `src/sources/webhook.ts`, following `src/sources/github.ts`. If the Source grows, split translation, Channel and polling code into separate modules as the Feishu Source does.

### 1. Map the events onto the domain

Choose stable mappings before writing code. Trigger ids, Thread ids and Channel addresses are persisted, so changing them later can disconnect existing records.

| Concept | For the webhook queue |
| --- | --- |
| Trigger | One message |
| Thread | A message and the replies to it in one conversation: `<conversation>:<id of the first message>` |
| Actor | The sender's id on the queue, as the allowed list names it |
| Channel address | The conversation and the message a reply goes under |
| Receiving scope | A conversation, with its own row in the admission table |

If the Source's events belong to a repository, as a forge Source's do, record that repository on its Triggers and reply addresses: GitLab and Gerrit put a companion repository's id in `meta.repoId`, and in a companion reply address's `repo` and `project`, while the primary repository's forms stay unprefixed and default to `main` (the added Gerrit connection's primary repository is `gerrit`, so its Triggers name `meta.repoId: 'gerrit'`). `sourceRepoOf` in `src/app/repos.ts` reads that binding for GitHub, GitLab and Gerrit; add a new repository-bound Source there, so an accept can put the source repository first and give the primary Ticket that repository. The webhook example is not repository-bound; its requests choose repositories through Eval and routing.

### 2. Configuration: schema, fields, facts and health

The module imports what the steps below use:

```ts
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
```

```ts
const ConfigSchema = z.object({
  conversations: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    listen: z.enum(['mentions', 'all']),
  }).strict()).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
}).strict()
export type WebhookConfig = z.infer<typeof ConfigSchema>

export const webhookKind: SourceKind<WebhookConfig> = {
  kind: 'webhook',
  title: { zh: 'Webhook 队列', en: 'Webhook queue' },
  description: { zh: '接收 webhook 队列里下列对话的消息。', en: 'Receives the messages of these conversations from the webhook queue.' },
  schema: ConfigSchema,
  fields: [
    { key: 'conversations', type: 'rows', label: { zh: '接收的对话', en: 'Conversations' }, columns: [
      { key: 'id', type: 'text', label: { zh: '对话', en: 'Conversation' }, pattern: '[a-z0-9-]+' },
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
        { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
    ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: ['webhook'],
  // find, scope, channel, threadContext, policy and environment follow in the next steps.
}
```

- `kind` is the stable Source id. It appears in Trigger `source`, Thread-key prefixes, the `source:webhook` settings block and the Source Policy.
- `schema` validates stored configuration and supplies defaults. Before an operator saves an instance, the registry creates an enabled instance from those defaults. Make defaults receive nothing; this example defaults to no conversations.
- `fields` generates the Source settings form without custom panel code. A `rows` field edits entries keyed by its first column; `advanced` hides less common settings. By default a `rows` field is a compact grid for short records; add `layout: 'cards'` for records with several fields or long text: each row then becomes a card with a visible label and optional `hint` per field, a `multiline` text box for commands, a read-only saved key column, and `addLabel`/`rowLabel` wording for the Add button and card titles. A `select` field may set `wide: true` when its options are long and should wrap. Implement `refreshLabels` if the Source can resolve ids to display names. Save those names under `KV.sources.labels(kind)`. Columns with `choose` and `refresh` can then offer them.
- Optional `facts(deployment)` displays values derived by setup, such as the account behind a CLI. Setup reads the primary forge's Source fields, an added Gerrit connection's fields, Feishu's and Feishu Project's, listed by `setupFields(forge)` (`SETUP_FIELDS` is that map for a GitHub deployment), so this example supplies no facts.
- `health` declares the Source's health entries, initially `starting`. Registration claims each name and refuses collisions with entries such as `runtime`, `reply`, `worker` or effect kinds. Use the kind's name and reserve `sync:<id>` for Policy syncs. An `error` makes the status script exit 2 and the hourly check notify the operator, so report it only when human action may be needed.

### 3. Translate a message into a Trigger

Validate CLI responses before converting them:

```ts
/** One message as `hookq pull` and `hookq thread` print it. */
const MessageSchema = z.looseObject({
  id: z.string().min(1), conversation: z.string().min(1), thread: z.string().optional(),
  sender: z.looseObject({ id: z.string(), bot: z.boolean().default(false) }), mentions_me: z.boolean().default(false),
  text: z.string(), at: z.string(), url: z.string().optional(),
})
type QueueMessage = z.infer<typeof MessageSchema>
/** The answer of `hookq pull`, whose items are read one by one, and of `hookq thread`. */
const PageSchema = z.looseObject({ me: z.string(), items: z.array(z.unknown()), next: z.number().int() })
const ThreadPageSchema = z.looseObject({ items: z.array(MessageSchema), next: z.string().optional() })
```

```ts
/** The Trigger of one queue message; the agent's own messages produce none. */
export function webhookTrigger(message: QueueMessage, me: string): Trigger | undefined {
  if (message.sender.id === me) return undefined
  const thread = `${message.conversation}:${message.thread ?? message.id}`
  return {
    id: key('webhook', message.id),
    source: 'webhook',
    threads: [{ source: 'webhook', id: thread }],
    actor: { source: 'webhook', id: message.sender.id },
    human: !message.sender.bot,
    ...(message.mentions_me ? { addressed: 'mention' as const } : {}),
    at: message.at,
    text: message.text,
    channel: { source: 'webhook', thread: `webhook:${thread}`,
      address: { conversation: message.conversation, message: message.id, ...(message.url ? { url: message.url } : {}) } },
    ...(message.url ? { url: message.url } : {}),
    meta: { conversation: message.conversation, messageId: message.id, root: message.thread ?? message.id },
  }
}
```

- **Stable ids.** Derive the Trigger id from the queue id through `key`. `Engine.receive` returns `duplicate` for stored ids, and duplicate accepts create only one Ticket. Re-reading messages is therefore safe. To treat edits as new events, include an edit version in the id, as GitHub does with comment `updated_at`.
- **Threads.** The first Thread is primary and owns the Eval. Additional Threads add Correlation context. The Source chooses the id; its full key is `webhook:<id>`.
- **Sender.** Use Source-native ids in `actor`. Set `human: false` for bots and CI. Listed bots can only become inferred candidates. An empty actor id, as for CI, uses the admission cell for unlisted, unaddressed senders. Set `addressed` to `mention` or `direct` only when the message actually addresses the agent; this gives an allowed person's message explicit strength. Never produce a Trigger for the agent's own message.
- **Reply destination and metadata.** `channel` identifies where replies go; `url` links to the source message. `channel.thread` groups messages for ordered delivery: a Ticket's later messages wait behind its earlier ones until an earlier message has failed three times. Other Tickets do not wait. Keep Source-specific fields in `meta`, such as the receiving conversation and Thread root. Both `meta` and `text` are untrusted data, not authorization.

Agents can read the new kind through `orchestrator_read trigger/<id>` and `thread/<key>`. These expose message text, disposition and neighboring Triggers. A new kind does not automatically receive a built-in skill, resources for original service records or pull-request binding.

Text search works without extra code. Implement `find(query, repos)` when people use Source-specific references such as message ids, URLs or `#12`. Return the Thread keys and search terms those references identify. `repos` is the deployment's repository catalog when the caller has it, so a kind whose references include repository URLs, as GitLab's does, can resolve a URL to its repository's Thread; a kind that does not use it can ignore it.

```ts
  find: (query, _repos) => ({ threads: [], terms: [...new Set(query.match(/\bm[0-9]+\b/g) ?? [])] }),
```

Here a queue message id in the query, such as `m42`, searches the Triggers for it.

### 4. What the Source receives: scope

```ts
  scope({ meta }, config) {
    const conversation = config.conversations.find(item => item.id === meta.conversation)
    if (!conversation) return { listened: false, reason: 'conversation_not_listed' }
    return { listened: true, observed: conversation.listen === 'all', row: conversation.id }
  },
```

The Engine calls `scope` through `SourceRegistry` for each incoming Trigger. Out-of-scope messages are stored as filtered with their reason and create no Thread. Pass messages to `receive` rather than silently dropping them in the polling loop, so the panel can explain filtering.

`observed: true` means the Source receives unaddressed messages in that scope, allowing admission-table decisions for them. `row` identifies the corresponding admission row.

Revalidation calls `scope` with the Mandate's stored metadata. Make it depend only on `meta` and configuration. Resuming requires `listened`, not `observed`. Without `scope`, a kind receives every Trigger it produces but observes none.

### 5. Replies: the Channel

```ts
  channel: {
    allowed: (address, config) => config.conversations.some(item => item.id === address.conversation),
    send: sendWebhook,
    link: address => ({ url: address.url ?? '',
      label: { zh: `Webhook 对话 ${address.conversation}`, en: `Webhook conversation ${address.conversation}` } }),
  },
```

```ts
export async function sendWebhook(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { conversation, message: to } = message.channel.address
  if (!conversation || !to) throw new Error('Missing webhook reply target')
  try {
    await host.commands.run('hookq', ['reply', '--conversation', conversation, '--to', to, '--key', message.id,
      '--text', message.text])
    return 'sent'
  } catch (error) {
    if (error instanceof CliError && error.code === 410) return 'gone'
    throw error
  }
}
```

- **Idempotent sends.** Outbox calls `SourceRegistry.send`, which invokes `channel.send`. Messages wait while the Source plugin is unloaded. A send may fail after the remote service received it, so retries must not duplicate messages. Use `message.id` as an idempotency key: `hookq` supports `--key`; GitHub stores a hidden comment marker; Feishu accepts an idempotency key.
- **Permanent versus retryable failure.** Return `sent` on success and `gone` only when delivery is permanently impossible, such as the example's 410. A gone message is retained as dropped and never queued again; it appears in `GET sources` and on the Source page. Throw for other failures so Outbox retries after 5 seconds, doubling to 300 seconds. `CliError.code` is the code reported by the CLI output.
- **Allowed destinations.** `allowed(address, config)` checks only the saved address and current configuration. Put every required fact in the address; for example, Feishu records whether the chat is direct. A destination no longer listened to is dropped, while a disabled Source leaves messages waiting. Without `allowed`, all addresses are permitted while the Source is enabled.
- **Links.** `link(address, links)` returns the URL and label the panel displays through `SourceRegistry.link`.

### 6. Thread context for assessments

```ts
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? ''),
    // A queue thread is flat: its root, and the message a reply answers, are on its first page, as on GitHub.
    read: async (commands, trigger, _part, cursor) => {
      const page = ThreadPageSchema.parse(JSON.parse(await commands.run('hookq', ['thread', '--conversation',
        String(trigger.meta.conversation), '--root', String(trigger.meta.root), '--json', ...(cursor ? ['--after', cursor] : [])])))
      const messages = page.items.map(item => ({ id: item.id, from: item.sender.id, at: item.at, text: item.text,
        ...(item.sender.bot ? { bot: true as const } : {}), ...(item.url ? { url: item.url } : {}) }))
      return { messages, ...(page.next ? { next: page.next } : {}), body: { messages } }
    },
  },
```

Proactive assessment needs the conversation around a Trigger. `orchestrator_eval` reads an initial window; `orchestrator_eval_read` expands pages, the root or the parent message. Implement the optional `threadContext` interface to provide these reads:

- `read(commands, trigger, part, cursor, config)` returns a `ContextPart`. Its `messages` use `ContextMessage`: `{id, from, at, text}` plus applicable `bot`, `deleted`, `reply_to`, `url`, `path` and `line` fields. `next` is omitted on the last page. `body` is the content shown to the assessing Session, here the same messages. Optional `status` can describe special results such as Feishu's `chat_neighbours`. `part` is `thread`, `root` or `parent`.
- `messageId(trigger)` finds the Trigger's own message among them.
- `images(text)` and `image(…)` are for a kind whose messages carry images, as Feishu's do; the example leaves them out.

A kind without `threadContext` gives assessments no Thread context; the Trigger's own text stays readable.

If messages reply to earlier messages, add `repliesTo(trigger)`. It returns the corresponding Trigger id, allowing follow-up notices and worker Inputs to show the replied-to message when stored. For example, if `hookq` supplies `reply_to` and translation stores it as `meta.replyTo`:

```ts
  repliesTo: trigger => typeof trigger.meta.replyTo === 'string' ? key('webhook', trigger.meta.replyTo) : undefined,
```

### 7. Who may ask: the Source's part of the Policy

```ts
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict())
      .default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的发送者', en: 'Senders who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '发送者', en: 'Sender' } },
      { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单里的人在消息里 @ 智能体。', en: 'Someone on the list mentions the agent in a message.' },
    rows: stored => ConfigSchema.parse(stored).conversations.map(conversation => {
      const all = conversation.listen === 'all'
      return { id: conversation.id, label: conversation.id, note: all ? { zh: '全部消息', en: 'All' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: all, unlistedAddressed: true, unlistedUnaddressed: all } }
    }),
  },
```

- `schema` validates the Source Policy, including `allowed` sender ids. Id comparison is case-insensitive. Admission tables are validated separately and shared across kinds. This Policy part is saved at `policy.sources.webhook` and contributes to the Policy version.
- `fields` generates the form under **Eval → On each Source**, beginning with `allowed`. `explicit` explains how to address the agent. Optional `unnamed: {person, bot}` supplies display labels for opaque ids such as Feishu's `ou_…`; this example omits it because queue ids are readable names.
- `rows(config)` lists admission scopes and their available cells. Each row id must match the `row` returned by `scope`. Unaddressed-message cells are available only where the Source observes those messages. Kinds without `rows` use default cells.
- Optional `bots` lists bots eligible for inferred candidacy, using the same entry shape as `allowed`. Without it, no bot is admitted.
- Optional `sync: {label, ready(part), run(host, part, signal)}` refreshes membership at startup and on **Sync now**. Feishu uses chat membership. Failures appear under `sync:<id>` and retry after one minute, doubling to one hour until successful.

### 8. Variables for the Executor

```ts
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_WEBHOOK_CONVERSATION', description: {
      zh: '接下工单的 webhook 对话；工单不是从这个来源来的时为空',
      en: 'The webhook conversation that started the ticket; empty when the ticket did not start on this Source' } }],
    // `values` also receives `repo` (the Ticket's RepoAccount, when it has one) and `ticket` (its repository id, role, short name and, in a Group, its id and name).
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_WEBHOOK_CONVERSATION: trigger?.source === 'webhook' ? String(trigger.meta.conversation ?? '') : '' }),
  },
```

Execution settings show declared `variables` beside the prepare command even when the Source is disabled. While enabled, `values` supplies Ticket-specific values using the deployment, the Source's configuration, the originating Trigger, and the Ticket whose environment is computed: `repo` is its `RepoAccount`, and `ticket` names its repository id, role (`change` or `context`), short name (`name`) and, in a Group, its `groupId` and `groupName`. Where the environment belongs to no Ticket, as when it is built for the deployment as a whole, `repo` is absent; a directory no Ticket names is computed for the primary repository. A Source whose deployment has several repositories reads these to pick repository-specific values, as GitLab's and Gerrit's `_PROJECT` variables do. For a Source whose kind is in `FORGE_KINDS`, `environmentOf` already emits its variables only for a Ticket whose repository is that forge (and only for the primary forge in the deployment-wide environment); any other Source returns empty values for Tickets from another Source itself.

The prepare command reads environment variables; the worker reads their values in its instructions. Use the `DSH_SUPERAGENT_<KIND>_…` prefix, return an empty value for Tickets from another Source, and never include credentials.

### 9. The plugin entry and its loop

```ts
export const name = 'dsh-superagent-webhook'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(webhookKind), 'webhook: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, webhookKind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('webhook', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
```

The plugin injects `orchestrator`. Its first effect registers the kind and unregisters it on disposal. The second runs the polling loop with a `SourceContext`. Disposal aborts the loop and awaits completion, including during application stop or restart.

```ts
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then the Source reads nothing.
  if (!ctx.configured()) { ctx.report('webhook', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<WebhookConfig>('webhook')
    if (!config) ctx.report('webhook', health('paused', 'sourceOff'))
    else {
      const at = new Date().toISOString()
      try {
        const { read, unreadable } = await pollQueue(ctx, signal)
        failures = 0
        ctx.report('webhook', { state: 'ready', detail: `${read} messages, ${unreadable} unreadable`, at })
      } catch (error) {
        failures += 1
        // One network failure is retried on the next round; three in a row need a person.
        if (!signal.aborted && failures >= 3) {
          ctx.report('webhook', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
        }
      }
    }
    await delay((config?.pollSeconds ?? 30) * 1000, undefined, { signal }).catch(() => {})
  }
}

/** Read the queue after the cursor, take in each message, then move the cursor past them. */
export async function pollQueue(ctx: SourceContext, signal: AbortSignal): Promise<{ read: number; unreadable: number }> {
  const after = ctx.state.get(KV.webhook.cursor) ?? 0
  const output = await ctx.commands.withSignal(signal).run('hookq', ['pull', '--after', String(after), '--json'])
  const page = PageSchema.parse(JSON.parse(output))
  let unreadable = 0
  for (const item of page.items) {
    if (signal.aborted) throw new Error('The webhook Source stopped during the read')
    const message = MessageSchema.safeParse(item)
    if (!message.success) { unreadable++; continue }
    const trigger = webhookTrigger(message.data, page.me)
    if (!trigger) continue
    await ctx.receive(trigger)
    const conversation = { label: { zh: '对话', en: 'Conversation' }, value: message.data.conversation }
    for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { facts: { conversation } })
  }
  ctx.state.set(KV.webhook.cursor, page.next)
  return { read: page.items.length, unreadable }
}
```


- **Setup and the switch.** Wait for `ctx.ready`, and read nothing while `ctx.configured()` is false. Read `ctx.config(kind)` on every round: it is undefined while the Source is off.
- **Cursors.** Store read positions in `ctx.state` using typed entries in `KV` (`src/kv.ts`), such as `webhook: {cursor: record<number>('webhook-cursor')}`. `tests/store.spec.ts` requires key literals to appear only in that registry. External packages can define keys with exported `record` and `family`. Setting `undefined` removes a record; `ctx.atomic` groups writes in a transaction.

  Advance a cursor only after every covered Trigger has been stored. An interrupted round leaves the cursor unchanged; stable ids make replay safe. For timestamp cursors, `cursorAt(started)` from `src/sources/poll.ts` subtracts five seconds to allow for late remote writes.
- **Thread metadata.** After receiving a Trigger, call `ctx.threads.describe(key, {label, url, facts})` to populate its display information. `ctx.threads.patch(key, meta)` delegates to `threads.patchMeta`, setting Source-owned keys or removing them when the value is `undefined`. Both ignore absent Threads, including those of filtered Triggers.
- **Per-item errors.** Count malformed items and continue rather than failing the entire batch. `validItems(item, list, tally)` in `src/infra/commands.ts` supports this pattern. For independently polled Threads, use `pollThreads` from `src/sources/poll.ts`; it records each failure as `pollError`. Its `polled` predicate keeps live subscriptions and a two-week window after the later of the last Trigger and Ticket end.
- **Health.** Write only declared entries through `ctx.report`. `health(state, code, values)` provides fixed messages such as `setupPending`, `sourceOff` and `pollFailures`. Count consecutive failures before reporting `error`.
- **Abort.** Pass the signal to `ctx.commands.withSignal(signal)` and to `delay`, and check it between items, so a stop or a restart ends the loop at once.

This example does not send Source-originated notices. A Source that needs them calls `ctx.notify`; Outbox delivers them like other replies.

It also does not bind Threads to Ticket completion. Use `ctx.tickets.bindThread` and `threadClosed` only when a Source's Thread lifecycle determines whether work is done, as GitHub pull requests do. The Engine still decides when the Ticket ends.

### 10. Register the plugin

Build the module as its own entry in `tsdown.config.ts`:

```ts
entry: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts',
  'webhook-watch': 'src/sources/webhook.ts' },
```

Then export the built file in `package.json` by adding `"./webhook-watch": "./lib/webhook-watch.js"` to `exports`, and add the plugin to the `insert` list of the bundle's `cordis.patch.yml`, disabled, as Feishu is:

```yaml
    - id: dsh-superagent-webhook
      name: dsh-superagent/webhook-watch
      disabled: true
```

Enable the plugin in a profile's `cordis.patch.yml` with `id: dsh-superagent-webhook` and `disabled: false`. Build and restart. The new Source appears in Sources settings and under **Eval → On each Source**.

Add its module and spec to the module and test tables in [007 Architecture](007-architecture.md). `tests/docs.spec.ts` checks that both indexes are complete.

### 11. Tests

Create `tests/webhook.spec.ts` using the pattern in `tests/sources.spec.ts`: a real Store in a temporary directory, a `SourceRegistry` with `HealthBoard`, an Engine with stand-in ports, and a `SourceContext` from `sourceContextOf`.

Mock CLI calls by spying on `Commands.run`. Also spy on `withSignal`, because it normally returns a new `Commands` instance; a repository-bound Source's tests spy on `withRepo` for the same reason, since it returns an instance bound to that repository.

```ts
function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'webhook-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    sources: { webhook: { enabled: true, config: { conversations: [{ id: 'ops', listen: 'mentions' }] } } },
    policy: { sources: { webhook: { allowed: [{ id: 'alice' }] } } },
  }))
  // The registry claims the kind's health entries on the board, where the test reads them.
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(webhookKind)
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const receive = vi.fn((trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  // The Source's own notices go to the outbox, which keeps their receipts and sends nothing here.
  const deps: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources,
    deployment: testDeployment(), ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  return { ...deps, store, engine, commands, receive, health: board.all, ctx: sourceContextOf(deps, webhookKind) }
}
/** The queue as `hookq` answers it. */
function queue(h: ReturnType<typeof host>, answer: () => unknown) {
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  return vi.spyOn(h.commands, 'run').mockImplementation(async () => JSON.stringify(answer()))
}

it('takes in what the queue holds after the cursor, once, and moves the cursor after it', async () => {
  const h = host()
  queue(h, () => ({ me: 'agent', items: [message('m1'), { id: 'broken' }, message('m2', { conversation: 'elsewhere' })], next: 3 }))
  expect(await pollQueue(h.ctx, new AbortController().signal)).toEqual({ read: 3, unreadable: 1 })
  expect(await h.receive.mock.results[0]!.value).toBe('stored')
  expect(await h.receive.mock.results[1]!.value).toBe('filtered')
  expect(h.store.get(KV.webhook.cursor)).toBe(3)
  // An allowed sender who mentions the agent makes an explicit request.
  expect(h.engine.candidate(key('webhook', 'm1'))?.strength).toBe('explicit')
  await pollQueue(h.ctx, new AbortController().signal)
  expect(await h.receive.mock.results[2]!.value).toBe('duplicate')
  h.store.close()
})
```

`message(id, fields)` builds a queue item. Cover at least:

- the translation: a stable id, the Thread, the actor, `human` and `addressed`, and no Trigger for the agent's own message;
- a round: Triggers stored once, one outside the scope `filtered`, the cursor moved after them, an allowed sender's mention evaluated as `explicit`;
- a round cut short, which keeps its cursor;
- `send`: `sent`, `gone` for a 410 only, and a throw for any other failure, with the CLI's error built by `commandError`;
- the Thread context: the messages of a page and the cursor of the next, as `tests/registry.spec.ts` reads a kind's Threads through `SourceRegistry.threadContext`;
- the plugin: `apply` registers the kind and reports `setupPending` while setup waits, its disposers unregister the kind, and a failure that escapes the loop becomes the Source's health instead of an unhandled rejection;
- the Source's part of the Policy and its admission rows, as `tests/registry.spec.ts` and `tests/policy.spec.ts` check the Feishu Source's.

### Checklist

1. Map Triggers, Threads, actors, Channel addresses and receiving scopes.
2. Write the kind: `schema`, `fields`, `health`, and `facts` if setup derives any.
3. Translate events into Triggers with stable ids, and drop the agent's own.
4. Decide what the Source receives in `scope`, from `meta` alone.
5. Give it a Channel whose `send` posts each message once and answers `gone` only when the conversation can never receive it.
6. Give assessments its Thread context, if it can read a Thread.
7. Give it a part of the Policy with `allowed` and the admission rows.
8. Register its execution environment variables.
9. Write the plugin entry and a loop that waits for setup, follows the switch, moves cursors after `receive`, keeps errors per item, reports health and stops on abort; name the cursors in `KV`.
10. Add the build entry, the export and the `cordis.patch.yml` insert, and list the module and its spec in the tables of 007.
11. Test it as `tests/sources.spec.ts` tests the other Sources.

## Add a forge

A forge is a code host a deployment can connect to, beside GitHub, GitLab and Gerrit ([007 Architecture](007-architecture.md), Forges and Gerrit). It needs a Source kind for its events, as above, and a `Forge` (`src/forge/types.ts`) for what the rest of dsh-superagent needs from a code host. The connection model is:

- A deployment has a primary forge (`Machine.forge`), may add a Gerrit connection beside it, and, when GitLab is primary, may connect additional GitLab servers in the GitLab Source. GitHub and Gerrit have one connection and account each in this version (`connection.id` is the forge kind); the GitLab Source owns one connection per server, the primary with id `gitlab` and additional servers with their own id, each with its own account and glab. The supported combinations are GitHub only, GitLab only (one or several servers), Gerrit only, and GitLab primary plus an added Gerrit connection. Supporting a forge that needs several connections means extending this model, not just adding a `Forge` object: its Source must own its connections, select the connection's credentials for each repository, and compose them into one worker environment. GitLab's implementation (`servers`/`extraRepos`, `gitlabAccounts`, `gitlabForRepo`, and the `glab` host dispatcher in `src/forge/gitlab-environment.ts`) is the worked example.
- A connection is `{ id, forge, source, account, web }` (`ForgeConnection` in `src/deployment.ts`); `Deployment.forges` lists active forges primary-first, `Deployment.connections` their connections, and `Deployment.github`/`gitlab`/`gerrit` hold each forge's own details. `Deployment.account` and `Deployment.repository` stay the primary forge's. Each repository of `Deployment.repos` has its `forge`, `source` and `connection`.
- Two models exist for worker writes. GitHub and GitLab keep the credential in a CLI the worker calls (`gh`, `glab`) and scope it in the worker environment. Gerrit keeps the credential on the host: the host mirrors and prepares the Ticket directory, and every write goes through host-invoked `gerrit_*` tools; workers get no credential and no `gerrit` CLI. A new forge may follow either; a host-proxy forge also needs a preparation hook, write tools and a reader for its records.

The GitLab forge (`src/forge/gitlab*.ts`, `src/sources/gitlab*.ts`) is the model for a CLI-based forge; the Gerrit forge (`src/forge/gerrit*.ts`, `src/sources/gerrit*.ts`, `src/app/tools/gerrit.ts`) for a host-proxy forge with an added-connection mode.

1. **Account and repository catalog.** Add the forge's kind to `FORGE_KINDS` (`src/forge/types.ts`), its account details to `Deployment` beside `github`, `gitlab` and `gerrit`, with an accessor like `gitlabOf`/`gerritOf`, and its setup fields to `ACCOUNT_FIELDS` in `src/deployment.ts` so `setupFields(kind)` covers them. Write `resolve(machine, config, probe, path, primary = true)`, as `resolveGitlab` and `resolveGerrit` do: read the Source's configuration, verify the account and each repository, then fill `Deployment.account` (the primary forge's account), `Deployment.repository`, `Deployment.repos`, `Deployment.forges`, `Deployment.connections` and the forge's own account field. A `RepoAccount` carries `id` (`main` for a primary forge, `gerrit` for an added Gerrit connection, else the companion's configured id), `forge`, `source`, `connection`, canonical `project`, optional `projectId`, `defaultBranch`, `web`, `description` and `prepare`/`cleanup` overrides. Reject reserved and repeated ids and duplicate projects; repository ids must be unique across the deployment, which the merge in `resolveDeployment` checks. Each failure is a `SetupError` whose place is the forge's Source; add its codes to `src/setup.ts` and their text to `src/client/locales.ts`. Register `setupFields` so setup-restart detection (`setupChangedActive`) and `Setup.checkAccounts` read the right Source. Write no address, project or version into the code.
2. **Connection resolution and composition.** `resolveForge` resolves the primary forge alone; `resolveDeployment` (`src/forge/index.ts`) resolves the primary, then an enabled and configured Gerrit Source as an extra connection, and merges repositories, connections and forges. For another forge, extend `resolveDeployment`/`resolveSourceAccounts`/`setupChangedActive` with its connection rule (and its Source block, fields and policy) or state explicitly that it is primary-only. Wire the Source's `notForge` check to the account field (`deployment.gerrit`, `deployment.gitlab`), not to `machine.forge`, so an added connection polls. Add any new module to the `src/` module table and its tests to the test table in [007 Architecture](007-architecture.md); `tests/docs.spec.ts` checks both indexes.
3. **Commands.** Give `Commands` (`src/infra/commands.ts`) calls limited to the repository its instance is bound to: `Commands.repo` is the `RepoAccount` named by `withRepo(repoId)` (default `main`), and `withRepo` and `withSignal` return new instances that keep the binding. Address API paths by `this.repo` (GitLab uses `this.repo.projectId`, Gerrit `/a/` paths with `encodeURIComponent`), and refuse paths outside the configured project as `gitlab` and `gerrit` do. Clear the CLI's token variables in `agentVariables` (`src/infra/environment.ts`). For a host-proxy forge, add the transport helper its tools call; `gerritRequest` reads the netrc file per request and never exposes the secret.
4. **Worker environment.** Write `environment`: the shims workers call (`commands`), what a blocked command says to use instead, git's credential lines for the forge's host alone, hooks if it needs a guardrail, and the check that a worker's git reads them. Credentials stay with the CLI or the host, never in a variable or a prompt. The worker environment is per deployment: `writeEnvironment` and `verifyEnvironment` compose every active forge's environment (shims unioned with duplicate names keeping the first, git lines and hooks concatenated, each verified). A host-proxy forge contributes no credential, no git lines and no hooks, and provides fail shims only for CLIs the deployment lacks (`gerrit-environment.ts`). Repository and Group variables (`DSH_SUPERAGENT_REPO_*`, `DSH_SUPERAGENT_GROUP_*`) and per-repository prepare and cleanup selection are generic (`src/app/execution-environment.ts`, `src/app/runtime.ts`); a Source that needs repository-specific variables adds them through its own `environment.values` (Add a Source, step 8). For a repository of a forge other than the primary, `Runtime.prepareCommand` and `cleanupCommand` run only its own command; a host-proxy forge uses `ExecutorHost.prepareBase` to prepare the workspace (Gerrit's `prepareGerritWorkspace`).
5. **Reviews.** Write `review`: `param` (`pr_number`, `mr_number`, `change_number`) with its description; `read(ctx, repo, number, signal)` to read review `number` in the Ticket's repository (`repo` is the Ticket's `RepoAccount`; GitLab's `readMr` calls `ctx.commands.withRepo(repo.id)`); and `claim(ctx, ticketId, review)` to bind it under the forge's rules, matching the Ticket's repository as well as its source, upload record or branch, with at most one open Ticket per review, binding the Thread with `SourceContext.tickets.bindThread`. `of(ticket)` reads the review number from followed Threads: add the forge's review key to `REVIEW_KEYS` and its Thread shape to `REVIEWS` in `src/forge/review.ts` (the regex's first capture group is the number and an optional repository prefix is allowed, as GitLab's `gitlab:<repo>:mr:<iid>` and Gerrit's `gerrit:<repo>:<n>` do). `endNotices(ticket, request, deployment)` emits the notices to the Ticket's other conversations when the review merged or closed; name a companion repository's review distinctly (`<repo>!<iid>`, `<repo>!<n>`) and send none to a Channel that shows the state itself (Gerrit's change page). The Source's poll reports closes with `threadClosed`.
6. **Reads.** Write `readPath(commands, repo, path, kind)` to read a non-hidden file or directory listing from `repo`'s default branch through `commands.withRepo(repo.id)`, and `resource` for the `<forge>/…` originals of `orchestrator_read`. On a multi-repository deployment, the first path segment of a resource names a repository where it matches one, as GitLab's `gitlab/<repoId>/…` and Gerrit's `gerrit/<repoId>/…` do, and the reader calls `commands.withRepo(repoId)`; `orchestrator_read` passes the resource unchanged, and `next_resource` keeps the prefix. Add the resource to `FORGE_RESOURCES` in `src/app/resources.ts` and the Thread-key example to `threadExample`. `MasterAssessor.readPath` reaches the forge through `forgeOf(repo.forge)`, and `orchestrator_read` gives a worker only its Ticket's forge originals and the main Session every active forge's.
7. **Texts.** Add `skills/dsh-superagent-<forge>/SKILL.md`, its entry to `bundledSkills` (`src/app/skill-files.ts`), its part key to `PART_KEYS` and name to `BUILT_IN_SKILLS` in `src/app/prompts.ts`, its skill part in `partsOf` and `otherForgeSkills`, and its name where `Sessions.bindSkills` recognizes bundled skills. Write `prompts/forge/<forge>/<name>.md` for each shared prompt file whose text names the GitHub workflow, including `team/communication.md`, `team/scope.md` and `team/delivery.md` for the team defaults, and `admission.md` when repository choice and requirement groups need describing; keep the rest of the file word for word, one sentence per line. Add a spec like `tests/gerrit-prompts.spec.ts` that checks the new forge's texts name no other forge's workflow and that every override has a base file. The requirement group section is not a prompt file: `Sessions.groupSection(store, ticket, forge)` builds it for every forge's group Tickets, with role lines for that forge.
8. **Per-Ticket wiring.** In a deployment with more than one code host, a Ticket's repository forge decides its worker prompt and skill (`Sessions` + `Prompts.forgeOf`), team-section defaults (`teamSection`), write tools (`executorTools` injects the forge's tools only for its Tickets), `orchestrator_report` review key (`forge.review.param`), review read and claim context (`Runtime.forgeContextFor(kind)`), read resources and the execution environment (a forge Source emits values only for its own Tickets). The main Session keeps the primary forge's texts, gets every active forge's skill and the generated `## code hosts` note (`multiForgeNote`), and reads every active forge's originals. Add a forge's tools where `executorTools` selects them, its `forgeFor`/`forgeContextFor` through `Runtime`, its Source `environment.values` for per-repository variables, and its `endNotices` for the per-Ticket and Group end notices (single-Ticket notices use `Runtime.forgeForTicket`, groups merge each Ticket's forge notices).
9. **Registration and docs.** Register the forge with `registerForge` when its module loads, and import that module from `src/index.ts`, so setup has it before the Source plugin loads. Add the Source plugin entry to `tsdown.config.ts` and `package.json`, insert it disabled in `cordis.patch.yml`, and add its profile example to `examples/profile.cordis.patch.yml`. Document the forge in [006 Deployment](006-deployment.md), `SETUP.md` and `README.md`, and its architecture in [007 Architecture](007-architecture.md).
10. **Tests.** Test setup and the repository catalog (`tests/deployment.spec.ts`, `tests/mixed-forge.spec.ts`, `tests/setup-mixed.spec.ts`), the repository-scoped `Commands`, the worker environment, the review rules per repository, the repository reads and resources, the prompts and skill, the tools and Source, and a mixed deployment end to end (`tests/mixed-runtime.spec.ts`), as `tests/gerrit-*.spec.ts` do. `tests/github-baseline.spec.ts` must not change.

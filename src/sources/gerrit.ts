/**
 * Gerrit source kind definition, project polling loop (primary and companion projects), and Cordis plugin entry.
 *
 * Human, non-agent change messages and inline comments become Triggers when they address the agent: with `personal` the
 * operator starts a line with the trigger word and a colon; with `dedicated` a person mentions the service account by
 * username, email or `<GERRIT_ACCOUNT_<id>>`. With `observeComments` on, ordinary human comments and change messages in the
 * configured projects also become Triggers for the Policy's admission table and for followed changes; pure votes, label
 * changes, system messages and comments meant only for the operator (unless the agent joined the change) never do. A
 * followed change's merge or abandonment still closes its Thread.
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { ticketRepoRole, type Trigger } from '../core/index.ts'
import { GerritAccountsSchema, gerritOf, primaryRepo, repoOf, type Deployment, type RepoAccount } from '../deployment.ts'
import { gerritMirrorPath, gerritTargetBranch } from '../forge/gerrit-git.ts'
import { gerritAfter, gerritTimeMs } from '../forge/gerrit-http.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { LIMITS } from '../limits.ts'
import { KV } from '../kv.ts'
import { sendGerrit, gerritLink } from './gerrit-channel.ts'
import { changeName, changesOf, observeChange, readChange, readComments } from './gerrit-change.ts'
import { flatComments, gerritThreadContext } from './gerrit-read.ts'
import { authorOf, byAgent, changeMessageTrigger, changeRef, ChangeSchema, commentTrigger, gerritChangeUrl, gerritThread, gerritThreadKey, parseGerritThread, SOURCE,
  type Change, type ChangeMessage, type Comment, type MaybeActor } from './gerrit-trigger.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { pause, pollThreads as pollEach } from './poll.ts'

/** The Gerrit Source's configuration: the account fields setup reads plus the polling tunables and the receive switch. */
export const GerritConfigSchema = GerritAccountsSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeComments: z.boolean().default(true),
}).strict()
export type GerritConfig = z.infer<typeof GerritConfigSchema>
const USERNAME = '[A-Za-z0-9_.\\-]+'
const GERRIT_PROJECT = '[A-Za-z0-9_.\\-]+(/[A-Za-z0-9_.\\-]+)*'
const GERRIT_BRANCH = '[A-Za-z0-9._/\\-]+'
const GERRIT_URL = 'https://[A-Za-z0-9.\\-]+(:\\d+)?'
/** Query options asking for messages, account details, the current revision and label approvals. */
const CHANGE_OPTIONS = 'o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS'
/** How many pages of a change query one round reads; the cursor moves to the round's start afterwards. */
const MAX_QUERY_PAGES = 10
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export const gerritKind: SourceKind<GerritConfig> = {
  kind: SOURCE,
  title: { zh: 'Gerrit', en: 'Gerrit' },
  description: { zh: '智能体的 Gerrit 账号；接收明确找它的变更消息和行内评论（personal 时，行首写触发词加冒号是找评论者自己的 agent，在触发词前 @ 某人 是找那个人的 agent；dedicated 时 @ 服务账号），默认也接收普通评论（是否成为候选由准入表决定；已跟票或已订阅变更上的普通评论作为跟进交给对应工单），以及已订阅变更的合并与放弃。', en: 'The agent\'s Gerrit account; receives change messages and inline comments that explicitly address it (under personal, a bare trigger line addresses the commenter\'s own agent and mentions before the trigger name those people\'s agents; under dedicated, a mention of the service account), ordinary comments by default (the admission table decides candidates; ordinary comments on a followed or subscribed change reach its tickets as follow-ups), and merges and abandonments of subscribed changes.' },
  schema: GerritConfigSchema,
  fields: [
    { key: 'url', type: 'text', pattern: GERRIT_URL, label: { zh: 'Gerrit 地址', en: 'Gerrit address' },
      hint: { zh: '你们自己的 Gerrit 的地址，写作 https://主机[:端口]，不带路径和结尾的斜杠，例如 https://gerrit.example.com。保存时检查凭据能读取项目和账号，然后重启 dsh-superagent。', en: 'The address of your own Gerrit, written https://host[:port] without a path or trailing slash, for example https://gerrit.example.com. Saving checks that the credential reads the account and projects, then restarts dsh-superagent.' } },
    { key: 'project', type: 'text', pattern: GERRIT_PROJECT, label: { zh: '监听的项目', en: 'Project' },
      hint: { zh: 'Gerrit 项目名，可以带组（group/name）或只有一段。这个来源接收这个项目的变更消息和行内评论；智能体账号需要有读取权限。推送与写入由宿主代理，执行器没有 Gerrit 凭据。', en: 'The Gerrit project name, with a group (group/name) or one segment. This Source receives the project\'s change messages and inline comments; the agent account needs read access. Pushes and writes are host-mediated; workers hold no Gerrit credential.' } },
    { key: 'targetBranch', type: 'text', pattern: GERRIT_BRANCH, label: { zh: '目标分支（可选）', en: 'Target branch (optional)' },
      hint: { zh: '可选。这个项目的新工单默认把变更提交到这个分支，留空则用项目默认分支。多个工单/agent 可以同时向同一分支提交，各自是一个 change；上传时宿主会刷新镜像并提示落后的工单 rebase。单个工单要求另一个分支时，受理结果里的 target_branch 可覆盖它。保存后重启 dsh-superagent。', en: 'Optional. New Tickets of this project submit their changes to this branch; empty uses the project\'s default branch. Several Tickets or agents may target the same branch, each as its own change; uploads refresh the mirror and report a stale base so the worker can rebase. An accept\'s target_branch overrides it for one Ticket. Saving restarts dsh-superagent.' } },
    { key: 'repos', type: 'rows', layout: 'cards', addLabel: { zh: '添加仓库', en: 'Add repository' },
      rowLabel: { zh: '仓库 {index}', en: 'Repository {index}' },
      label: { zh: '其他仓库（companion）', en: 'Companion repositories' },
      hint: { zh: '可选。主项目之外、同一 Gerrit 实例上还要一起开发的仓库；最多 10 个。每个仓库会得到自己的工单、执行目录、worker 和变更。保存时逐个检查能读取项目，然后重启 dsh-superagent。', en: 'Optional. Other projects on the same Gerrit instance that this deployment works on too; at most 10. Each repository gets its own Ticket, directory, worker and change. Saving checks that each project is readable, then restarts dsh-superagent.' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '仓库 id', en: 'Repository id' }, pattern: '[a-z][a-z0-9-]{0,31}',
          hint: { zh: '小写字母、数字和 -，以字母开头，最多 32 个字符；保留值 main、gerrit、changes 不可用；保存后不可修改。', en: 'Lowercase letters, digits and -, starting with a letter, up to 32 characters; main, gerrit and changes are reserved; read-only once saved.' } },
        { key: 'project', type: 'text', label: { zh: '项目', en: 'Project' }, pattern: GERRIT_PROJECT,
          hint: { zh: 'Gerrit 项目名，可带组；不能与主项目或其他仓库重复。', en: 'The Gerrit project name, with a group if any; it may not repeat the primary project or another repository.' } },
        { key: 'targetBranch', type: 'text', optional: true, label: { zh: '目标分支（可选）', en: 'Target branch (optional)' }, pattern: GERRIT_BRANCH,
          hint: { zh: '可选。这个仓库的新工单默认提交到的分支，留空用默认分支；单工单可在受理时用 target_branch 覆盖。多个工单可同时向同一分支提交。', en: 'Optional. The branch new Tickets of this repository submit to; empty uses the default branch. An accept\'s target_branch overrides it for one Ticket. Several Tickets may target the same branch.' } },
        { key: 'description', type: 'text', label: { zh: '说明', en: 'Description' }, optional: true, multiline: true, maxLength: LIMITS.repoDescription,
          hint: { zh: '可选。帮助评估判断请求涉及哪些仓库，写清用途和关键词，例如“前端 web 应用”“protobuf 协议库”。', en: 'Optional. Helps assessments choose the repositories a request involves; put the purpose and keywords here, such as "frontend web app" or "protobuf definitions".' } },
        { key: 'prepare', type: 'text', label: { zh: '准备命令', en: 'Prepare command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。该仓库工单目录的额外准备命令；Gerrit 仓库的工作区由宿主从本地镜像准备（混合部署的 Gerrit 连接不走全局 prepare），留空则不额外运行。可用 $DSH_SUPERAGENT_REPO_ID 等变量按仓库分支。', en: 'Optional. An extra prepare command for this repository\'s Ticket directories; the host prepares a Gerrit worktree from the local mirror (global prepare is skipped for an added Gerrit connection), so leave empty to run none. Repository variables such as $DSH_SUPERAGENT_REPO_ID are available.' } },
        { key: 'cleanup', type: 'text', label: { zh: '清理命令', en: 'Cleanup command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。该仓库工单目录的清理命令。留空时，单 Gerrit 部署使用 Execution 里的全局 cleanup；混合部署中的 Gerrit 仓库没有清理命令，需要自动清理时请在这里配置。', en: 'Optional. The cleanup command for this repository\'s Ticket directories. When empty, a Gerrit-only deployment uses the global cleanup in Execution; an added Gerrit connection has no cleanup command, so configure one here if its directories should be cleaned up.' } },
      ] },
    { key: 'credential', type: 'text', pattern: '/.*', label: { zh: '凭据文件', en: 'Credential file' },
      hint: { zh: '绝对路径，netrc 格式的普通文件（不能是符号链接），只有本人可读（0600）：machine <主机> login <用户名> password <HTTP 密码或认证令牌>。每次请求都重新读取；秘密不会写入数据库、日志、环境变量或提示词。', en: 'An absolute path to a regular (not symlink) netrc file readable only by its owner (0600): machine <host> login <username> password <HTTP password or auth token>. Read on every request; the secret never reaches the database, logs, environment or prompts.' } },
    { key: 'ca', type: 'text', label: { zh: 'CA 证书文件（可选）', en: 'CA certificate file (optional)' },
      hint: { zh: '可选。绝对路径的 PEM 证书，用于自签名的 Gerrit HTTPS 服务器。', en: 'Optional. An absolute path to a PEM certificate for a self-signed Gerrit HTTPS server.' } },
    { key: 'identity', type: 'select', wide: true, label: { zh: '账号身份', en: 'Identity' },
      options: [{ value: 'dedicated', label: { zh: '智能体的服务账号（dedicated）', en: 'Agent\'s service account (dedicated)' } },
        { value: 'personal', label: { zh: '我本人的账号（personal）', en: 'My own account (personal)' } }],
      hint: { zh: 'dedicated：专门建的服务账号（建议加入 Gerrit 的 Service Users 组）；@ 它的用户名、邮箱或 <GERRIT_ACCOUNT_id> 就是找智能体，它写的一切都算智能体的。personal：智能体用你本人的账号，写出的内容带 [superagent] 前缀、署名和 dsh-superagent 标签；在行首写触发词加冒号是找评论者自己的 agent，在触发词前 @ 某人 是找那个人的 agent；只 @ 你是找你本人。两种身份下推送和所有写操作都经宿主代理，执行器没有 Gerrit 凭据。保存后重启 dsh-superagent。', en: 'dedicated: a service account made for it (preferably in Gerrit\'s Service Users group); mentioning its username, email or <GERRIT_ACCOUNT_id> addresses the agent, and everything it writes counts as the agent\'s. personal: the agent acts with your own account and marks and signs what it writes with a [superagent] prefix and dsh-superagent tag; a line starting with the trigger word and a colon addresses the commenter\'s own agent, and naming someone with @ before the trigger addresses that person\'s agent; mentioning you alone reaches you. With either identity every push and write is host-mediated; workers get no Gerrit credential. Saving restarts dsh-superagent.' } },
    { key: 'trigger', type: 'text', pattern: '[A-Za-z][A-Za-z0-9_\\-]{0,31}', label: { zh: '触发词', en: 'Trigger' },
      hint: { zh: '身份为 personal 时，行首（前面可以有 @ 某人）写这个词加冒号就是找智能体：不 @ 人时找评论者自己的 agent，@某人（用户名、邮箱或 <GERRIT_ACCOUNT_id>）时找那个人的 agent，例如 agent: 把间距改成 8px 是找你自己的，@chenhuang agent: 是找 chenhuang 的。引用和代码里的不算；普通评论默认也会接收，但不带这个词的评论不算明确请求，只由准入表决定是否成为推断的候选。', en: 'With personal identity, this word and a colon at a line start, after any mentions, addresses an agent: with no mention it addresses the commenter\'s own, while @someone (a username, email or <GERRIT_ACCOUNT_id> mention) addresses that person\'s, as in agent: set the gap to 8px (your own) or @chenhuang agent: (chenhuang\'s). Quotes and code do not count; ordinary comments are received by default, but a comment without this word never makes an explicit request and only the admission table decides whether it becomes an inferred candidate.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收普通评论与变更消息', en: 'Receive ordinary comments and change messages' },
      hint: { zh: '默认打开。打开后，未明确找智能体的普通变更消息和行内评论也会收到，由策略的接收表决定是否成为候选；已跟票或已订阅变更上的普通评论会作为跟进交给对应工单。关闭后只接收明确找智能体的消息。纯投票、标签变化、系统消息和只 @ 本人的评论仍不唤醒（智能体已参与该变更时除外）。从打开时开始，不读以前的评论。', en: 'On by default. Ordinary change messages and inline comments that do not address the agent are received too, and the Policy\'s admission table decides whether they become candidates; ordinary comments on a followed or subscribed change reach its tickets as follow-ups. Off, only messages that address the agent are received. Pure votes, label changes, system messages and comments meant only for the account holder still do not wake the agent (unless the agent has joined the change). Starts when switched on; earlier comments are not read.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
  ],
  // Every Gerrit Trigger is a change message or inline comment; the comments row applies, and observed follows the receive switch.
  scope: (_input, config) => ({ listened: true, observed: config.observeComments, row: 'comments' }),
  health: ['gerrit'],
  channel: { send: sendGerrit, link: gerritLink },
  threadContext: gerritThreadContext,
  // Thread ids: `!12` style page but the thread id is the change number (`12`), prefixed with the repository id for a companion (`web:12`).
  threadProblem: id => parseGerritThread(id) ? undefined
    : `A Gerrit thread is gerrit:<number> for a change, or gerrit:<repoId>:<number> for a companion repository${/^\d+$/.test(id) ? '' : ''}`,
  // A change page URL (`/c/<project>/+/<n>`) names its project; `12345` or `#12345` names the primary Gerrit repository's change.
  find: (query, repos) => {
    const text = query.trim()
    const short = /^#?([1-9]\d*)$/.exec(text)
    const gerritRepos = (repos ?? []).filter(repo => repo.forge === 'gerrit')
    // A deployment whose catalog has no Gerrit repository (such as a GitHub one) finds no Gerrit change.
    if (repos && !gerritRepos.length) return { threads: [], terms: [] }
    const primary = gerritRepos.find(repo => repo.id === 'main') ?? gerritRepos[0]
    if (short) return { threads: [`${SOURCE}:${gerritThread(primary?.id ?? 'main', Number(short[1]))}`], terms: [] }
    const page = /\/c\/([A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)*?)\/\+\/([1-9]\d*)(?:[/?#]|$)/.exec(text)
    if (!page) return { threads: [], terms: [] }
    const number = Number(page[2])
    if (!repos) return { threads: [`${SOURCE}:${gerritThread('main', number)}`], terms: [] }
    const repo = gerritRepos.find(item => item.project.toLowerCase() === page[1]!.toLowerCase())
    return { threads: repo ? [`${SOURCE}:${gerritThread(repo.id, number)}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Gerrit 账号', en: 'Gerrit accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '用户名', en: 'Username' }, pattern: USERNAME }] }],
    explicit: { zh: '名单里的账号在变更消息或行内评论里 @ 智能体账号（服务账号的用户名、邮箱或 <GERRIT_ACCOUNT_id>）；用本人账号时，自己写行首触发词加冒号（默认 `agent:`），或别人在触发词前 @ 你（用户名、邮箱或 <GERRIT_ACCOUNT_id>）。普通评论不算明确请求，接收普通评论时只能成为推断的候选；纯投票和标签变化不算。', en: 'An account on the list mentions the agent\'s account in a change message or inline comment (the service account\'s username, email or <GERRIT_ACCOUNT_id>); with an own account, writes the trigger word and a colon at a line start themselves (`agent:` by default), or another person mentions the account\'s username, email or <GERRIT_ACCOUNT_id> before the trigger. Ordinary comments never make an explicit request and become inferred candidates only when ordinary comments are received; pure votes and label changes do not count.' },
    rows(stored) {
      const config = GerritConfigSchema.partial().parse(stored)
      const observed = config.observeComments === true
      return [{ id: 'comments', label: { zh: '变更消息与行内评论', en: 'Change messages and inline comments' },
        note: observed ? { zh: '全部', en: 'All' } : { zh: '仅明确找智能体', en: 'Addressed only' },
        cells: { listedUnaddressed: observed, unlistedAddressed: true, unlistedUnaddressed: observed } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GERRIT_URL', description: { zh: 'Gerrit 的地址，https://主机[:端口]', en: 'The Gerrit server\'s address, https://host[:port]' } },
      { key: 'DSH_SUPERAGENT_GERRIT_PROJECT', description: { zh: '这个工单所属仓库的项目（没有工单时是主项目）', en: 'The project of this ticket\'s repository (the primary project when there is no ticket)' } },
      { key: 'DSH_SUPERAGENT_GERRIT_TARGET_BRANCH', description: { zh: '这个工单的变更要提交到的目标分支：工单显式指定的 target_branch，否则仓库配置的 targetBranch，否则默认分支', en: 'The branch this ticket\'s change targets: the ticket\'s explicit target_branch, else the repository\'s configured targetBranch, else its default branch' } },
      { key: 'DSH_SUPERAGENT_GERRIT_ACCOUNT', description: { zh: '智能体的 Gerrit 账号名；所有 Gerrit 写入都经宿主的 gerrit_* 工具，执行器没有 Gerrit 凭据', en: 'The agent\'s Gerrit account name; every Gerrit write goes through the host\'s gerrit_* tools, and workers hold no Gerrit credential' } },
      { key: 'DSH_SUPERAGENT_GERRIT_IDENTITY', description: { zh: 'dedicated：服务账号，@ 它就是找智能体；personal：本人账号，写出的内容带 [superagent] 前缀和署名，行首写触发词加冒号是找评论者自己的 agent，在触发词前 @ 某人 是找那个人的 agent', en: 'dedicated: a service account, so mentioning it addresses the agent; personal: the operator\'s own account, where what the agent writes carries the [superagent] prefix and signature, a bare trigger line addresses the commenter\'s own agent, and naming someone before the trigger addresses that person\'s agent' } },
      { key: 'DSH_SUPERAGENT_GERRIT_TRIGGER', description: { zh: 'personal 时，人在行首写这个词加冒号来找智能体：不 @ 人时找自己的 agent，@某人 加触发词找那个人的 agent', en: 'With personal, people address an agent by this word and a colon at a line start: alone it addresses their own agent, and after @someone that person\'s agent' } },
      { key: 'DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱；git 没有身份，提交按提示词写明的作者，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account; git has no identity here, so commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GERRIT_CHANGE', description: { zh: '接下工单的变更编号（源变更）；工单不是从 Gerrit 变更来的时为空', en: 'Number of the change that started the ticket (its source change); empty when the ticket did not start on a Gerrit change' } },
      { key: 'DSH_SUPERAGENT_GERRIT_CHANGE_URL', description: { zh: '源变更的页面地址；没有源变更时为空', en: 'Web page of the source change; empty when there is none' } },
      { key: 'DSH_SUPERAGENT_GERRIT_TOPIC', description: { zh: '这个工单的 topic：需求组的组名，否则工单短名（DSH_SUPERAGENT_NAME）', en: 'The ticket\'s topic: its requirement group\'s name, else its short name (DSH_SUPERAGENT_NAME)' } },
      { key: 'DSH_SUPERAGENT_GERRIT_MIRROR', description: { zh: '这个工单所属仓库在宿主机上的本地镜像路径（只读检查用）；推送只经 gerrit_upload，worker 不直接向 Gerrit push', en: 'The host\'s local mirror path of this ticket\'s repository, for read-only inspection; pushes go only through gerrit_upload, and workers never push to Gerrit directly' } },
    ],
    values: ({ deployment, trigger, repo: repoInput, ticket }) => {
      const blank: Record<string, string> = { DSH_SUPERAGENT_GERRIT_URL: '', DSH_SUPERAGENT_GERRIT_PROJECT: '', DSH_SUPERAGENT_GERRIT_TARGET_BRANCH: '',
        DSH_SUPERAGENT_GERRIT_ACCOUNT: '', DSH_SUPERAGENT_GERRIT_IDENTITY: '', DSH_SUPERAGENT_GERRIT_TRIGGER: '', DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL: '',
        DSH_SUPERAGENT_GERRIT_CHANGE: '', DSH_SUPERAGENT_GERRIT_CHANGE_URL: '', DSH_SUPERAGENT_GERRIT_TOPIC: '', DSH_SUPERAGENT_GERRIT_MIRROR: '' }
      const gerrit = deployment.gerrit
      if (!gerrit) return blank
      const gerritRepos = (deployment.repos ?? []).filter(repo => repo.forge === 'gerrit')
      const primary = gerritRepos.find(repo => repo.id === 'main') ?? gerritRepos[0]
      const wanted = ticket?.repoId ?? repoInput?.id
      const repo = wanted ? (deployment.repos ?? []).find(item => item.id === wanted) : primary
      // A non-Gerrit ticket repository gets no Gerrit values at all, so mixed deployments never leak one forge's variables into another.
      if (!repo || repo.forge !== 'gerrit') return blank
      const info = ticket as (typeof ticket & { name?: string; groupName?: string }) | undefined
      const fromTrigger = trigger?.source === SOURCE && (typeof trigger.meta.repoId !== 'string' || trigger.meta.repoId === repo.id)
      const change = fromTrigger ? Number(trigger.meta.changeNumber) || 0 : 0
      const project = fromTrigger && typeof trigger.meta.project === 'string' && trigger.meta.project ? trigger.meta.project : repo.project
      return { DSH_SUPERAGENT_GERRIT_URL: gerrit.url, DSH_SUPERAGENT_GERRIT_PROJECT: repo.project,
        DSH_SUPERAGENT_GERRIT_TARGET_BRANCH: gerritTargetBranch(repo, ticket?.targetBranch) ?? '',
        DSH_SUPERAGENT_GERRIT_ACCOUNT: gerrit.login,
        DSH_SUPERAGENT_GERRIT_IDENTITY: gerrit.identity, DSH_SUPERAGENT_GERRIT_TRIGGER: gerrit.identity === 'personal' ? gerrit.trigger : '',
        DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL: gerrit.email, DSH_SUPERAGENT_GERRIT_CHANGE: change ? String(change) : '',
        DSH_SUPERAGENT_GERRIT_CHANGE_URL: change ? gerritChangeUrl(gerrit.url, project, change) : '',
        DSH_SUPERAGENT_GERRIT_TOPIC: info?.groupName || info?.name || '',
        DSH_SUPERAGENT_GERRIT_MIRROR: gerritMirrorPath(deployment.stateDir, repo.id) }
    },
  },
  facts: deployment => deployment?.gerrit ? {
    ...identityFacts(deployment.gerrit), project: { zh: `项目 ${deployment.gerrit.project}`, en: `Project ${deployment.gerrit.project}` },
  } : {},
}
/** Status facts and warnings of the Gerrit identity: shared-account permissions under personal, and dedicated without a service user. */
function identityFacts(gerrit: NonNullable<Deployment['gerrit']>): Record<string, Localized> {
  if (gerrit.identity === 'personal') {
    return { identity: { zh: `本人账号 @${gerrit.login}：智能体以你的账号权限行事，写出的内容带 [superagent] 前缀、署名和 dsh-superagent 标签；推送和所有写操作都经宿主代理，执行器没有 Gerrit 凭据。`,
      en: `Own account @${gerrit.login}: the agent acts with your account's permissions; what it writes carries the [superagent] prefix, signature and a dsh-superagent tag, and every push and write goes through the host while workers hold no Gerrit credential.` } }
  }
  if (!gerrit.serviceUser) {
    return { identity: { zh: `@${gerrit.login} 不是 Gerrit 的服务账号（Service Users）。dedicated 时它写的一切都算智能体自己的：如果这是你本人的账号，把账号身份改成 personal；如果是智能体的账号，请把它加入 Service Users 组，并在 Gerrit 侧按最小权限配置。`,
      en: `@${gerrit.login} is not a Gerrit service user (Service Users). With dedicated, everything this account writes counts as the agent's own: if this is your own account, set Identity to personal; if it is the agent's, add it to the Service Users group and grant only what it needs in Gerrit.` } }
  }
  return { identity: { zh: `当前服务账号 @${gerrit.login}`, en: `Current service account @${gerrit.login}` } }
}

export const name = 'dsh-superagent-gerrit'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gerritKind), 'gerrit: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gerritKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('gerrit', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
const pollFailure = (failures: number, threshold: number, error: unknown): Health | undefined =>
  failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('gerrit', health('paused', 'setupPending')); return }
  // The Gerrit Source runs whenever the deployment has a Gerrit connection (as its primary forge or an added one).
  if (!ctx.deployment.gerrit) { ctx.report('gerrit', health('paused', 'notForge')); return }
  while (!signal.aborted) {
    const config = ctx.config<GerritConfig>(SOURCE)
    try {
      if (config) await pollRound(ctx, signal)
      else ctx.report('gerrit', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('gerrit', failed)
    }
    await pause((ctx.config<GerritConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
/** The deployment's Gerrit repositories: the Gerrit connection's primary repository first, then its companions in configured order. */
const gerritRepos = (deployment: Deployment): RepoAccount[] => {
  const repos = deployment.repos?.length ? deployment.repos : [primaryRepo(deployment)]
  const found = repos.filter(repo => repo.forge === 'gerrit')
  const primary = found.find(repo => repo.id === 'main') ?? found[0]
  return primary ? [primary, ...found.filter(repo => repo.id !== primary.id)] : []
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  /** When `observeComments` took effect, cached for this round; undefined while the Source does not observe ordinary comments. */
  observeSince?: string | undefined
  /** Change reads of this round by Thread key, so a followed or subscribed change is read once. */
  changes: Map<string, Promise<Change>>
  /** Thread keys already processed this round. */
  read: Set<string>
  failures: string[]; dropped: string[]; malformed: string[]; tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, changes: new Map(), read: new Set(),
  failures: [], dropped: [], malformed: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/**
 * The time ordinary comments started being received: stored once when `observeComments` is switched on and cleared while it
 * is off. Unaddressed ordinary Triggers before it are skipped, so switching observation on never replays a change's history.
 */
function observeSince(ctx: SourceContext, round: Round): string | undefined {
  const config = ctx.config<GerritConfig>(SOURCE)
  if (!config?.observeComments) {
    ctx.state.set(KV.gerrit.observeComments, undefined)
    return undefined
  }
  const stored = round.observeSince ?? ctx.state.get(KV.gerrit.observeComments)
  if (stored) { round.observeSince = stored; return stored }
  round.observeSince = round.started
  ctx.state.set(KV.gerrit.observeComments, round.started)
  return round.started
}
/** True when Gerrit answers 404 for a change it still lists: the change was deleted or moved away. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 404
/** `!12` for a change of the primary repository or `web!12` for a companion repository's, from a Thread id or key. */
const named = (thread: string): string => {
  const id = thread.startsWith(`${SOURCE}:`) ? thread.slice(SOURCE.length + 1) : thread
  const parsed = parseGerritThread(id)
  return parsed ? changeName(parsed.repoId, parsed.number) : thread
}
/** Counts a failed read of a change: a deleted change (404) is only named in the health detail. */
function counted(round: Round, thread: string, error: unknown): void {
  if (deleted(error)) round.dropped.push(named(thread)); else round.failures.push(`${named(thread)}: ${String(error)}`)
}
function failedChange(ctx: SourceContext, round: Round, repoId: string, number: number, error: unknown): void {
  const thread = gerritThreadKey(repoId, number)
  counted(round, thread, error)
  ctx.threads.patch(thread, { pollError: String(error) })
}
/** True when a timestamp falls at or after `since`; an unparsable timestamp is kept so dedupe by Trigger ID decides. */
function inWindow(value: string | null | undefined, since: string | undefined): boolean {
  if (!since) return true
  const bound = Date.parse(since)
  if (!Number.isFinite(bound)) return true
  const at = gerritTimeMs(value)
  return !Number.isFinite(at) || at >= bound
}
/** Reads change `number` of `repo` at most once per round. */
function loadChange(ctx: SourceContext, round: Round, repo: RepoAccount, number: number): Promise<Change> {
  const thread = gerritThreadKey(repo.id, number)
  let pending = round.changes.get(thread)
  if (!pending) { pending = readChange(ctx, repo, number, round.signal); round.changes.set(thread, pending) }
  return pending
}
/**
 * One polling round: for each Gerrit repository (the connection's primary repository first, then companions), the changes
 * updated since its `after:` cursor with their messages and inline comments; then the changes open tickets follow, then
 * subscribed Threads within the polling horizon. Each step and each change fails on its own, so every step runs before the
 * round fails. A change Gerrit answers 404 for is only recorded. Ordinary comments are received only from the recorded
 * start of `observeComments` onward.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const round = newRound(signal)
  observeSince(ctx, round)
  const repos = gerritRepos(ctx.deployment)
  let listed = 0
  for (const repo of repos) {
    if (stopped(ctx, round)) return
    try { listed += await pollProject(ctx, round, repo) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repos.length > 1 ? `${repo.id} ` : ''}changes: ${String(error)}`) }
  }
  await pollFollowed(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if (stopped(ctx, round)) return
  if (round.failures.length) throw new Error(`${round.failures.length} Gerrit reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const gone = round.dropped.length ? `; gone from Gerrit: ${[...new Set(round.dropped)].join(', ')}` : ''
  const malformed = round.malformed.length ? `; subscribed threads that name no change: ${round.malformed.join(', ')}` : ''
  const skipped = round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : ''
  const where = repos.length > 1 ? ` in ${repos.length} repositories` : ''
  ctx.report('gerrit', { state: 'ready', detail: `${listed} updated changes${where}${gone}${malformed}${skipped}`, at: round.started })
}
/**
 * Reads the changes of one Gerrit repository updated since its cursor, newest first, paginating while Gerrit marks
 * `_more_changes` (bounded by `MAX_QUERY_PAGES`), and processes each. The first round starts the cursor, so nothing older is
 * read. The cursor moves to the round's start once every change was processed, or to one second before the oldest failed
 * change otherwise so the next round reads it again; Trigger IDs deduplicate overlaps.
 * @returns how many changes the query named.
 */
async function pollProject(ctx: SourceContext, round: Round, repo: RepoAccount): Promise<number> {
  const cursor = KV.gerrit.cursor(repo.id)
  const stored = ctx.state.get(cursor)
  if (!stored) { ctx.state.set(cursor, round.started); return 0 }
  const since = stored
  const query = `project:${JSON.stringify(repo.project)} after:${JSON.stringify(gerritAfter(since))}`
  const scoped = ctx.commands.withSignal(round.signal).withRepo(repo.id)
  const changes: Change[] = []
  let offset = 0
  for (let page = 0; page < MAX_QUERY_PAGES; page += 1) {
    const path = `changes/?q=${encodeURIComponent(query)}&${CHANGE_OPTIONS}${offset ? `&S=${offset}` : ''}`
    const raw = await scoped.gerrit(z.array(z.unknown()), 'GET', path)
    changes.push(...validItems(ChangeSchema, raw, round.tally))
    offset += raw.length
    const last = raw.at(-1)
    if (!isRecord(last) || last._more_changes !== true) break
  }
  // Gerrit returns the most recently updated change first; process the batch oldest first, as GitLab's ascending lists do.
  changes.reverse()
  let held: string | undefined
  for (const change of changes) {
    if (stopped(ctx, round)) throw new Error('The Gerrit Source stopped during the poll')
    try { await processChange(ctx, round, repo, change, since) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      failedChange(ctx, round, repo.id, change._number, error)
      // One attempt per change per round: a followed or subscribed Thread is not read and failed again in the same round.
      round.read.add(gerritThreadKey(repo.id, change._number))
      const at = change.updated ?? change.created
      if (!deleted(error) && at) {
        const time = gerritTimeMs(at)
        if (Number.isFinite(time)) {
          const hold = new Date(Math.max(Date.parse(since), time - 1000)).toISOString()
          if (!held || hold < held) held = hold
        }
      }
    }
  }
  ctx.state.set(cursor, held ?? round.started)
  return changes.length
}
/** How close a review's change message and an inline comment must be to count as the same write. */
const SAME_REVIEW_MS = 60_000
/** Normalized text used to recognize a change message that repeats an inline comment. */
const sameText = (text: string): string => text.replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ')
/** True when two Gerrit authors name the same account: by account id when both carry one, else by username or email. */
function sameAuthor(left: MaybeActor, right: MaybeActor): boolean {
  if (!left || !right) return false
  if (left._account_id != null && right._account_id != null) return left._account_id === right._account_id
  if (left.username && right.username) return sameName(left.username, right.username)
  return !!left.email && !!right.email && sameName(left.email, right.email)
}
/**
 * True when an ordinary change message repeats one inline comment of the same review: the same author and normalized text,
 * within a minute and, when both name a patch set, on the same one. Kept conservative so separate comments stay.
 */
function repeatsInline(message: { trigger: Trigger; source: ChangeMessage }, inline: { trigger: Trigger; comment: Comment }): boolean {
  if (!sameAuthor(authorOf(message.source), inline.comment.author)) return false
  if (sameText(message.trigger.text) !== sameText(inline.comment.message ?? '')) return false
  if (message.source._revision_number != null && inline.comment.patch_set != null && message.source._revision_number !== inline.comment.patch_set) return false
  const left = gerritTimeMs(message.trigger.at)
  const right = gerritTimeMs(inline.trigger.at)
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= SAME_REVIEW_MS
}
/**
 * Processes one change read from a query or the detail endpoint: reconciles its lifecycle with following tickets, emits the
 * human change messages and inline comments within the window as Triggers (oldest first), and records the Thread's cursor.
 * Addressed comments are emitted as before; ordinary comments only while `observeComments` is on and at or after its recorded
 * start, with pure votes and review summaries skipped. A followed change with no Thread cursor yet is read from its whole
 * history for addressed comments, and Trigger IDs deduplicate what the project query already delivered; ordinary comments
 * are always limited by the observation start.
 */
async function processChange(ctx: SourceContext, round: Round, repo: RepoAccount, change: Change, since: string | undefined): Promise<void> {
  const thread = gerritThreadKey(repo.id, change._number)
  const comments = await readComments({ commands: ctx.commands.withSignal(round.signal).withRepo(repo.id) }, repo, change._number, round.signal)
  const gerrit = gerritOf(ctx.deployment)
  const ref = changeRef({ id: repo.id, project: repo.project }, change._number, gerrit.url, change.project || repo.project)
  // Reconcile state first, so a merge or abandonment closes follows before its last messages are evaluated.
  observeChange(ctx, change, repo.id)
  const observing = observeSince(ctx, round)
  const observed = observing !== undefined
  const flat = flatComments(comments)
  // The agent has joined a change once it wrote there (host-tagged, or its own account) or a ticket follows it; owner-only
  // comments then stay ordinary comments instead of being left for the operator alone.
  const joined = (change.messages ?? []).some(message => byAgent(authorOf(message), message.tag, gerrit))
    || flat.some(({ comment }) => byAgent(comment.author, comment.tag, gerrit))
    || (ctx.threads.get(thread)?.subscriptions.length ?? 0) > 0
  const messages: { trigger: Trigger; source: ChangeMessage }[] = []
  for (const message of change.messages ?? []) {
    if (!inWindow(message.date, since)) continue
    const trigger = changeMessageTrigger(message, ref, gerrit, { observed, joined })
    if (trigger && (trigger.addressed || (observing !== undefined && inWindow(trigger.at, observing)))) messages.push({ trigger, source: message })
  }
  const inline: { trigger: Trigger; comment: Comment }[] = []
  for (const { path, comment } of flat) {
    if (!inWindow(comment.updated, since)) continue
    const trigger = commentTrigger(comment, path, ref, gerrit, { observed, joined })
    if (trigger && (trigger.addressed || (observing !== undefined && inWindow(trigger.at, observing)))) inline.push({ trigger, comment })
  }
  // One review with both a change-level message and an inline comment keeps only the inline Trigger when the message repeats it.
  const pending: Trigger[] = messages.flatMap(message => message.trigger.addressed || !inline.some(item => repeatsInline(message, item))
    ? [message.trigger] : [])
  for (const { trigger } of inline) pending.push(trigger)
  pending.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  for (const trigger of pending) {
    if (stopped(ctx, round)) throw new Error('The Gerrit Source stopped during the poll')
    await ctx.receive(trigger)
  }
  // A Trigger received just now created its Thread; publish the change's label and page on it again.
  if (pending.length) observeChange(ctx, change, repo.id)
  ctx.threads.patch(thread, { gerritCursor: round.started })
  round.read.add(thread)
}
/**
 * Polls the changes open tickets follow, across repositories, at most once per round each: the source change of a ticket or
 * the host-uploaded change it binds is read even when the project query did not return it, so a merge, abandonment or
 * late comment is never missed. A Thread not yet seen has no Thread cursor, so its addressed history is read and dedupe by
 * Trigger ID decides what is new; ordinary comments are limited by the observation start recorded in KV.
 */
export async function pollFollowed(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  // Context tickets bind no review, so only change tickets' followed changes are polled.
  const refs = [...new Map(ctx.tickets.open().filter(ticket => ticketRepoRole(ticket) === 'change')
    .flatMap(ticket => changesOf(ticket, true)).map(ref => [`${ref.repoId}:${ref.changeNumber}`, ref])).values()]
  for (const ref of refs) {
    if (stopped(ctx, round)) return
    const thread = gerritThreadKey(ref.repoId, ref.changeNumber)
    if (round.read.has(thread)) continue
    try {
      const repo = repoOf(ctx.deployment, ref.repoId)
      if (repo.forge !== 'gerrit') throw new Error(`Repository "${ref.repoId}" is not a Gerrit repository`)
      const change = await loadChange(ctx, round, repo, ref.changeNumber)
      const cursor = ctx.threads.get(thread)?.meta.gerritCursor
      await processChange(ctx, round, repo, change, typeof cursor === 'string' ? cursor : undefined)
      ctx.threads.patch(thread, { pollError: undefined })
    } catch (error) {
      if (stopped(ctx, round)) continue
      failedChange(ctx, round, ref.repoId, ref.changeNumber, error)
      round.read.add(thread)
    }
  }
}
/** Thrown for a subscribed Thread whose id names no Gerrit change; it can never be read, so it fails only its own Thread. */
class MalformedThread extends Error {}
/** Polls subscribed Gerrit Threads within the horizon that the round has not read yet, each from its Thread cursor. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (error instanceof MalformedThread) round.malformed.push(thread.key)
      else if (!stopped(ctx, round)) counted(round, thread.ref.id, error)
      throw error
    }
  }, thread => round.read.has(thread.key))
}
async function pollThread(ctx: SourceContext, round: Round, thread: { key: string; ref: { id: string }; meta: Record<string, unknown> }): Promise<void> {
  if (round.read.has(thread.key)) return
  const parsed = parseGerritThread(thread.ref.id)
  if (!parsed) throw new MalformedThread(gerritKind.threadProblem!(thread.ref.id) ?? 'Malformed Gerrit thread')
  const repo = repoOf(ctx.deployment, parsed.repoId)
  if (repo.forge !== 'gerrit') throw new Error(`Repository "${parsed.repoId}" is not a Gerrit repository`)
  const change = await loadChange(ctx, round, repo, parsed.number)
  const cursor = thread.meta.gerritCursor
  await processChange(ctx, round, repo, change, typeof cursor === 'string' ? cursor : undefined)
  round.read.add(thread.key)
}

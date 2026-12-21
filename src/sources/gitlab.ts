/** GitLab source kind definition, project polling loop (primary and companion repositories), and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, ticketRepoRole, type Thread } from '../core/index.ts'
import { GitlabAccountsSchema, gitlabAccountsOf, gitlabForRepo, primaryRepo, repoOf, type Deployment, type RepoAccount } from '../deployment.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { LIMITS } from '../limits.ts'
import { KV } from '../kv.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, type CiSnapshot } from './github-read.ts'
import { gitlabLink, sendGitlab } from './gitlab-channel.ts'
import { agentMr, mrsOf, observeMr, readMr, type Mr } from './gitlab-mr.ts'
import { byAgent } from './gitlab-identity.ts'
import { gitlabThreadContext, latestPipeline, pipelineChecks } from './gitlab-read.ts'
import { branchCiTrigger, ciTrigger, DiscussionSchema, itemAddressed, ItemSchema, noteKind, NoteSchema, noteTrigger, itemTrigger,
  parseCiThread, parseThreadId, SOURCE, threadId, type GitlabItem, type ItemRef } from './gitlab-trigger.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'

const GitlabConfigSchema = GitlabAccountsSchema.extend({ pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observeMergeRequests: z.boolean().default(false), observeComments: z.boolean().default(true),
  observeCi: z.boolean().default(false) }).strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>
const OBSERVED = { issues: 'observeIssues', merge_requests: 'observeMergeRequests', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'mr') return 'merge_requests'
  return meta.kind === 'note' || meta.kind === 'diff' || meta.kind === 'review' ? 'comments' : undefined
}
const USERNAME = '[A-Za-z0-9_.\\-]+'
// A bot entry may use `*` for any run of characters, as in project_12_bot_*, but must keep a letter or digit so it never lists every bot.
const BOT_PATTERN = '[A-Za-z0-9_.\\-*]*[A-Za-z0-9][A-Za-z0-9_.\\-*]*'
/** GitLab's Maintainer role. */
const MAINTAINER = 40
/**
 * A GitLab Issue or MR page link found in `text`: the project path it names, its optional server host, its kind and iid;
 * undefined for anything else. A full URL (`https://host/group/project/-/…`) or a bare `group/project/-/…` path matches, also
 * within surrounding text, so a pasted link with punctuation still resolves; `!12`, `#12` and `<repo>!12` are not page links.
 */
function pageOf(text: string): { host?: string; project: string; isMr: boolean; iid: number } | undefined {
  const url = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/(issues|merge_requests)\/([1-9]\d*)/.exec(text)
  if (url) return { host: url[1]!, project: url[2]!, isMr: url[3] === 'merge_requests', iid: Number(url[4]) }
  const path = /(?:^|[\s(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/(issues|merge_requests)\/([1-9]\d*)/.exec(text)
  return path ? { project: path[1]!, isMr: path[2] === 'merge_requests', iid: Number(path[3]) } : undefined
}
/** The host of a GitLab web address, as page links name it; empty for a malformed address. */
const serverHost = (web: string): string => { try { return new URL(web).host.toLowerCase() } catch { return '' } }
export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: SOURCE,
  title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '智能体的 GitLab 账号，可同时连接多台 GitLab 服务器；接收各服务器项目里 @ 它的 Issue 和 MR、评论（默认含未 @ 它的评论；是否成为候选由准入表决定）、已订阅 Issue 与 MR 的讨论、MR 审批、流水线变化和 MR 合并关闭。', en: 'The agent\'s GitLab accounts, on one or several GitLab servers at once; receives Issues and merge requests that mention it in each server\'s projects, comments there (including ones that do not mention it by default; the admission table decides candidates), discussion on subscribed Issues and MRs, MR approvals, pipeline changes, and MR merge or close.' },
  schema: GitlabConfigSchema,
  fields: [
    { key: 'url', type: 'text', pattern: 'https://[A-Za-z0-9.\\-]+(:\\d+)?', label: { zh: '主服务器地址', en: 'Primary server address' },
      hint: { zh: '主服务器的 GitLab 地址，写作 https://主机[:端口]，不带路径和结尾的斜杠，例如 https://gitlab.example.com。保存时检查智能体账号能否推送到项目，然后重启 dsh-superagent。', en: 'The primary GitLab server\'s address, written https://host[:port] without a path or trailing slash, for example https://gitlab.example.com. Saving checks that the agent account can push to the project, then restarts dsh-superagent.' } },
    { key: 'project', type: 'text', pattern: '[A-Za-z0-9_.\\-]+(/[A-Za-z0-9_.\\-]+)+', label: { zh: '主项目', en: 'Primary project' },
      hint: { zh: '主服务器上的项目，写作 group/name，可以带子组（group/subgroup/name）。这个来源接收这个项目的 Issue、MR 和讨论；智能体账号至少要有 Developer 权限。', en: 'The primary server\'s project, written group/name, with subgroups if any (group/subgroup/name). This Source receives the project\'s Issues, merge requests and discussion; the agent account needs at least the Developer role.' } },
    { key: 'repos', type: 'rows', layout: 'cards', addLabel: { zh: '添加仓库', en: 'Add repository' },
      rowLabel: { zh: '仓库 {index}', en: 'Repository {index}' },
      label: { zh: '主服务器的其他仓库（companion）', en: 'Other repositories on the primary server' },
      hint: { zh: '可选。主服务器上、主项目之外还要一起开发的仓库；最多 10 个。每个仓库会得到自己的工单、执行目录、worker 和 MR。保存时逐个检查智能体账号至少有 Developer 权限，然后重启 dsh-superagent。其他 GitLab 服务器上的仓库写在下面的“其他服务器的仓库”里。', en: 'Optional. Other projects on the primary server that this deployment works on too; at most 10. Each repository gets its own Ticket, directory, worker and merge request. Saving checks that the agent account has at least the Developer role on each, then restarts dsh-superagent. Repositories on other GitLab servers go under Other servers\' repositories below.' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '仓库 id', en: 'Repository id' }, pattern: '[a-z][a-z0-9-]{0,31}',
          hint: { zh: '小写字母、数字和 -，以字母开头，最多 32 个字符；保留值 main、ci、issues、merge_requests、commits 不可用；保存后不可修改。', en: 'Lowercase letters, digits and -, starting with a letter, up to 32 characters; main, ci, issues, merge_requests and commits are reserved; read-only once saved.' } },
        { key: 'project', type: 'text', label: { zh: '项目', en: 'Project' }, pattern: '[A-Za-z0-9_.\\-]+(/[A-Za-z0-9_.\\-]+)+',
          hint: { zh: 'GitLab 项目路径 group/name，可带子组；不能与主项目或其他仓库重复。', en: 'The GitLab project path group/name, subgroups included; it may not repeat the primary project or another repository.' } },
        { key: 'description', type: 'text', label: { zh: '说明', en: 'Description' }, optional: true, multiline: true, maxLength: LIMITS.repoDescription,
          hint: { zh: '可选。帮助评估判断请求涉及哪些仓库，写清用途和关键词，例如“前端 web 应用”“protobuf 协议库”。', en: 'Optional. Helps assessments choose the repositories a request involves; put the purpose and keywords here, such as "frontend web app" or "protobuf definitions".' } },
        { key: 'prepare', type: 'text', label: { zh: '准备命令', en: 'Prepare command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。该仓库工单目录的准备命令，留空则使用 Execution 里的全局 prepare；可用 $DSH_SUPERAGENT_REPO_ID 等变量按仓库分支。', en: 'Optional. The prepare command for this repository\'s Ticket directories; leave empty to use the global prepare in Execution. Repository variables such as $DSH_SUPERAGENT_REPO_ID are available.' } },
        { key: 'cleanup', type: 'text', label: { zh: '清理命令', en: 'Cleanup command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。该仓库工单目录的清理命令，留空则使用 Execution 里的全局 cleanup。', en: 'Optional. The cleanup command for this repository\'s Ticket directories; leave empty to use the global cleanup in Execution.' } },
      ] },
    { key: 'servers', type: 'rows', layout: 'cards', addLabel: { zh: '添加服务器', en: 'Add server' },
      rowLabel: { zh: 'GitLab 服务器 {index}', en: 'GitLab server {index}' },
      label: { zh: '其他 GitLab 服务器', en: 'Other GitLab servers' },
      hint: { zh: '可选。除了上面的主服务器，还要同时接入的其他 GitLab 服务器；最多 10 台，每台有自己的地址、主项目、说明、glab、账号身份和准备/清理命令。服务器 id 同时是它主项目的仓库 id，其他仓库在下一项里登记；保存后服务器 id 不可修改。保存时逐台检查账号和项目权限，然后重启 dsh-superagent。', en: 'Optional. Other GitLab servers to work with beside the primary server above; at most 10, each with its own address, primary project, description, glab, identity and prepare/cleanup commands. A server id is also the repository id of its primary project; register its other repositories in the next field, and note that a saved server id is read-only. Saving checks every server\'s account and project access, then restarts dsh-superagent.' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '服务器 id', en: 'Server id' }, pattern: '[a-z][a-z0-9-]{0,31}',
          hint: { zh: '小写字母、数字和 -，以字母开头，最多 32 个字符；保留值 main、ci、issues、merge_requests、commits、gitlab 不可用；也是该服务器主项目的仓库 id。', en: 'Lowercase letters, digits and -, starting with a letter, up to 32 characters; main, ci, issues, merge_requests, commits and gitlab are reserved; also the repository id of this server\'s primary project.' } },
        { key: 'url', type: 'text', label: { zh: '服务器地址', en: 'Server address' }, pattern: 'https://[A-Za-z0-9.\\-]+(:\\d+)?',
          hint: { zh: '写作 https://主机[:端口]，不带路径和结尾的斜杠；不能与主服务器或其他服务器相同。', en: 'Written https://host[:port] without a path or trailing slash; it must differ from the primary and every other server.' } },
        { key: 'project', type: 'text', label: { zh: '主项目', en: 'Primary project' }, pattern: '[A-Za-z0-9_.\\-]+(/[A-Za-z0-9_.\\-]+)+',
          hint: { zh: '这台服务器上的主项目，写作 group/name，可带子组；它在这台服务器上不能与其他仓库重复。', en: 'The primary project on this server, written group/name with subgroups allowed; it may not repeat another repository of this server.' } },
        { key: 'description', type: 'text', label: { zh: '说明', en: 'Description' }, optional: true, multiline: true, maxLength: LIMITS.repoDescription,
          hint: { zh: '可选。帮助评估判断请求涉及哪些仓库，写清用途和关键词，例如“iOS 原生应用”。', en: 'Optional. Helps assessments choose the repositories a request involves; put the purpose and keywords here, such as "iOS native app".' } },
        { key: 'cli', type: 'text', label: { zh: '智能体的 glab', en: 'Agent glab' },
          hint: { zh: '命令名或绝对路径，通常是登录这台服务器智能体账号的 glab 包装脚本；与主服务器的 glab 分开。personal 身份还需要下一项执行器的 glab。', en: 'A command name or absolute path, usually a glab wrapper signed in to this server\'s agent account; it is separate from the primary server\'s glab. Personal identity also needs the worker glab below.' } },
        { key: 'identity', type: 'select', label: { zh: '账号身份', en: 'Identity' },
          options: [{ value: 'dedicated', label: { zh: '智能体自己的账号（dedicated）', en: 'Agent\'s own account (dedicated)' } },
            { value: 'personal', label: { zh: '我本人的账号（personal）', en: 'My own account (personal)' } }],
          hint: { zh: '与主服务器的身份含义相同，按这台服务器上的账号选择。', en: 'The same identities as the primary server, chosen for this server\'s account.' } },
        { key: 'workerCli', type: 'text', label: { zh: '执行器的 glab', en: 'Worker glab' }, optional: true,
          hint: { zh: '只在身份为 personal 时需要：登录这台服务器同一账号、令牌只有 read_api 和 write_repository 的 glab 包装脚本。', en: 'Needed only with personal identity: a glab wrapper signed in to the same account on this server with a read_api and write_repository token.' } },
        { key: 'trigger', type: 'text', label: { zh: '触发词', en: 'Trigger' }, pattern: '[A-Za-z][A-Za-z0-9_\\-]{0,31}',
          hint: { zh: '身份为 personal 时，这台服务器上的人在行首写这个词加冒号来找智能体；与主服务器的触发词分开设置。', en: 'With personal identity, the word and colon people on this server write at a line start to address the agent; it is separate from the primary server\'s trigger.' } },
        { key: 'prepare', type: 'text', label: { zh: '准备命令', en: 'Prepare command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。这台服务器主项目的工单目录准备命令；留空则使用 Execution 里的全局 prepare。可用 $DSH_SUPERAGENT_REPO_ID、$DSH_SUPERAGENT_GITLAB_URL 等变量。', en: 'Optional. The prepare command for this server\'s primary project; leave empty to use the global prepare in Execution. Repository variables such as $DSH_SUPERAGENT_REPO_ID and $DSH_SUPERAGENT_GITLAB_URL are available.' } },
        { key: 'cleanup', type: 'text', label: { zh: '清理命令', en: 'Cleanup command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。这台服务器主项目的工单目录清理命令；留空则使用 Execution 里的全局 cleanup。', en: 'Optional. The cleanup command for this server\'s primary project; leave empty to use the global cleanup in Execution.' } },
      ] },
    { key: 'extraRepos', type: 'rows', layout: 'cards', addLabel: { zh: '添加仓库', en: 'Add repository' },
      rowLabel: { zh: '仓库 {index}', en: 'Repository {index}' },
      label: { zh: '其他服务器的仓库', en: 'Repositories on other servers' },
      hint: { zh: '可选。属于上面某台其他 GitLab 服务器的仓库；每台服务器的主项目已在服务器条目里，这里只登记它的其他仓库。每个仓库会得到自己的工单、执行目录、worker 和 MR。', en: 'Optional. Repositories of the other GitLab servers above. Each server\'s primary project is already in its server entry; register only its other repositories here. Each repository gets its own Ticket, directory, worker and merge request.' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '仓库 id', en: 'Repository id' }, pattern: '[a-z][a-z0-9-]{0,31}',
          hint: { zh: '小写字母、数字和 -，以字母开头，最多 32 个字符；保留值 main、ci、issues、merge_requests、commits 不可用；在整个部署内唯一，保存后不可修改。', en: 'Lowercase letters, digits and -, starting with a letter, up to 32 characters; main, ci, issues, merge_requests and commits are reserved; unique across the deployment, read-only once saved.' } },
        { key: 'connection', type: 'text', label: { zh: '所属服务器', en: 'Server' }, pattern: '[a-z][a-z0-9-]{0,31}',
          hint: { zh: '上面“其他 GitLab 服务器”里的服务器 id。', en: 'The id of a server in Other GitLab servers above.' } },
        { key: 'project', type: 'text', label: { zh: '项目', en: 'Project' }, pattern: '[A-Za-z0-9_.\\-]+(/[A-Za-z0-9_.\\-]+)+',
          hint: { zh: '这台服务器上的 GitLab 项目路径 group/name，可带子组；不能与这台服务器的主项目或其他仓库重复。', en: 'The GitLab project path group/name on this server, subgroups included; it may not repeat this server\'s primary project or another repository of the same server.' } },
        { key: 'description', type: 'text', label: { zh: '说明', en: 'Description' }, optional: true, multiline: true, maxLength: LIMITS.repoDescription,
          hint: { zh: '可选。帮助评估判断请求涉及哪些仓库，写清用途和关键词。', en: 'Optional. Helps assessments choose the repositories a request involves; put the purpose and keywords here.' } },
        { key: 'prepare', type: 'text', label: { zh: '准备命令', en: 'Prepare command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。该仓库工单目录的准备命令，留空则使用 Execution 里的全局 prepare；可用 $DSH_SUPERAGENT_REPO_ID、$DSH_SUPERAGENT_GITLAB_URL 等变量按仓库分支。', en: 'Optional. The prepare command for this repository\'s Ticket directories; leave empty to use the global prepare in Execution. Repository variables such as $DSH_SUPERAGENT_REPO_ID and $DSH_SUPERAGENT_GITLAB_URL are available.' } },
        { key: 'cleanup', type: 'text', label: { zh: '清理命令', en: 'Cleanup command' }, optional: true, multiline: true, maxLength: LIMITS.prepareCommand,
          hint: { zh: '可选。该仓库工单目录的清理命令，留空则使用 Execution 里的全局 cleanup。', en: 'Optional. The cleanup command for this repository\'s Ticket directories; leave empty to use the global cleanup in Execution.' } },
      ] },
    { key: 'cli', type: 'text', label: { zh: '主服务器的智能体 glab', en: 'Primary server\'s agent glab' },
      hint: { zh: '主服务器的命令名或绝对路径，通常是用 GLAB_CONFIG_DIR 登录智能体账号的 glab 包装脚本。智能体以它登录的账号行事，执行器以 glab 调用它。保存时检查它登录的账号能否推送到项目，然后重启 dsh-superagent。', en: 'The primary server\'s command name or absolute path, usually a glab wrapper signed in to its agent account through GLAB_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as glab. Saving checks that this account can push to the project, then restarts dsh-superagent.' } },
    { key: 'identity', type: 'select', wide: true, label: { zh: '主服务器的账号身份', en: 'Primary server\'s identity' },
      options: [{ value: 'dedicated', label: { zh: '智能体自己的账号（dedicated）', en: 'Agent\'s own account (dedicated)' } },
        { value: 'personal', label: { zh: '我本人的账号（personal）', en: 'My own account (personal)' } }],
      hint: { zh: 'dedicated：专门建的用户，或项目、组访问令牌自带的机器人用户，@ 它就是找智能体；不要用你本人的令牌，否则你自己的请求会被当成智能体写的而丢掉。personal：智能体用你的个人访问令牌行事，它写的内容带隐藏标记和署名；在行首写触发词加冒号是找评论者自己的 agent，写 @对方 再加触发词才是找对方的 agent；直接 @ 你是找你本人。还要设置执行器的 glab，见 docs/006-deployment.md。保存后重启 dsh-superagent。', en: 'dedicated: a user made for it, or the bot user of a project or group access token, and mentioning it addresses the agent; never your own token, or your own requests would count as the agent\'s and be dropped. personal: the agent acts with your personal access tokens and marks and signs what it writes; a line starting with the trigger word and a colon addresses the commenter\'s own agent, and naming someone before the trigger (@someone agent:) addresses that person\'s agent; mentioning you alone reaches you. Also set Worker glab; see docs/006-deployment.md. Saving restarts dsh-superagent.' } },
    { key: 'workerCli', type: 'text', label: { zh: '主服务器的执行器 glab', en: 'Primary server\'s worker glab' },
      hint: { zh: '主服务器上只在身份为 personal 时需要：登录同一个账号、令牌只有 read_api 和 write_repository 的 glab 包装脚本。执行器用它读 GitLab 和推送分支，写评论、开 MR 都经 dsh-superagent。', en: 'On the primary server, needed only with personal identity: a glab wrapper signed in to the same account with a token that has only read_api and write_repository. The Executor reads GitLab and pushes branches with it; notes and MRs are written through dsh-superagent.' } },
    { key: 'trigger', type: 'text', pattern: '[A-Za-z][A-Za-z0-9_\\-]{0,31}', label: { zh: '主服务器的触发词', en: 'Primary server\'s trigger' },
      hint: { zh: '主服务器上身份为 personal 时，行首（前面可以有 @ 某人）写这个词加冒号就是找智能体：不 @ 任何人时找评论者自己的 agent，写 @某人 则找那个人的 agent，例如 agent: 把间距改成 8px 是找你自己的，@chenhuang agent: 是找 chenhuang 的。要找你自己的 agent，也可以写 @你自己 agent:。引用和代码里的不算。', en: 'On the primary server with personal identity, this word and a colon at a line start, after any mentions, addresses an agent: with no mention it addresses the commenter\'s own, while @someone addresses that person\'s, as in agent: set the gap to 8px (your own) or @chenhuang agent: (chenhuang\'s). You can also write @yourself agent: for your own. Quotes and code do not count.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收项目里的新 Issue', en: 'Receive new Issues in the project' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observeMergeRequests', type: 'switch', label: { zh: '接收项目里的新 MR', en: 'Receive new merge requests in the project' },
      hint: { zh: '打开后，没有 @ 智能体的新 MR 也会收到，由策略的接收表决定是否成为候选。', en: 'New merge requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收项目里的评论', en: 'Receive comments in the project' },
      hint: { zh: '默认打开。打开后，Issue 和 MR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选；关闭后只接收 @ 智能体的评论。', en: 'On by default. Comments and diff comments on Issues and MRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates; off, only comments that address the agent are received.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的流水线', en: 'Receive the default branch\'s pipeline' },
      hint: { zh: '打开后，默认分支流水线的失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s pipeline, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } }],
  // What the Source observes across the projects it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['gitlab'],
  channel: { send: sendGitlab, link: gitlabLink },
  threadContext: gitlabThreadContext,
  // Thread ids: `mr:<iid>`/`issue:<iid>` (primary), `<repo>:mr:<iid>`/`<repo>:issue:<iid>` (companion), and `ci:<branch>` /
  // `ci:<repo>:<branch>` for pipelines.
  threadProblem: id => parseThreadId(id) || parseCiThread(id) ? undefined
    : `A GitLab thread is gitlab:mr:<iid> for a merge request or gitlab:issue:<iid> for an Issue, optionally prefixed by another repository id, a companion or a server id (gitlab:<repo>:mr:<iid>), or gitlab:ci:<branch> / gitlab:ci:<repo>:<branch> for a pipeline${/^\d+$/.test(id) ? `, such as gitlab:mr:${id}` : ''}`,
  // `!12` names MR 12 and `#12` Issue 12 of the primary repository (a short reference like `web!12` is not resolved).
  // An Issue or MR page link names its project and, in a full URL, its server: with the deployment's repository catalog it
  // resolves only to the repository whose canonical project (and server, for a URL) it names, so a companion URL or another
  // GitLab server's project is never misread as the primary repository's Thread; without a catalog it falls back to the
  // primary repository, as before.
  find: (query, repos) => {
    const text = query.trim()
    const short = /^([!#])(\d+)$/.exec(text)
    if (short) return { threads: [`${SOURCE}:${threadId(short[1] === '!', Number(short[2]))}`], terms: [] }
    const page = pageOf(text)
    if (!page) return { threads: [], terms: [] }
    if (!repos) return { threads: [`${SOURCE}:${threadId(page.isMr, page.iid)}`], terms: [] }
    const host = page.host?.toLowerCase()
    const matches = repos.filter(item => item.project.toLowerCase() === page.project.toLowerCase() && (!host || serverHost(item.web) === host))
    const repo = matches.length === 1 ? matches[0] : undefined
    return { threads: repo ? [`${SOURCE}:${threadId(page.isMr, page.iid, repo.id)}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(new RegExp(`^${BOT_PATTERN}$`), 'A username, where * stands for any characters, with at least one letter or digit') })
        .strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitLab 账号', en: 'GitLab accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '用户名', en: 'Username' }, pattern: USERNAME }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收项目里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。用户名里的 * 匹配任意字符，例如 project_12_bot_* 匹配这个项目访问令牌每次生成的机器人账号；至少要有一个字母或数字，不能只写 *。', en: 'A comment of a bot account on this list becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the project on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted. A * in a username matches any characters: project_12_bot_* matches every bot account that project\'s access tokens create. An entry needs at least one letter or digit, so * alone is not allowed.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '用户名', en: 'Username' }, pattern: BOT_PATTERN }] }],
    explicit: { zh: '名单里的账号在 Issue、MR 或评论里 @ 智能体的账号；用本人账号时，自己写行首触发词加冒号，或别人写 @ 你 再加触发词。', en: 'An account on the list mentions the agent\'s account in an Issue, a merge request or a comment; with an own account, writes the trigger word and a colon at a line start themselves, or another person writes @you before the trigger.' },
    rows(stored) {
      const config = GitlabConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: Localized) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('merge_requests', { zh: '新 MR', en: 'New merge requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // A pipeline has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的流水线', en: 'Default branch pipeline' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_URL', description: { zh: '这个工单所属仓库的 GitLab 服务器地址，https://主机[:端口]', en: 'The GitLab server of this ticket\'s repository, https://host[:port]' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT', description: { zh: '这个工单所属仓库的项目，group/name（没有工单时是主仓库）。智能体在这里开的 MR，源分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The project of this ticket\'s repository, as group/name (the primary repository when there is no ticket). An MR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT_ID', description: { zh: '这个工单所属仓库项目的数字 id，glab api 的 projects/<id>/… 路径用它', en: 'The numeric id of this ticket\'s repository project, which glab api paths projects/<id>/… take' } },
      { key: 'DSH_SUPERAGENT_GITLAB_ACCOUNT', description: { zh: '这个工单所属 GitLab 服务器上智能体的用户名；glab 以它登录，GitLab 操作都用 glab，不用其他账号或凭据', en: 'The agent\'s GitLab username on this ticket\'s server. glab is signed in to it; use glab for every GitLab operation, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITLAB_IDENTITY', description: { zh: 'dedicated：glab 登录的是智能体自己的账号；personal：是一个人的账号，智能体写的内容由 dsh-superagent 标记和署名，没有标记的是那个人自己写的', en: 'dedicated: glab is signed in to the agent\'s own account; personal: to a person\'s own account, where dsh-superagent marks and signs what the agent writes and a note of the account without the mark is the person\'s own' } },
      { key: 'DSH_SUPERAGENT_GITLAB_TRIGGER', description: { zh: 'personal 时，人在行首写这个词加冒号来找智能体：不 @ 人时找自己的 agent，@某人 加触发词找那个人的 agent', en: 'With personal, people address an agent by this word and a colon at a line start: alone it addresses their own agent, and after @someone that person\'s agent' } },
      { key: 'DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITLAB_ISSUE_IID', description: { zh: '接下工单的 Issue 的编号（iid）；工单不是从 GitLab Issue 来的时为空', en: 'iid of the Issue that started the ticket; empty when the ticket did not start on a GitLab Issue' } },
      { key: 'DSH_SUPERAGENT_GITLAB_MR_IID', description: { zh: '接下工单的 MR 的编号（iid）；工单不是从 GitLab MR 来的时为空', en: 'iid of the merge request that started the ticket; empty when the ticket did not start on a GitLab MR' } },
      { key: 'DSH_SUPERAGENT_GITLAB_MR_HEAD', description: { zh: '接下工单的 MR 的 head 引用 refs/merge-requests/<iid>/head；不是 MR 时为空', en: 'Head ref refs/merge-requests/<iid>/head of the MR that started the ticket; empty when it was not an MR' } },
    ],
    values: ({ deployment, trigger, repo: repoInput, ticket }) => {
      // A GitLab ticket's repository decides the project and its server; another forge's ticket, or none, names the primary.
      const selected = deployment.gitlab ? repoOf(deployment, ticket?.repoId ?? repoInput?.id ?? 'main') : undefined
      const repo = selected?.forge === 'gitlab' ? selected : undefined
      const gitlab = repo ? gitlabForRepo(deployment, repo) : deployment.gitlab
      const iid = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.iid) || 0 : 0
      const isMr = iid > 0 && trigger?.meta.isMr === true
      return { DSH_SUPERAGENT_GITLAB_URL: gitlab?.url ?? '', DSH_SUPERAGENT_GITLAB_PROJECT: repo?.project ?? '',
        DSH_SUPERAGENT_GITLAB_PROJECT_ID: repo?.projectId !== undefined ? String(repo.projectId) : '', DSH_SUPERAGENT_GITLAB_ACCOUNT: gitlab?.login ?? '',
        DSH_SUPERAGENT_GITLAB_IDENTITY: gitlab?.identity ?? '', DSH_SUPERAGENT_GITLAB_TRIGGER: gitlab?.identity === 'personal' ? gitlab.trigger : '',
        DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: gitlab?.email ?? '', DSH_SUPERAGENT_GITLAB_ISSUE_IID: iid && !isMr ? String(iid) : '',
        DSH_SUPERAGENT_GITLAB_MR_IID: isMr ? String(iid) : '', DSH_SUPERAGENT_GITLAB_MR_HEAD: isMr ? `refs/merge-requests/${iid}/head` : '' }
    },
  },
  facts: (deployment, policy): Record<string, Localized | string> => deployment?.gitlab ? {
    ...dedicatedFacts(deployment.gitlab, policy), ...personalFacts(deployment.gitlab), ...expiryFacts(deployment.gitlab),
    cli: deployment.gitlab.identity === 'personal'
      ? { zh: `本人账号 @${deployment.gitlab.login}，智能体写的内容带标记和署名`, en: `Own account @${deployment.gitlab.login}; what the agent writes is marked and signed` }
      : { zh: `当前账号 @${deployment.gitlab.login}`, en: `Current account @${deployment.gitlab.login}` },
    project: { zh: `项目 id ${deployment.gitlab.projectId}`, en: `Project id ${deployment.gitlab.projectId}` },
    ...extraServerFacts(deployment, policy),
  } : {},
}
/** The account and warnings of each additional GitLab server, shown below the server list; empty without additional servers. */
function extraServerFacts(deployment: Pick<Deployment, 'gitlab' | 'gitlabAccounts'>, policy: Record<string, unknown> | undefined): Record<string, Localized | string> {
  const extras = gitlabAccountsOf(deployment).slice(1)
  if (!extras.length) return {}
  const notes = extras.map(gitlab => {
    const warnings = [...Object.values(dedicatedFacts(gitlab, policy)), ...Object.values(personalFacts(gitlab)), ...Object.values(expiryFacts(gitlab))]
    const state = gitlab.identity === 'personal' ? `personal @${gitlab.login}` : `dedicated @${gitlab.login}`
    return { zh: `${gitlab.host}：${state}`, en: `${gitlab.host}: ${state}`, warnings }
  })
  const zh = notes.map(note => [note.zh, ...note.warnings.map(warning => warning.zh)].join(' ')).join('；')
  const en = notes.map(note => [note.en, ...note.warnings.map(warning => warning.en)].join(' ')).join('; ')
  return { servers: { zh: `其他服务器：${zh}`, en: `Other servers: ${en}` } }
}
/** Days before a token's expiry from which the panel warns. */
const EXPIRY_WARNING_DAYS = 14
/** `YYYY-MM-DD` expiry within `EXPIRY_WARNING_DAYS` of now (a token stops working at midnight UTC of that date), or past it. */
const expiring = (date: string | undefined, now = Date.now()): boolean =>
  !!date && Date.parse(`${date}T00:00:00Z`) - now < EXPIRY_WARNING_DAYS * 86_400_000
/**
 * Under `personal`: a warning when the account is a Maintainer or more, whose role lets the worker's token push to protected
 * branches; when either token expires soon; and when GitLab did not report the tokens' scopes.
 */
function personalFacts(gitlab: NonNullable<Deployment['gitlab']>): Record<string, Localized> {
  if (gitlab.identity !== 'personal') return {}
  const facts: Record<string, Localized> = {}
  const notes: Localized[] = []
  if (gitlab.accessLevel >= MAINTAINER) notes.push({ zh: '你在项目里是 Maintainer 或更高：执行器的令牌能推送受保护分支，建议把默认分支设为不允许直接推送。', en: 'You are a Maintainer or more in the project: the Executor token can push to protected branches; consider allowing no direct pushes to the default branch.' })
  if (gitlab.tokenUnchecked) notes.push({ zh: 'GitLab 没有报告令牌的权限和到期日（需要 GitLab 15.5 或更新）；请自己确认执行器的令牌只有 read_api 和 write_repository。', en: 'GitLab did not report the tokens\' scopes and expiry (this needs GitLab 15.5 or later); check yourself that the Executor token has only read_api and write_repository.' })
  if (notes.length) facts.identity = { zh: notes.map(note => note.zh).join(' '), en: notes.map(note => note.en).join(' ') }
  return facts
}
/** A warning when a token expires within `EXPIRY_WARNING_DAYS` or has expired, under the field of its glab. */
function expiryFacts(gitlab: NonNullable<Deployment['gitlab']>): Record<string, Localized> {
  const soon = [expiring(gitlab.expiresAt) && `cli ${gitlab.expiresAt}`, expiring(gitlab.workerExpiresAt) && `workerCli ${gitlab.workerExpiresAt}`].filter(Boolean).join(', ')
  if (!soon) return {}
  return { [gitlab.identity === 'personal' ? 'workerCli' : 'url']: { zh: `令牌快到期或已到期（${soon}）：建新令牌，重新登录对应的 glab，然后重新检查。`, en: `Tokens expire soon or have expired (${soon}): create new ones, sign the matching glab in again, then check again.` } }
}
/**
 * Under `dedicated`: a warning when the agent's account is on the allowed list and is no bot. That is almost always a person's
 * own account signed in with identity left at `dedicated`, where every note of that account counts as the agent's and is
 * dropped, so the person's requests silently do nothing.
 */
function dedicatedFacts(gitlab: NonNullable<Deployment['gitlab']>, policy: Record<string, unknown> | undefined): Record<string, Localized> {
  if (gitlab.identity !== 'dedicated' || gitlab.bot) return {}
  const allowed = Array.isArray(policy?.allowed) ? policy.allowed as { id?: unknown }[] : []
  if (!allowed.some(entry => typeof entry.id === 'string' && entry.id.toLowerCase() === gitlab.login.toLowerCase())) return {}
  return { identity: { zh: `@${gitlab.login} 在能发起工作的名单里。dedicated 时这个账号写的一切都算智能体自己的，会被丢掉：如果这是你本人的账号，把账号身份改成 personal；如果是智能体的账号，把它从名单里去掉。`,
    en: `@${gitlab.login} is on the allowed list. With dedicated, everything this account writes counts as the agent's own and is dropped: if this is your own account, set Identity to personal; if it is the agent's, take it off the list.` } }
}
export const name = 'dsh-superagent-gitlab'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitlabKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('gitlab', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
const pollFailure = (failures: number, threshold: number, error: unknown): Health | undefined =>
  failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('gitlab', health('paused', 'setupPending')); return }
  if (!ctx.deployment.gitlab) { ctx.report('gitlab', health('paused', 'notForge')); return }
  while (!signal.aborted) {
    const config = ctx.config<GitlabConfig>(SOURCE)
    try {
      if (config) await pollRound(ctx, signal)
      else ctx.report('gitlab', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('gitlab', failed)
    }
    await pause((ctx.config<GitlabConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
/** This connection's repositories: the primary `main` first and then its companions in configured order, never an added Gerrit connection's. */
const reposOf = (deployment: Deployment): RepoAccount[] => {
  const all = deployment.repos?.length ? deployment.repos : [primaryRepo(deployment)]
  const repos = all.filter(repo => repo.forge === 'gitlab')
  const main = repos.find(repo => repo.id === 'main') ?? repos[0]
  return main ? [main, ...repos.filter(repo => repo.id !== main.id)] : []
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  /** MRs read this round, by Thread id (`mr:34`, `web:mr:7`), so each is read once. */
  mrs: Map<string, Promise<Mr>>; read: Set<string>; failures: string[]; dropped: string[]; malformed: string[]; tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, mrs: new Map(), read: new Set(),
  failures: [], dropped: [], malformed: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/** True when GitLab answers 404 for one Issue or MR of a project it still lists: the item was deleted or moved. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 404
/**
 * `#12` for Issue 12 and `!34` for MR 34 of the primary repository, or `web#12` / `web!34` for a companion repository, from a
 * Thread id; any other id is returned as it is.
 */
const named = (thread: string): string => {
  const parsed = parseThreadId(thread)
  if (!parsed) return thread
  const mark = parsed.isMr ? '!' : '#'
  return parsed.repoId === 'main' ? `${mark}${parsed.iid}` : `${parsed.repoId}${mark}${parsed.iid}`
}
/** Counts a failed read in the round: a deleted Issue or MR (404) is only named in the health detail. */
function counted(round: Round, thread: string, error: unknown): void {
  if (deleted(error)) round.dropped.push(named(thread)); else round.failures.push(`${named(thread)}: ${String(error)}`)
}
function failed(ctx: SourceContext, round: Round, thread: string, error: unknown): void {
  counted(round, thread, error)
  ctx.threads.patch(`${SOURCE}:${thread}`, { pollError: String(error) })
}
/**
 * One polling round: for each repository (the primary `main` first, then the companions), its Issues and MRs updated since
 * each list's cursor with their new notes; then the MRs of open tickets with their pipelines, the subscribed Threads, and each
 * repository's default branch pipeline. Each step and each Issue, MR or Thread fails on its own, so every step runs before the
 * round fails; an Issue or MR GitLab answers 404 for is only recorded. With only the primary repository the call order and
 * request paths are those of a single-project deployment.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const round = newRound(signal)
  const repos = reposOf(ctx.deployment)
  let listed = 0
  for (const repo of repos) {
    for (const stream of ['issues', 'merge_requests'] as const) {
      if (stopped(ctx, round)) return
      try { listed += await pollStream(ctx, round, stream, repo) }
      catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repos.length > 1 ? `${repo.id} ` : ''}${stream}: ${String(error)}`) }
    }
  }
  await pollTicketMrs(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  for (const repo of repos) await pollProjectCi(ctx, round, repo)
  if (stopped(ctx, round)) return
  if (round.failures.length) throw new Error(`${round.failures.length} GitLab reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const dropped = (round.dropped.length ? `; gone from GitLab: ${[...new Set(round.dropped)].join(', ')}` : '')
    + (round.malformed.length ? `; subscribed threads that name no Issue or MR: ${round.malformed.join(', ')}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  const where = repos.length > 1 ? ` in ${repos.length} repositories` : ''
  ctx.report('gitlab', { state: 'ready', detail: `${listed} updated Issues and merge requests${where}${dropped}`, at: round.started })
}
/** The later of two timestamps. */
const later = (a: string, b: string): string => Date.parse(a) >= Date.parse(b) ? a : b
/**
 * Reads one list (`issues` or `merge_requests`) of one repository's items updated since its cursor, oldest first, and each
 * item's new notes; the first round starts the cursor, so nothing older is read. The cursor moves to five seconds before the
 * round started once every item was read, or stays before the first item whose read failed so the next round reads it again.
 * Items beyond the polling horizon are not read.
 * @returns how many items the list named.
 */
async function pollStream(ctx: SourceContext, round: Round, stream: 'issues' | 'merge_requests', repo: RepoAccount): Promise<number> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config) return 0
  const isMr = stream === 'merge_requests'
  const cursor = repo.id === 'main' ? KV.gitlab.stream(stream) : KV.gitlab.repoStream(repo.id, stream)
  const stored = ctx.state.get(cursor)?.since
  if (!stored) { ctx.state.set(cursor, { since: cursorAt(round.started) }); return 0 }
  const since = new Date(Math.max(Date.parse(stored), Date.parse(round.started) - POLL_HORIZON_MS)).toISOString()
  const path = `${stream}?updated_after=${encodeURIComponent(since)}&order_by=updated_at&sort=asc&per_page=100`
  const commands = ctx.commands.withSignal(round.signal).withRepo(repo.id)
  const items = await commands.gitlabPages(ItemSchema, path, round.tally)
  const gitlab = gitlabForRepo(ctx.deployment, repo)
  let held: string | undefined
  for (const item of items) {
    // Stopping mid-list aborts before moving the cursor, so the unread items are read again.
    if (stopped(ctx, round)) throw new Error('The GitLab Source stopped during the poll')
    const thread = threadId(isMr, item.iid, repo.id)
    const threadKey = `${SOURCE}:${thread}`
    try {
      const ref: ItemRef = { iid: item.iid, isMr, url: item.web_url, repo: { id: repo.id, project: repo.project } }
      const read = isMr ? await mr(ctx, round, repo.id, item.iid) : undefined
      if (read) ref.mrAuthor = read.author.username
      // An MR on a ticket's branch is the agent's even before the host marked its description (see `agentMr`).
      const fromAgent = byAgent(item.author.username, read?.description ?? item.description, gitlab)
        || (!!read && gitlab.identity === 'personal' && agentMr(read, ctx.deployment, ctx.tickets.open(), repo.id))
      const opened = Date.parse(item.created_at) >= Date.parse(since) && !fromAgent
      if (opened && (itemAddressed(item, gitlab) || config[isMr ? 'observeMergeRequests' : 'observeIssues'])) {
        const trigger = itemTrigger(item, isMr, gitlab, repo)
        if (!trigger.meta.ownerOnly && !trigger.meta.otherAgent) await ctx.receive(trigger)
      }
      nameThread(ctx, item, isMr, repo)
      const subscribed = !!ctx.threads.get(threadKey)?.subscriptions.length
      await intakeNotes(ctx, round, ref, later(ctx.state.get(KV.gitlab.cursor(thread)) ?? since, since), subscribed || config.observeComments)
      ctx.state.set(KV.gitlab.cursor(thread), cursorAt(round.started))
      ctx.threads.patch(threadKey, { pollError: undefined })
      round.read.add(thread)
    } catch (error) {
      if (stopped(ctx, round)) throw error
      failed(ctx, round, thread, error)
      // GitLab reads `updated_after` inclusively; one second before the item reads it again, and its own cursor keeps its notes once.
      if (!deleted(error) && !held) held = new Date(Date.parse(item.updated_at ?? item.created_at) - 1000).toISOString()
    }
  }
  ctx.state.set(cursor, { since: held ? later(held, since) : cursorAt(round.started) })
  return items.length
}
/** Reads and observes an MR of repository `repoId` at most once per polling round. */
function mr(ctx: SourceContext, round: Round, repoId: string, iid: number): Promise<Mr> {
  const thread = threadId(true, iid, repoId)
  let read = round.mrs.get(thread)
  if (!read) {
    read = readMr(ctx, repoId, iid, round.signal).then(async item => { await observeMr(ctx, item, repoId); return item })
    round.mrs.set(thread, read)
  }
  return read
}
/**
 * Receives the notes of an Issue's or MR's discussions written since `since`: all of them with `all`; otherwise those that address
 * the agent, and the review decisions on the agent's MRs. The agent's own notes and other system notes make no Trigger, and
 * under `personal` neither does a note that only asks the person, outside a discussion the agent took part in.
 */
async function intakeNotes(ctx: SourceContext, round: Round, ref: ItemRef, since: string, all: boolean): Promise<void> {
  const repoId = ref.repo?.id ?? 'main'
  const commands = ctx.commands.withSignal(round.signal).withRepo(repoId)
  const item = `${ref.isMr ? 'merge_requests' : 'issues'}/${ref.iid}`
  const discussions = await commands.gitlabPages(DiscussionSchema, `${item}/discussions?per_page=100`, round.tally)
  const gitlab = gitlabForRepo(ctx.deployment, repoOf(ctx.deployment, repoId))
  const thread = threadId(true, ref.iid, repoId)
  const mine = gitlab.identity === 'personal'
    ? ref.isMr && ctx.tickets.open().some(ticket => ticket.follows?.some(item => item.own && item.thread === `${SOURCE}:${thread}`))
    : !!ref.mrAuthor && byAgent(ref.mrAuthor, '', gitlab)
  for (const discussion of discussions) {
    const notes = validItems(NoteSchema, discussion.notes, round.tally)
    const joined = notes.some(note => noteKind(note) !== 'review' && byAgent(note.author.username, note.body, gitlab))
    for (const note of notes) {
      // Stopping mid-read throws so the Thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitLab Source stopped during the poll')
      if (!(Date.parse(note.created_at) >= Date.parse(since))) continue
      const trigger = noteTrigger(note, discussion, ref, gitlab)
      // A personal-mode trigger line for another agent is not for this one, even where every comment is observed.
      if (!trigger || trigger.meta.otherAgent || (trigger.meta.ownerOnly && !joined)) continue
      if (all || trigger.addressed || (mine && noteKind(note) === 'review')) await ctx.receive(trigger)
    }
  }
}
function nameThread(ctx: SourceContext, item: Pick<GitlabItem, 'iid' | 'title' | 'web_url'>, isMr: boolean, repo: RepoAccount): void {
  const thread = threadId(isMr, item.iid, repo.id)
  const key = `${SOURCE}:${thread}`
  const name = named(thread)
  ctx.threads.patch(key, { iid: item.iid, isMr, title: item.title, url: item.web_url, ...repo.id !== 'main' ? { repoId: repo.id } : {} })
  ctx.threads.describe(key, { label: `${name} ${item.title}`, url: item.web_url, facts: { iid: { value: name } } })
}
/** Reads the MRs of open change tickets once each, across repositories, and the pipeline of each one still open. */
export async function pollTicketMrs(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  // Context tickets bind no review, so only change tickets' followed MRs are polled.
  const refs = [...new Map(ctx.tickets.open().filter(ticket => ticketRepoRole(ticket) === 'change')
    .flatMap(ticket => mrsOf(ticket, true)).map(ref => [`${ref.repoId}:${ref.iid}`, ref])).values()]
  for (const { repoId, iid } of refs) {
    if (stopped(ctx, round)) return
    try {
      const item = await mr(ctx, round, repoId, iid)
      if (item.state !== 'merged' && item.state !== 'closed') await pollPipeline(ctx, round, item, repoId)
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, threadId(true, iid, repoId), error) }
  }
}
/** Reads an MR's head pipeline; only changes after the first look become Triggers. */
async function pollPipeline(ctx: SourceContext, round: Round, item: Mr, repoId: string): Promise<void> {
  const head = item.head_pipeline?.sha ?? item.sha ?? ''
  const commands = ctx.commands.withSignal(round.signal).withRepo(repoId)
  const snapshot: CiSnapshot = item.head_pipeline ? await pipelineChecks(commands, item.head_pipeline.id, head, round.tally)
    : { head, checks: [], statuses: [] }
  const fingerprint = key(JSON.stringify(snapshot))
  const stateKey = repoId === 'main' ? KV.gitlab.ci(item.iid) : KV.gitlab.repoCi(repoId, item.iid)
  const previous = ctx.state.get(stateKey)
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  const where = repoId === 'main' ? `MR !${item.iid}` : `MR ${repoId}!${item.iid}`
  const resource = repoId === 'main' ? `gitlab/merge_requests/${item.iid}/pipelines` : `gitlab/${repoId}/merge_requests/${item.iid}/pipelines`
  const summary = ciSummary(snapshot, where, resource)
  if (previous) await ctx.receive(ciTrigger(item, revision, summary, repoOf(ctx.deployment, repoId)))
  ctx.state.set(stateKey, { fingerprint, revision })
  ctx.threads.describe(`${SOURCE}:${threadId(true, item.iid, repoId)}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
/**
 * Reads the newest pipeline of the default branch of `repo` while `observeCi` is on; a Trigger tells when its failed jobs
 * change after the first look, and once it passes again. Switching it off forgets the failures and keeps the revision, so
 * later ids stay unique. Each repository keeps its own branch pipeline state.
 */
async function pollProjectCi(ctx: SourceContext, round: Round, repo: RepoAccount): Promise<void> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config || stopped(ctx, round)) return
  const stateKey = repo.id === 'main' ? KV.gitlab.branchCi : KV.gitlab.repoBranchCi(repo.id)
  const previous = ctx.state.get(stateKey)
  if (!config.observeCi) { ctx.state.set(stateKey, previous && { revision: previous.revision }); return }
  try {
    const commands = ctx.commands.withSignal(round.signal).withRepo(repo.id)
    const { default_branch: branch } = await commands.gitlab(z.looseObject({ default_branch: z.string() }), '')
    const pipeline = await latestPipeline(commands, { ref: branch })
    if (!pipeline) return
    const sha = pipeline.sha ?? ''
    const snapshot = await pipelineChecks(commands, pipeline.id, sha, round.tally)
    // The first look after switching on or renaming the default branch is the baseline.
    const known = previous?.branch === branch ? previous.failures : undefined
    const failures = ciFailures(snapshot)
    const counts = ciCounts(snapshot)
    // Keep the earlier failures while jobs still run, so recovery is told only once every job passed.
    const now = failures.length || !counts.running ? failures : known ?? []
    let revision = previous?.revision ?? 0
    const where = repo.id === 'main' ? branch : `${repo.id}:${branch}`
    const thread = repo.id === 'main' ? `ci:${branch}` : `ci:${repo.id}:${branch}`
    if (known && JSON.stringify(now) !== JSON.stringify(known)) {
      revision += 1
      const { url } = gitlabForRepo(ctx.deployment, repo)
      const resource = repo.id === 'main' ? `gitlab/commits/${sha}/pipelines` : `gitlab/${repo.id}/commits/${sha}/pipelines`
      const summary = ciSummary(snapshot, where, resource)
      await ctx.receive(branchCiTrigger(branch, revision, summary, `${url}/${repo.project}/-/pipelines/${pipeline.id}`, repo))
      ctx.threads.describe(`${SOURCE}:${thread}`, { label: `CI on ${where}`, facts: { ci: ciFact(counts) } })
    }
    ctx.state.set(stateKey, { branch, failures: now, revision })
  } catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repo.id === 'main' ? '' : `${repo.id} `}default branch pipeline: ${String(error)}`) }
}
/** Thrown for a subscribed Thread whose id names no Issue or MR; it can never be read, so it fails only its own Thread. */
class MalformedThread extends Error {}
/** Polls subscribed Issue and MR Threads of every repository the round has not read yet, each taking every note since its cursor. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (error instanceof MalformedThread) round.malformed.push(thread.key)
      else if (!stopped(ctx, round)) counted(round, thread.ref.id, error)
      throw error
    }
  }, thread => round.read.has(thread.ref.id))
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's pipeline Thread has no Issue or MR to read; its pipeline arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) {
    if (parseCiThread(thread.ref.id)) return
    throw new MalformedThread(gitlabKind.threadProblem!(thread.ref.id))
  }
  const parsed = parseThreadId(thread.ref.id)
  if (!parsed) throw new MalformedThread(gitlabKind.threadProblem!(thread.ref.id))
  const { repoId, isMr, iid } = parsed
  const repo = repoOf(ctx.deployment, repoId)
  round.read.add(thread.ref.id)
  const commands = ctx.commands.withSignal(round.signal).withRepo(repoId)
  const item = isMr ? await mr(ctx, round, repoId, iid) : await commands.gitlab(ItemSchema, `issues/${iid}`)
  nameThread(ctx, item, isMr, repo)
  const checkpoint = KV.gitlab.cursor(thread.ref.id)
  const ref: ItemRef = { iid, isMr, url: item.web_url, repo: { id: repo.id, project: repo.project }, ...isMr ? { mrAuthor: item.author.username } : {} }
  await intakeNotes(ctx, round, ref, ctx.state.get(checkpoint) ?? thread.createdAt, true)
  ctx.state.set(checkpoint, cursorAt(round.started))
}

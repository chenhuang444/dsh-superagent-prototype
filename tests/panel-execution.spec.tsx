// @vitest-environment jsdom
// The Execution status, a Ticket, and the Execution settings.
import { act } from 'react'
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, all, find, tab, click, type, text, field, at } from './fixtures/panel.tsx'
import { MEMBER, server, ticketDetail, ticketSummary, threadSummary, workspace } from './fixtures/panel-server.ts'

usePanel()
it('lists Tickets under Execution by who they wait on, with the Executor state and its pause as an action', async () => {
  server.tickets.open = [ticketSummary(), ticketSummary({ id: 't2', title: '执行中的工单', threads: [{ key: 'github:7',
    source: 'github', title: '#7 x', facts: { number: { value: '#7' }, autoMerge: { label: { zh: '自动合并', en: 'Auto-merge' },
      value: { zh: '已开启', en: 'on' } } } }] })]
  await mount()
  await click(zh['tab.execution'])
  expect(document.querySelector('.dt-status-title')?.textContent).toBe(zh.statusTitle)
  expect(server.requests.some(request => request.path === 'tickets?state=open&limit=20')).toBe(true)
  expect(text()).toContain(zh.executorRunning)
  expect(all('.dt-chip').map(chip => chip.textContent)).toContain('GitHub#7自动合并已开启')
  await click(zh.idleLabel)
  expect(server.requests.some(request => request.path === 'tickets?state=idle&limit=20')).toBe(true)
  expect(text()).toContain('执行器结束了当前回合')
  await click(zh['ticket.ended'])
  expect(text()).toContain('旧工单')
  expect(text()).toContain(zh['outcome.stopped'])
  expect(all('.dt-status-line .dt-lv').map(item => item.textContent)).toEqual(['执行中 2 / 5', '排队 0'])
  // The pause is its own action: an Execution settings draft started before it still saves.
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await type(field<HTMLInputElement>(zh.maxWorkers), '4')
  await click(tab(zh['tab.execution']))
  await click(zh.pauseProcessing)
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'executor/pause')).toMatchObject({ method: 'POST', body: { paused: true } })
  expect(text()).toContain(zh.processingPaused)
  expect(find(zh.resumeProcessing).textContent).toBe(zh.resumeProcessing)
  await click(tab(zh['tab.settings']))
  await click(zh.save)
  expect(server.settings).toMatchObject({ paused: true, executor: { maxWorkers: 4 } })
})

it('stops an open Ticket from its page after confirmation', async () => {
  await mount()
  await click('修复回归')
  await click(zh.stop)
  expect(server.requests.some(request => request.path.endsWith('/stop'))).toBe(false)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('停止“修复回归”')
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'tickets/t1/stop' && request.method === 'POST')).toBe(true)
})

it('shows a Ticket with its stage, its Mandate details with the Trigger and Decision behind it, its Threads, and the rest behind disclosures', async () => {
  await mount()
  await click(all('.dt-open').find(button => button.textContent === '修复回归')!)
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
  // Progress is in the Channels and the Session, so the page has no report section.
  expect(all('.dt-section-title').map(title => title.querySelector('.dt-section-name')?.textContent)).toEqual(['授权详情', '未送达的输入', '订阅的线程'])
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh.executingLabel)
  expect(document.querySelector('.dt-status-line .dt-stage .dt-spinner')).not.toBeNull()
  // A Thread this Ticket follows reads as subscribed on its page, though no other Ticket follows it.
  expect(all('.dt-list .dt-ticket .dt-stage').map(stage => stage.textContent)).toContain(zh.threadSubscribed)
  expect(all('.dt-list .dt-ticket .dt-stage').map(stage => stage.textContent)).not.toContain(zh.threadUnsubscribed)
  expect(all('.dt-status-line .dt-lv').map(item => item.textContent)).toEqual(['授权 明确', '发起 飞书 · Alice', expect.stringMatching(/^更新 /)])
  for (const expected of ['修复登录页回归', '点名方式@ 智能体', '名单里的人明确请求，由主 Session 接单', '未送达：等待派工运行',
    'Alice：顺便改标题']) expect(text()).toContain(expected)
  expect(all('.dt-chip').map(chip => chip.textContent)).toContain('飞书团队群')
  await click(zh['term.channel'])
  expect(all('.dt-disclosure-body a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['飞书消息',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_1'], ['GitHub #42', 'https://github.com/acme/widgets/issues/42']])
  await click(zh['term.environment'])
  expect(all('.dt-disclosure-body .dt-table tr').map(row => row.textContent)).toEqual(['DSH_SUPERAGENT_DIR/w/t1',
    'DSH_SUPERAGENT_GITHUB_NUMBER—'])
  await click(document.querySelector<HTMLElement>('.dt-trigger-link')!)
  expect(tab(zh['tab.trigger']).getAttribute('aria-selected')).toBe('true')
})

it('marks a multi-repository Ticket\'s repository, role and primary status on its list row', async () => {
  server.tickets.open = [
    ticketSummary({ id: 't1', title: '修复登录回归', repo: { id: 'web', role: 'change' },
      group: { id: 'g-login', name: 'fix-login-abc123', primary: true } }),
    ticketSummary({ id: 't2', title: '核对协议字段', repo: { id: 'proto', role: 'context' },
      group: { id: 'g-login', name: 'fix-login-abc123', primary: false } }),
  ]
  await mount()
  await click(zh['tab.execution'])
  expect(all('.dt-list .dt-ticket .dt-tag').map(tag => tag.textContent)).toEqual(['web · 改动', '主工单', 'proto · 只读参考'])
  await remount(en)
  expect(all('.dt-list .dt-ticket .dt-tag').map(tag => tag.textContent)).toEqual(['web · Change', 'Primary ticket', 'proto · Reference only'])
})

it('shows a requirement group with each member\'s repository, role, state and a link to its peer Ticket', async () => {
  const group = { id: 'g-login', name: 'fix-login-abc123', primary: true, primaryTicketId: 't1', repos: [
    { ticketId: 't1', repoId: 'web', role: 'change' as const, title: '修复登录回归', state: 'working', primary: true },
    { ticketId: 't2', repoId: 'proto', role: 'context' as const, title: '核对协议字段', state: 'person/review', primary: false },
    { ticketId: 't3', repoId: 'docs', role: 'change' as const, title: '更新接口文档', state: 'merged', primary: false },
  ] }
  const summary = { id: group.id, name: group.name, primary: true }
  server.tickets.open = [ticketSummary({ id: 't1', title: '修复登录回归', repo: { id: 'web', role: 'change' }, group: summary })]
  server.ticketDetails.t1 = ticketDetail({ id: 't1', title: '修复登录回归', repo: { id: 'web', role: 'change' }, group })
  server.ticketDetails.t2 = ticketDetail({ id: 't2', title: '核对协议字段', repo: { id: 'proto', role: 'context' },
    group: { ...group, primary: false } })
  await mount()
  await click(zh['tab.execution'])
  await click('修复登录回归')
  expect(all('.dt-section-title').map(title => title.querySelector('.dt-section-name')?.textContent))
    .toEqual([zh.groupSection, zh.mandateDetails, zh.undeliveredInputs, zh.subscribedThreads])
  const peers = () => all('.dt-group-peer').map(row => ({ title: row.querySelector('.dt-row-title')?.textContent,
    state: row.querySelector('.dt-stage')?.textContent, tags: [...row.querySelectorAll('.dt-tag')].map(tag => tag.textContent),
    link: row.querySelector('button.dt-open')?.textContent }))
  expect(peers()).toEqual([
    { title: '修复登录回归', state: zh['stage.working'], tags: ['web · 改动', '主工单'], link: undefined },
    { title: '核对协议字段', state: zh['stage.review'], tags: ['proto · 只读参考'], link: '核对协议字段' },
    { title: '更新接口文档', state: zh['outcome.merged'], tags: ['docs · 改动'], link: '更新接口文档' },
  ])
  const identifiers = () => all('.dt-disclosure .dt-kv > div').map(row => [row.querySelector('dt')?.textContent,
    row.querySelector('dd')?.textContent])
  await click(zh.identifiers)
  expect(identifiers()).toEqual([['工单 id', 't1'], ['仓库', 'web · 改动 · 主仓库'], ['需求组', 'fix-login-abc123 · g-login'],
    ['执行目录的根目录', '/w/t1']])
  await click('核对协议字段')
  expect(server.requests.some(request => request.path === 'tickets/t2')).toBe(true)
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('核对协议字段')
  expect(peers()).toEqual([
    { title: '修复登录回归', state: zh['stage.working'], tags: ['web · 改动', '主工单'], link: '修复登录回归' },
    { title: '核对协议字段', state: zh['stage.review'], tags: ['proto · 只读参考'], link: undefined },
    { title: '更新接口文档', state: zh['outcome.merged'], tags: ['docs · 改动'], link: '更新接口文档' },
  ])
  await click(zh.identifiers)
  expect(identifiers()).toEqual([['工单 id', 't2'], ['仓库', 'proto · 只读参考'], ['需求组', 'fix-login-abc123 · g-login'],
    ['执行目录的根目录', '/w/t1']])
  await remount(en)
  expect(all('.dt-section-title').map(title => title.querySelector('.dt-section-name')?.textContent))
    .toEqual([en.groupSection, en.mandateDetails, en.undeliveredInputs, en.subscribedThreads])
  expect(peers()).toEqual([
    { title: '修复登录回归', state: en['stage.working'], tags: ['web · Change', 'Primary ticket'], link: '修复登录回归' },
    { title: '核对协议字段', state: en['stage.review'], tags: ['proto · Reference only'], link: undefined },
    { title: '更新接口文档', state: en['outcome.merged'], tags: ['docs · Change'], link: '更新接口文档' },
  ])
  await click(en.identifiers)
  expect(identifiers()).toEqual([['Ticket id', 't2'], ['Repository', 'proto · Reference only'],
    ['Requirement group', 'fix-login-abc123 · g-login'], ['Ticket directory root', '/w/t1']])
})

it('keeps a single-repository Ticket free of repository and group metadata on its row and page', async () => {
  await mount()
  await click(zh['tab.execution'])
  expect(all('.dt-list .dt-ticket .dt-tag')).toEqual([])
  await click('修复回归')
  expect(document.querySelector('.dt-group-peer')).toBeNull()
  expect(all('.dt-section-title').map(title => title.querySelector('.dt-section-name')?.textContent))
    .toEqual([zh.mandateDetails, zh.undeliveredInputs, zh.subscribedThreads])
  await click(zh.identifiers)
  expect(all('.dt-disclosure .dt-kv > div').map(row => row.querySelector('dt')?.textContent))
    .toEqual([zh.ticketId, zh.executionDirectory])
})

it('reports a missing Ticket instead of rendering an empty page', async () => {
  at({ page: 'execution', id: 'missing' })
  await mount()
  expect(document.querySelector('.dt-hint')?.textContent).toBe(zh.ticketNotFound)
})

it('links a question to its Channel, folds consecutive automated messages among Inputs, and shows field explanations in a hover tooltip',
  async () => {
  const ci = (id: string, at: string, failed: number) => ({ id, kind: 'trigger' as const, triggerId: `c${id}`, at, delivered: true,
    trigger: { id: `c${id}`, actor: { source: 'github', id: '' }, human: false,
      preview: `CI of PR #42 at abc1234: 10 checks, ${failed} failed, 0 running.`, thread: 'github:42' } })
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'answer', attention: { id: 'q1', question: '需要确认按钮颜色' }, inputs: [ci('i3',
    '2026-09-22T00:06:00Z', 1), ci('i2', '2026-09-22T00:05:00Z', 0)] }
  await mount()
  await click(all('.dt-open').find(button => button.textContent === '修复回归')!)
  expect(all('.dt-banner a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['去飞书回答',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_1']])
  await click('已送达的输入 · 2')
  expect(all('.dt-disclosure-body .dt-row-title').map(title => title.textContent)).toEqual(['自动通知：CI of PR #42 at abc1234: 10 checks, 1 failed, 0 running.'])
  await click('同一发送者之前还有 1 条自动消息')
  expect(text()).toContain('CI of PR #42 at abc1234: 10 checks, 0 failed, 0 running.')
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(text()).not.toContain('到期后记为未完成')
  const tip = field(zh.evalTimeout).closest('.dt-field')!.querySelector<HTMLElement>('.dt-info')!
  await act(async () => { tip.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('到期后记为未完成')
  expect(tip.closest('.dt-field')!.textContent).not.toContain('到期后记为未完成')
  await act(async () => { tip.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
  expect(document.querySelector('[role="tooltip"]')).toBeNull()
})

it('offers a Ticket awaiting review its review place and Session in the page head', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'review', threads: [threadSummary(),
    { ...threadSummary({ key: 'github:42', source: 'github', title: '#42 Fix login' }), url: 'https://github.com/acme/widgets/pull/42' }] }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh['stage.review'])
  expect(all('.dt-page-head a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['打开 GitHub 原文',
    'https://github.com/acme/widgets/pull/42']])
})

it('keeps what a person types in the Execution settings, converting it once on save', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const blocked = () => field<HTMLInputElement>(zh.blockedCommands), root = () => field<HTMLInputElement>(zh.executionDirectory),
    workers = () => field<HTMLInputElement>(zh.maxWorkers)
  // A separator typed before the next command, a space inside a path and a cleared number stay as typed.
  await type(blocked(), 'gh-personal ')
  expect(blocked().value).toBe('gh-personal ')
  await type(blocked(), 'gh-personal, gh-other')
  await type(root(), '/srv/my work ')
  expect(root().value).toBe('/srv/my work ')
  await type(workers(), '')
  expect(workers().value).toBe('')
  await type(workers(), '2')
  await click(zh.save)
  expect(server.requests.find(request => request.path === 'settings/executor')?.body).toMatchObject({ value: { blockedCommands: ['gh-personal', 'gh-other'], directory: '/srv/my work ', maxWorkers: 2 } })
  expect(server.settings.executor).toMatchObject({ blockedCommands: ['gh-personal', 'gh-other'], directory: '/srv/my work', maxWorkers: 2 })
})

it('says why an Input was not delivered on its Ticket\'s page, in either language', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'delivery', deliveryError: 'feishu: message recalled' }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh['stage.delivery'])
  expect(document.querySelector('.dt-banner.dt-danger')?.textContent).toBe(`${zh.deliveryFailedPrefix}feishu: message recalled`)
  expect(text()).toContain(zh.inputRetryHint)
  expect(text()).not.toContain(zh.inputWaitingHint)
  expect(document.querySelector('.dt-status-line')?.textContent).toMatch(/9月\d+日/)
  await remount(en)
  expect(document.querySelector('.dt-status-line')?.textContent).toMatch(/Sep \d+/)
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(en['stage.delivery'])
  expect(document.querySelector('.dt-banner.dt-danger')?.textContent).toBe(`${en.deliveryFailedPrefix}feishu: message recalled`)
  expect(text()).toContain(en.inputRetryHint)
})

it('tells a Ticket or Thread that does not exist from a dsh-superagent that is not answering', async () => {
  at({ page: 'execution', id: 't9' })
  await mount()
  expect(text()).toContain(zh.ticketNotFound)
  // While dsh-superagent restarts, DSH's web server answers every route with an empty 404.
  at({ page: 'execution', id: 't1' })
  server.down = true
  await remount()
  expect(text()).not.toContain(zh.ticketNotFound)
  expect(text()).toContain(zh.hostNotRunning)
  at({ page: 'trigger', id: 'feishu:oc_1:om_root' })
  await remount()
  expect(text()).not.toContain(zh.threadNotFound)
  expect(text()).toContain(zh.hostNotRunning)
})

it('gives a Ticket a bot\'s message started its basis, marks a Thread it follows for context, and an Input it handed back', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, mandate: { ...t1.mandate, strength: 'inferred', basis: { via: 'bot', sender: '评审机器人',
    observation: { mode: 'auto' } } },
  basis: { facts: [{ name: 'sender', value: '评审机器人' }, { name: 'bot' }, { name: 'mode', value: 'auto' }], legacy: false },
  threads: [threadSummary(), { ...threadSummary({ key: 'github:7', title: '#7 相关 Issue' }), context: true }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: true, trigger: { id: 'e2',
    actor: { source: 'feishu', id: MEMBER, name: { zh: 'Alice', en: 'Alice' } }, human: true, preview: '顺便加一个页面',
    thread: 'feishu:oc_1:om_root', handback: { reason: 'Asks for a new page', at: '2026-09-22T00:05:00Z' } } }] }
  at({ page: 'execution', id: 't1' })
  await mount()
  const facts = () => all('.dt-kv > div').map(row => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent])
  expect(facts()).toEqual(expect.arrayContaining([[zh['basis.sender'], '评审机器人'], [zh['basis.bot'], zh.yes], [zh['basis.mode'], zh['mode.auto']]]))
  expect(all('.dt-list .dt-ticket').map(row => row.querySelector('.dt-tag')?.textContent)).toEqual([undefined, zh.contextOnly])
  await click(zh.deliveredInputs.replace('{count}', '1'))
  expect(text()).toContain('已交回评估：Asks for a new page')
  await remount(en)
  expect(facts()).toEqual(expect.arrayContaining([[en['basis.bot'], en.yes]]))
  expect(all('.dt-list .dt-ticket').map(row => row.querySelector('.dt-tag')?.textContent)).toEqual([undefined, en.contextOnly])
  await click(en.deliveredInputs.replace('{count}', '1'))
  expect(text()).toContain('Handed back for an Eval: Asks for a new page')
})

it('words an ended Ticket by its outcome, on its row and its page, with a person\'s reason after it', async () => {
  const fields = { id: 't3', title: '已合并的工单', state: 'ended' as const, actions: { retry: false, stop: false },
    ended: { at: '2026-09-21T00:00:00Z', by: 'executor' as const, outcome: 'merged' as const } }
  server.tickets.ended = [ticketSummary(fields, { stage: 'ended' }), ...server.tickets.ended]
  server.ticketDetails.t3 = { ...server.ticketDetails.t1!, ...fields, stage: 'ended' }
  await mount()
  await click(zh['tab.execution'])
  await click(zh['ticket.ended'])
  expect(all('.dt-ticket-stage').map(stage => stage.textContent)).toEqual([zh['outcome.merged'], zh['outcome.stopped']])
  await click('已合并的工单')
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh['outcome.merged'])
  expect(text()).toContain(zh['outcome.merged'])
  expect(text()).not.toContain('执行器结束')
  server.ticketDetails.t3 = { ...server.ticketDetails.t3, ended: { at: '2026-09-21T00:00:00Z', by: 'human', outcome: 'stopped',
    reason: '不需要了' } }
  await remount(en)
  expect(all('.dt-hint').map(hint => hint.textContent).find(line => line?.includes(en['outcome.stopped']))).toMatch(/Stopped by a person: 不需要了$/)
})

it('sends one stop for a double click on Confirm', async () => {
  at({ page: 'execution', id: 't1' })
  await mount()
  await click(zh.stop)
  const confirm = find(zh.confirm)
  await act(async () => { confirm.click(); confirm.click() })
  expect(server.requests.filter(request => request.path === 'tickets/t1/stop')).toHaveLength(1)
})

it('lists the Ticket directories that need a person under Workspaces, and forces a cleanup after a confirmation that names the lost changes', async () => {
  server.workspaces = [workspace(),
    workspace({ name: 'fix-copy-t2', directory: '/w/fix-copy-t2', state: 'skipped', reason: 'changed',
      facts: { kind: 'worktree', branch: 'agent/fix-copy-t2', changed: ['src/app.ts'], changedCount: 1, unpushed: 2, bytes: 1536 * 1024 ** 2, at: '2026-09-23T00:00:00Z' },
      ticket: { id: 't2', title: '修文案', state: 'ended', stage: 'ended', ended: { at: '2026-09-10T00:00:00Z', by: 'executor', outcome: 'completed' }, sessionId: 'worker-t2' } }),
    workspace({ name: 'stray', directory: '/w/stray', state: 'orphan', ticket: undefined, facts: { kind: 'plain', changed: [], changedCount: 0, at: '2026-09-23T00:00:00Z' } })]
  await mount()
  await click(zh['tab.execution'])
  await click(zh.workspacesView)
  expect(server.requests.some(request => request.path === 'workspaces?filter=attention')).toBe(true)
  // Needs attention: the skipped and the orphaned directory, not the due one.
  expect(all('.dt-workspace .dt-row-title .dt-mono').map(item => item.textContent)).toEqual(['fix-copy-t2', 'stray'])
  expect(text()).toContain(zh['workspaceReason.changed'])
  expect(text()).toContain('1.5 GB')
  expect(text()).toContain(zh.workspaceOrphanHint)
  // A directory a plain cleanup would refuse offers only the forced one.
  const copy = all('.dt-workspace')[0]!
  expect([...copy.querySelectorAll('button')].map(button => button.textContent)).not.toContain(zh.workspaceCleanNow)
  await click(find(zh.workspaceForce, '.dt-workspace button'))
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('src/app.ts')
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'workspaces/fix-copy-t2/clean')).toMatchObject({ method: 'POST', body: { force: true } })
  await click(all('.dt-pill').find(pill => pill.textContent?.startsWith(zh['workspaceFilter.all']))!)
  expect(server.requests.some(request => request.path === 'workspaces?filter=all')).toBe(true)
  expect(text()).toContain(zh['workspaceState.cleaned'])
  await click(zh.workspaceScan)
  expect(server.requests.some(request => request.path === 'workspaces/scan' && request.method === 'POST')).toBe(true)
})

it('saves the cleanup command and the retention days with the Execution settings, inserting a variable into the command edited last', async () => {
  await mount()
  await click(zh['tab.settings'])
  await click(find(zh['promptPart.runtime/work'], '.dt-settings-link'))
  const cleanup = field<HTMLTextAreaElement>(zh.cleanupCommand)
  await type(cleanup, 'git -C /srv/widgets worktree remove --force ')
  await act(async () => { cleanup.focus() })
  cleanup.setSelectionRange(cleanup.value.length, cleanup.value.length)
  await click(all('.dt-disclosure button, .dt-disclosure [role="button"], button').find(item => item.textContent?.startsWith(zh.environmentVariables))!)
  await click(find('DSH_SUPERAGENT_DIR', '.dt-disclosure-body button'))
  await type(field<HTMLInputElement>(zh.retentionDays), '14')
  await click(zh.save)
  expect(server.settings.executor).toMatchObject({ cleanup: 'git -C /srv/widgets worktree remove --force "$DSH_SUPERAGENT_DIR"',
    retentionDays: 14, prepare: '' })
})

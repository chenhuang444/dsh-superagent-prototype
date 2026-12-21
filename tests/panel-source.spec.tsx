// @vitest-environment jsdom
// The Source status and settings.
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { gerritKind } from '../src/sources/gerrit.ts'
import { meegoKind } from '../src/sources/meego.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, at } from './fixtures/panel.tsx'
import { server, problemOf, droppedReply, useGitlabSource, useGerritSource, useMeegoSource } from './fixtures/panel-server.ts'

usePanel()
it('shows each Source\'s state on the Source status and opens its settings from a setup problem', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(document.querySelector('.dt-status-title')?.textContent).toBe(zh.statusTitle)
  expect(all('.dt-form > .dt-list > .dt-row .dt-row-name').map(title => title.textContent)).toEqual(['飞书', 'GitHub'])
  expect(all('.dt-form > .dt-list > .dt-row')[0]!.querySelector('.dt-row-meta')?.textContent).toBe('24 小时到达 12被过滤 2最近 ' + document.querySelector('.dt-row-meta time, .dt-row-meta .dt-lv:last-child .dt-lv-value')?.textContent)
  expect(text()).toContain(zh['sourceState.error'])
  expect(text()).toContain('socket closed')
  expect(all('.dt-card')).toHaveLength(0)
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset') }
  await remount()
  await click(zh['tab.source'])
  await click(zh.sourceOpenSettings)
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.source'])
  expect(all('.dt-card')[1]!.textContent).toContain('部署检查未通过：没有设置智能体的 GitHub CLI。')
})

it('folds more than six chats into a line of their names', async () => {
  const chats = Array.from({ length: 7 }, (_, n) => ({ chatId: n ? `oc_c${n}` : 'oc_team', listen: 'all' as const }))
  server.settings.sources.feishu = { ...server.settings.sources.feishu!, config: { ...server.settings.sources.feishu!.config, chats } }
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const summary = all('.dt-card')[0]!.querySelector('.dt-rows-summary')!
  expect(summary.textContent).toBe(['团队群', 'oc_c1', 'oc_c2', 'oc_c3', 'oc_c4', 'oc_c5', 'oc_c6'].join('、'))
})

it('rereads the chats the bot has joined on request and says which are new, keeping unsaved edits', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const feishu = () => all('.dt-card')[0]!
  const button = () => [...feishu().querySelectorAll('button')].find(item => item.textContent === '刷新群列表')!
  await click([...feishu().querySelectorAll('button')].find(item => item.textContent === '添加')!)
  server.joining = { oc_new: '新群' }
  await click(button())
  expect(server.requests.find(request => request.path === 'sources/feishu/labels')).toMatchObject({ method: 'POST' })
  expect(document.querySelector('.dt-toast')?.textContent).toBe('列表已更新，新增：新群')
  // The row being added stays, and now offers the new chat.
  const pick = feishu().querySelectorAll('.dt-rows-item')[1]!.querySelector<HTMLSelectElement>('select[aria-label="选择机器人已加入的群"]')!
  expect([...pick.options].map(option => option.textContent)).toEqual(['选择机器人已加入的群', '另一个群', '新群'])
  await click(button())
  expect([...document.querySelectorAll('.dt-toast')].at(-1)?.textContent).toBe(zh.labelsCurrent)
  server.joinError = 'lark-cli: token expired'
  await click(button())
  expect([...document.querySelectorAll('.dt-toast')].at(-1)?.textContent).toBe('读取失败，列表保持不变：lark-cli: token expired')
  expect(button().disabled).toBe(false)
  // Only a field whose key column offers a refresh shows the button.
  expect([...all('.dt-card')[1]!.querySelectorAll('button')].some(item => item.textContent === '刷新群列表')).toBe(false)
})

it('renders each Source\'s settings from its kind\'s fields and saves one Source against its own revision', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const cards = all('.dt-card')
  expect(cards.map(card => card.querySelector('.dt-row-title')?.firstChild?.textContent)).toEqual(['飞书', 'GitHub'])
  const feishu = cards[0]!
  expect(feishu.textContent).toContain('接收的群')
  // Chats the bot joins can receive every message too, not only mentions.
  const otherChats = feishu.querySelector('[aria-label="其他群"]')!
  const otherChatTabs = [...otherChats.querySelectorAll<HTMLElement>('[role="tab"]')]
  expect(otherChatTabs.map(item => item.textContent)).toEqual(['不接收', '仅 @', '全部消息'])
  await click(otherChatTabs.find(item => item.textContent === '全部消息')!)
  await click([...feishu.querySelectorAll('button')].find(button => button.textContent === '添加')!)
  const rows = feishu.querySelectorAll('.dt-rows-item')
  // A saved chat shows its name; a row being added picks from the joined chats not yet configured.
  expect(rows[0]!.querySelector('.dt-row-label')?.textContent).toBe('团队群')
  expect(rows[0]!.querySelector('select[aria-label="选择机器人已加入的群"]')).toBeNull()
  const pick = rows[1]!.querySelector<HTMLSelectElement>('select[aria-label="选择机器人已加入的群"]')!
  expect([...pick.options].map(option => option.textContent)).toEqual(['选择机器人已加入的群', '另一个群'])
  await type(pick, 'oc_other')
  await type(rows[1]!.querySelector('select[aria-label="接收"]')!, 'all')
  await click('接收私聊')
  await act(async () => { feishu.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.requests.find(request => request.path === 'settings/source:feishu')).toMatchObject({ method: 'PUT', body: { revision: 0,
    value: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }, { chatId: 'oc_other', listen: 'all' }],
      directMessages: false } } } })
  expect(server.settings.sources.feishu!.config).toMatchObject({ directMessages: false, otherChats: 'all' })
  const github = all('.dt-card')[1]!
  await click('运行来源：GitHub')
  server.revisions['source:github'] = 5
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  // Another save changed nothing this draft changed, so the draft moves onto the newer revision and saves from there.
  expect(github.querySelector('.dt-savebar')?.textContent).toContain('设置已在别处修改，你的修改已合并到最新版本')
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.github).toMatchObject({ enabled: false })
  expect(server.revisions['source:github']).toBe(6)
})

it('edits the GitLab Source\'s companion repositories as labeled cards and saves them', async () => {
  useGitlabSource({ repos: [{ id: 'web', project: 'acme/web', description: '前端 web 应用' }] })
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = () => document.getElementById('dt-source-gitlab')!
  expect(card().textContent).toContain('其他仓库（companion）')
  // New settings receive comments across the project by default; the other receive switches start off.
  const receive = (label: string) => [...card().querySelectorAll('.dt-switch-row')]
    .find(row => row.textContent?.startsWith(label))!.querySelector<HTMLElement>('[role="switch"]')!
  expect(receive('接收项目里的评论').getAttribute('aria-checked')).toBe('true')
  expect(receive('接收项目里的新 Issue').getAttribute('aria-checked')).toBe('false')
  expect(receive('接收项目里的新 MR').getAttribute('aria-checked')).toBe('false')
  // The field's overview stays visible above the cards instead of sitting behind an info icon.
  expect(card().textContent).toContain('每个仓库会得到自己的工单、执行目录、worker 和 MR')
  const cards = () => [...card().querySelectorAll('.dt-repo-card')]
  /** The control of the labeled field in one repository card. */
  const control = (row: Element, label: string) => {
    const target = [...row.querySelectorAll('label')].find(item => item.textContent === label) as HTMLLabelElement | undefined
    if (!target?.htmlFor) throw new Error(`No field ${label}`)
    return document.getElementById(target.htmlFor) as HTMLInputElement | HTMLTextAreaElement
  }
  expect(cards()).toHaveLength(1)
  const first = cards()[0]!
  expect(first.querySelector('.dt-repo-title')?.textContent).toBe('仓库 1')
  // Every field has a visible label; the optional marker sits beside the label, and each field explains itself.
  expect([...first.querySelectorAll('.dt-repo-label')].map(label => label.textContent))
    .toEqual(['仓库 id', '项目', '说明', '准备命令', '清理命令'])
  expect([...first.querySelectorAll('.dt-repo-optional')].map(item => item.textContent)).toEqual(['可选', '可选', '可选'])
  expect([...first.querySelectorAll('.dt-repo-hint')].map(item => item.textContent)).toEqual([
    expect.stringContaining('保存后不可修改'), expect.stringContaining('不能与主项目或其他仓库重复'),
    expect.stringContaining('帮助评估判断请求涉及哪些仓库'), expect.stringContaining('留空则使用 Execution 里的全局 prepare'),
    expect.stringContaining('留空则使用 Execution 里的全局 cleanup')])
  // The saved repository id is read-only; the other fields show their full values, with commands as wrapping textareas.
  expect(control(first, '仓库 id')).toHaveProperty('readOnly', true)
  expect(control(first, '仓库 id').value).toBe('web')
  expect(control(first, '项目').value).toBe('acme/web')
  expect(control(first, '说明')).toHaveProperty('tagName', 'TEXTAREA')
  expect(control(first, '说明').value).toBe('前端 web 应用')
  expect(control(first, '准备命令')).toHaveProperty('tagName', 'TEXTAREA')
  expect(control(first, '清理命令')).toHaveProperty('tagName', 'TEXTAREA')
  // Description and both commands use the full card width; id and project share a row.
  expect([...first.querySelectorAll('.dt-repo-field-wide .dt-repo-label')].map(label => label.textContent))
    .toEqual(['说明', '准备命令', '清理命令'])
  // Adding a repository opens a blank card with an editable id; a long prepare command is kept whole in its textarea.
  await click([...card().querySelectorAll('button')].find(button => button.textContent === '添加仓库')!)
  expect(cards()).toHaveLength(2)
  const added = cards()[1]!
  expect(added.querySelector('.dt-repo-title')?.textContent).toBe('仓库 2')
  expect(control(added, '仓库 id')).toHaveProperty('readOnly', false)
  const prepare = 'git -C /srv/proto worktree add "$DSH_SUPERAGENT_DIR" -b "agent/$DSH_SUPERAGENT_NAME"'
  await type(control(added, '仓库 id') as HTMLInputElement, 'proto')
  await type(control(added, '项目') as HTMLInputElement, 'acme/proto')
  await type(control(added, '说明') as HTMLTextAreaElement, '协议定义')
  await type(control(added, '准备命令') as HTMLTextAreaElement, prepare)
  expect(control(added, '准备命令').value).toBe(prepare)
  await act(async () => { card().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  const saved = server.requests.find(request => request.path === 'settings/source:gitlab')
  expect(saved?.method).toBe('PUT')
  expect((saved?.body as { value: { enabled: boolean; config: { repos: unknown[] } } }).value.config.repos).toEqual([
    { id: 'web', project: 'acme/web', description: '前端 web 应用' },
    { id: 'proto', project: 'acme/proto', description: '协议定义', prepare, cleanup: '' },
  ])
  expect(server.settings.sources.gitlab!.config).toMatchObject({ repos: [{ id: 'web' }, { id: 'proto', project: 'acme/proto' }] })
})

it('edits an additional GitLab server and its repositories, and saves them with the Source', async () => {
  useGitlabSource({
    servers: [{ id: 'legacy', url: 'https://gitlab.legacy.example.com', project: 'legacy/app', description: '老应用', cli: 'glab-legacy',
      trigger: 'agent', prepare: 'prepare-legacy' }],
    extraRepos: [{ id: 'legacy-web', connection: 'legacy', project: 'legacy/web', description: '老前端' }],
  })
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = () => document.getElementById('dt-source-gitlab')!
  expect(card().textContent).toContain('其他 GitLab 服务器')
  expect(card().textContent).toContain('其他服务器的仓库')
  const rows = () => [...card().querySelectorAll('.dt-repo-card')]
  const control = (row: Element, label: string) => {
    const target = [...row.querySelectorAll('label')].find(item => item.textContent === label) as HTMLLabelElement | undefined
    if (!target?.htmlFor) throw new Error(`No field ${label}`)
    return document.getElementById(target.htmlFor) as HTMLInputElement | HTMLTextAreaElement
  }
  const serverCard = () => rows().find(row => row.querySelector('.dt-repo-title')?.textContent === 'GitLab 服务器 1')!
  const repoCard = () => rows().find(row => row.querySelector('.dt-repo-title')?.textContent === '仓库 1')!
  expect([...serverCard().querySelectorAll('.dt-repo-label')].map(label => label.textContent))
    .toEqual(['服务器 id', '服务器地址', '主项目', '说明', '智能体的 glab', '账号身份', '执行器的 glab', '触发词', '准备命令', '清理命令'])
  expect(control(serverCard(), '服务器 id')).toHaveProperty('readOnly', true)
  expect(control(serverCard(), '服务器 id').value).toBe('legacy')
  expect(control(serverCard(), '服务器地址').value).toBe('https://gitlab.legacy.example.com')
  expect(control(serverCard(), '主项目').value).toBe('legacy/app')
  expect(control(serverCard(), '说明').value).toBe('老应用')
  expect(control(serverCard(), '智能体的 glab').value).toBe('glab-legacy')
  expect(control(serverCard(), '准备命令').value).toBe('prepare-legacy')
  expect(repoCard().textContent).toContain('所属服务器')
  expect(control(repoCard(), '仓库 id').value).toBe('legacy-web')
  expect(control(repoCard(), '所属服务器').value).toBe('legacy')
  expect(control(repoCard(), '项目').value).toBe('legacy/web')
  expect(control(repoCard(), '说明').value).toBe('老前端')
  // Change the server's trigger; the server and its repositories are saved with their Source block.
  await type(control(serverCard(), '触发词') as HTMLInputElement, 'legacybot')
  await act(async () => { card().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  const saved = server.requests.find(request => request.path === 'settings/source:gitlab')
  expect(saved?.method).toBe('PUT')
  expect((saved?.body as { value: { config: { servers: { trigger: string }[]; extraRepos: { id: string; connection: string }[] } } }).value.config.servers[0])
    .toMatchObject({ id: 'legacy', trigger: 'legacybot' })
  expect((saved?.body as { value: { config: { extraRepos: { id: string; connection: string }[] } } }).value.config.extraRepos)
    .toEqual([expect.objectContaining({ id: 'legacy-web', connection: 'legacy' })])
})

it('renders the Gerrit Source\'s fields and identity choices from its kind', async () => {
  useGerritSource()
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = () => document.getElementById('dt-source-gerrit')!
  expect(card().querySelector('.dt-card-title')?.textContent).toBe('Gerrit')
  // Text and select fields show the labels their kind declares; switches are switch rows, the companion repositories stay a rows field, and the advanced tunables fold away.
  const fields = gerritKind.fields.filter(field => field.type !== 'rows' && field.type !== 'switch' && !field.advanced)
  expect([...card().querySelectorAll('label')].map(label => label.textContent)).toEqual(fields.map(field => field.label.zh))
  const switches = gerritKind.fields.filter(field => field.type === 'switch' && !field.advanced)
  expect([...card().querySelectorAll('.dt-switch-row')].map(row => row.textContent)).toEqual(switches.map(field => field.label.zh))
  const fieldOf = (key: string) => gerritKind.fields.find(field => field.key === key)!
  expect(card().textContent).toContain(fieldOf('repos').label.zh)
  expect(card().textContent).not.toContain(fieldOf('pollSeconds').label.zh)
  // The credential field holds the saved path, not a fact; the identity control offers both Gerrit identities, the default selected.
  const control = (key: string) => {
    const label = [...card().querySelectorAll('label')].find(item => item.textContent === fieldOf(key).label.zh) as HTMLLabelElement
    return document.getElementById(label.htmlFor)
  }
  expect(control('credential')).toHaveProperty('value', '/tmp/gerrit.netrc')
  const identity = fieldOf('identity')
  if (identity.type !== 'select') throw new Error('The Gerrit identity field must select one of its identities')
  expect([...card().querySelectorAll('[role="tab"]')].map(item => [item.textContent, item.getAttribute('aria-selected')]))
    .toEqual(identity.options.map(option => [option.label.zh, String(option.value === 'dedicated')]))
  // The saved trigger default shows in its text field.
  expect(control('trigger')).toHaveProperty('value', 'agent')
  // The receive switch starts on (the default) and saves its new value with the Source.
  const receive = card().querySelector<HTMLElement>('.dt-switch-row [role="switch"]')!
  expect(receive.getAttribute('aria-checked')).toBe('true')
  await click(receive)
  await act(async () => { card().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.gerrit!.config).toMatchObject({ observeComments: false })
  await click([...card().querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  expect(card().textContent).toContain(fieldOf('pollSeconds').label.zh)
})


it('lays out the Feishu other-chats choices across the field width', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const card = () => document.getElementById('dt-source-feishu')!
  const label = [...card().querySelectorAll('label')].find(item => item.textContent === '其他群')!
  const control = label.closest('.dt-field')!.querySelector('.dt-field-segmented-wide')!
  expect(control).not.toBeNull()
  expect([...control.querySelectorAll('[role="tab"]')].map(item => [item.textContent, item.getAttribute('aria-selected')]))
    .toEqual([['不接收', 'false'], ['仅 @', 'true'], ['全部消息', 'false']])
})


it('lays out the Feishu Project comment notification choices across the field width', async () => {
  useMeegoSource()
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = () => document.getElementById('dt-source-meego')!
  expect(card().querySelector('.dt-card-title')?.textContent).toBe('飞书项目')
  const notify = meegoKind.fields.find(field => field.key === 'notify')!
  expect(notify).toMatchObject({ type: 'select', wide: true })
  if (notify.type !== 'select') throw new Error('The notify field must select how comments notify the operator')
  const label = [...card().querySelectorAll('label')].find(item => item.textContent === notify.label.zh)!
  const control = label.closest('.dt-field')!.querySelector('.dt-field-segmented-wide')!
  expect(control).not.toBeNull()
  expect([...control.querySelectorAll('[role="tab"]')].map(item => [item.textContent, item.getAttribute('aria-selected')]))
    .toEqual(notify.options.map(option => [option.label.zh, String(option.value === 'replies')]))
})


it('shows the account each CLI signs in as, and keeps a saved CLI on screen while dsh-superagent restarts', async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  const github = all('.dt-card')[1]!
  expect(github.textContent).toContain('当前账号 @agent-bot')
  const labels = () => [...github.querySelectorAll('label')].map(label => label.textContent)
  expect(labels()).toEqual(['监听的仓库', '智能体的 GitHub CLI'])
  expect(field<HTMLInputElement>('监听的仓库').value).toBe('acme/widgets')
  // A fact describes the saved value, so an edited CLI shows none until it is saved.
  await type(field<HTMLInputElement>('智能体的 GitHub CLI'), 'gh-other')
  expect(github.textContent).not.toContain('当前账号 @agent-bot')
  await click(zh.discard)
  expect(github.textContent).toContain('当前账号 @agent-bot')
  await click([...github.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  expect(labels()).toEqual(['监听的仓库', '智能体的 GitHub CLI', '轮询间隔 / 秒', '连续失败几次后报告异常'])
  expect(all('.dt-card')[0]!.textContent).toContain('当前机器人 Widgets Bot')
  await type(field<HTMLInputElement>('智能体的 GitHub CLI'), '/opt/bin/gh-agent')
  expect(github.textContent).toContain('保存会重启 dsh-superagent：2 个进行中的派工会中断，并带恢复说明重新开始。')
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.github!.config).toMatchObject({ cli: '/opt/bin/gh-agent' })
  expect(text()).toContain(zh.savedRestarting)
  // The saved value stays, and the card's fields are disabled, until the saved revision returns with the restarted dsh-superagent.
  expect(field<HTMLInputElement>('智能体的 GitHub CLI').value).toBe('/opt/bin/gh-agent')
  expect(field('智能体的 GitHub CLI').matches(':disabled')).toBe(true)
  expect(sessionStorage.getItem('dsh-superagent/draft/master/source:github')).toBeNull()
})

it('points a setup problem at the settings that fix it', async () => {
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  // jsdom has no scrolling; mock scrollIntoView to record which card the link brings into view.
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  await mount()
  expect(text()).toContain(zh.problemSetup)
  expect(text()).toContain(zh['setup.agentCliUnset'])
  // Nothing runs while setup waits, so the Executor says so instead of counting.
  expect(text()).toContain(zh.executorWaitingSetup)
  expect(all('.dt-stat').map(stat => stat.textContent)).not.toContain('执行中2 / 3')
  expect(text()).toContain('在设置 › 来源的 GitHub 卡片修正后保存，会重新检查')
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.source'])
  expect(all('.dt-card')[1]!.textContent).toContain('部署检查未通过：没有设置智能体的 GitHub CLI。')
  expect(scroll.mock.contexts).toContain(all('.dt-card')[1])
  delete (Element.prototype as Partial<Element>).scrollIntoView
  await click(find(zh['settingsGroup.deployment'], '.dt-settings-link'))
  expect(text()).toContain('部署检查未通过：没有设置智能体的 GitHub CLI。')
  // After a fix outside dsh-superagent, a check runs setup again.
  await click(zh.setupCheck)
  expect(server.requests.filter(request => request.path === 'setup/check')).toEqual([{ path: 'setup/check', method: 'POST' }])
  expect(text()).toContain(zh.setupChecking)
  server.setup = { ...server.setup, problem: problemOf('gitTooOld') }
  await remount()
  await click(zh['tab.overview'])
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.deployment'])
  expect(text()).toContain('部署检查未通过：git 没有读取 dsh-superagent 为 github.com 写的凭据配置')
})

it('shows a Gerrit setup problem on its Source card, and words its fix and where it is made', async () => {
  useGerritSource()
  server.setup = { ...server.setup, problem: problemOf('gerritProjectUnreadable', { account: 'service-bot', project: 'infra/widgets' }) }
  // jsdom has no scrolling; mock scrollIntoView to record which card the link brings into view.
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  await mount()
  expect(text()).toContain(zh.problemSetup)
  const detail = '@service-bot 读不到 Gerrit 项目 infra/widgets。'
  expect(text()).toContain(detail)
  expect(text()).toContain(zh['problemSetupFix.gerrit'])
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  const card = document.getElementById('dt-source-gerrit')!
  expect(card.textContent).toContain(zh.setupProblem.replace('{detail}', detail))
  expect(scroll.mock.contexts).toContain(card)
  delete (Element.prototype as Partial<Element>).scrollIntoView
})

it('shows a failed Feishu bot check as a problem of the Feishu Source only, with a check after a fix outside dsh-superagent', async () => {
  server.setup = { ...server.setup, feishuProblem: problemOf('feishuBotNotReady', { app: 'cli_bot', status: 'missing' }),
    accounts: { ...server.setup.accounts!, feishu: null } }
  await mount()
  expect(text()).toContain(zh.problemSetupFeishu)
  expect(text()).not.toContain('飞书 来源异常')
  await click(find(zh.problemSetupFeishu, 'button, a, [role="button"]'))
  const feishu = all('.dt-card')[0]!
  expect(feishu.textContent).toContain('部署检查未通过：应用 cli_bot 的机器人身份状态是 missing；用 lark-cli 配置应用密钥。')
  // dsh-superagent runs meanwhile, so checking again asks first: the restart interrupts running Executor Sessions.
  await click([...feishu.querySelectorAll('button')].find(button => button.textContent === '重新检查')!)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('重新检查会重启 dsh-superagent：2 个进行中的派工会中断')
  expect(server.requests.some(request => request.path === 'setup/check')).toBe(false)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'setup/check')).toBe(true)
  await click(tab(zh['tab.source']))
  // The Source's state carries the problem once, not again as its health.
  expect(all('.dt-form > .dt-list > .dt-row')[0]!.textContent?.match(/cli_bot 的机器人身份状态是 missing/g)).toHaveLength(1)
})

it('leaves Feishu out of a GitHub-only deployment', async () => {
  server.setup = { ...server.setup, accounts: { ...server.setup.accounts!, feishu: null } }
  server.settings = { ...server.settings, sources: { ...server.settings.sources, feishu: { enabled: false, config: {} } } }
  at({ page: 'settings', query: { group: 'prompts' } })
  await mount()
  await click(tab(zh.promptViewFull))
  expect([...field<HTMLSelectElement>(zh.promptPreviewTarget).options].map(option => option.textContent)).toEqual(['主 Session',
    '执行器 Session', 'dsh-superagent-github'])
})

it('shows the Sources waiting for the deployment check, and the problem on the Source that fixes it, with its link', async () => {
  server.setup = { ...server.setup, problem: problemOf('repositoryUnset'), accounts: null }
  await mount()
  await click(zh['tab.source'])
  const rows = all('.dt-form > .dt-list > .dt-row')
  // The GitHub Source is where the problem is fixed, so it shows the error; Feishu waits.
  expect(rows.map(row => row.querySelector('.dt-status-text')?.textContent)).toEqual(['等待部署检查', '出错'])
  expect(text()).not.toContain('Waiting for setup')
  expect(rows[1]!.textContent).toContain('部署检查未通过：GitHub 来源没有设置监听的仓库。')
  await click(find(zh.sourceOpenSettings, '.dt-row button'))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.source'])
})

it('shows a Source\'s health in the interface language, and a diagnostic as reported', async () => {
  server.health = { github: { state: 'error', detail: '3 consecutive failed polls; last: EOF', code: 'pollFailures', values: { count: '3',
    error: 'EOF' } } }
  await mount()
  await click(zh['tab.source'])
  const github = all('.dt-form > .dt-list > .dt-row').find(row => row.querySelector('.dt-row-name')?.textContent === 'GitHub')!
  expect(github.textContent).toContain('GitHub 来源：连续 3 次轮询失败，最近一次：EOF')
  expect(github.textContent).not.toContain('consecutive')
  const feishu = all('.dt-form > .dt-list > .dt-row').find(row => row.querySelector('.dt-row-name')?.textContent === '飞书')!
  expect(feishu.querySelector('.dt-mono')?.textContent).toBe('socket closed')
})

it('names the Gerrit Source and its health in the interface language', async () => {
  useGerritSource()
  server.health = { gerrit: { state: 'error', detail: '3 consecutive failed polls; last: EOF', code: 'pollFailures', values: { count: '3',
    error: 'EOF' } } }
  await mount()
  await click(zh['tab.source'])
  const gerrit = all('.dt-form > .dt-list > .dt-row').find(row => row.querySelector('.dt-row-name')?.textContent === 'Gerrit')!
  const health = zh['healthCode.pollFailures'].replace('{count}', '3').replace('{error}', 'EOF')
  expect(gerrit.textContent).toContain(`${zh['health.gerrit']}${zh.labelSeparator}${health}`)
})

it('shows a refused Source save with the output of the tool that failed on its own line', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const feishu = all('.dt-card')[0]!
  await type(field<HTMLInputElement>('机器人的 lark-cli'), 'lark-broken')
  await act(async () => { feishu.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(feishu.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe('机器人的 lark-cli 不可用。\nlark-cli: app secret missing')
})

it('shows a setup problem on its Source card within one read of the settings, which the settings groups share', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = () => document.getElementById('dt-source-github')!
  expect(card().textContent).not.toContain(zh['setup.agentCliUnset'])
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset') }
  // The settings are read every five seconds, as the state is; the Source settings do not read the Source status.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) }); await settle()
  expect(server.requests.filter(request => request.path === 'settings')).toHaveLength(2)
  expect(server.requests.some(request => request.path === 'sources')).toBe(false)
  expect(card().textContent).toContain(zh['setup.agentCliUnset'])
})

it('lists the messages a Source did not send in the last day under it, newest first, with why and where they belong', async () => {
  // Include a drop older than 24h (m0) and one with a missing thread (m1).
  server.dropped = [droppedReply('m3', 1, 'feishu', 'channelGone', { ticket: { id: 't1', title: '修复回归' } }),
    droppedReply('m2', 3, 'feishu', 'channelIgnored'), droppedReply('m1', 4, 'feishu', 'channelGone', { thread: false }),
    droppedReply('m0', 30, 'feishu', 'channelGone'), droppedReply('g0', 2, 'github', 'channelGone')]
  await mount()
  await click(zh['tab.source'])
  const [feishu, github] = all('.dt-form > .dt-list > .dt-row')
  const disclosure = (scope: Element) =>
    [...scope.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes(zh.sourceDroppedTitle))!
  await click(disclosure(feishu!))
  const rows = [...feishu!.querySelectorAll('.dt-disclosure-body .dt-row')].map(row => [row.querySelector('.dt-row-title')?.textContent,
    row.querySelector('.dt-tag')?.textContent, row.querySelector('button')?.textContent])
  expect(rows).toEqual([['Reply m3', zh['reason.channelGone'], '修复回归'],
    ['Reply m2', zh['reason.channelIgnored'], zh['term.thread']], ['Reply m1', zh['reason.channelGone'], undefined]])
  expect(github!.textContent).toContain(`${zh.sourceDroppedTitle} 1`)
  await click(find('修复回归', '.dt-disclosure-body button'))
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
  await remount()
  await click(zh['tab.source'])
  await click(disclosure(document.body))
  // A Feishu Channel names its chat; the link opens the Thread of the message it answers, which the host found.
  await click(find(zh['term.thread'], '.dt-disclosure-body button'))
  expect(server.requests.some(request => request.path.startsWith('threads/feishu:oc_1:om_root'))).toBe(true)
  expect(text()).not.toContain(zh.threadNotFound)
})

it('takes no space for messages that were all sent', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(text()).not.toContain(zh.sourceDroppedTitle)
})

it('reads the settings again as soon as dsh-superagent answers after a save restarted it', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  await type(field<HTMLInputElement>('智能体的 GitHub CLI'), '/opt/bin/gh-agent')
  const github = all('.dt-card')[1]!
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(field('智能体的 GitHub CLI').matches(':disabled')).toBe(true)
  // dsh-superagent restarts: DSH answers with empty 404s, then it answers again.
  server.down = true
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  server.down = false
  const reads = server.requests.filter(request => request.path === 'settings').length
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  expect(server.requests.filter(request => request.path === 'settings').length).toBeGreaterThan(reads)
  expect(field('智能体的 GitHub CLI').matches(':disabled')).toBe(false)
  expect(field<HTMLInputElement>('智能体的 GitHub CLI').value).toBe('/opt/bin/gh-agent')
})

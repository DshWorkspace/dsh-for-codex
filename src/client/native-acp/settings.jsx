import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, IconApiOutlineMedium, IconPlusOutlineRegular, Input, Menu, Modal, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-settings-models/src/client/ModelsSection.module.css'
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { acpAgentPresets, acpAgentSource } from '../../shared/acp-presets.js'
import { leaveBlock } from '../web-mode.jsx'
import { AcpDefaults } from './defaults.jsx'
import { permissionLabels } from './permissions.jsx'
import { acpSourcesChanged, createAcpSettingsRequests, parseAcpArguments, parseAcpMcpServers } from './settings-state.js'

const locale = 'acp.settings'
const labels = {
  zh: {
    ...permissionLabels.zh,
    'agent-host': '使用 Grok Agent Host（关闭时使用 ACP）',
    'web-ui': '本机使用 Antigravity Web UI',
    opencode: '使用 OpenCode 原生服务（关闭时使用 ACP）',
    opencodeService: '与终端共用 OpenCode 服务和 MCP 配置。首次连接时按需启动服务，已禁用时不会自动启动。',
    webHelp: '需要支持 --hub 的 agy。本机官方界面使用 agy 的设置，以下 ACP 参数、默认值和 MCP 仅用于远程和后台。',
    title: 'ACP Agents', loading: '正在读取 ACP Agent 设置…', empty: '尚未配置 ACP Agent。', retry: '重试',
    add: '添加 Agent', adding: '正在添加…', custom: '自定义', edit: '编辑', done: '完成', cancel: '取消', remove: '移除 Agent',
    removeTitle: '移除 {name}？', removeHelp: '此操作会从当前实例移除该来源。会话仍保存在 Agent 中。',
    enabled: '启用', enableAgent: '启用 {name}', name: '显示名称', command: '启动命令', arguments: '启动参数',
    commandHelp: '输入可执行程序名称或路径。', argsHelp: '使用 JSON 字符串数组，例如 ["--acp"]。',
    grokHelp: '在 DSH Host 上安装并登录 Grok Build。命令可填写绝对路径。',
    opencodeHelp: '在 DSH Host 上安装 OpenCode 2.x 并配置模型。命令可填写绝对路径。',
    claudeHelp: '在 DSH Host 上安装 Claude Agent ACP 适配器并配置认证。命令可填写绝对路径。',
    antigravityHelp: '在 Host 上安装 Antigravity CLI（Web UI 需 1.6.0 或更新版本，ACP 需 1.5.0 或更新版本），用 agy login 登录。',
    agentDefault: '跟随 Agent', newSessionDefaults: '此浏览器中的新会话默认值', optionUnavailable: '所选默认值当前不可用',
    mcpServers: 'MCP 服务（可选）', invalidServers: '请输入包含服务名称的 JSON 数组。',
    serversHelp: '仅填写可信的 stdio、HTTP 或 SSE 服务。使用 ACP JSON 数组，Agent 只接收支持的类型。',
    replaceServers: '填写完整数组替换全部服务，留空保留原值，输入 [] 清空。已保存的配置只显示名称。',
    invalidArguments: '请输入 JSON 字符串数组。', required: '此项不能为空。',
    environment: '环境变量', envKey: '变量名', envValue: '变量值', addEnv: '添加变量', removeEnv: '移除变量',
    removeEnvKey: '移除变量 {key}', replaceEnv: '输入新值以替换，留空保留原值。', duplicateEnv: '变量名必须唯一。',
    reload: '刷新页面', changed: 'ACP 来源目录已更新。刷新页面后，新的来源目录将用于侧栏和新建会话。',
    submission: '请等待当前的提交完成。', draft: '刷新会放弃只保存在当前页面的编辑、模型选择或附件。是否继续？',
  },
  en: {
    'web-ui': 'Use Antigravity Web UI locally',
    opencode: 'Use the native OpenCode service (ACP when off)',
    opencodeService: 'Shares the OpenCode service and MCP configuration with the terminal. The service starts on first connection if needed, unless disabled.',
    webHelp: 'Requires agy with --hub. The local UI uses agy settings. ACP arguments, defaults and MCP apply to remote and background work.',
    ...permissionLabels.en,
    'agent-host': 'Use Grok Agent Host (ACP when off)',
    title: 'ACP Agents', loading: 'Reading ACP Agent settings…', empty: 'No ACP Agents are configured.', retry: 'Retry',
    add: 'Add Agent', adding: 'Adding…', custom: 'Custom', edit: 'Edit', done: 'Done', cancel: 'Cancel', remove: 'Remove Agent',
    removeTitle: 'Remove {name}?', removeHelp: 'This removes the source from this instance. Sessions remain with the Agent.',
    enabled: 'Enabled', enableAgent: 'Enable {name}', name: 'Display name', command: 'Launch command', arguments: 'Launch arguments',
    commandHelp: 'Enter an executable name or path.', argsHelp: 'Use a JSON array of strings, for example ["--acp"].',
    grokHelp: 'Install and sign in to Grok Build on the DSH host. You can enter an absolute path.',
    opencodeHelp: 'Install OpenCode 2.x and configure a model on the DSH host. You can enter an absolute path.',
    claudeHelp: 'Install and configure authentication for Claude Agent ACP on the DSH host. You can enter an absolute path.',
    antigravityHelp: 'Install Antigravity CLI on the Host (1.6.0+ for Web UI, 1.5.0+ for ACP) and sign in with agy login.',
    agentDefault: 'Agent default', newSessionDefaults: 'Defaults for new sessions in this browser', optionUnavailable: 'Selected default unavailable',
    mcpServers: 'MCP servers (optional)', invalidServers: 'Enter a JSON array of named servers.',
    serversHelp: 'Use an ACP JSON array of trusted stdio, HTTP or SSE servers. Only supported transports are sent.',
    replaceServers: 'Replace the full list, leave blank to keep it, or enter [] to clear it. Only saved names are visible.',
    invalidArguments: 'Enter a JSON array of strings.', required: 'This field is required.',
    environment: 'Environment variables', envKey: 'Variable name', envValue: 'Variable value', addEnv: 'Add variable', removeEnv: 'Remove variable',
    removeEnvKey: 'Remove variable {key}', replaceEnv: 'Enter a replacement or leave the field blank to keep the current value.', duplicateEnv: 'Each variable name must be unique.',
    reload: 'Reload page', changed: 'The ACP source list has changed. Reload to update the sidebar and new session menu.',
    submission: 'Wait for the current submission to finish.', draft: 'Reloading will discard edits, model choices, or attachments kept only in this page. Continue?',
  },
}
const requiredText = value => value.trim() || undefined
const secretInput = { type: 'password', autoComplete: 'new-password' }

function TextField({ label, hint, invalid, ...input }) {
  const id = useId()
  const description = invalid || hint
  return <div className={css.field}>
    <label className={css.fieldLabel} htmlFor={id}>{label}</label>
    <Input id={id} autoComplete="off" spellCheck={false} {...input} aria-invalid={Boolean(invalid) || undefined}
      aria-describedby={description ? `${id}-description` : undefined} />
    {description && <div id={`${id}-description`} className={invalid ? css.error : css.intro}>{description}</div>}
  </div>
}

/** 参考其他 DSH 偏好，完成编辑时发送本字段，保留未应用的输入供重试。 */
function AutoField({ value, parse = requiredText, apply, invalid, disabled, ...field }) {
  const [draft, setDraft] = useState(null)
  const [pending, setPending] = useState(false)
  const next = draft === null ? undefined : parse(draft)

  async function commit() {
    if (draft === null || pending || disabled) return
    if (draft === value) {
      setDraft(null)
      return
    }
    if (next === undefined) return
    setPending(true)
    if (await apply(next)) setDraft(null)
    setPending(false)
  }

  return <div data-codex-unsaved-edit={draft !== null && draft !== value ? '' : undefined}>
    <TextField {...field} value={draft ?? value} disabled={disabled || pending}
      invalid={draft !== null && draft !== value && next === undefined ? invalid : undefined}
      onChange={event => setDraft(event.target.value)} onBlur={() => void commit()}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.currentTarget.blur()
        }
      }} />
  </div>
}

function McpServersField({ names, t, disabled, apply, value, onChange }) {
  const label = names?.length ? t('mcpServers') + ' · ' + names.join(', ') : t('mcpServers')
  const props = { ...secretInput, label, disabled, placeholder: '[{"name":"docs","type":"http","url":"https://example.org/mcp"}]' }
  return apply
    ? <AutoField {...props} value="" parse={parseAcpMcpServers} hint={t('replaceServers')} invalid={t('invalidServers')}
        apply={servers => servers === null || apply(servers)} />
    : <TextField {...props} value={value} onChange={onChange} hint={t('serversHelp')}
        invalid={parseAcpMcpServers(value) === undefined ? t('invalidServers') : undefined} />
}

function EnvironmentPair({ entry, setEntry, invalid, disabled, t }) {
  return <>
    <TextField label={t('envKey')} value={entry.key} disabled={disabled} invalid={invalid}
      onChange={event => setEntry({ ...entry, key: event.target.value })} />
    <TextField label={t('envValue')} {...secretInput} value={entry.value} disabled={disabled}
      onChange={event => setEntry({ ...entry, value: event.target.value })} />
  </>
}

function EnvironmentEditor({ keys, apply, disabled, t }) {
  const [entry, setEntry] = useState({ key: '', value: '' })
  const [adding, setAdding] = useState(false)
  const key = entry.key.trim()
  const duplicate = keys.includes(key)

  async function add(event) {
    event.preventDefault()
    if (!key || duplicate || adding || disabled) return
    setAdding(true)
    if (await apply(Object.fromEntries([[key, entry.value]]))) setEntry({ key: '', value: '' })
    setAdding(false)
  }

  return <>
    <div className={css.editorTitle}>{t('environment')}</div>
    {keys.map(key => <div key={key} className={css.field}>
      <AutoField label={key} value="" hint={t('replaceEnv')} {...secretInput} parse={value => value}
        disabled={disabled} apply={value => apply({ [key]: value })} />
      <div><Button size="sm" aria-label={t('removeEnvKey', { key })} disabled={disabled}
        onClick={() => void apply({ [key]: null })}>{t('removeEnv')}</Button></div>
    </div>)}
    <form className={css.rows} data-codex-unsaved-edit={entry.key || entry.value ? '' : undefined} onSubmit={add}>
      <EnvironmentPair {...{ entry, setEntry, t }} disabled={disabled || adding} invalid={duplicate ? t('duplicateEnv') : undefined} />
      <div><Button type="submit" size="sm" variant="outline" disabled={!key || duplicate || disabled || adding}>
        {t('addEnv')}
      </Button></div>
    </form>
  </>
}

function AgentConnection({ kind, checked, disabled, t, onChange }) {
  const label = t(kind)
  return <>
    <div className={css.rowHead}>
      <span className={css.fieldLabel}>{label}</span>
      <Switch label={label} {...{ checked, disabled, onChange }} />
    </div>
    {kind === 'web-ui' && checked && <span className={css.fieldLabel}>{t('webHelp')}</span>}
    {kind === 'opencode' && checked && <span className={css.fieldLabel}>{t('opencodeService')}</span>}
  </>
}

function AgentRow({ agent, mutate, disabled, t }) {
  const source = acpAgentSource(agent)
  const connection = acpAgentPresets.find(row => row.id === source.brand)?.connection
  const editorId = useId()
  const [open, setOpen] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [removing, setRemoving] = useState(false)
  const update = patch => mutate({ action: 'update', id: agent.id, ...patch })

  async function toggle(enabled) {
    setToggling(true)
    await update({ enabled })
    setToggling(false)
  }

  async function remove() {
    setRemoving(true)
    if (!await mutate({ action: 'remove', id: agent.id })) setRemoving(false)
    setConfirm(false)
  }

  return <li className={css.rowCard}>
    <div className={css.rowHead}>
      <span className={css.rowName}>{agent.name}</span>
      <div className={css.rowActions}>
        <Switch label={t('enableAgent', { name: agent.name })} checked={agent.enabled} disabled={disabled || toggling}
          onChange={value => void toggle(value)} />
        <Button size="sm" variant="outline" aria-controls={editorId} aria-expanded={open}
          onClick={() => setOpen(value => !value)}>{t(open ? 'done' : 'edit')}</Button>
      </div>
    </div>
    <div id={editorId} hidden={!open}>
      <div className={css.editor}>
        <AutoField label={t('name')} value={agent.name} invalid={t('required')} disabled={disabled}
          apply={name => update({ name })} />
        <AutoField label={t('command')} value={agent.command} hint={t('commandHelp')} invalid={t('required')}
          disabled={disabled} apply={command => update({ command })} />
        {connection && <AgentConnection kind={connection} checked={agent.connection === connection} {...{ disabled, t }}
          onChange={native => void update({ connection: native ? connection : 'acp' })} />}
        {(!source.connection || source.connection === 'web-ui') && <AutoField label={t('arguments')} value={JSON.stringify(agent.args)} parse={parseAcpArguments} hint={t('argsHelp')}
          invalid={t('invalidArguments')} disabled={disabled} apply={args => update({ args })} />}
        <AcpDefaults agent={agent} t={t} />
        {source.connection !== 'opencode' && <McpServersField names={agent.mcpServerNames} apply={mcpServers => update({ mcpServers })} {...{ disabled, t }} />}
        <EnvironmentEditor keys={agent.envKeys} apply={env => update({ env })} {...{ disabled, t }} />
        <div><Button size="sm" className={css.dangerButton} disabled={disabled} onClick={() => setConfirm(true)}>{t('remove')}</Button></div>
      </div>
    </div>
    <Modal open={confirm} tone="warning" title={t('removeTitle', { name: agent.name })} description={t('removeHelp')}
      closeLabel={t('cancel')} onClose={() => { if (!removing) setConfirm(false) }}
      footer={<>
        <Button variant="outline" disabled={removing} onClick={() => setConfirm(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={removing || disabled} onClick={() => void remove()}>{t('remove')}</Button>
      </>} />
  </li>
}

function AddAgentMenu({ choose, disabled, t }) {
  const [open, setOpen] = useState(false)
  const items = [...acpAgentPresets.map(({ id, name }) => ({ id, label: name })), { id: 'custom', label: t('custom') }]
  return <div><Menu open={open} onClose={() => setOpen(false)} portal autoFocus items={items}
    onSelect={id => {
      setOpen(false)
      choose(id)
    }}
    anchor={<Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} disabled={disabled}
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{t('add')}</Button>} /></div>
}

function AddAgent({ preset, mutate, close, disabled, t }) {
  const [name, setName] = useState(preset?.name ?? '')
  const [command, setCommand] = useState(preset?.command ?? '')
  const [native, setNative] = useState(Boolean(preset?.connection))
  const [argsText, setArgsText] = useState(preset ? JSON.stringify(preset.args) : '')
  const [serversText, setServersText] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [env, setEnv] = useState([])
  const [nextEnvId, setNextEnvId] = useState(0)
  const [adding, setAdding] = useState(false)
  // 新增时只提交当前可见的配置。原生预设保留切回 ACP 时所需的启动参数。
  const opencode = native && preset?.connection === 'opencode'
  const args = opencode ? preset.args : parseAcpArguments(argsText)
  const mcpServers = opencode ? null : parseAcpMcpServers(serversText)
  const keys = env.map(entry => entry.key.trim())
  const unavailable = adding || disabled
  const dirty = name || command || argsText || serversText || !enabled || env.some(({ key, value }) => key || value)
  const invalid = !name.trim() || !command.trim() || !args || mcpServers === undefined
    || keys.some(key => !key) || new Set(keys).size !== keys.length

  async function add(event) {
    event.preventDefault()
    if (unavailable || invalid) return
    setAdding(true)
    const added = await mutate({ action: 'add', name: name.trim(), command: command.trim(), args, enabled, ...(native && { connection: preset.connection }),
      ...(mcpServers?.length && { mcpServers }),
      ...(env.length && { env: Object.fromEntries(env.map((entry, index) => [keys[index], entry.value])) }) })
    if (added) close()
    else setAdding(false)
  }

  return <form className={css.editor} data-codex-unsaved-edit={dirty ? '' : undefined} onSubmit={add}>
    <div className={css.editorTitle}>{t('add')}</div>
    <TextField label={t('name')} value={name} disabled={unavailable} required onChange={event => setName(event.target.value)} />
    <TextField label={t('command')} value={command} hint={t(preset?.help ?? 'commandHelp')} disabled={unavailable} required
      onChange={event => setCommand(event.target.value)} />
    {preset?.connection && <AgentConnection kind={preset.connection} checked={native} disabled={unavailable} t={t} onChange={setNative} />}
    {(!native || preset?.connection === 'web-ui') && <TextField label={t('arguments')} value={argsText} hint={t('argsHelp')} invalid={!args ? t('invalidArguments') : undefined}
      disabled={unavailable} onChange={event => setArgsText(event.target.value)} />}
    {!opencode && <McpServersField value={serversText} disabled={unavailable} t={t} onChange={event => setServersText(event.target.value)} />}
    <div className={css.rowHead}>
      <span className={css.fieldLabel}>{t('enabled')}</span>
      <Switch label={t('enabled')} checked={enabled} disabled={unavailable} onChange={setEnabled} />
    </div>
    <div className={css.editorTitle}>{t('environment')}</div>
    {env.map((entry, index) => <div className={css.rows} key={entry.id}>
      <EnvironmentPair {...{ entry, t }} disabled={unavailable}
        invalid={keys[index] && keys.indexOf(keys[index]) !== keys.lastIndexOf(keys[index]) ? t('duplicateEnv') : undefined}
        setEntry={next => setEnv(items => items.map(item => item.id === entry.id ? next : item))} />
      <div><Button size="sm" disabled={unavailable}
        onClick={() => setEnv(items => items.filter(item => item.id !== entry.id))}>{t('removeEnv')}</Button></div>
    </div>)}
    <div><Button size="sm" variant="outline" disabled={unavailable} onClick={() => {
      setEnv(items => [...items, { id: nextEnvId, key: '', value: '' }])
      setNextEnvId(id => id + 1)
    }}>{t('addEnv')}</Button></div>
    <div className={css.rowActions}>
      <Button size="sm" variant="outline" disabled={adding} onClick={close}>{t('cancel')}</Button>
      <Button type="submit" size="sm" variant="primary" disabled={invalid || unavailable}>{t(adding ? 'adding' : 'add')}</Button>
    </div>
  </form>
}

function AcpSettings({ store, requests, activeSources, checkLeave, t }) {
  const { view, loading, pending, error } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [adding, setAdding] = useState(null)
  const [blocked, setBlocked] = useState(false)
  useEffect(() => { void requests.load() }, [requests])
  const reloadNeeded = view && acpSourcesChanged(activeSources, view.agents)

  function reload() {
    const block = checkLeave()
    setBlocked(block === 'submission')
    if (block === 'submission' || (block === 'draft' && !window.confirm(t('draft')))) return
    window.location.reload()
  }

  return <div className={css.section} data-codex-pending-edit={pending ? '' : undefined}>
    <h2 className={css.title}>{t('title')}</h2>
    {reloadNeeded && <div className={css.rowHead}>
      <p role="status" className={css.notice}>{t('changed')}</p>
      <div className={css.rowActions}><Button size="sm" variant="outline" onClick={reload}>{t('reload')}</Button></div>
    </div>}
    {reloadNeeded && blocked && <p role="status" className={css.notice}>{t('submission')}</p>}
    {error && <p role="alert" className={css.error}>{error}</p>}
    {loading && <p role="status" className={css.intro}>{t('loading')}</p>}
    {!loading && !view && error && <div><Button size="sm" variant="outline" onClick={requests.load}>{t('retry')}</Button></div>}
    {view && <>
      {view.agents.length === 0 && <p className={css.intro}>{t('empty')}</p>}
      <ul className={css.rows}>
        {view.agents.map(agent => <AgentRow key={agent.id} {...{ agent, t }} mutate={requests.mutate} disabled={loading} />)}
      </ul>
      {adding ? <AddAgent preset={acpAgentPresets.find(({ id }) => id === adding)} t={t} mutate={requests.mutate}
        disabled={loading} close={() => setAdding(null)} />
        : <AddAgentMenu choose={setAdding} disabled={loading} t={t} />}
    </>}
  </div>
}

/** 在各 Web 入口注册同一设置页，由当前聚合入口传入已装配的来源。 */
export function installAcpSettings(ctx, signal, activeSources) {
  const name = 'settings.section'
  const icon = 'settings.section.icon'
  const id = 'acp-agents'
  const store = createSnapshotStore({ view: null, error: '', loading: true, pending: false })
  const requests = createAcpSettingsRequests(signal, value => store.set(value))
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  ctx.slots.inject(name, () => ctx.slots.register({ name, id, order: 82, label: () => t('title'), locale,
    inject: () => ({ store, requests, activeSources, checkLeave: () => leaveBlock(ctx) }),
  }, AcpSettings))
  ctx.slots.inject(icon, () => ctx.slots.register({ name: icon, id }, ({ size }) => <IconApiOutlineMedium size={size} />))
}

import { cloneElement, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import rows from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.module.css'
import { selectSessionScheduleFacts } from '../../../forks/dsh-schedule-for-codex/client/session-schedule-state.ts'
import { createAggregateDraftPicker, installDraftWorkspaceNavigation } from './aggregate-draft-picker.js'
import { adaptChildren } from './element-tree.js'
import { SourceMark, sourceArtwork } from './source-brand.jsx'

const newSession = 'sidebar.session.action'
const rowSource = 'sidebar.session.row.leading'
const rowHover = 'sidebar.session.row.hover'
const sessionRow = '[data-row-key^="session:"]'
const sourceMark = '[data-harness-source]'
const heroSource = 'conversation.hero.agentPreset'
const heroMark = 'conversation.hero.brand.mark'
const contextIcon = 'contextMenu.icon'
const iconKey = id => `harness.session.source.${id}`
const noClockCatalog = { subscribe: () => () => {}, getSnapshot: () => null }
const locale = 'harness.picker'
const labels = {
  zh: { create: '使用来源新建会话', manage: '管理原生工作区', choose: '选择会话来源',
    draftConflict: '两个来源都有未发送的内容，已保留各自的草稿。请先处理其中一份再切换。',
    draftChanged: '会话已有消息，无法切换草稿来源。', draftBusy: '请等待提交完成后再切换来源。' },
  en: { create: 'New session with', manage: 'Manage original workspace', choose: 'Choose session source',
    draftConflict: 'Both sources have unsent drafts. Resolve one before switching. Both drafts have been kept.',
    draftChanged: 'The session already has messages. Cannot switch draft source.', draftBusy: 'Wait for submission to finish before switching sources.' },
}

function SourceMenu({ picker, selected, onPick, ...props }) {
  return <Menu {...props} portal autoFocus selectedId={selected?.id}
    items={picker.choices.map(source => ({ id: source.id, label: source.name, icon: <SourceMark source={source} size={16} /> }))}
    onSelect={id => { props.onClose(); onPick(id) }} />
}

function HarnessMenu({ children, picker, start }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  const returnFocus = useCallback(() => trigger.current, [])
  const source = useSyncExternalStore(picker.subscribe, picker.getSnapshot)
  const anchor = adaptChildren(children, element => element.type !== 'button' ? element : cloneElement(element, {
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    onClick: event => {
      trigger.current = event.currentTarget
      setOpen(value => !value)
    },
  }))
  if (anchor === children) return children
  // 新建按钮需要直接参与侧栏行的弹性布局，菜单弹层单独使用该按钮定位。
  return <>
    {anchor}
    <span hidden>
      <SourceMenu picker={picker} selected={source} onPick={start} open={open} onClose={() => setOpen(false)}
        anchor={null} anchorRef={trigger} returnFocus={returnFocus} />
    </span>
  </>
}

function DraftSourceSeat({ sessionId, useSessionRetainInfo, picker, choose, t }) {
  const retained = useSessionRetainInfo(info => sessionId === undefined || (info?.retainedBy.mainView ?? 0) > 0)
  const source = useSyncExternalStore(picker.subscribe, () => picker.sourceForSession(sessionId))
  const [open, setOpen] = useState(false)
  if (!retained || !source) return null
  const anchor = <Button size="sm" aria-haspopup="menu" aria-expanded={open} title={t('choose')}
    icon={<SourceMark source={source} size={16} />} onClick={() => setOpen(value => !value)}>
    {source.name}<IconChevronDownOutlineRegular size={12} />
  </Button>
  return <SourceMenu picker={picker} selected={source} onPick={id => choose(id, sessionId)}
    open={open} onClose={() => setOpen(false)} anchor={anchor} />
}

/** 原生行首居中放置图稿。只移动 SVG，标题和状态点仍使用原生坐标。 */
function RowSourceMark({ source }) {
  const asset = sourceArtwork(source)?.icon
  return <svg width={12} height={12} transform="translate(6 -6)" role="img" aria-label={source.name}>
    <title>{source.name}</title>
    <g data-harness-source={source.id} aria-hidden="true">
      {asset ? <image href={asset} width={12} height={12} /> : <SourceMark source={source} size={12} />}
    </g>
  </svg>
}

function HarnessSourceIcon({ picker, sessionId, useClockCatalog }) {
  const clock = useClockCatalog(catalog => catalog)
  const hasClock = useSyncExternalStore(clock.subscribe, () => {
    const snapshot = clock.getSnapshot()
    return snapshot !== null && selectSessionScheduleFacts(snapshot, sessionId).hasActive
  })
  const source = useSyncExternalStore(picker.subscribe, () => picker.sourceForSession(sessionId))
  return !hasClock && source ? <RowSourceMark source={source} /> : null
}

function SourceHover({ picker, sessionId }) {
  const source = useSyncExternalStore(picker.subscribe, () => picker.sourceForSession(sessionId))
  return source && <span className={rows.hoverTime}>{source.name}</span>
}

/** 按 DSH 最终显示顺序去重，避免重做筛选、置顶、拖动和嵌套工作区的排序。 */
export function syncSessionSourceMarks(rows, sourceForSession, archived, blankId) {
  const slots = []
  let group, previous
  let marked = false
  for (const row of rows) {
    // DSH 只展示当前空草稿，它也是唯一没有会话菜单目标的会话行。
    const sessionId = row.dataset.harnessSession ?? blankId
    const mark = row.querySelector(sourceMark)
    // 状态占位的行也能切换来源，但不会消耗本段的第一个可用位置。
    const source = mark?.dataset.harnessSource ?? sourceForSession(sessionId)?.id
    // 每行都有独立的 HoverCard，外层才是该工作区的分区或平铺列表。
    const section = row.parentElement.parentElement
    if (group !== section || previous !== source) {
      group = section
      previous = source
      marked = false
    }
    // DSH 的归档行和空草稿都跳过行首插槽。首次挂载前就为角标保留本段的位置。
    if (sessionId && (sessionId === blankId || archived?.has(sessionId))) {
      const cell = row.firstElementChild
      if (mark || cell?.childElementCount === 0) slots.push({ sessionId, cell, key: row.dataset.rowKey })
      else continue
    } else if (!mark) continue
    // 仅省略图稿，保留每行的无障碍来源名称。
    if (mark) {
      if (!marked) mark.removeAttribute('display')
      else if (!mark.hasAttribute('display')) mark.setAttribute('display', 'none')
    }
    marked = true
  }
  return slots
}

// 悬停操作区和标题内容的变化不影响来源顺序，避免反复遍历整个侧栏。
function affectsRowMarks(record) {
  const selector = `${sessionRow},${sourceMark}`
  const matches = node => node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))
  return record.type === 'attributes' || Array.prototype.some.call(record.addedNodes, matches)
    || Array.prototype.some.call(record.removedNodes, matches)
}

function WorkspaceRowMarks({ picker, boundary, useWorkspaces }) {
  const archivedIds = useWorkspaces(state => state.archivedSessionIds)
  const blankId = useSyncExternalStore(picker.subscribe, picker.getBlankSessionId)
  const draft = useSyncExternalStore(picker.subscribe, picker.getSnapshot)
  const [slots, setSlots] = useState([])
  useLayoutEffect(() => {
    const sidebar = boundary.current?.parentElement
    if (!sidebar) return
    const archived = new Set(archivedIds)
    function sync() {
      const next = syncSessionSourceMarks(sidebar.querySelectorAll(sessionRow), picker.sourceForSession, archived, blankId)
      // Portal 的插入本身也会触发观察者。只在会话或原生图标位变化时更新。
      setSlots(previous => previous.length === next.length && next.every(({ sessionId, cell, key }, i) =>
        previous[i].sessionId === sessionId && previous[i].cell === cell && previous[i].key === key) ? previous : next)
    }
    const observer = new MutationObserver(records => { if (records.some(affectsRowMarks)) sync() })
    observer.observe(sidebar, { childList: true, subtree: true,
      attributeFilter: ['data-harness-source', 'data-harness-session', 'data-row-key'] })
    sync()
    return () => observer.disconnect()
  }, [boundary, picker, blankId, archivedIds])
  return slots.map(({ sessionId, cell, key }) => {
    const source = sessionId === blankId ? draft : picker.sourceForSession(sessionId)
    return source && createPortal(<RowSourceMark source={source} />, cell, key)
  })
}

/** 从工作区行原生动作的捕获阶段打开菜单，沿用该行布局和菜单打开状态。 */
export function withWorkspaceSourceMenu(Native, picker) {
  return function WorkspaceWithSourceMenu(props) {
    const [target, setTarget] = useState(null)
    const trigger = useRef(null)
    const boundary = useRef(null)
    const returnFocus = useCallback(() => trigger.current, [])
    const isTrigger = useCallback(node => trigger.current?.contains(node), [])
    const source = useSyncExternalStore(picker.subscribe, picker.getSnapshot)
    const close = useCallback(() => setTarget(null), [])
    useLayoutEffect(() => {
      if (!target || !trigger.current) return
      const button = trigger.current
      button.setAttribute('aria-haspopup', 'menu')
      button.setAttribute('aria-expanded', 'true')
      return () => {
        button.removeAttribute('aria-haspopup')
        button.removeAttribute('aria-expanded')
      }
    }, [target])

    function useContextMenu() {
      const menu = props.useContextMenu()
      return { ...menu, getTriggerProps(row, handlers, opener) {
        const original = menu.getTriggerProps(row, handlers, opener)
        // 分组和副本会改写动画行键。沿用原生菜单的会话 ID，最近会话也保留了原目标。
        const target = row?.kind === 'recentSession' ? row.value.target : row
        if (target?.kind === 'session') return { ...original, 'data-harness-session': target.value.sessionId }
        if (row?.kind !== 'workspace') return original
        const label = props.t('actions.newSession.aria', { name: row.value.displayTitle })
        return { ...original, onClickCapture(event) {
          original.onClickCapture?.(event)
          const button = event.target.closest?.('button')
          if (event.defaultPrevented || button?.getAttribute('aria-label') !== label
            || button.closest('[data-row-key]') !== event.currentTarget) return
          event.stopPropagation()
          trigger.current = button
          // 与同行的「…」一致，使用视口坐标，避免嵌套滚动把菜单推到屏幕外。
          const { left, top, bottom } = button.getBoundingClientRect()
          // 点锚没有按钮高度，向上展开时从上缘定位才能留出再次点击的位置。
          const above = top > button.ownerDocument.documentElement.clientHeight - bottom
          const point = { x: left, y: above ? top : bottom }
          setTarget(current => current?.row.value.workspaceId === row.value.workspaceId
            ? null : { row, opener, point, side: above ? 'top' : 'bottom' })
        } }
      } }
    }

    // DSH 按触发行的 opener 保持操作区可见，旧版按菜单目标判断。
    function useContextMenuOpener(select) {
      return props.useContextMenuOpener(native => select(target?.opener ?? native))
    }

    function useContextMenuTarget(select) {
      return props.useContextMenuTarget(native => select(target?.row ?? native))
    }

    return <>
      <Native {...props} useContextMenu={useContextMenu}
        useContextMenuOpener={useContextMenuOpener} useContextMenuTarget={useContextMenuTarget} />
      <span hidden ref={boundary} />
      <SourceMenu picker={picker} selected={source} open={target !== null} onClose={close} anchor={null}
        anchorPoint={target?.point ?? { x: 0, y: 0 }} side={target?.side}
        isExternalTrigger={isTrigger} returnFocus={returnFocus}
        onPick={id => {
          const { workspaceId } = target.row.value
          props.actions.setGroupExpanded(workspaceId, true)
          picker.start(props, id, workspaceId)
        }} />
      <WorkspaceRowMarks picker={picker} boundary={boundary} useWorkspaces={props.useWorkspaces} />
    </>
  }
}

/** 沿用 DSH 的新建按钮、原生菜单和工作区导航，将来源作为创建请求的一部分。 */
export function installHarnessPicker(ctx, sources, combined) {
  const { workspaceTargets, workspaces } = combined
  const sourcesById = new Map(sources.map(source => [source.id, source]))
  const picker = createAggregateDraftPicker(sources, combined, createSnapshotStore(undefined))
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  const clockCatalog = {
    // 原生与极简版的时钟共用这项注册。复用它注入的目录，状态更新时让出行首。
    getSnapshot: () => ctx.slots.entriesOfSlot(rowSource)
      .find(entry => entry.options.id === 'schedule-mark')?.inject?.()?.hooks?.catalog ?? noClockCatalog,
    subscribe: listener => ctx.slots.subscribe(rowSource, listener),
  }
  ctx.inject(['uiWorkspace', 'conversation'], scope => {
    scope.effect(() => installDraftWorkspaceNavigation(scope.uiWorkspace, picker))
    scope.slots.inject(newSession, () => scope.slots.register({
      name: newSession,
      id: 'harness-session-source',
      inject: () => ({ picker, start: id => picker.start(scope.uiWorkspace, id) }),
    }, HarnessMenu))
    scope.slots.inject(heroSource, () => scope.slots.register({
      name: heroSource, priority: -1, locale,
      inject: () => ({ picker, choose: (id, sessionId) => picker.choose(scope, id, sessionId, t) }),
    }, DraftSourceSeat))
  })
  ctx.slots.inject(heroMark, () => ctx.slots.register({ name: heroMark, priority: -1 }, function DraftBrandMark(props) {
    const source = useSyncExternalStore(picker.subscribe, picker.getSnapshot)
    return source ? <SourceMark {...props} source={source} /> : null
  }))
  ctx.slots.inject(contextIcon, function* () {
    for (const source of picker.choices) yield ctx.slots.register({ name: contextIcon, key: iconKey(source.id) }, () => (
      <SourceMark source={source} size={16} />
    ))
  })
  ctx.inject(['contextMenus', 'uiWorkspace', 'remoteAccess'], scope => {
    scope.effect(() => scope.contextMenus.register({
      id: 'harness.workspace.sources', target: 'workspace', order: 20,
      observe: () => [workspaces.list, picker, scope.locale],
      resolve({ workspaceId }) {
        const owners = workspaceTargets(workspaceId)
        if (!owners.length) return []
        const actions = []
        if (scope.remoteAccess.source('workspace', workspaceId, 'session/create').getSnapshot()) {
          const selected = picker.getSnapshot()?.id
          actions.push({ id: 'create', label: t('create'), children: picker.choices.map(({ id, name }) => ({
            id: `create-${id}`, label: id === selected ? `${name} ✓` : name, icon: { key: iconKey(id) },
            run: () => picker.start(scope.uiWorkspace, id, workspaceId),
          })) })
        }
        const registered = owners.filter(member => member.registered)
        if (registered.length > 1) {
          actions.push({ id: 'manage', label: t('manage'), children: registered.map(({ sourceId, nativeId }) => ({
            id: `manage-${sourceId}`, label: sourcesById.get(sourceId).name,
            disabled: !scope.remoteAccess.source('workspace', nativeId, 'workspace/rename').getSnapshot(),
            run() {
              const url = new URL(window.location.href)
              url.searchParams.set('mode', sourceId)
              window.open(url, '_blank', 'noopener')
            },
          })) })
        }
        return actions
      },
    }))
  })
  ctx.slots.inject(rowSource, () => ctx.slots.register({
    name: rowSource,
    id: 'harness-session-source-icon',
    inject: () => ({ picker, hooks: { clockCatalog } }),
  }, HarnessSourceIcon))
  ctx.slots.inject(rowHover, () => ctx.slots.register({
    name: rowHover, id: 'harness-session-source-name', inject: () => ({ picker }),
  }, SourceHover))
  return picker
}

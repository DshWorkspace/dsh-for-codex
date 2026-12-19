// 普通插槽与 Factory 通过不同接口发布变更。只在注册对象换代时撤下旧包装。
function watchEntry(read, subscribe, install) {
  let current
  let restore
  function sync() {
    const entry = read()
    if (current === entry) return
    restore?.()
    current = entry
    restore = entry?.component ? install(entry) : undefined
  }
  const stop = subscribe(sync)
  sync()
  return () => { stop(); restore?.() }
}

/** 适配现有 DSH 插槽。原生条目替换或卸载后撤回本次修改。 */
export function adaptSlot(ctx, slot, find, adapt, { optionalInject = false } = {}) {
  return ctx.effect(() => watchEntry(
    () => ctx.slots.entries(slot).find(find),
    sync => ctx.on('slots/changed', name => { if (slot === name) sync() }),
    entry => {
      if (!optionalInject && !entry.inject) return
      const { inject, component } = entry
      const replacement = adapt(inject, component)
      // 只包装组件的插槽可以没有 inject，或由宿主通过只读属性提供。
      const replacesInject = replacement.inject !== inject
      if (replacesInject) entry.inject = replacement.inject
      entry.component = replacement.component
      return () => {
        if (replacesInject && entry.inject === replacement.inject) entry.inject = inject
        if (entry.component === replacement.component) entry.component = component
        replacement.dispose?.()
      }
    },
  ))
}

/** Factory 仅包装可写的组件。依赖原生卡片的操作可以跟随包装的可用状态。 */
export function adaptFactory(ctx, name, wrap, available) {
  return ctx.effect(() => {
    const host = ctx.slots.hostFace?.()
    if (!host) return
    return watchEntry(() => host.factoryOf(name), sync => host.subscribeFactory(name, sync), entry => {
      if (!Object.getOwnPropertyDescriptor(entry, 'component')?.writable) return
      const original = entry.component
      const component = wrap(original)
      entry.component = component
      available?.set(true)
      return () => {
        if (entry.component === component) entry.component = original
        available?.set(false)
      }
    })
  })
}

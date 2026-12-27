/**
 * Turn Guard settings page: per-provider switches and limits. Providers default
 * to OFF; the user turns on the ones whose relay has a turn limit. Reads and
 * writes the plugin's own profile row through the remote settings API.
 */
window.__ModuleLoader__.load({
  id: 'dsh-turn-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'turn-guard'
    const DEFAULTS = { enabled: true, turnLimit: 90, rearmAfter: 20, minTurns: 10, providers: {} }

    /** Theme-compatible sliding switch used by the master and provider rows. */
    function Switch({ checked, disabled, onChange, label }) {
      return h('button', {
        type: 'button',
        className: 'tug-switch-control' + (checked ? ' is-on' : ''),
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        disabled,
        onClick: () => onChange(!checked),
      }, h('span', { className: 'tug-switch-thumb' }))
    }

    /** One provider row: sliding switch + turn limit input. */
    function ProviderRow({ name, policy, onChange, readonly }) {
      const enabled = policy?.enabled === true
      const limit = policy?.turnLimit ?? 90
      return h('div', { className: 'tug-row', key: name },
        h('div', { className: 'tug-switch' },
          h(Switch, {
            checked: enabled,
            disabled: readonly,
            label: `${name} 渠道开关`,
            onChange: (next) => onChange(name, { ...policy, enabled: next }),
          }),
          h('span', { className: 'tug-provider' }, name),
        ),
        h('label', { className: 'tug-limit' },
          '触发轮数 ',
          h('input', {
            type: 'number', min: 10, max: 100000, value: limit, disabled: readonly || !enabled,
            style: { width: 90 },
            onChange: (e) => onChange(name, { ...policy, turnLimit: Number(e.target.value) || 90 }),
          }),
        ),
      )
    }

    function unwrapRemoteResult(result) {
      if (!result || typeof result !== 'object' || !Object.prototype.hasOwnProperty.call(result, 'ok')) return result
      if (result.ok) return result.value
      const detail = result.error ?? result.reason ?? result.message
      const message = typeof detail === 'string' ? detail : detail?.message
      throw new Error(message || '远程设置操作失败')
    }

    function isRecord(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value)
    }

    function findTurnGuardNamespace(namespaces) {
      return (namespaces || []).find((item) => [NS, 'include:' + NS, 'dsh-turn-guard'].includes(item?.ns))
    }

    /** Read provider keys from the configured LLM provider namespace(s). */
    function discoverProviders(namespaces) {
      const rows = (namespaces || []).filter((item) => {
        const name = String(item?.ns || '')
        return name === 'llm-pi-ai' || name === 'dsh-llm-pi-ai' || name.includes('llm')
      })
      // `undefined` means the LLM namespace has not arrived yet; an empty
      // array means it arrived and currently has no configured providers.
      if (rows.length === 0) return undefined
      const found = new Set()
      for (const row of rows) {
        const providers = row?.value?.providers
        if (!isRecord(providers)) continue
        for (const [name, entry] of Object.entries(providers)) {
          if (name && isRecord(entry)) found.add(name)
        }
      }
      return [...found].sort()
    }

    function reconcileProviders(current, names, defaultLimit) {
      const source = isRecord(current) ? current : {}
      const next = {}
      for (const name of names) {
        const policy = isRecord(source[name]) ? source[name] : {}
        next[name] = {
          enabled: policy.enabled === true,
          turnLimit: Number(policy.turnLimit) > 0 ? Number(policy.turnLimit) : defaultLimit,
        }
      }
      return next
    }

    function sameProviders(left, right) {
      const a = isRecord(left) ? left : {}
      const b = isRecord(right) ? right : {}
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
      return keys.every((key) =>
        a[key]?.enabled === b[key]?.enabled &&
        Number(a[key]?.turnLimit ?? 0) === Number(b[key]?.turnLimit ?? 0))
    }

    function SettingsPage({ remote }) {
      const [value, setValue] = React.useState(null)
      const [revision, setRevision] = React.useState(undefined)
      const [namespace, setNamespace] = React.useState(NS)
      const [availableProviders, setAvailableProviders] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const reconciling = React.useRef(false)

      const refresh = React.useCallback(() => {
        if (!remote || typeof remote.describe !== 'function') {
          setError('设置服务未就绪，请稍后重试')
          return
        }
        remote.describe().then((result) => {
          const doc = unwrapRemoteResult(result)
          const namespaces = doc?.namespaces || []
          const ns = findTurnGuardNamespace(namespaces)
           const discovered = discoverProviders(namespaces)
           if (discovered !== undefined) setAvailableProviders(discovered)
           if (ns) {
             const discoveredProviders = discovered === undefined ? null : discovered
             const currentValue = { ...DEFAULTS, ...(ns.value || {}) }
             const nextProviders = discoveredProviders === null
               ? currentValue.providers
               : reconcileProviders(currentValue.providers, discoveredProviders, currentValue.turnLimit)
             setNamespace(ns.ns)
             setValue({ ...currentValue, providers: nextProviders })
             setRevision(ns.revision)
             setError(null)

             // Keep the Host document aligned with the live LLM provider list.
             // The guard prevents the settings/document-updated event emitted by
             // this write from starting a second reconciliation loop.
             if (discoveredProviders !== null && !sameProviders(currentValue.providers, nextProviders) && !reconciling.current && typeof remote.update === 'function') {
               reconciling.current = true
               setSaving(true)
               Promise.resolve().then(() => remote.update(ns.ns, { providers: nextProviders }, ns.revision)).then((result) => {
                 const view = unwrapRemoteResult(result)
                 if (view) {
                   setValue({ ...DEFAULTS, ...(view.value || {}) })
                   setRevision(view.revision)
                 }
               }).catch((reason) => {
                 const message = reason?.message ? String(reason.message) : '渠道列表同步失败'
                 setError(message)
               }).finally(() => {
                 reconciling.current = false
                 setSaving(false)
               })
             }
           } else {
            // Keep the page useful even during a short settings-service race:
            // render discovered providers as disabled instead of blanking out.
            setNamespace(NS)
            setRevision(undefined)
            setValue((current) => current || { ...DEFAULTS })
            setError(null)
          }
        }).catch(() => setError('读取配置失败'))
      }, [remote])

      React.useEffect(() => {
        refresh()
        let un
        try {
          un = remote?.$on?.('settings/document-updated', () => refresh())
        } catch {}
        return () => { try { un?.() } catch {} }
      }, [refresh])

      if (error) return h('p', { style: { opacity: 0.7 } }, error)
      if (!value) return h('p', { style: { opacity: 0.7 } }, '设置加载中…')

      const save = (patch) => {
        if (!remote || typeof remote.update !== 'function') {
          setError('设置服务未就绪，请稍后重试')
          return
        }
        setError(null)
        setSaving(true)
        // Reflect the click immediately; a rejected write is rolled back by
        // refresh() below and leaves its concrete error on the page.
        setValue((current) => ({ ...current, ...patch }))
        Promise.resolve().then(() => remote.update(namespace, patch, revision)).then((result) => {
          const view = unwrapRemoteResult(result)
          if (view) {
            setValue({ ...DEFAULTS, ...(view.value || {}) })
            setRevision(view.revision)
          }
        }).catch((reason) => {
          const message = reason?.message ? String(reason.message) : '保存失败'
          refresh()
          setTimeout(() => setError(message), 0)
        }).finally(() => setSaving(false))
      }

      const providers = value.providers || {}
      const updateProviders = (next) => save({ providers: next })
      const onPolicyChange = (name, policy) => updateProviders({ ...providers, [name]: policy })
      // Once the LLM namespace has answered, it is authoritative. This means
      // newly configured providers appear automatically and removed providers
      // disappear on the next page entry/refresh, without a manual add/delete
      // operation. Before discovery completes, preserve saved rows as a safe
      // fallback rather than presenting an empty page.
      const providerNames = Array.isArray(availableProviders)
        ? availableProviders
        : Object.keys(providers).sort()

      return h('div', { className: 'tug-page' },
        h('style', {}, `
          .tug-row{display:flex;align-items:center;gap:16px;padding:6px 0}
          .tug-provider{font-weight:600;min-width:120px}
          .tug-switch{display:flex;align-items:center;gap:10px}
          .tug-switch-control{position:relative;display:inline-flex;align-items:center;width:38px;height:22px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-fill-l2, rgba(128,128,128,.35));cursor:pointer;transition:background .15s ease}
          .tug-switch-control.is-on{background:var(--dsw-color-primary, #3478f6)}
          .tug-switch-control:disabled{opacity:.5;cursor:default}
          .tug-switch-thumb{width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transform:translateX(0);transition:transform .15s ease}
          .tug-switch-control.is-on .tug-switch-thumb{transform:translateX(16px)}
          .tug-limit{display:flex;align-items:center;gap:6px;opacity:.9}
        `),
        h('p', { style: { opacity: 0.75, marginTop: 0 } },
          '会话达到所配轮数时自动压缩上下文（同 /compact），用于绕过中转站的每会话轮数上限。渠道默认关闭，仅打开的渠道受保护。'),
        h('div', { className: 'tug-row' },
          h('div', { className: 'tug-switch' },
            h(Switch, {
              checked: value.enabled !== false,
              disabled: saving,
              label: '启用轮数守卫',
              onChange: (next) => save({ enabled: next }),
            }),
            ' 启用轮数守卫'),
        ),
        h('div', { className: 'tug-row' },
          h('label', { className: 'tug-limit' }, '默认触发轮数 ',
            h('input', {
              className: 'tug-input', type: 'number', min: 10, max: 100000, style: { width: 90 },
              disabled: saving,
              value: value.turnLimit ?? 90,
              onChange: (e) => save({ turnLimit: Number(e.target.value) || 90 }),
            })),
        ),
        h('h3', { style: { marginBottom: 4 } }, '渠道'),
        providerNames.length === 0 &&
          h('p', { style: { opacity: 0.65 } }, '当前没有发现已配置的渠道；配置新的 LLM 渠道后会自动出现在这里。'),
        providerNames.map((name) => h(ProviderRow, {
          name,
          policy: providers[name] || { enabled: false, turnLimit: value.turnLimit ?? 90 },
          onChange: onPolicyChange,
          readonly: saving,
        })),
      )
    }

    return {
      inject: ['slots', 'remote'],
      apply(ctx) {
        // Match the settings shell's service lifecycle: wait until the
        // remote.settings injection is actually available before registering
        // the page. Reading ctx.remote during apply can race service startup.
        ctx.inject(['remote.settings'], (services) => {
          const remote = services?.remote?.settings
          if (!remote || typeof remote.describe !== 'function') return
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'turn-guard',
            order: 20,
            label: () => '轮数守卫',
            inject: () => ({ remote }),
          }, SettingsPage), 'turn-guard settings section')
        })
      },
    }
  },
})

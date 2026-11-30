/**
 * Evolution Engine — composer switch (client half).
 *
 * One two-position control in the composer tool row, next to EO. It reads and
 * writes the same volatile `enabled` field that Settings → Plugins edits, so
 * the switch and the configuration cannot disagree.
 *
 * Off means stock DSH: no standing rules, no interceptors, no learning.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-self',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-self'
    const NS_SUFFIX = ':dsh-self'
    const LOAD_TIMEOUT_MS = 5000

    const STYLE = `
      .ee-switch {
        position: relative;
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 28px;
        padding: 0 8px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 999px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 12px;
        line-height: 1;
        cursor: pointer;
        transition: border-color .15s ease, color .15s ease, background .15s ease;
      }
      .ee-switch:hover:not(:disabled) {
        border-color: var(--dsw-alias-border-l2);
        color: var(--dsw-alias-label-primary);
      }
      .ee-switch[data-on="true"] {
        color: var(--dsw-alias-label-primary);
        border-color: var(--dsw-alias-border-l2);
      }
      .ee-switch:disabled { opacity: .55; cursor: default; }
      .ee-switch[data-busy="true"] { opacity: .6; cursor: progress; }
      .ee-switch[data-error="true"] { border-color: var(--dsw-alias-state-error-primary); }
      .ee-switch:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .ee-track {
        position: relative;
        width: 26px;
        height: 14px;
        border-radius: 999px;
        background: var(--dsw-alias-state-idle-primary);
        transition: background .15s ease;
      }
      .ee-switch[data-on="true"] .ee-track { background: var(--dsw-alias-brand-primary); }
      .ee-knob {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: var(--dsw-alias-bg-base);
        transition: transform .15s ease;
      }
      .ee-switch[data-on="true"] .ee-knob { transform: translateX(12px); }
      .ee-label { letter-spacing: .02em; }
      .ee-tip {
        position: absolute;
        left: 50%;
        bottom: calc(100% + 8px);
        transform: translateX(-50%);
        z-index: 30;
        max-width: 260px;
        padding: 3px 8px;
        border: 0.5px solid var(--dsw-alias-border-l2);
        border-radius: 6px;
        background: var(--dsw-alias-bg-overlay);
        color: var(--dsw-alias-label-primary);
        font-size: 11px;
        line-height: 15px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        opacity: 0;
        pointer-events: none;
        transition: opacity .12s ease;
      }
      .ee-switch:hover .ee-tip,
      .ee-switch:focus-visible .ee-tip { opacity: 1; }
    `

    /**
     * Client Remote calls resolve to `{ ok, value }` (or `{ ok: false, error }`)
     * rather than the bare Host return value. Unwrap that envelope once here so
     * every caller sees the value it expects and every refusal becomes a real
     * Error with the Host's message.
     */
    function unwrap(result) {
      if (result && typeof result === 'object' && Object.hasOwn(result, 'ok')) {
        if (!result.ok) {
          const error = result.error || {}
          throw new Error(String(error.message || error.code || 'remote call refused'))
        }
        return result.value
      }
      return result
    }

    /** Find our namespace in a describe() payload. */
    function findNamespace(namespaces) {
      if (!Array.isArray(namespaces)) return undefined
      return namespaces.find(entry => {
        const ns = String(entry && entry.ns || '')
        return ns === NS || ns === 'self' || ns.endsWith(NS_SUFFIX) || ns.endsWith(':self')
      })
    }

    function warn(...args) {
      try { console.warn('[evolution-engine]', ...args) } catch { /* ignore */ }
    }

    return {
      // `remote.settings` must be injected for the generated namespace to be
      // mounted on this plugin's context.
      inject: ['slots', 'remote', 'remote.settings'],
      apply(ctx) {
        const settings = ctx.remote && ctx.remote.settings

        function Switch() {
          // phase: loading | ready | busy | unavailable | missing | error
          const [state, setState] = React.useState({
            phase: 'loading', value: false, revision: undefined, ns: NS, error: null,
          })
          const alive = React.useRef(true)

          React.useEffect(() => {
            // StrictMode mounts, cleans up, then mounts again: reset the flag
            // here, or every callback from the second mount would bail out.
            alive.current = true

            if (!settings || typeof settings.describe !== 'function') {
              warn('settings remote unavailable', settings)
              setState(current => ({ ...current, phase: 'unavailable', error: 'settings remote unavailable' }))
              return () => { alive.current = false }
            }

            let settled = false
            const timer = setTimeout(() => {
              if (settled || !alive.current) return
              settled = true
              warn('settings.describe() timed out')
              setState(current => current.phase === 'loading'
                ? { ...current, phase: 'error', error: 'settings.describe() timed out' }
                : current)
            }, LOAD_TIMEOUT_MS)

            settings.describe().then(raw => {
              if (!alive.current || settled) return
              settled = true
              clearTimeout(timer)
              const result = unwrap(raw)
              const view = findNamespace(result && result.namespaces)
              if (!view) {
                warn('namespace not found in describe(); got', result && result.namespaces && result.namespaces.map(n => n.ns))
                setState(current => ({ ...current, phase: 'missing', error: 'plugin row is not configurable' }))
                return
              }
              setState({
                phase: 'ready',
                value: view.value && view.value.engineEnabled !== undefined
                  ? Boolean(view.value.engineEnabled)
                  // A namespace view can omit a field it never wrote; absent
                  // must not mean "off", or every reload flips the switch.
                  : view.value && view.value.enabled !== undefined
                    ? Boolean(view.value.enabled)
                    : true,
                revision: view.revision,
                ns: view.ns,
                error: null,
              })
            }).catch(error => {
              if (!alive.current || settled) return
              settled = true
              clearTimeout(timer)
              warn('settings.describe() failed', error)
              setState(current => ({ ...current, phase: 'error', error: String(error && error.message || error) }))
            })

            return () => {
              alive.current = false
              clearTimeout(timer)
            }
          }, [])

          async function write(ns, next, revision) {
            const ops = [{ op: 'set', path: ['engineEnabled'], value: next }]
            if (typeof settings.mutate === 'function') return settings.mutate(ns, ops, revision)
            return settings.update(ns, { engineEnabled: next }, revision)
          }

          async function toggle() {
            if (state.phase !== 'ready' || !settings) return
            const next = !state.value
            setState(current => ({ ...current, phase: 'busy', value: next, error: null }))
            try {
              let view
              try {
                view = unwrap(await write(state.ns, next, state.revision))
              } catch (first) {
                // A stale revision is the common transient refusal here; retry
                // once without the fence before giving up.
                warn('first settings write failed, retrying unfenced', first)
                view = unwrap(await write(state.ns, next, undefined))
              }
              if (!alive.current) return
              const value = view && view.value && view.value.engineEnabled !== undefined
                ? Boolean(view.value.engineEnabled)
                : next
              setState({ phase: 'ready', value, revision: view && view.revision, ns: state.ns, error: null })
            } catch (error) {
              if (!alive.current) return
              warn('settings write failed', error)
              setState(current => ({
                ...current,
                phase: 'ready',
                value: !next,
                error: String(error && error.message || error),
              }))
            }
          }

          const on = state.value === true
          const busy = state.phase === 'busy'
          const disabled = state.phase !== 'ready' && state.phase !== 'busy'
          const title = state.error
            ? `Evolution Engine: ${state.error}`
            : state.phase === 'loading'
              ? 'Evolution Engine: loading switch…'
              : `Evolution Engine is ${on ? 'ON' : 'OFF'} — click to turn it ${on ? 'off' : 'on'}`

          return h(React.Fragment, null,
            h('style', { key: 'style' }, STYLE),
            h('button', {
              key: 'switch',
              type: 'button',
              className: 'ee-switch',
              'data-on': on ? 'true' : 'false',
              'data-busy': busy ? 'true' : 'false',
              'data-error': state.error ? 'true' : 'false',
              role: 'switch',
              'aria-checked': on ? 'true' : 'false',
              'aria-label': 'Execution Override',
              disabled: disabled || busy,
              onClick: toggle,
            },
              h('span', { className: 'ee-tip', role: 'tooltip' },
                state.error ? `evolution engine · ${state.error}` : 'evolution engine'),
              h('span', { className: 'ee-label', 'aria-hidden': 'true' }, state.error ? 'EE !' : 'EE'),
              h('span', { className: 'ee-track', 'aria-hidden': 'true' },
                h('span', { className: 'ee-knob' }))),
          )
        }

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'evolution-engine',
          order: 11,
          label: 'EE',
        }, Switch))
      },
    }
  },
})

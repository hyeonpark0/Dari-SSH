// Form editor page (host editor UI-20/21, snippet editor). Renders the layout sent by the extension;
// no logic of its own beyond keeping the form state — validation and saving happen in the extension.
// @ts-check
(function () {
    // eslint-disable-next-line no-undef
    const vscode = acquireVsCodeApi()
    const app = /** @type {HTMLElement} */ (document.getElementById('app'))

    /** @type {any} */ let form = null
    /** @type {any[]} */ let layout = []
    /** @type {Record<string, string>} */ let S = {}
    /** @type {{type: string, label: string}[]} */ let actions = []
    let title = ''
    let dirty = false
    let activeTab = (vscode.getState() || {}).tab || 'general'
    /** @type {{field: string, message: string}[]} */ let errors = []
    // SEC-14: the password field of the host editor. Never part of the form or the saved page state;
    // the saved value only comes when the eye is clicked, and is dropped again when it is hidden.
    let pw = passwordState(null)

    function passwordState (status) {
        return { available: !!(status && status.available), saved: !!(status && status.saved), note: (status && status.note) || '', value: '', edited: false, loaded: false, shown: false }
    }

    function h (tag, attrs, ...children) {
        const el = document.createElement(tag)
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v === undefined || v === null || v === false) continue
            if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
            else if (k === 'value') el.value = v
            else if (k === 'checked') el.checked = !!v
            else el.setAttribute(k, v === true ? '' : String(v))
        }
        for (const c of children.flat(Infinity)) {
            if (c !== undefined && c !== null && c !== false) el.append(typeof c === 'string' ? document.createTextNode(c) : c)
        }
        return el
    }

    function markDirty () {
        dirty = true
        vscode.setState({ tab: activeTab, form, dirty })
        renderStatus()
    }

    function errorFor (field) {
        return errors.filter(e => e.field === field).map(e => e.message)
    }

    function renderStatus () {
        const el = document.getElementById('status')
        if (!el) return
        el.textContent = errors.length ? S.fixErrors : dirty ? S.unsaved : ''
        el.className = errors.length ? 'status error' : 'status'
        const save = /** @type {HTMLButtonElement|null} */ (document.getElementById('save'))
        if (save) save.disabled = !dirty
    }

    function save () {
        vscode.postMessage({ type: 'save', form, password: pw.edited ? pw.value : undefined })
    }

    function fieldId (key) { return 'f-' + key }

    /** Values asked when a snippet runs: {{label}} / {{label:default}} */
    function placeholderText (f) {
        const seen = new Map()
        for (const m of String(form[f.source] || '').matchAll(/\{\{([^{}:]+)(?::([^{}]*))?\}\}/g)) {
            const label = m[1].trim()
            if (!seen.has(label)) seen.set(label, m[2])
        }
        if (!seen.size) return f.empty
        return [...seen].map(([label, def]) => def !== undefined ? label + ' (' + f.defaultLabel + ': ' + def + ')' : label).join(', ')
    }

    function updateHints () {
        for (const tab of layout) {
            for (const f of tab.fields) {
                const el = f.kind === 'placeholders' && document.getElementById(fieldId(f.key))
                if (el) el.textContent = placeholderText(f)
            }
        }
    }

    function visible (f) {
        return !f.showIf || form[f.showIf.key] === f.showIf.equals
    }

    function renderField (f) {
        if (!visible(f)) return null
        const id = fieldId(f.key)
        const helpId = id + '-help'
        const errs = errorFor(f.key)
        const describedBy = [f.help ? helpId : '', errs.length ? id + '-err' : ''].filter(Boolean).join(' ') || undefined
        const common = { id, 'aria-describedby': describedBy, 'aria-invalid': errs.length ? 'true' : undefined, class: errs.length ? 'invalid' : undefined }
        let input
        switch (f.kind) {
            case 'checkbox':
                input = h('input', { ...common, type: 'checkbox', checked: form[f.key], onchange: e => { form[f.key] = e.target.checked; markDirty() } })
                return h('div', { class: 'field checkbox' }, h('label', { for: id }, input, ' ', f.label),
                    f.help && h('div', { id: helpId, class: 'help' }, f.help), errs.length > 0 && h('div', { id: id + '-err', class: 'error-text' }, errs.join(' ')))
            case 'select':
                input = h('select', { ...common, onchange: e => { form[f.key] = e.target.value; markDirty(); render() } },
                    f.options.map(o => h('option', { value: o.value, selected: o.value === form[f.key] }, o.label)))
                break
            case 'lines':
                input = h('textarea', { ...common, rows: f.rows || 3, placeholder: f.placeholder, value: form[f.key], oninput: e => { form[f.key] = e.target.value; markDirty(); updateHints() } })
                break
            case 'placeholders':
                return h('div', { class: 'field' }, h('label', { for: id }, f.label),
                    h('div', { id, class: 'hint-box', 'aria-live': 'polite' }, placeholderText(f)),
                    f.help && h('div', { id: helpId, class: 'help' }, f.help))
            case 'choices': {
                const chosen = new Set(form[f.key] || [])
                const toggle = (value, on) => {
                    const next = new Set(form[f.key] || [])
                    if (on) next.add(value); else next.delete(value)
                    form[f.key] = [...next]
                    markDirty()
                }
                return h('fieldset', { class: 'field choices' + (errs.length ? ' invalid' : '') },
                    h('legend', {}, f.label),
                    f.options.length ? f.options.map(o => h('label', { class: 'choice' },
                        h('input', { type: 'checkbox', checked: chosen.has(o.value), onchange: e => toggle(o.value, e.target.checked) }),
                        ' ', o.label, o.detail ? h('span', { class: 'help' }, '  ' + o.detail) : null)) : h('div', { class: 'help' }, f.empty || ''),
                    f.help && h('div', { id: helpId, class: 'help' }, f.help),
                    errs.length > 0 && h('div', { id: id + '-err', class: 'error-text', role: 'alert' }, errs.join(' ')))
            }
            case 'password':
                return renderPassword(f)
            case 'hops':
                return renderHops(f)
            case 'forwards':
                return renderForwards(f)
            case 'loginScripts':
                return renderScripts(f)
            default: {
                const disabled = (f.key === 'proxyHost' || f.key === 'proxyPort') && !form.proxyType
                input = h('input', {
                    ...common, type: 'text', inputmode: f.kind === 'number' ? 'numeric' : undefined, placeholder: f.placeholder,
                    value: form[f.key], disabled, oninput: e => { form[f.key] = e.target.value; markDirty() },
                })
            }
        }
        return h('div', { class: 'field' },
            h('label', { for: id }, f.label),
            f.action ? h('div', { class: 'with-action' }, input, h('button', { class: 'secondary', type: 'button', onclick: () => vscode.postMessage({ type: f.action.type }) }, f.action.label)) : input,
            f.help && h('div', { id: helpId, class: 'help' }, f.help),
            errs.length > 0 && h('div', { id: id + '-err', class: 'error-text', role: 'alert' }, errs.join(' ')))
    }

    function eyeIcon (crossed) {
        const ns = 'http://www.w3.org/2000/svg'
        const svg = document.createElementNS(ns, 'svg')
        for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linecap': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
        const paths = ['M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z', 'M8 5.75a2.25 2.25 0 1 0 0 4.5 2.25 2.25 0 1 0 0-4.5z']
        if (crossed) paths.push('M2.5 2.5l11 11')
        for (const d of paths) {
            const p = document.createElementNS(ns, 'path')
            p.setAttribute('d', d)
            svg.append(p)
        }
        return svg
    }

    function passwordHint () {
        if (!pw.available) return ''
        if (pw.edited) return pw.value ? S.passwordWillSet : pw.saved ? S.passwordWillDelete : S.passwordNone
        return pw.saved ? S.passwordSaved : S.passwordNone
    }

    function renderPassword (f) {
        const id = fieldId(f.key)
        const errs = errorFor(f.key)
        const input = h('input', {
            id, type: pw.shown ? 'text' : 'password', value: pw.value, autocomplete: 'new-password', spellcheck: 'false',
            // dots stand for the saved password until it is shown or replaced
            placeholder: !pw.available ? undefined : pw.saved && !pw.edited && !pw.loaded ? '••••••••' : S.passwordNew,
            disabled: !pw.available,
            'aria-describedby': [id + '-status', id + '-help', errs.length ? id + '-err' : ''].filter(Boolean).join(' '),
            'aria-invalid': errs.length ? 'true' : undefined, class: errs.length ? 'invalid' : undefined,
            oninput: e => {
                pw.value = e.target.value
                pw.edited = true
                markDirty()
                const status = document.getElementById(id + '-status')
                if (status) status.textContent = passwordHint()
            },
        })
        const label = pw.shown ? S.hidePassword : S.showPassword
        const eye = h('button', { id: id + '-eye', class: 'icon eye', type: 'button', disabled: !pw.available, title: label, 'aria-label': label, onclick: togglePassword }, eyeIcon(pw.shown))
        return h('div', { class: 'field' },
            h('label', { for: id }, f.label),
            h('div', { class: 'with-action' }, input, eye),
            h('div', { id: id + '-status', class: 'help', 'aria-live': 'polite' }, passwordHint()),
            h('div', { id: id + '-help', class: 'help' }, pw.note),
            errs.length > 0 && h('div', { id: id + '-err', class: 'error-text', role: 'alert' }, errs.join(' ')))
    }

    function togglePassword () {
        if (pw.shown) {
            pw.shown = false
            // A saved password that was only looked at leaves the page again
            if (pw.loaded && !pw.edited) {
                pw.value = ''
                pw.loaded = false
            }
        } else if (pw.saved && !pw.edited && !pw.loaded) {
            // Asked from the extension only now; the answer ('password') shows it
            vscode.postMessage({ type: 'revealPassword' })
            return
        } else {
            pw.shown = true
        }
        render()
        document.getElementById(fieldId('password') + '-eye')?.focus()
    }

    function rowInput (row, key, label, extra) {
        return h('input', { type: 'text', 'aria-label': label, value: row[key], ...extra, oninput: e => { row[key] = e.target.value; markDirty() } })
    }

    // Jump hosts: one row per hop, first hop first. Each row picks one of the user's hosts or is typed
    // (user@host:port). The form keeps the comma-separated text the extension saves; '' is a typed
    // row not filled in yet.
    const MANUAL = '\u0000manual'

    function hopsOf (f) {
        const text = String(form[f.key] || '')
        return text === '' ? [] : text.split(',').map(s => s.trim())
    }

    /** A lone empty row is kept as ' ' (the extension drops it when saving) */
    function hopsText (hops) {
        return hops.length === 1 && hops[0] === '' ? ' ' : hops.join(', ')
    }

    function optionFor (f, hop) {
        return hop ? f.options.find(o => o.value === hop || (o.aliases || []).includes(hop)) : undefined
    }

    function renderHops (f) {
        const id = fieldId(f.key)
        const errs = errorFor(f.key)
        const hops = hopsOf(f)
        const write = (next, focus) => {
            form[f.key] = hopsText(next)
            markDirty()
            render()
            if (focus) document.getElementById(focus)?.focus()
        }
        const rows = hops.map((hop, i) => {
            const known = optionFor(f, hop)
            const rowId = id + '-' + i
            const label = S.hop.replace('{0}', String(i + 1))
            const select = h('select', {
                id: rowId, 'aria-label': label,
                onchange: e => {
                    const next = [...hops]
                    next[i] = e.target.value === MANUAL ? '' : e.target.value
                    write(next, e.target.value === MANUAL ? rowId + '-text' : rowId)
                },
            },
            f.options.map(o => h('option', { value: o.value, selected: known === o }, o.detail ? o.label + '  (' + o.detail + ')' : o.label)),
            h('option', { value: MANUAL, selected: !known }, S.manualHop))
            const typed = known ? null : h('input', {
                id: rowId + '-text', type: 'text', 'aria-label': label + ': ' + S.manualHop, placeholder: f.placeholder, value: hop,
                // A comma here only separates hops: the rows are rebuilt when the field is left
                oninput: e => { const next = [...hops]; next[i] = e.target.value; form[f.key] = hopsText(next); markDirty() },
                onchange: () => render(),
            })
            return h('div', { class: 'hop-row' },
                h('span', { class: 'hop-number', 'aria-hidden': 'true' }, String(i + 1)),
                select, typed,
                h('button', {
                    class: 'icon', type: 'button', title: S.moveUp, 'aria-label': S.moveUp + ': ' + label, disabled: i === 0,
                    onclick: () => { const next = [...hops]; [next[i - 1], next[i]] = [next[i], next[i - 1]]; write(next, id + '-' + (i - 1)) },
                }, '↑'),
                h('button', {
                    class: 'icon', type: 'button', title: S.remove, 'aria-label': S.remove + ': ' + label,
                    onclick: () => write(hops.filter((_h, j) => j !== i), hops.length > 1 ? id + '-' + Math.max(0, i - 1) : id + '-add'),
                }, '✕'))
        })
        const add = h('button', {
            id: id + '-add', class: 'secondary', type: 'button',
            onclick: () => {
                // The first host not in the chain yet; typed when there is none
                const free = f.options.find(o => !hops.some(hop => optionFor(f, hop) === o))
                write([...hops, free ? free.value : ''], free ? id + '-' + hops.length : id + '-' + hops.length + '-text')
            },
        }, '+ ' + S.addHop)
        return h('fieldset', { class: 'field hops' + (errs.length ? ' invalid' : ''), 'aria-describedby': f.help ? id + '-help' : undefined },
            h('legend', {}, f.label),
            rows.length ? rows : h('div', { class: 'help' }, S.none),
            add,
            f.help && h('div', { id: id + '-help', class: 'help' }, f.help),
            errs.length > 0 && h('div', { id: id + '-err', class: 'error-text', role: 'alert' }, errs.join(' ')))
    }

    function renderForwards (f) {
        const rows = form.forwards
        return h('div', { class: 'field' },
            f.help && h('div', { class: 'help' }, f.help),
            h('table', { class: 'grid' },
                h('thead', {}, h('tr', {}, [S.type, S.bindHost, S.port, S.target, S.targetPort, S.description, ''].map(c => h('th', {}, c)))),
                h('tbody', {}, rows.map((row, i) => {
                    const dynamic = row.type.toLowerCase() === 'dynamic'
                    const errs = errorFor('forwards.' + i)
                    return [
                        h('tr', { class: errs.length ? 'invalid-row' : undefined },
                            h('td', {}, h('select', { 'aria-label': S.type, onchange: e => { row.type = e.target.value; markDirty(); render() } },
                                ['Local', 'Remote', 'Dynamic'].map(v => h('option', { value: v, selected: v.toLowerCase() === row.type.toLowerCase() }, v)))),
                            h('td', {}, rowInput(row, 'host', S.bindHost, { placeholder: '127.0.0.1' })),
                            h('td', {}, rowInput(row, 'port', S.port, { inputmode: 'numeric', class: 'narrow' })),
                            h('td', {}, rowInput(row, 'targetAddress', S.target, { disabled: dynamic, placeholder: dynamic ? '' : 'localhost' })),
                            h('td', {}, rowInput(row, 'targetPort', S.targetPort, { disabled: dynamic, inputmode: 'numeric', class: 'narrow' })),
                            h('td', {}, rowInput(row, 'description', S.description)),
                            h('td', {}, h('button', { class: 'icon', type: 'button', title: S.remove, 'aria-label': S.remove, onclick: () => { rows.splice(i, 1); markDirty(); render() } }, '✕'))),
                        errs.length ? h('tr', {}, h('td', { colspan: 7, class: 'error-text', role: 'alert' }, errs.join(' '))) : null,
                    ]
                }))),
            h('button', { class: 'secondary', type: 'button', onclick: () => { rows.push({ type: 'Local', host: '', port: '', targetAddress: '', targetPort: '', description: '' }); markDirty(); render() } }, '+ ' + S.add))
    }

    function renderScripts (f) {
        const rows = form.loginScripts
        return h('div', { class: 'field' },
            f.help && h('div', { class: 'help' }, f.help),
            h('table', { class: 'grid' },
                h('thead', {}, h('tr', {}, [S.expect, S.send, S.optional, ''].map(c => h('th', {}, c)))),
                h('tbody', {}, rows.map((row, i) => {
                    const errs = errorFor('loginScripts.' + i)
                    return [
                        h('tr', { class: errs.length ? 'invalid-row' : undefined },
                            h('td', {}, rowInput(row, 'expect', S.expect, { placeholder: '$ ' })),
                            h('td', {}, rowInput(row, 'send', S.send, { placeholder: 'sudo -i' })),
                            h('td', { class: 'center' }, h('input', { type: 'checkbox', 'aria-label': S.optional, checked: row.optional, onchange: e => { row.optional = e.target.checked; markDirty() } })),
                            h('td', {}, h('button', { class: 'icon', type: 'button', title: S.remove, 'aria-label': S.remove, onclick: () => { rows.splice(i, 1); markDirty(); render() } }, '✕'))),
                        errs.length ? h('tr', {}, h('td', { colspan: 4, class: 'error-text', role: 'alert' }, errs.join(' '))) : null,
                    ]
                }))),
            h('button', { class: 'secondary', type: 'button', onclick: () => { rows.push({ expect: '', send: '', optional: false }); markDirty(); render() } }, '+ ' + S.add))
    }

    function tabHasError (tab) {
        return tab.fields.some(f => errors.some(e => e.field === f.key || e.field.startsWith(f.key + '.') ||
            (f.key === 'proxyType' && e.field.startsWith('proxy'))))
    }

    function selectTab (id, focus) {
        activeTab = id
        vscode.setState({ tab: activeTab, form, dirty })
        render()
        if (focus) document.getElementById('tab-' + id)?.focus()
    }

    function render () {
        if (!form) return
        const tabs = layout.map((tab, i) => h('button', {
            id: 'tab-' + tab.id, role: 'tab', type: 'button', 'aria-selected': tab.id === activeTab ? 'true' : 'false',
            'aria-controls': 'panel-' + tab.id, tabindex: tab.id === activeTab ? 0 : -1,
            class: 'tab' + (tabHasError(tab) ? ' has-error' : ''),
            onclick: () => selectTab(tab.id, false),
            onkeydown: e => {
                const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
                if (step) {
                    e.preventDefault()
                    selectTab(layout[(i + step + layout.length) % layout.length].id, true)
                }
            },
        }, tab.label))
        const current = layout.find(tab => tab.id === activeTab) || layout[0]
        const general = errors.filter(e => !e.field)
        app.replaceChildren(...[
            h('header', {},
                h('h1', {}, title),
                h('div', { class: 'actions' },
                    h('span', { id: 'status', class: 'status', role: 'status' }),
                    h('button', { id: 'save', type: 'button', onclick: save }, S.save),
                    h('button', { class: 'secondary', type: 'button', onclick: () => vscode.postMessage({ type: 'revert' }) }, S.revert))),
            actions.length ? h('div', { class: 'secondary-actions' },
                actions.map(a => h('button', { class: 'link', type: 'button', onclick: () => vscode.postMessage({ type: a.type, form }) }, a.label))) : null,
            general.length ? h('div', { class: 'error-box', role: 'alert' }, general.map(e => h('div', {}, e.message))) : null,
            layout.length > 1 ? h('div', { role: 'tablist', class: 'tabs' }, tabs) : null,
            h('section', { id: 'panel-' + current.id, role: 'tabpanel', 'aria-labelledby': 'tab-' + current.id }, current.fields.map(renderField)),
        ].filter(Boolean))
        renderStatus()
    }

    window.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault()
            if (dirty) save()
        }
    })

    window.addEventListener('message', event => {
        const msg = event.data
        switch (msg.type) {
            case 'init': {
                const state = vscode.getState() || {}
                layout = msg.layout
                S = msg.strings
                actions = msg.actions || []
                title = msg.title
                // Keep unsaved edits when the page is restored; a "revert" sends a fresh init
                form = state.dirty && state.form && !msg.fresh ? state.form : msg.form
                dirty = !!(state.dirty && state.form && !msg.fresh)
                errors = []
                pw = passwordState(msg.password)
                render()
                break
            }
            case 'password':
                pw.saved = msg.saved
                if (!pw.edited) {
                    pw.value = msg.value
                    pw.loaded = msg.saved
                }
                pw.shown = true
                render()
                document.getElementById(fieldId('password') + '-eye')?.focus()
                break
            case 'errors': {
                errors = msg.errors
                const withError = layout.find(tabHasError)
                if (withError && !tabHasError(layout.find(tab => tab.id === activeTab) || layout[0])) activeTab = withError.id
                render()
                break
            }
            case 'saved':
                form = msg.form
                title = msg.title
                dirty = false
                errors = []
                pw = passwordState(msg.password)
                vscode.setState({ tab: activeTab, form, dirty })
                render()
                document.getElementById('status').textContent = S.saved
                break
            case 'keysPicked': {
                const current = form.privateKeys.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
                form.privateKeys = [...current, ...msg.paths.filter(p => !current.includes(p))].join('\n')
                markDirty()
                render()
                break
            }
        }
    })

    vscode.postMessage({ type: 'ready' })
}())

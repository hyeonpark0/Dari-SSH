// Connection details view (UI-41). Shows what the extension sends; reads nothing itself.
// Host data only goes into text nodes and attributes (never innerHTML). SEC-14: the saved password
// is asked from the extension only when the eye is clicked, and dropped again when it is hidden.
// @ts-check
(function () {
    // eslint-disable-next-line no-undef
    const vscode = acquireVsCodeApi()
    const app = /** @type {HTMLElement} */ (document.getElementById('app'))

    /** @type {any} */ let details = null
    /** @type {Record<string, string>} */ let S = {}
    let status = ''
    let pw = { value: '', shown: false }

    function h (tag, attrs, ...children) {
        const el = document.createElement(tag)
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v === undefined || v === null || v === false) continue
            if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
            else if (k === 'value') el.value = v
            else el.setAttribute(k, v === true ? '' : String(v))
        }
        for (const c of children.flat(Infinity)) {
            if (c !== undefined && c !== null && c !== false) el.append(typeof c === 'string' ? document.createTextNode(c) : c)
        }
        return el
    }

    function svgIcon (paths) {
        const ns = 'http://www.w3.org/2000/svg'
        const svg = document.createElementNS(ns, 'svg')
        for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linecap': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
        for (const d of paths) {
            const p = document.createElementNS(ns, 'path')
            p.setAttribute('d', d)
            svg.append(p)
        }
        return svg
    }

    // Same eye as the host editor's password field
    function eyeIcon (crossed) {
        const paths = ['M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z', 'M8 5.75a2.25 2.25 0 1 0 0 4.5 2.25 2.25 0 1 0 0-4.5z']
        if (crossed) paths.push('M2.5 2.5l11 11')
        return svgIcon(paths)
    }

    function copyIcon () {
        return svgIcon(['M5.5 5.5h7v8h-7z', 'M3.5 10.5v-8h7'])
    }

    function copyButton (what, label) {
        return h('button', { class: 'icon', type: 'button', title: label, 'aria-label': label, onclick: () => vscode.postMessage({ type: 'copy', hostId: details.hostId, what }) }, copyIcon())
    }

    function copyLabel (what) {
        return what === 'address' ? S.copyAddress : what === 'user' ? S.copyUser : S.copyUserAtHost
    }

    function renderPassword () {
        const p = details.password
        const label = pw.shown ? S.hidePassword : S.showPassword
        const input = h('input', {
            id: 'password', type: pw.shown ? 'text' : 'password', value: pw.value, readonly: true, spellcheck: 'false',
            placeholder: p.saved && !pw.shown ? '••••••••' : undefined,
            disabled: !p.available, 'aria-describedby': 'password-status password-help',
        })
        const eye = h('button', { id: 'password-eye', class: 'icon eye', type: 'button', disabled: !p.available || !p.saved, title: label, 'aria-label': label, onclick: togglePassword }, eyeIcon(pw.shown))
        return h('div', { class: 'block' },
            h('label', { for: 'password', class: 'label' }, S.password),
            h('div', { class: 'with-action' }, input, eye),
            h('div', { id: 'password-status', class: 'help', 'aria-live': 'polite' }, p.available ? (p.saved ? S.passwordSaved : S.passwordNone) : ''),
            h('div', { id: 'password-help', class: 'help' }, p.note))
    }

    function togglePassword () {
        if (pw.shown) {
            // The password leaves the page again
            pw = { value: '', shown: false }
            render()
            document.getElementById('password-eye')?.focus()
            return
        }
        vscode.postMessage({ type: 'revealPassword', hostId: details.hostId })
    }

    function renderKeys () {
        const k = details.keys
        return h('div', { class: 'block' },
            h('div', { class: 'label' }, S.privateKeys),
            k.list.length > 0 && h('ul', { class: 'keys' }, k.list.map(key => h('li', {},
                h('span', { class: 'mono' }, key.path),
                h('span', { class: key.warn ? 'help warn' : 'help' }, key.note)))),
            k.note && h('div', { class: 'help' }, k.note))
    }

    function render () {
        app.replaceChildren()
        if (!details) {
            app.append(h('p', { class: 'help empty' }, S.empty || ''))
            return
        }
        const rows = details.rows.map(r => h('div', { class: 'row', 'data-row': r.id },
            h('dt', {}, r.label),
            h('dd', { class: r.muted ? 'muted' : undefined },
                h('span', { class: r.id === 'address' || r.id === 'user' || r.id === 'agent' ? 'value mono' : 'value' }, r.value),
                r.copy && copyButton(r.copy, copyLabel(r.copy)))))
        app.append(
            h('header', {},
                h('h1', { title: details.name }, details.name),
                h('button', { class: 'secondary', type: 'button', title: S.copyUserAtHost, onclick: () => vscode.postMessage({ type: 'copy', hostId: details.hostId, what: 'userAtHost' }) },
                    copyIcon(), h('span', { class: 'mono' }, details.userAtHost))),
            details.source === 'sshConfig' && h('div', { class: 'help' }, S.readOnly),
            h('dl', {}, rows),
            details.keys && renderKeys(),
            details.password && renderPassword(),
            h('div', { class: 'actions' },
                h('button', { type: 'button', onclick: () => vscode.postMessage({ type: 'edit', hostId: details.hostId }) }, details.source === 'settings' ? S.edit : S.copyToMyHosts)),
            h('div', { class: 'help' }, S.more),
            h('div', { id: 'status', class: 'help', role: 'status', 'aria-live': 'polite' }, status))
    }

    window.addEventListener('message', event => {
        const msg = event.data
        if (!msg || typeof msg !== 'object') return
        switch (msg.type) {
            case 'host':
                // Another host, or the same one changed (settings, keychain): a shown password may be
                // out of date, so it is hidden again and dropped
                if (!details || details.hostId !== msg.details.hostId) status = ''
                pw = { value: '', shown: false }
                details = msg.details
                S = msg.strings
                render()
                break
            case 'empty':
                details = null
                S = msg.strings
                pw = { value: '', shown: false }
                status = ''
                render()
                break
            case 'password':
                if (!details || msg.hostId !== details.hostId) return
                pw = { value: msg.value, shown: !!msg.saved }
                details.password.saved = !!msg.saved
                render()
                document.getElementById('password-eye')?.focus()
                break
            case 'copied':
                if (!details || msg.hostId !== details.hostId) return
                status = String(msg.text || '')
                document.getElementById('status')?.replaceChildren(document.createTextNode(status))
                break
        }
    })

    vscode.postMessage({ type: 'ready' })
}())

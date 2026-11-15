// Server status page. Renders what the extension sends; everything from the server goes in as text
// (textContent), never as HTML.
(function () {
    const vscode = acquireVsCodeApi()
    const app = document.getElementById('app')
    let S = {}
    let title = ''
    let target = ''
    let paused = false
    let last = null
    let error = null

    function el (tag, attrs, ...children) {
        const e = document.createElement(tag)
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v === undefined || v === null || v === false) {
                continue
            }
            if (k === 'class') {
                e.className = v
            } else if (k === 'style') {
                e.setAttribute('style', v)
            } else if (k.startsWith('on')) {
                e.addEventListener(k.slice(2), v)
            } else {
                e.setAttribute(k, v === true ? '' : String(v))
            }
        }
        for (const c of children.flat(Infinity)) {
            if (c === undefined || c === null || c === false) {
                continue
            }
            e.append(c instanceof Node ? c : document.createTextNode(String(c)))
        }
        return e
    }

    function bytes (n) {
        if (n === undefined || n === null || !isFinite(n)) {
            return '—'
        }
        const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
        let i = 0
        while (n >= 1024 && i < units.length - 1) {
            n /= 1024
            i++
        }
        return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
    }

    function pct (n) {
        return n === undefined || n === null ? '—' : `${n.toFixed(n >= 10 ? 0 : 1)}%`
    }

    /** Usage bar; the level class changes the color at 75% and 90% */
    function bar (percent) {
        const p = Math.max(0, Math.min(100, percent || 0))
        const level = p >= 90 ? 'high' : p >= 75 ? 'mid' : 'low'
        const fill = el('div', { class: `fill ${level}` })
        fill.style.width = `${p}%`
        return el('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': Math.round(p), 'aria-valuemin': 0, 'aria-valuemax': 100 }, fill)
    }

    function uptime (seconds) {
        const s = Math.floor(seconds)
        const d = Math.floor(s / 86400)
        const h = Math.floor((s % 86400) / 3600)
        const m = Math.floor((s % 3600) / 60)
        const hm = `${h}:${String(m).padStart(2, '0')}`
        if (d > 0) {
            return `${(d === 1 ? S.day : S.days).replace('{0}', d)} ${hm}`
        }
        return h > 0 ? hm : S.min.replace('{0}', m)
    }

    function card (label, value, detail, percent) {
        return el('section', { class: 'card' },
            el('div', { class: 'label' }, label),
            el('div', { class: 'value' }, value),
            percent !== undefined ? bar(percent) : null,
            el('div', { class: 'detail' }, detail || ' '),
        )
    }

    function cards (st) {
        const out = []
        out.push(card(S.cpu, st.cpuPercent === undefined ? S.measuring : pct(st.cpuPercent),
            st.cores ? `${st.cores} ${S.cores}` : '', st.cpuPercent))
        if (st.memory) {
            const used = st.memory.total - st.memory.available
            out.push(card(S.memory, pct(100 * used / st.memory.total), `${bytes(used)} / ${bytes(st.memory.total)}`, 100 * used / st.memory.total))
            if (st.memory.swapTotal > 0) {
                const swapUsed = st.memory.swapTotal - st.memory.swapFree
                out.push(card(S.swap, pct(100 * swapUsed / st.memory.swapTotal), `${bytes(swapUsed)} / ${bytes(st.memory.swapTotal)}`, 100 * swapUsed / st.memory.swapTotal))
            } else {
                out.push(card(S.swap, S.none, ''))
            }
        }
        if (st.load) {
            const tasks = st.tasks ? `${S.tasks}: ${st.tasks.total} (${st.tasks.running} ${S.running})` : ''
            // Load relative to the cores: 1.0 per core is a fully busy machine
            out.push(card(S.load, st.load.map(n => n.toFixed(2)).join('  '), tasks, st.cores ? 100 * st.load[0] / st.cores : undefined))
        }
        if (st.uptimeSeconds !== undefined) {
            out.push(card(S.uptime, uptime(st.uptimeSeconds), [st.os, st.kernel].filter(Boolean).join(' · ')))
        }
        return el('div', { class: 'cards' }, out)
    }

    function disks (st) {
        if (!st.disks.length) {
            return el('p', { class: 'muted' }, S.noDisks)
        }
        return el('table', { class: 'disks' },
            el('thead', {}, el('tr', {},
                el('th', {}, S.mount), el('th', { class: 'wide' }, S.used), el('th', { class: 'num' }, S.size), el('th', { class: 'num' }, S.free), el('th', {}, S.filesystem))),
            el('tbody', {}, st.disks.map(d => {
                const p = d.used + d.available > 0 ? 100 * d.used / (d.used + d.available) : 0
                return el('tr', {},
                    el('td', { class: 'mono' }, d.mount),
                    el('td', { class: 'wide' }, el('div', { class: 'inline-bar' }, bar(p), el('span', { class: 'num' }, pct(p)))),
                    el('td', { class: 'num' }, bytes(d.size)),
                    el('td', { class: 'num' }, bytes(d.available)),
                    el('td', { class: 'mono muted' }, d.filesystem),
                )
            })),
        )
    }

    function processes (st) {
        if (!st.top.length) {
            return null
        }
        return el('table', { class: 'procs' },
            el('thead', {}, el('tr', {},
                el('th', { class: 'num' }, S.pid), el('th', {}, S.name), el('th', { class: 'num' }, S.cpu), el('th', { class: 'num' }, S.memory), el('th', { class: 'num' }, '%'))),
            el('tbody', {}, st.top.map(p => el('tr', {},
                el('td', { class: 'num mono' }, p.pid),
                el('td', { class: 'mono' }, p.name),
                el('td', { class: 'num' }, p.cpu === undefined ? '…' : pct(p.cpu)),
                el('td', { class: 'num' }, bytes(p.memoryBytes)),
                el('td', { class: 'num' }, pct(p.memory)),
            ))),
        )
    }

    function render () {
        const st = last && last.status
        const status = error ? null : paused ? S.paused : last ? S.updated.replace('{0}', last.time) : ''
        const header = el('header', {},
            el('div', { class: 'heading' }, el('h1', {}, title), el('span', { class: 'muted' }, st && st.host && st.host !== title ? `${st.host} · ${target}` : target)),
            el('div', { class: 'actions' },
                status ? el('span', { class: 'muted' }, status) : null,
                error && error.lost
                    ? el('button', { onclick: () => { error = null; render(); vscode.postMessage({ type: 'reconnect' }) } }, S.reconnect)
                    : el('button', { class: 'secondary', onclick: togglePause }, paused ? S.resume : S.pause),
            ),
        )
        const body = []
        if (error) {
            body.push(el('div', { class: 'error-box', role: 'alert' }, error.message))
        }
        if (st) {
            if (st.unsupported) {
                body.push(el('p', { class: 'muted' }, S.unsupported))
            } else {
                body.push(cards(st))
            }
            body.push(el('h2', {}, S.disks), disks(st))
            if (!st.unsupported && st.top.length) {
                body.push(el('div', { class: 'heading' }, el('h2', {}, S.processes),
                    el('button', { class: 'secondary', onclick: () => vscode.postMessage({ type: 'processes' }) }, S.allProcesses)), processes(st))
            }
        } else if (!error) {
            body.push(el('div', { class: 'loading' }, el('div', { class: 'spinner' })))
        }
        app.replaceChildren(header, ...body)
    }

    function togglePause () {
        paused = !paused
        vscode.postMessage({ type: paused ? 'pause' : 'resume' })
        render()
    }

    window.addEventListener('message', e => {
        const msg = e.data
        if (msg.type === 'init') {
            S = msg.strings
            title = msg.title
            target = msg.target
            render()
        } else if (msg.type === 'status') {
            last = msg
            error = null
            render()
        } else if (msg.type === 'error') {
            error = msg
            render()
        }
    })
    vscode.postMessage({ type: 'ready' })
})()

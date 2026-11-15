/**
 * systemd services on a server through its own systemctl / journalctl (nothing is installed):
 * listing, status, the journal, start / stop / restart / reload / enable / disable, the unit file.
 * Listing works without root (over D-Bus); changing a service needs root, so other accounts go
 * through passwordless `sudo -n`, or type `sudo systemctl …` into a terminal when sudo wants a
 * password. Plain columns are parsed (not `-o json`, which older systemd lacks).
 * No `vscode` import (unit tested).
 */
import { shellQuote } from '../core/util'

export interface Service {
    /** "nginx.service" */
    unit: string
    /** loaded, not-found, masked, error… */
    load: string
    /** active, inactive, failed, activating, deactivating, reloading */
    active: string
    /** running, exited, dead, failed, auto-restart… */
    sub: string
    description: string
    /** enabled, disabled, static, masked, indirect… or '' when unknown */
    enabled: string
}

/** How to call systemctl on this server */
export type SystemctlCommand = 'systemctl' | 'sudo -n systemctl'

export const SERVICES_MARKER = '@@dari-services 1'

/**
 * Sent on stdin of `sh -s`, so the login shell does not matter. Units that systemd has loaded
 * (with their state), then the unit files (for enabled / disabled and services never loaded).
 */
export function listScript (systemctl: SystemctlCommand): string {
    return [
        `echo '${SERVICES_MARKER}'`,
        'echo "@@uid $(id -u)"',
        "command -v systemctl >/dev/null 2>&1 || { echo '@@missing'; exit 0; }",
        "[ -d /run/systemd/system ] || { echo '@@notrunning'; exit 0; }",
        "echo '@@units'",
        `${systemctl} list-units --type=service --all --plain --no-legend --no-pager 2>&1`,
        'echo "@@units-exit $?"',
        "echo '@@files'",
        `${systemctl} list-unit-files --type=service --no-legend --no-pager 2>/dev/null`,
        "echo '@@end'",
        '',
    ].join('\n')
}

export type ServicesProblem = 'missing' | 'notrunning' | 'failed'

export interface ServiceList {
    uid: number
    services: Service[]
    /** No list: no systemctl, systemd not running (containers, WSL1, Alpine), or systemctl failed */
    problem?: ServicesProblem
    /** What systemctl said when it failed */
    error?: string
}

const UNIT = /^[A-Za-z0-9_][A-Za-z0-9:_.@\\-]*\.service$/

export function isUnitName (s: string): boolean {
    return UNIT.test(s) && !s.includes('@.')
}

/** failed first (they need attention), then active, then the rest; by name */
function rank (s: Service): number {
    return s.active === 'failed' ? 0 : s.active === 'inactive' ? 2 : 1
}

export function parseServiceList (stdout: string): ServiceList {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(SERVICES_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const out: ServiceList = { uid: -1, services: [] }
    let section = ''
    const units: string[] = []
    const files: string[] = []
    for (const line of lines.slice(start + 1)) {
        if (line.startsWith('@@')) {
            const [tag, ...rest] = line.split(' ')
            if (tag === '@@uid') {
                out.uid = Number(rest[0])
            } else if (tag === '@@missing' || tag === '@@notrunning') {
                out.problem = tag.slice(2) as ServicesProblem
                return out
            } else if (tag === '@@units-exit' && rest[0] !== '0') {
                out.problem = 'failed'
                out.error = units.join('\n').trim()
                return out
            }
            section = tag
            continue
        }
        if (section === '@@units') {
            units.push(line)
        } else if (section === '@@files') {
            files.push(line)
        }
    }
    const enabled = new Map<string, string>()
    for (const line of files) {
        const [unit, state] = line.trim().split(/\s+/)
        if (unit && state) {
            enabled.set(unit, state)
        }
    }
    const byUnit = new Map<string, Service>()
    for (const line of units) {
        // Older systemd marks not-found units with ● even with --plain
        const cols = line.trim().replace(/^[●*]\s+/, '').split(/\s+/)
        const [unit, load, active, sub] = cols
        if (!unit || !sub || !isUnitName(unit) || load === 'not-found') {
            continue
        }
        byUnit.set(unit, { unit, load, active, sub, description: cols.slice(4).join(' '), enabled: enabled.get(unit) ?? '' })
    }
    // Installed but never loaded (disabled and not started since boot): still worth starting
    for (const [unit, state] of enabled) {
        if (!byUnit.has(unit) && isUnitName(unit) && (state === 'enabled' || state === 'disabled')) {
            byUnit.set(unit, { unit, load: 'loaded', active: 'inactive', sub: 'dead', description: '', enabled: state })
        }
    }
    out.services = [...byUnit.values()].sort((a, b) => rank(a) - rank(b) || a.unit.localeCompare(b.unit, undefined, { sensitivity: 'base' }))
    return out
}

/**
 * Worth showing by default: anything not inactive, plus services someone installed to be turned on
 * or off. Hides the inactive static units of systemd itself (initrd-*, systemd-fsck…).
 */
export function isNotable (s: Service): boolean {
    return s.active !== 'inactive' || s.enabled === 'enabled' || s.enabled === 'disabled'
}

/** "nginx.service" → "nginx" */
export function shortName (unit: string): string {
    return unit.replace(/\.service$/, '')
}

function checkUnit (unit: string): string {
    if (!isUnitName(unit)) {
        throw new Error(`not a service name: ${unit}`)
    }
    return shellQuote(unit)
}

export type ServiceAction = 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable'

export function actionCommand (systemctl: SystemctlCommand, action: ServiceAction, unit: string): string {
    return `${systemctl} ${action} ${checkUnit(unit)}`
}

/** Typed into an SSH terminal when sudo needs a password: sudo asks there */
export function terminalActionCommand (action: ServiceAction, unit: string): string {
    return `sudo systemctl ${action} ${checkUnit(unit)}`
}

/** Exit code 3 only means "not running": the text is the answer */
export function statusCommand (unit: string, lines = 30): string {
    return `systemctl status --no-pager --full -n ${Math.max(0, Math.floor(lines))} ${checkUnit(unit)} 2>&1`
}

export function catCommand (unit: string): string {
    return `systemctl cat --no-pager ${checkUnit(unit)} 2>&1`
}

/**
 * Last `lines` journal lines, then follow. Accounts outside adm / systemd-journal / wheel only see
 * their own messages (none for a system service), so they read through passwordless sudo when they
 * may; otherwise journalctl says itself why the journal looks empty.
 */
export function journalScript (unit: string, lines = 200): string {
    const args = `-f -n ${Math.max(0, Math.floor(lines))} --no-pager -u ${checkUnit(unit)}`
    return [
        `if [ "$(id -u)" = 0 ] || id -nG 2>/dev/null | grep -qwE 'adm|systemd-journal|wheel'; then exec journalctl ${args}; fi`,
        `if sudo -n journalctl --version >/dev/null 2>&1; then exec sudo -n journalctl ${args}; fi`,
        `exec journalctl ${args}`,
    ].join('\n')
}

export type SudoProblem = 'password' | 'denied' | 'missing' | 'other'

/** Why `sudo -n systemctl …` failed */
export function classifySudoError (code: number | null, stderr: string): SudoProblem {
    if (/a password is required|a terminal is required/i.test(stderr)) {
        return 'password'
    }
    if (/not in the sudoers|not allowed to (execute|run)|may not run sudo/i.test(stderr)) {
        return 'denied'
    }
    if (code === 127 || /sudo: (command )?not found/i.test(stderr)) {
        return 'missing'
    }
    return 'other'
}

/** systemctl's own answer for actions: the account itself may not (polkit) */
export function isAccessDenied (stderr: string): boolean {
    return /Access denied|Interactive authentication required/i.test(stderr)
}

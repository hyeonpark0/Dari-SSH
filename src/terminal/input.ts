import { BackspaceMode } from '../config/profile'

/** Tabby's InputProcessor: what the Backspace key (DEL, 0x7f from VS Code) sends (TERM-18). */
export function mapBackspace (data: string, mode: BackspaceMode): string {
    if (data !== '\x7f') {
        return data
    }
    switch (mode) {
        case 'ctrl-h': return '\x08'
        case 'delete': return '\x1b[3~'
        default: return '\x7f'
    }
}

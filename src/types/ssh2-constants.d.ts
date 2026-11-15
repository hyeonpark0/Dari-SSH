/** The algorithm lists ssh2 implements (not covered by @types/ssh2) */
declare module 'ssh2/lib/protocol/constants' {
    export const SUPPORTED_KEX: string[]
    export const SUPPORTED_CIPHER: string[]
    export const SUPPORTED_SERVER_HOST_KEY: string[]
    export const DEFAULT_SERVER_HOST_KEY: string[]
    export const SUPPORTED_MAC: string[]
    export const SUPPORTED_COMPRESSION: string[]
}

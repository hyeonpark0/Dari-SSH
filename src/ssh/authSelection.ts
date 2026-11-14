/**
 * Picks the next authentication method from what the server still allows.
 *
 * Ported from Tabby (tabby-ssh/src/session/authMethodSelection.ts),
 * Copyright (c) 2017 Tabby Developers, MIT License — see THIRD_PARTY_NOTICES.md.
 */

export interface AuthenticationFailure {
    partialSuccess?: boolean
    remainingMethods: string[]
}

export interface AuthenticationPlan<T> {
    remainingMethods: T[]
    allowedMethods: string[]
}

export function selectNextAuthMethod<T> (
    remainingMethods: readonly T[],
    allowedMethods: readonly string[],
    getAuthType: (method: T) => string,
): T | undefined {
    if (!allowedMethods.length) {
        return remainingMethods[0]
    }
    return remainingMethods.find(method => allowedMethods.includes(getAuthType(method)))
}

export function updateAuthPlanAfterFailure<T> (
    remainingMethods: readonly T[],
    failure: AuthenticationFailure,
    getAuthType: (method: T) => string,
    createPartialSuccessFallback: (authType: string) => T | null,
): AuthenticationPlan<T> {
    const updatedRemainingMethods = [...remainingMethods]
    const updatedAllowedMethods = [...failure.remainingMethods]

    if (failure.partialSuccess) {
        // Second factor requested (e.g. publickey then keyboard-interactive): make sure
        // we still have a method of each requested type even if it was used up already.
        for (const authType of updatedAllowedMethods) {
            if (!updatedRemainingMethods.some(method => getAuthType(method) === authType)) {
                const fallback = createPartialSuccessFallback(authType)
                if (fallback) {
                    updatedRemainingMethods.push(fallback)
                }
            }
        }
    }

    return {
        remainingMethods: updatedRemainingMethods,
        allowedMethods: updatedAllowedMethods,
    }
}

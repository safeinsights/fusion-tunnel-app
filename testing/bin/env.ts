// Small helpers shared by the compose entrypoints.
import type { BrokerOptions } from '@/testing/fake-setup-app'

export const env = (name: string, fallback?: string): string => {
    const value = process.env[name]
    if (value === undefined || value === '') {
        if (fallback !== undefined) return fallback
        throw new Error(`missing env ${name}`)
    }
    return value
}

export const envJson = <T>(name: string, fallback?: T): T => {
    const raw = process.env[name]
    if (!raw) {
        if (fallback !== undefined) return fallback
        throw new Error(`missing env ${name}`)
    }
    return JSON.parse(raw) as T
}

export const waitForHttp = async (url: string, timeoutMs = 120_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(2_000) })
            if (res.ok) return
        } catch {
            // not up yet
        }
        if (Date.now() > deadline) throw new Error(`${url} not reachable within ${timeoutMs} ms`)
        await new Promise((r) => setTimeout(r, 500))
    }
}

/** Broker cadence for a Setup App stand-in; unset values take the fake Setup App's defaults. */
export const brokerOptions = (onEvent: BrokerOptions['onEvent']): BrokerOptions => {
    const ms = (name: string): number | undefined => {
        const raw = process.env[name]
        if (raw === undefined || raw === '') return undefined
        const value = Number(raw)
        if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
        return value
    }
    const pollMs = ms('BROKER_POLL_MS')
    const statusIntervalMs = ms('BROKER_STATUS_INTERVAL_MS')
    const tokenRefreshLeadMs = ms('BROKER_TOKEN_REFRESH_LEAD_MS')
    return {
        ...(pollMs ? { pollMs } : {}),
        ...(statusIntervalMs ? { statusIntervalMs } : {}),
        ...(tokenRefreshLeadMs ? { tokenRefreshLeadMs } : {}),
        onEvent,
    }
}

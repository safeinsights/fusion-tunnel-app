import { close } from '@/http'
import { TERMINAL_STATES, type TunnelState } from '@/lib/lifecycle'
import { log } from '@/lib/logger'
import type { Tunnel } from '@/tunnel'

// Exit codes are a contract with the Setup App (plan Phase 8, §10): 0 on CLOSED, non-zero on the
// failure states. In the hub's multi-sidecar task the Setup App stops the whole task once every
// leg's tunnel has exited, and a non-zero exit on any leg marks the run failed — nothing restarts,
// because restarting from round 1 would re-consume the sources' caps.

export const EXIT_CODES = {
    CLOSED: 0,
    ERRORED: 1,
    LIMIT_EXCEEDED: 2,
} as const

export type TerminalState = keyof typeof EXIT_CODES

export const exitCodeFor = (state: TunnelState): number | undefined =>
    state in EXIT_CODES ? EXIT_CODES[state as TerminalState] : undefined

export type ExitPolicyOptions = {
    exit: (code: number) => void
    /** Keep the local API up this long after the terminal state so the RC can read the terminal body. */
    graceMs: number
    /**
     * How long to wait for the Setup App to acknowledge the final status before giving up on it. It has
     * to cover the Setup App's poll interval plus one slow Management App call, or the report is lost.
     */
    reportTimeoutMs?: number
    sleep?: (ms: number) => Promise<void>
}

export type ExitPolicy = {
    /**
     * Graceful stop on SIGTERM/SIGINT: exit 0. The signal may be the platform replacing the task
     * rather than the Setup App, so a last `shutdown` report is held out first.
     */
    shutdown(signal: string): Promise<void>
    uninstall(): void
}

const SHUTDOWN_REPORT_MAX_MS = 10_000

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

export const installExitPolicy = (tunnel: Tunnel, options: ExitPolicyOptions): ExitPolicy => {
    const sleep = options.sleep ?? defaultSleep
    const reportTimeoutMs = options.reportTimeoutMs ?? 30_000
    let exiting = false
    // A stop signal while an ended tunnel is still holding its exit: stop waiting, keep the exit code.
    let hurry!: () => void
    const hurried = new Promise<void>((resolve) => {
        hurry = resolve
    })

    const finish = async (code: number, reason: string): Promise<void> => {
        if (exiting) return
        exiting = true
        log.info('tunnel.exiting', { code, reason, state: tunnel.lifecycle.state })
        // Let a Setup App that is collecting status forward the terminal report before the API goes away.
        const control = tunnel.control
        if (control?.hasReader) await Promise.race([control.finalAcknowledged(), sleep(reportTimeoutMs), hurried])
        await Promise.race([sleep(options.graceMs), hurried])
        tunnel.stop()
        await close(tunnel.server).catch(() => undefined)
        options.exit(code)
    }

    const off = tunnel.lifecycle.onTransition((transition) => {
        if (!TERMINAL_STATES.has(transition.to)) return
        void finish(exitCodeFor(transition.to) ?? EXIT_CODES.ERRORED, transition.reason)
    })

    return {
        async shutdown(signal) {
            // Already ending (or already told to stop): the waits above could outlast the platform's stop
            // timeout, and a kill would lose the terminal exit code.
            if (exiting) return hurry()
            exiting = true
            log.info('tunnel.shutdown', { signal, state: tunnel.lifecycle.state })
            // Bounded well inside a container stop timeout (ECS: 30 s before SIGKILL).
            const control = tunnel.control
            if (control?.hasReader && !tunnel.lifecycle.isTerminal()) {
                control.flagShutdown()
                await Promise.race([
                    control.finalAcknowledged(),
                    sleep(Math.min(reportTimeoutMs, SHUTDOWN_REPORT_MAX_MS)),
                ])
            }
            tunnel.stop()
            await close(tunnel.server).catch(() => undefined)
            options.exit(0)
        },
        uninstall: off,
    }
}

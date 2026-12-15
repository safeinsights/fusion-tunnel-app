import { EventEmitter } from 'node:events'
import jwt from 'jsonwebtoken'
import type { Channel } from '@/lib/channel'
import type { Exchange } from '@/lib/exchange'
import type { Identity } from '@/lib/identity'
import type { Lifecycle } from '@/lib/lifecycle'
import { log } from '@/lib/logger'
import { verifyPeerKey, type PeerKeyRejection, type VerifiedPeer } from '@/lib/verify-peer-key'
import type { CapsMeter } from '@/reliability/caps'
import type { PeerKeyResponse, StatusReport } from '@/schemas/bma'
import type { LocalStatusResponse } from '@/schemas/broker'
import type { ConfigurationBundle } from '@/schemas/provisioning'

// What the tunnel needs from the Management App, held for the Setup App to supply and collect over
// /local/* (v2 §17): the peer's key (verified here against the pinned peer-org key), the current
// relay token, and the content-free status report. The tunnel opens no connection for any of it;
// its only egress is the relay.

export type ControlDeps = {
    bundle: ConfigurationBundle
    identity: Identity
    lifecycle: Lifecycle
    channel: Channel
    exchange: Exchange
    caps?: CapsMeter
    verifiedPeer: (peer: VerifiedPeer) => void
    now?: () => number
}

export interface ControlEvents {
    peerKeyRejected: [reason: PeerKeyRejection]
}

export type PeerKeyOutcome =
    { ok: true; accepted: boolean; generation: number } | { ok: false; reason: PeerKeyRejection }

export type RelayTokenOutcome = { ok: true; expiresAt: string } | { ok: false; reason: 'undecodable' | 'mismatch' }

type RelayTokenView = { relaySessionId?: unknown; role?: unknown; exp?: unknown }

// The tunnel carries the relay token and never verifies it; it reads the claims only to refuse one
// meant for another session and to tell the Setup App when the one it holds expires.
const decodeRelayToken = (token: string): RelayTokenView | undefined => {
    const decoded = jwt.decode(token)
    return decoded && typeof decoded === 'object' ? (decoded as RelayTokenView) : undefined
}

const expiryOf = (token: string): string | undefined => {
    const exp = decodeRelayToken(token)?.exp
    return typeof exp === 'number' ? new Date(exp * 1000).toISOString() : undefined
}

export class Control extends EventEmitter<ControlEvents> {
    private relayToken: string
    private lastSeenGeneration: number | undefined
    private lastSeenFingerprint: string | undefined
    private awaiting: number | undefined = 1
    private rejected = false
    private pending: Exclude<StatusReport['reason'], 'interval'> | undefined
    private reads = 0
    private messagesSent = 0
    private messagesAcked = 0
    private messagesReceived = 0
    private readonly now: () => number
    private terminalReadDone!: () => void
    private readonly terminalReadPromise = new Promise<void>((resolve) => {
        this.terminalReadDone = resolve
    })

    constructor(private readonly deps: ControlDeps) {
        super()
        this.relayToken = deps.bundle.relay.token
        this.now = deps.now ?? Date.now
    }

    start(): void {
        this.deps.channel.on('delivery', (event) => {
            if (event.type === 'sent' && !event.resend) this.messagesSent++
            if (event.type === 'acked') this.messagesAcked++
            if (event.type === 'delivered') {
                this.messagesReceived++
                if (this.deps.caps?.nearLimit()) this.flag('near_limit')
            }
        })
        this.deps.lifecycle.onTransition((transition) => {
            if (this.deps.lifecycle.isTerminal()) this.flag('terminal')
            else if (transition.to === 'CHANNEL_UP' || transition.to === 'CLOSING') this.flag('transition')
        })
    }

    // 'terminal' is never displaced; otherwise the latest flag wins until the Setup App reads it.
    private flag(reason: Exclude<StatusReport['reason'], 'interval'>): void {
        if (this.pending !== 'terminal') this.pending = reason
    }

    /** The current relay token — the relay client's token provider. */
    currentRelayToken(): string {
        return this.relayToken
    }

    get peerKeyStatus(): { rejected: boolean; lastSeenGeneration?: number; awaitingPeerGeneration?: number } {
        return {
            rejected: this.rejected,
            lastSeenGeneration: this.lastSeenGeneration,
            awaitingPeerGeneration: this.awaiting,
        }
    }

    /** Whether a Setup App has read status at all; the exit policy only waits for one that has. */
    get hasReader(): boolean {
        return this.reads > 0
    }

    /** Resolves once a status read has returned the terminal report. */
    terminalRead(): Promise<void> {
        return this.terminalReadPromise
    }

    // ---- relay token ---------------------------------------------------------------------

    setRelayToken(token: string): RelayTokenOutcome {
        const claims = decodeRelayToken(token)
        const expiresAt = expiryOf(token)
        if (!claims || !expiresAt) return { ok: false, reason: 'undecodable' }
        const { bundle } = this.deps
        if (claims.relaySessionId !== bundle.relay.sessionId || claims.role !== bundle.role) {
            log.warn('control.relay_token_mismatch', { legId: bundle.legId })
            return { ok: false, reason: 'mismatch' }
        }
        this.relayToken = token
        log.info('control.relay_token_replaced', { legId: bundle.legId, expiresAt })
        return { ok: true, expiresAt }
    }

    // ---- peer key ------------------------------------------------------------------------

    /** The peer restarted: its new key has a higher directory generation, and we need it. */
    peerRejoined(): void {
        this.awaiting = (this.lastSeenGeneration ?? 0) + 1
        log.info('control.awaiting_peer_key', { legId: this.deps.bundle.legId, generation: this.awaiting })
    }

    deliverPeerKey(blob: PeerKeyResponse): PeerKeyOutcome {
        const { bundle } = this.deps
        // The same blob again: the Setup App retried, or restarted and re-delivered.
        if (blob.generation === this.lastSeenGeneration && blob.fingerprint === this.lastSeenFingerprint) {
            return { ok: true, accepted: false, generation: blob.generation }
        }
        const verdict = verifyPeerKey(blob, {
            bundle,
            lastSeenGeneration: this.lastSeenGeneration,
            requireNewer: this.lastSeenGeneration !== undefined,
        })
        if (!verdict.ok) {
            // A stale generation is a late delivery, not an attack signal; anything else is loud and
            // never advances the lifecycle.
            if (verdict.reason !== 'stale_generation') {
                this.rejected = true
                log.error('control.peer_key_rejected', {
                    legId: bundle.legId,
                    reason: verdict.reason,
                    generation: blob.generation,
                })
                this.emit('peerKeyRejected', verdict.reason)
            }
            return verdict
        }
        this.lastSeenGeneration = verdict.peer.generation
        this.lastSeenFingerprint = verdict.peer.fingerprint
        this.rejected = false
        if (this.awaiting !== undefined && verdict.peer.generation >= this.awaiting) this.awaiting = undefined
        log.info('control.peer_key_verified', { legId: bundle.legId, generation: verdict.peer.generation })
        this.deps.verifiedPeer(verdict.peer)
        return { ok: true, accepted: true, generation: verdict.peer.generation }
    }

    // ---- status --------------------------------------------------------------------------

    buildReport(reason: StatusReport['reason']): StatusReport {
        const { bundle, identity, lifecycle, channel, exchange, caps } = this.deps
        const delivery = channel.delivery.stats()
        const terminalCode = lifecycle.isTerminal() ? lifecycle.terminalCode() : undefined
        return {
            studyId: bundle.studyId,
            jobId: bundle.jobId,
            legId: bundle.legId,
            orgSlug: bundle.orgSlug,
            role: bundle.role,
            connectionId: identity.connectionId,
            state: lifecycle.state,
            relayAdmitted: channel.relay.admitted,
            ...(channel.epochTag ? { epochTag: channel.epochTag } : {}),
            ownGeneration: bundle.keyGeneration,
            ...(this.lastSeenGeneration !== undefined ? { peerGeneration: this.lastSeenGeneration } : {}),
            framesSent: Number(channel.currentSession?.framesSent ?? 0n),
            messagesSent: this.messagesSent,
            messagesAcked: this.messagesAcked,
            messagesReceived: this.messagesReceived,
            roundsCompleted: exchange.stats().roundsCompleted,
            outboxDepth: delivery.outboxDepth,
            pendingAcks: delivery.pendingAcks,
            ...(caps ? { caps: { consumed: caps.consumed(), budget: caps.budget() } } : {}),
            peerKeyRejected: this.rejected,
            ...(terminalCode
                ? { terminal: { code: terminalCode, reason: (lifecycle.history.at(-1)?.reason ?? '').slice(0, 256) } }
                : {}),
            reason,
            reportedAt: new Date(this.now()).toISOString(),
        }
    }

    /** What GET /local/status answers. Reading it hands over (and clears) any non-terminal flag. */
    readStatus(): LocalStatusResponse {
        const reason = this.pending ?? 'interval'
        if (this.pending !== 'terminal') this.pending = undefined
        this.reads++
        const relayTokenExpiresAt = expiryOf(this.relayToken)
        const status: LocalStatusResponse = {
            state: this.deps.lifecycle.state,
            report: this.buildReport(reason),
            ...(this.awaiting !== undefined && !this.deps.lifecycle.isTerminal()
                ? { awaitingPeerGeneration: this.awaiting }
                : {}),
            ...(relayTokenExpiresAt ? { relayTokenExpiresAt } : {}),
        }
        if (reason === 'terminal') this.terminalReadDone()
        return status
    }
}

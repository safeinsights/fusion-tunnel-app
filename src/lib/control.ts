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
import { MAX_KEY_GENERATION } from '@/schemas/channel'
import type { LocalStatusResponse } from '@/schemas/broker'
import type { CapsConsumed, ConfigurationBundle } from '@/schemas/provisioning'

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
    /** Longest life the issuer gives a relay token; one that expires later than this is refused. */
    relayTokenMaxLifetimeMs: number
    /** How long the relay may keep refusing this tunnel's tokens before the leg ends. */
    relayRefusedMaxMs: number
    /** Longest pause between two relay dials; refusals further apart than this are not one episode. */
    reconnectMaxMs: number
    now?: () => number
}

export interface ControlEvents {
    peerKeyRejected: [reason: PeerKeyRejection]
}

export type PeerKeyOutcome =
    | { ok: true; accepted: boolean; generation: number }
    | { ok: false; reason: PeerKeyRejection | 'not_awaiting' | 'superseded' }

export type RelayTokenOutcome =
    | { ok: true; expiresAt: string }
    | { ok: false; reason: 'undecodable' | 'mismatch' | 'expired' | 'too_far' | 'older' | 'refused' }

type RelayTokenView = { relaySessionId?: unknown; role?: unknown; fingerprint?: unknown; exp?: unknown }

type FlagReason = Exclude<StatusReport['reason'], 'interval'>

// Allowance for the issuer's clock running ahead of this one when judging a token's expiry.
const TOKEN_CLOCK_SKEW_MS = 60_000

// Latest instant a Date represents, in seconds.
const MAX_EXP_S = 8.64e12

// A final report stays flagged until the process is gone; the others are cleared by an acknowledgement.
const FINAL_REASONS: ReadonlySet<FlagReason> = new Set(['terminal', 'shutdown'])

// The tunnel carries the relay token and never verifies it; it reads the claims only to refuse one
// meant for another session and to tell the Setup App when the one it holds expires.
const decodeRelayToken = (token: string): RelayTokenView | undefined => {
    const decoded = jwt.decode(token)
    return decoded && typeof decoded === 'object' ? (decoded as RelayTokenView) : undefined
}

const expOf = (token: string): number | undefined => {
    const exp = decodeRelayToken(token)?.exp
    // Only an expiry a Date can hold: the claim is unverified, and one beyond that range would throw
    // when turned into a timestamp for the status body.
    return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 && exp <= MAX_EXP_S ? exp : undefined
}

const expiryOf = (token: string): string | undefined => {
    const exp = expOf(token)
    return exp === undefined ? undefined : new Date(exp * 1000).toISOString()
}

/**
 * Whether a relay token claims a longer life than the issuer grants. Checked on the bundle's first
 * token too: a lifetime mismatch should fail provisioning, not the first refresh mid-study.
 */
export const relayTokenTooFar = (token: string, nowMs: number, maxLifetimeMs: number): boolean => {
    const exp = expOf(token)
    return exp !== undefined && exp * 1000 > nowMs + maxLifetimeMs + TOKEN_CLOCK_SKEW_MS
}

export class Control extends EventEmitter<ControlEvents> {
    private relayToken: string
    private lastSeenGeneration: number | undefined
    private lastSeenFingerprint: string | undefined
    /**
     * Fingerprints of peer keys that are over: replaced by another key, or held when the relay showed
     * the peer with a different one. A PEER frame naming one is a stale socket, and its blob is not
     * taken again under a higher number unless the relay shows that key attached.
     */
    private readonly supersededFingerprints = new Set<string>()
    private awaiting: number | undefined = 1
    private rejected = false
    /** `offered` is the cap spend at the first read under this number: the least its forwarder can have seen. */
    private pending: { reason: FlagReason; seq: number; offered?: CapsConsumed } | undefined
    /** Cap spend the Setup App is known to have forwarded under a flag. */
    private acknowledgedSpend: CapsConsumed | undefined
    /** Tokens the relay has refused, kept until they expire: an admission on another one does not redeem them. */
    private readonly refusedTokens = new Set<string>()
    /** The current run of refusals. */
    private refusals: { since: number; last: number } | undefined
    private seq = 0
    private reads = 0
    private messagesSent = 0
    private messagesAcked = 0
    private messagesReceived = 0
    private readonly now: () => number
    private finalAckDone!: () => void
    private readonly finalAckPromise = new Promise<void>((resolve) => {
        this.finalAckDone = resolve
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
            if (event.type === 'delivered') this.messagesReceived++
        })
        this.deps.channel.relay.on('tokenRefused', (token) => this.relayTokenRefused(token))
        this.deps.channel.relay.on('admitted', (_header, token) => {
            this.refusedTokens.delete(token)
            this.refusals = undefined
        })
        this.deps.lifecycle.onTransition((transition) => {
            if (this.deps.lifecycle.isTerminal()) return this.flag('terminal')
            // A channel that is up needs no key, whatever a stale PEER frame asked for on the way.
            if (transition.to === 'CHANNEL_UP') this.awaiting = undefined
            if (transition.to === 'CHANNEL_UP' || transition.to === 'CLOSING') this.flag('transition')
        })
    }

    // 'terminal' is never displaced and 'shutdown' only by it; otherwise the latest flag wins. Every
    // flag gets a new sequence number, so an acknowledgement of an older one cannot clear it.
    private flag(reason: FlagReason): void {
        if (this.pending?.reason === 'terminal') return
        if (this.pending?.reason === 'shutdown' && reason !== 'terminal') return
        this.pending = { reason, seq: ++this.seq }
    }

    /** The process was told to stop: hold out a last report so the counters since the previous one survive. */
    flagShutdown(): void {
        this.flag('shutdown')
    }

    /**
     * The Setup App forwarded the flagged report with this sequence number; a final one stays, and
     * releases the exit. False when that report is not the last word: a newer one is, or will be, on
     * offer, and the Setup App has to read status again.
     */
    acknowledge(seq: number): boolean {
        if (this.pending?.seq !== seq) return false
        const { reason, offered } = this.pending
        // A stopping tunnel serves queries until it exits, so the report just forwarded may already be
        // short of the spend, and the replacement tunnel would be seeded with the lower count.
        if (reason === 'shutdown' && !this.spendIs(offered)) {
            this.pending = { reason, seq: ++this.seq }
            return false
        }
        if (FINAL_REASONS.has(reason)) {
            this.finalAckDone()
            return true
        }
        this.acknowledgedSpend = offered
        this.pending = undefined
        return true
    }

    /** Whether cap spend still stands at `known`. A destination meters nothing, so there it always does. */
    private spendIs(known: CapsConsumed | undefined): boolean {
        const spent = this.deps.caps?.consumed()
        return (
            known?.rounds === spent?.rounds &&
            known?.responsePlaintextBytes === spent?.responsePlaintextBytes &&
            known?.queryPlaintextBytes === spent?.queryPlaintextBytes
        )
    }

    // Near a limit, spend the Management App has not heard of is spend a re-provision hands back. So
    // any spend since the last acknowledged report raises the flag again. Decided when status is read
    // rather than per message: one flag at a time, so an acknowledgement always matches it.
    private flagUnreportedSpend(): void {
        const { caps } = this.deps
        if (this.pending || !caps?.nearLimit() || this.spendIs(this.acknowledgedSpend)) return
        this.flag('near_limit')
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

    /**
     * Resolves once a final (terminal or shutdown) report has been acknowledged. Not on a read: one by
     * anything but the broker, or whose forward then failed, would let the tunnel go unreported.
     */
    finalAcknowledged(): Promise<void> {
        return this.finalAckPromise
    }

    // ---- relay token ---------------------------------------------------------------------

    setRelayToken(token: string): RelayTokenOutcome {
        const claims = decodeRelayToken(token)
        const expiresAt = expiryOf(token)
        if (!claims || !expiresAt) return { ok: false, reason: 'undecodable' }
        const { bundle, identity } = this.deps
        // The relay binds a token to one tunnel identity, so one minted for an earlier launch of this
        // leg would be refused there; holding it would fail the next reconnect.
        if (
            claims.relaySessionId !== bundle.relay.sessionId ||
            claims.role !== bundle.role ||
            claims.fingerprint !== identity.fingerprint
        ) {
            log.warn('control.relay_token_mismatch', { legId: bundle.legId })
            return { ok: false, reason: 'mismatch' }
        }
        const exp = claims.exp as number
        if (exp * 1000 <= this.now()) return { ok: false, reason: 'expired' }
        // The signature cannot be checked here, and "not older than the one held" would otherwise let
        // one forged token with a distant expiry shut out every genuine replacement. Bounded by the
        // issuer's lifetime, a forged token is overtaken by the next genuine one minted after it.
        if (relayTokenTooFar(token, this.now(), this.deps.relayTokenMaxLifetimeMs)) {
            log.warn('control.relay_token_too_far', { legId: bundle.legId, expiresAt })
            return { ok: false, reason: 'too_far' }
        }
        if (this.refusedTokens.has(token)) return { ok: false, reason: 'refused' }
        // A token the relay has refused protects nothing, however late it expires.
        if (!this.heldTokenRefused && exp < (expOf(this.relayToken) ?? 0)) return { ok: false, reason: 'older' }
        this.relayToken = token
        log.info('control.relay_token_replaced', { legId: bundle.legId, expiresAt })
        return { ok: true, expiresAt }
    }

    private get heldTokenRefused(): boolean {
        return this.refusedTokens.has(this.relayToken)
    }

    // The relay is the one party that can judge a token, so its refusal is what exposes a forged one.
    // Ask for a replacement at once; if none is ever admitted, end the leg rather than sit in
    // CHANNEL_UP with no relay and no error.
    private relayTokenRefused(token: string): void {
        const now = this.now()
        // A long gap means the relay was unreachable in between, not that it kept refusing.
        const sameRun = this.refusals && now - this.refusals.last <= 2 * this.deps.reconnectMaxMs
        this.refusals = { since: sameRun ? this.refusals!.since : now, last: now }
        const refusedForMs = now - this.refusals.since
        // An expired token is refused for that alone, so only the held one still needs remembering.
        for (const old of this.refusedTokens)
            if (old !== this.relayToken && (expOf(old) ?? 0) * 1000 <= now) this.refusedTokens.delete(old)
        this.refusedTokens.add(token)
        log.error('control.relay_token_refused', { legId: this.deps.bundle.legId, refusedForMs })
        // Not over a token replaced while that dial was under way: its replacement has yet to be tried.
        if (token === this.relayToken && refusedForMs >= this.deps.relayRefusedMaxMs)
            this.deps.lifecycle.fail('ERRORED', 'the relay kept refusing the relay token')
    }

    // ---- peer key ------------------------------------------------------------------------

    /** The peer restarted: its new key has a higher directory generation, and we need it. */
    peerRejoined(fingerprint?: string): void {
        // The relay still showing the peer's previous socket, after its newer key was already delivered.
        if (fingerprint && this.supersededFingerprints.has(fingerprint)) return
        if (this.lastSeenFingerprint) this.supersededFingerprints.add(this.lastSeenFingerprint)
        this.awaiting = Math.min((this.lastSeenGeneration ?? 0) + 1, MAX_KEY_GENERATION)
        log.info('control.awaiting_peer_key', { legId: this.deps.bundle.legId, generation: this.awaiting })
    }

    deliverPeerKey(blob: PeerKeyResponse): PeerKeyOutcome {
        const { bundle } = this.deps
        // The same blob again: the Setup App retried, or restarted and re-delivered.
        if (blob.generation === this.lastSeenGeneration && blob.fingerprint === this.lastSeenFingerprint) {
            return { ok: true, accepted: false, generation: blob.generation }
        }
        // Accepting a key replaces the Noise session. With a live or closing channel that is only
        // right when the relay has said the peer restarted; an unasked-for key would cut the session
        // (and an authenticated CLOSE in flight) with no change of state.
        const state = this.deps.lifecycle.state
        if ((state === 'CHANNEL_UP' || state === 'CLOSING') && this.awaiting === undefined) {
            return { ok: false, reason: 'not_awaiting' }
        }
        // The generation is not signed, so whoever delivers the blob can renumber it. It orders keys in
        // the ordinary case, but alone it would let one genuine blob under a huge number shut out every
        // later key. The relay showing this very key attached is better evidence of what is current.
        const { relay } = this.deps.channel
        const attached = relay.peerAttached && relay.peer.fingerprint === blob.fingerprint
        const held = this.lastSeenGeneration
        const verdict = verifyPeerKey(blob, {
            bundle,
            ...(attached ? {} : { lastSeenGeneration: held, requireNewer: held !== undefined }),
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
        if (!attached && this.supersededFingerprints.has(blob.fingerprint)) {
            log.warn('control.peer_key_superseded', { legId: bundle.legId, generation: blob.generation })
            return { ok: false, reason: 'superseded' }
        }
        if (this.lastSeenFingerprint && this.lastSeenFingerprint !== blob.fingerprint)
            this.supersededFingerprints.add(this.lastSeenFingerprint)
        this.supersededFingerprints.delete(blob.fingerprint)
        this.lastSeenGeneration = verdict.peer.generation
        this.lastSeenFingerprint = verdict.peer.fingerprint
        this.rejected = false
        if (this.awaiting !== undefined && (attached || verdict.peer.generation >= this.awaiting))
            this.awaiting = undefined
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

    /**
     * What GET /local/status answers. A flagged report is offered on every read, under the same
     * `reportSeq`, until the Setup App acknowledges it: a read whose response was lost, or one by
     * something other than the broker, does not consume it.
     */
    readStatus(): LocalStatusResponse {
        this.flagUnreportedSpend()
        if (this.pending) this.pending.offered ??= this.deps.caps?.consumed()
        const reason = this.pending?.reason ?? 'interval'
        this.reads++
        const relayTokenExpiresAt = expiryOf(this.relayToken)
        return {
            state: this.deps.lifecycle.state,
            report: this.buildReport(reason),
            ...(this.pending ? { reportSeq: this.pending.seq } : {}),
            ...(this.awaiting !== undefined && !this.deps.lifecycle.isTerminal()
                ? { awaitingPeerGeneration: this.awaiting }
                : {}),
            ...(relayTokenExpiresAt ? { relayTokenExpiresAt } : {}),
            ...(this.heldTokenRefused ? { relayTokenRefused: true as const } : {}),
        }
    }
}

import type http from 'node:http'
import { createPublicKey } from 'node:crypto'
import type { ServerConfig } from '@/config'
import { bearerMatches, createHttpServer, error, ok, parseBody, Router, type Req, type Res } from '@/http'
import { Control, relayTokenTooFar } from '@/lib/control'
import type { VerifiedPeer } from '@/lib/verify-peer-key'
import { Channel, type ChannelDeps } from '@/lib/channel'
import { createIdentity, type Identity } from '@/lib/identity'
import { Exchange, type ExchangeTransport } from '@/lib/exchange'
import { Lifecycle, TERMINAL_STATES } from '@/lib/lifecycle'
import { LongPoll } from '@/lib/long-poll'
import { log } from '@/lib/logger'
import { NEXT_QUERY_KEY, registerLocalApi, terminalBody, type DeliveredMessage } from '@/local-api'
import { CapsMeter } from '@/reliability/caps'
import {
    PeerKeyDeliverySchema,
    RelayTokenDeliverySchema,
    StatusAckSchema,
    type LocalStatusResponse,
    type PeerKeyDeliveryResponse,
    type RelayTokenDeliveryResponse,
    type StatusAckResponse,
} from '@/schemas/broker'
import { ConfigurationBundleSchema, type ConfigurationBundle } from '@/schemas/provisioning'

export type ConfigureResult = 'configured' | 'unchanged' | 'conflict' | 'terminal'

export type TunnelDeps = {
    identity?: Identity
    /** Replaces the channel's delivery as the exchange transport (unit tests). */
    transport?: ExchangeTransport
    now?: () => Date
    channelDeps?: Pick<ChannelDeps, 'relayFactory' | 'tokenProvider'>
}

/**
 * One tunnel instance: identity, lifecycle, the configuration bundle once provisioned, the
 * plaintext exchange, the channel (relay + Noise + delivery), the long-poll registry and the HTTP
 * server that exposes all of it. Nothing is module-level, so a process can host several instances
 * (in-process harness).
 */
export type Tunnel = {
    readonly config: ServerConfig
    readonly identity: Identity
    readonly lifecycle: Lifecycle
    readonly server: http.Server
    /** Long-poll waiters keyed by correlationId (destination) or NEXT_QUERY_KEY (source). */
    readonly waiters: LongPoll<DeliveredMessage>
    readonly bundle: ConfigurationBundle | undefined
    readonly exchange: Exchange | undefined
    readonly channel: Channel | undefined
    readonly caps: CapsMeter | undefined
    /** Peer key, relay token and status, as supplied and collected by the Setup App over /local/*. */
    readonly control: Control | undefined
    configure(bundle: ConfigurationBundle): ConfigureResult
    setTransport(transport: ExchangeTransport): void
    /** The peer's key passed verification: attach to the relay (first time) or re-handshake. */
    verifiedPeer(peer: VerifiedPeer): void
    complete(reason: string): void
    stop(): void
}

// Deterministic JSON so an identical bundle compares equal regardless of key order (idempotent configure).
const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.keys(v as object)
                      .sort()
                      .map((k) => [k, (v as Record<string, unknown>)[k]]),
              )
            : v,
    )

export const createTunnel = (config: ServerConfig, deps: TunnelDeps = {}): Tunnel => {
    const now = deps.now ?? (() => new Date())
    const identity = deps.identity ?? createIdentity()
    const lifecycle = new Lifecycle(now)
    const waiters = new LongPoll<DeliveredMessage>()
    let bundle: ConfigurationBundle | undefined
    let exchange: Exchange | undefined
    let channel: Channel | undefined
    let caps: CapsMeter | undefined
    let control: Control | undefined

    lifecycle.onTransition((transition) => {
        log.info('lifecycle.transition', {
            from: transition.from,
            to: transition.to,
            reason: transition.reason,
            legId: bundle?.legId,
            role: bundle?.role,
        })
        // Ending or ended: wake every held long-poll so the RC sees the terminal body promptly.
        if (transition.to === 'CLOSING' || TERMINAL_STATES.has(transition.to)) waiters.resolveAll(undefined)
    })

    const onDelivered = (message: DeliveredMessage): void => {
        waiters.resolve(bundle?.role === 'source' ? NEXT_QUERY_KEY : message.correlationId, message)
    }

    const tunnel: Tunnel = {
        config,
        identity,
        lifecycle,
        waiters,
        get bundle() {
            return bundle
        },
        get exchange() {
            return exchange
        },
        get channel() {
            return channel
        },
        get caps() {
            return caps
        },
        get control() {
            return control
        },
        server: undefined as unknown as http.Server, // assigned below
        configure(next) {
            if (lifecycle.isTerminal()) return 'terminal'
            if (bundle) return canonical(bundle) === canonical(next) ? 'unchanged' : 'conflict'
            bundle = next
            exchange = new Exchange(next.role, { onDelivered, now })
            // Only the source meters caps: the party whose data is at risk enforces (§7.3).
            caps =
                next.role === 'source' ? new CapsMeter(next.caps, next.capsConsumed, () => now().getTime()) : undefined
            channel = new Channel({
                bundle: next,
                identity,
                tuning: config.tuning,
                exchange,
                lifecycle,
                caps,
                now: () => now().getTime(),
                // The relay client dials with whatever token the Setup App most recently delivered.
                tokenProvider: () => control?.currentRelayToken() ?? next.relay.token,
                ...deps.channelDeps,
            })
            exchange.setTransport(deps.transport ?? channel.delivery)
            control = new Control({
                bundle: next,
                identity,
                lifecycle,
                channel,
                exchange,
                caps,
                verifiedPeer: (peer) => tunnel.verifiedPeer(peer),
                relayTokenMaxLifetimeMs: config.tuning.relayTokenMaxLifetimeMs,
                relayRefusedMaxMs: config.tuning.relayRefusedMaxMs,
                reconnectMaxMs: config.tuning.reconnectMaxMs,
                now: () => now().getTime(),
            })
            // Before the CONFIGURED transition, so the first status read already carries it.
            control.start()
            lifecycle.transition('CONFIGURED', 'configuration bundle accepted')
            // Recovery (v2 §8): a peer that rejoined with new keys needs its new directory blob, which
            // only the Setup App can fetch; an initiator that exhausted its handshake attempts cannot come up.
            channel.on('peerRejoined', (fingerprint) => control?.peerRejoined(fingerprint))
            channel.on('handshakeFailed', (reason) => lifecycle.fail('ERRORED', `handshake: ${reason}`))
            log.info('tunnel.configured', {
                studyId: next.studyId,
                jobId: next.jobId,
                legId: next.legId,
                role: next.role,
                peerOrgSlug: next.peerOrgSlug,
                keyGeneration: next.keyGeneration,
                connectionId: identity.connectionId,
            })
            return 'configured'
        },
        setTransport(next) {
            exchange?.setTransport(next)
        },
        verifiedPeer(peer) {
            if (!channel) throw new Error('tunnel is not configured')
            channel.setPeer(peer)
            if (lifecycle.state === 'CONFIGURED') {
                lifecycle.transition('PEER_KEY_VERIFIED', `peer key verified (generation ${peer.generation})`)
                channel.attach()
            }
        },
        complete(reason) {
            lifecycle.transition('CLOSING', reason)
            channel?.close('STUDY_COMPLETE', reason)
        },
        stop() {
            channel?.stop()
        },
    }

    const router = new Router()
    router.register('GET', '/health', () => ok({ success: true, message: { status: 'ok', state: lifecycle.state } }))
    router.register('GET', '/local/identity', (req) => provisioning(req) ?? ok(identity.toIdentityResponse()))
    router.register('POST', '/local/configure', (req) => {
        const denied = provisioning(req)
        if (denied) return denied
        const parsed = parseBody(req, ConfigurationBundleSchema)
        if (!parsed.ok) return parsed.res
        try {
            createPublicKey(parsed.data.peerOrgPublicKey)
        } catch {
            return error(400, 'VALIDATION', 'peerOrgPublicKey is not a valid public key PEM', {
                issues: [{ path: 'peerOrgPublicKey', message: 'unparseable public key' }],
            })
        }
        // The same bound a replacement must meet (control.ts): a tunnel configured for a shorter token
        // life than the Management App issues would otherwise refuse every refresh and lose the relay.
        const tooFar = relayTokenTooFar(parsed.data.relay.token, now().getTime(), config.tuning.relayTokenMaxLifetimeMs)
        if (!bundle && !lifecycle.isTerminal() && tooFar) {
            return error(
                400,
                'VALIDATION',
                'relay token expires later than FUSION_RELAY_TOKEN_MAX_LIFETIME_MS allows',
                {
                    issues: [{ path: 'relay.token', message: 'expiry beyond the configured maximum lifetime' }],
                },
            )
        }
        const result = tunnel.configure(parsed.data)
        if (result === 'conflict') return error(409, 'CONFLICT', 'tunnel is already configured with a different bundle')
        if (result === 'terminal') return ok(terminalBody(tunnel))
        return ok({ state: lifecycle.state, configured: result === 'configured' })
    })
    // The brokered routes (schemas/broker.ts): the Setup App is this tunnel's only path to the
    // Management App, so it delivers what the tunnel needs and collects what it reports.
    router.register('GET', '/local/status', (req) => {
        const denied = provisioning(req)
        if (denied) return denied
        const body: LocalStatusResponse = control ? control.readStatus() : { state: lifecycle.state }
        return ok(body)
    })
    router.register('POST', '/local/status/ack', (req) => {
        const denied = provisioning(req)
        if (denied) return denied
        const parsed = parseBody(req, StatusAckSchema)
        if (!parsed.ok) return parsed.res
        const acknowledged = control?.acknowledge(parsed.data.reportSeq) ?? false
        const body: StatusAckResponse = { state: lifecycle.state, acknowledged }
        return ok(body)
    })
    router.register('POST', '/local/peer-key', (req) => {
        const denied = provisioning(req) ?? brokered()
        if (denied) return denied
        const parsed = parseBody(req, PeerKeyDeliverySchema)
        if (!parsed.ok) return parsed.res
        const outcome = control!.deliverPeerKey(parsed.data)
        if (!outcome.ok) {
            if (outcome.reason === 'stale_generation') {
                return error(409, 'CONFLICT', 'a newer peer key generation is already held', { reason: outcome.reason })
            }
            if (outcome.reason === 'not_awaiting') {
                return error(409, 'CONFLICT', 'the channel is up and no peer restart has been signalled', {
                    reason: outcome.reason,
                })
            }
            if (outcome.reason === 'superseded') {
                return error(409, 'CONFLICT', 'this peer key was already replaced and the relay does not show it', {
                    reason: outcome.reason,
                })
            }
            return error(422, 'PEER_KEY_REJECTED', 'the peer key failed verification', { reason: outcome.reason })
        }
        const body: PeerKeyDeliveryResponse = {
            state: lifecycle.state,
            accepted: outcome.accepted,
            generation: outcome.generation,
        }
        return ok(body)
    })
    router.register('POST', '/local/relay-token', (req) => {
        const denied = provisioning(req) ?? brokered()
        if (denied) return denied
        const parsed = parseBody(req, RelayTokenDeliverySchema)
        if (!parsed.ok) return parsed.res
        const outcome = control!.setRelayToken(parsed.data.relayToken)
        if (!outcome.ok) {
            if (outcome.reason === 'undecodable')
                return error(400, 'VALIDATION', 'relayToken is not a JWT with an expiry')
            const why = {
                mismatch: 'the relay token is for a different session, role or tunnel identity',
                expired: 'the relay token has already expired',
                too_far: 'the relay token expires later than the issuer allows',
                older: 'the relay token expires before the one already held',
                refused: 'the relay has already refused this token',
            }[outcome.reason]
            return error(409, 'CONFLICT', why, { reason: outcome.reason })
        }
        const body: RelayTokenDeliveryResponse = { relayTokenExpiresAt: outcome.expiresAt }
        return ok(body)
    })
    registerLocalApi(router, tunnel)

    /** Deliveries only make sense on a configured tunnel that has not ended. */
    function brokered(): Res | undefined {
        if (!control) {
            return { ...error(503, 'NOT_READY', 'tunnel is not configured'), headers: { 'retry-after': '2' } }
        }
        if (lifecycle.isTerminal()) return error(409, 'CONFLICT', `tunnel has ended (${lifecycle.state})`)
        return undefined
    }

    /**
     * The front door for the provisioning API: the Setup App's bootstrap bearer, checked constant-time
     * like the RC token. The research container shares the tunnel's network namespace and must not be
     * able to provision it. A tunnel without a token configured (tests only; `main()` refuses to boot)
     * answers 401 to all.
     */
    function provisioning(req: Req): Res | undefined {
        const expected = config.provisionToken
        if (expected === undefined || !bearerMatches(req.headers, expected))
            return error(401, 'UNAUTHORIZED', 'missing or invalid provisioning token')
        return undefined
    }

    // Local-API bodies are plaintext; the RC hands a whole message over in one request.
    Object.assign(tunnel, {
        server: createHttpServer(router, { maxBodyBytes: config.tuning.maxMessageBytes + 64 * 1024 }),
    })
    log.info('tunnel.identity_generated', { connectionId: identity.connectionId, fingerprint: identity.fingerprint })
    return tunnel
}
